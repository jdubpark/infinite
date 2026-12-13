import { z } from "zod";
import type { Provider } from "./types.js";

export const FOLDED_PASTE_THRESHOLD_BYTES = 32 * 1024;
export const PR_WATCH_POLL_INTERVAL_MS = 2 * 60_000;
export const PR_WATCH_MAX_COMMENT_WAKES = 10;
export const ROUTINE_GATE_MAX_TIMEOUT_SECONDS = 60;

export const TURN_CHECKPOINT_STATUSES = ["added", "modified", "deleted", "renamed"] as const;
export type TurnCheckpointFileStatus = (typeof TURN_CHECKPOINT_STATUSES)[number];

export interface TurnCheckpointFileEntry {
  path: string;
  previousPath?: string;
  status: TurnCheckpointFileStatus;
}

export interface TurnCheckpointRecord {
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
}

export interface TurnDiffFilePatch {
  path: string;
  previousPath?: string;
  status: TurnCheckpointFileStatus;
  patch: string;
}

export interface TurnDiffResult {
  threadId: string;
  turnIndex: number;
  checkpointId: string;
  baselineCommit: string;
  postTurnCommit: string;
  files: TurnDiffFilePatch[];
  excludedExternalPaths: string[];
  stale: boolean;
}

export const THREAD_REWIND_MODES = ["conversation-only", "conversation-and-files"] as const;
export type ThreadRewindMode = (typeof THREAD_REWIND_MODES)[number];

export const threadRewindRequestSchema = z.object({
  requestId: z.uuid(),
  turnIndex: z.number().int().min(0).max(100_000),
  mode: z.enum(THREAD_REWIND_MODES),
}).strict();

export type ThreadRewindRequest = z.infer<typeof threadRewindRequestSchema>;

export interface ThreadRewindReceipt {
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
}

export interface SideChatTurn {
  id: string;
  requestId?: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  promotedAt?: string;
  promotedRequestId?: string;
}

export interface SideChatRecord {
  id: string;
  threadId: string;
  sessionId: string;
  projectId: string;
  cwd: string;
  pinnedBaseCommit: string;
  provider: Provider;
  model?: string;
  readOnlyVerified: boolean;
  turns: SideChatTurn[];
  createdAt: string;
  updatedAt: string;
}

export const sideChatAskRequestSchema = z.object({
  requestId: z.uuid(),
  question: z.string().trim().min(1).max(24_000),
  provider: z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]).optional(),
  model: z.string().trim().min(1).max(120).optional(),
}).strict();

export type SideChatAskRequest = z.infer<typeof sideChatAskRequestSchema>;

export const sideChatPromoteRequestSchema = z.object({
  requestId: z.uuid(),
  sideTurnId: z.string().min(1).max(120),
  mode: z.enum(["queue", "steer", "input"]).default("queue"),
  note: z.string().trim().max(4_000).optional(),
}).strict();

export type SideChatPromoteRequest = z.infer<typeof sideChatPromoteRequestSchema>;

export const COMPOSER_CHIP_KINDS = ["diff-quote", "assistant-cite", "folded-paste"] as const;
export type ComposerChipKind = (typeof COMPOSER_CHIP_KINDS)[number];

export const composerQuoteChipSchema = z.object({
  id: z.string().min(1).max(120),
  kind: z.enum(COMPOSER_CHIP_KINDS),
  label: z.string().trim().min(1).max(240),
  filePath: z.string().min(1).max(1024).optional(),
  startLine: z.number().int().min(1).max(1_000_000).optional(),
  endLine: z.number().int().min(1).max(1_000_000).optional(),
  turnIndex: z.number().int().min(0).max(100_000).optional(),
  content: z.string().min(1).max(512_000),
  byteLength: z.number().int().min(1).max(512_000),
}).strict();

export type ComposerQuoteChip = z.infer<typeof composerQuoteChipSchema>;

export function shouldAutoFoldPaste(text: string): boolean {
  return Buffer.byteLength(text, "utf8") >= FOLDED_PASTE_THRESHOLD_BYTES;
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

export const routineGateScriptSchema = z.object({
  script: z.string().trim().min(1).max(16_000).refine(value => !value.includes("\0"), "Gate script cannot contain NUL bytes."),
  timeoutSeconds: z.number().int().min(1).max(ROUTINE_GATE_MAX_TIMEOUT_SECONDS).default(ROUTINE_GATE_MAX_TIMEOUT_SECONDS),
}).strict();

export type RoutineGateScriptConfig = z.infer<typeof routineGateScriptSchema>;

export interface RoutineGateSkipReceipt {
  id: string;
  at: string;
  exitCode: number | null;
  timedOut: boolean;
  tokensSpent: 0;
  summary: string;
}

export const prWatchRegisterSchema = z.object({
  requestId: z.uuid(),
  projectId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  threadId: z.uuid().optional(),
  repoSlug: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  branch: z.string().trim().min(1).max(200),
  prNumber: z.number().int().min(1).max(10_000_000),
  prePushConfirmed: z.boolean().default(false),
  pollIntervalMs: z.number().int().min(PR_WATCH_POLL_INTERVAL_MS).max(3_600_000).default(PR_WATCH_POLL_INTERVAL_MS),
  maxCommentWakes: z.number().int().min(1).max(PR_WATCH_MAX_COMMENT_WAKES).default(PR_WATCH_MAX_COMMENT_WAKES),
}).strict();

export type PrWatchRegisterInput = z.infer<typeof prWatchRegisterSchema>;

export interface PrWatchRegistration {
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
}

export const SWARM_MILESTONE_KINDS = [
  "brief-posted",
  "sprite-forked",
  "mention",
  "prompt-opened",
  "account-rotated",
  "sprite-slept",
  "check-receipt",
  "verdict",
] as const;

export type SwarmMilestoneKind = (typeof SWARM_MILESTONE_KINDS)[number];

export interface SwarmMilestoneFrame {
  id: string;
  seq: number;
  at: string;
  kind: SwarmMilestoneKind;
  authority: "host-receipt" | "agent-claim" | "owner";
  swarmId: string;
  unitId?: string;
  memberId?: string;
  sessionId?: string;
  mentions?: string[];
  summary: string;
  previewUrl?: string;
  screenshotUrl?: string;
  editedFiles?: string[];
}
