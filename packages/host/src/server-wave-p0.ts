import { existsSync } from "node:fs";
import { join } from "node:path";
import type express from "express";
import { z } from "zod";
import type { BalanceService } from "./balances.js";
import type { CmuxSessions } from "./cmux/index.js";
import { CommandOutputHub, DEFAULT_COMMAND_OUTPUT_LIMIT, MAX_COMMAND_OUTPUT_LIMIT } from "./command-output-hub.js";
import {
  buildCmuxConversationSnapshot,
  buildConversationSnapshot,
  ConversationSnapshotCache,
  MAX_SNAPSHOT_LIMIT,
  parseAfterSequence,
  parseSnapshotLimit,
} from "./conversation-snapshot.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { Manager } from "./manager.js";
import { ProviderAccountRegistry } from "./provider-accounts.js";
import type { ConfiguredPoolsByProvider } from "./provider-limits.js";
import { QuotaPoolStore } from "./quota-pools.js";
import { parseClaudeRateLimitEvent, parseCodexRateLimitSnapshot, QuotaProbeService } from "./quota-probes.js";
import { estimateQuotaPoolWindows } from "./routing-headroom.js";
import { ContentError } from "./session-content.js";
import type { TeamService } from "./teams.js";
import type { Config, Provider, Role } from "./types.js";
import { usagePlanSchema } from "./usage-api.js";
import type { UsageService } from "./usage-service.js";
import { ACCOUNT_ID_REGEX } from "./wave-p0-types.js";

const sessionUuidSchema = z.uuid();
const OUTPUT_EVENT_TYPES = new Set(["output"]);
const QUOTA_EVENT_TYPES = new Set(["quota-observation"]);
const MAX_OUTPUT_SYNC_PAGES = 8;
const MAX_TRACKED_OUTPUT_CURSORS = 128;
const MAX_CMUX_DRAIN_PAGES = 64;
const MAX_CMUX_RETAINED_MESSAGES = 400;

export async function loadCmuxConversationMessages(
  cmux: Pick<CmuxSessions, "messages">,
  sessionId: string,
  limit = MAX_SNAPSHOT_LIMIT,
) {
  const pageLimit = Math.max(limit, MAX_SNAPSHOT_LIMIT);
  const first = await cmux.messages(sessionId, undefined, pageLimit);
  if (!first.more) {
    return first;
  }
  const collected = [...first.messages];
  let cursor = first.cursor;
  let more: boolean = first.more;
  let pages = 1;
  while (more && pages < MAX_CMUX_DRAIN_PAGES) {
    const next = await cmux.messages(sessionId, cursor, pageLimit);
    collected.push(...next.messages);
    if (collected.length > MAX_CMUX_RETAINED_MESSAGES) {
      collected.splice(0, collected.length - MAX_CMUX_RETAINED_MESSAGES);
    }
    pages += 1;
    if (!next.more || !next.cursor || next.cursor === cursor) {
      cursor = next.cursor || cursor;
      more = next.more;
      break;
    }
    cursor = next.cursor;
    more = next.more;
  }
  return { messages: collected, cursor, more };
}

function configuredPoolsFromRegistry(registry: ProviderAccountRegistry): ConfiguredPoolsByProvider {
  const byProvider: Partial<Record<Provider, string[]>> = {};
  for (const pool of registry.listPools()) {
    const list = byProvider[pool.provider] ?? [];
    if (!list.includes(pool.id)) list.push(pool.id);
    byProvider[pool.provider] = list;
  }
  return byProvider;
}

function parseNonNegQueryInt(raw: unknown, fallback: number, max: number, label: string): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "string" || !/^\d{1,16}$/.test(raw)) throw new ContentError(`Invalid ${label}`, 400);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) throw new ContentError(`Invalid ${label}`, 400);
  return parsed;
}

export function createWaveP0Runtime(input: {
  config: Config;
  key: Buffer;
  manager: Manager;
  teams: TeamService;
  usage: UsageService;
  evidence?: EvidenceStore;
}) {
  const { config, key, manager, teams, usage, evidence } = input;
  const providerAccounts = new ProviderAccountRegistry(config, key);
  const quotaPools = new QuotaPoolStore(config, key);
  const quotaProbes = new QuotaProbeService(config, providerAccounts, quotaPools, {
    ...(evidence
      ? {
          estimateWindows: (pool, accountIds, nowMs) => {
            try {
              if (evidence.status().modules.usage !== "ready") return [];
              return evidence.read(db =>
                estimateQuotaPoolWindows(
                  db,
                  { provider: pool.provider, quotaPoolId: pool.id, ...(accountIds[0] ? { accountId: accountIds[0] } : {}) },
                  teams.providerLimitHistory(),
                  config.usage?.prices ?? {},
                  nowMs,
                ),
              );
            } catch {
              return [];
            }
          },
        }
      : {}),
  });
  const commandOutput = new CommandOutputHub();
  const snapshotCache = new ConversationSnapshotCache();
  const outputCursors = new Map<string, number>();
  const quotaCursors = new Map<string, number>();

  manager.useProviderAccounts(providerAccounts);
  teams.useConfiguredQuotaPools(configuredPoolsFromRegistry(providerAccounts));
  usage.useProviderAccounts(() => {
    const view = providerAccounts.publicView(quotaPools.list());
    return { accounts: view.accounts, quotaPools: view.quotaPools };
  });

  const syncCommandOutput = (sessionId: string, latestSeqHint?: number): boolean => {
    let cursor = outputCursors.get(sessionId);
    if (cursor === undefined) {
      cursor = latestSeqHint !== undefined && latestSeqHint > 256 ? latestSeqHint - 256 : 0;
    }
    let pages = 0;
    let exhausted = true;
    for (;;) {
      let page;
      try {
        page = manager.events(sessionId, cursor, 128, OUTPUT_EVENT_TYPES);
      } catch {
        break;
      }
      for (const event of page.events) {
        if (event.type === "output" && typeof event.data.text === "string" && event.data.text.length > 0) {
          commandOutput.append(sessionId, event.data.text);
        }
      }
      if (page.cursor <= cursor) break;
      cursor = page.cursor;
      if (!page.more) break;
      if (++pages >= MAX_OUTPUT_SYNC_PAGES) {
        exhausted = false;
        break;
      }
    }
    outputCursors.delete(sessionId);
    outputCursors.set(sessionId, cursor);
    while (outputCursors.size > MAX_TRACKED_OUTPUT_CURSORS) {
      const oldest = outputCursors.keys().next().value;
      if (oldest === undefined) break;
      outputCursors.delete(oldest);
    }
    return exhausted;
  };

  const syncQuotaObservations = (
    sessionId: string,
    quotaScope: { provider: Provider; quotaPoolId?: string; accountId?: string; bindingVersion?: number },
  ): { changed: boolean; exhausted: boolean } => {
    const resolvedPoolId = quotaScope.quotaPoolId ?? (quotaScope.accountId ? providerAccounts.getAccount(quotaScope.accountId)?.quotaPoolId : undefined);
    if (!resolvedPoolId) return { changed: false, exhausted: true };
    let cursor = quotaCursors.get(sessionId) ?? 0;
    let pages = 0;
    let quotaChanged = false;
    let exhausted = true;
    for (;;) {
      let page;
      try {
        page = manager.events(sessionId, cursor, 128, QUOTA_EVENT_TYPES);
      } catch {
        break;
      }
      for (const event of page.events) {
        if (event.type !== "quota-observation") continue;
        const windows = quotaScope.provider === "claude"
          ? parseClaudeRateLimitEvent(event.data.payload)
          : quotaScope.provider === "codex"
            ? parseCodexRateLimitSnapshot(event.data.payload)
            : [];
        const eventMs = Date.parse(event.at);
        if (
          windows.length > 0 &&
          quotaProbes.ingestProviderObservation({
            quotaPoolId: resolvedPoolId,
            source: "observed",
            ...(quotaScope.bindingVersion !== undefined ? { bindingVersion: quotaScope.bindingVersion } : {}),
            ...(Number.isFinite(eventMs) ? { nowMs: eventMs } : {}),
            windows,
          })
        ) {
          quotaChanged = true;
        }
      }
      if (page.cursor <= cursor) break;
      cursor = page.cursor;
      if (!page.more) break;
      if (++pages >= MAX_OUTPUT_SYNC_PAGES) {
        exhausted = false;
        break;
      }
    }
    quotaCursors.delete(sessionId);
    quotaCursors.set(sessionId, cursor);
    while (quotaCursors.size > MAX_TRACKED_OUTPUT_CURSORS) {
      const oldest = quotaCursors.keys().next().value;
      if (oldest === undefined) break;
      quotaCursors.delete(oldest);
    }
    return { changed: quotaChanged, exhausted };
  };

  let quotasListener: (() => void) | undefined;
  const unrotate = providerAccounts.onPoolBindingRotated(() => { quotasListener?.(); });
  const observedLimits = new Map<string, string>();
  const lastOutputObserved = new Map<string, string>();
  const lastQuotaObserved = new Map<string, string>();
  const rememberBounded = (map: Map<string, string>, key: string, value: string, limit: number) => {
    map.delete(key);
    map.set(key, value);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const unobserve = manager.observeListings(rows => {
    let changed = false;
    const signatureCap = Math.max(4096, rows.length * 2);
    for (const row of rows) {
      const poolId = row.quotaPoolId ?? row.teamModelProfile?.quotaPoolId;
      const acctId = row.accountId ?? row.teamModelProfile?.accountId;
      const seqSig = `${row.status}:${row.seq}`;
      if ((row.status === "running" || row.status === "starting") && lastOutputObserved.get(row.id) !== seqSig) {
        if (syncCommandOutput(row.id, row.seq)) {
          rememberBounded(lastOutputObserved, row.id, seqSig, signatureCap);
        }
      }
      if ((poolId || acctId) && (row.status === "running" || row.status === "starting" || row.status === "exited") && lastQuotaObserved.get(row.id) !== seqSig) {
        const synced = syncQuotaObservations(row.id, { provider: row.provider, quotaPoolId: poolId, accountId: acctId, bindingVersion: row.accountBindingVersion });
        if (synced.changed) changed = true;
        if (synced.exhausted) rememberBounded(lastQuotaObserved, row.id, seqSig, signatureCap);
      }
      const limit = row.attention?.limit;
      if (limit?.confidence === "corroborated" && (poolId || acctId)) {
        const key = `${row.id}:${limit.since}`;
        if (observedLimits.get(row.id) !== key) {
          observedLimits.set(row.id, key);
          if (observedLimits.size > 256) {
            const oldest = observedLimits.keys().next().value;
            if (oldest !== undefined) observedLimits.delete(oldest);
          }
          if (quotaProbes.observeProviderLimit({ provider: row.provider, quotaPoolId: poolId, accountId: acctId, bindingVersion: row.accountBindingVersion, resetsAt: limit.resetsAt, detectedAt: limit.since })) {
            changed = true;
          }
        }
      }
    }
    if (changed) quotasListener?.();
  });

  return {
    providerAccounts,
    quotaPools,
    quotaProbes,
    commandOutput,
    snapshotCache,
    syncCommandOutput,
    onQuotasUpdated(listener: () => void) { quotasListener = listener; },
    notifyQuotasUpdated() { quotasListener?.(); },
    meExtras() {
      const view = providerAccounts.publicView(quotaPools.list());
      if (view.accounts.length === 0) return {};
      return {
        providerAccounts: view.accounts,
        providerInstances: view.instances,
        quotaPools: view.quotaPools,
      };
    },
    close() {
      unrotate();
      unobserve();
      commandOutput.close();
      snapshotCache.clear();
    },
  };
}

export type WaveP0Runtime = ReturnType<typeof createWaveP0Runtime>;

export function registerWaveP0UsageAndAccountRoutes(
  app: express.Express,
  deps: {
    config: Config;
    usage: UsageService;
    balances: BalanceService;
    waveP0: WaveP0Runtime;
    requireRole: (roles: Role[]) => express.RequestHandler;
    requireLedger: () => void;
  },
) {
  const { config, usage, balances, waveP0, requireRole, requireLedger } = deps;

  app.get("/api/usage/daily", (req, res, next) => {
    try {
      const query = z.object({ days: z.coerce.number().int().min(1).max(366).default(30), tz: z.string().default("UTC"), project: z.string().optional() }).strict().parse(req.query);
      return void res.json(usage.daily({ days: query.days, tz: query.tz, projectId: query.project }));
    } catch (error) {
      if (error instanceof RangeError) return void res.status(400).json({ error: "Invalid timezone or day range" });
      return next(error);
    }
  });

  app.get("/api/usage/projects", (req, res, next) => {
    try {
      const query = z.object({ tz: z.string().default("UTC") }).strict().parse(req.query);
      return void res.json(usage.projects({ tz: query.tz }));
    } catch (error) {
      if (error instanceof RangeError) return void res.status(400).json({ error: "Invalid timezone" });
      return next(error);
    }
  });

  app.get("/api/usage/projects/:id", (req, res, next) => {
    try {
      const query = z.object({ tz: z.string().default("UTC") }).strict().parse(req.query);
      const result = usage.project(String(req.params.id), { tz: query.tz });
      if (!result) return void res.status(404).json({ error: "Project usage not found" });
      return void res.json(result);
    } catch (error) {
      if (error instanceof RangeError) return void res.status(400).json({ error: "Invalid timezone" });
      return next(error);
    }
  });

  app.put("/api/usage/accounts/:id/plan", requireRole(["owner"]), (req, res) => {
    const accounts = config.usage?.accounts;
    const accountId = String(req.params.id);
    const legacyAccount = accounts && Object.hasOwn(accounts, accountId) ? accounts[accountId] : undefined;
    const subAccount = waveP0.providerAccounts.getAccount(accountId);
    if (!legacyAccount && !subAccount) return void res.status(404).json({ error: "Usage account not found" });
    if (legacyAccount && legacyAccount.kind !== "subscription") return void res.status(400).json({ error: "Only subscription plans can be updated" });
    const body = usagePlanSchema.safeParse(req.body);
    if (!body.success) return void res.status(400).json({ error: "Invalid usage plan" });
    requireLedger();
    usage.setPlan(accountId, body.data.planUsd);
    return void res.json({ accounts: usage.summary().accounts });
  });

  app.post("/api/usage/balances/refresh", requireRole(["owner"]), async (_req, res) => {
    requireLedger();
    await balances.refresh(true);
    return res.json({ accounts: usage.summary().accounts });
  });

  app.get("/api/provider-accounts", (_req, res) => {
    if (waveP0.providerAccounts.syncBindings().length > 0) waveP0.notifyQuotasUpdated();
    res.json(waveP0.providerAccounts.publicView(waveP0.quotaPools.list()));
  });

  app.get("/api/quota-pools", (_req, res) => {
    if (waveP0.providerAccounts.syncBindings().length > 0) waveP0.notifyQuotasUpdated();
    res.json({ quotaPools: waveP0.providerAccounts.publicView(waveP0.quotaPools.list()).quotaPools });
  });

  const refreshBodySchema = z.object({
    quotaPoolId: z.string().regex(ACCOUNT_ID_REGEX).optional(),
    force: z.boolean().optional(),
  }).strict();

  app.post("/api/quota-pools/refresh", requireRole(["owner", "controller"]), async (req, res) => {
    const body = refreshBodySchema.parse(req.body ?? {});
    const force = body.force ?? true;
    if (body.quotaPoolId) {
      await waveP0.quotaProbes.refreshPool(body.quotaPoolId, { force });
    } else {
      await waveP0.quotaProbes.refreshAll({ force });
    }
    waveP0.notifyQuotasUpdated();
    res.json(waveP0.providerAccounts.publicView(waveP0.quotaPools.list()));
  });
}

export function registerWaveP0SessionRoutes(
  app: express.Express,
  deps: {
    config: Config;
    manager: Manager;
    cmux?: CmuxSessions;
    waveP0: WaveP0Runtime;
  },
) {
  const { config, manager, cmux, waveP0 } = deps;

  app.get("/api/sessions/:id/conversation-snapshot", async (req, res) => {
    const sessionId = sessionUuidSchema.parse(req.params.id);
    const rawAfter = req.query.afterSequence === undefined ? undefined : typeof req.query.afterSequence === "string" ? req.query.afterSequence : "";
    const rawLimit = req.query.limit === undefined ? undefined : typeof req.query.limit === "string" ? req.query.limit : "";
    const afterSequence = parseAfterSequence(rawAfter);
    const limit = parseSnapshotLimit(rawLimit);

    if (cmux && !existsSync(join(config.stateDir, "sessions", sessionId, "meta.sealed"))) {
      const session = await cmux.get(sessionId);
      const page = await loadCmuxConversationMessages(cmux, sessionId, limit);
      return void res.json(
        buildCmuxConversationSnapshot({
          session,
          messages: page.messages,
          cursor: page.cursor,
          more: page.more,
          state: session,
          afterSequence,
          limit,
        }),
      );
    }

    const session = manager.meta(sessionId).session;
    const state = await manager.state(sessionId);
    waveP0.syncCommandOutput(sessionId, state.seq);
    waveP0.commandOutput.flush(sessionId);
    const commandOutput = waveP0.commandOutput.summary(sessionId);
    res.json(
      buildConversationSnapshot(manager, session, state, {
        afterSequence,
        limit,
        commandOutput,
        cache: waveP0.snapshotCache,
      }),
    );
  });

  app.get("/api/sessions/:id/command-output", async (req, res) => {
    const sessionId = sessionUuidSchema.parse(req.params.id);
    const afterFrame = parseNonNegQueryInt(req.query.afterFrame, 0, Number.MAX_SAFE_INTEGER, "command output frame cursor");
    const limit = Math.max(1, parseNonNegQueryInt(req.query.limit, DEFAULT_COMMAND_OUTPUT_LIMIT, MAX_COMMAND_OUTPUT_LIMIT, "command output limit"));

    if (cmux && !existsSync(join(config.stateDir, "sessions", sessionId, "meta.sealed"))) {
      await cmux.get(sessionId);
      return void res.json(waveP0.commandOutput.read(sessionId, { afterFrame, limit }));
    }

    manager.meta(sessionId);
    const state = await manager.state(sessionId);
    waveP0.syncCommandOutput(sessionId, state.seq);
    res.json(waveP0.commandOutput.read(sessionId, { afterFrame, limit }));
  });
}
