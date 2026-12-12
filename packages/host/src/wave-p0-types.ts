import { isAbsolute } from "node:path";
import type { AttentionState, PromptKind, PromptOption } from "@infinite/attention";
import { z } from "zod";
import type { ChatMessage } from "./session-content.js";
import type { Provider } from "./types.js";

export const CONVERSATION_EVENT_TYPES: ReadonlySet<string> = new Set(["message", "input-result", "signal"]);

export interface PendingConversationRequest {
  promptId: number;
  kind: PromptKind;
  title: string;
  detail?: string;
  options: PromptOption[];
  acceptsText: boolean;
  destructive?: boolean;
  tool?: string;
  since: string;
}

export interface ActiveConversationTurn {
  working: boolean;
  state: AttentionState;
  since: string;
  now: string;
  lastActivityAt: string;
  lastTool?: { tool: string; summary: string; at: string };
}

export interface CommandOutputFrame {
  frameSeq: number;
  at: string;
  data: string;
  byteLength: number;
  truncated?: true;
}

export interface CommandOutputSummary {
  latestFrameSeq: number;
  bufferedBytes: number;
  frameCount: number;
  truncated: boolean;
  updatedAt: string | null;
}

export interface CommandOutputPage {
  sessionId: string;
  frames: CommandOutputFrame[];
  latestFrameSeq: number;
  bufferedBytes: number;
  truncated: boolean;
  more: boolean;
}

export interface ConversationSnapshot {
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
}

export const ACCOUNT_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const FORBIDDEN_API_KEY_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "GROK_API_KEY",
  "OPENCODE_API_KEY",
  "CURSOR_API_KEY",
] as const;

export const AMBIENT_PROVIDER_HOME_ENV_VARS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "ANTIGRAVITY_DATA_DIR",
  "OPENCODE_DATA_DIR",
  "OPENCODE_CONFIG_DIR",
] as const;

const FORBIDDEN_ENV_NAME = /^(?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|CODEX_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|XAI_API_KEY|GROK_API_KEY|OPENCODE_API_KEY|CURSOR_API_KEY|CLAUDE_CONFIG_DIR|CODEX_HOME|ANTIGRAVITY_DATA_DIR|OPENCODE_DATA_DIR|OPENCODE_CONFIG_DIR)$/i;
const FORBIDDEN_ENV_PATTERN = /(?:^|_)(?:API_KEY|AUTH_TOKEN|BEARER_TOKEN|SECRET_KEY|ACCESS_TOKEN)$/i;

export function isForbiddenSubscriptionEnvKey(name: string): boolean {
  return FORBIDDEN_ENV_NAME.test(name) || FORBIDDEN_ENV_PATTERN.test(name);
}

export type CodexHomeMode = "isolated" | "shadow";
export type QuotaWindowKind = "session" | "weekly" | "monthly" | "other";
export type QuotaSourceKind = "provider" | "observed" | "estimated";
export type QuotaSnapshotStatus = "available" | "limited" | "stale" | "unknown" | "unsupported";

export interface QuotaWindow {
  id: string;
  kind: QuotaWindowKind;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: string;
  unit?: "percent" | "requests" | "tokens" | "credits";
  used?: number;
  limit?: number;
}

export interface QuotaSnapshot {
  quotaPoolId: string;
  provider: Provider;
  label: string;
  accountIds: string[];
  status: QuotaSnapshotStatus;
  source: QuotaSourceKind;
  windows: QuotaWindow[];
  fetchedAt: string | null;
  staleAfterMs: number;
  bindingVersion?: number;
  lastError?: string;
}

const providerEnumSchema = z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]);
const accountIdSchema = z.string().regex(ACCOUNT_ID_REGEX, "Use a lowercase alphanumeric identifier");
const labelSchema = z.string().trim().min(1).max(80);
const absolutePathSchema = z.string().min(1).max(4096).refine(isAbsolute, "Path must be absolute");

export const httpQuotaSourceSchema = z.object({
  kind: z.literal("http-json"),
  url: z.url(),
  headersFile: absolutePathSchema.optional(),
  timeoutMs: z.number().int().min(500).max(60_000).optional(),
  cooldownMs: z.number().int().min(1_000).max(3_600_000).optional(),
}).strict();

export const cliQuotaSourceSchema = z.object({
  kind: z.enum(["agy-cli", "opencode-cli", "codex-app-server", "claude-events"]),
  command: z.string().min(1).max(4096).optional(),
  args: z.array(z.string().max(1024)).max(32).optional(),
  url: z.url().optional(),
  timeoutMs: z.number().int().min(500).max(60_000).optional(),
  cooldownMs: z.number().int().min(1_000).max(3_600_000).optional(),
}).strict();

export const quotaProbeSourceSchema = z.discriminatedUnion("kind", [
  httpQuotaSourceSchema,
  cliQuotaSourceSchema,
]);
export type HttpQuotaSourceConfig = z.infer<typeof httpQuotaSourceSchema>;
export type CliQuotaSourceConfig = z.infer<typeof cliQuotaSourceSchema>;
export type QuotaProbeSourceConfig = z.infer<typeof quotaProbeSourceSchema>;

export const continuationDomainConfigSchema = z.object({
  id: accountIdSchema,
  provider: providerEnumSchema,
  label: labelSchema.optional(),
  rootDir: absolutePathSchema,
  codexHomeMode: z.enum(["isolated", "shadow"]).optional(),
}).strict();
export type ContinuationDomainConfig = z.infer<typeof continuationDomainConfigSchema>;

export const quotaPoolConfigSchema = z.object({
  id: accountIdSchema,
  provider: providerEnumSchema,
  label: labelSchema,
  staleAfterMs: z.number().int().min(5_000).max(86_400_000).optional(),
  probe: quotaProbeSourceSchema.optional(),
}).strict();
export type QuotaPoolConfig = z.infer<typeof quotaPoolConfigSchema>;

const safeAccountEnvSchema = z.record(
  z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).refine(
    name => !isForbiddenSubscriptionEnvKey(name),
    "Subscriptions only: pay-per-token API key and provider home environment variables cannot be configured on subscription accounts",
  ),
  z.string().max(4096),
);

export const subscriptionAccountConfigSchema = z.object({
  id: accountIdSchema,
  provider: providerEnumSchema,
  label: labelSchema,
  kind: z.literal("subscription").default("subscription"),
  quotaPoolId: accountIdSchema,
  continuationId: accountIdSchema.optional(),
  homeDir: absolutePathSchema.optional(),
  authFile: absolutePathSchema.optional(),
  codexHomeMode: z.enum(["isolated", "shadow"]).optional(),
  planUsd: z.number().min(0).finite().optional(),
  enabled: z.boolean().default(true),
  env: safeAccountEnvSchema.optional(),
}).strict().superRefine((account, ctx) => {
  if (account.codexHomeMode === "shadow" && account.provider !== "codex") {
    ctx.addIssue({ code: "custom", path: ["codexHomeMode"], message: "Shadow homes are only supported for Codex subscription accounts" });
  }
  if (account.codexHomeMode === "shadow" && !account.authFile) {
    ctx.addIssue({ code: "custom", path: ["authFile"], message: "Codex shadow homes require an authFile credential binding" });
  }
});
export type SubscriptionAccountConfig = z.infer<typeof subscriptionAccountConfigSchema>;

export const providerInstanceConfigSchema = z.object({
  id: accountIdSchema,
  provider: providerEnumSchema,
  label: labelSchema,
  accountId: accountIdSchema,
  continuationId: accountIdSchema.optional(),
  quotaPoolId: accountIdSchema.optional(),
  enabled: z.boolean().default(true),
  default: z.boolean().default(false),
  models: z.array(z.string().min(1).max(120)).max(64).optional(),
  agentOverride: z.object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    appServerCommand: z.string().min(1).optional(),
    appServerArgs: z.array(z.string()).optional(),
  }).strict().optional(),
}).strict();
export type ProviderInstanceConfig = z.infer<typeof providerInstanceConfigSchema>;

export const providerAccountsConfigSchema = z.object({
  accounts: z.array(subscriptionAccountConfigSchema).default([]),
  instances: z.array(providerInstanceConfigSchema).default([]),
  continuations: z.array(continuationDomainConfigSchema).default([]),
  quotaPools: z.array(quotaPoolConfigSchema).default([]),
}).strict().superRefine((config, ctx) => {
  const accountById = new Map<string, SubscriptionAccountConfig>();
  for (const account of config.accounts) {
    if (accountById.has(account.id)) {
      ctx.addIssue({ code: "custom", path: ["accounts"], message: `Duplicate subscription account "${account.id}"` });
    }
    accountById.set(account.id, account);
  }
  const instanceIds = new Set<string>();
  for (const instance of config.instances) {
    if (instanceIds.has(instance.id)) {
      ctx.addIssue({ code: "custom", path: ["instances"], message: `Duplicate provider instance "${instance.id}"` });
    }
    instanceIds.add(instance.id);
    const account = accountById.get(instance.accountId);
    if (!account) {
      ctx.addIssue({ code: "custom", path: ["instances"], message: `Provider instance "${instance.id}" references unknown account "${instance.accountId}"` });
    } else if (account.provider !== instance.provider) {
      ctx.addIssue({ code: "custom", path: ["instances"], message: `Provider instance "${instance.id}" provider "${instance.provider}" does not match account "${account.id}" provider "${account.provider}"` });
    }
  }
});
export type ProviderAccountsConfig = z.infer<typeof providerAccountsConfigSchema>;

export interface PublicContinuationDomain {
  id: string;
  provider: Provider;
  label: string;
  codexHomeMode?: CodexHomeMode;
  sharedInstanceIds: string[];
}

export interface PublicSubscriptionAccount {
  id: string;
  provider: Provider;
  label: string;
  kind: "subscription";
  quotaPoolId: string;
  continuationId: string;
  bindingVersion: number;
  enabled: boolean;
  codexHomeMode?: CodexHomeMode;
  planUsd?: number;
}

export interface PublicProviderInstance {
  id: string;
  provider: Provider;
  label: string;
  accountId: string;
  continuationId: string;
  quotaPoolId: string;
  enabled: boolean;
  default: boolean;
  models?: string[];
}

export interface ProviderAccountsResponse {
  accounts: PublicSubscriptionAccount[];
  instances: PublicProviderInstance[];
  continuations: PublicContinuationDomain[];
  quotaPools: QuotaSnapshot[];
}
