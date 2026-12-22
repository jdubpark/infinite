import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { configurationModule, configurationProjector } from "../packages/host/src/configuration-store.js";
import { EventOutbox, type EventProjector, type OutboxEvent } from "../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { EvidenceDb, RunEvent } from "../packages/host/src/evidence/types.js";
import { outcomeProjector } from "../packages/host/src/outcome-projector.js";
import { computeOutcomeCost, refreshOutcomeCostsForSessions, syncOutcomeCosts } from "../packages/host/src/outcome-cost.js";
import { levels, rowExclusion, roundCounts, type RowState, scanGap } from "../packages/host/src/outcome-rules.js";
import { linksOf, rowSignals } from "../packages/host/src/outcome-signals.js";
import { OUTCOME_KINDS, outcomeModule, readOutcome, readSummary, runOutcomes, selectRoutingEvidence } from "../packages/host/src/outcome-store.js";
import { runEventKey } from "../packages/host/src/run-events.js";
import { usageModule, writeRecord, writeRecordWithOwner, writeSession } from "../packages/host/src/usage-store.js";
import { bump, type Counts, type Rand, rand, RunScript } from "./outcome-sim-script.js";

const DEFAULT_SEEDS = 30;
const ONLY = process.env.OUTCOME_SIM_SEED;
const COUNT = Number(process.env.OUTCOME_SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.OUTCOME_SIM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "OUTCOME_SIM_SEED, OUTCOME_SIM_SEEDS and OUTCOME_SIM_BASE take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

const T0 = Date.parse("2026-11-13T10:00:00.000Z");
const DELETED_AT = "2026-11-14T00:00:00.000Z";
const OUTCOME_KIND_SET: ReadonlySet<string> = new Set(OUTCOME_KINDS);
const SIM_PRICES = {
  "anthropic/m-1": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
  "anthropic/m-2": { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
};

function batches(r: Rand, events: readonly OutboxEvent[]): OutboxEvent[][] {
  const out: OutboxEvent[][] = [];
  for (let at = 0; at < events.length;) {
    const size = r.int(1, 4);
    out.push(events.slice(at, at + size));
    at += size;
  }
  return out;
}

class Live {
  store!: EvidenceStore;
  outbox!: EventOutbox;
  fired = 0;
  private failAt = 0;
  private seen = 0;

  constructor(private readonly path: string, private readonly key: Buffer) {
    this.open();
  }

  private open(): void {
    this.store = new EvidenceStore({ databasePath: this.path, vaultKey: Buffer.from(this.key) });
    this.store.register(configurationModule());
    this.store.register(outcomeModule({ now: () => DELETED_AT }));
    this.store.register(usageModule);
    this.outbox = new EventOutbox(this.store);
    this.outbox.registerProjector(configurationProjector());
    const inner = outcomeProjector(this.store, { log: () => undefined, prices: SIM_PRICES });
    this.outbox.registerProjector({
      name: inner.name, module: inner.module, kinds: inner.kinds,
      project: (tx, event) => {
        if (this.failAt > 0 && ++this.seen === this.failAt) {
          this.failAt = 0;
          this.fired += 1;
          throw new Error("injected projector failure");
        }
        inner.project(tx, event);
      },
    });
  }

  arm(at: number): void {
    this.failAt = at;
    this.seen = 0;
  }

  restart(): void {
    this.store.close();
    this.open();
  }

  flush(events: readonly OutboxEvent[]): void {
    const result = this.outbox.flush(events);
    assert.equal(result.stored, true, "the store takes every flush");
    assert.equal(result.refused, 0, "the store refuses no scripted event");
  }

  cursor(name: string): number {
    return this.store.read(db => db.get<{ seq: number }>("SELECT seq FROM projector_cursors WHERE name=?", name)?.seq ?? 0);
  }
}

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;
type Snapshot = { tables: Tables; cursor: number; lastSeq: number; maxSeq: number };

const TABLES: readonly (readonly [table: string, order: string, sealedBy?: string])[] = [
  ["outcomes", "outcome_id", "outcome_id"],
  ["run_summaries", "run_id", "run_id"],
  ["member_results", "result_id", "result_id"],
  ["outcome_signals", "signal_id", "signal_id"],
  ["outcome_rounds", "run_id, revision, round"],
  ["outcome_round_links", "outcome_id, revision, round"],
  ["outcome_state", "key"],
  ["configurations", "config_id"],
];

function tablesOf(db: EvidenceDb, runId?: string): Tables {
  const tables: Tables = {};
  for (const [table, order, sealedBy] of TABLES) {
    if (runId !== undefined && table === "configurations") continue;
    const scoped = runId !== undefined && table !== "outcome_state";
    tables[table] = db.all<Row>(`SELECT * FROM ${table}${scoped ? " WHERE run_id=?" : ""} ORDER BY ${order}`, ...(scoped ? [runId] : []))
      .map(row => (sealedBy ? { ...row, payload: db.open(table, String(row[sealedBy]), String(row.payload)) } : { ...row }));
  }
  return tables;
}

function storedEvents(read: (after: number) => { events: RunEvent[]; cursor: number; more: boolean }, after: number): RunEvent[] {
  const events: RunEvent[] = [];
  for (let page = read(after); ; page = read(page.cursor)) {
    events.push(...page.events);
    if (!page.more) return events;
  }
}

class Reference {
  readonly store: EvidenceStore;
  private readonly config = configurationProjector();
  private readonly outcomes: EventProjector;
  private copied = 0;
  private configured = 0;
  private projected = 0;

  constructor(path: string, key: Buffer) {
    this.store = new EvidenceStore({ databasePath: path, vaultKey: Buffer.from(key) });
    this.store.register(configurationModule());
    this.store.register(outcomeModule({ now: () => DELETED_AT }));
    this.outcomes = outcomeProjector(this.store, { log: () => undefined });
  }

  catchUp(live: EvidenceStore, configTo: number, outcomesTo: number, where: string): void {
    const fresh = storedEvents(after => live.events({ after, limit: 500 }), this.copied);
    this.store.write(tx => {
      for (const { seq, ...event } of fresh) {
        if (tx.run("UPDATE sqlite_sequence SET seq=? WHERE name='run_events'", seq - 1).changes === 0) {
          tx.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('run_events', ?)", seq - 1);
        }
        if (this.store.appendEvent(tx, event).seq !== seq) assert.fail(`${where}: the reference store issued another seq for ${seq}`);
      }
      for (const event of storedEvents(after => this.store.eventsIn(tx, { after, limit: 500 }), Math.min(this.configured, this.projected))) {
        if (event.kind === "member.configured" && event.seq > this.configured && event.seq <= configTo) this.config.project(tx, event);
        if (!OUTCOME_KIND_SET.has(event.kind) || event.seq <= this.projected || event.seq > outcomesTo) continue;
        this.outcomes.project(tx, event);
        const once = tablesOf(tx, event.runId);
        this.outcomes.project(tx, event);
        same(where, `P2: projecting ${event.kind} (seq ${event.seq}) again changed`, tablesOf(tx, event.runId), once);
      }
    });
    this.copied = fresh.at(-1)?.seq ?? this.copied;
    this.configured = Math.max(this.configured, configTo);
    this.projected = Math.max(this.projected, outcomesTo);
  }
}

function fail(where: string, message: string): never {
  return assert.fail(`${where}: ${message}`);
}

function same(where: string, label: string, actual: unknown, expected: unknown): void {
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (error) {
    (error as Error).message = `${where}: ${label}\n${(error as Error).message}`;
    throw error;
  }
}

const flagsOf = (row: Row) => String(row.flags ?? "").split(",").filter(Boolean);
const sortedCounts = (counts: object) => Object.entries(counts).filter(([, n]) => n !== 0).sort(([a], [b]) => (a < b ? -1 : 1));

function roundTotals(db: EvidenceDb, runId: string) {
  const totals = { total: 0, attributed: 0, unattributed: 0, unknown: 0 };
  for (const round of db.all<Row>("SELECT revision, round, state FROM outcome_rounds WHERE run_id=?", runId)) {
    const states = db.all<Row>("SELECT state FROM outcome_round_links WHERE run_id=? AND revision=? AND round=?", runId, Number(round.revision), Number(round.round))
      .map(link => link.state);
    totals.total += 1;
    if (states.includes("attributed")) totals.attributed += 1;
    else if (round.state !== "resolved" || states.some(state => state === "pending" || state === "unknown")) totals.unknown += 1;
    else totals.unattributed += 1;
  }
  return totals;
}

function stripCostEnrichment(tables: Tables): Tables {
  return {
    ...tables,
    outcomes: (tables.outcomes ?? []).map(row => {
      const payload = { ...(row.payload as Record<string, unknown>) };
      delete payload.costCoverage;
      delete payload.tokens;
      delete payload.listUsd;
      delete payload.spentUsd;
      return { ...row, list_usd: null, payload };
    }),
    outcome_state: (tables.outcome_state ?? []).filter(row => row.key !== "cost_sync_cursor"),
  };
}

function checkCostRowConsistency(store: EvidenceStore, where: string): void {
  store.read(db => {
    const raw = db.all<{ outcome_id: string; list_usd: number | null }>("SELECT outcome_id, list_usd FROM outcomes ORDER BY outcome_id");
    for (const entry of raw) {
      const row = readOutcome(db, entry.outcome_id);
      if (!row) continue;
      if (row.payload.costCoverage === "complete") {
        if (typeof row.payload.listUsd !== "number" || entry.list_usd !== row.payload.listUsd) {
          fail(where, `P9: complete row ${row.outcomeId} has list_usd=${String(entry.list_usd)} vs payload.listUsd=${String(row.payload.listUsd)}`);
        }
      } else if (entry.list_usd !== null || row.payload.listUsd !== undefined) {
        fail(where, `P9: non-complete row ${row.outcomeId} (${row.payload.costCoverage}) leaked list_usd=${String(entry.list_usd)} / payload.listUsd=${String(row.payload.listUsd)}`);
      }
    }
  });
}

function checkCostConvergence(store: EvidenceStore, prices: typeof SIM_PRICES, where: string): void {
  checkCostRowConsistency(store, where);
  store.read(db => {
    const raw = db.all<{ outcome_id: string; list_usd: number | null; disposition: string }>("SELECT outcome_id, list_usd, disposition FROM outcomes ORDER BY outcome_id");
    for (const entry of raw) {
      if (entry.disposition === "open") continue;
      const row = readOutcome(db, entry.outcome_id)!;
      const expected = computeOutcomeCost(db, row, prices);
      const actual = {
        costCoverage: row.payload.costCoverage,
        ...(row.payload.tokens === undefined ? {} : { tokens: row.payload.tokens }),
        ...(row.payload.listUsd === undefined ? {} : { listUsd: row.payload.listUsd }),
        ...(row.payload.spentUsd === undefined ? {} : { spentUsd: row.payload.spentUsd }),
      };
      same(where, `P9: outcome ${row.outcomeId} cost diverged from usage ledger`, actual, expected);
      const expectedSql = expected.costCoverage === "complete" && expected.listUsd !== undefined ? expected.listUsd : null;
      same(where, `P9: outcome ${row.outcomeId} SQL list_usd diverged`, entry.list_usd, expectedSql);
    }
  });
}

function check(live: Live, reference: Reference, prev: Snapshot | undefined, where: string): Snapshot {
  const cursor = live.cursor("outcomes");
  reference.catchUp(live.store, live.cursor("configurations"), cursor, where);
  const now: Snapshot = live.store.read(db => ({
    tables: tablesOf(db),
    cursor,
    lastSeq: db.get<{ value: number }>("SELECT value FROM outcome_state WHERE key='last_seq'")?.value ?? 0,
    maxSeq: db.get<{ seq: number | null }>("SELECT max(seq) AS seq FROM run_events")?.seq ?? 0,
  }));
  if (!(now.lastSeq <= now.cursor && now.cursor <= now.maxSeq)) {
    fail(where, `P8: last_seq ${now.lastSeq}, outcomes cursor ${now.cursor}, highest seq ${now.maxSeq}`);
  }
  if (prev && now.cursor < prev.cursor) fail(where, `P8: the outcomes cursor moved back from ${prev.cursor} to ${now.cursor}`);
  same(where, "P1: the live tables differ from the reference projection", stripCostEnrichment(now.tables), stripCostEnrichment(reference.store.read(db => tablesOf(db))));
  checkCostRowConsistency(live.store, where);

  const rows = new Map(now.tables.outcomes!.map(row => [String(row.outcome_id), row]));
  for (const old of prev?.tables.outcomes ?? []) {
    const row = rows.get(String(old.outcome_id));
    if (!row) fail(where, `P3: row ${String(old.outcome_id)} disappeared`);
    if ((old.disposition === "integrated" || old.disposition === "completed") && row.disposition !== old.disposition) {
      fail(where, `P3: row ${String(row.outcome_id)} went from ${String(old.disposition)} to ${String(row.disposition)}`);
    }
    const frozen = (item: Row) => [item.frozen_at, item.acceptance, (item.payload as { lastReview?: string }).lastReview];
    if (old.frozen_at !== null && !isDeepStrictEqual(frozen(row), frozen(old))) {
      fail(where, `P4: frozen row ${String(row.outcome_id)} changed [frozenAt, acceptance, lastReview] ${JSON.stringify(frozen(old))} -> ${JSON.stringify(frozen(row))}`);
    }
  }
  for (const table of ["outcomes", "member_results", "run_summaries"]) {
    const ids = (row: Row) => String(row.outcome_id ?? row.result_id ?? row.run_id);
    const current = new Map(now.tables[table]!.map(row => [ids(row), row]));
    for (const old of prev?.tables[table] ?? []) {
      if (flagsOf(old).includes("gap") && !flagsOf(current.get(ids(old)) ?? {}).includes("gap")) fail(where, `P7: ${table} ${ids(old)} lost its gap flag`);
    }
  }

  live.store.read(db => {
    for (const summary of now.tables.run_summaries!) {
      const runId = String(summary.run_id);
      const runRows = runOutcomes(db, runId);
      for (const row of runRows) {
        const links = linksOf(db, row.outcomeId);
        const signals = rowSignals(db, row).signals;
        const state: RowState = { role: row.role, disposition: row.disposition, accepted: row.acceptance ?? null, links, signals };
        same(where, `P5: row ${row.outcomeId} (${row.disposition}) has derived fields`, {
          integrated: row.integrated, accepted: row.accepted, firstPass: row.firstPass, held: row.held, exclusion: row.exclusion,
          rounds: row.payload.rounds, scanGap: row.flags.includes("scan-gap"),
        }, { ...levels(state), exclusion: rowExclusion(row.disposition, signals) ?? null, rounds: roundCounts(links), scanGap: scanGap(state) });
      }
      const stored = readSummary(db, runId)!;
      if (stored.settledAt !== null) {
        const counted: Record<string, number> = {};
        for (const row of runRows) bump(counted, row.disposition);
        same(where, `P6: the settled summary of ${runId} counts attempts`, sortedCounts(stored.payload.attempts), sortedCounts(counted));
        const settle = db.get<Row>("SELECT seq, revision FROM run_events WHERE run_id=? AND kind='run.settled' AND seq<=? ORDER BY seq DESC LIMIT 1", runId, cursor);
        const moved = settle && db.get<Row>("SELECT 1 AS found FROM run_events WHERE run_id=? AND seq>? AND seq<=? AND (revision>? OR kind='run.revision-advanced')",
          runId, Number(settle.seq), cursor, Number(settle.revision));
        if (settle && !moved) {
          same(where, `P6: the settled summary of ${runId} counts rounds`, stored.payload.rounds, roundTotals(db, runId));
        }
      }
      if (stored.flags.includes("gap")) {
        const results = now.tables.member_results!.filter(row => row.run_id === runId);
        const missing = [...runRows.filter(row => !row.flags.includes("gap")).map(row => row.outcomeId),
          ...results.filter(row => !flagsOf(row).includes("gap")).map(row => String(row.result_id))];
        if (missing.length > 0) fail(where, `P7: the summary of ${runId} has gap, and ${missing.join(", ")} lack it`);
      }
    }
  });
  return now;
}

function deliver(r: Rand, live: Live, batch: OutboxEvent[], rest: OutboxEvent[][], delivered: OutboxEvent[], counts: Counts): string {
  const draw = r.next();
  if (draw < 0.12) {
    live.store.write(tx => { for (const event of batch) live.store.appendEvent(tx, event); });
    delivered.push(...batch);
    live.restart();
    bump(counts, "fault:restart");
    if (r.chance(0.5)) {
      live.flush(batch);
      bump(counts, "fault:sealed-outbox-again");
      return "restart, then the sealed outbox again";
    }
    if (r.chance(0.5)) {
      for (let guard = 0; guard < 200 && live.outbox.advance(r.int(1, 3)).pending; guard += 1) bump(counts, "fault:small-page");
      return "restart, then small pages";
    }
    return "restart, stored and not projected";
  }
  const matching = batch.filter(event => OUTCOME_KIND_SET.has(event.kind)).length;
  if (draw < 0.24 && matching > 0) {
    const before = live.cursor("outcomes");
    const fired = live.fired;
    const at = matching >= 2 ? r.int(2, matching) : 1;
    live.arm(at);
    live.flush(batch);
    delivered.push(...batch);
    assert.equal(live.fired, fired + 1, "the injected failure fired");
    if (live.cursor("outcomes") !== before) fail("rollback", `P8: a page that threw moved the outcomes cursor from ${before}`);
    bump(counts, "fault:rollback");
    if (at >= 2) bump(counts, "fault:rollback-mid-page");
    return `the projector throws at matching event ${at} of its page`;
  }
  if (draw < 0.26) {
    const waiting = [...batch, ...rest.splice(0, r.int(0, 2)).flat()];
    const dropped = r.int(1, Math.max(1, waiting.length - 1));
    const kept = waiting.slice(dropped);
    if (kept.length > 0) live.flush(kept);
    delivered.push(...kept);
    const last = waiting.at(-1)!;
    live.flush([{
      key: runEventKey("ledger.gap", last.runId, [waiting[0]!.at]), runId: last.runId, revision: last.revision,
      at: new Date(Date.parse(last.at) + 1).toISOString(), kind: "ledger.gap", data: { v: 1, dropped },
    }]);
    bump(counts, "fault:gap");
    bump(counts, "fault:dropped-event", dropped);
    return `${dropped} dropped, then ledger.gap`;
  }
  live.flush(batch);
  delivered.push(...batch);
  const reported = delivered.filter(event => event.kind === "member.reported");
  if (draw < 0.34 && reported.length > 0) {
    const first = r.pick(reported);
    live.flush([{ ...first, at: new Date(Date.parse(first.at) + 500).toISOString(), data: { ...first.data, reportKind: "question" } }]);
    bump(counts, "fault:repeated-key");
    return "a repeated key with other data";
  }
  return "flush";
}

type SimUsageMember = {
  runId: string;
  memberId: string;
  taskId?: string;
  role: string;
  revision: number;
  model: string;
  at: string;
  sessionId: string;
  coverage: "complete" | "partial" | "none";
  exited: boolean;
  inputTokens: number;
  enlarged: boolean;
};

function stepUsage(
  rCost: Rand,
  live: Live,
  candidates: readonly { runId: string; memberId: string; taskId?: string; role: string; revision: number; model: string; at: string }[],
  tracked: Map<string, SimUsageMember>,
  counts: Counts,
): void {
  if (candidates.length > 0 && rCost.chance(0.55)) {
    const pick = rCost.pick(candidates);
    const key = `${pick.runId}:${pick.memberId}`;
    const existing = tracked.get(key);
    if (!existing) {
      const coverage = rCost.pick(["complete", "complete", "complete", "partial", "none"] as const);
      const exited = rCost.chance(0.5);
      const sessionId = `sim-u-${pick.runId}-${pick.memberId}`;
      const inputTokens = rCost.int(1, 5) * 100_000;
      const entry: SimUsageMember = { ...pick, sessionId, coverage, exited, inputTokens, enlarged: false };
      tracked.set(key, entry);
      live.store.write(tx => {
        writeSession(tx, {
          sessionId,
          provider: "claude",
          projectId: "example",
          createdAt: pick.at,
          team: { runId: pick.runId, memberId: pick.memberId, ...(pick.taskId ? { taskId: pick.taskId } : {}), role: pick.role, revision: pick.revision },
        }, { coverage, cursor: 1, seen: coverage === "none" ? 0 : 1, refused: 0, exited });
        if (coverage !== "none") {
          writeRecordWithOwner(tx, sessionId, {
            provider: "claude",
            providerId: "anthropic",
            modelId: pick.model,
            messageId: `msg-${sessionId}`,
            partId: "p1",
            modelSource: "reported",
            completedAt: pick.at,
            tokens: { input: inputTokens, output: 50_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
            reportedCost: 0,
          });
        }
        if (rCost.chance(0.6)) {
          refreshOutcomeCostsForSessions(tx, [{ sessionId, runId: pick.runId, memberId: pick.memberId, exited }], SIM_PRICES);
        }
      });
      bump(counts, "cost:written");
    } else if (!existing.exited && rCost.chance(0.7)) {
      existing.exited = true;
      live.store.write(tx => {
        writeSession(tx, {
          sessionId: existing.sessionId,
          provider: "claude",
          projectId: "example",
          createdAt: existing.at,
          team: { runId: existing.runId, memberId: existing.memberId, ...(existing.taskId ? { taskId: existing.taskId } : {}), role: existing.role, revision: existing.revision },
        }, { coverage: existing.coverage, cursor: 2, seen: existing.coverage === "none" ? 0 : 1, refused: 0, exited: true });
        if (rCost.chance(0.5)) {
          refreshOutcomeCostsForSessions(tx, [{ sessionId: existing.sessionId, runId: existing.runId, memberId: existing.memberId, exited: true }], SIM_PRICES);
        }
      });
      bump(counts, "cost:drained");
    } else if (existing.coverage !== "none" && !existing.enlarged && rCost.chance(0.5)) {
      existing.enlarged = true;
      existing.inputTokens += 250_000;
      live.store.write(tx => {
        const result = writeRecordWithOwner(tx, existing.sessionId, {
          provider: "claude",
          providerId: "anthropic",
          modelId: existing.model,
          messageId: `msg-${existing.sessionId}`,
          partId: "p1",
          modelSource: "reported",
          completedAt: existing.at,
          tokens: { input: existing.inputTokens, output: 50_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
          reportedCost: 0,
        });
        refreshOutcomeCostsForSessions(tx, [{ sessionId: result.ownerSessionId, runId: existing.runId, memberId: existing.memberId, exited: existing.exited }], SIM_PRICES);
      });
      bump(counts, "cost:enlarged");
    }
  }
  if (rCost.chance(0.25)) {
    const page = syncOutcomeCosts(live.store, SIM_PRICES, { limit: rCost.int(1, 3) });
    if (page.scanned > 0) bump(counts, "cost:synced-pages");
  }
}

function simulate(seed: number, counts: Counts): void {
  const r = rand(seed);
  const rCost = rand(seed ^ 0x9e3779b9);
  let tick = 0;
  const clock = () => new Date(T0 + 1000 * tick++).toISOString();
  const runIds = ["run-a", "run-b", "run-c"];
  const scripts = runIds.map(runId => new RunScript(r, runId, clock, counts).script());
  const candidates = scripts.flat()
    .filter(event => event.kind === "member.started" && event.memberId !== undefined && (event.data.role === "implementer" || event.data.role === "scout"))
    .map(event => ({
      runId: event.runId,
      memberId: event.memberId!,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      role: String(event.data.role),
      revision: event.revision,
      model: String(event.data.model ?? "m-1"),
      at: event.at,
    }));
  const queues = scripts.map(events => batches(r, events));
  const key = createHash("sha256").update(`outcome-sim:${seed}`).digest();
  const delivered: OutboxEvent[] = [];
  const trackedUsage = new Map<string, SimUsageMember>();
  const reproduce = `reproduce with OUTCOME_SIM_SEED=${seed}`;
  let root: string | undefined, live: Live | undefined, reference: Reference | undefined;
  let prev: Snapshot | undefined;
  try {
    root = mkdtempSync(join(tmpdir(), "infinite-outcome-sim-"));
    live = new Live(evidenceDatabasePath(join(root, "live")), key);
    reference = new Reference(evidenceDatabasePath(join(root, "reference")), key);
    for (let step = 1; queues.some(queue => queue.length > 0); step += 1) {
      stepUsage(rCost, live, candidates, trackedUsage, counts);
      const queue = r.pick(queues.filter(item => item.length > 0));
      const fault = deliver(r, live, queue.shift()!, queue, delivered, counts);
      prev = check(live, reference, prev, `seed ${seed} step ${step} (${fault}); ${reproduce}`);
    }
    for (let guard = 0; guard < 100 && live.outbox.advance().pending; guard += 1);
    for (let page = syncOutcomeCosts(live.store, SIM_PRICES, { limit: rCost.int(1, 3), reset: true }), guard = 0; guard < 200; guard += 1) {
      if (page.scanned > 0) bump(counts, "cost:synced-pages");
      if (page.done) break;
      if (rCost.chance(0.25)) live.restart();
      page = syncOutcomeCosts(live.store, SIM_PRICES, { limit: rCost.int(1, 3) });
    }
    const where = `seed ${seed} final drain; ${reproduce}`;
    const last = check(live, reference, prev, where);
    if (last.cursor !== last.maxSeq) fail(where, `P8: the outcomes cursor ${last.cursor} stopped short of the highest seq ${last.maxSeq}`);
    checkCostConvergence(live.store, SIM_PRICES, where);
    live.restart();
    let followUpUpdated = 0;
    for (let page = syncOutcomeCosts(live.store, SIM_PRICES, { limit: 2, reset: true }), guard = 0; guard < 200; guard += 1) {
      followUpUpdated += page.updated;
      if (page.done) break;
      page = syncOutcomeCosts(live.store, SIM_PRICES, { limit: 2 });
    }
    same(where, "P9: follow-up cost sync after convergence should update zero rows", followUpUpdated, 0);
    for (const { kind, n } of live.store.read(db => db.all<{ kind: string; n: number }>("SELECT kind, count(*) AS n FROM run_events GROUP BY kind"))) {
      bump(counts, `kind:${kind}`, n);
    }
    bump(counts, "rows:frozen", last.tables.outcomes!.filter(row => row.frozen_at !== null).length);
    bump(counts, "cost:complete-rows", last.tables.outcomes!.filter(row => (row.payload as { costCoverage?: string }).costCoverage === "complete").length);
    bump(counts, "cost:partial-rows", last.tables.outcomes!.filter(row => (row.payload as { costCoverage?: string }).costCoverage === "partial").length);
    for (const summary of last.tables.run_summaries!) if (summary.settled_at !== null) bump(counts, "runs:settled");
    bump(counts, "rows:member-results", last.tables.member_results!.length);
  } finally {
    live?.store.close();
    reference?.store.close();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
}

const FLOORS: Readonly<Record<string, number>> = {
  "kind:run.created": 44, "kind:run.prepared": 43, "kind:member.started": 355, "kind:member.configured": 248,
  "kind:member.reported": 300, "kind:member.stopped": 117, "kind:task.integrated": 54, "kind:scout.completed": 35,
  "kind:task.escalated": 7, "kind:review.recorded": 23, "kind:review.tree": 13, "kind:repair.started": 17,
  "kind:repair.integrated": 17, "kind:repair.paths": 13, "kind:delivery.recorded": 7, "kind:rating.recorded": 7,
  "kind:run.blocked": 14, "kind:run.revision-advanced": 37, "kind:run.settled": 39, "kind:run.deleted": 14, "kind:ledger.gap": 21,
  "fault:restart": 92, "fault:sealed-outbox-again": 45, "fault:small-page": 19, "fault:rollback": 65, "fault:rollback-mid-page": 41,
  "fault:gap": 21, "fault:dropped-event": 35, "fault:repeated-key": 49,
  "reorder:report-after-stop": 5, "reorder:completion-after-halt": 7, "reorder:completion-after-settle": 20,
  "reorder:enrichment-after-settle": 52, "reorder:stop-without-start": 10, "reorder:stop-after-consumed": 20,
  "after-settle:member.stopped": 17, "after-settle:run.prepared": 5, "block:member-stalled": 3,
  "runs:settled": 35, "rows:frozen": 42, "rows:member-results": 144,
  "cost:written": 100, "cost:drained": 30, "cost:enlarged": 15, "cost:synced-pages": 25, "cost:complete-rows": 25, "cost:partial-rows": 15,
};

test("the outcome projector keeps its invariants under seeded faults", t => {
  const counts: Counts = {};
  const warn = console.warn;
  console.warn = () => undefined;
  const started = performance.now();
  try {
    for (const seed of SEEDS) simulate(seed, counts);
  } finally {
    console.warn = warn;
  }
  const perSeed = (performance.now() - started) / SEEDS.length;
  t.diagnostic(`outcome sim: ${SEEDS.length} seeds from ${SEEDS[0]}, ${perSeed.toFixed(0)} ms per seed, ${JSON.stringify(Object.fromEntries(sortedCounts(counts)))}`);
  if (!DEFAULT_CORPUS) return;
  for (const [name, floor] of Object.entries(FLOORS)) {
    assert.ok((counts[name] ?? 0) >= floor, `${name} ran ${counts[name] ?? 0} times, under its floor of ${floor}: the generator stopped producing it`);
  }
});

test("a repair answer with no commit after a cancel settle recounts the summary's rounds", () => {
  const base = "b".repeat(40), head = "c".repeat(40);
  const event = (second: number, kind: string, parts: (string | number)[], ids: { memberId?: string; taskId?: string }, data: Row): OutboxEvent => ({
    key: runEventKey(kind, "run-d", parts), runId: "run-d", revision: 1, at: new Date(T0 + second * 1000).toISOString(), kind, ...ids, data: { v: 1, ...data },
  });
  let root: string | undefined, live: Live | undefined;
  try {
    root = mkdtempSync(join(tmpdir(), "infinite-outcome-sim-"));
    live = new Live(evidenceDatabasePath(root), createHash("sha256").update("outcome-sim:directed").digest());
    live.flush([
      event(0, "run.created", [], {}, { projectId: "example", purpose: "work" }),
      event(1, "member.started", ["m1"], { memberId: "m1", taskId: "a" }, { role: "implementer", startedAt: new Date(T0 + 1000).toISOString(), baseCommit: base, provider: "claude", model: "m-1" }),
      event(2, "task.integrated", [1, "a"], { memberId: "m1", taskId: "a" }, { commit: head, headCommit: head, baseCommit: base }),
      event(3, "repair.started", [1, 1], {}, { round: 1, cause: "review", headCommit: head }),
      event(4, "run.settled", [1, "cancelled", "t"], {}, { status: "cancelled" }),
      event(5, "repair.integrated", [1, 1], { memberId: "g1" }, { round: 1, headCommit: head, baseCommit: base }),
    ]);
    live.store.read(db => assert.deepEqual(readSummary(db, "run-d")!.payload.rounds, roundTotals(db, "run-d")));
  } finally {
    live?.store.close();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

test("unreadable usage rows do not stall outcome projection across later runs and restarts", () => {
  const base = "b".repeat(40), head = "c".repeat(40);
  const prices = { "deepseek/deepseek-flash": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };
  const event = (runId: string, second: number, kind: string, parts: (string | number)[], ids: { memberId?: string; taskId?: string }, data: Row): OutboxEvent => ({
    key: runEventKey(kind, runId, parts), runId, revision: 1, at: new Date(T0 + second * 1000).toISOString(), kind, ...ids, data: { v: 1, ...data },
  });
  let root: string | undefined, store: EvidenceStore | undefined;
  const key = createHash("sha256").update("outcome-sim:corrupt-usage").digest();
  const openStore = (path: string) => {
    const opened = new EvidenceStore({ databasePath: path, vaultKey: Buffer.from(key) });
    opened.register(configurationModule());
    opened.register(outcomeModule({ now: () => DELETED_AT }));
    opened.register(usageModule);
    const outbox = new EventOutbox(opened);
    outbox.registerProjector(configurationProjector());
    outbox.registerProjector(outcomeProjector(opened, { log: () => undefined, prices }));
    return { store: opened, outbox };
  };
  try {
    root = mkdtempSync(join(tmpdir(), "infinite-outcome-corrupt-usage-"));
    const dbPath = evidenceDatabasePath(root);
    let active = openStore(dbPath);
    store = active.store;
    store.write(tx => {
      writeSession(tx, {
        sessionId: "sess-corrupt", provider: "opencode", projectId: "example", createdAt: new Date(T0).toISOString(),
        team: { runId: "run-bad", memberId: "m1", taskId: "a", role: "implementer", revision: 1 },
      }, { coverage: "complete", cursor: 1, seen: 1, refused: 0, exited: true });
      writeRecord(tx, "sess-corrupt", {
        provider: "opencode", providerId: "corrupt-provider", modelId: "corrupt-model", messageId: "m-bad", partId: "p-bad",
        modelSource: "reported", completedAt: new Date(T0 + 500).toISOString(),
        tokens: { input: 100_000, output: 50_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, reportedCost: 0,
      });
      tx.run("UPDATE usage_models SET encrypted_model='corrupt-ciphertext' WHERE model_ref=(SELECT model_ref FROM usage_records WHERE session_id='sess-corrupt')");

      writeSession(tx, {
        sessionId: "sess-good", provider: "opencode", projectId: "example", createdAt: new Date(T0 + 1000).toISOString(),
        team: { runId: "run-good", memberId: "m1", taskId: "b", role: "implementer", revision: 1 },
      }, { coverage: "complete", cursor: 1, seen: 1, refused: 0, exited: true });
      writeRecord(tx, "sess-good", {
        provider: "opencode", providerId: "deepseek", modelId: "deepseek-flash", messageId: "m-good", partId: "p-good",
        modelSource: "reported", completedAt: new Date(T0 + 1500).toISOString(),
        tokens: { input: 1_000_000, output: 100_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, reportedCost: 0,
      });
    });

    const flush1 = active.outbox.flush([
      event("run-bad", 0, "run.created", [], {}, { projectId: "example", purpose: "work" }),
      event("run-bad", 1, "member.started", ["m1"], { memberId: "m1", taskId: "a" }, { role: "implementer", sessionId: "sess-corrupt", startedAt: new Date(T0 + 1000).toISOString(), baseCommit: base, provider: "opencode", model: "corrupt-provider/corrupt-model" }),
      event("run-bad", 2, "task.integrated", [1, "a"], { memberId: "m1", taskId: "a" }, { commit: head, headCommit: head, baseCommit: base }),
      event("run-good", 3, "run.created", [], {}, { projectId: "example", purpose: "work" }),
      event("run-good", 4, "member.started", ["m1"], { memberId: "m1", taskId: "b" }, { role: "implementer", sessionId: "sess-good", startedAt: new Date(T0 + 4000).toISOString(), baseCommit: base, provider: "opencode", model: "deepseek/deepseek-flash" }),
      event("run-good", 5, "task.integrated", [1, "b"], { memberId: "m1", taskId: "b" }, { commit: head, headCommit: head, baseCommit: base }),
    ]);
    assert.equal(flush1.stored, true);
    assert.equal(flush1.refused, 0);

    const beforeRestart = store.read(db => ({
      cursor: Number(db.get<{ value: string }>("SELECT value FROM outcome_state WHERE key='last_seq'")?.value ?? "0"),
      maxSeq: db.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events")?.seq ?? 0,
      bad: readOutcome(db, "run-bad:m1"),
      good: readOutcome(db, "run-good:m1"),
    }));
    assert.equal(beforeRestart.cursor, beforeRestart.maxSeq);
    assert.equal(beforeRestart.bad?.disposition, "integrated");
    assert.equal(beforeRestart.bad?.payload.costCoverage, "none");
    assert.equal(beforeRestart.bad?.payload.listUsd, undefined);
    assert.equal(beforeRestart.good?.payload.costCoverage, "complete");
    assert.equal(beforeRestart.good?.payload.listUsd, 1.2);

    store.close();
    active = openStore(dbPath);
    store = active.store;
    const afterRestart = active.outbox.flush([
      event("run-after", 6, "run.created", [], {}, { projectId: "example", purpose: "work" }),
      event("run-after", 7, "member.started", ["m1"], { memberId: "m1", taskId: "c" }, { role: "implementer", startedAt: new Date(T0 + 7000).toISOString(), baseCommit: base, provider: "opencode", model: "deepseek/deepseek-flash" }),
      event("run-after", 8, "task.integrated", [1, "c"], { memberId: "m1", taskId: "c" }, { commit: head, headCommit: head, baseCommit: base }),
    ]);
    assert.equal(afterRestart.stored, true);
    const afterState = store.read(db => ({
      cursor: Number(db.get<{ value: string }>("SELECT value FROM outcome_state WHERE key='last_seq'")?.value ?? "0"),
      maxSeq: db.get<{ seq: number }>("SELECT COALESCE(MAX(seq), 0) AS seq FROM run_events")?.seq ?? 0,
      later: readOutcome(db, "run-after:m1"),
    }));
    assert.equal(afterState.cursor, afterState.maxSeq);
    assert.equal(afterState.later?.disposition, "integrated");
    assert.equal(syncOutcomeCosts(store, prices, { reset: true }).done, true);
  } finally {
    store?.close();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

test("outcome simulator P9 catches a stale list_usd left behind after a usage record enlargement", () => {
  const base = "b".repeat(40), head = "c".repeat(40);
  const event = (second: number, kind: string, parts: (string | number)[], ids: { memberId?: string; taskId?: string }, data: Row): OutboxEvent => ({
    key: runEventKey(kind, "run-stale", parts), runId: "run-stale", revision: 1, at: new Date(T0 + second * 1000).toISOString(), kind, ...ids, data: { v: 1, ...data },
  });
  let root: string | undefined, live: Live | undefined;
  try {
    root = mkdtempSync(join(tmpdir(), "infinite-outcome-stale-cost-"));
    live = new Live(evidenceDatabasePath(root), createHash("sha256").update("outcome-sim:stale-cost").digest());
    live.store.write(tx => {
      writeSession(tx, {
        sessionId: "sess-stale", provider: "claude", projectId: "example", createdAt: new Date(T0).toISOString(),
        team: { runId: "run-stale", memberId: "m1", taskId: "a", role: "implementer", revision: 1 },
      }, { coverage: "complete", cursor: 1, seen: 1, refused: 0, exited: true });
      writeRecord(tx, "sess-stale", {
        provider: "claude", providerId: "anthropic", modelId: "m-1", messageId: "m-stale", partId: "p1",
        modelSource: "reported", completedAt: new Date(T0 + 500).toISOString(),
        tokens: { input: 100_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, reportedCost: 0,
      });
    });
    live.flush([
      event(0, "run.created", [], {}, { projectId: "example", purpose: "work" }),
      event(1, "member.started", ["m1"], { memberId: "m1", taskId: "a" }, { role: "implementer", sessionId: "sess-stale", startedAt: new Date(T0 + 1000).toISOString(), baseCommit: base, provider: "claude", model: "m-1" }),
      event(2, "task.integrated", [1, "a"], { memberId: "m1", taskId: "a" }, { commit: head, headCommit: head, baseCommit: base }),
    ]);
    checkCostConvergence(live.store, SIM_PRICES, "before-enlarge");
    live.store.write(tx => {
      writeRecord(tx, "sess-stale", {
        provider: "claude", providerId: "anthropic", modelId: "m-1", messageId: "m-stale", partId: "p1",
        modelSource: "reported", completedAt: new Date(T0 + 500).toISOString(),
        tokens: { input: 500_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, reportedCost: 0,
      });
    });
    assert.throws(() => checkCostConvergence(live.store, SIM_PRICES, "stale-mutant"), /P9: outcome run-stale:m1 cost diverged/);
  } finally {
    live?.store.close();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  }
});

test("P10 keeps live assignments and clean handoffs out of routing under replay, rollback and restart", t => {
  const seed = SEEDS[0]!;
  t.diagnostic(`attribution seed ${seed}`);
  const r = rand(seed);
  const root = mkdtempSync(join(tmpdir(), "infinite-attribution-"));
  const live = new Live(evidenceDatabasePath(root), createHash("sha256").update(`attribution:${seed}`).digest());
  const expected = new Map<string, [string, string | null]>();
  const check = () => live.store.read(db => {
    for (const [id, pair] of expected) {
      const row = readOutcome(db, id);
      same(`seed ${seed}`, `P10 attribution ${id}`, [row?.source, row?.experimentRef], pair);
    }
    const eligible = selectRoutingEvidence(db, { provider: "claude", model: "m-1", effort: null }, "start", "");
    assert.equal(eligible.length, 0, `P10 routing seed ${seed}`);
  });
  try {
    for (let i = 0; i < 6; i++) {
      const runId = `sim-${i}`, revision = r.int(1, 5), relay = i % 2 === 1;
      const searchId = `s-${i}`, at = new Date(T0 + i * 1000).toISOString();
      const event = (kind: string, data: Row, memberId?: string): OutboxEvent => ({
        runId, revision, at, key: runEventKey(kind, runId, [memberId ?? ""]), kind, data: { v: 1, ...data },
        ...(memberId ? { memberId, taskId: "a" } : {}),
      });
      const marker = relay ? event("relay.applied", {}) : event("search.started", { searchId, mode: "live", armedAt: at }, "first");
      live.flush([event("run.created", { projectId: "example", purpose: "work" })]);
      check();
      live.arm(1);
      live.flush([marker]);
      check();
      live.restart();
      check();
      live.flush([marker, marker]);
      check();
      const attempts = r.int(2, 4);
      for (let n = 0; n < attempts; n++) {
        const id = n ? `replacement-${n}` : "first";
        const start = event("member.started", { role: "implementer", provider: "claude", model: "m-1",
          ...(n ? { replaces: { cause: "limit", memberId: n === 1 ? "first" : `replacement-${n - 1}` } } : {}) }, id);
        const end = event("member.stopped", { role: "implementer", reason: n === attempts - 1 ? "stall" : "limit" }, id);
        const sequence = r.chance(0.5) ? [start, end] : [end, start];
        for (const operation of [...sequence, r.pick(sequence), marker]) {
          if (r.chance(0.25)) { live.restart(); check(); }
          live.flush([operation]);
          expected.set(`${runId}:${id}`, relay ? ["relay", runId] : ["search", searchId]);
          check();
        }
      }
    }
    assert.equal(live.fired, 6);
    live.store.write(tx => tx.run("UPDATE outcomes SET source='production' WHERE outcome_id='sim-0:first'"));
    assert.throws(check, /P10 attribution/);
  } finally {
    live.store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
