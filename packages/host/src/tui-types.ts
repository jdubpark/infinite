import type { OptionRole } from "@infinite/attention";
import type { QueueDecision } from "./decision-queue.js";
import type { EntryHead } from "./evidence/entry-types.js";
import type { ProductGoal } from "./goal-types.js";
import type { MissionProgressPage } from "./mission-progress.js";
import type { Board, Mission } from "./mission-types.js";
import type { DecisionRecommendation } from "./question-recommendation.js";
import type { TeamListItem } from "./team-list.js";
import type { TeamRun } from "./team-types.js";
import type { TeamBriefStatus } from "./team-watch.js";
import type { Session, WorkerState } from "./types.js";
import type { GoalVerdictView } from "./verdict-view.js";
import type { ConversationSnapshot, ProviderAccountsResponse, QuotaSnapshot } from "./wave-p0-types.js";
import type { ExecutionLocation, FollowUpItem, SoloSpriteBudgetStatus, SoloSpriteRecord, Thread } from "./wave-p1-types.js";
import type { ComposerQuoteChip } from "./wave-p2-types.js";

export type TuiLaunchMode = "mission" | "ask" | "team" | "goal" | "session";
export type TuiProvider = "claude" | "codex" | "antigravity" | "opencode" | "grok" | "demo";
export type TuiTaskKind = "mission" | "team" | "goal" | "session";
export type TuiTaskFilter = "all" | "needs-input" | "working" | "review" | "sessions" | "ended";

export interface TuiProjectChoice {
  key: string;
  groupId: string;
  groupName: string;
  repoProjectId: string;
  repoName: string;
  checkoutId?: string;
  checkoutName?: string;
  boundToCwd?: boolean;
  primary?: boolean;
  teamReady?: boolean;
  sourceSummary?: string;
}

export interface TuiTaskFocus {
  kind: TuiTaskKind;
  id: string;
  title: string;
  projectLabel: string;
}

export interface TuiTaskItem {
  identity: string;
  kind: TuiTaskKind;
  id: string;
  title: string;
  projectLabel: string;
  groupId?: string;
  projectId?: string;
  bucket: "needs-input" | "working" | "review" | "sessions" | "ended";
  status: string;
  detail: string;
  progress?: string;
  updatedAt: string;
  needsInput?: boolean;
}

export interface TuiSessionOption {
  index: number;
  label: string;
  role: OptionRole;
}

export type TuiOpenPrompt =
  | {
      kind: "mission";
      key: string;
      missionId: string;
      decisionId: string;
      revision: number;
      title: string;
      question: string;
      options: string[];
      answerMode?: "approval" | "single" | "multiple";
      recommendation?: DecisionRecommendation;
    }
  | {
      kind: "team";
      key: string;
      teamId: string;
      decisionId: string;
      revision: number;
      title: string;
      question: string;
      options: string[];
      answerMode?: "approval" | "single" | "multiple";
      recommendation?: DecisionRecommendation;
      held?: boolean;
    }
  | {
      kind: "session";
      key: string;
      sessionId: string;
      promptId: number;
      title: string;
      question: string;
      detail?: string;
      options: TuiSessionOption[];
      acceptsText: boolean;
      terminalOnly: boolean;
      destructivePattern?: string;
    };

export type TuiAuthorityKind =
  | "owner-input"
  | "host-receipt"
  | "agent-claim"
  | "evaluator-assessment"
  | "decision-needed"
  | "system-notice"
  | "error";

export interface TuiTranscriptCell {
  id: string;
  at: string;
  authority: TuiAuthorityKind;
  headline: string;
  lines: string[];
  taskIdentity?: string;
}

export interface TuiPendingMutation {
  requestId: string;
  label: string;
  endpoint: string;
  method: "POST" | "PUT" | "DELETE";
  body?: unknown;
  headers?: Record<string, string>;
  onSuccessFocus?: { kind: TuiTaskKind; projectLabel: string };
  sessionAction?: { sessionId: string; kind: "input" | "answer" | "stop" };
  haltFormat?: "engage" | "release";
  waveP2Format?: "rewind" | "side-promote" | "pr-watch";
  waveP2Meta?: { threadId?: string; targetToken?: string; previewText?: string; pinKey?: string };
  attempted?: boolean;
  phase?: "submitting" | "uncertain";
  restoreDraftOnRefusal?: string;
}

export interface TuiCommandSpec {
  name: string;
  aliases?: readonly string[];
  usage: string;
  summary: string;
  takesArg: "none" | "optional" | "required";
}

export type TuiOverlayState =
  | { kind: "none" }
  | { kind: "slash"; selectedIndex: number }
  | { kind: "mention"; query: string; tokenStart: number; tokenEnd: number; selectedIndex: number }
  | { kind: "tasks"; filter: TuiTaskFilter; selectedIndex: number }
  | { kind: "inbox"; selectedIndex: number }
  | { kind: "projects"; selectedIndex: number }
  | { kind: "modes"; selectedIndex: number }
  | { kind: "confirm-cancel"; target: TuiTaskFocus };

export interface TuiDraftPin {
  focus: TuiTaskFocus | null;
  openPrompt: TuiOpenPrompt | null;
}

export interface TuiStashedDraft {
  text: string;
  cursor: number;
  pinnedContext: TuiDraftPin | null;
  chips?: ComposerQuoteChip[];
}

export interface TuiComposerState {
  text: string;
  cursor: number;
  history: string[];
  historyIndex: number | null;
  savedDraft: string;
  pinnedContext?: TuiDraftPin | null;
  stashedDraft?: TuiStashedDraft | null;
  chips?: ComposerQuoteChip[];
}

export type TuiSwarmPane = "roster" | "posts" | "detail";
export type TuiSwarmFilter = "all" | "mentions" | "receipts" | "needs-you" | "sprites";

export interface TuiSwarmEntryDetail {
  runId: string;
  entryId: string;
  head: EntryHead;
  body: unknown;
}

export interface TuiSwarmTeamContextMember {
  memberId: string;
  sessionId: string;
  files: { path: string; reads: number; edits: number; lastAt: string }[];
}

export interface TuiSwarmHostData {
  teams: (TeamRun | TeamListItem)[];
  missions: Mission[];
  sprites: SoloSpriteRecord[];
  entriesByTeam: Record<string, EntryHead[]>;
  contextByTeam: Record<string, TuiSwarmTeamContextMember[]>;
  entryDetails: Record<string, TuiSwarmEntryDetail>;
  lastSyncedAt?: string;
}

export interface TuiSwarmBoardState {
  open: boolean;
  activePane: TuiSwarmPane;
  detailSource?: "roster" | "posts";
  filter: TuiSwarmFilter;
  zoomed: boolean;
  rosterIndex: number;
  postIndex: number;
  detailScroll: number;
  lastSeenSeqByTeam: Record<string, number>;
}

export type TuiFocusedDetail =
  | { kind: "mission"; mission: Mission; progress: MissionProgressPage | null }
  | { kind: "team"; team: TeamRun; entries: EntryHead[]; brief?: TeamBriefStatus }
  | { kind: "goal"; goal: ProductGoal; verdicts: GoalVerdictView[] }
  | { kind: "session"; session: Session & Partial<WorkerState>; conversationSnapshot?: ConversationSnapshot };

export interface TuiHostSnapshot {
  machineLabel: string;
  origin: string;
  role: string;
  defaultTeamProvider?: TuiProvider;
  projects: TuiProjectChoice[];
  board: Board;
  sessions: (Session & Partial<WorkerState>)[];
  tasks: TuiTaskItem[];
  decisionQueue: QueueDecision[];
  halted?: { host: boolean; projectIds: string[] };
  fuseOpen?: { host: boolean; projectIds: string[] };
  providerAccounts?: ProviderAccountsResponse;
  quotaPools?: QuotaSnapshot[];
  focusedDetail?: TuiFocusedDetail;
  lastPolledAt?: string;
  pollError?: string;
}

export interface TuiObserverMemory {
  initialized: boolean;
  seenDecisionKeys: Set<string>;
  seenReviewTaskIds: Set<string>;
  focusedIdentity?: string;
  missionFingerprints: Map<string, string>;
  teamFingerprints: Map<string, string>;
  goalFingerprints: Map<string, string>;
  sessionFingerprints: Map<string, string>;
}

export interface TuiOptions {
  selectedProjectKey?: string;
  launchMode?: TuiLaunchMode;
  sessionProvider?: TuiProvider;
  defaultExecutionLocation?: ExecutionLocation;
}

export interface TuiPendingRewind {
  threadId: string;
  sessionId: string;
  projectId: string;
  cwd?: string;
  turnIndex: number;
  mode: "conversation-and-files";
}

export interface TuiState {
  launchMode: TuiLaunchMode;
  sessionProvider: TuiProvider;
  teamProvider?: TuiProvider;
  sessionAccountId?: string;
  sessionInstanceId?: string;
  selectedSessionId?: string;
  defaultExecutionLocation?: ExecutionLocation;
  activeThread?: Thread | null;
  followUps?: FollowUpItem[];
  followUpsPausedReason?: string;
  soloSpriteBudget?: SoloSpriteBudgetStatus | null;
  swarm?: TuiSwarmHostData;
  swarmBoard?: TuiSwarmBoardState;
  selectedProjectKey: string;
  focus: TuiTaskFocus | null;
  openPrompt: TuiOpenPrompt | null;
  pendingMutation: TuiPendingMutation | null;
  pendingRewind?: TuiPendingRewind | null;
  busyLabel: string | null;
  statusNotice: string;
  composer: TuiComposerState;
  overlay: TuiOverlayState;
  transcript: TuiTranscriptCell[];
  scrollLinesFromBottom: number;
  snapshot: TuiHostSnapshot;
}

export type TuiKeyName =
  | "enter"
  | "newline"
  | "tab"
  | "shift-tab"
  | "escape"
  | "backspace"
  | "delete"
  | "left"
  | "right"
  | "up"
  | "down"
  | "word-left"
  | "word-right"
  | "home"
  | "end"
  | "page-up"
  | "page-down"
  | "ctrl-c"
  | "ctrl-d"
  | "ctrl-n"
  | "ctrl-t"
  | "ctrl-i"
  | "ctrl-p"
  | "ctrl-l"
  | "ctrl-u"
  | "ctrl-k"
  | "ctrl-w"
  | "ctrl-r"
  | "alt-s"
  | "alt-j";

export type TuiInputToken =
  | { type: "text"; text: string; pasted: boolean }
  | { type: "key"; key: TuiKeyName }
  | { type: "paste-error"; message: string };

export type TuiEffect =
  | { kind: "submit"; rawText: string; pinnedPrompt?: TuiOpenPrompt | null; pinnedFocus?: TuiTaskFocus | null }
  | {
      kind: "run-command";
      name: string;
      arg: string;
      rawCommand?: string;
      chips?: ComposerQuoteChip[];
      pinnedPrompt?: TuiOpenPrompt | null;
      pinnedFocus?: TuiTaskFocus | null;
    }
  | { kind: "focus-task"; task: TuiTaskFocus; statusNotice?: string }
  | { kind: "focus-decision"; decision: QueueDecision; statusNotice?: string }
  | { kind: "swarm-sync" }
  | { kind: "swarm-load-detail"; runId: string; entryId: string }
  | { kind: "select-project"; project: TuiProjectChoice }
  | { kind: "retry-pending" }
  | { kind: "discard-pending" }
  | { kind: "confirm-cancel-task"; target: TuiTaskFocus }
  | { kind: "open-watch"; target: TuiTaskFocus; mode: "watch" | "logs" | "board" }
  | { kind: "open-board" }
  | { kind: "open-attach"; sessionId: string; monitorOnly?: boolean }
  | { kind: "refresh" }
  | { kind: "quit" };

export interface TuiOverlayItem {
  id: string;
  label: string;
  badge?: string;
  detail?: string;
  selected: boolean;
}

export interface TuiOverlayView {
  title: string;
  hint: string;
  tabs?: { label: string; active: boolean }[];
  items: TuiOverlayItem[];
  emptyText: string;
}

export interface TuiRenderedFrame {
  ansi: string;
  plainLines: string[];
  cursorRow: number;
  cursorCol: number;
  maxScrollLines: number;
}
