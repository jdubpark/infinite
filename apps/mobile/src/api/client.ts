import type { Attention, AttentionState, PromptKind, PromptOption, Provider } from "@infinite/attention";
import {
  createMultiRouteSupervisor,
  createRemoteClient,
  RemoteError,
  sessionListReader,
  sortMachinesForStartup,
  type MachineRouteCandidate,
  type MultiRouteSupervisor,
  type RemoteAccessToken,
  type RemoteClient,
  type RemoteEvents,
  type RemoteRequestOptions,
} from "@infinite/remote";
import * as Crypto from "expo-crypto";
import { loadClientId } from "../store/connection";
import type { TeamLineup, TeamProject, TeamRole, TeamStatus } from "../features/teams/model";
import { APP_BACKGROUND_GRACE_MS, inForeground, onForegroundChange } from "./foreground";

export { sortMachinesForStartup, type MachineRouteCandidate };
export type Connection = {
  id?: string;
  machineId?: string;
  label?: string;
  url: string;
  token: string;
  alwaysOn?: boolean;
  lastConnectedAt?: number;
  environment?: "local" | "cloud";
  routes?: MachineRouteCandidate[];
  relay?: { machineId: string };
  access?: RemoteAccessToken;
};
export const connectionKey = (connection: Pick<Connection, "id" | "url" | "relay">) => connection.id ?? `${connection.url}/${connection.relay?.machineId ?? "direct"}`;
type Remote = {
  secrets: string;
  client: RemoteClient;
  supervisor?: MultiRouteSupervisor;
  calls: number;
  retired?: boolean;
};
const remotes = new Map<string, Remote>();
const sessionReaders = new Map<string, ReturnType<typeof sessionListReader<SessionRow>>>();
const remoteKey = (connection: Connection) => `${connectionKey(connection)}/${connection.url}/${connection.relay?.machineId ?? "direct"}`;
export function closeConnection(connection: Connection) {
  remotes.get(remoteKey(connection))?.client.close();
  remotes.delete(remoteKey(connection));
  sessionReaders.delete(remoteKey(connection));
}
function remote(connection: Connection) {
  const key = remoteKey(connection);
  let saved = remotes.get(key);
  const secrets = JSON.stringify([
    connection.token,
    connection.access?.clientId,
    connection.access?.clientSecret,
    connection.routes,
    connection.machineId,
  ]);
  if (!saved || saved.secrets !== secrets) {
    saved?.client.close();
    const targetMachineId = connection.machineId ?? connection.relay?.machineId;
    if (connection.routes?.length && targetMachineId) {
      const supervisor = createMultiRouteSupervisor({
        machine: {
          machineId: targetMachineId,
          label: connection.label,
          alwaysOn: connection.alwaysOn,
          routes: connection.routes,
        },
        token: connection.token,
        access: connection.access,
        randomBytes: Crypto.getRandomBytes,
      });
      saved = { secrets, client: supervisor, supervisor, calls: 0 };
    } else {
      saved = { secrets, client: createRemoteClient(connection, { randomBytes: Crypto.getRandomBytes }), calls: 0 };
    }
    remotes.set(key, saved);
  }
  return saved;
}
function drop(key: string, entry: Remote) {
  if (remotes.get(key) === entry) remotes.delete(key);
  entry.retired = true;
  entry.client.close();
}
let backgroundedAt = 0;
let backgroundResetTimer: ReturnType<typeof setTimeout> | undefined;
let wakeVersion = 0;
const wakeListeners = new Set<() => void>();

export function wakeConnections(forceDropIdle = true) {
  wakeVersion += 1;
  for (const [key, entry] of [...remotes]) {
    if (entry.supervisor) {
      void entry.supervisor.onWake().catch(() => {});
      continue;
    }
    if (entry.calls === 0) {
      if (forceDropIdle) drop(key, entry);
    } else {
      entry.retired = true;
      if (remotes.get(key) === entry) remotes.delete(key);
    }
  }
  for (const listener of [...wakeListeners]) listener();
}

onForegroundChange((foreground) => {
  if (!foreground) {
    backgroundedAt = Date.now();
    clearTimeout(backgroundResetTimer);
    backgroundResetTimer = setTimeout(() => {
      backgroundResetTimer = undefined;
      if (!inForeground())
        for (const [key, entry] of remotes) if (entry.calls === 0) drop(key, entry);
    }, APP_BACKGROUND_GRACE_MS);
    return;
  }
  clearTimeout(backgroundResetTimer); backgroundResetTimer = undefined;
  const longSleep = Date.now() - backgroundedAt >= APP_BACKGROUND_GRACE_MS;
  backgroundedAt = 0;
  wakeConnections(longSleep);
});
async function call<T>(entry: Remote, path: string, options: RemoteRequestOptions): Promise<T> {
  entry.calls++;
  try {
    return await entry.client.request<T>(path, options);
  } finally {
    entry.calls--;
    if (entry.retired && entry.calls === 0) {
      try { entry.client.close(); } catch {}
    }
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly attention?: Attention,
  ) {
    super(message);
  }
}

export type ControlCode = "control-busy" | "control-lost";
export class ControlRefusal extends ApiError {
  constructor(
    message: string,
    readonly code: ControlCode,
  ) {
    super(message, 409, code);
  }
}

type MachineMeListener = (connection: Connection, me: Me) => void;
const machineMeListeners = new Set<MachineMeListener>();
export function subscribeMachineMe(listener: MachineMeListener): () => void {
  machineMeListeners.add(listener);
  return () => machineMeListeners.delete(listener);
}

export async function api<T>(
  connection: Connection,
  path: string,
  init: {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    body?: unknown;
    control?: string;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const { timeoutMs = 12000, ...options } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const read = (init.method ?? "GET") === "GET" && init.body === undefined;
  let saved: Remote | undefined;
  try {
    const headers = {
      "X-Infinite-Client": await loadClientId(),
      ...(init.control ? { "X-Infinite-Control": init.control } : {}),
    };
    const request = { ...options, headers, signal: controller.signal };
    saved = remote(connection);
    const startWake = wakeVersion;
    const raceWakeRead = async (): Promise<T> => {
      if (!read) return call<T>(saved!, path, request);
      const WAKE_SENTINEL = Symbol("wake");
      let listener: (() => void) | undefined;
      const onWakeSignal = new Promise<typeof WAKE_SENTINEL>(resolve => {
        listener = () => {
          if (wakeVersion > startWake) resolve(WAKE_SENTINEL);
        };
        wakeListeners.add(listener);
        if (wakeVersion > startWake) resolve(WAKE_SENTINEL);
      });
      try {
        const outcome = await Promise.race([call<T>(saved!, path, request), onWakeSignal]);
        if (outcome === WAKE_SENTINEL && !controller.signal.aborted) {
          saved = remote(connection);
          return await call<T>(saved, path, request);
        }
        return outcome as T;
      } finally {
        if (listener) wakeListeners.delete(listener);
      }
    };
    try {
      try {
        const result = await raceWakeRead();
        if (read && path === "/me" && result && typeof result === "object") {
          for (const listener of [...machineMeListeners]) {
            try { listener(connection, result as unknown as Me); } catch {}
          }
        }
        return result;
      } catch (error) {
        if (!read || !(error instanceof RemoteError) || error.code !== "disconnected" || !inForeground()) throw error;
        saved = remote(connection);
        const retried = await call<T>(saved, path, request);
        if (path === "/me" && retried && typeof retried === "object") {
          for (const listener of [...machineMeListeners]) {
            try { listener(connection, retried as unknown as Me); } catch {}
          }
        }
        return retried;
      }
    } catch (error) {
      if (error instanceof RemoteError) {
        const value = error.body as { error?: string; code?: string; attention?: Attention } | undefined;
        const code = value?.code ?? value?.error ?? error.code;
        if (code === "control-busy" || code === "control-lost") throw new ControlRefusal(error.message, code);
        throw new ApiError(error.message, error.status, code, value?.attention);
      }
      throw error;
    }
  } catch (error) {
    if (read && controller.signal.aborted && saved && saved.calls === 0) drop(remoteKey(connection), saved);
    if ((error as Error).name === "AbortError")
      throw new ApiError(
        "The host did not respond. Input delivery may be uncertain.",
        0,
      );
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function listSessions(connection: Connection): Promise<SessionRow[]> {
  const key = remoteKey(connection);
  let read = sessionReaders.get(key);
  if (!read) sessionReaders.set(key, read = sessionListReader<SessionRow>());
  return read(path => api(connection, path));
}

export function openEvents(connection: Connection, options: {
  topics: string[];
  after?: number;
  onEvent(event: { topic: string; data: unknown }): void;
  onClose(event: { code: number; error?: RemoteError }): void;
}): Promise<RemoteEvents> {
  return remote(connection).client.openEvents(options);
}

export type ExecutionLocation = "cloud" | "laptop" | "sprite";
export type EffortLevel = "low" | "medium" | "high" | "xhigh";
export type ExecutionState =
  | { location: "cloud" | "laptop"; state: "connecting" | "online" | "offline" | "preparing" | "paused"; cloudReady: boolean; checkpoint?: { id: string; capturedAt: string }; reason?: string; reconciliation?: "available" }
  | { location: "sprite"; state: "forking" | "online" | "warm" | "cold" | "paused" | "held"; cloudReady: boolean; spriteName?: string; previewUrl?: string; idleCostPerHourUsd?: 0; checkpoint?: { id: string; capturedAt: string }; reason?: string; reconciliation?: "available" };

export type ControlLease = { id: string; label: string; expiresAt: number };
export type SessionRow = {
  id: string;
  machineId?: string;
  executionLocation?: ExecutionLocation;
  threadId?: string;
  effort?: EffortLevel;
  spriteName?: string;
  spritePreviewUrl?: string;
  departing?: true;
  backend?: "infinite" | "cmux";
  projectId?: string;
  team?: { runId: string; memberId: string; revision: number; role: TeamRole; taskId?: string };
  managedBy?: { kind: "mission"; missionId: string; teamId?: string };
  resumable?: boolean;
  archivedAt?: string;
  title: string;
  reading?: {
    now?: { text: string; source: "jev"; for: string; at: string };
    waitingOnYou?: boolean;
    title?: { text: string; source: "first-line" | "jev-first-line" | "writer"; model?: string };
  };
  provider: Provider;
  accountId?: string;
  providerInstanceId?: string;
  continuationId?: string;
  quotaPoolId?: string;
  accountBindingVersion?: number;
  status: string;
  createdAt: string;
  pid?: number;
  exitCode?: number;
  outputTailIncomplete?: true;
  seq: number;
  attention: Attention;
  capabilities?: { terminalSnapshot?: 1; inputControl?: 1 };
  control?: ControlLease | null;
  execution?: ExecutionState;
};
export type SessionDetail = SessionRow & { screen?: string; context: string; contextVersion: number; initialPrompt: string };
export type AnswerReceipt = { requestId: string; state: "delivered" | "uncertain"; seq: number; result: "closed" | "still-open" | "changed" };
export type SoloSpriteLifecycleState = "forking" | "online" | "warm" | "cold" | "paused" | "held" | "destroyed";
export type SoloSpriteBudgetStatus = {
  monthlyCapUsd: number; currentMonthSpendUsd: number; remainingBudgetUsd: number; maxConcurrentActive: number;
  activeSprites: number; sleepingSprites: number; heldRequests: number; admissionAllowed: boolean; holdReason?: string;
};
export type SoloSpriteRecord = {
  id: string; spriteName: string; sessionId: string; threadId: string; projectId: string; provider: Provider;
  state: SoloSpriteLifecycleState; previewUrl?: string; previewPort: number; keepAwakeActive: boolean;
  idleCostPerHourUsd: 0; estimatedActiveSpendUsd: number; createdAt: string; updatedAt: string; lastActiveAt: string;
  sleptAt?: string; destroyedAt?: string; holdReason?: string;
};
export type Me = {
  role: "owner" | "controller" | "viewer";
  environment: string;
  machine?: { id: string; label: string; environment: string; alwaysOn?: boolean };
  backends?: ("infinite" | "cmux")[];
  providers?: Provider[];
  backendProviders?: { infinite: Provider[]; cmux?: Provider[] };
  execution?: { laptop?: boolean; cloudHandoff?: boolean; sprite?: boolean; default?: ExecutionLocation };
  soloSprites?: { enabled: boolean; monthlyCapUsd?: number; activeHourlyRateUsd?: number; previewPort?: number; budget?: SoloSpriteBudgetStatus };
  projects?: (TeamProject & { authorizedAccounts?: string[] })[];
  capabilities?: { signals: boolean; answer: boolean; push: boolean; dictation?: { model: string } };
  teams?: { enabled: boolean; lineup?: TeamLineup; evaluatorOverlaps?: string[] };
  goals?: { enabled: boolean };
  usage?: { enabled: boolean; budgets?: Record<string, unknown> };
};

export type ProjectGroupKind = "owner" | "repository" | "implicit";
export type ProjectGroupCheckout = { projectId: string; name: string; path: string; primary: boolean; teamReady: boolean; identityFrom?: "source" | "host-scan" };
export type ProjectGroupRepo = { projectId: string; name: string; path: string; key?: string; checkouts: ProjectGroupCheckout[] };
export type ProjectGroup = {
  id: string; name: string; kind: ProjectGroupKind; hidden: boolean; repos: ProjectGroupRepo[]; implicit: boolean; revision: number;
  createdAt: string; updatedAt: string;
};
export type ProjectGroupSuggestion = { name: string; repos: string[]; groupIds: string[]; reason: "shared-parent" | "shared-linear-project" };
export type ProjectGroupList = { groups: ProjectGroup[]; suggestions: ProjectGroupSuggestion[] };
export type ProjectGroupUpdateRequest = { requestId: string; revision: number; name?: string; repos?: string[]; hidden?: boolean; primary?: string[] };
export type MissionStatus = "planning" | "working" | "needs-input" | "paused" | "blocked" | "ready-for-review" | "cancelled";
export type MissionSubtask = {
  id: string; repoProjectId: string; title: string; objective: string; size: "solo" | "team"; parallelism: number;
  dependsOn: string[]; status: "queued" | "running" | "done" | "cancelled" | "blocked"; teamId?: string; teamStatus?: TeamStatus;
};
export type MissionDecision = {
  id: string; question: string; options: string[]; createdAt: string; subtaskId?: string; childDecisionId?: string;
  answer?: string; answeredAt?: string; answeredBy?: "owner" | "coordinator" | "connector"; source?: { kind: "connector"; id: string; name: string };
  recommendation?: { answers: string[]; reason: string; outcome?: "matched" | "different" | "other" };
};
export type MissionUsageTotals = {
  cost: number; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number };
  messages: number; pricing: { configured: number; provider: number; unknown: number };
};
export type MissionUsage = {
  total: MissionUsageTotals; byProfile: Record<string, MissionUsageTotals>;
  byProvider: Partial<Record<Provider, MissionUsageTotals>>; unmeasuredMembers: number;
};
export type Mission = {
  id: string; groupId: string; groupName: string; repoProjectIds: string[]; title: string; objective: string;
  maxSubtasks: number; maxMinutes: number; deadlineAt: string; revision: number; status: MissionStatus;
  reason?: string;
  stopReason?: "deadline";
  clockStoppedAt?: string;
  createdAt: string; updatedAt: string; lineup: TeamLineup;
  coordinator?: { memberId: string; sessionId: string; status: "running" | "waiting" | "stopped" };
  dispatchSummary?: string; subtasks: MissionSubtask[]; decisions: MissionDecision[];
  steering: { text: string; revision: number; at: string; source?: { kind: "connector" | "github-review"; id: string; name: string } | "coordinator" | "slack" }[]; events: { at: string; text: string }[];
  result?: { summary: string; revision: number; at: string };
  usage?: MissionUsage;
};
export type BoardColumn = "needs-input" | "working" | "review" | "ended";
export type BoardAttempt = { workId: string; number: number; of: number; superseded: boolean };
export type BoardItem = {
  kind: "mission" | "team" | "goal"; id: string; title: string; groupId?: string; projectName: string;
  column: BoardColumn; status: string; detail: string; stopReason?: "deadline"; createdAt?: string; updatedAt: string;
  subtasks?: { total: number; running: number; done: number };
  attempt?: BoardAttempt;
};
export type Board = { items: BoardItem[] };

export type LogEvent = {
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
};

export type ChatMessage = { id: string; role: string; text: string; toolName?: string; ts?: string };
export type MessagesPage = { messages: ChatMessage[]; cursor: string | number; more?: boolean; source?: string; available?: boolean };
export type PendingConversationRequest = {
  promptId: number;
  kind: PromptKind;
  title: string;
  detail?: string;
  options: PromptOption[];
  acceptsText: boolean;
  destructive?: boolean;
  tool?: string;
  since: string;
};
export type ActiveConversationTurn = {
  working: boolean;
  state: AttentionState;
  since: string;
  now: string;
  lastActivityAt: string;
  lastTool?: { tool: string; summary: string; at: string };
};
export type CommandOutputSummary = {
  latestFrameSeq: number;
  bufferedBytes: number;
  frameCount: number;
  truncated: boolean;
  updatedAt: string | null;
};
export type ConversationSnapshot = {
  sessionId: string;
  runtimeId?: string;
  snapshotSequence: number;
  mode: "snapshot" | "delta";
  synchronized: boolean;
  messages: ChatMessage[];
  activeTurn: ActiveConversationTurn | null;
  pendingRequests: PendingConversationRequest[];
  historyCursor: string | null;
  source: "transcript" | "recording";
  available: boolean;
  commandOutput?: CommandOutputSummary;
};
export type CodexHomeMode = "isolated" | "shadow";
export type QuotaWindowKind = "session" | "weekly" | "monthly" | "other";
export type QuotaSourceKind = "provider" | "observed" | "estimated";
export type QuotaSnapshotStatus = "available" | "limited" | "stale" | "unknown" | "unsupported";
export type AccountProvider = Provider | "antigravity";
export type QuotaWindow = {
  id: string;
  kind: QuotaWindowKind;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: string;
  unit?: "percent" | "requests" | "tokens" | "credits";
  used?: number;
  limit?: number;
};
export type QuotaSnapshot = {
  quotaPoolId: string;
  provider: AccountProvider;
  label: string;
  accountIds: string[];
  status: QuotaSnapshotStatus;
  source: QuotaSourceKind;
  windows: QuotaWindow[];
  fetchedAt: string | null;
  staleAfterMs: number;
  bindingVersion?: number;
  lastError?: string;
};
export type PublicContinuationDomain = {
  id: string;
  provider: AccountProvider;
  label: string;
  codexHomeMode?: CodexHomeMode;
  sharedInstanceIds: string[];
};
export type PublicSubscriptionAccount = {
  id: string;
  provider: AccountProvider;
  label: string;
  kind: "subscription";
  quotaPoolId: string;
  continuationId: string;
  bindingVersion: number;
  enabled: boolean;
  codexHomeMode?: CodexHomeMode;
  planUsd?: number;
};
export type PublicProviderInstance = {
  id: string;
  provider: AccountProvider;
  label: string;
  accountId: string;
  continuationId: string;
  quotaPoolId: string;
  enabled: boolean;
  default: boolean;
  models?: string[];
};
export type ProviderAccountsResponse = {
  accounts: PublicSubscriptionAccount[];
  instances: PublicProviderInstance[];
  continuations: PublicContinuationDomain[];
  quotaPools: QuotaSnapshot[];
};
export type Money = { usd: number; unpriced: number };
export type Balance = { amount: number; currency: string; asOf: string; stale: boolean } | null;
export type AccountView = {
  id: string;
  kind: "metered" | "subscription";
  month?: Money;
  planUsd?: number;
  planSource?: "config" | "owner";
  balance: Balance;
  label?: string;
  provider?: AccountProvider;
  quotaPoolId?: string;
  continuationId?: string;
  quota?: QuotaSnapshot;
};
export type UsageTotals = { cost: number; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }; messages: number; pricing: { configured: number; provider: number; unknown: number } };
export type UsageBudget = { usd: number; period: "day" | "week" | "month" };
export type UsageSummary = {
  period?: { start: string; end: string };
  providers?: Record<string, { measured: boolean; period: { start: string; end: string }; spent?: UsageTotals; previous?: UsageTotals; budget?: UsageBudget; unmeasuredSessions: number }>;
  month: { start: string; end: string; spent: Money; previous: Money; plansUsd: number; unmeasuredSessions: number };
  accounts: AccountView[];
  quotaPools?: QuotaSnapshot[];
};
export type CreateSessionInput = {
  requestId: string; backend?: "infinite" | "cmux"; provider: string; projectId: string; title: string; prompt: string;
  accountId?: string; providerInstanceId?: string; effort?: EffortLevel; executionLocation?: ExecutionLocation;
};
export type ThreadSelection = {
  provider: Provider; accountId?: string; providerInstanceId?: string; continuationId?: string; quotaPoolId?: string;
  accountBindingVersion?: number; model?: string; effort?: EffortLevel; executionLocation?: ExecutionLocation; spriteName?: string;
};
export type MoveMilestone = "workspace-installed" | "conversation-imported" | "continuation-dispatched" | "continuation-observed";
export type ThreadReceiptKind =
  | "thread-created" | "provider-switched" | "account-rotated" | "handoff-injected" | "thread-moved"
  | "sprite-attached" | "sprite-slept" | "sprite-woke" | MoveMilestone;
export type ThreadTimelineReceipt = {
  id: string; kind: ThreadReceiptKind; at: string; summary: string;
  from?: Partial<ThreadSelection> & { machineId?: string; sessionId?: string };
  to?: Partial<ThreadSelection> & { machineId?: string; sessionId?: string };
  reason?: string; resumedMode?: "native" | "context-handoff" | "delta-handoff"; milestone?: MoveMilestone; transferKey?: string;
};
export type Thread = {
  id: string; projectId: string; title: string; cwd: string; createdAt: string; updatedAt: string; archivedAt?: string;
  departing?: { transferId: string; targetMachineId?: string; targetLocation?: ExecutionLocation; frozenAt: string };
  activeSessionId: string; sessionIds: string[]; currentSelection: ThreadSelection; receipts: ThreadTimelineReceipt[]; autoRotateEnabled: boolean;
};
export type ThreadSwitchRequest = {
  requestId: string; provider?: Provider; accountId?: string; providerInstanceId?: string; model?: string;
  effort?: EffortLevel; executionLocation?: ExecutionLocation; prompt?: string; reason?: string;
};
export type ThreadSwitchResponse = {
  thread: Thread; previousSessionId: string; activeSessionId: string;
  resumedMode: "native" | "context-handoff" | "delta-handoff"; receipt: ThreadTimelineReceipt;
};
export type FollowUpMode = "queue" | "steer";
export type FollowUpItem = {
  id: string; requestId: string; revision: number; threadId: string; sessionId: string; text: string;
  mode: FollowUpMode; status: "queued" | "dispatched" | "cancelled"; createdAt: string; updatedAt: string;
  dispatchedAt?: string; dispatchedSessionId?: string;
};
export type FollowUpQueueState = {
  threadId: string; sessionId: string; paused: boolean;
  pauseReason?: "owner-halt" | "spend-fuse" | "needs-you" | "departing"; items: FollowUpItem[];
};
export type MovePhase = "complete" | "prepare" | "accept";
export type WorkspaceGitBundlePayload = {
  baseBranch?: string; headRef?: string; headCommit: string; stagedCommit?: string; worktreeCommit?: string;
  untrackedPaths: string[]; deletedPaths: string[]; bundleBase64: string; bundleSha256: string;
  casChunks?: { path: string; sha256: string; mode: number; size: number }[];
};
export type ThreadMovePackage = {
  transferId: string; transferKey: string; sourceMachineId: string; sourceThreadId: string; sourceSessionId: string;
  projectId: string; targetLocation: ExecutionLocation; targetMachineId?: string; selection: ThreadSelection;
  threadSnapshot: Thread; gitPayload?: WorkspaceGitBundlePayload; casBlobs?: Record<string, string>;
  resumePrompt?: string; createdAt: string;
};
export type MoveSessionRequest = {
  requestId: string; phase?: MovePhase; targetLocation: ExecutionLocation; targetMachineId?: string;
  resumePrompt?: string; preferDetachedWorktree?: boolean; gitPayload?: WorkspaceGitBundlePayload;
  casBlobs?: Record<string, string>; package?: ThreadMovePackage;
};
export type ThreadMoveReceipt = {
  transferKey: string; transferId: string; sourceMachineId: string; sourceThreadId: string; targetThreadId: string;
  targetSessionId: string; targetCwd: string; detachedWorktree: boolean;
  milestones: { milestone: MoveMilestone; at: string }[]; completed: boolean;
};
export type ProjectFile = { path: string; name: string; text?: string; mimeType: string; size: number; modifiedAt: string; base64?: string };
export type PendingGeneration = { id: string; capturedAt: string; receivedAt: string; reason: "session-running" | "cloud-changed" | "apply-failed" | "awaiting-apply"; category?: string; message?: string };
export type ProjectSyncStatus = { projectId: string; lastSyncedAt?: string; appliedAt?: string; appliedManifest?: string; pendingGeneration?: PendingGeneration };
export function pendingLabel(pending: PendingGeneration) {
  if (pending.reason === "session-running") return "a session is running";
  if (pending.reason === "cloud-changed") return "cloud files changed";
  if (pending.reason === "apply-failed") return `apply failed (${pending.category ?? "other"})${pending.message ? `: ${pending.message}` : ""}`;
  return "no session is running; ready to apply";
}
export type SourcePendingStatus = { reason: "session-running" | "fetch-failed" | "diverged" | "apply-failed"; category?: string; message?: string; since: string };
export type ProjectSourceStatus = { mode: "github" | "laptop"; repository?: string; baseBranch?: string; mirrorHead?: string; appliedHead?: string; fetchedAt?: string; appliedAt?: string; pending?: SourcePendingStatus; savedBranches?: string[] };
export type ProjectDetail = { id: string; name: string; sync: ProjectSyncStatus; source?: ProjectSourceStatus };
export function sourceLabel(source: ProjectSourceStatus, now = Date.now()) {
  const head = source.appliedHead ? source.appliedHead.slice(0, 8) : "none";
  const parts = [`Follows GitHub ${source.repository}@${source.baseBranch} · host ${head} · fetched ${ago(source.fetchedAt, now)}`];
  const pending = source.pending;
  if (pending?.reason === "session-running") parts.push("waiting: session running");
  else if (pending?.reason === "fetch-failed") parts.push(`fetch failed: ${pending.category ?? "other"}${pending.message ? `: ${pending.message}` : ""}`);
  else if (pending?.reason === "diverged") parts.push(`host diverged from origin/${source.baseBranch}`);
  else if (pending?.reason === "apply-failed") parts.push(`apply failed (${pending.category ?? "other"})`);
  const lastSaved = source.savedBranches?.[source.savedBranches.length - 1];
  if (lastSaved) parts.push(`saved local edits on ${lastSaved}`);
  return parts.join(" · ");
}
export function ago(iso?: string, now = Date.now()) {
  if (!iso) return "never";
  const s = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
}

export type AssessedState = "met" | "not-met" | "inconclusive";
export type ComposedState = AssessedState | "pending-owner";
export type VerdictCounts = { met: number; notMet: number; inconclusive: number; pendingOwner: number };
export type GoalAssessment = {
  verdictId: string; revision: number; head: string; kind: "reviewed" | "no-change";
  result: AssessedState; evaluatorResult?: AssessedState;
  reason?: "no-independent-evaluator" | "evaluator-unavailable" | "record-unavailable" | "context-too-large";
  counts: VerdictCounts; criteria: { id: string; state: ComposedState }[]; at: string; progress: number;
};
export type GoalVerdictView = {
  cycle: number; teamId: string; verdictId: string; kind: "reviewed" | "no-change"; head: string; at: string;
  label: "Agent assessment, provisional";
  result: AssessedState; evaluatorResult?: AssessedState; differs: boolean; reason?: string; counts: VerdictCounts; progress: number;
  owner?: { result: "achieved" | "not-achieved" | "inconclusive"; agrees?: boolean };
  criteria: { id: string; producer: "host" | "evaluator" | "owner"; state: ComposedState; label: "host receipt" | "agent assessment" | "waiting for you" | "your rating";
    reason?: string; evaluatorState?: AssessedState; receipt?: { handle: string; outcome: "pass" | "fail" | "unknown" }; handles?: string[]; note?: string }[];
  evaluator?: { profileId: string; family: string; sharedFamily: boolean; alsoReviewed: boolean };
  detail: "available" | "expired";
};

export type GoalMetricsPoint = { cycle: number; run: string; revision: number; head: string; value: number; at: string };
export type GoalMetricsSeries = { command: string; label?: string; name: string; configured: boolean; points: GoalMetricsPoint[] };
export type GoalMetricsView = { series: GoalMetricsSeries[]; omittedSeries: number; omittedValues: number; dropped: number };

export const TEAM_ENTRY_KINDS = ["contract", "finding", "blocker", "handoff", "report", "integration", "check", "direction"] as const;
export type TeamEntryKind = (typeof TEAM_ENTRY_KINDS)[number];
export type TeamEntryAuthority = "receipt" | "claim" | "direction";
export type TeamEntryState = "active" | "superseded" | "withdrawn";
export type TeamEntryAuthorKind = "host" | "member" | "owner";
export type TeamEntryHead = {
  entryId: string;
  seq: number;
  scope?: "run" | "mission";
  runId?: string;
  revision: number;
  at: string;
  kind: TeamEntryKind;
  author: TeamEntryAuthorKind;
  authority: TeamEntryAuthority;
  authorRole?: TeamRole | "mission-coordinator";
  authorMemberId?: string;
  taskId?: string;
  supersedes?: string;
  headCommit?: string;
  paths?: string[];
  subtaskIds?: string[];
  unreadRequired?: string[];
  summary: string;
  bodyBytes: number;
  state: TeamEntryState;
};
export type TeamEntryPage = { entries: TeamEntryHead[]; cursor: number; more: boolean };
export type TeamEntryDetail = { head: TeamEntryHead; body: unknown };
export type TeamEntryQuery = { kinds?: TeamEntryKind[]; taskId?: string; since?: number; limit?: number };

export type MissionProgressWorkerStatus = "starting" | "running" | "exited" | "unavailable" | "recording-error" | "unknown" | "mismatched" | "not-sampled";
export type MissionProgressMember = {
  runId: string;
  memberId: string;
  sessionId: string;
  revision: number;
  role: TeamRole;
  taskId?: string;
  recordedStatus: "queued" | "running" | "waiting" | "reported" | "stopped" | "unavailable";
  exitConfirmedAt?: string;
  workerStatus: MissionProgressWorkerStatus;
};
export type MissionProgressCheck = {
  revision: number;
  round?: number;
  headCommit?: string;
  status: "running" | "passed" | "failed" | "interrupted";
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
  status: TeamStatus;
  assignments: MissionProgressMember[];
  checks: MissionProgressCheck[];
  assignmentsTruncated?: true;
  checksTruncated?: true;
};
export type MissionProgressChild = { kind: "not-created" } | { kind: "missing" } | { kind: "mismatched" } | MissionProgressLinkedChild;
export type MissionProgressSnapshot = {
  mission: {
    id: string;
    title: string;
    status: MissionStatus;
    revision: number;
    coordinator?: {
      runId: string;
      memberId: string;
      sessionId: string;
      revision: number;
      role: "mission-coordinator";
      recordedStatus: "queued" | "running" | "reported" | "stopped";
      workerStatus: MissionProgressWorkerStatus;
    };
  };
  subtasks: {
    id: string;
    title: string;
    repoProjectId: string;
    status: MissionSubtask["status"];
    replacesSubtaskId?: string;
    child: MissionProgressChild;
  }[];
  subtasksTruncated?: true;
};
export type MissionProgressObservation = {
  cursor: string;
  sequence: number;
  observedAt: string;
  snapshot: MissionProgressSnapshot;
};
export type MissionProgressResyncReason = "initial" | "invalid-cursor" | "host-restarted" | "mission-mismatch" | "history-evicted" | "retention-gap" | "cursor-ahead";
export type MissionProgressPage = {
  missionId: string;
  generation: string;
  cursor: string;
  observedAt: string;
  resync: { required: false } | { required: true; reason: MissionProgressResyncReason };
  observations: MissionProgressObservation[];
  snapshot: MissionProgressSnapshot;
};

export function listTeamEntries(connection: Connection, teamId: string, query: TeamEntryQuery = {}): Promise<TeamEntryPage> {
  const params = new URLSearchParams();
  if (query.kinds) for (const kind of query.kinds) params.append("kind", kind);
  if (query.taskId) params.set("task", query.taskId);
  if (query.since !== undefined) params.set("since", String(query.since));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const suffix = params.toString();
  return api<TeamEntryPage>(connection, `/teams/${teamId}/entries${suffix ? `?${suffix}` : ""}`);
}

export function getTeamEntry(connection: Connection, teamId: string, entryId: string): Promise<TeamEntryDetail> {
  return api<TeamEntryDetail>(connection, `/teams/${teamId}/entries/${entryId}`);
}

export function getMissionProgress(connection: Connection, missionId: string, cursor?: string): Promise<MissionProgressPage> {
  const suffix = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return api<MissionProgressPage>(connection, `/missions/${missionId}/progress${suffix}`);
}

export function conversationSnapshot(connection: Connection, id: string, afterSequence = 0, limit = 100): Promise<ConversationSnapshot> {
  return api<ConversationSnapshot>(connection, `/sessions/${encodeURIComponent(id)}/conversation-snapshot?afterSequence=${afterSequence}&limit=${limit}`);
}

export function providerAccounts(connection: Connection): Promise<ProviderAccountsResponse> {
  return api<ProviderAccountsResponse>(connection, "/provider-accounts");
}

export function refreshQuotaPools(connection: Connection): Promise<{ quotaPools: QuotaSnapshot[] }> {
  return api<{ quotaPools: QuotaSnapshot[] }>(connection, "/quota-pools/refresh", { method: "POST", body: {} });
}

export function createSession(connection: Connection, input: CreateSessionInput): Promise<SessionRow> {
  return api<SessionRow>(connection, "/sessions", { method: "POST", body: input });
}

export function getThread(connection: Connection, threadId: string): Promise<Thread> {
  return api<Thread>(connection, `/threads/${encodeURIComponent(threadId)}`);
}

export function switchThread(
  connection: Connection,
  threadId: string,
  body: ThreadSwitchRequest,
): Promise<ThreadSwitchResponse> {
  return api<ThreadSwitchResponse>(connection, `/threads/${encodeURIComponent(threadId)}/switch`, {
    method: "POST",
    body,
  });
}

async function unwrapFollowUpQueue(
  sessionId: string,
  response: unknown,
  reload: () => Promise<FollowUpQueueState>,
): Promise<FollowUpQueueState> {
  if (response && typeof response === "object") {
    const record = response as { queue?: FollowUpQueueState; items?: FollowUpItem[] };
    if (record.queue && Array.isArray(record.queue.items)) return record.queue;
    if (Array.isArray(record.items)) return response as FollowUpQueueState;
  }
  return reload().catch(() => ({ threadId: "", sessionId, paused: false, items: [] }));
}

export function listFollowUps(connection: Connection, sessionId: string): Promise<FollowUpQueueState> {
  return api<FollowUpQueueState>(connection, `/sessions/${encodeURIComponent(sessionId)}/followups`);
}

export async function createFollowUp(
  connection: Connection,
  sessionId: string,
  body: { requestId: string; revision?: number; text: string; mode: FollowUpMode },
): Promise<FollowUpQueueState> {
  const res = await api<unknown>(
    connection,
    `/sessions/${encodeURIComponent(sessionId)}/followups`,
    { method: "POST", body },
  );
  return unwrapFollowUpQueue(sessionId, res, () => listFollowUps(connection, sessionId));
}

export async function updateFollowUp(
  connection: Connection,
  sessionId: string,
  itemId: string,
  body: { revision: number; text?: string; mode?: FollowUpMode; position?: number },
): Promise<FollowUpQueueState> {
  const res = await api<unknown>(
    connection,
    `/sessions/${encodeURIComponent(sessionId)}/followups/${encodeURIComponent(itemId)}`,
    { method: "PUT", body },
  );
  return unwrapFollowUpQueue(sessionId, res, () => listFollowUps(connection, sessionId));
}

export async function deleteFollowUp(
  connection: Connection,
  sessionId: string,
  itemId: string,
): Promise<FollowUpQueueState> {
  const res = await api<unknown>(
    connection,
    `/sessions/${encodeURIComponent(sessionId)}/followups/${encodeURIComponent(itemId)}`,
    { method: "DELETE" },
  );
  return unwrapFollowUpQueue(sessionId, res, () => listFollowUps(connection, sessionId));
}

export function moveSession(connection: Connection, sessionId: string, body: MoveSessionRequest & { phase: "prepare" }): Promise<ThreadMovePackage>;
export function moveSession(connection: Connection, sessionId: string, body: MoveSessionRequest): Promise<ThreadMoveReceipt>;
export function moveSession(connection: Connection, sessionId: string, body: MoveSessionRequest): Promise<ThreadMoveReceipt | ThreadMovePackage> {
  return api<ThreadMoveReceipt | ThreadMovePackage>(connection, `/sessions/${encodeURIComponent(sessionId)}/move`, { method: "POST", body, timeoutMs: 120_000 });
}
export function moveThread(connection: Connection, threadId: string, body: MoveSessionRequest & { phase: "prepare" }): Promise<ThreadMovePackage>;
export function moveThread(connection: Connection, threadId: string, body: MoveSessionRequest): Promise<ThreadMoveReceipt>;
export function moveThread(connection: Connection, threadId: string, body: MoveSessionRequest): Promise<ThreadMoveReceipt | ThreadMovePackage> {
  return api<ThreadMoveReceipt | ThreadMovePackage>(connection, `/threads/${encodeURIComponent(threadId)}/move`, { method: "POST", body, timeoutMs: 120_000 });
}

export function soloSpritesStatus(connection: Connection): Promise<SoloSpriteBudgetStatus> {
  return api<SoloSpriteBudgetStatus>(connection, "/solo-sprites/status");
}

export function wakeSprite(connection: Connection, spriteName: string): Promise<SoloSpriteRecord> {
  return api<SoloSpriteRecord>(connection, `/solo-sprites/${encodeURIComponent(spriteName)}/wake`, {
    method: "POST",
    body: {},
  });
}

export function sleepSprite(connection: Connection, spriteName: string): Promise<SoloSpriteRecord> {
  return api<SoloSpriteRecord>(connection, `/solo-sprites/${encodeURIComponent(spriteName)}/sleep`, {
    method: "POST",
    body: {},
  });
}

export const FOLDED_PASTE_THRESHOLD_BYTES = 32 * 1024;
export const PR_WATCH_POLL_INTERVAL_MS = 2 * 60_000;
export const PR_WATCH_MAX_COMMENT_WAKES = 10;
export type TurnCheckpointFileEntry = { path: string; previousPath?: string; status: "added" | "modified" | "deleted" | "renamed" };
export type TurnCheckpointRecord = { id: string; threadId: string; sessionId: string; projectId: string; cwd: string; turnIndex: number; baselineRef: string; baselineCommit: string; postTurnRef?: string; postTurnCommit?: string; headCommitBefore: string; headCommitAfter?: string; turnFiles: TurnCheckpointFileEntry[]; excludedExternalPaths: string[]; createdAt: string; completedAt?: string; stale?: boolean; staleReason?: string };
export type TurnDiffFilePatch = TurnCheckpointFileEntry & { patch: string };
export type TurnDiffResult = { threadId: string; turnIndex: number; checkpointId: string; baselineCommit: string; postTurnCommit: string; files: TurnDiffFilePatch[]; excludedExternalPaths: string[]; stale: boolean };
export type ThreadRewindMode = "conversation-only" | "conversation-and-files";
export type ThreadRewindReceipt = { id: string; requestId: string; threadId: string; sessionId: string; toTurnIndex: number; mode: ThreadRewindMode; restoredCommit?: string; invalidatedCheckpointIds: string[]; invalidatedCheckReceiptIds: string[]; rewoundAt: string; summary: string };
export type ThreadCheckpointsResponse = { checkpoints: TurnCheckpointRecord[]; staleCheckReceiptIds: string[]; rewindReceipts: ThreadRewindReceipt[] };
export type SideChatTurn = { id: string; requestId?: string; role: "user" | "assistant"; text: string; at: string; promotedAt?: string; promotedRequestId?: string };
export type SideChatRecord = { id: string; threadId: string; sessionId: string; projectId: string; cwd: string; pinnedBaseCommit: string; provider: string; model?: string; readOnlyVerified: boolean; turns: SideChatTurn[]; createdAt: string; updatedAt: string };
export type SideChatPromoteMode = "queue" | "steer" | "input";
export type ComposerQuoteChip = { id: string; kind: "diff-quote" | "assistant-cite" | "folded-paste"; label: string; filePath?: string; startLine?: number; endLine?: number; turnIndex?: number; messageId?: string; content: string; byteLength: number };
export type PrWatchRegistration = { id: string; projectId: string; threadId?: string; repoSlug: string; branch: string; prNumber: number; prePushConfirmed: boolean; pollIntervalMs: number; maxCommentWakes: number; commentWakesEmitted: number; lastSeenCommentId?: string; lastCheckedAt?: string; active: boolean; exhaustedReason?: string; createdAt: string; updatedAt: string };
export function utf8ByteLength(text: string): number {
  return typeof TextEncoder !== "undefined" ? new TextEncoder().encode(text).length : encodeURIComponent(text).replace(/%[0-9A-Fa-f]{2}/g, "x").length;
}
export function shouldAutoFoldPaste(text: string): boolean { return utf8ByteLength(text) >= FOLDED_PASTE_THRESHOLD_BYTES; }
export function renderComposerPromptWithChips(prompt: string, chips: readonly ComposerQuoteChip[]): string {
  if (!chips.length) return prompt;
  const blocks = chips.map(chip => chip.kind === "diff-quote" ? `[Quoted diff ${chip.filePath ?? chip.label}${chip.startLine !== undefined ? `:${chip.startLine}${chip.endLine && chip.endLine !== chip.startLine ? `-${chip.endLine}` : ""}` : ""}]\n\`\`\`diff\n${chip.content}\n\`\`\`` : chip.kind === "assistant-cite" ? `[Cited assistant context: ${chip.label}${chip.turnIndex !== undefined ? ` (turn #${chip.turnIndex})` : ""}]\n> ${chip.content.split(/\r?\n/).join("\n> ")}` : `[Folded paste attachment: ${chip.label} (${chip.byteLength} bytes)]\n\`\`\`text\n${chip.content}\n\`\`\``);
  const trimmed = prompt.trim();
  return trimmed ? `${blocks.join("\n\n")}\n\n${trimmed}` : blocks.join("\n\n");
}
export function listThreadCheckpoints(connection: Connection, threadId: string): Promise<ThreadCheckpointsResponse> { return api<ThreadCheckpointsResponse>(connection, `/threads/${encodeURIComponent(threadId)}/checkpoints`); }
export function getTurnDiff(connection: Connection, threadId: string, turnIndex: number): Promise<TurnDiffResult> { return api<TurnDiffResult>(connection, `/threads/${encodeURIComponent(threadId)}/checkpoints/${turnIndex}/diff`); }
export function rewindThread(connection: Connection, threadId: string, body: { requestId: string; turnIndex: number; mode: ThreadRewindMode }): Promise<ThreadRewindReceipt> { return api<ThreadRewindReceipt>(connection, `/threads/${encodeURIComponent(threadId)}/rewind`, { method: "POST", body }); }
export function getSideChat(connection: Connection, threadId: string): Promise<{ sideChat: SideChatRecord | null }> { return api<{ sideChat: SideChatRecord | null }>(connection, `/threads/${encodeURIComponent(threadId)}/side`); }
export function askSideChat(connection: Connection, threadId: string, body: { requestId: string; question: string; provider?: string; model?: string }): Promise<{ sideChat: SideChatRecord; turn: SideChatTurn }> { return api<{ sideChat: SideChatRecord; turn: SideChatTurn }>(connection, `/threads/${encodeURIComponent(threadId)}/side`, { method: "POST", body }); }
export function promoteSideTurn(connection: Connection, threadId: string, body: { requestId: string; sideTurnId: string; mode: SideChatPromoteMode; note?: string }): Promise<{ sideChat: SideChatRecord; promoted: { mode: string; requestId: string } }> { return api<{ sideChat: SideChatRecord; promoted: { mode: string; requestId: string } }>(connection, `/threads/${encodeURIComponent(threadId)}/side/promote`, { method: "POST", body }); }
export function sendThreadInput(connection: Connection, threadId: string, body: { requestId: string; text: string; submit?: boolean }): Promise<{ requestId: string; state: "delivered" | "uncertain"; summary?: string }> { return api<{ requestId: string; state: "delivered" | "uncertain"; summary?: string }>(connection, `/threads/${encodeURIComponent(threadId)}/input`, { method: "POST", body }); }
export function listPrWatches(connection: Connection, projectId: string): Promise<{ watches: PrWatchRegistration[] }> { return api<{ watches: PrWatchRegistration[] }>(connection, `/pr-watch?projectId=${encodeURIComponent(projectId)}`); }
export function registerPrWatch(connection: Connection, body: { requestId: string; projectId: string; threadId?: string; repoSlug: string; branch: string; prNumber: number; prePushConfirmed: boolean; pollIntervalMs?: number; maxCommentWakes?: number }): Promise<PrWatchRegistration> { return api<PrWatchRegistration>(connection, "/pr-watch", { method: "POST", body }); }
export function deletePrWatch(connection: Connection, watchId: string): Promise<{ removed: boolean }> { return api<{ removed: boolean }>(connection, `/pr-watch/${encodeURIComponent(watchId)}`, { method: "DELETE" }); }
export type ThreadObjectiveHeader = { objective: string; acceptedConstraints: string[]; activeFiles?: string[]; currentBranch?: string };
export type ThreadPolicyUpdateInput = { autoRotateEnabled?: boolean; objectiveHeader?: ThreadObjectiveHeader };
export function updateThreadPolicy(connection: Connection, threadId: string, body: ThreadPolicyUpdateInput): Promise<Thread> { return api<Thread>(connection, `/threads/${encodeURIComponent(threadId)}`, { method: "PUT", body }); }
