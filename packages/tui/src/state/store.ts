import {
  beginMutation,
  createActionStoreState,
  discardMutation,
  failMutation,
  isTargetLocked,
  resolveMutation,
  retryMutation,
  type IdGenerator,
} from "./actions.js";
import {
  activeQueueDecision,
  applyTuiDecisionKey,
  canRoleAnswerDecision,
  createTuiDecisionQueueState,
  decisionTargetKey,
  markTuiDecisionAnswered,
  reconcileTuiDecisionQueue,
} from "./decision-queue.js";
import {
  applyMissionProgressPage,
  createFreshnessState,
  parseMissionProgressCursor,
  reduceFreshness,
  STALE_GRACE_MS,
  type SyncContext,
} from "./sync.js";
import type {
  BoardColumn,
  BoardComposerMode,
  BoardItem,
  BoardSnapshot,
  DeepView,
  DeviceRole,
  EntryHead,
  EntryKind,
  MissionInspectorState,
  MutationKind,
  NavigationEntry,
  OverlayState,
  ProjectGroupSummary,
  SwarmSubView,
  TeamInspectorState,
  WorkbenchAction,
  WorkbenchState,
  WorkspaceId,
} from "./types.js";

export const BOARD_KIND_FILTERS: readonly (EntryKind | "all")[] = [
  "all",
  "check",
  "integration",
  "report",
  "direction",
  "contract",
  "finding",
  "blocker",
  "handoff",
];

export const SWARM_SUB_VIEWS: readonly SwarmSubView[] = ["lanes", "wall", "areas"];

export const BOARD_COMPOSER_MODES: readonly BoardComposerMode[] = ["mission", "team", "session"];

const ACTIVE_BOARD_COLUMNS: readonly BoardColumn[] = ["needs-input", "working", "review"];
const ALL_BOARD_COLUMNS: readonly BoardColumn[] = ["needs-input", "working", "review", "ended"];

const OWNER_ONLY_MUTATIONS = new Set<MutationKind>([
  "mission-create",
  "team-create",
  "session-create",
  "mission-steer",
  "mission-control",
  "team-control",
  "goal-control",
  "entry-withdraw",
  "halt",
  "fuse",
  "permission-action",
]);

export type InitialWorkbenchOptions = {
  initialWorkspace?: WorkspaceId;
  initialDeepView?: DeepView;
  role?: DeviceRole;
  promptAnswersEnabled?: boolean;
  activeProjectId?: string | null;
  projects?: ProjectGroupSummary[];
  focused?: boolean;
  graceMs?: number;
  railVisible?: boolean;
};

export function boardItemIdentity(item: BoardItem | undefined): string | null {
  return item ? `${item.kind}:${item.id}` : null;
}

export function orderedBoardItems(
  board: BoardSnapshot,
  options?: { showEnded?: boolean; projectFilterId?: string | null },
): BoardItem[] {
  const columns = options?.showEnded ? ALL_BOARD_COLUMNS : ACTIVE_BOARD_COLUMNS;
  const projectFilterId = options?.projectFilterId ?? null;
  const filtered = projectFilterId
    ? board.items.filter(item => item.groupId === projectFilterId)
    : board.items;
  return columns.flatMap(column => filtered.filter(item => item.column === column));
}

export function reconcileBoardCursor(
  board: BoardSnapshot,
  previousIdentity: string | null,
  fallbackIndex = 0,
  options?: { showEnded?: boolean; projectFilterId?: string | null },
): { items: BoardItem[]; selectedIdentity: string | null; selectedIndex: number } {
  const items = orderedBoardItems(board, options);
  if (!items.length) {
    return { items, selectedIdentity: null, selectedIndex: 0 };
  }
  const preserved = previousIdentity
    ? items.findIndex(item => boardItemIdentity(item) === previousIdentity)
    : -1;
  const selectedIndex = preserved >= 0
    ? preserved
    : Math.min(Math.max(fallbackIndex, 0), items.length - 1);
  return {
    items,
    selectedIdentity: boardItemIdentity(items[selectedIndex]),
    selectedIndex,
  };
}

export function boardKindFilterAt(kindFilterIndex: number): EntryKind | "all" {
  const length = BOARD_KIND_FILTERS.length;
  const normalized = ((kindFilterIndex % length) + length) % length;
  return BOARD_KIND_FILTERS[normalized] ?? "all";
}

export function filterTeamEntries(entries: readonly EntryHead[], kindFilterIndex: number): EntryHead[] {
  const kind = boardKindFilterAt(kindFilterIndex);
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  return kind === "all" ? sorted : sorted.filter(entry => entry.kind === kind);
}

function syncTeamSelectedEntry(teamView: TeamInspectorState, entries: readonly EntryHead[]): TeamInspectorState {
  const visible = filterTeamEntries(entries, teamView.kindFilterIndex);
  if (!visible.length) {
    return { ...teamView, selectedEntryId: null };
  }
  const existing = teamView.selectedEntryId
    ? visible.find(entry => entry.entryId === teamView.selectedEntryId)
    : undefined;
  const selected = teamView.follow ? visible[visible.length - 1]! : existing ?? visible[visible.length - 1]!;
  return selected.entryId === teamView.selectedEntryId
    ? teamView
    : { ...teamView, selectedEntryId: selected.entryId };
}

export function currentNavigationEntry(state: WorkbenchState): NavigationEntry {
  return state.navigationStack[state.navigationStack.length - 1]
    ?? { kind: "workspace", workspace: state.activeWorkspace };
}

export function currentDeepView(state: WorkbenchState): DeepView | null {
  const top = currentNavigationEntry(state);
  return top.kind === "deep" ? top.view : null;
}

export function topOverlay(state: WorkbenchState): OverlayState | null {
  return state.overlays.length ? state.overlays[state.overlays.length - 1]! : null;
}

export function canRolePerformMutation(
  role: DeviceRole,
  kind: MutationKind,
  decisionKind?: "session" | "team" | "mission",
): boolean {
  if (role === "viewer") return false;
  if (role === "owner") return true;
  if (OWNER_ONLY_MUTATIONS.has(kind)) return false;
  if (kind === "decision-answer") {
    return decisionKind === "team";
  }
  return kind === "session-answer" || kind === "team-steer" || kind === "goal-steer";
}

export function canPerformMutation(
  state: WorkbenchState,
  kind: MutationKind,
  decisionKind?: "session" | "team" | "mission",
): { allowed: boolean; reason?: string } {
  if (!state.freshness.mutationsAllowed) {
    return {
      allowed: false,
      reason: "Live feed is degraded or stale. Mutations are locked until refreshed.",
    };
  }
  if (!canRolePerformMutation(state.role, kind, decisionKind)) {
    return {
      allowed: false,
      reason: state.role === "viewer"
        ? "Viewer role cannot submit mutations."
        : "Owner role is required for this mutation.",
    };
  }
  return { allowed: true };
}

export function deriveSyncContext(state: WorkbenchState): SyncContext {
  const deep = currentDeepView(state);
  const hasInlineDecision = state.overlays.some(overlay => overlay.kind === "decision-inline");
  const decisionsVisible = (deep === null && state.activeWorkspace === "decisions") || hasInlineDecision;
  const boardVisible = deep === null && ["board", "swarm"].includes(state.activeWorkspace);
  const resourcesVisible = deep === null && state.activeWorkspace === "system" && state.system.tab === "resources";
  const activeSessionId = deep?.kind === "session" ? deep.sessionId : null;
  const missionId = deep?.kind === "mission" ? deep.missionId : null;
  const missionCursor = deep?.kind === "mission" ? state.missionView.progressCursor : null;

  let teamEntriesTeamId: string | null = null;
  if (deep?.kind === "team" && deep.tab === "board") {
    teamEntriesTeamId = deep.teamId;
  } else if (deep?.kind === "mission" && state.missionView.showEntries && state.missionView.snapshot) {
    const subtasks = state.missionView.snapshot.subtasks;
    const selected = subtasks[state.missionView.selectedSubtaskIndex];
    if (
      selected
      && selected.child.kind === "linked"
      && selected.child.missionId === deep.missionId
      && selected.child.projectId === selected.repoProjectId
      && selected.child.runId
    ) {
      teamEntriesTeamId = selected.child.runId;
    }
  }

  return {
    decisionsVisible,
    boardVisible,
    resourcesVisible,
    activeSessionId,
    missionId,
    missionCursor,
    teamEntriesTeamId,
  };
}

function emptyTeamInspector(teamId: string | null = null, tab: TeamInspectorState["tab"] = "board"): TeamInspectorState {
  return {
    teamId,
    tab,
    selectedEntryId: null,
    detailOpen: false,
    kindFilterIndex: 0,
    follow: true,
    showFinishedMembers: false,
    selectedMemberId: null,
    entries: [],
    entriesCursor: 0,
    entriesTicks: 0,
  };
}

function emptyMissionInspector(missionId: string | null = null): MissionInspectorState {
  return {
    missionId,
    selectedSubtaskIndex: 0,
    selectedSubtaskId: null,
    showEntries: false,
    showDetail: false,
    follow: true,
    progressCursor: null,
    lastResyncReason: null,
    resyncCount: 0,
    observations: [],
    snapshot: null,
    childEntriesByTeam: {},
  };
}

export function createInitialWorkbenchState(options: InitialWorkbenchOptions = {}): WorkbenchState {
  const workspace: WorkspaceId = options.initialWorkspace ?? "board";
  const navigationStack: NavigationEntry[] = [{ kind: "workspace", workspace }];
  let teamView = emptyTeamInspector();
  let missionView = emptyMissionInspector();
  let selectedSessionId: string | null = null;
  let sessionTab: WorkbenchState["sessions"]["activeTab"] = "chat";
  let focus: WorkbenchState["focus"] = "navigation";

  if (options.initialDeepView) {
    navigationStack.push({ kind: "deep", view: options.initialDeepView });
    if (options.initialDeepView.kind === "team") {
      teamView = emptyTeamInspector(options.initialDeepView.teamId, options.initialDeepView.tab);
    } else if (options.initialDeepView.kind === "mission") {
      missionView = emptyMissionInspector(options.initialDeepView.missionId);
    } else if (options.initialDeepView.kind === "session") {
      selectedSessionId = options.initialDeepView.sessionId;
      sessionTab = options.initialDeepView.tab;
      focus = options.initialDeepView.tab === "chat" ? "composer" : "navigation";
    }
  }

  return {
    role: options.role ?? "owner",
    promptAnswersEnabled: options.promptAnswersEnabled ?? true,
    activeProjectId: options.activeProjectId ?? null,
    projects: options.projects ? [...options.projects] : [],
    navigationStack,
    activeWorkspace: workspace,
    focus,
    railVisible: options.railVisible ?? true,
    board: {
      snapshot: { items: [] },
      selectedIdentity: null,
      selectedIndex: 0,
      showEnded: false,
      composerMode: "mission",
      projectFilterId: options.activeProjectId ?? null,
    },
    decisions: createTuiDecisionQueueState(),
    swarm: {
      subView: "lanes",
      selectedUnitKey: null,
    },
    sessions: {
      items: [],
      selectedSessionId,
      providerFilter: null,
      statusFilter: null,
      locationFilter: null,
      activeTab: sessionTab,
      toolsExpanded: false,
    },
    teamView,
    missionView,
    system: {
      tab: "resources",
      resources: null,
      permissionsFilter: "all",
    },
    overlays: [],
    freshness: createFreshnessState({
      focused: options.focused ?? true,
      graceMs: options.graceMs ?? STALE_GRACE_MS,
    }),
    mutations: createActionStoreState(),
    statusMessage: null,
    pendingPtyHandoff: null,
  };
}

function sameDeepView(left: DeepView, right: DeepView): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "team" && right.kind === "team") return left.teamId === right.teamId && left.tab === right.tab;
  if (left.kind === "mission" && right.kind === "mission") return left.missionId === right.missionId;
  if (left.kind === "goal" && right.kind === "goal") return left.goalId === right.goalId;
  if (left.kind === "session" && right.kind === "session") return left.sessionId === right.sessionId && left.tab === right.tab;
  return false;
}

function syncViewPointersForTop(state: WorkbenchState, top: NavigationEntry): WorkbenchState {
  if (top.kind === "workspace") {
    return {
      ...state,
      activeWorkspace: top.workspace,
      focus: "navigation",
    };
  }
  if (top.view.kind === "team") {
    const teamView = state.teamView.teamId === top.view.teamId
      ? { ...state.teamView, tab: top.view.tab }
      : emptyTeamInspector(top.view.teamId, top.view.tab);
    return { ...state, teamView, focus: "navigation" };
  }
  if (top.view.kind === "mission") {
    const missionView = state.missionView.missionId === top.view.missionId
      ? state.missionView
      : emptyMissionInspector(top.view.missionId);
    return { ...state, missionView, focus: "navigation" };
  }
  if (top.view.kind === "goal") return { ...state, focus: "navigation" };
  return {
    ...state,
    sessions: {
      ...state.sessions,
      selectedSessionId: top.view.sessionId,
      activeTab: top.view.tab,
    },
    focus: top.view.tab === "chat" ? "composer" : "navigation",
  };
}

function updateTopDeepView(stack: readonly NavigationEntry[], updater: (view: DeepView) => DeepView): NavigationEntry[] {
  if (!stack.length) return [...stack];
  const top = stack[stack.length - 1]!;
  if (top.kind !== "deep") return [...stack];
  return [...stack.slice(0, -1), { kind: "deep", view: updater(top.view) }];
}

export function reduceWorkbench(
  state: WorkbenchState,
  action: WorkbenchAction,
  generateId?: IdGenerator,
): WorkbenchState {
  switch (action.type) {
    case "navigate-workspace": {
      const nextStack: NavigationEntry[] = [{ kind: "workspace", workspace: action.workspace }];
      const keptOverlays = state.overlays.filter(overlay => overlay.kind === "confirm" || overlay.kind === "help");
      return {
        ...state,
        activeWorkspace: action.workspace,
        navigationStack: nextStack,
        overlays: keptOverlays,
        focus: "navigation",
      };
    }

    case "push-deep-view": {
      const top = currentNavigationEntry(state);
      const nextEntry: NavigationEntry = { kind: "deep", view: action.view };
      const nextStack = top.kind === "deep" && sameDeepView(top.view, action.view)
        ? state.navigationStack
        : [...state.navigationStack, nextEntry];
      return syncViewPointersForTop(
        {
          ...state,
          navigationStack: nextStack,
          overlays: state.overlays.filter(overlay => overlay.kind === "confirm"),
        },
        nextEntry,
      );
    }

    case "pop-view": {
      if (state.overlays.length > 0) {
        return { ...state, overlays: state.overlays.slice(0, -1) };
      }
      if (state.navigationStack.length <= 1) {
        return state;
      }
      const nextStack = state.navigationStack.slice(0, -1);
      const nextTop = nextStack[nextStack.length - 1]!;
      return syncViewPointersForTop({ ...state, navigationStack: nextStack }, nextTop);
    }

    case "push-overlay":
      return { ...state, overlays: [...state.overlays, action.overlay] };

    case "update-overlay": {
      if (!state.overlays.length) return state;
      return { ...state, overlays: [...state.overlays.slice(0, -1), action.overlay] };
    }

    case "pop-overlay":
      return state.overlays.length ? { ...state, overlays: state.overlays.slice(0, -1) } : state;

    case "clear-overlays":
      return state.overlays.length ? { ...state, overlays: [] } : state;

    case "set-focus-area":
      return state.focus === action.focus ? state : { ...state, focus: action.focus };

    case "toggle-rail":
      return { ...state, railVisible: action.visible ?? !state.railVisible };

    case "set-role": {
      const active = activeQueueDecision(state.decisions);
      const canStillAnswer = canRoleAnswerDecision(action.role, active);
      const nextDecisions = canStillAnswer
        ? state.decisions
        : {
            ...state.decisions,
            selectedAnswers: [],
            destructiveConfirm: null,
          };
      return {
        ...state,
        role: action.role,
        decisions: nextDecisions,
      };
    }

    case "set-prompt-answers-enabled":
      return { ...state, promptAnswersEnabled: action.enabled };

    case "set-projects":
      return {
        ...state,
        projects: [...action.projects],
        activeProjectId: action.activeProjectId !== undefined ? action.activeProjectId : state.activeProjectId,
      };

    case "set-active-project": {
      const reconciled = reconcileBoardCursor(
        state.board.snapshot,
        state.board.selectedIdentity,
        state.board.selectedIndex,
        { showEnded: state.board.showEnded, projectFilterId: action.projectId },
      );
      return {
        ...state,
        activeProjectId: action.projectId,
        board: {
          ...state.board,
          projectFilterId: action.projectId,
          selectedIdentity: reconciled.selectedIdentity,
          selectedIndex: reconciled.selectedIndex,
        },
      };
    }

    case "board-snapshot": {
      const reconciled = reconcileBoardCursor(
        action.board,
        state.board.selectedIdentity,
        state.board.selectedIndex,
        { showEnded: state.board.showEnded, projectFilterId: state.board.projectFilterId },
      );
      return {
        ...state,
        board: {
          ...state.board,
          snapshot: { items: [...action.board.items] },
          selectedIdentity: reconciled.selectedIdentity,
          selectedIndex: reconciled.selectedIndex,
        },
      };
    }

    case "board-move": {
      const items = orderedBoardItems(state.board.snapshot, {
        showEnded: state.board.showEnded,
        projectFilterId: state.board.projectFilterId,
      });
      if (!items.length) {
        return { ...state, board: { ...state.board, selectedIdentity: null, selectedIndex: 0 } };
      }
      const nextIndex = Math.max(0, Math.min(items.length - 1, state.board.selectedIndex + action.offset));
      return {
        ...state,
        board: {
          ...state.board,
          selectedIndex: nextIndex,
          selectedIdentity: boardItemIdentity(items[nextIndex]),
        },
      };
    }

    case "board-toggle-ended": {
      const showEnded = !state.board.showEnded;
      const reconciled = reconcileBoardCursor(
        state.board.snapshot,
        state.board.selectedIdentity,
        state.board.selectedIndex,
        { showEnded, projectFilterId: state.board.projectFilterId },
      );
      return {
        ...state,
        board: {
          ...state.board,
          showEnded,
          selectedIdentity: reconciled.selectedIdentity,
          selectedIndex: reconciled.selectedIndex,
        },
      };
    }

    case "board-cycle-composer-mode": {
      const idx = BOARD_COMPOSER_MODES.indexOf(state.board.composerMode);
      const nextMode = BOARD_COMPOSER_MODES[(idx + 1) % BOARD_COMPOSER_MODES.length]!;
      return { ...state, board: { ...state.board, composerMode: nextMode } };
    }

    case "board-set-project-filter": {
      const reconciled = reconcileBoardCursor(
        state.board.snapshot,
        state.board.selectedIdentity,
        state.board.selectedIndex,
        { showEnded: state.board.showEnded, projectFilterId: action.projectId },
      );
      return {
        ...state,
        board: {
          ...state.board,
          projectFilterId: action.projectId,
          selectedIdentity: reconciled.selectedIdentity,
          selectedIndex: reconciled.selectedIndex,
        },
      };
    }

    case "decision-queue-snapshot":
      return {
        ...state,
        decisions: reconcileTuiDecisionQueue(state.decisions, action.queue.decisions),
      };

    case "decision-key": {
      const active = activeQueueDecision(state.decisions);
      const targetLocked = active ? isTargetLocked(state.mutations, decisionTargetKey(active.key)) : false;
      const result = applyTuiDecisionKey(state.decisions, action.input, {
        role: state.role,
        freshness: state.freshness,
        promptAnswersEnabled: state.promptAnswersEnabled,
        targetLocked,
        sessionStatus: action.sessionStatus,
        needsControl: action.needsControl,
        hasControlLease: action.hasControlLease,
        unseen: action.unseen,
      });
      let nextState: WorkbenchState = {
        ...state,
        decisions: result.state,
        ...(result.ptyHandoff ? { pendingPtyHandoff: result.ptyHandoff } : {}),
        ...(result.blockedReason ? { statusMessage: result.blockedReason } : {}),
      };
      if (result.submit) {
        const gate = canPerformMutation(nextState, result.submit.kind, result.submit.decisionKind);
        if (!gate.allowed) {
          return { ...nextState, statusMessage: gate.reason ?? "Mutation blocked." };
        }
        const begun = beginMutation(
          nextState.mutations,
          {
            targetKey: result.submit.targetKey,
            kind: result.submit.kind,
            path: result.submit.path,
            method: "POST",
            revision: result.submit.revision,
            decisionId: result.submit.decisionId,
            promptId: result.submit.promptId,
            decisionKind: result.submit.decisionKind,
            payload: result.submit.payload,
            now: action.now,
            requestId: action.requestId,
          },
          generateId,
        );
        if (!begun.ok) {
          return {
            ...nextState,
            statusMessage: begun.reason === "in-flight"
              ? "Answer submission is already in progress."
              : "Delivery is unconfirmed. Retry or discard the pending request first.",
          };
        }
        nextState = {
          ...nextState,
          mutations: begun.state,
          statusMessage: null,
        };
      }
      return nextState;
    }

    case "decision-mark-answered":
      return {
        ...state,
        decisions: markTuiDecisionAnswered(state.decisions, action.decisionKey),
      };

    case "swarm-cycle-subview": {
      const idx = SWARM_SUB_VIEWS.indexOf(state.swarm.subView);
      const next = SWARM_SUB_VIEWS[(idx + 1) % SWARM_SUB_VIEWS.length]!;
      return { ...state, swarm: { ...state.swarm, subView: next } };
    }

    case "swarm-set-subview":
      return { ...state, swarm: { ...state.swarm, subView: action.subView } };

    case "swarm-select-unit":
      return { ...state, swarm: { ...state.swarm, selectedUnitKey: action.unitKey } };

    case "goal-select-cycle":
      return { ...state, navigationStack: updateTopDeepView(state.navigationStack, view => view.kind === "goal" ? { ...view, cycleTeamId: action.teamId } : view) };

    case "sessions-snapshot": {
      const kept = state.sessions.selectedSessionId
        && action.items.some(item => item.id === state.sessions.selectedSessionId);
      return {
        ...state,
        sessions: {
          ...state.sessions,
          items: [...action.items],
          selectedSessionId: kept ? state.sessions.selectedSessionId : (action.items[0]?.id ?? null),
        },
      };
    }

    case "sessions-select":
      return { ...state, sessions: { ...state.sessions, selectedSessionId: action.sessionId } };

    case "sessions-set-tab": {
      const nextStack = updateTopDeepView(state.navigationStack, view =>
        view.kind === "session" ? { ...view, tab: action.tab } : view,
      );
      return {
        ...state,
        navigationStack: nextStack,
        sessions: { ...state.sessions, activeTab: action.tab },
        focus: action.tab === "chat" ? "composer" : "navigation",
      };
    }

    case "sessions-toggle-tools":
      return { ...state, sessions: { ...state.sessions, toolsExpanded: !state.sessions.toolsExpanded } };

    case "sessions-set-filters":
      return {
        ...state,
        sessions: {
          ...state.sessions,
          ...(action.provider !== undefined ? { providerFilter: action.provider } : {}),
          ...(action.status !== undefined ? { statusFilter: action.status } : {}),
          ...(action.location !== undefined ? { locationFilter: action.location } : {}),
        },
      };

    case "team-set-tab": {
      const nextStack = updateTopDeepView(state.navigationStack, view =>
        view.kind === "team" ? { ...view, tab: action.tab } : view,
      );
      return {
        ...state,
        navigationStack: nextStack,
        teamView: { ...state.teamView, tab: action.tab },
      };
    }

    case "team-entries-synced": {
      if (state.teamView.teamId && state.teamView.teamId !== action.teamId) {
        return state;
      }
      const synced = syncTeamSelectedEntry(
        {
          ...state.teamView,
          teamId: action.teamId,
          entries: [...action.entries],
          entriesCursor: action.cursor,
          entriesTicks: action.ticks,
        },
        action.entries,
      );
      return { ...state, teamView: synced };
    }

    case "team-entry-move": {
      const visible = filterTeamEntries(state.teamView.entries, state.teamView.kindFilterIndex);
      if (!visible.length) {
        return {
          ...state,
          teamView: {
            ...state.teamView,
            selectedEntryId: null,
            follow: action.offset === -1 || action.offset === "top" ? false : state.teamView.follow,
          },
        };
      }
      const currentIdx = state.teamView.selectedEntryId
        ? visible.findIndex(entry => entry.entryId === state.teamView.selectedEntryId)
        : visible.length - 1;
      const baseIdx = currentIdx < 0 ? visible.length - 1 : currentIdx;
      let nextIdx = baseIdx;
      let nextFollow = state.teamView.follow;
      if (action.offset === "top") {
        nextIdx = 0;
        nextFollow = false;
      } else if (action.offset === "bottom") {
        nextIdx = visible.length - 1;
      } else if (action.offset === -1) {
        nextIdx = Math.max(0, baseIdx - 1);
        nextFollow = false;
      } else {
        nextIdx = Math.min(visible.length - 1, baseIdx + 1);
      }
      return {
        ...state,
        teamView: {
          ...state.teamView,
          follow: nextFollow,
          selectedEntryId: visible[nextIdx]!.entryId,
        },
      };
    }

    case "team-cycle-kind-filter": {
      const kindFilterIndex = (state.teamView.kindFilterIndex + 1) % BOARD_KIND_FILTERS.length;
      const synced = syncTeamSelectedEntry({ ...state.teamView, kindFilterIndex }, state.teamView.entries);
      return { ...state, teamView: synced };
    }

    case "team-toggle-follow": {
      const follow = !state.teamView.follow;
      const synced = syncTeamSelectedEntry({ ...state.teamView, follow }, state.teamView.entries);
      return { ...state, teamView: synced };
    }

    case "team-toggle-detail":
      return { ...state, teamView: { ...state.teamView, detailOpen: !state.teamView.detailOpen } };

    case "team-toggle-finished":
      return { ...state, teamView: { ...state.teamView, showFinishedMembers: !state.teamView.showFinishedMembers } };

    case "team-select-member":
      return { ...state, teamView: { ...state.teamView, selectedMemberId: action.memberId } };

    case "mission-move-subtask": {
      const subtasks = state.missionView.snapshot?.subtasks ?? [];
      if (!subtasks.length) {
        return { ...state, missionView: { ...state.missionView, selectedSubtaskIndex: 0, selectedSubtaskId: null } };
      }
      const nextIndex = Math.max(0, Math.min(subtasks.length - 1, state.missionView.selectedSubtaskIndex + action.offset));
      return {
        ...state,
        missionView: {
          ...state.missionView,
          selectedSubtaskIndex: nextIndex,
          selectedSubtaskId: subtasks[nextIndex]!.id,
        },
      };
    }

    case "mission-toggle-entries":
      return { ...state, missionView: { ...state.missionView, showEntries: !state.missionView.showEntries } };

    case "mission-toggle-detail":
      return { ...state, missionView: { ...state.missionView, showDetail: !state.missionView.showDetail } };

    case "mission-toggle-follow":
      return { ...state, missionView: { ...state.missionView, follow: !state.missionView.follow } };

    case "mission-progress-received": {
      if (state.missionView.missionId && state.missionView.missionId !== action.page.missionId) {
        return state;
      }
      const obsSeq = state.missionView.observations.reduce((max, item) => Math.max(max, item.sequence), 0);
      const cursorSeq = parseMissionProgressCursor(state.missionView.progressCursor)?.sequence ?? 0;
      const lastSeq = Math.max(obsSeq, cursorSeq);
      const merged = applyMissionProgressPage(
        {
          cursor: state.missionView.progressCursor,
          lastSequence: lastSeq,
          lastResyncReason: state.missionView.lastResyncReason,
          resyncCount: state.missionView.resyncCount,
          observations: state.missionView.observations,
          snapshot: state.missionView.snapshot,
        },
        action.page,
      );
      const subtasks = merged.snapshot?.subtasks ?? [];
      const preserved = state.missionView.selectedSubtaskId
        ? subtasks.findIndex(subtask => subtask.id === state.missionView.selectedSubtaskId)
        : -1;
      const selectedSubtaskIndex = subtasks.length
        ? (preserved >= 0 ? preserved : Math.min(Math.max(0, state.missionView.selectedSubtaskIndex), subtasks.length - 1))
        : 0;
      return {
        ...state,
        missionView: {
          ...state.missionView,
          missionId: action.page.missionId,
          progressCursor: merged.cursor,
          lastResyncReason: merged.lastResyncReason,
          resyncCount: merged.resyncCount,
          observations: merged.observations,
          snapshot: merged.snapshot,
          selectedSubtaskIndex,
          selectedSubtaskId: subtasks[selectedSubtaskIndex]?.id ?? null,
        },
      };
    }

    case "mission-child-entries-synced":
      return {
        ...state,
        missionView: {
          ...state.missionView,
          childEntriesByTeam: {
            ...state.missionView.childEntriesByTeam,
            [action.teamId]: {
              entries: [...action.entries],
              cursor: action.cursor,
              more: action.more,
            },
          },
        },
      };

    case "system-set-tab":
      return { ...state, system: { ...state.system, tab: action.tab } };

    case "system-resources-snapshot":
      return { ...state, system: { ...state.system, resources: action.resources } };

    case "system-set-permissions-filter":
      return { ...state, system: { ...state.system, permissionsFilter: action.filter } };

    case "freshness-event": {
      const nextFreshness = reduceFreshness(state.freshness, action.event);
      return { ...state, freshness: nextFreshness };
    }

    case "mutation-begin": {
      const gate = canPerformMutation(state, action.mutation.kind, action.mutation.decisionKind);
      if (!gate.allowed) {
        return { ...state, statusMessage: gate.reason ?? "Mutation blocked." };
      }
      const begun = beginMutation(state.mutations, action.mutation, generateId);
      if (!begun.ok) {
        return {
          ...state,
          statusMessage: begun.reason === "in-flight"
            ? "Request is already in progress."
            : "Delivery is unconfirmed. Retry or discard the pending request first.",
        };
      }
      return {
        ...state,
        mutations: begun.state,
        statusMessage: null,
      };
    }

    case "mutation-resolve": {
      const resolved = resolveMutation(
        state.mutations,
        action.targetKey,
        action.requestId,
        action.now,
        action.result,
      );
      if (!resolved.resolved) return state;
      return {
        ...state,
        mutations: resolved.state,
        statusMessage: null,
      };
    }

    case "mutation-fail": {
      const failed = failMutation(
        state.mutations,
        action.targetKey,
        action.requestId,
        action.now,
        action.message,
        action.status,
        action.settled,
      );
      if (failed.outcome === "ignored") return state;
      return {
        ...state,
        mutations: failed.state,
        statusMessage: failed.state.lastErrorMessage,
      };
    }

    case "mutation-retry": {
      const existing = state.mutations.entries[action.targetKey];
      if (!existing) return state;
      const gate = canPerformMutation(state, existing.kind, existing.decisionKind);
      if (!gate.allowed) {
        return { ...state, statusMessage: gate.reason ?? "Retry blocked." };
      }
      const retried = retryMutation(state.mutations, action.targetKey, action.now);
      if (!retried.ok) return state;
      return {
        ...state,
        mutations: retried.state,
        statusMessage: null,
      };
    }

    case "mutation-discard": {
      const discarded = discardMutation(state.mutations, action.targetKey);
      if (!discarded.ok) return state;
      return {
        ...state,
        mutations: discarded.state,
        statusMessage: "Discarded unconfirmed request after review.",
      };
    }

    case "clear-pty-handoff":
      return state.pendingPtyHandoff ? { ...state, pendingPtyHandoff: null } : state;

    case "set-status-message":
      return { ...state, statusMessage: action.message };
  }
}
