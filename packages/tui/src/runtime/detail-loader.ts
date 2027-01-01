import type { SwarmModel } from "@infinite/attention/swarm";
import { currentDeepView } from "../state/store.js";
import type { LiveUpdate, SystemSubTab, WorkbenchApi, WorkbenchState } from "../state/types.js";
import type {
  InspectorDataBundle, RepositoryBriefData, SessionDetailData, SystemUnderstandingData, TeamInspectorData, TeamMemberView,
} from "../views/inspector-helpers.js";
import { swarmRows, type SwarmViewData } from "../views/swarm-rows.js";
import { loadChat, type ChatData } from "./chat-loader.js";
import {
  mapBehaviors, mapBrief, mapFiles, mapFuse, mapGoal, mapGoalMetrics, mapHalt, mapPermissionLog, mapPermissionStatus, mapProjectUsage, mapRepositoryBrief,
  mapSession, mapUnderstanding, mapUsage,
} from "./detail-mapping.js";
import { asNumber, asRecord, asString, mapRawTeamToInspectorData, readErrorText, readHttpErrorStatus } from "./runner-helpers.js";
import { loadSwarmContext } from "./swarm-context.js";

const INSPECTOR_REST_MS = 2_000;
const SYSTEM_REST_MS = 10_000;
const UNDERSTANDING_REST_MS = 60_000;
const BRIEF_WRITE_MS = 180_000;
const OMITTED_BRIEF_READS = 8;

export interface TeamBriefRules {
  readonly members: (team: TeamInspectorData) => readonly TeamMemberView[];
  readonly choose: <Row extends { readonly sessionId: string; readonly status: object }>(team: TeamInspectorData, rows: readonly Row[]) => Row | undefined;
}

export type SwarmReader = (signal: AbortSignal) => Promise<SwarmModel>;

interface Panel {
  readonly path: string;
  readonly label: string;
  readonly into: "team" | "goal" | "sessionDetail" | "briefs" | "usage" | "fuseHalt" | "permissions" | "understanding" | "swarm";
  readonly topics: readonly string[];
  readonly restMs: number;
  readonly polls?: boolean;
  readonly parent?: string;
  readonly read?: (signal: AbortSignal, last: object | undefined) => Promise<unknown>;
  readonly map: (raw: unknown) => object | null;
}

interface Slot {
  panel: Panel;
  data?: object;
  error?: string;
  abort?: AbortController;
  rest?: ReturnType<typeof setTimeout>;
  due?: boolean;
}

const briefPath = (sessionId: string) => `/sessions/${encodeURIComponent(sessionId)}/summary?status=1`;
const goalPath = (goalId: string) => `/goals/${encodeURIComponent(goalId)}`;

export class DetailLoader {
  private readonly slots = new Map<string, Slot>();
  private readonly writtenSummaries = new Map<string, unknown>();
  private readonly refreshing = new Set<string>();
  private suspended = false;

  constructor(private readonly api: WorkbenchApi, private readonly onChange: () => void, private readonly teamBriefs?: TeamBriefRules,
    private readonly readSwarm?: SwarmReader) {}

  show(state: WorkbenchState, entryVisible: boolean): void {
    const panels = this.visiblePanels(state, entryVisible);
    const wanted = new Set(panels.map(panel => panel.path));
    for (const [path, slot] of this.slots) {
      if (wanted.has(path)) continue;
      this.stop(slot);
      this.slots.delete(path);
    }
    for (const panel of panels) {
      const shown = this.slots.get(panel.path);
      if (shown) {
        shown.panel = panel;
        continue;
      }
      const slot: Slot = { panel };
      this.slots.set(panel.path, slot);
      this.start(slot);
    }
  }

  live(update: LiveUpdate): void {
    const topic = update.topic === "refetch" ? asString(asRecord(update.data)?.topic) : update.topic;
    for (const slot of this.slots.values()) {
      if (slot.panel.parent) continue;
      if (topic !== undefined && !slot.panel.topics.includes(topic) && !slot.error) continue;
      if (slot.abort || slot.rest) slot.due = true;
      else this.start(slot);
    }
  }

  data(state: WorkbenchState): InspectorDataBundle {
    const parts: Partial<Record<Panel["into"], object>> = {};
    const problems: string[] = [];
    for (const { panel, data, error } of this.slots.values()) {
      if (data) parts[panel.into] = { ...parts[panel.into], ...data };
      if (error) problems.push(data ? `Could not refresh ${panel.label}. The last loaded data is shown. ${error}` : `Could not load ${panel.label}: ${error}`);
    }
    const { team, goal, sessionDetail, briefs, understanding, swarm, ...system } = parts;
    const deep = currentDeepView(state), run = team as TeamInspectorData | undefined, loaded = (briefs ?? {}) as Record<string, object>;
    const workspace = understanding as SystemUnderstandingData | undefined, status = deep?.kind === "session" ? loaded[deep.sessionId] : undefined;
    return {
      ...(run && deep?.kind === "team" && run.id === deep.teamId ? { team: { ...run, brief: this.teamBrief(run, loaded) } } : {}),
      ...(goal && deep?.kind === "goal" && this.slots.has(goalPath(deep.goalId)) ? { goal } : {}),
      ...(sessionDetail && deep?.kind === "session"
        ? { sessionDetail: { ...sessionDetail, sessionId: deep.sessionId, ...(status ? { brief: mapBrief(status) } : {}) } } : {}),
      system: {
        ...system,
        ...(workspace ? { understanding: { ...workspace, repositories: workspace.repositories?.map(repository => ({ ...repository, ...loaded[repository.id] })) } } : {}),
      },
      ...(swarm ? { swarm } : {}),
      ...(problems.length > 0 ? { notice: problems.join(" · ") } : {}),
    };
  }

  clear(): void {
    for (const slot of this.slots.values()) this.stop(slot);
    this.slots.clear();
    this.writtenSummaries.clear();
  }

  suspend(suspended: boolean): void {
    this.suspended = suspended;
    for (const slot of this.slots.values()) if (suspended || !slot.panel.parent) this.start(slot);
  }

  async refreshBrief(state: WorkbenchState, signal: AbortSignal): Promise<string> {
    const deep = currentDeepView(state), { team, sessionDetail } = this.data(state);
    const shown = deep?.kind === "team" ? team?.brief : sessionDetail?.brief;
    const sessionId = deep?.kind === "session" ? deep.sessionId : shown?.sessionId;
    if (!sessionId) return shown?.error ?? "The Brief is not loaded. Open the Brief tab, then refresh it.";
    if (shown?.earlierRevision) return `${shown.earlierRevision} No agent of the current revision has a session that can write one.`;
    if (this.refreshing.has(sessionId)) return "The host is still writing this Brief.";
    this.refreshing.add(sessionId);
    const summary = await this.api.json<unknown>(`/sessions/${encodeURIComponent(sessionId)}/summary?after=0`, undefined, signal, undefined, undefined, BRIEF_WRITE_MS)
      .finally(() => this.refreshing.delete(sessionId));
    const written = { state: "ready", summary }, brief = mapBrief(written), slot = this.slots.get(briefPath(sessionId));
    if (!brief.summary) {
      return asNumber(asRecord(summary)?.messages) === 0 ? "This session has no recorded activity, so the host wrote no Brief." : "The host returned no Brief.";
    }
    if (brief.sessionSummary) this.writtenSummaries.set(sessionId, summary);
    if (slot) {
      slot.data = { [sessionId]: written };
      this.start(slot);
      this.onChange();
    }
    if (brief.sessionSummary) return "This host returned a session summary. It wrote no repository Brief.";
    return brief.generatedAt === shown?.generatedAt ? "The Brief is unchanged." : "Brief refreshed.";
  }

  private teamBrief(team: TeamInspectorData, loaded: Record<string, object>): RepositoryBriefData | undefined {
    const members = this.teamBriefs?.members(team);
    if (members?.length === 0) return { state: "unavailable", error: "No agent of this team has a session yet." };
    const settled = members?.every(({ sessionId = "" }) => {
      const slot = this.slots.get(briefPath(sessionId));
      return slot?.data || slot?.error;
    });
    if (!members || !settled) return undefined;
    const rows = members.flatMap(({ sessionId = "", role, revision }) => loaded[sessionId] ? [{ sessionId, role, revision, status: loaded[sessionId] }] : []);
    const chosen = this.teamBriefs!.choose(team, rows);
    return chosen && {
      ...mapBrief(chosen.status), sessionId: chosen.sessionId, authorRole: chosen.role,
      ...(chosen.revision !== team.revision ? { earlierRevision: `This Brief is from revision ${chosen.revision}. The team is at revision ${team.revision}.` } : {}),
    };
  }

  private briefPanel(sessionId: string, label: string): Panel {
    return {
      path: briefPath(sessionId), label, into: "briefs", topics: ["sessions"], restMs: SYSTEM_REST_MS, polls: true,
      map: raw => {
        const status = asRecord(raw);
        if (!status) throw new Error("The host returned no Brief status.");
        return { [sessionId]: status.state === "unavailable" ? { summary: this.writtenSummaries.get(sessionId), ...status } : status };
      },
    };
  }

  private understandingPanels(projectId: string | null): Panel[] {
    if (!projectId) return [];
    const base = `/project-groups/${encodeURIComponent(projectId)}/understanding`;
    const common = { topics: [], restMs: UNDERSTANDING_REST_MS, polls: true };
    const repositories = (this.slots.get(base)?.data as SystemUnderstandingData | undefined)?.repositories ?? [];
    return [
      { ...common, path: base, label: "Understanding", into: "understanding", map: mapUnderstanding },
      { ...common, path: `${base}/behaviors`, label: "the behavior checks", into: "understanding", map: mapBehaviors },
      ...repositories.filter(repository => repository.omitted).slice(0, OMITTED_BRIEF_READS).map(({ id, name }): Panel => {
        const path = `${base}/brief?repository=${encodeURIComponent(id)}`;
        return {
          ...common, polls: false, parent: base, path, label: `the Brief of ${name}`, into: "briefs", map: raw => ({ [id]: raw ? mapRepositoryBrief(raw) : { omitted: false } }),
          read: signal => this.api.json<unknown>(path, undefined, signal).catch(error => {
            if (readHttpErrorStatus(error) === 404 && !(error as { code?: unknown }).code) return null;
            throw error;
          }),
        };
      }),
    ];
  }

  private swarmPanels(state: WorkbenchState): Panel[] {
    const { readSwarm } = this;
    if (!readSwarm) return [];
    const common = { into: "swarm", topics: [], polls: true } as const;
    const model = (this.slots.get("swarm")?.data as SwarmViewData | undefined)?.model;
    const own: Panel = { ...common, path: "swarm", label: "the swarm", restMs: INSPECTOR_REST_MS, read: signal => readSwarm(signal), map: value => ({ model: value }) };
    return model && state.swarm.subView === "areas" ? [own, {
      ...common, path: "swarm/areas", label: "the code areas", restMs: SYSTEM_REST_MS, map: context => ({ context }),
      read: (signal, last) => loadSwarmContext(this.api, swarmRows(state, model), signal, (last as SwarmViewData | undefined)?.context),
    }] : [own];
  }

  private visiblePanels(state: WorkbenchState, entryVisible: boolean): Panel[] {
    const deep = currentDeepView(state);
    if (deep?.kind === "team") {
      const path = `/teams/${encodeURIComponent(deep.teamId)}`, entryId = deep.tab === "board" && entryVisible ? state.teamView.selectedEntryId : null;
      const run: Panel = {
        path, label: "the team", into: "team", topics: ["teams"], restMs: INSPECTOR_REST_MS,
        map: raw => mapRawTeamToInspectorData(raw, deep.teamId),
      };
      const team = this.slots.get(path)?.data as TeamInspectorData | undefined;
      if (deep.tab === "brief" && team) return [run, ...(this.teamBriefs?.members(team) ?? []).map(member => this.briefPanel(member.sessionId ?? "", `the Brief of ${member.title}`))];
      return entryId ? [run, {
        path: `${path}/entries/${encodeURIComponent(entryId)}`, label: "the entry", into: "team", topics: [], restMs: INSPECTOR_REST_MS,
        map: raw => ({ entryDetails: { [entryId]: { entryId, body: asRecord(raw)?.body } } }),
      }] : [run];
    }
    if (deep?.kind === "goal") {
      const path = goalPath(deep.goalId), common = { into: "goal", topics: ["teams"], polls: true } as const;
      return [
        { ...common, path, label: "the goal", restMs: INSPECTOR_REST_MS, map: mapGoal },
        { ...common, path: `${path}/metrics`, label: "the metric values", restMs: SYSTEM_REST_MS, map: mapGoalMetrics },
      ];
    }
    if (deep?.kind === "session") {
      const path = `/sessions/${encodeURIComponent(deep.sessionId)}`;
      const own: Panel = { path, label: "the session", into: "sessionDetail", topics: ["sessions"], restMs: INSPECTOR_REST_MS, map: raw => ({ session: mapSession(raw) }) };
      const loaded = (this.slots.get(path)?.data as SessionDetailData | undefined)?.session, session = loaded ?? state.sessions.items.find(item => item.id === deep.sessionId);
      if (deep.tab === "brief") return [own, this.briefPanel(deep.sessionId, "the Brief")];
      if (deep.tab === "chat" && loaded) return [own, {
        path: `${path}/messages`, label: "the chat", into: "sessionDetail", topics: ["sessions"], restMs: INSPECTOR_REST_MS, polls: true, map: asRecord,
        read: (signal, last) => loadChat(this.api, loaded, `${path}/messages`, signal, last as ChatData | undefined),
      }];
      return deep.tab === "files" && session && session.executionLocation !== "laptop" ? [own, {
        path: `/projects/${encodeURIComponent(session.projectId)}/files?limit=200`, label: "the project files", into: "sessionDetail", topics: [], restMs: INSPECTOR_REST_MS, map: mapFiles,
      }] : [own];
    }
    if (!deep && state.activeWorkspace === "swarm") return this.swarmPanels(state);
    if (deep || state.activeWorkspace !== "system") return [];
    const read = (path: string, label: string, into: Panel["into"], map: Panel["map"], topics = ["sessions"]): Panel => ({ path, label, into, topics, restMs: SYSTEM_REST_MS, map });
    const zone = `tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC")}`;
    const tabs: Record<SystemSubTab, Panel[]> = {
      resources: [],
      usage: [
        read("/usage", "usage", "usage", mapUsage),
        read(`/usage/daily?days=30&${zone}`, "daily usage", "usage", raw => ({ daily: asRecord(raw)?.days })),
        read(`/usage/projects?${zone}`, "project usage", "usage", mapProjectUsage),
      ],
      fuse: [
        read("/fuse", "the spend fuse", "fuseHalt", mapFuse, ["sessions", "teams"]),
        read("/halt", "the halt record", "fuseHalt", mapHalt, ["sessions", "teams"]),
      ],
      permissions: state.role === "viewer" ? [] : [
        read("/permissions/status", "the permission agent", "permissions", mapPermissionStatus),
        ...(state.role === "owner" ? [read("/permissions/log?limit=100", "the decision log", "permissions", mapPermissionLog)] : []),
      ],
      understanding: this.understandingPanels(state.activeProjectId),
    };
    return tabs[state.system.tab];
  }

  private stop(slot: Slot): void {
    slot.abort?.abort();
    slot.abort = undefined;
    clearTimeout(slot.rest);
    slot.rest = undefined;
    slot.due = false;
  }

  private start(slot: Slot): void {
    this.stop(slot);
    if (this.suspended) return;
    const abort = new AbortController();
    slot.abort = abort;
    const settle = (data: object | null | undefined, error?: string) => {
      if (slot.abort !== abort) return;
      abort.abort();
      if (data) slot.data = data;
      slot.error = data ? undefined : error ?? "The host returned no details.";
      slot.abort = undefined;
      slot.rest = setTimeout(() => {
        slot.rest = undefined;
        if (slot.due || slot.panel.polls) this.start(slot);
      }, slot.panel.restMs);
      if (data) for (const child of this.slots.values()) if (child.panel.parent === slot.panel.path) this.start(child);
      this.onChange();
    };
    const read = slot.panel.read?.(abort.signal, slot.data) ?? this.api.json<unknown>(slot.panel.path, undefined, abort.signal);
    read.then(slot.panel.map).then(data => settle(data), error => settle(undefined, readErrorText(error)));
  }
}
