import { randomUUID } from "node:crypto";
import { HttpError, type ClientApi, type ClientConfig } from "./client-api.js";
import type { DecisionQueue, QueueDecision } from "./decision-queue.js";
import type { FuseView } from "./fuse/service.js";
import { parseCreateGoal, type ProductGoal } from "./goal-types.js";
import { haltEngageLines, haltReleaseLines } from "./halt-cli.js";
import type { HaltEngageResult, HaltReleaseResult, HaltView } from "./halt/service.js";
import type { MissionProgressPage } from "./mission-progress.js";
import type { Board, BoardItem, Mission } from "./mission-types.js";
import type { ProjectGroupList } from "./project-group-types.js";
import {
  acquireSessionControl,
  releaseSessionControl,
  validateSessionAnswerReceipt,
  validateSessionDeliveryReceipt,
} from "./session-control-client.js";
import { createTeamSchema, type TeamRun } from "./team-types.js";
import { summaryMember, type TeamBriefStatus } from "./team-watch.js";
import { syncBoardEntryCache, type BoardEntryCache } from "./team-watch-board.js";
import {
  boundTeamProject,
  describeSourceFromProject,
  resolveDefaultProjectKey,
  selectedProjectOf,
} from "./tui-project-helpers.js";
import type {
  TuiAuthorityKind,
  TuiFocusedDetail,
  TuiHostSnapshot,
  TuiLaunchMode,
  TuiOpenPrompt,
  TuiPendingMutation,
  TuiProjectChoice,
  TuiProvider,
  TuiState,
  TuiTaskFocus,
  TuiTaskItem,
  TuiTranscriptCell,
} from "./tui-types.js";
import type { ControlLease, Session, WorkerState } from "./types.js";
import type { GoalVerdictView } from "./verdict-view.js";

export { prepareHaltCommand, prepareSignalMutation, runDigestQuery, runUsageQuery } from "./tui-queries.js";
export { resolveDefaultProjectKey, selectedProjectOf };

type MeSummary = {
  role: string;
  machine?: { label?: string };
  projects: { id: string; name: string }[];
  teams?: { lineup?: { coordinator?: { provider?: string } } };
};

const VALID_PROVIDERS = new Set<TuiProvider>(["claude", "codex", "antigravity", "opencode", "grok", "demo"]);
const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
const shortId = (id: string) => clean(id).slice(0, 8);

function isProvider(value: unknown): value is TuiProvider {
  return typeof value === "string" && VALID_PROVIDERS.has(value as TuiProvider);
}

function makeCell(
  authority: TuiAuthorityKind,
  headline: string,
  lines: string[] = [],
  taskIdentity?: string,
  at = new Date().toISOString(),
): TuiTranscriptCell {
  return {
    id: randomUUID(),
    at,
    authority,
    headline: clean(headline),
    lines: lines.map(line => clean(line)).filter(Boolean),
    ...(taskIdentity ? { taskIdentity } : {}),
  };
}

function focusedDetailMatches(detail: TuiFocusedDetail | undefined, focus: TuiTaskFocus): boolean {
  if (!detail || detail.kind !== focus.kind) return false;
  switch (detail.kind) {
    case "mission":
      return detail.mission.id === focus.id;
    case "team":
      return detail.team.id === focus.id;
    case "goal":
      return detail.goal.id === focus.id;
    case "session":
      return detail.session.id === focus.id;
  }
}

function buildChoicesFromGroups(
  list: ProjectGroupList,
  boundProjectId: string | undefined,
  summaries: ReadonlyMap<string, string>,
): TuiProjectChoice[] {
  const choices: TuiProjectChoice[] = [];
  for (const group of list.groups) {
    const holdsBound = Boolean(
      boundProjectId &&
        group.repos.some(
          repo =>
            repo.projectId === boundProjectId ||
            repo.checkouts.some(checkout => checkout.projectId === boundProjectId),
        ),
    );
    if (group.hidden && !holdsBound) continue;
    if (group.repos.length > 1) {
      const firstRepo = group.repos[0];
      if (!firstRepo) continue;
      const primaryCheckout = firstRepo.checkouts.find(item => item.primary) ?? firstRepo.checkouts[0];
      const repoId = primaryCheckout?.projectId ?? firstRepo.projectId;
      choices.push({
        key: group.id,
        groupId: group.id,
        groupName: group.name,
        repoProjectId: repoId,
        repoName: `${group.name} (${group.repos.length} repos)`,
        primary: true,
        teamReady: Boolean(primaryCheckout?.teamReady),
        ...(summaries.get(repoId) ? { sourceSummary: summaries.get(repoId) } : {}),
      });
      for (const repo of group.repos) {
        const checkouts = repo.checkouts.length
          ? repo.checkouts
          : [{ projectId: repo.projectId, name: repo.name, path: repo.path, primary: true, teamReady: false }];
        for (const checkout of checkouts) {
          choices.push({
            key: `${group.id}:${checkout.projectId}`,
            groupId: group.id,
            groupName: group.name,
            repoProjectId: repo.projectId,
            repoName: repo.name,
            checkoutId: checkout.projectId,
            checkoutName: checkout.name,
            boundToCwd: checkout.projectId === boundProjectId,
            primary: checkout.primary,
            teamReady: checkout.teamReady,
            ...(summaries.get(checkout.projectId) ? { sourceSummary: summaries.get(checkout.projectId) } : {}),
          });
        }
      }
      continue;
    }
    const repo = group.repos[0];
    if (!repo) continue;
    if (repo.checkouts.length <= 1) {
      const checkout = repo.checkouts[0];
      const targetId = checkout?.projectId ?? repo.projectId;
      choices.push({
        key: group.id,
        groupId: group.id,
        groupName: group.name,
        repoProjectId: repo.projectId,
        repoName: repo.name,
        checkoutId: targetId,
        checkoutName: checkout?.name ?? repo.name,
        boundToCwd: targetId === boundProjectId,
        primary: checkout?.primary ?? true,
        teamReady: checkout?.teamReady ?? false,
        ...(summaries.get(targetId) ? { sourceSummary: summaries.get(targetId) } : {}),
      });
      continue;
    }
    for (const checkout of repo.checkouts) {
      choices.push({
        key: `${group.id}:${checkout.projectId}`,
        groupId: group.id,
        groupName: group.name,
        repoProjectId: repo.projectId,
        repoName: repo.name,
        checkoutId: checkout.projectId,
        checkoutName: checkout.name,
        boundToCwd: checkout.projectId === boundProjectId,
        primary: checkout.primary,
        teamReady: checkout.teamReady,
        ...(summaries.get(checkout.projectId) ? { sourceSummary: summaries.get(checkout.projectId) } : {}),
      });
    }
  }
  return choices;
}

function decisionMatchesItem(decision: QueueDecision, kind: BoardItem["kind"], id: string): boolean {
  if (decision.kind === kind && decision.origin.id === id) return true;
  if (decision.kind === "session" && kind === "team" && decision.origin.team?.id === id) return true;
  return false;
}

function buildUnifiedTasks(
  board: Board,
  sessions: readonly (Session & Partial<WorkerState>)[],
  decisions: readonly QueueDecision[],
  focusedSessionId?: string,
): TuiTaskItem[] {
  const columns: BoardItem["column"][] = ["needs-input", "working", "review", "ended"];
  const items: TuiTaskItem[] = [];
  for (const column of columns) {
    for (const row of board.items) {
      if (row.column !== column) continue;
      const progress =
        row.kind === "mission" && row.subtasks
          ? `${Math.max(0, row.subtasks.done)}/${Math.max(0, row.subtasks.total)}`
          : undefined;
      const needsInput =
        row.column === "needs-input" || decisions.some(decision => decisionMatchesItem(decision, row.kind, row.id));
      items.push({
        identity: `${row.kind}:${row.id}`,
        kind: row.kind,
        id: row.id,
        title: clean(row.title) || row.id,
        projectLabel: clean(row.projectName) || clean(row.groupId),
        groupId: row.groupId,
        bucket: row.column,
        status: clean(row.status),
        detail: clean(row.detail),
        ...(progress ? { progress } : {}),
        updatedAt: row.updatedAt,
        ...(needsInput ? { needsInput: true } : {}),
      });
    }
  }
  const sessionDecisions = new Set(
    decisions.filter(decision => decision.kind === "session").map(decision => decision.origin.id),
  );
  const sortedSessions = [...sessions].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  for (const session of sortedSessions) {
    const inQueue = sessionDecisions.has(session.id);
    if (session.team && !inQueue && session.id !== focusedSessionId) continue;
    const needsInput = inQueue || session.attention?.state === "needs-you";
    const live = session.status === "running" || session.status === "starting";
    const bucket: TuiTaskItem["bucket"] = needsInput ? "needs-input" : live ? "sessions" : "ended";
    const location = session.executionLocation === "laptop" ? "laptop" : "cloud";
    const detail = clean(session.attention?.lastMessage ?? `${session.provider} · ${location}`);
    const target = {
      identity: `session:${session.id}`,
      kind: "session" as const,
      id: session.id,
      title: clean(session.title) || `${session.provider} session`,
      projectLabel: clean(session.projectId),
      projectId: session.projectId,
      bucket,
      status: `${clean(session.provider)} · ${clean(session.status)}`,
      detail,
      updatedAt: session.attention?.lastActivityAt ?? session.createdAt,
      ...(needsInput ? { needsInput: true } : {}),
    };
    if (bucket === "needs-input") {
      const insertAt = items.findIndex(item => item.bucket !== "needs-input");
      if (insertAt < 0) items.push(target);
      else items.splice(insertAt, 0, target);
    } else {
      items.push(target);
    }
  }
  return items;
}

const MAX_TEAM_CACHES = 24;

async function fetchFocusedDetail(
  api: ClientApi,
  focus: TuiTaskFocus,
  signal?: AbortSignal,
  teamEntryCaches?: Map<string, BoardEntryCache>,
): Promise<TuiFocusedDetail | undefined> {
  if (focus.kind === "mission") {
    const [mission, progress] = await Promise.all([
      api.json<Mission>(`/missions/${encodeURIComponent(focus.id)}`, undefined, signal),
      api.json<MissionProgressPage>(`/missions/${encodeURIComponent(focus.id)}/progress`, undefined, signal).catch(() => null),
    ]);
    return { kind: "mission", mission, progress };
  }
  if (focus.kind === "team") {
    const priorCache = teamEntryCaches?.get(focus.id) ?? { entries: [], cursor: 0, ticks: 0 };
    const effectiveSignal = signal ?? new AbortController().signal;
    const [team, nextCache] = await Promise.all([
      api.json<TeamRun>(`/teams/${encodeURIComponent(focus.id)}`, undefined, signal),
      syncBoardEntryCache(api, encodeURIComponent(focus.id), priorCache, effectiveSignal).catch(() => priorCache),
    ]);
    if (teamEntryCaches) {
      teamEntryCaches.delete(focus.id);
      teamEntryCaches.set(focus.id, nextCache);
      while (teamEntryCaches.size > MAX_TEAM_CACHES) {
        const oldest = teamEntryCaches.keys().next().value;
        if (oldest === undefined) break;
        teamEntryCaches.delete(oldest);
      }
    }
    const coordinator = summaryMember(team);
    const brief = coordinator?.sessionId
      ? await api
          .json<TeamBriefStatus>(`/sessions/${encodeURIComponent(String(coordinator.sessionId))}/summary?status=1`, undefined, signal)
          .catch(() => undefined)
      : undefined;
    return { kind: "team", team, entries: nextCache.entries, ...(brief ? { brief } : {}) };
  }
  if (focus.kind === "goal") {
    const [goal, verdictReply] = await Promise.all([
      api.json<ProductGoal>(`/goals/${encodeURIComponent(focus.id)}`, undefined, signal),
      api
        .json<{ verdicts: GoalVerdictView[] }>(`/goals/${encodeURIComponent(focus.id)}/verdicts`, undefined, signal)
        .catch(() => ({ verdicts: [] })),
    ]);
    return { kind: "goal", goal, verdicts: verdictReply.verdicts };
  }
  const session = await api.json<Session & Partial<WorkerState>>(`/sessions/${encodeURIComponent(focus.id)}`, undefined, signal);
  return { kind: "session", session };
}

export async function fetchTuiHostSnapshot(
  api: ClientApi,
  config: ClientConfig,
  configPath: string,
  focus: TuiTaskFocus | null,
  previous?: TuiHostSnapshot,
  signal?: AbortSignal,
  cwd = process.cwd(),
  teamEntryCaches?: Map<string, BoardEntryCache>,
): Promise<TuiHostSnapshot> {
  const [me, groupsResult, board, sessionsReply, queueReply, haltView, fuseView] = await Promise.all([
    api.json<MeSummary>("/me", undefined, signal),
    api.json<ProjectGroupList>("/project-groups", undefined, signal).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }),
    api.json<Board>("/board", undefined, signal).catch((error: unknown) => {
      if (error instanceof HttpError && error.status === 404) return { items: [] } as Board;
      throw error;
    }),
    api.json<{ sessions: (Session & Partial<WorkerState>)[] }>("/sessions", undefined, signal).catch(() => ({
      sessions: previous?.sessions ?? [],
    })),
    api.json<DecisionQueue>("/decision-queue", undefined, signal).catch(() => ({ decisions: [] as QueueDecision[] })),
    api.json<HaltView>("/halt", undefined, signal).catch(() => null),
    api.json<FuseView>("/fuse", undefined, signal).catch(() => null),
  ]);

  const boundProjectId = boundTeamProject(config, configPath, cwd);
  const summaries = new Map<string, string>();
  if (boundProjectId) {
    const detail = await describeSourceFromProject(api, boundProjectId, signal);
    if (detail) summaries.set(boundProjectId, detail);
  }

  let projects: TuiProjectChoice[];
  if (groupsResult) {
    projects = buildChoicesFromGroups(groupsResult, boundProjectId, summaries);
  } else {
    projects = me.projects.map((project, index) => ({
      key: project.id,
      groupId: project.id,
      groupName: project.name,
      repoProjectId: project.id,
      repoName: project.name,
      checkoutId: project.id,
      checkoutName: project.name,
      boundToCwd: project.id === boundProjectId,
      primary: index === 0,
      ...(summaries.get(project.id) ? { sourceSummary: summaries.get(project.id) } : {}),
    }));
  }

  let focusedDetail: TuiFocusedDetail | undefined;
  let pollError: string | undefined;
  if (focus) {
    try {
      focusedDetail = await fetchFocusedDetail(api, focus, signal, teamEntryCaches);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof HttpError && error.status === 404) {
        pollError = `Focused ${focus.kind} ${shortId(focus.id)} is no longer on the host.`;
      } else {
        pollError = clean((error as Error).message);
        focusedDetail = focusedDetailMatches(previous?.focusedDetail, focus) ? previous?.focusedDetail : undefined;
      }
    }
  }

  const coordinatorProvider = me.teams?.lineup?.coordinator?.provider;
  const halted = haltView
    ? !haltView.readable
      ? { host: true, projectIds: [] }
      : { host: Boolean(haltView.host), projectIds: haltView.projects.map(item => item.projectId) }
    : undefined;
  const fuseOpen = fuseView
    ? {
        host: fuseView.host.state === "open" || Boolean(fuseView.writeFailedAt),
        projectIds: fuseView.projects.filter(item => item.state === "open").map(item => item.projectId),
      }
    : undefined;

  return {
    machineLabel: clean(me.machine?.label) || new URL(config.origin).hostname,
    origin: config.origin,
    role: clean(me.role) || "viewer",
    ...(isProvider(coordinatorProvider) ? { defaultTeamProvider: coordinatorProvider } : {}),
    projects,
    board,
    sessions: sessionsReply.sessions,
    tasks: buildUnifiedTasks(
      board,
      sessionsReply.sessions,
      queueReply.decisions,
      focus?.kind === "session" ? focus.id : undefined,
    ),
    decisionQueue: queueReply.decisions,
    ...(halted ? { halted } : {}),
    ...(fuseOpen ? { fuseOpen } : {}),
    ...(focusedDetail ? { focusedDetail } : {}),
    lastPolledAt: new Date().toISOString(),
    ...(pollError ? { pollError } : {}),
  };
}

function parseLeadingTeamProvider(raw: string): { provider?: TuiProvider; objective: string } {
  const match = /^--provider\s+(\S+)(?:\s+([\s\S]*))?$/.exec(raw.trim());
  if (!match) return { objective: raw.trim() };
  const candidate = match[1]?.toLowerCase();
  if (!isProvider(candidate)) {
    throw new Error("Supported providers: claude, codex, antigravity, opencode, grok, demo.");
  }
  return { provider: candidate, objective: (match[2] ?? "").trim() };
}

function splitGoalInput(raw: string): { title: string; objective: string; successCriteria: string } {
  const trimmed = raw.trim();
  const criteriaMarker = /\n\s*criteria\s*:\s*\n/i.exec(trimmed);
  let objectivePart = trimmed;
  let criteriaPart = trimmed;
  if (criteriaMarker) {
    objectivePart = trimmed.slice(0, criteriaMarker.index).trim();
    criteriaPart = trimmed.slice(criteriaMarker.index + criteriaMarker[0].length).trim() || objectivePart;
  } else if (trimmed.includes(" :: ")) {
    const separator = trimmed.indexOf(" :: ");
    objectivePart = trimmed.slice(0, separator).trim();
    criteriaPart = trimmed.slice(separator + 4).trim() || objectivePart;
  }
  const firstLine = (objectivePart.split("\n")[0] ?? "").trim();
  const title = (firstLine || "Product goal").slice(0, 100);
  return { title, objective: objectivePart, successCriteria: criteriaPart };
}

export async function prepareLaunchMutation(
  api: ClientApi,
  state: TuiState,
  rawInput: string,
  overrides?: { mode?: TuiLaunchMode; provider?: TuiProvider; restoreDraft?: string },
): Promise<TuiPendingMutation> {
  if (state.snapshot.role !== "owner") {
    throw new Error("Starting a task requires a paired owner device.");
  }
  const project = selectedProjectOf(state);
  if (!project) {
    throw new Error("No active project is selected. Choose a project with /project or run infinite repo init.");
  }
  const mode = overrides?.mode ?? state.launchMode;
  const trimmed = rawInput.trim();
  const restoreDraft = overrides?.restoreDraft ?? trimmed;
  if (mode !== "session" && !trimmed) {
    throw new Error(`Enter an objective to start a ${mode}.`);
  }
  const requestId = randomUUID();

  if (mode === "mission" || mode === "ask") {
    const body = {
      requestId,
      groupId: project.groupId,
      objective: trimmed,
      ...(project.checkoutId ? { checkouts: [project.checkoutId] } : {}),
      ...(mode === "ask" ? { mode: "answer" as const } : {}),
    };
    return {
      requestId,
      label: mode === "ask" ? `start read-only question in ${project.groupName}` : `start mission in ${project.groupName}`,
      endpoint: "/missions",
      method: "POST",
      body,
      onSuccessFocus: { kind: "mission", projectLabel: project.groupName },
      restoreDraftOnRefusal: restoreDraft,
    };
  }

  const repoProjectId = project.checkoutId ?? project.repoProjectId;
  const repoLabel = project.checkoutName ?? project.repoName;

  if (mode === "team") {
    const parsedTeam = parseLeadingTeamProvider(trimmed);
    if (!parsedTeam.objective) throw new Error("Enter an objective to start a team.");
    const teamConfig = await api
      .json<{ hostSetup?: { ready?: boolean; missing?: string[] }; team?: { checks?: unknown[]; establishChecks?: boolean } }>(
        `/projects/${encodeURIComponent(repoProjectId)}/team`,
      )
      .catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      });
    if (teamConfig) {
      if (!teamConfig.hostSetup?.ready) {
        const missing = (teamConfig.hostSetup?.missing ?? ["teams.workspaceDir"]).map(clean).join(", ");
        throw new Error(`Host team configuration is incomplete: ${missing}. Configure the host before starting a team.`);
      }
      if (!teamConfig.team?.checks?.length && teamConfig.team?.establishChecks !== true) {
        throw new Error("Team setup is missing. Run infinite repo init with setup/check commands before starting a team.");
      }
    }
    const explicitProvider = parsedTeam.provider ?? overrides?.provider ?? state.teamProvider;
    const provider = explicitProvider ?? state.snapshot.defaultTeamProvider;
    if (!provider) {
      throw new Error(
        "The host has no configured team lineup. Configure teams.lineup on the host or set /provider <claude|codex|antigravity|opencode|grok>.",
      );
    }
    const title = (parsedTeam.objective.split("\n")[0] ?? "").trim().slice(0, 100) || "Team task";
    const body = createTeamSchema.parse({
      requestId,
      projectId: repoProjectId,
      provider,
      useConfiguredLineup: explicitProvider === undefined,
      title,
      objective: parsedTeam.objective,
    });
    return {
      requestId,
      label: `start team in ${repoLabel}`,
      endpoint: "/teams",
      method: "POST",
      body,
      onSuccessFocus: { kind: "team", projectLabel: repoLabel },
      restoreDraftOnRefusal: restoreDraft,
    };
  }

  if (mode === "goal") {
    const parts = splitGoalInput(trimmed);
    const body = parseCreateGoal({
      requestId,
      projectId: repoProjectId,
      title: parts.title,
      objective: parts.objective,
      successCriteria: parts.successCriteria,
    });
    return {
      requestId,
      label: `start goal in ${repoLabel}`,
      endpoint: "/goals",
      method: "POST",
      body,
      onSuccessFocus: { kind: "goal", projectLabel: repoLabel },
      restoreDraftOnRefusal: restoreDraft,
    };
  }

  const provider = overrides?.provider ?? state.sessionProvider;
  const title = trimmed ? (trimmed.split("\n")[0] ?? "").trim().slice(0, 100) : `${provider} session`;
  return {
    requestId,
    label: `start ${provider} session in ${repoLabel}`,
    endpoint: "/sessions",
    method: "POST",
    body: {
      requestId,
      provider,
      projectId: repoProjectId,
      title,
      ...(trimmed ? {} : { generatedTitle: true }),
      prompt: trimmed,
    },
    onSuccessFocus: { kind: "session", projectLabel: repoLabel },
    ...(restoreDraft ? { restoreDraftOnRefusal: restoreDraft } : {}),
  };
}

function resolveOptionText(options: readonly string[], rawAnswer: string): string {
  const trimmed = rawAnswer.trim();
  if (/^[1-9]\d*$/.test(trimmed)) {
    const number = Number(trimmed);
    if (number >= 1 && number <= options.length) return options[number - 1]!;
  }
  return trimmed;
}

export async function preparePromptAnswerMutation(
  api: ClientApi,
  prompt: TuiOpenPrompt,
  rawAnswer: string,
  restoreDraft?: string,
): Promise<TuiPendingMutation> {
  const trimmed = rawAnswer.trim();
  if (!trimmed) throw new Error("Type an answer or option number before submitting.");
  const draft = restoreDraft ?? trimmed;
  const requestId = randomUUID();

  if (prompt.kind === "mission") {
    const latest = await api.json<Mission>(`/missions/${encodeURIComponent(prompt.missionId)}`);
    const decision = latest.decisions.find(item => item.id === prompt.decisionId);
    if (!decision || decision.answer || latest.revision !== prompt.revision) {
      throw new Error("The selected mission decision changed while you were composing. Review the latest prompt before answering.");
    }
    const text = resolveOptionText(prompt.options, trimmed);
    return {
      requestId,
      label: `answer mission ${shortId(prompt.missionId)}`,
      endpoint: `/missions/${encodeURIComponent(prompt.missionId)}/answer/${encodeURIComponent(prompt.decisionId)}`,
      method: "POST",
      body: { requestId, revision: prompt.revision, text },
      restoreDraftOnRefusal: draft,
    };
  }

  if (prompt.kind === "team") {
    const latest = await api.json<TeamRun>(`/teams/${encodeURIComponent(prompt.teamId)}`);
    if (latest.missionId) {
      throw new Error(`This subteam belongs to mission ${shortId(latest.missionId)}. Answer escalated questions on the mission.`);
    }
    const decision = latest.decisions.find(item => item.id === prompt.decisionId);
    if (!decision || decision.answer || latest.revision !== prompt.revision || decision.revision !== prompt.revision) {
      throw new Error("The selected team decision changed while you were composing. Review the latest prompt before answering.");
    }
    const text = resolveOptionText(prompt.options, trimmed);
    return {
      requestId,
      label: `answer team ${shortId(prompt.teamId)}`,
      endpoint: `/teams/${encodeURIComponent(prompt.teamId)}/decisions/${encodeURIComponent(prompt.decisionId)}/answer`,
      method: "POST",
      body: { requestId, revision: prompt.revision, text },
      restoreDraftOnRefusal: draft,
    };
  }

  if (prompt.terminalOnly) {
    throw new Error("This terminal prompt requires direct terminal interaction. Run /attach to answer it.");
  }
  const latestSession = await api.json<Session & Partial<WorkerState>>(
    `/sessions/${encodeURIComponent(prompt.sessionId)}`,
  );
  if (latestSession.status !== "running") {
    throw new Error(`Session ${shortId(prompt.sessionId)} is ${clean(latestSession.status)}; no answer was sent.`);
  }
  if (latestSession.attention && (latestSession.attention.state !== "needs-you" || latestSession.attention.prompt?.id !== prompt.promptId)) {
    throw new Error("The session prompt changed while you were composing. Review the latest prompt before answering.");
  }
  if (/^[1-9]\d*$/.test(trimmed)) {
    const number = Number(trimmed);
    if (number >= 1 && number <= prompt.options.length) {
      const chosen = prompt.options[number - 1]!;
      return {
        requestId,
        label: `answer session ${shortId(prompt.sessionId)} (${chosen.label})`,
        endpoint: `/sessions/${encodeURIComponent(prompt.sessionId)}/answer`,
        method: "POST",
        body: { requestId, promptId: prompt.promptId, option: chosen.index },
        sessionAction: { sessionId: prompt.sessionId, kind: "answer" },
        restoreDraftOnRefusal: draft,
      };
    }
  }
  if (prompt.acceptsText) {
    return {
      requestId,
      label: `answer session ${shortId(prompt.sessionId)}`,
      endpoint: `/sessions/${encodeURIComponent(prompt.sessionId)}/answer`,
      method: "POST",
      body: { requestId, promptId: prompt.promptId, text: trimmed },
      sessionAction: { sessionId: prompt.sessionId, kind: "answer" },
      restoreDraftOnRefusal: draft,
    };
  }
  if (prompt.options.length > 0) {
    throw new Error(`Choose an option number from 1 to ${prompt.options.length}, or run /attach for direct terminal control.`);
  }
  throw new Error("This session prompt cannot take free text here. Run /attach for direct terminal control.");
}

export async function prepareSteerMutation(
  api: ClientApi,
  focus: TuiTaskFocus,
  rawText: string,
  restoreDraft?: string,
): Promise<TuiPendingMutation> {
  const text = rawText.trim();
  if (!text) throw new Error("Provide steering instructions.");
  const draft = restoreDraft ?? text;
  const requestId = randomUUID();

  if (focus.kind === "mission") {
    const mission = await api.json<Mission>(`/missions/${encodeURIComponent(focus.id)}`);
    return {
      requestId,
      label: `steer mission ${shortId(focus.id)}`,
      endpoint: `/missions/${encodeURIComponent(focus.id)}/steer`,
      method: "POST",
      body: { requestId, revision: mission.revision, text },
      restoreDraftOnRefusal: draft,
    };
  }
  if (focus.kind === "team") {
    const team = await api.json<TeamRun>(`/teams/${encodeURIComponent(focus.id)}`);
    if (team.missionId) {
      throw new Error(`This subteam belongs to mission ${shortId(team.missionId)}. Focus and steer the mission instead.`);
    }
    if (team.goal) {
      throw new Error(`This team run belongs to goal ${shortId(team.goal.id)}. Focus and steer the goal instead.`);
    }
    return {
      requestId,
      label: `steer team ${shortId(focus.id)}`,
      endpoint: `/teams/${encodeURIComponent(focus.id)}/steer`,
      method: "POST",
      body: { requestId, revision: team.revision, text },
      restoreDraftOnRefusal: draft,
    };
  }
  if (focus.kind === "goal") {
    const goal = await api.json<ProductGoal>(`/goals/${encodeURIComponent(focus.id)}`);
    return {
      requestId,
      label: `steer goal ${shortId(focus.id)}`,
      endpoint: `/goals/${encodeURIComponent(focus.id)}/steer`,
      method: "POST",
      body: { requestId, revision: goal.revision, text },
      restoreDraftOnRefusal: draft,
    };
  }
  const session = await api.json<Session & Partial<WorkerState>>(`/sessions/${encodeURIComponent(focus.id)}`);
  if (session.managedBy || session.team) {
    throw new Error("This session belongs to a mission or team. Focus the owning mission or team to steer.");
  }
  if (session.status !== "running") {
    throw new Error(`Focused session ${shortId(focus.id)} is ${clean(session.status)}; no input was sent.`);
  }
  return {
    requestId,
    label: `send input to session ${shortId(focus.id)}`,
    endpoint: `/sessions/${encodeURIComponent(focus.id)}/input`,
    method: "POST",
    body: { requestId, text, submit: true },
    sessionAction: { sessionId: focus.id, kind: "input" },
    restoreDraftOnRefusal: draft,
  };
}

export function parseExtendMinutes(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)?$/.exec(trimmed);
  if (!match) {
    throw new Error("Give a duration from 5 minutes to 24 hours, such as 90m or 6h.");
  }
  const amount = Number(match[1]);
  const unit = match[2] ?? "m";
  const minutes = unit.startsWith("h") ? amount * 60 : amount;
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) {
    throw new Error("Extension must be between 5 and 1440 minutes (24 hours).");
  }
  return minutes;
}

export async function prepareLifecycleMutation(
  api: ClientApi,
  focus: TuiTaskFocus,
  action: "pause" | "resume" | "cancel" | "continue" | "extend",
  rawArg = "",
): Promise<TuiPendingMutation> {
  const requestId = randomUUID();
  const trimmedArg = rawArg.trim();

  if (focus.kind === "session") {
    if (action !== "cancel") {
      throw new Error("Cloud sessions do not support pause, resume, continue, or extend. Use /cancel to stop the session or /attach to interact.");
    }
    return {
      requestId,
      label: `stop session ${shortId(focus.id)}`,
      endpoint: `/sessions/${encodeURIComponent(focus.id)}/stop`,
      method: "POST",
      body: { requestId },
      sessionAction: { sessionId: focus.id, kind: "stop" },
    };
  }

  if (action === "continue") {
    if (focus.kind !== "team") {
      throw new Error("/continue applies only to a blocked standalone team run.");
    }
    const team = await api.json<TeamRun>(`/teams/${encodeURIComponent(focus.id)}`);
    if (team.missionId) throw new Error(`Control this subteam from mission ${shortId(team.missionId)}.`);
    if (team.goal) throw new Error(`Control this cycle from goal ${shortId(team.goal.id)}.`);
    return {
      requestId,
      label: `continue team ${shortId(focus.id)}`,
      endpoint: `/teams/${encodeURIComponent(focus.id)}/continue`,
      method: "POST",
      body: { requestId, revision: team.revision, ...(trimmedArg ? { text: trimmedArg } : {}) },
    };
  }

  if (action === "extend") {
    if (focus.kind !== "mission" && focus.kind !== "goal") {
      throw new Error("/extend applies to a mission or goal.");
    }
    const minutes = parseExtendMinutes(trimmedArg);
    const current =
      focus.kind === "mission"
        ? await api.json<Mission>(`/missions/${encodeURIComponent(focus.id)}`)
        : await api.json<ProductGoal>(`/goals/${encodeURIComponent(focus.id)}`);
    return {
      requestId,
      label: `extend ${focus.kind} ${shortId(focus.id)} by ${minutes}m`,
      endpoint: `/${focus.kind}s/${encodeURIComponent(focus.id)}/extend`,
      method: "POST",
      body: { requestId, revision: current.revision, minutes },
    };
  }

  if (focus.kind === "mission") {
    const mission = await api.json<Mission>(`/missions/${encodeURIComponent(focus.id)}`);
    return {
      requestId,
      label: `${action} mission ${shortId(focus.id)}`,
      endpoint: `/missions/${encodeURIComponent(focus.id)}/${action}`,
      method: "POST",
      body: { requestId, revision: mission.revision },
    };
  }

  if (focus.kind === "team") {
    const team = await api.json<TeamRun>(`/teams/${encodeURIComponent(focus.id)}`);
    if (team.missionId) {
      throw new Error(`This subteam belongs to mission ${shortId(team.missionId)}. Run /${action} on the mission instead.`);
    }
    if (team.goal && action !== "cancel") {
      throw new Error(`This team run belongs to goal ${shortId(team.goal.id)}. Run /${action} on the goal instead.`);
    }
    return {
      requestId,
      label: `${action} team ${shortId(focus.id)}`,
      endpoint: `/teams/${encodeURIComponent(focus.id)}/${action}`,
      method: "POST",
      body: { requestId, revision: team.revision },
    };
  }

  const goal = await api.json<ProductGoal>(`/goals/${encodeURIComponent(focus.id)}`);
  return {
    requestId,
    label: `${action} goal ${shortId(focus.id)}`,
    endpoint: `/goals/${encodeURIComponent(focus.id)}/${action}`,
    method: "POST",
    body: { requestId, revision: goal.revision },
  };
}

export type TuiMutationOutcome =
  | { kind: "confirmed"; result: unknown; cell: TuiTranscriptCell; focus?: TuiTaskFocus }
  | { kind: "refused"; message: string; cell: TuiTranscriptCell; restoreDraft?: string }
  | { kind: "uncertain"; message: string; mutation: TuiPendingMutation };

export async function executePendingMutation(
  api: ClientApi,
  mutation: TuiPendingMutation,
  signal?: AbortSignal,
): Promise<TuiMutationOutcome> {
  const sessionAction = mutation.sessionAction;
  let lease: ControlLease | undefined;

  if (sessionAction) {
    const acquired = await acquireSessionControl(api, sessionAction.sessionId, {
      requireRunning: true,
      signal,
    });
    if (!acquired.ok) {
      if (mutation.attempted) {
        const message = `${acquired.message} Original request ${shortId(mutation.requestId)} remains unconfirmed. Check /status before retrying or pressing Esc to discard.`;
        return { kind: "uncertain", message, mutation };
      }
      return {
        kind: "refused",
        message: acquired.message,
        cell: makeCell("error", acquired.message),
        ...(mutation.restoreDraftOnRefusal ? { restoreDraft: mutation.restoreDraftOnRefusal } : {}),
      };
    }
    lease = acquired.lease;
  }

  const attemptedMutation: TuiPendingMutation = mutation.attempted ? mutation : { ...mutation, attempted: true };
  const headers = {
    ...(mutation.headers ?? {}),
    ...(lease ? { "X-Infinite-Control": lease.id } : {}),
  };

  try {
    const result = await api.json<Record<string, unknown>>(
      mutation.endpoint,
      mutation.body,
      signal,
      Object.keys(headers).length ? headers : undefined,
      mutation.method,
    );
    if (sessionAction?.kind === "answer") {
      const answerCheck = validateSessionAnswerReceipt(result, mutation.requestId);
      if (answerCheck.status === "uncertain") {
        const message = `Delivery is unconfirmed for ${mutation.label} (request ${shortId(mutation.requestId)}). Press Enter or /retry to resend this exact request, or check /status before pressing Esc.`;
        return { kind: "uncertain", message, mutation: attemptedMutation };
      }
      if (answerCheck.status === "refused") {
        return {
          kind: "refused",
          message: answerCheck.message,
          cell: makeCell("error", answerCheck.message),
          ...(mutation.restoreDraftOnRefusal ? { restoreDraft: mutation.restoreDraftOnRefusal } : {}),
        };
      }
    } else if (sessionAction) {
      if (validateSessionDeliveryReceipt(result, mutation.requestId) !== "delivered") {
        const message = `Delivery is unconfirmed for ${mutation.label} (request ${shortId(mutation.requestId)}). Press Enter or /retry to resend this exact request, or check /status before pressing Esc.`;
        return { kind: "uncertain", message, mutation: attemptedMutation };
      }
    }
    if (mutation.haltFormat === "engage") {
      const lines = haltEngageLines(result as unknown as HaltEngageResult);
      return { kind: "confirmed", result, cell: makeCell("host-receipt", `Confirmed ${mutation.label}`, lines) };
    }
    if (mutation.haltFormat === "release") {
      const lines = haltReleaseLines(result as unknown as HaltReleaseResult);
      return { kind: "confirmed", result, cell: makeCell("host-receipt", `Confirmed ${mutation.label}`, lines) };
    }
    let focus: TuiTaskFocus | undefined;
    if (mutation.onSuccessFocus && typeof result?.id === "string") {
      focus = {
        kind: mutation.onSuccessFocus.kind,
        id: result.id,
        title: clean(typeof result.title === "string" ? result.title : mutation.label) || result.id,
        projectLabel: mutation.onSuccessFocus.projectLabel,
      };
    }
    const summaryId = typeof result?.id === "string" ? ` · ${shortId(result.id)}` : "";
    const statusText = typeof result?.status === "string" ? ` (${clean(result.status)})` : "";
    const headline = focus
      ? `Started ${focus.kind} ${shortId(focus.id)} "${focus.title}" in ${focus.projectLabel}${statusText}`
      : `Confirmed ${mutation.label}${summaryId}${statusText}`;
    const cell = makeCell("host-receipt", headline, [`Request ${mutation.requestId}`], focus ? `${focus.kind}:${focus.id}` : undefined);
    return { kind: "confirmed", result, cell, ...(focus ? { focus } : {}) };
  } catch (error) {
    if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
      const ambiguous =
        error.status === 408 ||
        error.status === 429 ||
        (Boolean(mutation.attempted) && (error.status === 401 || error.status === 403));
      if (!ambiguous) {
        const message = clean(error.message);
        return {
          kind: "refused",
          message,
          cell: makeCell("error", message),
          ...(mutation.restoreDraftOnRefusal ? { restoreDraft: mutation.restoreDraftOnRefusal } : {}),
        };
      }
    }
    const message = `Delivery is unconfirmed for ${mutation.label} (request ${shortId(mutation.requestId)}). Press Enter or /retry to resend this exact request, or check /status before pressing Esc.`;
    return { kind: "uncertain", message, mutation: { ...attemptedMutation, phase: "uncertain" } };
  } finally {
    if (sessionAction) {
      await releaseSessionControl(api, sessionAction.sessionId, lease);
    }
  }
}
