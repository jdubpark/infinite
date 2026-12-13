import type { Prompt } from "@infinite/attention";
import type { QueueDecision } from "./decision-queue.js";
import type { MissionProgressCheck } from "./mission-progress.js";
import type { Mission, MissionDecision } from "./mission-types.js";
import { recommendationLine } from "./question-recommendation.js";
import type { TeamRun, TeamView } from "./team-types.js";
import type {
  TuiAuthorityKind, TuiFocusedDetail, TuiHostSnapshot, TuiObserverMemory,
  TuiOpenPrompt, TuiState, TuiTaskFocus, TuiTranscriptCell,
} from "./tui-types.js";
import type { RunAssessment } from "./verdict-types.js";

type Detail<K extends TuiFocusedDetail["kind"]> = Extract<TuiFocusedDetail, { kind: K }>;
type QueuedSession = Extract<QueueDecision, { kind: "session" }>;
type Observation = Pick<TuiTranscriptCell, "authority" | "headline" | "lines"> & { key: string };

const MAX_FINGERPRINTS = 512;

const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
const shortId = (id: string) => clean(id).slice(0, 8);
const parts = (...values: (string | undefined)[]) => values.filter(Boolean).join(" · ");

function recordOf(detail: TuiFocusedDetail) {
  switch (detail.kind) {
    case "mission": return detail.mission;
    case "team": return detail.team;
    case "goal": return detail.goal;
    case "session": return detail.session;
  }
}

function observation(key: string, authority: TuiAuthorityKind, headline: string, ...lines: (string | undefined)[]): Observation {
  return { key, authority, headline: clean(headline), lines: lines.filter((line): line is string => Boolean(line)).map(clean) };
}

function cell(item: Observation, identity: string, at: string): TuiTranscriptCell {
  return { id: clean(`${identity}:${item.key}:${at}`), at: clean(at), taskIdentity: clean(identity),
    authority: item.authority, headline: item.headline, lines: item.lines };
}

export function createObserverMemory(): TuiObserverMemory {
  return { initialized: false, seenDecisionKeys: new Set(), seenReviewTaskIds: new Set(),
    missionFingerprints: new Map(), teamFingerprints: new Map(), goalFingerprints: new Map(), sessionFingerprints: new Map() };
}

function missionPrompt(mission: Mission, decision: MissionDecision): TuiOpenPrompt {
  const { id: decisionId, question, options, answerMode, recommendation } = decision;
  return { kind: "mission", key: `mission:${mission.id}:${decisionId}`, missionId: mission.id,
    decisionId, revision: mission.revision, title: mission.title, question, options, answerMode, recommendation };
}

function teamPrompt(teamId: string, title: string, revision: number, decision: TeamRun["decisions"][number], held?: boolean): TuiOpenPrompt {
  const { id: decisionId, question, options, answerMode, recommendation } = decision;
  return { kind: "team", key: `team:${teamId}:${decisionId}`, teamId, decisionId, revision, title,
    question, options, answerMode, recommendation, ...(held ? { held } : {}) };
}

function sessionPrompt(sessionId: string, title: string, prompt: Prompt, terminalOnly = false): TuiOpenPrompt {
  return { kind: "session", key: `session:${sessionId}:${prompt.id}`, sessionId, promptId: prompt.id, title,
    question: prompt.title, detail: prompt.detail, options: prompt.options, acceptsText: prompt.acceptsText,
    terminalOnly, destructivePattern: prompt.destructive?.pattern };
}

function missionOwnsSession(snapshot: TuiHostSnapshot, mission: Mission, item: QueuedSession): boolean {
  const id = item.origin.id;
  const session = snapshot.sessions.find(candidate => candidate.id === id);
  if (session?.managedBy) return session.managedBy.missionId === mission.id;
  const runId = item.origin.team?.id ?? session?.team?.runId;
  return mission.coordinator?.sessionId === id || runId === mission.id
    || Boolean(runId && mission.subtasks.some(subtask => subtask.teamId === runId));
}

function focusedPrompt(detail: TuiFocusedDetail, snapshot?: TuiHostSnapshot): TuiOpenPrompt | null {
  const queue = snapshot?.decisionQueue ?? [];
  switch (detail.kind) {
    case "mission": {
      const decision = detail.mission.decisions.find(item => !item.answer);
      if (decision) return missionPrompt(detail.mission, decision);
      const child = queue.find((item): item is QueuedSession =>
        item.kind === "session" && Boolean(snapshot && missionOwnsSession(snapshot, detail.mission, item)));
      return child ? sessionPrompt(child.origin.id, child.origin.title, child.prompt, child.terminalOnly) : null;
    }
    case "team": {
      const { team } = detail;
      if (team.missionId) return null;
      const decision = team.decisions.find(item => !item.answer && item.revision === team.revision);
      if (!decision) return null;
      const match = queue.find(item => item.kind === "team" && item.origin.id === team.id && item.decision.id === decision.id && item.revision === team.revision);
      return teamPrompt(team.id, team.title, team.revision, decision, match?.kind === "team" && match.held);
    }
    case "goal": {
      const match = queue.find(item => item.kind === "team" && item.origin.id === detail.goal.activeTeamId);
      return match?.kind === "team" ? teamPrompt(match.origin.id, match.origin.title, match.revision, match.decision, match.held) : null;
    }
    case "session": {
      const { session } = detail;
      const match = queue.find(item => item.kind === "session" && item.origin.id === session.id);
      if (match?.kind === "session") return sessionPrompt(session.id, session.title, match.prompt, match.terminalOnly);
      const attention = session.attention;
      return attention?.state === "needs-you" && attention.prompt ? sessionPrompt(session.id, session.title, attention.prompt) : null;
    }
  }
}

function matchPreferredPrompt(
  snapshot: TuiHostSnapshot,
  focus: TuiTaskFocus,
  detail: TuiFocusedDetail | undefined,
  preferred: TuiOpenPrompt | null | undefined,
): TuiOpenPrompt | null {
  if (!preferred) return null;
  const queue = snapshot.decisionQueue;
  if (detail?.kind === "mission" && focus.kind === "mission" && detail.mission.id === focus.id) {
    if (preferred.kind === "mission" && preferred.missionId === detail.mission.id) {
      const decision = detail.mission.decisions.find(item => item.id === preferred.decisionId && !item.answer);
      if (decision) return missionPrompt(detail.mission, decision);
    }
    if (preferred.kind === "session") {
      const child = queue.find(
        (item): item is QueuedSession =>
          item.kind === "session" &&
          item.origin.id === preferred.sessionId &&
          item.prompt.id === preferred.promptId &&
          missionOwnsSession(snapshot, detail.mission, item),
      );
      if (child) return sessionPrompt(child.origin.id, child.origin.title, child.prompt, child.terminalOnly);
    }
  }
  if (detail?.kind === "team" && focus.kind === "team" && detail.team.id === focus.id && !detail.team.missionId) {
    if (preferred.kind === "team" && preferred.teamId === detail.team.id) {
      const decision = detail.team.decisions.find(
        item => item.id === preferred.decisionId && !item.answer && item.revision === detail.team.revision,
      );
      if (decision) {
        const match = queue.find(
          item =>
            item.kind === "team" &&
            item.origin.id === detail.team.id &&
            item.decision.id === decision.id &&
            item.revision === detail.team.revision,
        );
        return teamPrompt(detail.team.id, detail.team.title, detail.team.revision, decision, match?.kind === "team" && match.held);
      }
    }
  }
  if (detail?.kind === "goal" && focus.kind === "goal" && detail.goal.id === focus.id && preferred.kind === "team") {
    const match = queue.find(
      item =>
        item.kind === "team" &&
        item.origin.id === detail.goal.activeTeamId &&
        item.origin.id === preferred.teamId &&
        item.decision.id === preferred.decisionId,
    );
    if (match?.kind === "team") return teamPrompt(match.origin.id, match.origin.title, match.revision, match.decision, match.held);
  }
  if (focus.kind === "session" && preferred.kind === "session" && preferred.sessionId === focus.id) {
    const match = queue.find(
      item => item.kind === "session" && item.origin.id === focus.id && item.prompt.id === preferred.promptId,
    );
    if (match?.kind === "session") return sessionPrompt(focus.id, match.origin.title, match.prompt, match.terminalOnly);
    if (detail?.kind === "session" && detail.session.id === focus.id) {
      const attention = detail.session.attention;
      if (attention?.state === "needs-you" && attention.prompt?.id === preferred.promptId) {
        return sessionPrompt(detail.session.id, detail.session.title, attention.prompt);
      }
    }
  }
  return null;
}

export function deriveOpenPrompt(
  snapshot: TuiHostSnapshot,
  focus: TuiTaskFocus | null,
  preferred?: TuiOpenPrompt | null,
): TuiOpenPrompt | null {
  if (!focus) return null;
  const detail = snapshot.focusedDetail;
  const matchedDetail = detail?.kind === focus.kind && recordOf(detail).id === focus.id ? detail : undefined;
  const pinned = matchPreferredPrompt(snapshot, focus, matchedDetail, preferred);
  if (pinned) return pinned;
  if (matchedDetail) return focusedPrompt(matchedDetail, snapshot);
  const match = snapshot.decisionQueue.find(item => item.kind === "session" && focus.kind === "session" && item.origin.id === focus.id);
  return match?.kind === "session" ? sessionPrompt(match.origin.id, match.origin.title, match.prompt, match.terminalOnly) : null;
}

function promptObservation(prompt: TuiOpenPrompt): Observation {
  if (prompt.kind === "session") {
    return observation(prompt.key, "decision-needed", prompt.question, prompt.detail,
      prompt.destructivePattern && `Destructive pattern: ${prompt.destructivePattern}`,
      ...prompt.options.map((option, i) => `${i + 1}. ${option.label}`),
      prompt.terminalOnly ? `Use /attach to answer in session ${shortId(prompt.sessionId)}.` : undefined);
  }
  return observation(`${prompt.key}:${prompt.revision}`, "decision-needed", prompt.question,
    prompt.recommendation && recommendationLine(prompt.recommendation),
    ...prompt.options.map((label, i) => `${i + 1}. ${label}`),
    prompt.answerMode === "multiple" ? "Choose one or more options." : undefined,
    prompt.kind === "team" && prompt.held ? "The team is on hold." : undefined);
}

function checkObservation(scope: string, label: string, check: MissionProgressCheck, command?: string): Observation {
  const isStale = Boolean((check as { stale?: boolean }).stale);
  return observation(`check:${scope}:${check.revision}:${check.startedAt}:${command ?? ""}`, isStale ? "agent-claim" : "host-receipt",
    parts(`${label} check ${isStale ? `${check.status} (stale)` : check.status}`, `revision ${check.revision}`,
      check.round !== undefined ? `round ${check.round}` : undefined,
      check.headCommit && shortId(check.headCommit), check.exitCode != null ? `exit ${check.exitCode}` : undefined), command);
}

function missionObservations({ mission, progress }: Detail<"mission">): Observation[] {
  const items = [observation("status", "host-receipt",
    parts(`Mission ${shortId(mission.id)} "${mission.title}"`, mission.status, `revision ${mission.revision}`),
    parts(mission.groupName, mission.repoProjectIds.join(", ")), mission.objective)];
  if (mission.reason) items.push(observation("reason", "agent-claim", "Reported mission reason", mission.reason));
  if (mission.coordinator) items.push(observation("coordinator", "host-receipt",
    parts(`Coordinator ${shortId(mission.coordinator.sessionId)}`, mission.coordinator.status)));
  if (mission.dispatchSummary) items.push(observation("dispatch", "agent-claim", "Dispatch summary", mission.dispatchSummary));
  const progressSnapshot = progress?.missionId === mission.id && progress.snapshot.mission.id === mission.id ? progress.snapshot : undefined;
  for (const task of mission.subtasks) {
    items.push(observation(`task:${task.id}`, "agent-claim", parts(`Subtask ${task.id} "${task.title}"`, task.status),
      parts(task.repoProjectId, task.teamId && `team ${shortId(task.teamId)}`, task.teamStatus), task.finalEvidence?.reason));
    const child = progressSnapshot?.subtasks.find(row => row.id === task.id)?.child;
    if (child?.kind !== "linked" || !task.teamId || child.runId !== task.teamId
      || child.missionId !== mission.id || child.projectId !== task.repoProjectId) continue;
    for (const check of child.checks) items.push(checkObservation(child.runId, `Subteam ${shortId(child.runId)}`, check));
  }
  if (mission.result) items.push(observation(`result:${mission.result.at}`, "agent-claim",
    `Mission result (agent report) · revision ${mission.result.revision}`, mission.result.summary));
  return items;
}

function teamObservations({ team, entries, brief }: Detail<"team">): Observation[] {
  const items = [observation("status", "host-receipt",
    parts(`Team ${shortId(team.id)} "${team.title}"`, team.status, `revision ${team.revision}`),
    parts(team.projectId, team.branch && `branch ${team.branch}`, team.headCommit && `head ${shortId(team.headCommit)}`),
    team.objective)];
  if (team.reason) items.push(observation("reason", "agent-claim", "Reported team reason", team.reason));
  const view: TeamRun & Pick<TeamView, "waitReasons"> = team;
  const waits = view.waitReasons ?? [];
  if (waits.length) items.push(observation("wait", "host-receipt", "Wait reasons",
    ...waits.map(reason => parts(reason.kind, reason.summary))));
  for (const check of team.checks) {
    const command = [check.command.command, ...check.command.args].join(" ");
    items.push(checkObservation(team.id, "Team", check, command));
  }
  for (const member of team.members.filter(member => member.revision === team.revision)) {
    items.push(observation(`member:${member.memberId}`, "agent-claim",
      parts(member.role, member.title, member.status, member.taskId),
      parts(member.lastActivityAt && `last activity ${member.lastActivityAt}`, member.stalledAt && `stalled since ${member.stalledAt}`,
        member.spinnerOnlySince && `spinner-only since ${member.spinnerOnlySince}`, member.stoppedReason)));
  }
  for (const task of team.tasks) items.push(observation(`task:${task.id}`, "agent-claim",
    parts(`Task ${task.id} "${task.title}"`, task.status), task.summary));
  for (const entry of entries) {
    if (entry.runId !== team.id) continue;
    const authority = entry.authority === "claim" ? "agent-claim" : entry.authority === "receipt" ? "host-receipt" : "owner-input";
    items.push(observation(`entry:${entry.entryId}`, authority,
      parts(`Blackboard #${entry.seq}`, entry.authorRole ?? entry.author, entry.kind, entry.state), entry.summary));
  }
  if (team.pullRequest) items.push(observation("pr", "agent-claim",
    `Reported pull request · ${team.pullRequest.pullRequestUrl}`, team.pullRequest.summary, `Head ${team.pullRequest.headCommit}`));
  if (team.deliveryReceipt) items.push(observation("delivery", "agent-claim", "Delivery (agent report)",
    team.deliveryReceipt.summary, parts(team.deliveryReceipt.pullRequestUrl, `merge ${team.deliveryReceipt.mergeCommit}`)));
  if (team.noChange) items.push(observation("no-change", "agent-claim", "No-change report", team.noChange.summary));
  if (team.review) items.push(observation("review", "agent-claim",
    parts("Reviewer report", team.review.verdict, `revision ${team.review.revision}`), team.review.summary));
  if (team.brief) items.push(observation("team-brief", "agent-claim", `Team brief · ${team.brief.title}`, team.brief.problem, team.brief.expectedOutcome));
  const summary = brief?.summary?.repository?.brief?.summary || brief?.summary?.text;
  if (summary) items.push(observation("session-brief", "agent-claim", "Session brief", summary));
  return items;
}

type Assessment = Pick<RunAssessment, "result" | "evaluatorResult" | "counts" | "reason" | "verdictId" | "head">;

function verdictObservation(cycle: number, assessment: Assessment): Observation {
  const { met, notMet, inconclusive, pendingOwner } = assessment.counts;
  return observation(`assessment:${assessment.verdictId}`, "evaluator-assessment",
    `Cycle ${cycle} provisional evaluator assessment · ${assessment.result}`,
    `${met} met · ${notMet} not-met · ${inconclusive} inconclusive · ${pendingOwner} pending-owner`,
    parts(assessment.head && `head ${shortId(assessment.head)}`, assessment.reason),
    assessment.evaluatorResult && assessment.evaluatorResult !== assessment.result ? `Evaluator reported ${assessment.evaluatorResult}.` : undefined);
}

function goalObservations({ goal, verdicts }: Detail<"goal">): Observation[] {
  const items = [observation("status", "host-receipt", parts(`Goal ${shortId(goal.id)} "${goal.title}"`, goal.status, `revision ${goal.revision}`),
    parts(goal.projectId, goal.activeTeamId && `active team ${shortId(goal.activeTeamId)}`),
    goal.objective, goal.successCriteria && `Success criteria: ${goal.successCriteria}`)];
  if (goal.reason) items.push(observation("reason", "agent-claim", "Reported goal reason", goal.reason));
  for (const cycle of goal.cycles) {
    items.push(observation(`cycle:${cycle.cycle}`, "host-receipt",
      parts(`Cycle ${cycle.cycle}`, cycle.status, cycle.class, `team ${shortId(cycle.teamId)}`)));
    if (cycle.reason) items.push(observation(`cycle-reason:${cycle.cycle}`, "agent-claim", `Cycle ${cycle.cycle} reported reason`, cycle.reason));
    if (cycle.assessment && !verdicts.some(item => item.verdictId === cycle.assessment?.verdictId)) {
      items.push(verdictObservation(cycle.cycle, cycle.assessment));
    }
  }
  for (const verdict of verdicts) items.push(verdictObservation(verdict.cycle, verdict));
  for (const outcome of goal.outcomes) items.push(observation(`owner:${outcome.at}`, "owner-input",
    `Owner assessment · ${outcome.result}`, outcome.summary, outcome.evidence));
  return items;
}

function sessionObservations({ session, conversationSnapshot }: Detail<"session">): Observation[] {
  const location = session.execution?.location ?? session.executionLocation ?? session.runtime?.location ?? (session.workspace ? "laptop" : "unspecified");
  const items = [observation("status", "host-receipt",
    parts(`Session ${shortId(session.id)} "${session.title}"`, session.status, session.provider),
    parts(`Execution: ${location}`, session.execution?.state, session.runtime?.transport, session.projectId,
      session.accountId && `account ${session.accountId}`,
      session.providerInstanceId && `instance ${session.providerInstanceId}`,
      session.quotaPoolId && `pool ${session.quotaPoolId}`),
    session.execution?.reason, session.exitCode !== undefined ? `Process exit code ${session.exitCode}` : undefined,
    session.outputTailIncomplete ? "The recorded output tail is incomplete." : undefined)];
  const attention = session.attention;
  if (attention) {
    items.push(observation("attention", "agent-claim", parts("Attention", attention.state, attention.now),
      attention.spinnerOnlySince && `Spinner-only since ${attention.spinnerOnlySince}`));
    if (attention.lastTool) items.push(observation(`tool:${attention.lastTool.at}`, "agent-claim",
      `Tool · ${attention.lastTool.tool}`, attention.lastTool.summary));
    if (attention.lastMessage && !conversationSnapshot?.messages.length) {
      items.push(observation("message", "agent-claim", "Agent message", attention.lastMessage));
    }
  }
  if (conversationSnapshot) {
    if (conversationSnapshot.activeTurn?.working) {
      const turn = conversationSnapshot.activeTurn;
      items.push(observation("turn", "agent-claim", parts("Active turn", turn.state, turn.lastTool?.tool), turn.lastTool?.summary));
    }
    const cmd = conversationSnapshot.commandOutput;
    if (cmd && (cmd.frameCount > 0 || cmd.bufferedBytes > 0)) {
      items.push(observation("command-output", "host-receipt",
        parts("Command output buffer", `${cmd.frameCount} frames`, `${cmd.bufferedBytes} B`, cmd.truncated ? "truncated" : undefined),
        cmd.updatedAt ? `Latest frame #${cmd.latestFrameSeq} at ${cmd.updatedAt}` : undefined));
    }
    for (const req of conversationSnapshot.pendingRequests) {
      items.push(observation(`pending:${req.promptId}`, "decision-needed",
        parts(`Pending ${req.kind}`, req.title),
        req.detail,
        req.tool ? `Tool: ${req.tool}` : undefined,
        req.destructive ? "Destructive action confirmation" : undefined,
        ...req.options.map((opt, idx) => `${idx + 1}. ${opt.label}`),
        req.acceptsText ? "Accepts text reply" : undefined));
    }
    for (const msg of conversationSnapshot.messages.slice(-20)) {
      const authority: TuiAuthorityKind = msg.role === "user" ? "owner-input" : "agent-claim";
      const headline = msg.role === "user"
        ? "Owner input"
        : msg.role === "tool"
          ? parts("Tool", msg.toolName ?? "tool")
          : "Assistant";
      items.push(observation(`msg:${msg.id}`, authority, headline, msg.text));
    }
  }
  return items;
}

function detailObservations(detail: TuiFocusedDetail): Observation[] {
  switch (detail.kind) {
    case "mission": return missionObservations(detail);
    case "team": return teamObservations(detail);
    case "goal": return goalObservations(detail);
    case "session": return sessionObservations(detail);
  }
}

const statusHints = {
  mission: "/watch subtask progress · /board all tasks · /inbox decisions",
  team: "/watch team summary · /logs member activity · /board evidence · /pull integrated branch",
  goal: "/watch active cycle · /board all tasks · /inbox decisions",
  session: "/attach live terminal · /inbox decisions",
};

export function formatFocusedStatusCells(detail: TuiFocusedDetail, nowIso = new Date().toISOString()): TuiTranscriptCell[] {
  const identity = `${detail.kind}:${recordOf(detail).id}`;
  const items = detailObservations(detail);
  if (detail.kind === "mission") {
    const { mission } = detail;
    items.push(observation("limits", "host-receipt", `Deadline ${mission.deadlineAt} · up to ${mission.maxSubtasks} subtasks`));
    for (const d of mission.decisions.filter(d => !d.answer)) items.push(promptObservation(missionPrompt(mission, d)));
  } else if (detail.kind === "team") {
    const { team } = detail;
    if (!team.missionId) {
      for (const decision of team.decisions.filter(d => !d.answer && d.revision === team.revision)) {
        items.push(promptObservation(teamPrompt(team.id, team.title, team.revision, decision)));
      }
    }
  } else if (detail.kind === "goal") {
    const { goal } = detail;
    items.push(observation("limits", "host-receipt", parts(`Deadline ${goal.deadlineAt}`, `${goal.memberCount} members`),
      goal.allowedPaths?.length ? `Allowed paths: ${goal.allowedPaths.join(", ")}` : undefined));
  } else {
    const prompt = focusedPrompt(detail);
    if (prompt) {
      const idx = prompt.kind === "session" ? items.findIndex(item => item.key === `pending:${prompt.promptId}`) : -1;
      if (idx >= 0) items.splice(idx, 1);
      items.push(promptObservation(prompt));
    }
  }
  items.push(observation("shortcuts", "system-notice", statusHints[detail.kind]));
  return items.map(item => cell(item, identity, nowIso));
}

function belongsToFocus(item: QueueDecision, focus: TuiTaskFocus | null, snapshot: TuiHostSnapshot): boolean {
  if (!focus) return false;
  if (item.kind === focus.kind && item.origin.id === focus.id) return true;
  if (item.kind === "session" && focus.kind === "team" && item.origin.team?.id === focus.id) return true;
  const detail = snapshot.focusedDetail;
  if (detail?.kind !== focus.kind || recordOf(detail).id !== focus.id) return false;
  if (item.kind === "team" && detail.kind === "goal") return item.origin.id === detail.goal.activeTeamId;
  return item.kind === "session" && detail.kind === "mission" && missionOwnsSession(snapshot, detail.mission, item);
}

export function observeHostSnapshot(
  memory: TuiObserverMemory,
  snapshot: TuiHostSnapshot,
  focus: TuiTaskFocus | null,
  nowIso = new Date().toISOString(),
  preferredPrompt?: TuiOpenPrompt | null,
): TuiTranscriptCell[] {
  const cells: TuiTranscriptCell[] = [];
  const identity = focus ? `${focus.kind}:${focus.id}` : undefined;
  for (const decision of snapshot.decisionQueue) {
    if (memory.seenDecisionKeys.has(decision.key)) continue;
    memory.seenDecisionKeys.add(decision.key);
    if (!memory.initialized || belongsToFocus(decision, focus, snapshot)) continue;
    const id = shortId(decision.origin.id);
    const notice = observation(decision.key, "decision-needed",
      `Background ${decision.kind} ${id} "${decision.origin.title}" needs your input · /inbox or @${id}`);
    cells.push(cell(notice, `${decision.kind}:${decision.origin.id}`, nowIso));
  }
  for (const task of snapshot.tasks) {
    if (task.bucket !== "review" || memory.seenReviewTaskIds.has(task.identity)) continue;
    memory.seenReviewTaskIds.add(task.identity);
    if (!memory.initialized || (task.kind === focus?.kind && task.id === focus.id)) continue;
    cells.push(cell(observation("review", "host-receipt",
      `Task ready for review: ${task.kind} ${shortId(task.id)} "${task.title}"`), task.identity, nowIso));
  }
  memory.initialized = true;
  const focusChanged = memory.focusedIdentity !== identity;
  memory.focusedIdentity = identity;
  if (!focus || !identity) return cells;
  const stored = memory[`${focus.kind}Fingerprints`];
  if (focusChanged) stored.delete(focus.id);
  const detail = snapshot.focusedDetail;
  if (detail?.kind !== focus.kind || recordOf(detail).id !== focus.id) return cells;
  const fingerprints = new Map<string, string>(JSON.parse(stored.get(focus.id) ?? "[]") as [string, string][]);
  const items = detailObservations(detail);
  const prompt = deriveOpenPrompt(snapshot, focus, preferredPrompt);
  if (prompt) {
    if (prompt.kind === "session") {
      const idx = items.findIndex(item => item.key === `pending:${prompt.promptId}`);
      if (idx >= 0) items.splice(idx, 1);
    }
    items.push(promptObservation(prompt));
  } else fingerprints.delete("open-prompt");
  if (!items.some(item => item.key === "wait")) fingerprints.delete("wait");
  for (const existingKey of [...fingerprints.keys()]) {
    if (existingKey.startsWith("pending:") && !items.some(item => item.key === existingKey)) {
      fingerprints.delete(existingKey);
    }
  }
  for (const item of items) {
    const key = item.authority === "decision-needed" && !item.key.startsWith("pending:") ? "open-prompt" : item.key;
    const fingerprint = JSON.stringify(item);
    if (fingerprints.get(key) === fingerprint) {
      fingerprints.delete(key);
      fingerprints.set(key, fingerprint);
      continue;
    }
    cells.push(cell(item, identity, nowIso));
    fingerprints.delete(key);
    fingerprints.set(key, fingerprint);
  }
  if (fingerprints.size > MAX_FINGERPRINTS) {
    for (const existingKey of fingerprints.keys()) {
      if (fingerprints.size <= MAX_FINGERPRINTS) break;
      if (existingKey.startsWith("pending:")) continue;
      fingerprints.delete(existingKey);
    }
  }
  stored.set(focus.id, JSON.stringify([...fingerprints]));
  return cells;
}

export function evaluateFocusSteering(state: TuiState): { ok: true } | { ok: false; reason: string } {
  const { focus, snapshot } = state;
  if (!focus) return { ok: false, reason: "No task is focused." };
  if (snapshot.role !== "owner" && snapshot.role !== "controller") {
    return { ok: false, reason: "Steering requires an owner or controller device." };
  }
  if (snapshot.pollError) {
    return { ok: false, reason: snapshot.pollError };
  }
  const detail = snapshot.focusedDetail;
  const matchedDetail = detail && detail.kind === focus.kind && recordOf(detail).id === focus.id ? detail : undefined;
  if (focus.kind === "mission") {
    if (snapshot.role !== "owner") {
      return { ok: false, reason: "Steering a mission requires an owner device." };
    }
    const status = matchedDetail?.kind === "mission"
      ? matchedDetail.mission.status
      : snapshot.tasks.find(t => t.kind === "mission" && t.id === focus.id)?.status;
    if (!status || !["planning", "working", "needs-input"].includes(status)) {
      return { ok: false, reason: `Focused mission ${shortId(focus.id)} is ${status ?? "unavailable"}. Resume it or press Esc / /new to start a new task.` };
    }
    return { ok: true };
  }
  if (focus.kind === "goal") {
    const status = matchedDetail?.kind === "goal"
      ? matchedDetail.goal.status
      : snapshot.tasks.find(t => t.kind === "goal" && t.id === focus.id)?.status;
    if (!status || !["running", "needs-input"].includes(status)) {
      return { ok: false, reason: `Focused goal ${shortId(focus.id)} is ${status ?? "unavailable"}. Resume it or press Esc / /new to start a new task.` };
    }
    return { ok: true };
  }
  if (focus.kind === "team") {
    if (matchedDetail?.kind === "team") {
      if (matchedDetail.team.missionId) {
        return { ok: false, reason: `This subteam belongs to mission ${shortId(matchedDetail.team.missionId)}. Focus the mission to steer.` };
      }
      if (matchedDetail.team.goal) {
        return { ok: false, reason: `This team run belongs to goal ${shortId(matchedDetail.team.goal.id)}. Focus the goal to steer.` };
      }
      if (matchedDetail.team.deliveryReceipt || ["ready-for-review", "delivering", "merged", "no-change", "cancelled"].includes(matchedDetail.team.status)) {
        return { ok: false, reason: `Focused team ${shortId(focus.id)} is ${matchedDetail.team.status}. Press Esc or /new to start a new task.` };
      }
      return { ok: true };
    }
    const status = snapshot.tasks.find(t => t.kind === "team" && t.id === focus.id)?.status;
    if (status && ["ready-for-review", "delivering", "merged", "no-change", "cancelled"].includes(status)) {
      return { ok: false, reason: `Focused team ${shortId(focus.id)} is ${status}. Press Esc or /new to start a new task.` };
    }
    return { ok: true };
  }
  const session =
    matchedDetail?.kind === "session"
      ? matchedDetail.session
      : snapshot.sessions.find(item => item.id === focus.id);
  if (!session) {
    return { ok: false, reason: `Session ${shortId(focus.id)} is not available.` };
  }
  if (session.managedBy || session.team) {
    return { ok: false, reason: "This session belongs to a mission or team. Focus the owning mission or team to steer." };
  }
  if (session.status !== "running") {
    return { ok: false, reason: `Focused session ${shortId(focus.id)} is ${session.status}. Press Esc or /new to start a new task.` };
  }
  return { ok: true };
}
