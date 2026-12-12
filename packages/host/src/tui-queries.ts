import { randomUUID } from "node:crypto";
import type { ClientApi } from "./client-api.js";
import type { DailyDigest, DigestItemKind } from "./daily-digest.js";
import { haltLines } from "./halt-cli.js";
import type { HaltView } from "./halt/service.js";
import { fetchProviderAccountsOptional, formatQuotaWindowLines } from "./tui-accounts.js";
import type { TuiAuthorityKind, TuiPendingMutation, TuiTranscriptCell } from "./tui-types.js";
import { formatUsd } from "./usage.js";
import type { UsageSummary } from "./usage-service.js";
import type { ProviderAccountsResponse, QuotaSnapshot } from "./wave-p0-types.js";

const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

export function makeCell(
  authority: TuiAuthorityKind,
  headline: string,
  lines: string[] = [],
  taskIdentity?: string,
  at = new Date().toISOString(),
): TuiTranscriptCell {
  return {
    id: randomUUID(),
    at,
    authority,
    headline: clean(headline),
    lines: lines.map(line => clean(line)).filter(Boolean),
    ...(taskIdentity ? { taskIdentity } : {}),
  };
}

export type HaltCommandPlan =
  | { kind: "read"; cell: TuiTranscriptCell }
  | { kind: "mutation"; mutation: TuiPendingMutation };

export async function prepareHaltCommand(
  api: ClientApi,
  projectId: string | undefined,
  rawArg: string,
  restoreDraft?: string,
): Promise<HaltCommandPlan> {
  const trimmed = rawArg.trim();
  if (!trimmed || trimmed === "status") {
    const view = await api.json<HaltView>("/halt");
    return { kind: "read", cell: makeCell("host-receipt", "Halt status", haltLines(view)) };
  }
  const tokens = trimmed.split(/\s+/);
  const verb = tokens[0]?.toLowerCase();
  const hostScope = tokens.includes("--host");
  const keepPaused = tokens.includes("--keep-paused");
  const restTokens = tokens.slice(1).filter(token => token !== "--host" && token !== "--keep-paused");
  if (verb !== "on" && verb !== "off") {
    throw new Error("Usage: /halt [status | on [--host] [reason] | off [--host] [--keep-paused]]");
  }
  const target = hostScope
    ? { scope: "host" as const }
    : projectId
      ? { scope: "project" as const, projectId }
      : null;
  if (!target) throw new Error("Select a project first or pass /halt on --host.");
  const requestId = randomUUID();
  const scopeLabel = hostScope ? "host" : projectId!;
  if (verb === "on") {
    const reason = restTokens.join(" ").trim();
    return {
      kind: "mutation",
      mutation: {
        requestId,
        label: `engage halt (${scopeLabel})`,
        endpoint: "/halt",
        method: "POST",
        body: { requestId, ...target, ...(reason ? { reason } : {}) },
        haltFormat: "engage",
        ...(restoreDraft ? { restoreDraftOnRefusal: restoreDraft } : {}),
      },
    };
  }
  return {
    kind: "mutation",
    mutation: {
      requestId,
      label: `release halt (${scopeLabel})${keepPaused ? " keeping work paused" : ""}`,
      endpoint: "/halt/release",
      method: "POST",
      body: { requestId, ...target, ...(keepPaused ? { keepPaused: true } : {}) },
      haltFormat: "release",
      ...(restoreDraft ? { restoreDraftOnRefusal: restoreDraft } : {}),
    },
  };
}

function authorityForDigestKind(kind: DigestItemKind): TuiAuthorityKind {
  switch (kind) {
    case "host-receipt":
      return "host-receipt";
    case "agent-claim":
      return "agent-claim";
    case "evaluator-assessment":
      return "evaluator-assessment";
    case "owner-decision":
      return "owner-input";
  }
}

export async function runDigestQuery(api: ClientApi, windowHours = 24): Promise<TuiTranscriptCell[]> {
  const hours = Math.min(168, Math.max(1, Math.trunc(windowHours)));
  const digest = await api.json<DailyDigest>(`/digest?windowHours=${hours}`);
  const summary = `Digest (last ${digest.windowHours}h) · ${digest.counts["host-receipt"]} host receipts · ${digest.counts["agent-claim"]} agent claims · ${digest.counts["evaluator-assessment"]} provisional assessments · ${digest.counts["owner-decision"]} owner decisions`;
  if (!digest.items.length) {
    return [makeCell("system-notice", summary, ["No recorded digest items in this window."])];
  }
  const cells: TuiTranscriptCell[] = [makeCell("system-notice", summary)];
  for (const item of digest.items.slice(0, 15)) {
    cells.push(makeCell(authorityForDigestKind(item.kind), item.title, [item.summary], undefined, item.at));
  }
  return cells;
}

type EnrichedUsageSummary = UsageSummary & { quotaPools?: QuotaSnapshot[] };

export function formatUsageCell(
  summary: EnrichedUsageSummary,
  providerAccounts?: ProviderAccountsResponse,
): TuiTranscriptCell {
  const money = (value: { usd: number; unpriced: number }) => `${value.unpriced ? "≥ " : ""}$${formatUsd(value.usd)}`;
  const headline = `Usage · month ${money(summary.month.spent)} · previous ${money(summary.month.previous)} · plans $${formatUsd(summary.month.plansUsd)}`;
  const lines: string[] = [`Unmeasured sessions: ${summary.month.unmeasuredSessions}`];
  for (const [provider, entry] of Object.entries(summary.providers)) {
    if (!entry.measured || !entry.spent) {
      lines.push(`${provider}: unmeasured (${entry.unmeasuredSessions} sessions)`);
    } else {
      lines.push(`${provider}: $${formatUsd(entry.spent.cost)} across ${entry.spent.messages} steps`);
    }
  }
  const poolById = new Map<string, QuotaSnapshot>();
  for (const pool of providerAccounts?.quotaPools ?? []) {
    poolById.set(pool.quotaPoolId, pool);
  }
  for (const pool of summary.quotaPools ?? []) {
    poolById.set(pool.quotaPoolId, pool);
  }
  const shownPools = new Set<string>();
  for (const account of summary.accounts ?? []) {
    const quota = account.quota ?? (account.quotaPoolId ? poolById.get(account.quotaPoolId) : undefined);
    if (account.kind !== "subscription" && !quota) continue;
    const accountLine = [
      `account ${clean(account.id)}${account.label ? ` (${clean(account.label)})` : ""}`,
      account.provider ? clean(account.provider) : "",
      account.kind,
      account.quotaPoolId ? `pool ${clean(account.quotaPoolId)}` : "",
      account.planUsd !== undefined ? `$${formatUsd(account.planUsd)}` : "",
      account.month ? `month ${money(account.month)}` : "",
    ].filter(Boolean).join(" · ");
    lines.push(accountLine);
    if (quota) {
      shownPools.add(quota.quotaPoolId);
      for (const line of formatQuotaWindowLines(quota)) {
        lines.push(`  ${line}`);
      }
    }
  }
  for (const pool of poolById.values()) {
    if (shownPools.has(pool.quotaPoolId)) continue;
    lines.push(...formatQuotaWindowLines(pool));
  }
  return makeCell("host-receipt", headline, lines);
}

export async function runUsageQuery(
  api: ClientApi,
  providerAccounts?: ProviderAccountsResponse,
): Promise<TuiTranscriptCell> {
  const summary = await api.json<EnrichedUsageSummary>("/usage");
  const hasInlineQuota = Boolean(summary.quotaPools?.length || summary.accounts?.some(account => account.quota));
  const fallbackAccounts = !hasInlineQuota && providerAccounts === undefined
    ? await fetchProviderAccountsOptional(api)
    : undefined;
  return formatUsageCell(summary, providerAccounts ?? fallbackAccounts);
}

export function prepareSignalMutation(projectId: string, rawText: string, restoreDraft?: string): TuiPendingMutation {
  const text = rawText.trim();
  if (!text) throw new Error("Usage: /signal <direction text>");
  if (text.length > 2000) throw new Error("Signal text must be at most 2,000 characters.");
  const requestId = randomUUID();
  return {
    requestId,
    label: `record signal on ${projectId}`,
    endpoint: `/projects/${encodeURIComponent(projectId)}/signals`,
    method: "POST",
    body: { requestId, text },
    restoreDraftOnRefusal: restoreDraft ?? text,
  };
}
