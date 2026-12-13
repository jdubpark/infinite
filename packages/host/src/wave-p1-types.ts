import { isAbsolute } from "node:path";
import { z } from "zod";
import type { ChatMessage } from "./session-content.js";
import type { Provider } from "./types.js";
import { ACCOUNT_ID_REGEX } from "./wave-p0-types.js";

export type ExecutionLocation = "cloud" | "laptop" | "sprite";
export type EffortLevel = "low" | "medium" | "high" | "xhigh";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh"];
export const effortLevelSchema = z.enum(["low", "medium", "high", "xhigh"]);

export interface ThreadSelection {
  provider: Provider;
  accountId?: string;
  providerInstanceId?: string;
  continuationId?: string;
  quotaPoolId?: string;
  accountBindingVersion?: number;
  model?: string;
  effort?: EffortLevel;
  executionLocation?: ExecutionLocation;
  spriteName?: string;
}

export interface ThreadNativeBinding {
  provider: Provider;
  continuationId: string;
  nativeSessionId: string;
  source: "hook" | "protocol";
  sessionId: string;
  lastTurnIndex: number;
  updatedAt: string;
}

export interface ThreadTurn {
  turnIndex: number;
  id: string;
  sessionId: string;
  provider: Provider;
  accountId?: string;
  providerInstanceId?: string;
  continuationId?: string;
  model?: string;
  effort?: EffortLevel;
  role: "user" | "assistant" | "system";
  text: string;
  at: string;
  seq?: number;
  interrupted?: boolean;
  requestId?: string;
}

export type ThreadReceiptKind =
  | "thread-created"
  | "provider-switched"
  | "account-rotated"
  | "handoff-injected"
  | "thread-moved"
  | "thread-rewound"
  | "sprite-attached"
  | "sprite-slept"
  | "sprite-woke";

export interface ThreadTimelineReceipt {
  id: string;
  kind: ThreadReceiptKind;
  at: string;
  summary: string;
  from?: Partial<ThreadSelection> & { machineId?: string; sessionId?: string };
  to?: Partial<ThreadSelection> & { machineId?: string; sessionId?: string };
  reason?: string;
  resumedMode?: "native" | "context-handoff" | "delta-handoff";
  milestone?: MoveMilestone;
  transferKey?: string;
  preAuthorized?: boolean;
}

export type HandoffDeliveryStatus = "pending" | "injected" | "inline";

export interface ContextHandoffObjectiveHeader {
  objective: string;
  acceptedConstraints: string[];
  activeFiles?: string[];
  currentBranch?: string;
}

export interface ContextHandoffPacket {
  id: string;
  threadId: string;
  fromSessionId: string;
  toSessionId?: string;
  fromProvider: Provider;
  toProvider: Provider;
  mode: "full-budgeted" | "delta-since-native";
  objectiveHeader: ContextHandoffObjectiveHeader;
  includedTurnIndices: number[];
  omittedTurnCount: number;
  omittedTurnRange?: { fromTurnIndex: number; toTurnIndex: number };
  estimatedTokens: number;
  byteLength: number;
  renderedText: string;
  historyEndpointPath: string;
  deliveryStatus: HandoffDeliveryStatus;
  createdAt: string;
  deliveredAt?: string;
}

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  departing?: {
    transferId: string;
    targetMachineId?: string;
    targetLocation?: ExecutionLocation;
    frozenAt: string;
  };
  activeSessionId: string;
  sessionIds: string[];
  currentSelection: ThreadSelection;
  objectiveHeader: ContextHandoffObjectiveHeader;
  turns: ThreadTurn[];
  nativeBindings: Record<string, ThreadNativeBinding>;
  handoffs: ContextHandoffPacket[];
  receipts: ThreadTimelineReceipt[];
  pendingInterruptedPrompt?: {
    requestId: string;
    text: string;
    turnIndex: number;
    interruptedSessionId: string;
    recordedAt: string;
  };
  autoRotateEnabled: boolean;
}

export interface ThreadSwitchRequest {
  requestId: string;
  provider?: Provider;
  accountId?: string;
  providerInstanceId?: string;
  model?: string;
  effort?: EffortLevel;
  executionLocation?: ExecutionLocation;
  prompt?: string;
  reason?: string;
}

export interface ThreadSwitchResponse {
  thread: Thread;
  previousSessionId: string;
  activeSessionId: string;
  resumedMode: "native" | "context-handoff" | "delta-handoff";
  handoff?: ContextHandoffPacket;
  receipt: ThreadTimelineReceipt;
}

export interface AccountRotationReceipt {
  threadId: string;
  fromSessionId: string;
  toSessionId: string;
  fromProvider: Provider;
  toProvider: Provider;
  fromAccountId?: string;
  toAccountId: string;
  toProviderInstanceId?: string;
  toQuotaPoolId: string;
  resumedMode: "native" | "context-handoff" | "delta-handoff";
  redispatchedPrompt: boolean;
  reason: string;
  rotatedAt: string;
}

export interface ThreadHistoryPage {
  threadId: string;
  title: string;
  objectiveHeader: ContextHandoffObjectiveHeader;
  turns: ThreadTurn[];
  totalTurns: number;
  hasMoreBefore: boolean;
  nextBeforeTurnIndex: number | null;
  messages?: ChatMessage[];
}

export type SoloSpriteLifecycleState = "forking" | "online" | "warm" | "cold" | "paused" | "held" | "destroyed";

export interface SoloSpriteCheckpointKey {
  projectId: string;
  lockfileHash: string;
  toolchainReceipt: string;
  checkpointId: string;
  createdAt: string;
}

export interface SoloSpriteRecord {
  id: string;
  spriteName: string;
  sessionId: string;
  threadId: string;
  projectId: string;
  provider: Provider;
  state: SoloSpriteLifecycleState;
  checkpoint?: SoloSpriteCheckpointKey;
  execSessionId?: string;
  previewUrl?: string;
  previewPort: number;
  keepAwakeActive: boolean;
  idleCostPerHourUsd: 0;
  estimatedActiveSpendUsd: number;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
  sleptAt?: string;
  destroyedAt?: string;
  holdReason?: string;
}

export interface SoloSpriteBudgetStatus {
  monthKey?: string;
  monthlyCapUsd: number;
  currentMonthSpendUsd: number;
  remainingBudgetUsd: number;
  maxConcurrentActive: number;
  activeSprites: number;
  sleepingSprites: number;
  heldRequests: number;
  admissionAllowed: boolean;
  holdReason?: string;
}

export interface SpriteBudgetGateDecision {
  allowed: boolean;
  reason?: string;
  status: SoloSpriteBudgetStatus;
}

export interface SpriteBudgetGate {
  checkAdmission(request: { projectId: string; sessionId: string; estimatedInitialUsd?: number }): Promise<SpriteBudgetGateDecision> | SpriteBudgetGateDecision;
  recordActiveState(spriteName: string, active: boolean, accruedUsdDelta?: number): Promise<void> | void;
  status(): Promise<SoloSpriteBudgetStatus> | SoloSpriteBudgetStatus;
}

const absolutePathSchema = z.string().min(1).max(4096).refine(isAbsolute, "Path must be absolute");

export const soloSpritesConfigSchema = z.object({
  enabled: z.boolean().default(false),
  apiBaseUrl: z.url().default("https://api.sprites.dev"),
  apiTokenFile: absolutePathSchema.optional(),
  orgSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional(),
  monthlyBudgetCapUsd: z.number().min(1).max(300).default(300),
  maxConcurrentSprites: z.number().int().min(1).max(32).default(32),
  activeHourlyRateUsd: z.number().min(0).max(50).default(0.12),
  idleReleaseAfterMs: z.number().int().min(1_000).max(3_600_000).default(15_000),
  previewPort: z.number().int().min(1024).max(65535).default(8080),
  claudeGatewayUrl: z.url().default("http://sprite.internal/v1/gateway/anthropic"),
  codexGatewayUrl: z.url().default("http://sprite.internal/v1/gateway/openai"),
  codexExecServerUrl: z.string().min(1).max(512).optional(),
}).strict();
export type SoloSpritesConfig = z.infer<typeof soloSpritesConfigSchema>;

export type MoveMilestone =
  | "workspace-installed"
  | "conversation-imported"
  | "continuation-dispatched"
  | "continuation-observed";

export const MOVE_MILESTONES: readonly MoveMilestone[] = [
  "workspace-installed",
  "conversation-imported",
  "continuation-dispatched",
  "continuation-observed",
];

export interface WorkspaceGitBundlePayload {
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
}

export interface ThreadMovePackage {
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
}

export interface ThreadMoveReceipt {
  transferKey: string;
  transferId: string;
  sourceMachineId: string;
  sourceThreadId: string;
  targetThreadId: string;
  targetSessionId: string;
  targetCwd: string;
  detachedWorktree: boolean;
  milestones: { milestone: MoveMilestone; at: string }[];
  completed: boolean;
}

export type FollowUpMode = "queue" | "steer";

export interface FollowUpItem {
  id: string;
  requestId: string;
  revision: number;
  threadId: string;
  sessionId: string;
  text: string;
  mode: FollowUpMode;
  status: "queued" | "dispatched" | "cancelled";
  createdAt: string;
  updatedAt: string;
  dispatchedAt?: string;
  dispatchedSessionId?: string;
}

export interface FollowUpQueueState {
  threadId: string;
  sessionId: string;
  paused: boolean;
  pauseReason?: "owner-halt" | "spend-fuse" | "needs-you" | "departing";
  items: FollowUpItem[];
}

export const followUpCreateSchema = z.object({
  requestId: z.string().min(1).max(120),
  revision: z.number().int().min(1).default(1),
  text: z.string().min(1).max(524288),
  mode: z.enum(["queue", "steer"]).default("queue"),
}).strict();

export const followUpPatchSchema = z.object({
  revision: z.number().int().min(1),
  text: z.string().min(1).max(524288).optional(),
  mode: z.enum(["queue", "steer"]).optional(),
  position: z.number().int().min(0).optional(),
}).strict();

export const threadSwitchRequestSchema = z.object({
  requestId: z.string().min(1).max(120),
  provider: z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]).optional(),
  accountId: z.string().regex(ACCOUNT_ID_REGEX).optional(),
  providerInstanceId: z.string().regex(ACCOUNT_ID_REGEX).optional(),
  model: z.string().min(1).max(120).optional(),
  effort: effortLevelSchema.optional(),
  executionLocation: z.enum(["cloud", "laptop", "sprite"]).optional(),
  prompt: z.string().max(524288).optional(),
  reason: z.string().max(500).optional(),
}).strict();

export interface MachineUptimeView {
  alwaysOn: boolean;
  uptimeRatio24h: number;
  observedHours24h: number;
  activeHours24h: number;
  updatedAt: string;
}
