import { currentDeepView } from "../state/store.js";
import type { LiveUpdate, SystemSubTab, WorkbenchApi, WorkbenchState } from "../state/types.js";
import type { InspectorDataBundle, SessionDetailData, TeamInspectorData } from "../views/inspector-helpers.js";
import {
  mapFiles, mapFuse, mapHalt, mapPermissionLog, mapPermissionStatus, mapProjectUsage, mapSession, mapUsage,
} from "./detail-mapping.js";
import { asRecord, asString, mapRawTeamToInspectorData, readErrorText } from "./runner-helpers.js";

const INSPECTOR_REST_MS = 2_000;
const SYSTEM_REST_MS = 10_000;

interface Panel {
  readonly path: string;
  readonly label: string;
  readonly into: "team" | "sessionDetail" | "usage" | "fuseHalt" | "permissions";
  readonly topics: readonly string[];
  readonly restMs: number;
  readonly map: (raw: unknown) => object | null;
}

interface Slot {
  readonly panel: Panel;
  data?: object;
  error?: string;
  abort?: AbortController;
  rest?: ReturnType<typeof setTimeout>;
  due?: boolean;
}

export class DetailLoader {
  private readonly slots = new Map<string, Slot>();

  constructor(private readonly api: WorkbenchApi, private readonly onChange: () => void) {}

  show(state: WorkbenchState, entryVisible: boolean): void {
    const panels = this.visiblePanels(state, entryVisible);
    const wanted = new Set(panels.map(panel => panel.path));
    for (const [path, slot] of this.slots) {
      if (wanted.has(path)) continue;
      this.stop(slot);
      this.slots.delete(path);
    }
    for (const panel of panels) {
      if (this.slots.has(panel.path)) continue;
      const slot: Slot = { panel };
      this.slots.set(panel.path, slot);
      this.start(slot);
    }
  }

  live(update: LiveUpdate): void {
    const topic = update.topic === "refetch" ? asString(asRecord(update.data)?.topic) : update.topic;
    for (const slot of this.slots.values()) {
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
    const { team, sessionDetail, ...system } = parts;
    const deep = currentDeepView(state), run = team as TeamInspectorData | undefined;
    return {
      ...(run && deep?.kind === "team" && run.id === deep.teamId ? { team: run } : {}),
      ...(sessionDetail && deep?.kind === "session" ? { sessionDetail: { ...sessionDetail, sessionId: deep.sessionId } } : {}),
      system,
      ...(problems.length > 0 ? { notice: problems.join(" · ") } : {}),
    };
  }

  clear(): void {
    for (const slot of this.slots.values()) this.stop(slot);
    this.slots.clear();
  }

  private visiblePanels(state: WorkbenchState, entryVisible: boolean): Panel[] {
    const deep = currentDeepView(state);
    if (deep?.kind === "team") {
      const path = `/teams/${encodeURIComponent(deep.teamId)}`, entryId = deep.tab === "board" && entryVisible ? state.teamView.selectedEntryId : null;
      const run: Panel = {
        path, label: "the team", into: "team", topics: ["teams"], restMs: INSPECTOR_REST_MS,
        map: raw => mapRawTeamToInspectorData(raw, deep.teamId),
      };
      return entryId ? [run, {
        path: `${path}/entries/${encodeURIComponent(entryId)}`, label: "the entry", into: "team", topics: [], restMs: INSPECTOR_REST_MS,
        map: raw => ({ entryDetails: { [entryId]: { entryId, body: asRecord(raw)?.body } } }),
      }] : [run];
    }
    if (deep?.kind === "session") {
      const path = `/sessions/${encodeURIComponent(deep.sessionId)}`;
      const own: Panel = { path, label: "the session", into: "sessionDetail", topics: ["sessions"], restMs: INSPECTOR_REST_MS, map: raw => ({ session: mapSession(raw) }) };
      const session = (this.slots.get(path)?.data as SessionDetailData | undefined)?.session ?? state.sessions.items.find(item => item.id === deep.sessionId);
      return deep.tab === "files" && session && session.executionLocation !== "laptop" ? [own, {
        path: `/projects/${encodeURIComponent(session.projectId)}/files?limit=200`, label: "the project files", into: "sessionDetail", topics: [], restMs: INSPECTOR_REST_MS, map: mapFiles,
      }] : [own];
    }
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
      understanding: [],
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
    const abort = new AbortController();
    slot.abort = abort;
    const settle = (data: object | null | undefined, error?: string) => {
      if (slot.abort !== abort) return;
      if (data) slot.data = data;
      slot.error = data ? undefined : error ?? "The host returned no details.";
      slot.abort = undefined;
      slot.rest = setTimeout(() => {
        slot.rest = undefined;
        if (slot.due) this.start(slot);
      }, slot.panel.restMs);
      this.onChange();
    };
    this.api.json<unknown>(slot.panel.path, undefined, abort.signal).then(slot.panel.map).then(data => settle(data), error => settle(undefined, readErrorText(error)));
  }
}
