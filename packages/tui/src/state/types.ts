export type WorkspaceId = "board" | "decisions" | "swarm" | "sessions" | "system";

export type SwarmSubView = "lanes" | "wall" | "areas";

export type TeamSubTab = "board" | "overview" | "live" | "brief" | "checks";

export type SessionSubTab = "chat" | "terminal" | "files" | "brief";

export type SystemSubTab = "resources" | "usage" | "fuse" | "permissions" | "understanding";

export type BoardComposerMode = "mission" | "team" | "session";

export type FocusArea = "navigation" | "composer";

export type DeviceRole = "owner" | "controller" | "viewer";

export type FreshnessPhase = "connecting" | "live" | "degraded-grace" | "stale";

export type FreshnessState = {
  phase: FreshnessPhase;
  focused: boolean;
  connected: boolean;
  mutationsAllowed: boolean;
  visuallyStale: boolean;
  lastFreshAt: number | null;
  degradedSince: number | null;
  focusedDegradedMs: number;
  lastTickAt: number | null;
  pendingResync: boolean;
  lastError: string | null;
  failureCount: number;
  graceMs: number;
};

export type FreshnessEvent =
  | { type: "sync-ok"; now: number }
  | { type: "sync-error"; now: number; error: string }
  | { type: "sse-drop"; now: number; error?: string }
  | { type: "overdue"; now: number }
  | { type: "focus"; now: number }
  | { type: "blur"; now: number }
  | { type: "tick"; now: number }
  | { type: "resync-dispatched" };

export type DeepView =
  | { kind: "team"; teamId: string; tab: TeamSubTab }
  | { kind: "mission"; missionId: string }
  | { kind: "goal"; goalId: string; cycleTeamId?: string }
  | { kind: "session"; sessionId: string; tab: SessionSubTab };

export interface SelectedTarget {
  readonly kind: "team" | "mission" | "goal" | "session";
  readonly ids: readonly string[];
}

export type NavigationEntry =
  | { kind: "workspace"; workspace: WorkspaceId }
  | { kind: "deep"; view: DeepView };

export type MutationState = "in-flight" | "uncertain";

export type MutationKind =
  | "decision-answer"
  | "session-answer"
  | "mission-create"
  | "team-create"
  | "session-create"
  | "mission-steer"
  | "team-steer"
  | "goal-steer"
  | "team-control"
  | "mission-control"
  | "goal-control"
  | "entry-withdraw"
  | "halt"
  | "fuse"
  | "permission-action";

export type MutationEntry = {
  targetKey: string;
  kind: MutationKind;
  path: string;
  method: "POST" | "PUT" | "DELETE";
  requestId: string;
  revision?: number;
  decisionId?: string;
  promptId?: number;
  decisionKind?: "session" | "team" | "mission";
  payload: Record<string, unknown>;
  state: MutationState;
  createdAt: number;
  lastAttemptAt: number;
  attemptCount: number;
  lastError?: string;
  lastStatus?: number;
};

export type MutationReceipt = {
  targetKey: string;
  kind: MutationKind;
  requestId: string;
  completedAt: number;
  result?: unknown;
};

export type ActionStoreState = {
  entries: Record<string, MutationEntry>;
  lastErrors: Record<string, { message: string; status?: number; at: number }>;
  lastReceipt: MutationReceipt | null;
  lastErrorMessage: string | null;
};

export type OverlayState =
  | { kind: "palette"; query: string; selectedIndex: number }
  | { kind: "slash"; query: string; selectedIndex: number }
  | { kind: "mention"; query: string; selectedIndex: number; scope?: "project" | "session" | "team" | "file" }
  | { kind: "decision-inline"; decisionKey: string; targetKind: "mission" | "team" | "session"; targetId: string; revision?: string | number }
  | {
      kind: "confirm";
      id: string;
      title: string;
      message: string;
      confirmPhrase?: string;
      typedPhrase: string;
      actionTag: string;
      targetKey?: string;
      payload?: Record<string, unknown>;
    }
  | { kind: "help"; context?: string };

export type WorkbenchApi = {
  request(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
    method?: string,
  ): Promise<Response>;
  json<T>(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
    method?: string,
    timeoutMs?: number,
  ): Promise<T>;
};

export type BoardColumn = "needs-input" | "working" | "review" | "ended";

export type BoardAttempt = {
  workId: string;
  number: number;
  of: number;
  superseded: boolean;
};

export type BoardItem = {
  kind: "mission" | "team" | "goal" | "session";
  id: string;
  title: string;
  groupId: string;
  projectName: string;
  column: BoardColumn;
  status: string;
  detail: string;
  createdAt: string;
  updatedAt: string;
  attempt?: BoardAttempt;
  stopReason?: "deadline";
  subtasks?: { total: number; running: number; done: number };
};

export type BoardSnapshot = {
  items: BoardItem[];
};

export type ProjectGroupSummary = {
  id: string;
  name: string;
  hidden?: boolean;
  repoProjectIds?: string[];
};

export type PromptOptionRole = "accept" | "accept-always" | "reject" | "reject-with-feedback" | "other";

export type PromptOption = {
  index: number;
  label: string;
  role: PromptOptionRole;
};

export type Prompt = {
  id: number;
  kind: "permission" | "question" | "elicitation" | "yes-no" | "menu";
  title: string;
  detail?: string;
  options: PromptOption[];
  highlighted?: number;
  acceptsText: boolean;
  multiSelect?: boolean;
  destructive?: { pattern: string };
  tool?: { name: string; input: Record<string, unknown>; inputComplete?: boolean };
  source: "hook" | "osc" | "screen" | "protocol";
  hash?: string;
  revision?: string;
  pinned?: boolean;
  delegable?: boolean;
};

export type DecisionRecommendation = {
  answers: string[];
  reason: string;
  outcome?: "matched" | "different" | "other";
};

export type QueueOrigin = {
  id: string;
  title: string;
  projectId?: string;
  team?: { id: string; title: string; role: string };
};

export type QueueDecisionRecord = {
  id: string;
  question: string;
  options: string[];
  answerMode?: "approval" | "single" | "multiple";
  createdAt: string;
  revision?: number;
  memberId?: string;
  answer?: string;
  answeredAt?: string;
  answeredBy?: "owner" | "coordinator" | "connector";
  subtaskId?: string;
  childDecisionId?: string;
  recommendation?: DecisionRecommendation;
};

export type QueueDecision =
  | {
      kind: "session";
      key: string;
      since: string;
      origin: QueueOrigin;
      answerPath: string;
      prompt: Prompt;
      terminalOnly?: true;
    }
  | {
      kind: "team";
      key: string;
      since: string;
      origin: QueueOrigin;
      answerPath: string;
      revision: number;
      decision: QueueDecisionRecord;
      held?: true;
    }
  | {
      kind: "mission";
      key: string;
      since: string;
      origin: QueueOrigin;
      answerPath: string;
      revision: number;
      decision: QueueDecisionRecord;
    };

export type DecisionQueueSnapshot = {
  decisions: QueueDecision[];
};

export type DestructiveConfirmationState = {
  decisionKey: string;
  promptId: number;
  optionIndex: number;
  optionLabel: string;
  pattern: string;
  typed: string;
};

export type TuiDecisionQueueState = {
  decisions: QueueDecision[];
  activeKey?: string;
  selectedAnswers: string[];
  activeLeft: boolean;
  selectionResetNotice: string | null;
  destructiveConfirm: DestructiveConfirmationState | null;
  answeredHidden: Record<string, number>;
  readCount: number;
};

export type EntryKind = "contract" | "finding" | "blocker" | "handoff" | "report" | "integration" | "check" | "direction";

export type EntryHead = {
  entryId: string;
  seq: number;
  scope: "run" | "mission";
  runId: string;
  revision: number;
  at: string;
  kind: EntryKind;
  author: "host" | "member" | "owner";
  authority: "receipt" | "claim" | "direction";
  authorMemberId?: string;
  authorRole?: string;
  taskId?: string;
  headCommit?: string;
  paths: string[];
  subtaskIds?: string[];
  summary: string;
  bodyBytes: number;
  supersedes?: string;
  unreadRequired?: string[];
  state: "active" | "superseded" | "withdrawn";
};

export type EntryPage = {
  entries: EntryHead[];
  cursor: number;
  more: boolean;
};

export type MissionProgressResyncReason =
  | "initial"
  | "invalid-cursor"
  | "host-restarted"
  | "mission-mismatch"
  | "history-evicted"
  | "retention-gap"
  | "cursor-ahead";

export type MissionProgressMember = {
  runId: string;
  memberId: string;
  sessionId: string;
  revision: number;
  role: string;
  taskId?: string;
  recordedStatus: string;
  workerStatus: string;
  exitConfirmedAt?: string;
};

export type MissionProgressCheck = {
  revision: number;
  round?: number;
  headCommit?: string;
  status: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
};

export type MissionProgressLinkedChild = {
  kind: "linked";
  runId: string;
  missionId: string;
  projectId: string;
  revision: number;
  status: string;
  assignments: MissionProgressMember[];
  checks: MissionProgressCheck[];
  assignmentsTruncated?: true;
  checksTruncated?: true;
};

export type MissionProgressSnapshot = {
  mission: {
    id: string;
    title: string;
    status: string;
    revision: number;
    coordinator?: {
      runId: string;
      memberId: string;
      sessionId: string;
      revision: number;
      role: "mission-coordinator";
      recordedStatus: "queued" | "running" | "reported" | "stopped";
      workerStatus: string;
    };
  };
  subtasks: {
    id: string;
    title: string;
    repoProjectId: string;
    status: string;
    child: { kind: "not-created" } | { kind: "missing" } | { kind: "mismatched" } | MissionProgressLinkedChild;
  }[];
  subtasksTruncated?: true;
};

export type MissionProgressObservation = {
  cursor: string;
  sequence: number;
  observedAt: string;
  snapshot: MissionProgressSnapshot;
};

export type MissionProgressPage = {
  missionId: string;
  generation: string;
  cursor: string;
  observedAt: string;
  resync: { required: false } | { required: true; reason: MissionProgressResyncReason };
  observations: MissionProgressObservation[];
  snapshot: MissionProgressSnapshot;
};

export type LiveTopic = "sessions" | "teams" | `session/${string}` | "decisions" | "board";

export type LiveUpdate = {
  topic: LiveTopic | "refetch";
  data: unknown;
};

export type SessionSummary = {
  id: string;
  title: string;
  provider: string;
  projectId: string;
  status: string;
  executionLocation?: "cloud" | "laptop";
  backend?: "infinite" | "cmux";
  controlHolder?: string | null;
};

export type ResourcesSnapshot = {
  capturedAt: string;
  cpuPercent?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  raw?: Record<string, unknown>;
};

export type PtyHandoffRequest = {
  sessionId: string;
  reason: "terminal-only" | "attach" | "local-ui";
};

export type BoardViewState = {
  snapshot: BoardSnapshot;
  selectedIdentity: string | null;
  selectedIndex: number;
  showEnded: boolean;
  composerMode: BoardComposerMode;
  projectFilterId: string | null;
};

export type SwarmViewState = {
  subView: SwarmSubView;
  selectedUnitKey: string | null;
};

export type SessionsViewState = {
  items: SessionSummary[];
  selectedSessionId: string | null;
  providerFilter: string | null;
  statusFilter: string | null;
  locationFilter: "cloud" | "laptop" | null;
  activeTab: SessionSubTab;
  toolsExpanded: boolean;
};

export type TeamInspectorState = {
  teamId: string | null;
  tab: TeamSubTab;
  selectedEntryId: string | null;
  detailOpen: boolean;
  kindFilterIndex: number;
  follow: boolean;
  showFinishedMembers: boolean;
  selectedMemberId: string | null;
  entries: EntryHead[];
  entriesCursor: number;
  entriesTicks: number;
};

export type MissionInspectorState = {
  missionId: string | null;
  selectedSubtaskIndex: number;
  selectedSubtaskId: string | null;
  showEntries: boolean;
  showDetail: boolean;
  follow: boolean;
  progressCursor: string | null;
  lastResyncReason: MissionProgressResyncReason | null;
  resyncCount: number;
  observations: MissionProgressObservation[];
  snapshot: MissionProgressSnapshot | null;
  childEntriesByTeam: Record<string, { entries: EntryHead[]; cursor: number; more: boolean }>;
};

export type SystemViewState = {
  tab: SystemSubTab;
  resources: ResourcesSnapshot | null;
  permissionsFilter: "all" | "rejected" | "raised";
};

export type WorkbenchState = {
  role: DeviceRole;
  promptAnswersEnabled: boolean;
  activeProjectId: string | null;
  projects: ProjectGroupSummary[];
  navigationStack: NavigationEntry[];
  activeWorkspace: WorkspaceId;
  focus: FocusArea;
  railVisible: boolean;
  board: BoardViewState;
  decisions: TuiDecisionQueueState;
  swarm: SwarmViewState;
  sessions: SessionsViewState;
  teamView: TeamInspectorState;
  missionView: MissionInspectorState;
  system: SystemViewState;
  overlays: OverlayState[];
  freshness: FreshnessState;
  mutations: ActionStoreState;
  statusMessage: string | null;
  pendingPtyHandoff: PtyHandoffRequest | null;
};

export type DecisionKeyInput = {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
};

export type BeginMutationInput = {
  targetKey: string;
  kind: MutationKind;
  path: string;
  method?: "POST" | "PUT" | "DELETE";
  revision?: number;
  decisionId?: string;
  promptId?: number;
  decisionKind?: "session" | "team" | "mission";
  payload: Record<string, unknown>;
  now: number;
  requestId?: string;
};

export type WorkbenchAction =
  | { type: "navigate-workspace"; workspace: WorkspaceId }
  | { type: "push-deep-view"; view: DeepView }
  | { type: "pop-view" }
  | { type: "push-overlay"; overlay: OverlayState }
  | { type: "update-overlay"; overlay: OverlayState }
  | { type: "pop-overlay" }
  | { type: "clear-overlays" }
  | { type: "set-focus-area"; focus: FocusArea }
  | { type: "toggle-rail"; visible?: boolean }
  | { type: "set-role"; role: DeviceRole }
  | { type: "set-prompt-answers-enabled"; enabled: boolean }
  | { type: "set-projects"; projects: ProjectGroupSummary[]; activeProjectId?: string | null }
  | { type: "set-active-project"; projectId: string | null }
  | { type: "board-snapshot"; board: BoardSnapshot }
  | { type: "board-move"; offset: -1 | 1 }
  | { type: "board-toggle-ended" }
  | { type: "board-cycle-composer-mode" }
  | { type: "board-set-project-filter"; projectId: string | null }
  | { type: "decision-queue-snapshot"; queue: DecisionQueueSnapshot }
  | {
      type: "decision-key";
      input: DecisionKeyInput;
      now: number;
      requestId?: string;
      sessionStatus?: string;
      needsControl?: boolean;
      hasControlLease?: boolean;
      unseen?: boolean;
    }
  | { type: "decision-mark-answered"; decisionKey: string }
  | { type: "swarm-cycle-subview" }
  | { type: "swarm-set-subview"; subView: SwarmSubView }
  | { type: "swarm-select-unit"; unitKey: string | null }
  | { type: "goal-select-cycle"; teamId: string }
  | { type: "sessions-snapshot"; items: SessionSummary[] }
  | { type: "sessions-select"; sessionId: string | null }
  | { type: "sessions-set-tab"; tab: SessionSubTab }
  | { type: "sessions-toggle-tools" }
  | {
      type: "sessions-set-filters";
      provider?: string | null;
      status?: string | null;
      location?: "cloud" | "laptop" | null;
    }
  | { type: "team-set-tab"; tab: TeamSubTab }
  | { type: "team-entries-synced"; teamId: string; entries: EntryHead[]; cursor: number; ticks: number }
  | { type: "team-entry-move"; offset: -1 | 1 | "top" | "bottom" }
  | { type: "team-cycle-kind-filter" }
  | { type: "team-toggle-follow" }
  | { type: "team-toggle-detail" }
  | { type: "team-toggle-finished" }
  | { type: "team-select-member"; memberId: string | null }
  | { type: "mission-move-subtask"; offset: -1 | 1 }
  | { type: "mission-toggle-entries" }
  | { type: "mission-toggle-detail" }
  | { type: "mission-toggle-follow" }
  | { type: "mission-progress-received"; page: MissionProgressPage }
  | { type: "mission-child-entries-synced"; teamId: string; entries: EntryHead[]; cursor: number; more: boolean }
  | { type: "system-set-tab"; tab: SystemSubTab }
  | { type: "system-resources-snapshot"; resources: ResourcesSnapshot }
  | { type: "system-set-permissions-filter"; filter: "all" | "rejected" | "raised" }
  | { type: "freshness-event"; event: FreshnessEvent }
  | { type: "mutation-begin"; mutation: BeginMutationInput }
  | { type: "mutation-resolve"; targetKey: string; requestId: string; now: number; result?: unknown }
  | { type: "mutation-fail"; targetKey: string; requestId: string; now: number; message: string; status?: number; settled?: boolean }
  | { type: "mutation-retry"; targetKey: string; now: number }
  | { type: "mutation-discard"; targetKey: string }
  | { type: "clear-pty-handoff" }
  | { type: "set-status-message"; message: string | null };
