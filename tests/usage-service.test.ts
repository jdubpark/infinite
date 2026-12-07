import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { startHost, waitFor } from "./helpers.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { fixture, mixedLineup } from "./team-fixture.js";
import { LEDGER_KEEP_MS, UsageService, type UsageSessionRow, type UsageSummary } from "../packages/host/src/usage-service.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { EvidenceDb } from "../packages/host/src/evidence/types.js";
import { writeRecord, writeSession } from "../packages/host/src/usage-store.js";
import type { Config } from "../packages/host/src/types.js";
import type { Manager } from "../packages/host/src/manager.js";
import type { UsageRecord } from "../packages/host/src/usage.js";

const storeFor = (dir: string, key: Buffer) => new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: key });

const step = (partId: string): UsageRecord => ({ provider: "opencode", providerId: "deepseek", modelId: "deepseek-flash", messageId: "m1", partId, modelSource: "reported",
  completedAt: new Date().toISOString(), tokens: { input: 10, output: 5, reasoning: 2, cacheRead: 3, cacheWrite: 4 }, reportedCost: 0.01 });

function observeUsageReads(store: EvidenceStore) {
  const sessions: string[] = [];
  const records: [sessionId: string, completedAt: string][] = [];
  const briefings: string[] = [];
  const projects: string[] = [];
  const observe = (value: unknown) => {
    const row = value as Record<string, unknown> | undefined;
    if (typeof row?.session_id === "string") {
      if (Object.hasOwn(row, "journal_cursor")) sessions.push(row.session_id);
      if (typeof row.completed_at === "string" && Object.hasOwn(row, "reported_cost")) records.push([row.session_id, row.completed_at]);
    }
    if (typeof row?.briefing_key === "string" && typeof row.at === "string") briefings.push(row.at);
  };
  const read = store.read.bind(store);
  store.read = <T>(fn: (db: EvidenceDb) => T): T => read(db => fn({
    ...db,
    all: <Row>(...args: Parameters<EvidenceDb["all"]>) => {
      const rows = db.all<Row>(...args);
      rows.forEach(observe);
      return rows;
    },
    get: <Row>(...args: Parameters<EvidenceDb["get"]>) => {
      const row = db.get<Row>(...args);
      observe(row);
      return row;
    },
    open: <Value>(...args: Parameters<EvidenceDb["open"]>) => {
      const [table, rowId] = args;
      if (table === "usage_projects") projects.push(rowId);
      return db.open<Value>(...args);
    },
  }));
  return { sessions, records, briefings, projects };
}

test("a tick uses its listing and skips a fully drained exited session after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-"));
  try {
    const reads: number[] = [];
    const manager = {
      list: () => { throw new Error("The tick must use the listing it was given"); },
      events: (_id: string, after: number) => {
        reads.push(after);
        const events = [step("p1"), step("p2")].map((data, index) => ({ seq: index + 1, at: data.completedAt, type: "usage", data })).filter(event => event.seq > after);
        return { events: events.slice(0, 1), cursor: events[0]?.seq ?? after, more: events.length > 1 };
      },
    } as unknown as Manager;
    const key = randomBytes(32);
    const row = { id: "native", provider: "opencode", projectId: "rehearsal", createdAt: new Date().toISOString(), status: "exited", runtime: { nativeUi: "opencode" } } as unknown as UsageSessionRow;
    const store = storeFor(dir, key);
    try {
      const usage = new UsageService({ stateDir: dir } as Config, key, manager, store);
      await usage.tick([row]);
      assert.deepEqual(reads, [0, 1], "Two pages read the journal to its end");
      assert.equal((usage.session("native") as { messages: number }).messages, 2);
      await usage.tick([row]);
      assert.deepEqual(reads, [0, 1]);
    } finally { store.close(); }

    const reopened = storeFor(dir, key);
    try {
      const resumed = new UsageService({ stateDir: dir } as Config, key, manager, reopened);
      reads.length = 0;
      await resumed.tick([row]);
      assert.deepEqual(reads, [], "An exited session read to its end needs no journal reads after restart");
      assert.equal((resumed.session("native") as { messages: number }).messages, 2);
    } finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cold lookups read scoped records, reuse them until a correction, and fail closed on a corrupt dimension", async t => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-"));
  const key = randomBytes(32), runId = randomUUID();
  let store = storeFor(dir, key);
  try {
    const completedAt = "2026-10-19T12:00:00.000Z";
    t.mock.timers.enable({ apis: ["Date"], now: new Date(completedAt) });
    const ids = Array.from({ length: 40 }, (_, index) => `session-${String(index).padStart(2, "0")}`);
    const record = { ...step("p1"), completedAt, modelId: "unlisted", reportedCost: 1 };
    const correction = { ...record, reportedCost: 2 };
    let corrected = false;
    const manager = {
      list: () => { throw new Error("The tick must use the listing it was given"); },
      events: (id: string, after: number) => {
        const all = [record, ...(corrected && id === "session-00" ? [correction] : [])]
          .map((data, index) => ({ seq: index + 1, at: data.completedAt, type: "usage", data }));
        return { events: all.filter(event => event.seq > after), cursor: Math.max(after, all.length), more: false };
      },
    } as unknown as Manager;
    const rows = ids.map((id, index) => ({ id, provider: "opencode", projectId: `project-${index % 4}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      status: index === 0 ? "running" : "exited", team: { runId, memberId: `member-${index === 13 ? 12 : index}`,
        taskId: index >= 20 && index <= 22 ? "edit" : "other", revision: index === 22 ? 2 : 1, role: "implementer" },
      teamModelProfile: { id: "light", provider: "opencode" } }) as unknown as UsageSessionRow);
    const config = { stateDir: dir } as Config;
    const initial = new UsageService(config, key, manager, store);
    await initial.tick(rows);
    initial.recordBriefing("briefing-project", "briefing-session", completedAt, record);
    store.close();

    store = storeFor(dir, key);
    const observed = observeUsageReads(store);
    const usage = new UsageService(config, key, manager, store);
    const assertScope = (...sessionIds: string[]) => {
      assert.deepEqual(observed.sessions.splice(0).sort(), sessionIds);
      assert.deepEqual(observed.records.splice(0).sort(), sessionIds.map(id => [id, completedAt]));
      assert.deepEqual(observed.briefings, []);
    };
    assertScope();
    const session = usage.session("session-00");
    assert.ok(session.measured);
    assert.equal(session.cost, 1);
    assertScope("session-00");
    const member = usage.member(runId, "member-12");
    assert.ok(member.measured);
    assert.equal(member.messages, 2, "A member's usage covers every session it ran");
    assertScope("session-12", "session-13");
    assert.deepEqual(usage.taskUsage(runId, "edit", 1), { usd: 2, unpriced: 0, tokens: 48, attempts: 2, profiles: ["light"], coverage: "complete" });
    assertScope("session-20", "session-21");
    assert.equal(usage.sessions(["session-01", "session-02", "no-such-session"]).messages, 2);
    assertScope("session-01", "session-02");
    assert.deepEqual(usage.session("no-such-session"), { measured: false, coverage: "none" });
    assert.deepEqual(usage.member(runId, "no-such-member"), { measured: false, coverage: "none" });
    assert.deepEqual(usage.session("session-00"), session);
    assert.deepEqual(usage.member(runId, "member-12"), member);
    assertScope();

    const asked: string[] = [];
    usage.useResolvers({ goalOfRun: id => { asked.push(id); return { id: "goal-1", title: "Goal" }; }, runTitle: () => "Run", projectName: id => id, sessionTitle: () => undefined });
    assert.equal(usage.project("project-0")?.id, "project-0");
    assert.deepEqual(asked, [runId]);
    observed.records.length = 0;
    observed.briefings.length = 0;

    corrected = true;
    await usage.tick(rows);
    observed.sessions.length = 0;
    const updated = usage.session("session-00");
    assert.ok(updated.measured);
    assert.equal(updated.cost, 2);
    assert.equal(updated.messages, 1, "The correction replaces the existing record");
    assertScope("session-00");

    assert.equal(usage.session("session-01").measured, true);
    const projectRef = store.read(db => db.index("project", "briefing-project"));
    const raw = new DatabaseSync(evidenceDatabasePath(dir));
    try { assert.equal(raw.prepare("UPDATE usage_projects SET encrypted_project = ? WHERE project_ref IN (SELECT project_ref FROM usage_briefings)").run("not-sealed").changes, 1); }
    finally { raw.close(); }
    let writes = 0;
    const write = store.write.bind(store);
    store.write = (fn => { writes++; return write(fn); }) as typeof store.write;
    await usage.tick(rows);
    assert.equal(writes, 0, "This tick writes nothing, so no write drops the kept read");
    assert.equal(usage.session("session-01").measured, true, "Within the tick period the kept read still answers");
    t.mock.timers.tick(LEDGER_KEEP_MS);
    observed.projects.length = 0;
    assert.deepEqual(usage.session("session-01"), { measured: false, coverage: "none", unavailable: true });
    assert.deepEqual(usage.member(runId, "member-2"), { measured: false, coverage: "none", unavailable: true });
    for (const id of ids) assert.equal(usage.session(id).measured, false, id);
    const attempts = () => observed.projects.filter(ref => ref === projectRef).length;
    assert.equal(attempts(), 1, "An unreadable dimension has one authentication attempt per tick");
    t.mock.timers.tick(LEDGER_KEEP_MS);
    assert.deepEqual(usage.session("session-01"), { measured: false, coverage: "none", unavailable: true });
    assert.equal(attempts(), 2, "The service retries the authentication after one tick");
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a cold summary loads only its two UTC month windows and admits future spend as the clock advances", t => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-")), key = randomBytes(32);
  const store = storeFor(dir, key);
  try {
    const config = { stateDir: dir } as Config;
    const usage = new UsageService(config, key, {} as Manager, store);
    const before = "2026-08-31T23:59:59.999Z";
    const previousStart = "2026-09-01T00:00:00.000Z";
    const previousEnd = "2026-09-30T23:59:59.999Z";
    const currentStart = "2026-10-01T00:00:00.000Z";
    const now = "2026-10-03T12:00:00.000Z";
    const after = "2026-10-03T12:00:00.002Z";
    const nextBriefing = "2026-10-04T00:00:00.000Z";
    const nextRecord = "2026-10-05T00:00:00.000Z";
    const later = "2026-11-03T12:00:00.000Z";
    t.mock.timers.enable({ apis: ["Date"], now: new Date(now) });
    const record = (completedAt: string, reportedCost: number) => ({
      ...step(completedAt), completedAt, providerId: completedAt === before ? "historical" : "deepseek", modelId: "unlisted", reportedCost,
    });
    store.write(tx => {
      const header = { provider: "opencode" as const, projectId: "demo", createdAt: before, lastActiveAt: before };
      const state = { cursor: 1, seen: 1, refused: 0, exited: true };
      assert.ok(writeSession(tx, { ...header, sessionId: "daily" }, { ...state, coverage: "complete" }));
      assert.ok(writeSession(tx, { ...header, sessionId: "spanning" }, { ...state, coverage: "partial", reason: "drain-incomplete" }));
      for (const [at, usd] of [[before, 8], [previousStart, 1], [previousEnd, 2], [currentStart, 3], [now, 4], [after, 9], [nextRecord, 2]] as const) {
        assert.equal(writeRecord(tx, "daily", record(at, usd)), "inserted");
      }
      assert.equal(writeRecord(tx, "spanning", record(later, 10)), "inserted");
    });
    for (const [at, usd] of [[before, 8], [previousEnd, 6], [now, 5], [after, 9], [nextBriefing, 1]] as const) {
      usage.recordBriefing("demo", "briefing", at, record(at, usd));
    }

    const observed = observeUsageReads(store);
    const summary = usage.summary(new Date(now));
    assert.deepEqual(observed.records.sort(), [["daily", previousStart], ["daily", previousEnd], ["daily", currentStart], ["daily", now]]);
    assert.deepEqual(observed.briefings.sort(), [previousEnd, now]);
    assert.deepEqual(summary.month.spent, { usd: 12, unpriced: 0 });
    assert.deepEqual(summary.month.previous, { usd: 9, unpriced: 0 });
    assert.equal(summary.providers.opencode.spent?.messages, 3);
    assert.equal(summary.providers.opencode.spent?.cost, 12);
    assert.equal(summary.providers.opencode.previous?.messages, 3);
    assert.equal(summary.providers.opencode.previous?.cost, 9);
    assert.equal(summary.providers.opencode.partialSessions, 1, "A later record establishes that the partial session overlaps the current window");
    assert.equal(summary.month.partialSessions, 0, "The month activity count uses stored session activity");
    observed.records.length = 0;
    observed.briefings.length = 0;
    const daily = usage.daily({ days: 1, projectId: "demo", now: new Date(now) });
    assert.deepEqual(daily.accounts, ["deepseek", "historical"], "past accounts remain discoverable without loading their old steps");
    assert.deepEqual(daily.days, [{ date: "2026-10-03", usd: 27, byAccount: { deepseek: 27 } }]);
    assert.deepEqual(observed.records, [["daily", now], ["daily", after]]);
    assert.deepEqual(observed.briefings, [now, after]);
    observed.records.length = 0;
    observed.briefings.length = 0;
    t.mock.timers.tick(1);
    assert.equal(usage.summary().month.spent.usd, 12);
    assert.deepEqual(observed.records, [], "Advancing the cutoff over an empty interval keeps the loaded records");
    assert.deepEqual(observed.briefings, []);
    t.mock.timers.tick(1);
    assert.equal(usage.summary().month.spent.usd, 30, "Both events at the current millisecond are visible");
    assert.equal(usage.summary(new Date(nextBriefing)).month.spent.usd, 31);
    assert.equal(usage.summary(new Date(nextRecord)).month.spent.usd, 33);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an unreadable or misshapen ledger is discarded with a warning and the service starts empty", () => {
  const key = randomBytes(32);
  const warn = console.warn, warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    const manager = {} as Manager;
    const cases: ((file: string) => void)[] = [
      file => writeFileSync(file, "not a sealed ledger"),
      file => writeSealed(file, key, "usage", { rows: [], cursors: {}, sessions: {} }),
      file => writeSealed(file, key, "usage", { rows: {}, cursors: {} }),
    ];
    for (const write of cases) {
      const dir = mkdtempSync(join(tmpdir(), "inf-usage-"));
      try {
        write(join(dir, "usage.sealed"));
        const usage = new UsageService({ stateDir: dir } as Config, key, manager, storeFor(dir, key));
        assert.equal(usage.summary().providers.opencode.spent?.messages, 0);
        assert.deepEqual(usage.session("any"), { measured: false, coverage: "none" });
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    assert.equal(warnings.length, 3, "One warning for each discarded ledger");
  } finally { console.warn = warn; }
});

test("owner subscription plans persist sealed and override config only until reset", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-plans-")), key = randomBytes(32);
  const config = { stateDir: dir, usage: { accounts: {
    claude: { kind: "subscription", match: ["anthropic/*"], planUsd: 200 },
    codex: { kind: "subscription", match: ["openai/*"], planUsd: 30 },
    deepseek: { kind: "metered", match: ["deepseek/*"] },
  }, prices: {}, budgets: {} } } as Config;
  try {
    const usage = new UsageService(config, key, {} as Manager, storeFor(dir, key));
    const initial = usage.summary(new Date("2026-10-19T12:00:00Z"));
    assert.equal(initial.month.plansUsd, 230);
    assert.equal(initial.accounts.find(account => account.id === "claude")?.planSource, "config");
    assert.equal(usage.setPlan("deepseek", 5), "metered");
    assert.equal(usage.setPlan("missing", 5), "missing");
    assert.equal(usage.setPlan("claude", 12.34), "updated");
    assert.equal(config.usage!.accounts.claude.planUsd, 200, "the owner override does not mutate config");
    assert.equal(usage.summary().month.plansUsd, 42.34);
    assert.equal(usage.summary().accounts.find(account => account.id === "claude")?.planSource, "owner");
    const file = join(dir, "usage-plans.sealed"), raw = readFileSync(file, "utf8");
    assert.equal(raw.includes("12.34"), false, "the owner-entered amount is sealed at rest");
    assert.deepEqual(unseal(key, "usage-plans", raw), { claude: 12.34 });

    const restored = new UsageService(config, key, {} as Manager, storeFor(dir, key));
    assert.equal(restored.summary().month.plansUsd, 42.34, "the override survives an API restart");
    assert.equal(restored.setPlan("claude", null), "updated");
    assert.equal(restored.summary().month.plansUsd, 230, "null resets to the current configured default");
    assert.equal(restored.summary().accounts.find(account => account.id === "claude")?.planSource, "config");
    assert.deepEqual(unseal(key, "usage-plans", readFileSync(file, "utf8")), {});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unreadable owner plan file warns and falls back to configured plans", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-plans-")), key = randomBytes(32), file = join(dir, "usage-plans.sealed");
  const warn = console.warn, warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    const config = { stateDir: dir, usage: { accounts: { claude: { kind: "subscription", match: [], planUsd: 200 } }, prices: {}, budgets: {} } } as Config;
    writeFileSync(file, "not a sealed plan file");
    let usage = new UsageService(config, key, {} as Manager, storeFor(dir, key));
    assert.equal(usage.summary().month.plansUsd, 200);
    assert.equal(usage.summary().accounts[0].planSource, "config");
    writeSealed(file, key, "usage-plans", { claude: null });
    usage = new UsageService(config, key, {} as Manager, storeFor(dir, key));
    assert.equal(usage.summary().month.plansUsd, 200);
    assert.equal(usage.summary().accounts[0].planSource, "config");
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /Owner usage plans cannot be read/);
    assert.match(warnings[1], /Owner usage plans cannot be read/);
  } finally { console.warn = warn; rmSync(dir, { recursive: true, force: true }); }
});

test("the API starts and serves with unreadable usage and limit files", { timeout: 60000 }, async () => {
  const host = await startHost();
  try {
    await host.stopApi();
    writeFileSync(join(host.config.stateDir, "usage.sealed"), "not a sealed ledger");
    writeFileSync(join(host.config.stateDir, "provider-limits.sealed"), "not a sealed limits file");
    await host.start();
    const usage = await host.fetchApi("/usage");
    assert.equal(usage.status, 200);
    assert.equal((usage.body as UsageSummary).providers.opencode.spent?.messages, 0);
    assert.deepEqual((await host.fetchApi("/me")).body.providerLimits, []);
  } finally { await host.stop(); }
});

test("usage ledger prices OpenCode members, survives restart idempotently, and counts unmeasured sessions", { timeout: 120000 }, async () => {
  const lineup = structuredClone(mixedLineup);
  lineup.implementers = [
    lineup.implementers[0],
    { id: "deepseek-high", label: "DeepSeek implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "high", tier: "light", dataUse: "contributor" },
  ];
  const run = await fixture("usage", lineup, { usage: { prices: { "deepseek/deepseek-flash": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }, budgets: { opencode: { usd: 10, period: "month" } } } });
  try {
    const created = await run.host.fetchApi("/teams", "owner", run.create());
    const initial = (await run.host.fetchApi(`/teams/${created.body.id}`)).body;
    for (const task of initial.tasks) if (task.usage) assert.ok(task.usage.usd > 0 || task.usage.unpriced > 0 || task.usage.tokens > 0, "task usage appears only after recorded usage exists");
    const team = await run.settled(created.body.id);
    const usage = await waitFor(() => run.host.fetchApi("/usage").then(r => r.body as UsageSummary), (u: UsageSummary) => u.providers.opencode.spent?.messages === 4 && u.providers.claude.unmeasuredSessions >= 2, 20000);
    const view = (await run.host.fetchApi(`/teams/${created.body.id}`)).body;
    assert.equal(view.usage.byProfile["deepseek-high"].cost.toFixed(4), "0.0020");
    assert.equal(view.usage.byProvider.opencode.messages, 4);
    assert.equal(view.usage.total.cost.toFixed(4), "0.0022");
    assert.ok(view.usage.unmeasuredMembers >= 2, "Coordinator and reviewer are not measured");
    assert.equal(view.members.find((member: any) => member.role === "reviewer").usage, undefined);
    assert.equal(view.members.find((member: any) => member.modelProfile?.id === "deepseek-high").usage.messages, 2);
    const deepseekMember = team.members.find(member => member.modelProfile?.id === "deepseek-high")!, taskUsage = view.tasks.find((task: any) => task.id === deepseekMember.taskId)?.usage;
    assert.equal(taskUsage.attempts, team.members.filter(member => member.taskId === deepseekMember.taskId && member.revision === deepseekMember.revision).length);
    assert.equal(taskUsage.usd, 0.002);
    const model = (await run.host.fetchApi("/usage/models")).body.rows.find((row: any) => row.profileId === "deepseek-high");
    assert.equal(model.medianTokens, 1504);
    assert.equal(model.usdPerMTok, model.medianUsd / 1504 * 1_000_000);
    assert.equal(usage.providers.opencode.spent!.cost.toFixed(4), "0.0022");
    assert.deepEqual(usage.providers.opencode.spent!.pricing, { configured: 2, catalog: 2, provider: 0, unknown: 0 });
    assert.equal(usage.providers.opencode.budget?.usd, 10);
    assert.equal(usage.providers.opencode.period.start, usage.period.start, "A monthly budget shares the default month window");
    assert.ok(usage.providers.claude.unmeasuredSessions >= 2, "Active coordinator and reviewer sessions count in the current period");
    assert.equal(usage.providers.claude.measured, false);
    assert.equal(usage.providers.claude.spent, undefined);
    assert.ok(usage.providers.claude.unmeasuredSessions >= 2);
    const me = (await run.host.fetchApi("/me")).body;
    assert.equal(me.usage.enabled, true);
    assert.equal(me.usage.budgets.opencode.usd, 10);
    await run.host.stopApi();
    await run.host.start();
    const again = (await run.host.fetchApi("/usage")).body as UsageSummary;
    assert.equal(again.providers.opencode.spent!.messages, 4);
    await new Promise(resolve => setTimeout(resolve, 5000));
    const settled = (await run.host.fetchApi("/usage")).body as UsageSummary;
    assert.equal(settled.providers.opencode.spent!.messages, 4);
    assert.equal(settled.providers.opencode.spent!.cost.toFixed(4), "0.0022");
    const sessions = (await run.host.fetchApi("/sessions")).body.sessions;
    const deepseek = team.members.find(member => member.modelProfile?.id === "deepseek-high")!;
    assert.equal(sessions.find((s: any) => s.id === deepseek.sessionId).usage.cost.toFixed(4), "0.0020");
    const reviewer = team.members.find(member => member.role === "reviewer")!;
    assert.equal(sessions.find((s: any) => s.id === reviewer.sessionId).usage, undefined);
  } finally { await run.close(); }
});

test("team task usage follows the task's revision while run and project totals retain prior spend", { timeout: 120000 }, async () => {
  const lineup = structuredClone(mixedLineup);
  lineup.implementers = [
    lineup.implementers[0],
    { id: "deepseek-high", label: "DeepSeek implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "high", tier: "light", dataUse: "contributor" },
  ];
  const run = await fixture("usage", lineup, { usage: { prices: { "deepseek/deepseek-flash": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }, budgets: {} } });
  try {
    const created = await run.host.fetchApi("/teams", "owner", run.create());
    const first = await run.settled(created.body.id);
    assert.ok(first.tasks.every((task: any) => task.revision === 1 && task.reviewRounds === 0), "New tasks carry their creating revision and zero first-pass reviews");
    const steered = await run.host.fetchApi(`/teams/${first.id}/steer`, "owner", { requestId: randomUUID(), revision: first.revision, text: "Replan the same task IDs under the updated request." });
    assert.equal(steered.status, 200, JSON.stringify(steered.body));
    const second = await run.settled(first.id);
    assert.equal(second.revision, 2);
    for (const task of second.tasks) {
      const assigned = second.members.filter(member => member.taskId === task.id && member.revision === task.revision);
      assert.equal(task.revision, 2);
      assert.equal(task.usage?.attempts, assigned.length);
      assert.equal(task.usage?.usd, assigned.reduce((sum, member) => sum + (member.usage?.cost ?? 0), 0));
    }
    assert.ok(second.usage.total.cost > first.usage.total.cost, "Run totals retain the earlier revision's spend");
    const project = (await run.host.fetchApi("/usage/projects/rehearsal")).body;
    assert.equal(project.total.usd, second.usage.total.cost, "Project totals retain spend from both revisions");
    await run.host.stopApi();
    const file = join(run.host.config.stateDir, "teams", `${second.id}.sealed`);
    const key = readFileSync(run.host.config.keyFile);
    const stored = unseal<any>(key, `team:${second.id}`, readFileSync(file, "utf8"));
    for (const task of stored.run.tasks) delete task.revision;
    writeSealed(file, key, `team:${second.id}`, stored);
    await run.host.start();
    const restored = (await run.host.fetchApi(`/teams/${second.id}`)).body;
    assert.ok(restored.tasks.every((task: any) => task.revision === second.revision && task.usage?.attempts === 1), "Legacy tasks inherit the retained run revision and keep matching usage");
  } finally { await run.close(); }
});

test("one unreadable journal does not hide another measured session's usage", { timeout: 120000 }, async () => {
  const lineup = structuredClone(mixedLineup);
  lineup.implementers = [
    lineup.implementers[0],
    { id: "deepseek-high", label: "DeepSeek implementer", provider: "opencode", model: "deepseek/deepseek-flash", variant: "high", tier: "light", dataUse: "contributor" },
  ];
  const run = await fixture("usage", lineup, { usage: { prices: {}, budgets: {} } });
  try {
    const team = await run.settled((await run.host.fetchApi("/teams", "owner", run.create())).body.id);
    await waitFor(() => run.host.fetchApi("/usage").then(r => r.body as UsageSummary), (u: UsageSummary) => u.providers.opencode.spent?.messages === 4, 20000);
    await run.host.stopApi();
    const damaged = team.members.find(member => member.modelProfile?.id === "deepseek-high")!;
    const events = join(run.host.config.stateDir, "sessions", damaged.sessionId!, "events");
    for (const name of readdirSync(events)) writeFileSync(join(events, name), "not a sealed journal\n");
    const evidence = join(run.host.config.stateDir, "evidence", "evidence.sqlite3");
    for (const path of [evidence, `${evidence}-wal`, `${evidence}-shm`]) rmSync(path, { force: true });
    await run.host.start();
    const usage = await waitFor(() => run.host.fetchApi("/usage").then(r => r.body as UsageSummary), (u: UsageSummary) => u.providers.opencode.spent?.messages === 2, 20000);
    assert.equal(usage.providers.opencode.spent!.cost.toFixed(4), "0.0002");
  } finally { await run.close(); }
});

test("task usage separates same-id tasks by revision and preserves historical project spend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-")), key = randomBytes(32);
  try {
    const sessions = [
      { id: "revision-one", provider: "opencode", projectId: "demo", createdAt: "2026-10-18T00:00:00Z", status: "exited", team: { runId: "run-1", memberId: "member-one", taskId: "edit", role: "implementer", revision: 1 }, teamModelProfile: { id: "profile", provider: "opencode" } },
      { id: "revision-two", provider: "opencode", projectId: "demo", createdAt: "2026-10-19T00:00:00Z", status: "exited", team: { runId: "run-1", memberId: "member-two", taskId: "edit", role: "implementer", revision: 2 }, teamModelProfile: { id: "profile", provider: "opencode" } },
    ];
    const records = new Map([["revision-one", { ...step("one"), modelId: "unlisted-model", reportedCost: 1 }], ["revision-two", { ...step("two"), modelId: "unlisted-model", reportedCost: 2 }]]);
    const manager = { list: () => sessions, events: (id: string) => { const record = records.get(id)!; return { events: [{ seq: 1, at: record.completedAt, type: "usage", data: record }], cursor: 1, more: false }; } } as unknown as Manager;
    const usage = new UsageService({ stateDir: dir, usage: { prices: {}, budgets: {} } } as Config, key, manager, storeFor(dir, key));
    await usage.tick(sessions as unknown as UsageSessionRow[]);
    assert.deepEqual(usage.taskUsage("run-1", "edit", 2), { usd: 2, unpriced: 0, tokens: 24, attempts: 1, profiles: ["profile"], coverage: "complete" });
    assert.deepEqual(usage.taskUsage("run-1", "edit", 1), { usd: 1, unpriced: 0, tokens: 24, attempts: 1, profiles: ["profile"], coverage: "complete" });
    assert.equal(usage.project("demo")!.total.usd, 3, "Project totals preserve spend across revisions");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("projects disclose unmeasured sessions and briefings, including month counts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-")), key = randomBytes(32);
  try {
    const sessions = [{ id: "unmeasured", provider: "claude", projectId: "all-unmeasured", createdAt: "2026-10-19T00:00:00Z", status: "exited" }];
    const manager = { list: () => sessions, events: () => ({ events: [], cursor: 0, more: false }) } as unknown as Manager;
    const usage = new UsageService({ stateDir: dir, usage: { prices: {}, budgets: {} } } as Config, key, manager, storeFor(dir, key));
    await usage.tick(sessions as unknown as UsageSessionRow[]);
    usage.recordBriefing("all-unmeasured", "briefing", "2026-10-19T01:00:00Z", null);
    assert.deepEqual(usage.project("all-unmeasured", { now: new Date("2026-10-19T12:00:00Z") })!.total, { usd: 0, unpriced: 0 });
    assert.equal(usage.project("all-unmeasured", { now: new Date("2026-10-19T12:00:00Z") })!.unmeasured, 2);
    const listing = usage.projects({ now: new Date("2026-10-19T12:00:00Z") }).projects[0];
    assert.equal(listing.unmeasured, 2);
    assert.equal(listing.month.unmeasured, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("daily attribution honors IANA day boundaries; task and project rollups preserve unpriced steps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-usage-")), key = randomBytes(32);
  try {
    const sessions = [
      { id: "member-a", provider: "opencode", projectId: "demo", createdAt: "2026-10-18T23:30:00Z", status: "exited", team: { runId: "run-1", memberId: "member-a", taskId: "task-1", role: "implementer", revision: 1 }, teamModelProfile: { id: "profile-a", provider: "opencode" } },
      { id: "member-b", provider: "opencode", projectId: "demo", createdAt: "2026-10-18T23:30:00Z", status: "exited", team: { runId: "run-1", memberId: "member-b", taskId: "task-1", role: "implementer", revision: 1 }, teamModelProfile: { id: "profile-b", provider: "opencode" } },
      { id: "member-c", provider: "opencode", projectId: "demo", createdAt: "2026-10-18T23:30:00Z", status: "exited", team: { runId: "run-2", memberId: "member-c", taskId: "task-2", role: "implementer", revision: 1 }, teamModelProfile: { id: "profile-c", provider: "opencode" } },
      { id: "interactive", provider: "opencode", projectId: "demo", createdAt: "2026-10-18T23:30:00Z", status: "exited", runtime: { nativeUi: "opencode" } },
    ];
    const manager = { list: () => sessions, events: (id: string) => { const record = { ...step(`part-${id}`), modelId: id === "member-b" ? "unlisted" : "deepseek-flash", completedAt: "2026-10-18T23:30:00Z", reportedCost: 0 }; return { events: [{ seq: 1, at: record.completedAt, type: "usage", data: record }], cursor: 1, more: false }; } } as unknown as Manager;
    const usage = new UsageService({ stateDir: dir, usage: { prices: { "deepseek/deepseek-flash": { input: 1000, output: 1000 } }, budgets: {}, accounts: {
      deepseek: { kind: "metered", match: ["deepseek/*"] }, claude: { kind: "subscription", match: ["claude/*"], planUsd: 200 },
    } } } as Config, key, manager, storeFor(dir, key));
    usage.useResolvers({ goalOfRun: runId => runId === "run-1" ? { id: "goal-1", title: "Goal" } : undefined, runTitle: runId => runId, projectName: id => id, sessionTitle: id => id });
    await usage.tick(sessions as unknown as UsageSessionRow[]);
    usage.recordBriefing("demo", "session-brief", "2026-10-19T00:00:00Z", { providerId: "deepseek", modelId: "deepseek-flash", tokens: step("brief").tokens });
    assert.equal(usage.project("demo")!.briefings.total.usd, 0.024);
    const local = usage.daily({ days: 2, tz: "Asia/Seoul", now: new Date("2026-10-19T12:00:00Z") });
    assert.deepEqual(local.days.map(day => day.date), ["2026-10-18", "2026-10-19"]);
    assert.deepEqual(local.days.map(day => day.usd), [0, 0.096]);
    const utc = usage.daily({ days: 2, tz: "UTC", now: new Date("2026-10-19T12:00:00Z") });
    assert.deepEqual(utc.days.map(day => day.date), ["2026-10-18", "2026-10-19"]);
    assert.deepEqual(utc.days.map(day => day.usd), [0.072, 0.024]);
    assert.equal(usage.taskUsage("run-1", "task-1", 1)?.attempts, 2);
    assert.equal(usage.taskUsage("run-1", "task-1", 1)?.tokens, 48);
    assert.equal(usage.taskUsage("run-1", "task-1", 1)?.unpriced, 1);
    assert.equal(usage.taskUsage("run-1", "task-1", 1)?.usd, 0.024);
    assert.deepEqual(usage.daily({ days: 3, tz: "UTC", now: new Date("2026-10-19T12:00:00Z") }).days.map(day => day.usd), [0, 0.072, 0.024]);
    const project = usage.project("demo", { tz: "UTC", now: new Date("2026-10-19T12:00:00Z") })!;
    assert.equal(project.total.unpriced, 1);
    assert.equal(project.total.usd, 0.096);
    assert.equal(project.byKind.goals, 0.024);
    assert.equal(project.byKind.teams, 0.024);
    assert.equal(project.byKind.sessions, 0.024);
    assert.equal(project.byKind.briefings, 0.024);
    usage.recordBriefing("demo", "session-brief-unmeasured", "2026-10-19T00:00:00Z", null);
    const withBriefing = usage.project("demo")!;
    assert.deepEqual(withBriefing.briefings, { total: { usd: 0.024, unpriced: 0 }, runs: 2, unmeasured: 1 });
    const summary = usage.summary(new Date("2026-10-19T12:00:00Z"));
    assert.equal(summary.providers.opencode.spent?.cost, 0.096);
    assert.equal(summary.providers.opencode.unmeasuredSessions, 1);
    assert.equal(summary.month.unmeasuredSessions, 1);
    assert.equal(summary.month.plansUsd, 200);
    assert.equal(summary.accounts.find(account => account.id === "deepseek")?.month?.usd, 0.096);
    assert.equal(summary.accounts.find(account => account.id === "deepseek")?.balance, null);
    assert.throws(() => usage.daily({ days: 1, tz: "Not/AZone" }), RangeError);
    assert.throws(() => usage.projects({ tz: "Not/AZone" }), RangeError);
    assert.throws(() => usage.project("missing", { tz: "Not/AZone" }), RangeError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
