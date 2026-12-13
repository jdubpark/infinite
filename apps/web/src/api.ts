import { createContext, useContext } from "react";
import {
  createMultiRouteSupervisor,
  createRemoteClient,
  RemoteError,
  sessionListReader,
  sortMachinesForStartup,
  type MachineRouteCandidate,
  type RemoteClient,
} from "@infinite/remote";
import type { Attention, AttentionState, Prompt, PromptKind, PromptOption, Provider } from "@infinite/attention";
export { sortMachinesForStartup, type MachineRouteCandidate };
export type ExecutionLocation = "cloud" | "laptop" | "sprite";
export type EffortLevel = "low" | "medium" | "high" | "xhigh";
export type ExecutionState =
  | { location: "cloud" | "laptop"; state: "connecting" | "online" | "offline" | "preparing" | "paused"; cloudReady: boolean; checkpoint?: { id: string; capturedAt: string }; reason?: string; reconciliation?: "available" }
  | { location: "sprite"; state: "forking" | "online" | "warm" | "cold" | "paused" | "held"; cloudReady: boolean; spriteName?: string; previewUrl?: string; idleCostPerHourUsd?: 0; checkpoint?: { id: string; capturedAt: string }; reason?: string; reconciliation?: "available" };
export type Connection = {
  id: string;
  machineId?: string;
  label: string;
  url: string;
  token: string;
  alwaysOn?: boolean;
  lastConnectedAt?: number;
  environment?: "local" | "cloud";
  routes?: MachineRouteCandidate[];
  relay?: { machineId: string };
};
export type ControlLease = { id: string; label: string; expiresAt: number };
export type Session = {
  id: string;
  machineId?: string;
  executionLocation?: ExecutionLocation;
  threadId?: string;
  effort?: EffortLevel;
  spriteName?: string;
  spritePreviewUrl?: string;
  departing?: true;
  backend?: "infinite" | "cmux";
  resumable?: boolean;
  title: string;
  provider: string;
  accountId?: string;
  providerInstanceId?: string;
  continuationId?: string;
  quotaPoolId?: string;
  accountBindingVersion?: number;
  projectId: string;
  status: string;
  createdAt: string;
  archivedAt?: string;
  pid?: number;
  outputTailIncomplete?: true;
  seq: number;
  screen?: string;
  initialPrompt?: string;
  context?: string;
  contextVersion: number;
  capabilities?: { terminalSnapshot?: 1; inputControl?: 1 };
  control?: ControlLease | null;
  runtime?: { id: string; location: string; transport: "pty" | "cmux" };
  terminalSize?: { cols: number; rows: number };
  execution?: ExecutionState;
  attention?: Attention;
  usage?: UsageTotals;
  team?: { runId: string; memberId: string; role: string };
  managedBy?: { kind: "mission"; missionId: string; teamId?: string };
};
export type DecisionRecommendation = { answers: string[]; reason: string; outcome?: "matched" | "different" | "other" };
export type QueueOrigin = { id: string; title: string; projectId?: string; team?: { id: string; title: string; role: string } };
export type QueueDecisionRecord = {
  id: string; question: string; options: string[]; answerMode?: "approval" | "single" | "multiple"; createdAt: string;
  revision?: number; memberId?: string; answer?: string; answeredAt?: string; answeredBy?: "owner" | "coordinator" | "connector";
  source?: { kind: "connector"; id: string; name: string }; intentQuestions?: string[]; subtaskId?: string; childDecisionId?: string;
  recommendation?: DecisionRecommendation;
};
export type QueueDecision =
  | { kind: "session"; key: string; since: string; origin: QueueOrigin; answerPath: string; prompt: Prompt; terminalOnly?: true }
  | { kind: "team"; key: string; since: string; origin: QueueOrigin; answerPath: string; revision: number; decision: QueueDecisionRecord; held?: true }
  | { kind: "mission"; key: string; since: string; origin: QueueOrigin; answerPath: string; revision: number; decision: QueueDecisionRecord };
export type DecisionQueue = { decisions: QueueDecision[] };
export type LogEvent = {
  seq: number;
  at: string;
  type: "signal" | (string & {});
  data: Record<string, unknown>;
};
type TeamProfileDetails = { id: string; label: string; model: string; tier?: "light" | "strong"; dataUse?: "standard" | "contributor"; limitFallback?: string };
export type TeamModelProfile = TeamProfileDetails & ({ provider: "claude" | "codex" | "antigravity"; effort: string } | { provider: "opencode"; variant?: string });
export const evaluatorOverlapText = (ids: string[]) => `${ids.length === 1 ? "The evaluator profile" : "The evaluator profiles"} ${ids.join(", ")} ${ids.length === 1 ? "uses a model" : "use models"} that an implementer or an escalation also uses. Such a profile never assesses a cycle with that model’s work, so a verdict can end without an independent evaluator.`;
export type TeamLineup = { coordinator: TeamModelProfile; implementers: TeamModelProfile[]; integrator: TeamModelProfile; reviewer: TeamModelProfile; escalations?: TeamModelProfile[]; fallbacks?: TeamModelProfile[] };
export type TeamEvidence = { source: string; observation: string };
export type TeamBrief = { title: string; problem: string; evidence: TeamEvidence[]; dataShape: string; acceptance: string[]; expectedOutcome: string; uiChanges: boolean };
export type LinearTrackingView = {
  status: "pending" | "synced" | "blocked" | "error";
  reason?: string;
  checkedAt?: string;
  issue?: { id: string; identifier: string; url: string; title: string; description: string | null; state: { name: string; type: string }; updatedAt: string };
};
export type UsageTotals = { cost: number; tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }; messages: number; pricing: { configured: number; provider: number; unknown: number } };
export type TeamUsage = { total: UsageTotals; byProfile: Record<string, UsageTotals>; byProvider: Partial<Record<string, UsageTotals>>; unmeasuredMembers: number };
export type UsageBudget = { usd: number; period: "day" | "week" | "month" };
export type Money = { usd: number; unpriced: number };
export type Balance = { amount: number; currency: string; asOf: string; stale: boolean } | null;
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
export type UsageSummary = {
  period: { start: string; end: string };
  providers: Record<string, { measured: boolean; period: { start: string; end: string }; spent?: UsageTotals; previous?: UsageTotals; budget?: UsageBudget; unmeasuredSessions: number }>;
  month: { start: string; end: string; spent: Money; previous: Money; plansUsd: number; unmeasuredSessions: number };
  accounts: AccountView[];
  quotaPools?: QuotaSnapshot[];
};
export type CreateSessionInput = {
  requestId: string;
  backend?: "infinite" | "cmux";
  provider: string;
  projectId: string;
  title: string;
  prompt: string;
  accountId?: string;
  providerInstanceId?: string;
  effort?: EffortLevel;
  executionLocation?: ExecutionLocation;
};
export type SoloSpriteLifecycleState = "forking" | "online" | "warm" | "cold" | "paused" | "held" | "destroyed";
export type SoloSpriteBudgetStatus = {
  monthlyCapUsd: number; currentMonthSpendUsd: number; remainingBudgetUsd: number; maxConcurrentActive: number;
  activeSprites: number; sleepingSprites: number; heldRequests: number; admissionAllowed: boolean; holdReason?: string;
};
export type SoloSpriteRecord = {
  id: string; spriteName: string; sessionId: string; threadId: string; projectId: string; provider: string;
  state: SoloSpriteLifecycleState; previewUrl?: string; previewPort: number; keepAwakeActive: boolean;
  idleCostPerHourUsd: 0; estimatedActiveSpendUsd: number; createdAt: string; updatedAt: string; lastActiveAt: string;
  sleptAt?: string; destroyedAt?: string; holdReason?: string;
};
export type ThreadSelection = {
  provider: string; accountId?: string; providerInstanceId?: string; continuationId?: string; quotaPoolId?: string;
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
export type ThreadTurn = {
  turnIndex: number; id: string; sessionId: string; provider: string; accountId?: string; providerInstanceId?: string;
  continuationId?: string; model?: string; effort?: EffortLevel; role: "user" | "assistant" | "system"; text: string;
  at: string; seq?: number; interrupted?: boolean; requestId?: string;
};
export type Thread = {
  id: string; projectId: string; title: string; cwd: string; createdAt: string; updatedAt: string; archivedAt?: string;
  departing?: { transferId: string; targetMachineId?: string; targetLocation?: ExecutionLocation; frozenAt: string };
  activeSessionId: string; sessionIds: string[]; currentSelection: ThreadSelection; turns: ThreadTurn[];
  receipts: ThreadTimelineReceipt[]; autoRotateEnabled: boolean;
};
export type ThreadSwitchRequest = {
  requestId: string; provider?: string; accountId?: string; providerInstanceId?: string; model?: string;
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
  baseBranch?: string;
  headRef?: string;
  headCommit: string;
  stagedCommit?: string;
  worktreeCommit?: string;
  untrackedPaths: string[];
  deletedPaths: string[];
  bundleBase64: string;
  bundleSha256: string;
  casChunks?: { path: string; sha256: string; mode: number; size: number }[];
};
export type ThreadMovePackage = {
  transferId: string;
  transferKey: string;
  sourceMachineId: string;
  sourceThreadId: string;
  sourceSessionId: string;
  projectId: string;
  targetLocation: ExecutionLocation;
  targetMachineId?: string;
  selection: ThreadSelection;
  threadSnapshot: Thread;
  gitPayload?: WorkspaceGitBundlePayload;
  casBlobs?: Record<string, string>;
  resumePrompt?: string;
  createdAt: string;
};
export type MoveSessionRequest = {
  requestId: string;
  phase?: MovePhase;
  targetLocation: ExecutionLocation;
  targetMachineId?: string;
  resumePrompt?: string;
  preferDetachedWorktree?: boolean;
  gitPayload?: WorkspaceGitBundlePayload;
  casBlobs?: Record<string, string>;
  package?: ThreadMovePackage;
};
export type ThreadMoveReceipt = {
  transferKey: string; transferId: string; sourceMachineId: string; sourceThreadId: string; targetThreadId: string;
  targetSessionId: string; targetCwd: string; detachedWorktree: boolean;
  milestones: { milestone: MoveMilestone; at: string }[]; completed: boolean;
};
export type UsageDaily = { tz: string; accounts: string[]; days: { date: string; usd: number; byAccount: Record<string, number> }[] };
export type UsageProjectRow = { id: string; name: string; total: Money; month: Money; spark: number[]; unmeasured?: number };
export type UsageProject = {
  id: string; name: string; total: Money; unmeasured?: number;
  byKind: { goals: number; teams: number; sessions: number; briefings: number };
  goals: { id: string; title: string; total: Money; tasks: number }[];
  teams: { id: string; title: string; goalId?: string; total: Money }[];
  sessions: { id: string; title: string; total: Money }[];
  briefings: { total: Money; runs: number; unmeasured: number };
};
export type TaskUsage = { usd: number; unpriced: number; tokens: number; attempts: number; profiles: string[] };
export type OwnerRating = { score: 1 | 2 | 3 | 4 | 5; note?: string; at: string };
export type RubricScore = { score: 1 | 2 | 3 | 4 | 5; why: string };
export type Rubric = { version: 1; correctness: RubricScore; cleanliness: RubricScore; extensibility: RubricScore; docs: RubricScore; reviewerProfileId: string };
export type ModelRow = {
  profileId: string; label: string; provider: string; role: string; metered: boolean;
  attempts: number; integrated: number; rate: number; rateInterval: [number, number] | null;
  medianUsd: number | null; medianTokens: number | null; usdPerMTok: number | null;
  medianMinutes: number | null; meanReviewRounds: number | null;
  rubric: { correctness: number; cleanliness: number; extensibility: number; docs: number; n: number } | null;
  owner: { mean: number; n: number } | null; enough: boolean;
};
export type Suggestion = { text: string; profileId: string; comparedTo: string; role: string; n: [number, number] };
export type Scorecard = { rubricVersion: 1; minAttempts: number; rows: ModelRow[]; suggestions: Suggestion[] };
export type ProviderLimit = { provider: string; detectedAt: string; resetsAt?: string; expiresAt: string; sessionId: string; runId?: string; confidence: "corroborated" };
export type LimitSwitch = { fromProfileId?: string; toProfileId: string; reason: string; resetsAt?: string; memberId: string; at: string };
export const clock = (iso: string) => new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" }).format(new Date(iso));
export type ProviderCapabilities = { observesToolInputs?: boolean };
export type Me = {
  role: "owner" | "controller" | "viewer";
  environment: "cloud" | "local";
  machine?: { id: string; label: string; environment: string; alwaysOn?: boolean };
  backends?: ("infinite" | "cmux")[];
  backendProviders?: { infinite: string[]; cmux?: string[] };
  execution?: { laptop?: boolean; cloudHandoff?: boolean; sprite?: boolean; default?: ExecutionLocation };
  soloSprites?: { enabled: boolean; monthlyCapUsd?: number; activeHourlyRateUsd?: number; previewPort?: number; budget?: SoloSpriteBudgetStatus };
  capabilities?: { signals: boolean; answer: boolean; push: boolean; dictation?: { model: string }; swarmContext?: 1 };
  providers: string[];
  providerCapabilities?: Record<string, ProviderCapabilities>;
  projects: { id: string; name: string; authorizedAccounts?: string[]; linear?: { enabled: boolean }; team?: { establishChecks?: true; checks: { command: string; args: string[] }[]; setup?: { command: string; args: string[] } } }[];
  teams?: { enabled: boolean; lineup?: TeamLineup; evaluatorOverlaps?: string[] };
  goals?: { enabled: boolean };
  missions?: { enabled: boolean };
  providerLimits?: ProviderLimit[];
  usage?: { enabled: boolean; budgets: Partial<Record<string, UsageBudget>> };
  terminal?: { stream: boolean; duplex: boolean; raw: boolean; snapshot?: boolean; control?: boolean };
  permissions?: { workspaceDelegation?: number; decisionLog?: number };
};
const clientId = crypto.randomUUID();
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly control?: ControlLease | null) {
    super(message);
  }
}
export function isControlRefusal(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409 &&
    (error.code === "control-busy" || error.code === "control-lost");
}
export function isMissionManaged(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 409 && error.code === "mission-managed";
}
export const missionManagedLine = "Run by its mission coordinator. Talk to the coordinator from the mission.";
export async function api<T>(
  path: string,
  body?: unknown,
  method?: string,
  controlId?: string,
  timeoutMs = 12000,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`/api${path}`, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      "X-Infinite-Client": clientId,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(controlId ? { "X-Infinite-Control": controlId } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal: controller.signal,
  });
  const data = await response.json();
  if (!response.ok) throw new ApiError(data.error ?? "Connection failed", response.status, data.code ?? data.error, data.control);
  return data as T;
  } catch (error) {
    if ((error as Error).name === "AbortError") throw new Error("The host did not respond.");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
export const getDecisionQueue = (request: Api = api) => request<DecisionQueue>("/decision-queue");
export const names: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok Build",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  demo: "Rehearsal",
};

export type Api = typeof api;
export const ApiContext = createContext<Api>(api);
export const useApi = () => useContext(ApiContext);
export function postDecisionAnswer<T>(request: Api, answerPath: string, body: { requestId: string; revision: number; text: string }) {
  const path = answerPath.startsWith("/api/") ? answerPath.slice(4) : answerPath;
  return request<T>(path, body);
}
const sessionReaders = new WeakMap<Api, ReturnType<typeof sessionListReader<Session>>>();
export function readSessions(api: Api): Promise<Session[]> {
  let read = sessionReaders.get(api);
  if (!read) sessionReaders.set(api, read = sessionListReader<Session>());
  return read(path => api(path));
}
export function connectApi(connection: Connection): { api: Api; close: () => void } {
  const machineId = connection.machineId ?? connection.relay?.machineId;
  const supervisor = connection.routes && connection.routes.length > 1 && machineId
    ? createMultiRouteSupervisor({
        machine: {
          machineId,
          label: connection.label,
          alwaysOn: connection.alwaysOn,
          routes: connection.routes,
        },
        token: connection.token,
      })
    : undefined;
  const client: RemoteClient = supervisor ?? createRemoteClient(connection);
  const wake = () => {
    if (supervisor && (typeof document === "undefined" || document.visibilityState === "visible")) {
      void supervisor.onWake().catch(() => {});
    }
  };
  if (supervisor && typeof window !== "undefined") {
    window.addEventListener("online", wake);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", wake);
  }
  return {
    close: () => {
      if (supervisor && typeof window !== "undefined") {
        window.removeEventListener("online", wake);
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", wake);
      }
      client.close();
    },
    api: async <T>(path: string, body?: unknown, method?: string, controlId?: string): Promise<T> => {
      try {
        return await client.request<T>(path, {
          method: (method ?? (body ? "POST" : "GET")) as "GET" | "POST" | "PUT" | "DELETE",
          body,
          headers: { "X-Infinite-Client": clientId, ...(controlId ? { "X-Infinite-Control": controlId } : {}) },
        });
      } catch (error) {
        if (error instanceof RemoteError) {
          const value = error.body as { error?: string; code?: string; control?: ControlLease } | undefined;
          throw new ApiError(error.message, error.status, value?.code ?? value?.error ?? error.code, value?.control);
        }
        throw error;
      }
    },
  };
}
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
export function conversationSnapshot(id: string, afterSequence = 0, limit = 100, request: Api = api): Promise<ConversationSnapshot> {
  return request<ConversationSnapshot>(`/sessions/${encodeURIComponent(id)}/conversation-snapshot?afterSequence=${afterSequence}&limit=${limit}`);
}
export function providerAccounts(request: Api = api): Promise<ProviderAccountsResponse> {
  return request<ProviderAccountsResponse>("/provider-accounts");
}
export function refreshQuotaPools(request: Api = api): Promise<{ quotaPools: QuotaSnapshot[] }> {
  return request<{ quotaPools: QuotaSnapshot[] }>("/quota-pools/refresh", {});
}
export function createSession(input: CreateSessionInput, request: Api = api): Promise<Session> {
  return request<Session>("/sessions", input);
}
export function getThread(threadId: string, request: Api = api): Promise<Thread> {
  return request<Thread>(`/threads/${encodeURIComponent(threadId)}`);
}
export function switchThread(threadId: string, body: ThreadSwitchRequest, request: Api = api): Promise<ThreadSwitchResponse> {
  return request<ThreadSwitchResponse>(`/threads/${encodeURIComponent(threadId)}/switch`, body);
}
async function unwrapFollowUpQueue(
  sessionId: string,
  res: unknown,
  reload: () => Promise<FollowUpQueueState>,
): Promise<FollowUpQueueState> {
  if (res && typeof res === "object") {
    const record = res as { queue?: FollowUpQueueState; items?: FollowUpItem[] };
    if (record.queue && Array.isArray(record.queue.items)) return record.queue;
    if (Array.isArray(record.items)) return res as FollowUpQueueState;
  }
  return reload().catch(() => ({ threadId: "", sessionId, paused: false, items: [] }));
}
export function listFollowUps(sessionId: string, request: Api = api): Promise<FollowUpQueueState> {
  return request<FollowUpQueueState>(`/sessions/${encodeURIComponent(sessionId)}/followups`);
}
export async function createFollowUp(sessionId: string, body: { requestId: string; revision?: number; text: string; mode: FollowUpMode }, request: Api = api): Promise<FollowUpQueueState> {
  const res = await request<unknown>(`/sessions/${encodeURIComponent(sessionId)}/followups`, body);
  return unwrapFollowUpQueue(sessionId, res, () => listFollowUps(sessionId, request));
}
export async function updateFollowUp(sessionId: string, itemId: string, body: { revision: number; text?: string; mode?: FollowUpMode; position?: number }, request: Api = api): Promise<FollowUpQueueState> {
  const res = await request<unknown>(`/sessions/${encodeURIComponent(sessionId)}/followups/${encodeURIComponent(itemId)}`, body, "PUT");
  return unwrapFollowUpQueue(sessionId, res, () => listFollowUps(sessionId, request));
}
export async function deleteFollowUp(sessionId: string, itemId: string, request: Api = api): Promise<FollowUpQueueState> {
  const res = await request<unknown>(`/sessions/${encodeURIComponent(sessionId)}/followups/${encodeURIComponent(itemId)}`, undefined, "DELETE");
  return unwrapFollowUpQueue(sessionId, res, () => listFollowUps(sessionId, request));
}
export function moveSession(sessionId: string, body: MoveSessionRequest & { phase: "prepare" }, request?: Api): Promise<ThreadMovePackage>;
export function moveSession(sessionId: string, body: MoveSessionRequest, request?: Api): Promise<ThreadMoveReceipt>;
export function moveSession(sessionId: string, body: MoveSessionRequest, request: Api = api): Promise<ThreadMoveReceipt | ThreadMovePackage> {
  return request<ThreadMoveReceipt | ThreadMovePackage>(`/sessions/${encodeURIComponent(sessionId)}/move`, body);
}
export function moveThread(threadId: string, body: MoveSessionRequest & { phase: "prepare" }, request?: Api): Promise<ThreadMovePackage>;
export function moveThread(threadId: string, body: MoveSessionRequest, request?: Api): Promise<ThreadMoveReceipt>;
export function moveThread(threadId: string, body: MoveSessionRequest, request: Api = api): Promise<ThreadMoveReceipt | ThreadMovePackage> {
  return request<ThreadMoveReceipt | ThreadMovePackage>(`/threads/${encodeURIComponent(threadId)}/move`, body);
}
export function soloSpritesStatus(request: Api = api): Promise<SoloSpriteBudgetStatus> {
  return request<SoloSpriteBudgetStatus>("/solo-sprites/status");
}
export function listSoloSprites(request: Api = api): Promise<{ sprites: SoloSpriteRecord[]; budget?: SoloSpriteBudgetStatus }> {
  return request<{ sprites: SoloSpriteRecord[]; budget?: SoloSpriteBudgetStatus }>("/solo-sprites");
}
export function wakeSprite(spriteName: string, request: Api = api): Promise<SoloSpriteRecord> {
  return request<SoloSpriteRecord>(`/solo-sprites/${encodeURIComponent(spriteName)}/wake`, {});
}
export function sleepSprite(spriteName: string, request: Api = api): Promise<SoloSpriteRecord> {
  return request<SoloSpriteRecord>(`/solo-sprites/${encodeURIComponent(spriteName)}/sleep`, {});
}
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

export type MetricPoint = { cycle: number; run: string; revision: number; head: string; value: number; at: string };
export type MetricSeries = { command: string; label?: string; name: string; configured: boolean; points: MetricPoint[] };
export type GoalMetricsView = { series: MetricSeries[]; omittedSeries: number; omittedValues: number; dropped: number };

export type RepairLoopCause = "review" | "check" | "delivery";
export type RepairLoopOutcome = "resolved" | "blocked" | "cancelled" | "superseded" | "unresolved" | "in-progress";
export type RepairEventCoverage = "complete" | "incomplete";
export type RepairLoopSample = {
  runId: string;
  projectId: string;
  revision: number;
  cause: RepairLoopCause;
  outcome: RepairLoopOutcome;
  rounds: number;
  attempts: number;
  coldReplacements: number;
  failedResumes: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  failedCommit?: string;
  passingCommit?: string;
  measured: boolean;
  unfinished?: true;
  tokens?: number;
  usd?: number;
};
export type RepairLoopTotals = {
  runsExamined: number;
  eventCoverage?: RepairEventCoverage;
  incompleteRuns?: number;
  loopsTotal: number;
  resolved: number;
  unresolved: number;
  inProgress: number;
  byCause: Record<RepairLoopCause, number>;
  coldReplacements: number;
  failedResumes: number;
  measuredLoops: number;
  unmeasuredLoops: number;
  unfinishedLoops?: number;
  unmeasuredMembers: number;
  medianMinutes: number | null;
  p90Minutes: number | null;
  medianTokens: number | null;
  medianUsd: number | null;
};
export type RepairLoopReport = {
  windowDays: number;
  projectId?: string;
  totals: RepairLoopTotals;
  loops: RepairLoopSample[];
};

export const FOLDED_PASTE_THRESHOLD_BYTES = 32 * 1024;
export const PR_WATCH_POLL_INTERVAL_MS = 2 * 60_000;
export const PR_WATCH_MAX_COMMENT_WAKES = 10;

export type TurnCheckpointFileStatus = "added" | "modified" | "deleted" | "renamed";
export type TurnCheckpointFileEntry = {
  path: string;
  previousPath?: string;
  status: TurnCheckpointFileStatus;
};
export type TurnCheckpointRecord = {
  id: string;
  threadId: string;
  sessionId: string;
  projectId: string;
  cwd: string;
  turnIndex: number;
  baselineRef: string;
  baselineCommit: string;
  postTurnRef?: string;
  postTurnCommit?: string;
  headCommitBefore: string;
  headCommitAfter?: string;
  turnFiles: TurnCheckpointFileEntry[];
  excludedExternalPaths: string[];
  createdAt: string;
  completedAt?: string;
  stale?: boolean;
  staleReason?: string;
};
export type TurnDiffFilePatch = {
  path: string;
  previousPath?: string;
  status: TurnCheckpointFileStatus;
  patch: string;
};
export type TurnDiffResult = {
  threadId: string;
  turnIndex: number;
  checkpointId: string;
  baselineCommit: string;
  postTurnCommit: string;
  files: TurnDiffFilePatch[];
  excludedExternalPaths: string[];
  stale: boolean;
};
export type ThreadRewindMode = "conversation-only" | "conversation-and-files";
export type ThreadRewindRequest = {
  requestId: string;
  turnIndex: number;
  mode: ThreadRewindMode;
};
export type ThreadRewindReceipt = {
  id: string;
  requestId: string;
  threadId: string;
  sessionId: string;
  toTurnIndex: number;
  mode: ThreadRewindMode;
  restoredCommit?: string;
  invalidatedCheckpointIds: string[];
  invalidatedCheckReceiptIds: string[];
  rewoundAt: string;
  summary: string;
};
export type ThreadCheckpointsResponse = {
  checkpoints: TurnCheckpointRecord[];
  staleCheckReceiptIds: string[];
  rewindReceipts: ThreadRewindReceipt[];
};
export type SideChatTurn = {
  id: string;
  requestId?: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  promotedAt?: string;
  promotedRequestId?: string;
};
export type SideChatRecord = {
  id: string;
  threadId: string;
  sessionId: string;
  projectId: string;
  cwd: string;
  pinnedBaseCommit: string;
  provider: string;
  model?: string;
  readOnlyVerified: boolean;
  turns: SideChatTurn[];
  createdAt: string;
  updatedAt: string;
};
export type SideChatAskRequest = {
  requestId: string;
  question: string;
  provider?: "claude" | "codex" | "grok" | "opencode" | "antigravity" | "demo";
  model?: string;
};
export type SideChatPromoteMode = "queue" | "steer" | "input";
export type SideChatPromoteRequest = {
  requestId: string;
  sideTurnId: string;
  mode: SideChatPromoteMode;
  note?: string;
};
export type SideChatPromoteResponse = {
  sideChat: SideChatRecord;
  promoted: { mode: string; requestId: string };
};
export type PrWatchRegisterInput = {
  requestId: string;
  projectId: string;
  threadId?: string;
  repoSlug: string;
  branch: string;
  prNumber: number;
  prePushConfirmed: boolean;
  pollIntervalMs?: number;
  maxCommentWakes?: number;
};
export type PrWatchRegistration = {
  id: string;
  projectId: string;
  threadId?: string;
  repoSlug: string;
  branch: string;
  prNumber: number;
  prePushConfirmed: boolean;
  pollIntervalMs: number;
  maxCommentWakes: number;
  commentWakesEmitted: number;
  lastSeenCommentId?: string;
  lastCheckedAt?: string;
  active: boolean;
  exhaustedReason?: string;
  createdAt: string;
  updatedAt: string;
};
export type ComposerChipKind = "diff-quote" | "assistant-cite" | "folded-paste";
export type ComposerQuoteChip = {
  id: string;
  kind: ComposerChipKind;
  label: string;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  turnIndex?: number;
  content: string;
  byteLength: number;
};

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function shouldAutoFoldPaste(text: string): boolean {
  return utf8ByteLength(text) >= FOLDED_PASTE_THRESHOLD_BYTES;
}

export function renderComposerPromptWithChips(prompt: string, chips: readonly ComposerQuoteChip[]): string {
  if (!chips.length) return prompt;
  const blocks = chips.map(chip => {
    if (chip.kind === "diff-quote") {
      const range = chip.startLine !== undefined
        ? `:${chip.startLine}${chip.endLine && chip.endLine !== chip.startLine ? `-${chip.endLine}` : ""}`
        : "";
      const header = `[Quoted diff ${chip.filePath ?? chip.label}${range}]`;
      return `${header}\n\`\`\`diff\n${chip.content}\n\`\`\``;
    }
    if (chip.kind === "assistant-cite") {
      const turnTag = chip.turnIndex !== undefined ? ` (turn #${chip.turnIndex})` : "";
      return `[Cited assistant context: ${chip.label}${turnTag}]\n> ${chip.content.split(/\r?\n/).join("\n> ")}`;
    }
    return `[Folded paste attachment: ${chip.label} (${chip.byteLength} bytes)]\n\`\`\`text\n${chip.content}\n\`\`\``;
  });
  const trimmed = prompt.trim();
  return trimmed ? `${blocks.join("\n\n")}\n\n${trimmed}` : blocks.join("\n\n");
}

export function listThreadCheckpoints(threadId: string, request: Api = api): Promise<ThreadCheckpointsResponse> {
  return request<ThreadCheckpointsResponse>(`/threads/${encodeURIComponent(threadId)}/checkpoints`);
}

export function getTurnDiff(threadId: string, turnIndex: number, request: Api = api): Promise<TurnDiffResult> {
  return request<TurnDiffResult>(`/threads/${encodeURIComponent(threadId)}/checkpoints/${turnIndex}/diff`);
}

export function rewindThread(threadId: string, body: ThreadRewindRequest, request: Api = api): Promise<ThreadRewindReceipt> {
  return request<ThreadRewindReceipt>(`/threads/${encodeURIComponent(threadId)}/rewind`, body);
}

export function getSideChat(threadId: string, request: Api = api): Promise<{ sideChat: SideChatRecord | null }> {
  return request<{ sideChat: SideChatRecord | null }>(`/threads/${encodeURIComponent(threadId)}/side`);
}

export function askSideChat(
  threadId: string,
  body: SideChatAskRequest,
  request: Api = api,
): Promise<{ sideChat: SideChatRecord; turn: SideChatTurn }> {
  return request<{ sideChat: SideChatRecord; turn: SideChatTurn }>(`/threads/${encodeURIComponent(threadId)}/side`, body);
}

export function promoteSideTurn(
  threadId: string,
  body: SideChatPromoteRequest,
  request: Api = api,
): Promise<SideChatPromoteResponse> {
  return request<SideChatPromoteResponse>(`/threads/${encodeURIComponent(threadId)}/side/promote`, body);
}

export function sendThreadInput(
  threadId: string,
  body: { requestId: string; text: string; submit?: boolean },
  request: Api = api,
): Promise<{ state: string }> {
  return request<{ state: string }>(`/threads/${encodeURIComponent(threadId)}/input`, body);
}

export function listPrWatches(projectId?: string, request: Api = api): Promise<{ watches: PrWatchRegistration[] }> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  return request<{ watches: PrWatchRegistration[] }>(`/pr-watch${query}`);
}

export function registerPrWatch(body: PrWatchRegisterInput, request: Api = api): Promise<PrWatchRegistration> {
  return request<PrWatchRegistration>("/pr-watch", body);
}

export function deletePrWatch(watchId: string, request: Api = api): Promise<{ removed: boolean }> {
  return request<{ removed: boolean }>(`/pr-watch/${encodeURIComponent(watchId)}`, undefined, "DELETE");
}

export type ThreadObjectiveHeader = {
  objective: string;
  acceptedConstraints: string[];
  activeFiles?: string[];
  currentBranch?: string;
};

export type ThreadPolicyUpdateInput = {
  autoRotateEnabled?: boolean;
  objectiveHeader?: ThreadObjectiveHeader;
};

export function updateThreadPolicy(
  threadId: string,
  body: ThreadPolicyUpdateInput,
  request: Api = api,
): Promise<Thread> {
  return request<Thread>(`/threads/${encodeURIComponent(threadId)}`, body, "PUT");
}
