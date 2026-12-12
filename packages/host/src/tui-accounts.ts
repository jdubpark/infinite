import { randomUUID } from "node:crypto";
import type { ClientApi } from "./client-api.js";
import { isProvider } from "./tui-helpers.js";
import type {
  TuiAuthorityKind,
  TuiFocusedDetail,
  TuiProvider,
  TuiState,
  TuiTranscriptCell,
} from "./tui-types.js";
import type { Session, WorkerState } from "./types.js";
import { formatUsd } from "./usage.js";
import {
  ACCOUNT_ID_REGEX,
  type ConversationSnapshot,
  type ProviderAccountsResponse,
  type QuotaSnapshot,
} from "./wave-p0-types.js";

const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

function makeCell(
  authority: TuiAuthorityKind,
  headline: string,
  lines: string[] = [],
  at = new Date().toISOString(),
): TuiTranscriptCell {
  return {
    id: randomUUID(),
    at,
    authority,
    headline: clean(headline),
    lines: lines.map(line => clean(line)).filter(Boolean),
  };
}

function validateAccountIdentifier(kind: "account" | "instance", value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!ACCOUNT_ID_REGEX.test(trimmed)) {
    throw new Error(`Invalid ${kind} ID "${clean(value)}". Use lowercase alphanumeric characters, '.', '_', or '-'.`);
  }
  return trimmed;
}

function isEndpointUnsupportedError(error: unknown): boolean {
  if (error instanceof Error && error.message.startsWith("Unexpected request:")) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; code?: unknown; message?: unknown };
  if (record.status === 404) return true;
  if (record.status !== 403) return false;
  const message = typeof record.message === "string" ? record.message : "";
  return record.code === "remote-endpoint-denied"
    || /not available remotely|remote-endpoint-denied|unavailable through remote/i.test(message);
}

export async function fetchProviderAccountsOptional(
  api: ClientApi,
  previous?: ProviderAccountsResponse,
  signal?: AbortSignal,
): Promise<ProviderAccountsResponse | undefined> {
  try {
    return await api.json<ProviderAccountsResponse>("/provider-accounts", undefined, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isEndpointUnsupportedError(error)) return undefined;
    return previous;
  }
}

export function mergeConversationSnapshot(
  previous: ConversationSnapshot | undefined,
  next: ConversationSnapshot,
): ConversationSnapshot {
  const reset =
    !previous ||
    previous.sessionId !== next.sessionId ||
    next.mode === "snapshot" ||
    Boolean(next.runtimeId && previous.runtimeId && next.runtimeId !== previous.runtimeId) ||
    next.snapshotSequence < previous.snapshotSequence;
  if (reset) {
    return { ...next, messages: next.messages.slice(-40) };
  }
  const merged = [...previous.messages];
  const indexById = new Map<string, number>();
  for (let i = 0; i < merged.length; i++) {
    indexById.set(merged[i]!.id, i);
  }
  for (const message of next.messages) {
    const existingIndex = indexById.get(message.id);
    if (existingIndex !== undefined) {
      merged[existingIndex] = message;
    } else {
      indexById.set(message.id, merged.length);
      merged.push(message);
    }
  }
  return { ...next, messages: merged.slice(-40) };
}

export async function fetchSessionConversationSnapshot(
  api: ClientApi,
  sessionId: string,
  previous?: ConversationSnapshot,
  signal?: AbortSignal,
): Promise<ConversationSnapshot | undefined> {
  const sameSession = previous?.sessionId === sessionId ? previous : undefined;
  const afterSequence = sameSession ? sameSession.snapshotSequence : 0;
  try {
    const next = await api.json<ConversationSnapshot>(
      `/sessions/${encodeURIComponent(sessionId)}/conversation-snapshot?afterSequence=${afterSequence}&limit=40`,
      undefined,
      signal,
    );
    return mergeConversationSnapshot(sameSession, next);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isEndpointUnsupportedError(error)) return undefined;
    return sameSession;
  }
}

export async function fetchSessionDetailWithSnapshot(
  api: ClientApi,
  sessionId: string,
  previousDetail?: TuiFocusedDetail,
  signal?: AbortSignal,
): Promise<Extract<TuiFocusedDetail, { kind: "session" }>> {
  const previousSnapshot =
    previousDetail?.kind === "session" && previousDetail.session.id === sessionId
      ? previousDetail.conversationSnapshot
      : undefined;
  const [session, conversationSnapshot] = await Promise.all([
    api.json<Session & Partial<WorkerState>>(`/sessions/${encodeURIComponent(sessionId)}`, undefined, signal),
    fetchSessionConversationSnapshot(api, sessionId, previousSnapshot, signal),
  ]);
  return { kind: "session", session, ...(conversationSnapshot ? { conversationSnapshot } : {}) };
}

export function formatQuotaWindowLines(quota: QuotaSnapshot): string[] {
  const header = [
    `pool ${clean(quota.quotaPoolId)} (${clean(quota.provider)})`,
    `"${clean(quota.label)}"`,
    `${clean(quota.status)} [${clean(quota.source)}]`,
    quota.accountIds.length ? `accounts: ${quota.accountIds.map(clean).join(", ")}` : "",
    quota.fetchedAt ? `fetched ${clean(quota.fetchedAt)}` : "",
    quota.lastError ? `error: ${clean(quota.lastError)}` : "",
  ].filter(Boolean).join(" · ");
  const lines = [header];
  for (const win of quota.windows) {
    const used = Number.isFinite(win.usedPercent) ? Math.round(win.usedPercent) : 0;
    const remaining = Number.isFinite(win.remainingPercent) ? Math.round(win.remainingPercent) : Math.max(0, 100 - used);
    const counts = win.unit && win.unit !== "percent" && win.used !== undefined && win.limit !== undefined
      ? ` (${win.used}/${win.limit} ${clean(win.unit)})`
      : "";
    const reset = win.resetsAt ? ` · resets ${clean(win.resetsAt)}` : "";
    lines.push(`  ${clean(win.label)}: ${used}% used / ${remaining}% left${counts}${reset} · ${clean(quota.status)} [${clean(quota.source)}]`);
  }
  return lines;
}

export function formatAccountsCell(data: ProviderAccountsResponse, refreshed = false): TuiTranscriptCell {
  const verb = refreshed ? "Refreshed accounts" : "Accounts";
  const headline = `${verb} · ${data.accounts.length} accounts · ${data.instances.length} instances · ${data.continuations.length} continuations · ${data.quotaPools.length} quota pools`;
  const lines: string[] = [];
  for (const account of data.accounts) {
    const parts = [
      `account ${clean(account.id)} (${clean(account.provider)})`,
      `"${clean(account.label)}"`,
      account.enabled ? "enabled" : "disabled",
      `pool ${clean(account.quotaPoolId)}`,
      `cont ${clean(account.continuationId)}`,
      `v${account.bindingVersion}`,
      account.codexHomeMode ? `codexHome ${clean(account.codexHomeMode)}` : "",
      account.planUsd !== undefined ? `$${formatUsd(account.planUsd)}` : "",
    ].filter(Boolean);
    lines.push(parts.join(" · "));
  }
  for (const inst of data.instances) {
    const parts = [
      `instance ${clean(inst.id)} (${clean(inst.provider)})`,
      `account ${clean(inst.accountId)}${inst.default ? " [default]" : ""}${!inst.enabled ? " [disabled]" : ""}`,
      inst.models?.length ? `models: ${inst.models.map(clean).join(", ")}` : "",
    ].filter(Boolean);
    lines.push(parts.join(" · "));
  }
  for (const cont of data.continuations) {
    const parts = [
      `continuation ${clean(cont.id)} (${clean(cont.provider)})`,
      `"${clean(cont.label)}"`,
      cont.codexHomeMode ? clean(cont.codexHomeMode) : "",
      cont.sharedInstanceIds.length ? `shared: ${cont.sharedInstanceIds.map(clean).join(", ")}` : "",
    ].filter(Boolean);
    lines.push(parts.join(" · "));
  }
  for (const pool of data.quotaPools) {
    lines.push(...formatQuotaWindowLines(pool));
  }
  if (!lines.length) {
    lines.push("No subscription accounts, provider instances, or quota pools are configured.");
  }
  return makeCell("host-receipt", headline, lines);
}

function isProviderAccountsPayload(value: unknown): value is ProviderAccountsResponse {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<ProviderAccountsResponse>;
  return (
    Array.isArray(record.accounts) &&
    Array.isArray(record.instances) &&
    Array.isArray(record.continuations) &&
    Array.isArray(record.quotaPools)
  );
}

export async function runAccountsQuery(
  api: ClientApi,
  rawArg = "",
): Promise<{ cell: TuiTranscriptCell; providerAccounts: ProviderAccountsResponse }> {
  const trimmed = rawArg.trim().toLowerCase();
  if (trimmed && trimmed !== "refresh") {
    throw new Error("Usage: /accounts [refresh]");
  }
  const refreshed = trimmed === "refresh";
  try {
    let data: ProviderAccountsResponse;
    if (refreshed) {
      const reply = await api.json<Partial<ProviderAccountsResponse> & { quotaPools?: QuotaSnapshot[] }>(
        "/quota-pools/refresh",
        {},
        undefined,
        undefined,
        "POST",
      );
      if (isProviderAccountsPayload(reply)) {
        data = reply;
      } else {
        const fetched = await api.json<ProviderAccountsResponse>("/provider-accounts");
        data = Array.isArray(reply?.quotaPools) ? { ...fetched, quotaPools: reply.quotaPools } : fetched;
      }
    } else {
      data = await api.json<ProviderAccountsResponse>("/provider-accounts");
    }
    return { cell: formatAccountsCell(data, refreshed), providerAccounts: data };
  } catch (error) {
    if (isEndpointUnsupportedError(error)) {
      throw new Error("Subscription provider accounts are not supported on this host.");
    }
    throw error;
  }
}

export interface ParsedSessionLaunchArgs {
  provider?: TuiProvider;
  accountId?: string;
  instanceId?: string;
  prompt: string;
}

function nextToken(text: string, from: number): { token: string; start: number; end: number } | null {
  let start = from;
  while (start < text.length && /\s/.test(text[start]!)) start++;
  if (start >= text.length) return null;
  let end = start;
  while (end < text.length && !/\s/.test(text[end]!)) end++;
  return { token: text.slice(start, end), start, end };
}

export function parseSessionLaunchArgs(rawArg: string): ParsedSessionLaunchArgs {
  let cursor = 0;
  let provider: TuiProvider | undefined;
  let accountId: string | undefined;
  let instanceId: string | undefined;

  while (cursor < rawArg.length) {
    const first = nextToken(rawArg, cursor);
    if (!first) break;
    if (first.token === "--") {
      cursor = first.end;
      break;
    }
    if (first.token === "--account" || first.token === "--instance") {
      const kind = first.token === "--account" ? "account" : "instance";
      const val = nextToken(rawArg, first.end);
      if (!val) {
        throw new Error("Usage: /session [provider] [--account id] [--instance id] [prompt]");
      }
      const validated = validateAccountIdentifier(kind, val.token);
      if (kind === "account") accountId = validated;
      else instanceId = validated;
      cursor = val.end;
      continue;
    }
    if (first.token.startsWith("--account=") || first.token.startsWith("--instance=")) {
      const isAccount = first.token.startsWith("--account=");
      const rawValue = first.token.slice(isAccount ? "--account=".length : "--instance=".length);
      if (!rawValue) {
        throw new Error("Usage: /session [provider] [--account id] [--instance id] [prompt]");
      }
      const validated = validateAccountIdentifier(isAccount ? "account" : "instance", rawValue);
      if (isAccount) accountId = validated;
      else instanceId = validated;
      cursor = first.end;
      continue;
    }
    const lowered = first.token.toLowerCase();
    if (!provider && isProvider(lowered)) {
      provider = lowered;
      cursor = first.end;
      continue;
    }
    break;
  }

  return {
    ...(provider ? { provider } : {}),
    ...(accountId ? { accountId } : {}),
    ...(instanceId ? { instanceId } : {}),
    prompt: rawArg.slice(cursor).trim(),
  };
}

export function buildSessionCreateBody(
  state: TuiState,
  requestId: string,
  repoProjectId: string,
  trimmedPrompt: string,
  overrides?: { provider?: TuiProvider; accountId?: string; instanceId?: string },
): { body: Record<string, unknown>; provider: TuiProvider } {
  const accountId = overrides?.accountId ?? state.sessionAccountId;
  const providerInstanceId = overrides?.instanceId ?? state.sessionInstanceId;
  const accountsData = state.snapshot.providerAccounts;
  const matchedAccount = accountId ? accountsData?.accounts.find(item => item.id === accountId) : undefined;
  const matchedInstance = providerInstanceId ? accountsData?.instances.find(item => item.id === providerInstanceId) : undefined;

  if (overrides?.provider) {
    if (matchedAccount && matchedAccount.provider !== overrides.provider) {
      throw new Error(`Account "${accountId}" is for ${matchedAccount.provider}, not ${overrides.provider}.`);
    }
    if (matchedInstance && matchedInstance.provider !== overrides.provider) {
      throw new Error(`Instance "${providerInstanceId}" is for ${matchedInstance.provider}, not ${overrides.provider}.`);
    }
  }

  const resolvedProvider = overrides?.provider ?? matchedInstance?.provider ?? matchedAccount?.provider ?? state.sessionProvider;
  const title = trimmedPrompt ? (trimmedPrompt.split("\n")[0] ?? "").trim().slice(0, 100) : `${resolvedProvider} session`;

  return {
    provider: resolvedProvider,
    body: {
      requestId,
      provider: resolvedProvider,
      projectId: repoProjectId,
      title,
      ...(trimmedPrompt ? {} : { generatedTitle: true }),
      prompt: trimmedPrompt,
      ...(accountId ? { accountId } : {}),
      ...(providerInstanceId ? { providerInstanceId } : {}),
    },
  };
}

export function applyAccountSlashCommand(state: TuiState, trimmedArg: string, commandLabel: string): TuiState {
  const accountsData = state.snapshot.providerAccounts;
  if (!trimmedArg) {
    const currentParts = [
      state.sessionAccountId ? `account ${state.sessionAccountId}` : "",
      state.sessionInstanceId ? `instance ${state.sessionInstanceId}` : "",
    ].filter(Boolean);
    const lines: string[] = [];
    if (accountsData?.accounts.length) {
      for (const account of accountsData.accounts) {
        lines.push(`${account.id} (${account.provider}) · "${account.label}" · pool ${account.quotaPoolId}`);
      }
    }
    if (accountsData?.instances.length) {
      for (const inst of accountsData.instances) {
        lines.push(`instance ${inst.id} (${inst.provider}) · account ${inst.accountId}${inst.default ? " [default]" : ""}`);
      }
    }
    const summary = currentParts.length
      ? `Default session binding: ${currentParts.join(" · ")}`
      : "Default session binding: host default (none pinned)";
    return {
      ...state,
      transcript: [...state.transcript, makeCell("owner-input", commandLabel), makeCell("system-notice", summary, lines)].slice(-250),
    };
  }

  const tokens = trimmedArg.split(/\s+/).filter(Boolean);
  const first = tokens[0]!.toLowerCase();
  if (tokens.length === 1 && (first === "default" || first === "clear" || first === "none")) {
    return {
      ...state,
      sessionAccountId: undefined,
      sessionInstanceId: undefined,
      statusNotice: "Session account binding cleared (using host default).",
      transcript: [
        ...state.transcript,
        makeCell("owner-input", commandLabel),
        makeCell("system-notice", "Cleared default session account and instance binding."),
      ].slice(-250),
    };
  }

  if (tokens[0] === "--instance" && tokens.length === 2) {
    const instanceId = validateAccountIdentifier("instance", tokens[1]!);
    const matched = accountsData?.instances.find(item => item.id === instanceId);
    if (accountsData && accountsData.instances.length > 0 && !matched) {
      throw new Error(`Unknown provider instance "${clean(instanceId)}". Run /accounts to list configured IDs.`);
    }
    return {
      ...state,
      sessionInstanceId: instanceId,
      ...(matched ? { sessionAccountId: matched.accountId, sessionProvider: matched.provider } : {}),
      statusNotice: `Default session instance set to ${instanceId}.`,
      transcript: [
        ...state.transcript,
        makeCell("owner-input", commandLabel),
        makeCell("system-notice", `Default session instance set to ${instanceId}.`),
      ].slice(-250),
    };
  }

  if (tokens.length !== 1) {
    throw new Error("Usage: /account [id | --instance id | default]");
  }
  const targetId = validateAccountIdentifier("account", tokens[0]!);
  const matchedAccount = accountsData?.accounts.find(item => item.id === targetId);
  const matchedInstance = !matchedAccount ? accountsData?.instances.find(item => item.id === targetId) : undefined;
  if (accountsData && (accountsData.accounts.length > 0 || accountsData.instances.length > 0) && !matchedAccount && !matchedInstance) {
    throw new Error(`Unknown account or instance "${clean(targetId)}". Run /accounts to list configured IDs.`);
  }
  if (matchedInstance) {
    return {
      ...state,
      sessionAccountId: matchedInstance.accountId,
      sessionInstanceId: matchedInstance.id,
      sessionProvider: matchedInstance.provider,
      statusNotice: `Default session instance set to ${matchedInstance.id}.`,
      transcript: [
        ...state.transcript,
        makeCell("owner-input", commandLabel),
        makeCell("system-notice", `Default session instance set to ${matchedInstance.id} (account ${matchedInstance.accountId}).`),
      ].slice(-250),
    };
  }
  return {
    ...state,
    sessionAccountId: targetId,
    sessionInstanceId: undefined,
    ...(matchedAccount ? { sessionProvider: matchedAccount.provider } : {}),
    statusNotice: `Default session account set to ${targetId}.`,
    transcript: [
      ...state.transcript,
      makeCell("owner-input", commandLabel),
      makeCell("system-notice", `Default session account set to ${targetId}.`),
    ].slice(-250),
  };
}
