import test from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { isTargetLocked } from "../packages/tui/src/state/actions.js";
import {
  buildDecisionSubmitRequest, DECISION_DRIFT_NOTICE,
  activeQueueDecision, decisionTargetKey, isAcceptOptionRole, isDestructiveSessionDecision,
  isTerminalOnlyDecision, selectableOptions, selectionShape,
} from "../packages/tui/src/state/decision-queue.js";
import {
  boardItemIdentity, canRolePerformMutation, createInitialWorkbenchState,
  deriveSyncContext, orderedBoardItems, reduceWorkbench,
} from "../packages/tui/src/state/store.js";
import {
  BOARD_REVALIDATE_EVERY_TICKS, buildLiveTopics, computePollPlan, createTeamEntrySyncCache,
  formatMissionResyncNotice, LiveSyncEngine, MAX_LIVE_TOPICS, parseMissionProgressCursor,
  POLL_INTERVALS_MS, SSE_RECONNECT_BASE_MS, SseStreamParser, STALE_GRACE_MS,
  syncTeamEntriesIncremental, type PollJobSpec,
} from "../packages/tui/src/state/sync.js";
import type {
  BoardColumn, BoardItem, BoardSnapshot, DeviceRole, EntryHead, LiveTopic,
  MissionProgressPage, MissionProgressResyncReason, MutationKind, QueueDecision,
  SessionSubTab, SystemSubTab, TeamSubTab, WorkbenchAction, WorkbenchApi, WorkbenchState, WorkspaceId,
} from "../packages/tui/src/state/types.js";

const DEFAULT_SEEDS = 30;
const ONLY = process.env.TUI_SIM_SEED;
const COUNT = Number(process.env.TUI_SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.TUI_SIM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "TUI_SIM_SEED, TUI_SIM_SEEDS and TUI_SIM_BASE take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

type Counts = Record<string, number>;
const bump = (counts: Counts, key: string, by = 1) => { counts[key] = (counts[key] ?? 0) + by; };

type Rand = { next(): number; int(min: number, max: number): number; chance(p: number): boolean; pick<T>(items: readonly T[]): T; uuid(): string };

function makeRand(seed: number): Rand {
  let state = (seed >>> 0) || 1;
  let uuidCounter = 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const chance = (p: number) => next() < p;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  const hex = (n: number, width: number) => (n >>> 0).toString(16).padStart(width, "0").slice(-width);
  const uuid = () => {
    uuidCounter += 1;
    return `${hex(seed ^ (uuidCounter * 2654435761), 8)}-${hex(uuidCounter, 4)}-4${hex(int(0, 0xfff), 3)}-8${hex(int(0, 0xfff), 3)}-${hex(int(0, 0xffff), 4)}${hex(seed + uuidCounter, 8)}`;
  };
  return { next, int, chance, pick, uuid };
}

type PinnedMutationOracle = {
  requestId: string; revision?: number; decisionId?: string; promptId?: number;
  path: string; method: "POST" | "PUT" | "DELETE"; payload: Record<string, unknown>;
};
type SimOracle = { pinned: Map<string, PinnedMutationOracle>; unsure: Set<string> };
const createOracle = (): SimOracle => ({ pinned: new Map(), unsure: new Set() });
const fail = (where: string, invariant: string, message: string): never => assert.fail(`${where}: ${invariant}: ${message}`);

function checkInvariants(
  prev: WorkbenchState,
  next: WorkbenchState,
  action: WorkbenchAction,
  oracle: SimOracle,
  where: string,
  overrides?: { topics?: LiveTopic[]; plan?: PollJobSpec[] },
): void {
  const prevEntries = prev.mutations.entries;
  const nextEntries = next.mutations.entries;

  for (const [targetKey, entry] of Object.entries(nextEntries)) {
    const before = prevEntries[targetKey];
    if (before) {
      if (action.type !== "mutation-retry" && (entry.attemptCount > before.attemptCount || (before.state === "uncertain" && entry.state === "in-flight"))) {
        fail(where, "I1", `entry ${targetKey} auto-retried on action ${action.type}`);
      }
      const pin = oracle.pinned.get(targetKey);
      if (pin && (
        entry.requestId !== pin.requestId || entry.revision !== pin.revision || entry.decisionId !== pin.decisionId
        || entry.promptId !== pin.promptId || entry.path !== pin.path || entry.method !== pin.method
        || !isDeepStrictEqual(entry.payload, pin.payload)
      )) {
        fail(where, "I2", `retry/update mutated pinned request fields for ${targetKey}`);
      }
    } else {
      if (entry.payload.requestId !== entry.requestId) fail(where, "I2", `entry ${targetKey} payload.requestId mismatch`);
      if (entry.revision !== undefined && entry.payload.revision !== entry.revision) fail(where, "I2", `entry ${targetKey} payload.revision mismatch`);
    }
  }

  if (action.type === "mutation-fail") {
    const before = prevEntries[action.targetKey];
    if (before && before.requestId === action.requestId && before.state === "in-flight") {
      const refused = action.status !== undefined && action.status >= 400 && action.status < 500;
      if (action.settled || (refused && !oracle.unsure.has(action.requestId))) {
        if (Object.hasOwn(nextEntries, action.targetKey)) fail(where, "I3", `HTTP ${action.status} did not clear pending entry ${action.targetKey}`);
      } else {
        const after = nextEntries[action.targetKey];
        if (!after || after.state !== "uncertain" || !isTargetLocked(next.mutations, action.targetKey)) {
          fail(where, "I3", `an answer that does not settle the request did not hold ${action.targetKey} as uncertain and locked`);
        }
        oracle.unsure.add(action.requestId);
      }
      if (next.mutations.lastErrors[action.targetKey]?.message !== action.message) fail(where, "I3", `HTTP ${action.status} lost exact host error message`);
    }
  }

  if (action.type === "mutation-begin" && Object.hasOwn(prevEntries, action.mutation.targetKey)) {
    const before = prevEntries[action.mutation.targetKey]!;
    const after = nextEntries[action.mutation.targetKey];
    if (!after || after.requestId !== before.requestId || after.state !== before.state) {
      fail(where, "I3", `locked target ${action.mutation.targetKey} was overwritten by duplicate begin`);
    }
  }

  const nextActive = activeQueueDecision(next.decisions);
  const prevActive = activeQueueDecision(prev.decisions);
  if (nextActive && isDestructiveSessionDecision(nextActive)) {
    const opts = selectableOptions(nextActive);
    for (const selected of next.decisions.selectedAnswers) {
      if (isAcceptOptionRole(opts.find(c => c.value === selected)?.role)) {
        fail(where, "I4", `destructive session prompt selected accept option ${selected}`);
      }
    }
  }
  if (prevActive && prevActive.kind === "session" && isDestructiveSessionDecision(prevActive)) {
    const targetKey = decisionTargetKey(prevActive.key);
    if (!Object.hasOwn(prevEntries, targetKey) && Object.hasOwn(nextEntries, targetKey)) {
      const chosenIndex = Number(nextEntries[targetKey]!.payload.option);
      const opt = prevActive.prompt.options.find(item => item.index === chosenIndex);
      if (isAcceptOptionRole(opt?.role)) {
        const validConfirm = action.type === "decision-key" && action.input.key === "Enter"
          && prev.decisions.destructiveConfirm?.decisionKey === prevActive.key
          && prev.decisions.destructiveConfirm?.promptId === prevActive.prompt.id
          && prev.decisions.destructiveConfirm?.typed.trim() === "allow";
        if (!validConfirm) fail(where, "I4", `destructive accept dispatched without explicit "allow" confirmation`);
      }
    }
  }

  if (nextActive && isTerminalOnlyDecision(nextActive)) {
    if (next.decisions.selectedAnswers.length > 0 || next.decisions.destructiveConfirm !== null) {
      fail(where, "I5", `terminal-only decision allowed inline selection or confirm`);
    }
  }
  if (prevActive && isTerminalOnlyDecision(prevActive)) {
    const targetKey = decisionTargetKey(prevActive.key);
    if (!Object.hasOwn(prevEntries, targetKey) && Object.hasOwn(nextEntries, targetKey)) {
      fail(where, "I5", `terminal-only decision dispatched an inline mutation`);
    }
    if (action.type === "decision-key" && !prev.decisions.destructiveConfirm && !action.input.altKey && !action.input.ctrlKey && !action.input.metaKey && !action.input.shiftKey && action.input.key === "t") {
      if (next.pendingPtyHandoff?.sessionId !== prevActive.origin.id || next.pendingPtyHandoff?.reason !== "terminal-only") {
        fail(where, "I5", `pressing t on terminal-only prompt did not request PTY handoff`);
      }
    }
  }

  for (const [targetKey, entry] of Object.entries(nextEntries)) {
    const before = prevEntries[targetKey];
    if (!before || entry.attemptCount > before.attemptCount) {
      if (!canRolePerformMutation(prev.role, entry.kind, entry.decisionKind)) {
        fail(where, "I6", `role ${prev.role} dispatched forbidden mutation ${entry.kind}/${entry.decisionKind ?? ""}`);
      }
      if (!prev.freshness.mutationsAllowed) {
        fail(where, "I7", `mutation ${targetKey} dispatched while freshness disallowed mutations (${prev.freshness.phase})`);
      }
    }
  }

  const f = next.freshness;
  if (f.mutationsAllowed !== (f.phase === "live" && f.focused)) fail(where, "I7", `mutationsAllowed disagrees with phase=${f.phase} focused=${String(f.focused)}`);
  if (f.visuallyStale !== (f.phase === "stale")) fail(where, "I7", `visuallyStale disagrees with phase=${f.phase}`);
  if (action.type === "freshness-event") {
    const ev = action.event;
    if (ev.type === "sse-drop" || ev.type === "sync-error" || ev.type === "overdue") {
      if (f.mutationsAllowed) fail(where, "I7", `freshness failed to lock mutations immediately on ${ev.type}`);
      if (prev.freshness.phase === "live" && (f.phase !== "degraded-grace" || f.visuallyStale)) {
        fail(where, "I7", `drop from live must enter degraded-grace without immediate visual stale`);
      }
    }
    if (ev.type === "tick" && !prev.freshness.focused) {
      if (f.focusedDegradedMs !== prev.freshness.focusedDegradedMs || f.visuallyStale !== prev.freshness.visuallyStale) {
        fail(where, "I7", `visual stale timer advanced while terminal was unfocused`);
      }
    }
    if (ev.type === "focus" && !prev.freshness.focused) {
      if (!f.focused || !f.pendingResync) fail(where, "I7", `focus event failed to restore focus and request immediate resync`);
      if (prev.freshness.lastFreshAt !== null && (f.focusedDegradedMs !== 0 || f.visuallyStale)) {
        fail(where, "I7", `focus event failed to reset visual stale timer`);
      }
    }
    if (ev.type === "tick" && prev.freshness.focused && prev.freshness.phase === "degraded-grace") {
      const elapsed = prev.freshness.focusedDegradedMs + Math.max(0, ev.now - (prev.freshness.lastTickAt ?? prev.freshness.degradedSince ?? ev.now));
      if (f.visuallyStale !== (elapsed >= prev.freshness.graceMs)) {
        fail(where, "I7", `stale threshold mismatch at focused elapsed ${elapsed}ms vs grace ${prev.freshness.graceMs}ms`);
      }
    }
  }

  if (action.type === "decision-queue-snapshot") {
    const drifted = Boolean(prevActive && !nextActive) || prevActive?.key !== nextActive?.key || selectionShape(prevActive) !== selectionShape(nextActive);
    if (drifted && (next.decisions.selectedAnswers.length > 0 || next.decisions.destructiveConfirm !== null)) {
      fail(where, "I8", `selection or destructiveConfirm persisted across decision drift`);
    }
  }

  if (next.navigationStack.length < 1 || next.navigationStack[0]!.kind !== "workspace") {
    fail(where, "I9", `navigation stack became empty or lost its root workspace`);
  }
  const visibleBoard = orderedBoardItems(next.board.snapshot, { showEnded: next.board.showEnded, projectFilterId: next.board.projectFilterId });
  if (!visibleBoard.length) {
    if (next.board.selectedIdentity !== null || next.board.selectedIndex !== 0) fail(where, "I9", `empty board retained stale selection`);
  } else {
    if (next.board.selectedIndex < 0 || next.board.selectedIndex >= visibleBoard.length || next.board.selectedIdentity !== boardItemIdentity(visibleBoard[next.board.selectedIndex])) {
      fail(where, "I9", `board cursor index ${next.board.selectedIndex} disagrees with identity ${String(next.board.selectedIdentity)}`);
    }
    if (action.type === "board-snapshot" && prev.board.selectedIdentity && visibleBoard.some(item => boardItemIdentity(item) === prev.board.selectedIdentity) && next.board.selectedIdentity !== prev.board.selectedIdentity) {
      fail(where, "I9", `board cursor failed to preserve ${prev.board.selectedIdentity}`);
    }
  }

  const syncCtx = deriveSyncContext(next);
  const topics = overrides?.topics ?? buildLiveTopics(syncCtx);
  const plan = overrides?.plan ?? computePollPlan(syncCtx);
  if (topics.length > MAX_LIVE_TOPICS || new Set(topics).size !== topics.length || !topics.includes("sessions") || !topics.includes("teams")) {
    fail(where, "I10", `live topics violated base subscriptions, uniqueness, or max ${MAX_LIVE_TOPICS}`);
  }
  const sessionTopics = topics.filter(topic => topic.startsWith("session/"));
  if (syncCtx.activeSessionId ? (sessionTopics.length !== 1 || sessionTopics[0] !== `session/${syncCtx.activeSessionId}`) : sessionTopics.length > 0) {
    fail(where, "I10", `session topic mismatch for activeSessionId=${String(syncCtx.activeSessionId)}`);
  }
  const decisionsJob = plan.find(job => job.id === "decisions");
  const expectedDecInterval = syncCtx.decisionsVisible ? POLL_INTERVALS_MS.decisionsVisible : POLL_INTERVALS_MS.decisionsBackground;
  if (!decisionsJob || decisionsJob.intervalMs !== expectedDecInterval) fail(where, "I10", `decisions poll interval mismatch`);
  const boardJob = plan.find(job => job.id === "board");
  if (Boolean(boardJob) !== syncCtx.boardVisible || (boardJob && boardJob.intervalMs !== POLL_INTERVALS_MS.boardVisible)) fail(where, "I10", `board poll schedule mismatch`);
  const missionJob = plan.find(job => job.id === "mission-progress");
  if (Boolean(missionJob) !== Boolean(syncCtx.missionId) || (missionJob && missionJob.intervalMs !== POLL_INTERVALS_MS.missionProgressVisible)) fail(where, "I10", `mission progress poll schedule mismatch`);
  const resourcesJob = plan.find(job => job.id === "resources");
  if (Boolean(resourcesJob) !== syncCtx.resourcesVisible || (resourcesJob && resourcesJob.intervalMs !== POLL_INTERVALS_MS.resourcesVisible)) fail(where, "I10", `resources poll leaked outside System->Resources`);

  for (const [targetKey, entry] of Object.entries(nextEntries)) {
    if (!oracle.pinned.has(targetKey)) {
      oracle.pinned.set(targetKey, {
        requestId: entry.requestId, revision: entry.revision, decisionId: entry.decisionId,
        promptId: entry.promptId, path: entry.path, method: entry.method, payload: structuredClone(entry.payload),
      });
    }
  }
  for (const targetKey of [...oracle.pinned.keys()]) {
    if (!Object.hasOwn(nextEntries, targetKey)) oracle.pinned.delete(targetKey);
  }
}

const WORKSPACES: readonly WorkspaceId[] = ["board", "decisions", "swarm", "sessions", "system"];
const TEAM_TABS: readonly TeamSubTab[] = ["board", "overview", "live", "brief", "checks"];
const SESSION_TABS: readonly SessionSubTab[] = ["chat", "terminal", "files", "brief"];
const SYSTEM_TABS: readonly SystemSubTab[] = ["resources", "usage", "fuse", "permissions", "understanding"];
const BOARD_COLUMNS: readonly BoardColumn[] = ["needs-input", "working", "review", "ended"];
const RESYNC_REASONS: readonly MissionProgressResyncReason[] = [
  "host-restarted", "history-evicted", "retention-gap", "cursor-ahead", "invalid-cursor", "mission-mismatch",
];

function makeBoardSnapshot(r: Rand, tick: number): BoardSnapshot {
  const pool: BoardItem[] = [
    { kind: "mission", id: "m-1", title: "Fix resize race", groupId: "proj-a", projectName: "alpha", column: r.pick(BOARD_COLUMNS), status: "working", detail: "2/4", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: `2026-12-16T00:${String(tick % 60).padStart(2, "0")}:00.000Z`, subtasks: { total: 4, running: 1, done: 2 } },
    { kind: "team", id: "t-1", title: "Native TUI foundation", groupId: "proj-a", projectName: "alpha", column: r.pick(BOARD_COLUMNS), status: "implementing", detail: "3 active", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:02:00.000Z" },
    { kind: "team", id: "t-2", title: "Audit replay log", groupId: "proj-b", projectName: "beta", column: r.pick(BOARD_COLUMNS), status: "reviewing", detail: "checked", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:03:00.000Z" },
    { kind: "session", id: "s-1", title: "Refactor drafts", groupId: "proj-b", projectName: "beta", column: r.pick(BOARD_COLUMNS), status: "running", detail: "claude", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:04:00.000Z" },
    { kind: "goal", id: "g-1", title: "Zero flicker CLI", groupId: "proj-a", projectName: "alpha", column: r.pick(BOARD_COLUMNS), status: "active", detail: "1 team", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:05:00.000Z" },
  ];
  const kept = pool.filter(() => r.chance(0.75));
  for (let i = kept.length - 1; i > 0; i -= 1) {
    const j = r.int(0, i);
    [kept[i], kept[j]] = [kept[j]!, kept[i]!];
  }
  return { items: kept };
}

function makeDecisionPool(r: Rand, revBase: number): QueueDecision[] {
  const destructivePromptId = 100 + (revBase % 3);
  const decisions: QueueDecision[] = [
    {
      kind: "team", key: "team:t-1:d-1", since: "2026-12-16T00:01:00.000Z",
      origin: { id: "t-1", title: "Auth refactor", projectId: "proj-a" },
      answerPath: "/api/teams/t-1/decisions/d-1/answer", revision: revBase,
      decision: {
        id: "d-1", question: "Keep dual-read?",
        options: r.chance(0.5) ? ["Keep dual-read", "Drop now", "Pause"] : ["Keep dual-read", "Drop now", "Defer"],
        answerMode: r.chance(0.4) ? "multiple" : "single", createdAt: "2026-12-16T00:01:00.000Z",
        recommendation: { answers: ["Keep dual-read"], reason: "Safer rollout." },
      },
    },
    {
      kind: "mission", key: "mission:m-1:d-2", since: "2026-12-16T00:02:00.000Z",
      origin: { id: "m-1", title: "Billing sync" },
      answerPath: "/api/missions/m-1/answer/d-2", revision: revBase,
      decision: {
        id: "d-2", question: "Keep fallback on 503?", options: ["Yes, keep fallback", "No, fail fast"],
        answerMode: "approval", createdAt: "2026-12-16T00:02:00.000Z",
        recommendation: { answers: ["Yes, keep fallback"], reason: "Avoids outage." },
      },
    },
    {
      kind: "session", key: `session:s-1:${destructivePromptId}`, since: "2026-12-16T00:03:00.000Z",
      origin: { id: "s-1", title: "Cleanup script", projectId: "proj-a" }, answerPath: "/api/sessions/s-1/answer",
      prompt: {
        id: destructivePromptId, kind: "permission", title: "Run rm -rf build/",
        options: [{ index: 1, label: "Allow once", role: "accept" }, { index: 2, label: "Always allow", role: "accept-always" }, { index: 3, label: "Reject", role: "reject" }],
        acceptsText: false, destructive: { pattern: "rm-recursive-force" }, source: "hook",
      },
    },
    {
      kind: "session", key: "session:s-2:200", since: "2026-12-16T00:04:00.000Z",
      origin: { id: "s-2", title: "Interactive login", projectId: "proj-b" }, answerPath: "/api/sessions/s-2/answer",
      terminalOnly: true,
      prompt: { id: 200, kind: "menu", title: "Select account in terminal", options: [{ index: 1, label: "Account A", role: "other" }], acceptsText: false, source: "screen" },
    },
  ];
  return decisions.filter(() => r.chance(0.85));
}

function makeMissionProgressPage(r: Rand, missionId: string, gen: string, inst: string, seq: number, resync: boolean): MissionProgressPage {
  const cursor = `mp1.${gen}.${missionId}.${inst}.${seq}`;
  const snapshot: MissionProgressPage["snapshot"] = {
    mission: { id: missionId, title: "Fix resize race", status: "working", revision: Math.max(1, Math.floor(seq / 2)) },
    subtasks: [{
      id: "sub-1", title: "Core sync", repoProjectId: "proj-a", status: "running",
      child: { kind: "linked", runId: "t-1", missionId, projectId: "proj-a", revision: 1, status: "implementing", assignments: [], checks: [] },
    }],
  };
  const reason: MissionProgressResyncReason = seq === 1 ? "initial" : r.pick(RESYNC_REASONS);
  return {
    missionId, generation: gen, cursor, observedAt: "2026-12-16T00:05:00.000Z",
    resync: resync ? { required: true, reason } : { required: false },
    observations: [{ cursor, sequence: seq, observedAt: "2026-12-16T00:05:00.000Z", snapshot }],
    snapshot,
  };
}

function simulateSeed(seed: number, counts: Counts): void {
  const r = makeRand(seed);
  const oracle = createOracle();
  const missionUuid = r.uuid();
  const genUuid = r.uuid();
  const instUuid = r.uuid();
  const sessionUuid = r.uuid();
  let now = 10_000;
  let decisionRev = 1;
  let progressSeq = 0;
  let state = createInitialWorkbenchState({
    initialWorkspace: "board", role: "owner",
    projects: [{ id: "proj-a", name: "alpha" }, { id: "proj-b", name: "beta" }],
    focused: true, graceMs: STALE_GRACE_MS,
  });

  const apply = (action: WorkbenchAction, step: number) => {
    const next = reduceWorkbench(state, action, r.uuid);
    checkInvariants(state, next, action, oracle, `seed ${seed} step ${step} (${action.type}); reproduce with TUI_SIM_SEED=${seed}`);
    state = next;
  };

  apply({ type: "freshness-event", event: { type: "sync-ok", now } }, 0);
  apply({ type: "board-snapshot", board: makeBoardSnapshot(r, 0) }, 0);
  apply({ type: "decision-queue-snapshot", queue: { decisions: makeDecisionPool(r, decisionRev) } }, 0);

  for (let step = 1; step <= 280; step += 1) {
    now += r.int(50, 1400);
    const draw = r.next();

    if (draw < 0.18) {
      const evRoll = r.next();
      if (evRoll < 0.16) {
        apply({ type: "freshness-event", event: { type: "sse-drop", now, error: "socket closed" } }, step);
        bump(counts, "freshness:sse-drop");
      } else if (evRoll < 0.28) {
        apply({ type: "freshness-event", event: { type: "sync-error", now, error: "poll timeout" } }, step);
        bump(counts, "freshness:sync-error");
      } else if (evRoll < 0.40) {
        apply({ type: "freshness-event", event: { type: "blur", now } }, step);
        bump(counts, "freshness:blur");
      } else if (evRoll < 0.52) {
        apply({ type: "freshness-event", event: { type: "focus", now } }, step);
        bump(counts, "freshness:focus");
      } else if (evRoll < 0.64) {
        now += r.pick([500, 1500, 3100]);
        apply({ type: "freshness-event", event: { type: "tick", now } }, step);
        bump(counts, "freshness:tick");
        if (state.freshness.visuallyStale) bump(counts, "freshness:became-stale");
      } else {
        if (!state.freshness.focused) {
          apply({ type: "freshness-event", event: { type: "focus", now } }, step);
          bump(counts, "freshness:focus");
        }
        apply({ type: "freshness-event", event: { type: "sync-ok", now } }, step);
        bump(counts, "freshness:sync-ok");
      }
      continue;
    }

    if (draw < 0.29) {
      const navRoll = r.next();
      if (navRoll < 0.30) {
        apply({ type: "navigate-workspace", workspace: r.pick(WORKSPACES) }, step);
        bump(counts, "nav:workspace");
      } else if (navRoll < 0.55) {
        const viewRoll = r.int(0, 3);
        if (viewRoll === 0) apply({ type: "push-deep-view", view: { kind: "team", teamId: "t-1", tab: r.pick(TEAM_TABS) } }, step);
        else if (viewRoll === 1) apply({ type: "push-deep-view", view: { kind: "mission", missionId: missionUuid } }, step);
        else if (viewRoll === 2) apply({ type: "push-deep-view", view: { kind: "goal", goalId: "g-1" } }, step);
        else apply({ type: "push-deep-view", view: { kind: "session", sessionId: sessionUuid, tab: r.pick(SESSION_TABS) } }, step);
        bump(counts, "nav:push-deep");
      } else if (navRoll < 0.72) {
        apply({ type: "pop-view" }, step);
        bump(counts, "nav:pop");
      } else if (navRoll < 0.85) {
        const k = r.pick(["palette", "slash", "mention", "decision-inline", "confirm", "help"] as const);
        const overlay = k === "palette" ? { kind: "palette" as const, query: "", selectedIndex: 0 }
          : k === "slash" ? { kind: "slash" as const, query: "", selectedIndex: 0 }
          : k === "mention" ? { kind: "mention" as const, query: "", selectedIndex: 0 }
          : k === "decision-inline" ? { kind: "decision-inline" as const, decisionKey: "team:t-1:d-1", targetKind: "team" as const, targetId: "t-1" }
          : k === "confirm" ? { kind: "confirm" as const, id: "c-1", title: "Halt", message: "Engage halt?", typedPhrase: "", actionTag: "halt" }
          : { kind: "help" as const };
        apply({ type: "push-overlay", overlay }, step);
        bump(counts, "nav:push-overlay");
      } else {
        apply({ type: "system-set-tab", tab: r.pick(SYSTEM_TABS) }, step);
        bump(counts, "nav:system-tab");
      }
      continue;
    }

    if (draw < 0.37) {
      const bRoll = r.next();
      if (bRoll < 0.45) { apply({ type: "board-snapshot", board: makeBoardSnapshot(r, step) }, step); bump(counts, "board:snapshot"); }
      else if (bRoll < 0.70) { apply({ type: "board-move", offset: r.pick([-1, 1] as const) }, step); bump(counts, "board:move"); }
      else if (bRoll < 0.85) { apply({ type: "board-toggle-ended" }, step); bump(counts, "board:toggle-ended"); }
      else { apply({ type: "board-cycle-composer-mode" }, step); bump(counts, "board:cycle-composer"); }
      continue;
    }

    if (draw < 0.44) {
      if (r.chance(0.4)) { apply({ type: "swarm-cycle-subview" }, step); bump(counts, "swarm:cycle"); }
      else if (r.chance(0.5)) {
        progressSeq += 1;
        const doResync = progressSeq === 1 || r.chance(0.25);
        apply({ type: "mission-progress-received", page: makeMissionProgressPage(r, missionUuid, genUuid, instUuid, progressSeq, doResync) }, step);
        bump(counts, doResync ? "mission:resync" : "mission:progress");
      } else {
        apply({ type: "team-cycle-kind-filter" }, step);
        apply({ type: "team-toggle-follow" }, step);
        bump(counts, "team:controls");
      }
      continue;
    }

    if (draw < 0.49) {
      apply({ type: "set-role", role: r.pick<DeviceRole>(["owner", "owner", "controller", "viewer"]) }, step);
      bump(counts, `role:${state.role}`);
      continue;
    }

    if (draw < 0.73) {
      const decRoll = r.next();
      if (state.decisions.destructiveConfirm && decRoll < 0.85) {
        const cRoll = r.next();
        if (cRoll < 0.55) {
          for (const ch of ["a", "l", "l", "o", "w"]) apply({ type: "decision-key", input: { key: ch }, now }, step);
          apply({ type: "decision-key", input: { key: "Enter" }, now }, step);
          bump(counts, "decision:destructive-allow");
        } else if (cRoll < 0.80) {
          apply({ type: "decision-key", input: { key: "y" }, now }, step);
          apply({ type: "decision-key", input: { key: "Enter" }, now }, step);
          bump(counts, "decision:destructive-wrong-phrase");
        } else {
          apply({ type: "decision-key", input: { key: "Escape" }, now }, step);
          bump(counts, "decision:destructive-cancel");
        }
      } else if (decRoll < 0.20) {
        if (r.chance(0.6)) decisionRev += 1;
        apply({ type: "decision-queue-snapshot", queue: { decisions: makeDecisionPool(r, decisionRev) } }, step);
        bump(counts, "decision:snapshot");
      } else {
        const active = activeQueueDecision(state.decisions);
        if (active && isTerminalOnlyDecision(active) && r.chance(0.5)) {
          apply({ type: "decision-key", input: { key: "t" }, now }, step);
          apply({ type: "clear-pty-handoff" }, step);
          bump(counts, "decision:terminal-handoff");
        } else if (active && isDestructiveSessionDecision(active) && r.chance(0.55)) {
          if (r.chance(0.45)) {
            apply({ type: "decision-key", input: { key: "1" }, now }, step);
            bump(counts, "decision:destructive-digit-blocked");
          } else {
            apply({ type: "decision-key", input: { key: "A", shiftKey: true }, now }, step);
            bump(counts, "decision:destructive-open-confirm");
          }
        } else {
          const key = r.pick(["j", "k", "1", "2", "3", "r", "Enter"] as const);
          apply({ type: "decision-key", input: { key }, now }, step);
          bump(counts, `decision:key-${key}`);
        }
      }
      continue;
    }

    const entries = Object.values(state.mutations.entries);
    const inFlight = entries.filter(entry => entry.state === "in-flight");
    const uncertain = entries.filter(entry => entry.state === "uncertain");
    const mutRoll = r.next();

    if (inFlight.length > 0 && mutRoll < 0.45) {
      const target = r.pick(inFlight);
      const outcomeRoll = r.next();
      if (outcomeRoll < 0.35) {
        apply({ type: "mutation-resolve", targetKey: target.targetKey, requestId: target.requestId, now }, step);
        if (target.targetKey.startsWith("decision:")) apply({ type: "decision-mark-answered", decisionKey: target.targetKey.slice("decision:".length) }, step);
        bump(counts, "mutation:resolve");
      } else if (outcomeRoll < 0.65) {
        const status = r.pick([400, 403, 404, 409, 422] as const);
        const settled = r.chance(0.25);
        apply({ type: "mutation-fail", targetKey: target.targetKey, requestId: target.requestId, now, status, settled, message: `Host returned HTTP ${status}. Exact error #${step}.` }, step);
        bump(counts, target.attemptCount === 1 ? "mutation:fail-4xx" : settled ? "mutation:retry-settled" : "mutation:retry-refused");
      } else {
        const status = r.pick([undefined, 500, 502, 503, 504] as const);
        apply({
          type: "mutation-fail", targetKey: target.targetKey, requestId: target.requestId, now,
          ...(status === undefined ? {} : { status }),
          message: status === undefined ? "Request timed out." : `Host returned HTTP ${status}.`,
        }, step);
        bump(counts, "mutation:fail-uncertain");
      }
    } else if (uncertain.length > 0 && mutRoll < 0.78) {
      const target = r.pick(uncertain);
      if (r.chance(0.65)) { apply({ type: "mutation-retry", targetKey: target.targetKey, now }, step); bump(counts, "mutation:manual-retry"); }
      else { apply({ type: "mutation-discard", targetKey: target.targetKey }, step); bump(counts, "mutation:discard"); }
    } else {
      const kind = r.pick<MutationKind>(["mission-create", "team-steer", "team-control", "mission-steer", "goal-steer", "goal-control", "halt", "decision-answer"]);
      const targetKey = kind === "team-steer" ? "team:t-1:steer" : kind === "team-control" ? "team:t-1:control" : kind === "mission-steer" ? "mission:m-1:steer" : kind === "decision-answer" ? "decision:mission:m-1:d-2" : `op:${kind}`;
      apply({
        type: "mutation-begin",
        mutation: {
          targetKey, kind, path: kind === "mission-create" ? "/missions" : `/ops/${kind}`, revision: decisionRev,
          ...(kind === "decision-answer" ? { decisionId: "d-2", decisionKind: "mission" as const } : {}),
          payload: { text: `step-${step}` }, now,
        },
      }, step);
      bump(counts, "mutation:begin");
    }
  }
}

const FLOORS: Readonly<Record<string, number>> = {
  "freshness:sse-drop": 80, "freshness:sync-error": 60, "freshness:blur": 50, "freshness:focus": 50,
  "freshness:tick": 40, "freshness:became-stale": 10, "freshness:sync-ok": 120,
  "nav:workspace": 80, "nav:push-deep": 60, "nav:pop": 40, "nav:push-overlay": 30, "board:snapshot": 80,
  "decision:snapshot": 100, "decision:destructive-digit-blocked": 15, "decision:destructive-open-confirm": 15,
  "decision:destructive-allow": 10, "decision:terminal-handoff": 15,
  "mutation:begin": 150, "mutation:resolve": 40, "mutation:fail-4xx": 40,
  "mutation:fail-uncertain": 40, "mutation:manual-retry": 25, "mutation:discard": 15,
  "mutation:retry-refused": 5, "mutation:retry-settled": 2,
};

test("seeded TUI workbench simulator holds invariants I1..I10 across interleaved faults", t => {
  const counts: Counts = {};
  const started = performance.now();
  for (const seed of SEEDS) simulateSeed(seed, counts);
  const perSeed = (performance.now() - started) / SEEDS.length;
  const summary = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
  t.diagnostic(`tui sim: ${SEEDS.length} seeds from ${SEEDS[0]}, ${perSeed.toFixed(1)} ms/seed, ${JSON.stringify(summary)}`);
  if (!DEFAULT_CORPUS) return;
  for (const [name, floor] of Object.entries(FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under floor ${floor}`);
  }
});

test("each invariant I1..I10 catches its targeted deliberate state mutation", () => {
  const baseLive = () => reduceWorkbench(
    createInitialWorkbenchState({ role: "owner", focused: true, graceMs: STALE_GRACE_MS }),
    { type: "freshness-event", event: { type: "sync-ok", now: 1000 } },
  );
  const runMutant = (
    label: string,
    pattern: RegExp,
    setup: () => { prev: WorkbenchState; next: WorkbenchState; action: WorkbenchAction; oracle: SimOracle; overrides?: { topics?: LiveTopic[]; plan?: PollJobSpec[] } },
  ) => {
    const { prev, next, action, oracle, overrides } = setup();
    assert.throws(() => checkInvariants(prev, next, action, oracle, label, overrides), pattern);
  };

  runMutant("M1-auto-retry", /I1:/, () => {
    const oracle = createOracle();
    let s = reduceWorkbench(baseLive(), { type: "mutation-begin", mutation: { targetKey: "team:t-1:steer", kind: "team-steer", path: "/teams/t-1/steer", revision: 2, payload: { text: "go" }, now: 1100, requestId: "req-1" } });
    s = reduceWorkbench(s, { type: "mutation-fail", targetKey: "team:t-1:steer", requestId: "req-1", now: 1200, status: 503, message: "503" });
    const entry = s.mutations.entries["team:t-1:steer"]!;
    oracle.pinned.set(entry.targetKey, { requestId: entry.requestId, revision: entry.revision, path: entry.path, method: entry.method, payload: structuredClone(entry.payload) });
    const action: WorkbenchAction = { type: "freshness-event", event: { type: "sync-ok", now: 1300 } };
    return { prev: s, next: { ...s, mutations: { ...s.mutations, entries: { ...s.mutations.entries, "team:t-1:steer": { ...entry, state: "in-flight", attemptCount: entry.attemptCount + 1 } } } }, action, oracle };
  });

  runMutant("M2-request-id-drift", /I2:/, () => {
    const oracle = createOracle();
    let s = reduceWorkbench(baseLive(), { type: "mutation-begin", mutation: { targetKey: "team:t-1:steer", kind: "team-steer", path: "/teams/t-1/steer", revision: 2, payload: { text: "go" }, now: 1100, requestId: "req-orig" } });
    s = reduceWorkbench(s, { type: "mutation-fail", targetKey: "team:t-1:steer", requestId: "req-orig", now: 1200, message: "timeout" });
    const entry = s.mutations.entries["team:t-1:steer"]!;
    oracle.pinned.set(entry.targetKey, { requestId: entry.requestId, revision: entry.revision, path: entry.path, method: entry.method, payload: structuredClone(entry.payload) });
    const action: WorkbenchAction = { type: "mutation-retry", targetKey: "team:t-1:steer", now: 1400 };
    const next = reduceWorkbench(s, action);
    return { prev: s, next: { ...next, mutations: { ...next.mutations, entries: { ...next.mutations.entries, "team:t-1:steer": { ...next.mutations.entries["team:t-1:steer"]!, requestId: "req-new-wrong" } } } }, action, oracle };
  });

  runMutant("M3-4xx-not-cleared", /I3:/, () => {
    const oracle = createOracle();
    const s = reduceWorkbench(baseLive(), { type: "mutation-begin", mutation: { targetKey: "team:t-1:steer", kind: "team-steer", path: "/teams/t-1/steer", revision: 2, payload: { text: "go" }, now: 1100, requestId: "req-4xx" } });
    const entry = s.mutations.entries["team:t-1:steer"]!;
    oracle.pinned.set(entry.targetKey, { requestId: entry.requestId, revision: entry.revision, path: entry.path, method: entry.method, payload: structuredClone(entry.payload) });
    const action: WorkbenchAction = { type: "mutation-fail", targetKey: "team:t-1:steer", requestId: "req-4xx", now: 1200, status: 409, message: "stale revision" };
    return { prev: s, next: { ...s, mutations: { ...s.mutations, entries: { ...s.mutations.entries, "team:t-1:steer": { ...entry, state: "uncertain" } } } }, action, oracle };
  });

  runMutant("M3-refused-retry-cleared", /I3:/, () => {
    const oracle = createOracle(), key = "team:t-1:steer", request = { targetKey: key, requestId: "req-kept" };
    let s = baseLive();
    for (const step of [
      { type: "mutation-begin", mutation: { ...request, kind: "team-steer", path: "/teams/t-1/steer", revision: 2, payload: { text: "go" }, now: 1100 } },
      { type: "mutation-fail", ...request, status: 502, now: 1200, message: "no answer" },
      { type: "mutation-retry", targetKey: key, now: 1300 },
    ] satisfies WorkbenchAction[]) {
      const next = reduceWorkbench(s, step);
      checkInvariants(s, next, step, oracle, "M3-refused-retry-cleared");
      s = next;
    }
    const action: WorkbenchAction = { type: "mutation-fail", ...request, status: 409, now: 1400, message: "refused" };
    return { prev: s, next: { ...s, mutations: { ...s.mutations, entries: {}, lastErrors: { [key]: { message: "refused", at: 1400 } } } }, action, oracle };
  });

  runMutant("M4-destructive-digit-accept", /I4:/, () => {
    const destructiveDecision: QueueDecision = {
      kind: "session", key: "session:s-1:77", since: "2026-12-16T00:00:00.000Z",
      origin: { id: "s-1", title: "Danger" }, answerPath: "/api/sessions/s-1/answer",
      prompt: { id: 77, kind: "permission", title: "git reset --hard", options: [{ index: 1, label: "Allow", role: "accept" }, { index: 2, label: "Deny", role: "reject" }], acceptsText: false, destructive: { pattern: "git-reset-hard" }, source: "hook" },
    };
    const s = reduceWorkbench(baseLive(), { type: "decision-queue-snapshot", queue: { decisions: [destructiveDecision] } });
    return { prev: s, next: { ...s, decisions: { ...s.decisions, selectedAnswers: ["1"] } }, action: { type: "decision-key", input: { key: "1" }, now: 1200 }, oracle: createOracle() };
  });

  runMutant("M5-terminal-only-submit", /I5:/, () => {
    const terminalDecision: QueueDecision = {
      kind: "session", key: "session:s-2:88", since: "2026-12-16T00:00:00.000Z",
      origin: { id: "s-2", title: "Terminal login" }, answerPath: "/api/sessions/s-2/answer", terminalOnly: true,
      prompt: { id: 88, kind: "menu", title: "Choose in PTY", options: [{ index: 1, label: "One", role: "other" }], acceptsText: false, source: "screen" },
    };
    const s = reduceWorkbench(baseLive(), { type: "decision-queue-snapshot", queue: { decisions: [terminalDecision] } });
    return { prev: s, next: { ...s, decisions: { ...s.decisions, selectedAnswers: ["1"] } }, action: { type: "decision-key", input: { key: "1" }, now: 1200 }, oracle: createOracle() };
  });

  runMutant("M6-controller-mission-answer", /I6:/, () => {
    const s = reduceWorkbench(baseLive(), { type: "set-role", role: "controller" });
    const action: WorkbenchAction = { type: "mutation-begin", mutation: { targetKey: "decision:mission:m-1:d-2", kind: "decision-answer", decisionKind: "mission", path: "/missions/m-1/answer/d-2", revision: 1, decisionId: "d-2", payload: { text: "yes" }, now: 1200, requestId: "req-ctrl" } };
    const mutated: WorkbenchState = {
      ...s, mutations: {
        ...s.mutations, entries: {
          "decision:mission:m-1:d-2": { targetKey: "decision:mission:m-1:d-2", kind: "decision-answer", decisionKind: "mission", path: "/missions/m-1/answer/d-2", method: "POST", requestId: "req-ctrl", revision: 1, decisionId: "d-2", payload: { text: "yes", requestId: "req-ctrl", revision: 1 }, state: "in-flight", createdAt: 1200, lastAttemptAt: 1200, attemptCount: 1 },
        },
      },
    };
    return { prev: s, next: mutated, action, oracle: createOracle() };
  });

  runMutant("M7-freshness-drop-not-locked", /I7:/, () => {
    const s = baseLive();
    const action: WorkbenchAction = { type: "freshness-event", event: { type: "sse-drop", now: 1500 } };
    const next = reduceWorkbench(s, action);
    return { prev: s, next: { ...next, freshness: { ...next.freshness, mutationsAllowed: true } }, action, oracle: createOracle() };
  });

  runMutant("M7b-blurred-timer-advanced", /I7:/, () => {
    let s = reduceWorkbench(baseLive(), { type: "freshness-event", event: { type: "sse-drop", now: 1500 } });
    s = reduceWorkbench(s, { type: "freshness-event", event: { type: "blur", now: 2000 } });
    const action: WorkbenchAction = { type: "freshness-event", event: { type: "tick", now: 8000 } };
    const next = reduceWorkbench(s, action);
    return { prev: s, next: { ...next, freshness: { ...next.freshness, phase: "stale", visuallyStale: true, focusedDegradedMs: 6500 } }, action, oracle: createOracle() };
  });

  runMutant("M8-decision-drift-kept-selection", /I8:/, () => {
    const d1: QueueDecision = { kind: "team", key: "team:t-1:d-1", since: "2026-12-16T00:00:00.000Z", origin: { id: "t-1", title: "Auth" }, answerPath: "/api/teams/t-1/decisions/d-1/answer", revision: 1, decision: { id: "d-1", question: "Q?", options: ["A", "B"], createdAt: "2026-12-16T00:00:00.000Z" } };
    let s = reduceWorkbench(baseLive(), { type: "decision-queue-snapshot", queue: { decisions: [d1] } });
    s = reduceWorkbench(s, { type: "decision-key", input: { key: "1" }, now: 1100 });
    const action: WorkbenchAction = { type: "decision-queue-snapshot", queue: { decisions: [{ ...d1, revision: 2 }] } };
    const next = reduceWorkbench(s, action);
    return { prev: s, next: { ...next, decisions: { ...next.decisions, selectedAnswers: ["A"] } }, action, oracle: createOracle() };
  });

  runMutant("M9-board-cursor-lost-identity", /I9:/, () => {
    const mk = (kind: BoardItem["kind"], id: string, column: BoardColumn): BoardItem => ({ kind, id, title: id, groupId: "p", projectName: "p", column, status: column, detail: "", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z" });
    let s = reduceWorkbench(baseLive(), { type: "board-snapshot", board: { items: [mk("mission", "m-1", "working"), mk("team", "t-1", "working")] } });
    s = reduceWorkbench(s, { type: "board-move", offset: 1 });
    assert.equal(s.board.selectedIdentity, "team:t-1");
    const action: WorkbenchAction = { type: "board-snapshot", board: { items: [mk("team", "t-2", "needs-input"), mk("mission", "m-1", "working"), mk("team", "t-1", "working")] } };
    const next = reduceWorkbench(s, action);
    return { prev: s, next: { ...next, board: { ...next.board, selectedIndex: 0, selectedIdentity: "team:t-2" } }, action, oracle: createOracle() };
  });

  runMutant("M10-resources-poll-leak", /I10:/, () => {
    const s = reduceWorkbench(baseLive(), { type: "navigate-workspace", workspace: "system" });
    const action: WorkbenchAction = { type: "system-set-tab", tab: "usage" };
    const next = reduceWorkbench(s, action);
    const basePlan = computePollPlan(deriveSyncContext(next));
    return {
      prev: s, next, action, oracle: createOracle(),
      overrides: { plan: [...basePlan, { id: "resources", path: "/resources", intervalMs: POLL_INTERVALS_MS.resourcesVisible }] },
    };
  });

  const ctrlState = reduceWorkbench(baseLive(), { type: "set-role", role: "controller" });
  const deniedCtrl = reduceWorkbench(ctrlState, {
    type: "mutation-begin",
    mutation: { targetKey: "team:t-1:pause", kind: "team-control", path: "/teams/t-1/pause", revision: 2, payload: {}, now: 1200, requestId: "req-tc-ctrl" },
  });
  assert.equal(Object.hasOwn(deniedCtrl.mutations.entries, "team:t-1:pause"), false);
  assert.equal(canRolePerformMutation("controller", "team-control"), false);
  assert.equal(canRolePerformMutation("owner", "team-control"), true);
  const allowedOwner = reduceWorkbench(baseLive(), {
    type: "mutation-begin",
    mutation: { targetKey: "team:t-1:pause", kind: "team-control", path: "/teams/t-1/pause", revision: 2, payload: {}, now: 1200, requestId: "req-tc-owner" },
  });
  assert.equal(allowedOwner.mutations.entries["team:t-1:pause"]?.requestId, "req-tc-owner");
});

test("SSE chunk parser, incremental team blackboard sync, and LiveSyncEngine focus timer work deterministically", async () => {
  const parser = new SseStreamParser();
  const bytes = new TextEncoder().encode([
    ": connected\r\n\r\n",
    'event: update\ndata: {"topic":"sessions",\n',
    'data: "data":[{"id":"s-1"}]}\n\n',
    ": heartbeat\n\n",
    'event: update\ndata: {"topic":"refetch","data":{"topic":"teams"}}\n\n',
    'event: close\ndata: {"reason":"buffer-limit"}\n\n',
  ].join(""));
  const parsed = [];
  for (let i = 0; i < bytes.length; i += 7) parsed.push(...parser.push(bytes.subarray(i, i + 7)));
  parsed.push(...parser.flush());
  assert.deepEqual(parsed, [
    { kind: "comment", text: "connected" },
    { kind: "update", update: { topic: "sessions", data: [{ id: "s-1" }] } },
    { kind: "comment", text: "heartbeat" },
    { kind: "update", update: { topic: "refetch", data: { topic: "teams" } } },
    { kind: "close", reason: "buffer-limit" },
  ]);

  const gen = "11111111-1111-4111-8111-111111111111";
  const mid = "22222222-2222-4222-8222-222222222222";
  const inst = "33333333-3333-4333-8333-333333333333";
  assert.deepEqual(parseMissionProgressCursor(`mp1.${gen}.${mid}.${inst}.42`), { generation: gen, missionId: mid, instance: inst, sequence: 42 });
  assert.equal(parseMissionProgressCursor("bad-cursor"), null);
  assert.match(formatMissionResyncNotice("host-restarted", 2) ?? "", /RESYNC NOTICE \(host-restarted\).*\(2 resyncs\)/);
  assert.equal(formatMissionResyncNotice("initial", 0), null);

  const requestedPaths: string[] = [];
  let entryState: "active" | "withdrawn" = "active";
  const mockBoardApi: WorkbenchApi = {
    async request() { throw new Error("unused"); },
    async json<T>(path: string): Promise<T> {
      requestedPaths.push(path);
      if (path.includes("since=2")) return { entries: [], cursor: 2, more: false } as T;
      const head1: EntryHead = { entryId: "e-1", seq: 1, scope: "run", runId: "t-1", revision: 1, at: "2026-12-16T00:00:00.000Z", kind: "finding", author: "member", authority: "claim", paths: [], summary: "first", bodyBytes: 10, state: entryState };
      return { entries: [head1, { ...head1, entryId: "e-2", seq: 2, summary: "second", state: "active" }], cursor: 2, more: false } as T;
    },
  };
  let cache = createTeamEntrySyncCache();
  for (let tick = 1; tick <= BOARD_REVALIDATE_EVERY_TICKS; tick += 1) {
    if (tick === BOARD_REVALIDATE_EVERY_TICKS) entryState = "withdrawn";
    cache = await syncTeamEntriesIncremental(mockBoardApi, "t-1", cache);
  }
  assert.equal(cache.ticks, BOARD_REVALIDATE_EVERY_TICKS);
  assert.equal(cache.entries[0]!.state, "withdrawn");
  assert.ok(requestedPaths.some(path => path.includes("since=2")));

  let clock = 5000;
  let pollFailure = false;
  const mockEngineApi: WorkbenchApi = {
    async request() { throw new Error("unused"); },
    async json<T>(path: string): Promise<T> {
      if (pollFailure) throw Object.assign(new Error("Host unavailable"), { status: 503 });
      if (path === "/board") return { items: [] } as T;
      throw new Error(`unexpected ${path}`);
    },
  };
  const timers = new Map<number, () => void>();
  let nextTimerId = 1;
  const engine = new LiveSyncEngine({
    api: mockEngineApi,
    context: { decisionsVisible: false, boardVisible: true, resourcesVisible: false },
    focused: true, graceMs: STALE_GRACE_MS, now: () => clock,
    setTimer: fn => { const id = nextTimerId++; timers.set(id, fn); return id as unknown as ReturnType<typeof setTimeout>; },
    clearTimer: handle => { timers.delete(handle as unknown as number); },
  });

  await engine.runPollJob({ id: "board", path: "/board", intervalMs: 2000 });
  assert.equal(engine.getFreshness().phase, "live");
  pollFailure = true;
  clock = 6000;
  await engine.runPollJob({ id: "board", path: "/board", intervalMs: 2000 });
  assert.equal(engine.getFreshness().mutationsAllowed, false);
  assert.equal(engine.getFreshness().visuallyStale, false);
  clock = 7500;
  engine.handleBlur();
  clock = 17500;
  engine.tick(clock);
  assert.equal(engine.getFreshness().visuallyStale, false);
  engine.handleFocus();
  assert.equal(engine.getFreshness().pendingResync, true);
  assert.equal(engine.getFreshness().focusedDegradedMs, 0);
  clock = 20499;
  engine.tick(clock);
  assert.equal(engine.getFreshness().visuallyStale, false);
  clock = 20500;
  engine.tick(clock);
  assert.equal(engine.getFreshness().phase, "stale");
  assert.equal(engine.getFreshness().visuallyStale, true);
  pollFailure = false;
  clock = 21000;
  await engine.runPollJob({ id: "board", path: "/board", intervalMs: 2000 });
  assert.equal(engine.getFreshness().phase, "live");
  engine.stop();
});

test("LiveSyncEngine blocks cross-source false recovery and schedules bounded SSE reconnects", async () => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };
  let clock = 10_000;
  let decisionsFail = false;
  let sseConnects = 0;
  let sseShouldReject = false;
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  let timerSeq = 1;
  const enc = new TextEncoder();

  const api: WorkbenchApi = {
    async request(path: string) {
      assert.match(path, /^\/events\?topics=sessions%2Cteams$/);
      sseConnects += 1;
      if (sseShouldReject) throw new Error("connect refused");
      const stream = new ReadableStream<Uint8Array>({ start(controller) { controllers.push(controller); } });
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    },
    async json<T>(path: string): Promise<T> {
      if (path === "/decision-queue") {
        if (decisionsFail) throw Object.assign(new Error("decision queue 503"), { status: 503 });
        return { decisions: [] } as T;
      }
      if (path === "/board") return { items: [] } as T;
      throw new Error(`unexpected ${path}`);
    },
  };

  const engine = new LiveSyncEngine({
    api,
    context: { decisionsVisible: true, boardVisible: false, resourcesVisible: false },
    focused: true, graceMs: STALE_GRACE_MS, now: () => clock,
    setTimer: (fn, ms) => { const id = timerSeq++; scheduled.set(id, { fn, ms }); return id as unknown as ReturnType<typeof setTimeout>; },
    clearTimer: handle => { scheduled.delete(handle as unknown as number); },
  });

  engine.start();
  await flushMicrotasks();
  assert.equal(sseConnects, 1);
  controllers[0]!.enqueue(enc.encode(": connected\n\n"));
  await flushMicrotasks();
  assert.equal(engine.getFreshness().phase, "live");
  assert.equal(engine.getFreshness().mutationsAllowed, true);

  decisionsFail = true;
  clock = 11_000;
  await engine.runPollJob({ id: "decisions", path: "/decision-queue", intervalMs: POLL_INTERVALS_MS.decisionsVisible });
  assert.equal(engine.getFreshness().phase, "degraded-grace");
  assert.equal(engine.getFreshness().mutationsAllowed, false);

  clock = 11_500;
  controllers[0]!.enqueue(enc.encode(": heartbeat\n\n"));
  controllers[0]!.enqueue(enc.encode('event: update\ndata: {"topic":"sessions","data":[]}\n\n'));
  await flushMicrotasks();
  assert.equal(engine.getFreshness().mutationsAllowed, false);
  assert.equal(engine.getFreshness().phase, "degraded-grace");

  decisionsFail = false;
  clock = 12_000;
  await engine.runPollJob({ id: "decisions", path: "/decision-queue", intervalMs: POLL_INTERVALS_MS.decisionsVisible });
  assert.equal(engine.getFreshness().phase, "live");
  assert.equal(engine.getFreshness().mutationsAllowed, true);

  clock = 13_000;
  controllers[0]!.enqueue(enc.encode('event: close\ndata: {"reason":"buffer-limit"}\n\n'));
  await flushMicrotasks();
  assert.equal(engine.getFreshness().mutationsAllowed, false);
  const firstReconnect = [...scheduled.entries()].find(([, item]) => item.ms === SSE_RECONNECT_BASE_MS);
  assert.ok(firstReconnect, "expected bounded SSE reconnect timer at base delay");

  await engine.runPollJob({ id: "decisions", path: "/decision-queue", intervalMs: POLL_INTERVALS_MS.decisionsVisible });
  assert.equal(engine.getFreshness().mutationsAllowed, false);

  sseShouldReject = true;
  scheduled.delete(firstReconnect[0]);
  firstReconnect[1].fn();
  await flushMicrotasks();
  assert.equal(sseConnects, 2);
  const secondReconnect = [...scheduled.entries()].find(([, item]) => item.ms === SSE_RECONNECT_BASE_MS * 2);
  assert.ok(secondReconnect, "expected exponential backoff reconnect timer on consecutive failure");

  sseShouldReject = false;
  scheduled.delete(secondReconnect[0]);
  secondReconnect[1].fn();
  await flushMicrotasks();
  assert.equal(sseConnects, 3);
  controllers[1]!.enqueue(enc.encode(": connected\n\n"));
  await flushMicrotasks();
  assert.equal(engine.getFreshness().phase, "live");
  assert.equal(engine.getFreshness().mutationsAllowed, true);

  engine.stop();
  assert.equal(scheduled.size, 0);
});

test("a session answer carries the revision of the request it was chosen from, and a choice is dropped when the revision changes", () => {
  const prompt = { id: 77, kind: "permission" as const, title: "Run the report", options: [{ index: 0, label: "Yes", role: "accept" as const }, { index: 1, label: "No", role: "reject" as const }], acceptsText: false, source: "hook" as const };
  const decision = (revision?: string): QueueDecision => ({
    kind: "session", key: "session:s-1:77", since: "2026-12-16T00:00:00.000Z", origin: { id: "s-1", title: "Report" },
    answerPath: "/api/sessions/s-1/answer", prompt: { ...prompt, ...(revision ? { revision } : {}) },
  });
  assert.deepEqual(buildDecisionSubmitRequest(decision("a".repeat(64)), ["1"], false).payload, { promptId: 77, revision: "a".repeat(64), option: 1 });
  assert.deepEqual(buildDecisionSubmitRequest(decision(), ["1"], false).payload, { promptId: 77, option: 1 });

  const live = reduceWorkbench(createInitialWorkbenchState({ role: "owner", focused: true, graceMs: STALE_GRACE_MS }), { type: "freshness-event", event: { type: "sync-ok", now: 1000 } });
  const shown = (revision: string) => ({ type: "decision-queue-snapshot" as const, queue: { decisions: [decision(revision)] } });
  const chosen = reduceWorkbench(reduceWorkbench(live, shown("a".repeat(64))), { type: "decision-key", input: { key: "1" }, now: 1200 });
  assert.equal(chosen.decisions.selectedAnswers.length, 1);
  assert.equal(reduceWorkbench(chosen, shown("a".repeat(64))).decisions.selectedAnswers.length, 1);
  const changed = reduceWorkbench(chosen, shown("b".repeat(64)));
  assert.deepEqual(changed.decisions.selectedAnswers, []);
  assert.equal(changed.decisions.selectionResetNotice, DECISION_DRIFT_NOTICE);
});
