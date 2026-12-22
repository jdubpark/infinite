import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { configurationModule } from "../packages/host/src/configuration-store.js";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { outcomeProjector } from "../packages/host/src/outcome-projector.js";
import { outcomeModule, readMemberResult, readOutcome, readSummary, selectRoutingEvidence, selectScoutEvidence } from "../packages/host/src/outcome-store.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import { allEvents, openStore } from "./fixtures/team-event-store.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

const identity = { provider: "claude", model: "m-1", effort: null };
const at = "2026-11-13T12:00:00.000Z";
const runId = "run-1";
function event(kind: string, data: Record<string, unknown>, memberId?: string, revision = 1) {
  return {
    runId, revision, at, kind, key: [kind, memberId, revision].join(":"), data: { v: 1, ...data },
    ...(memberId ? { memberId, taskId: memberId } : {}),
  };
}
const started = (id: string, role = "implementer", revision = 1) => event("member.started", { role, ...identity }, id, revision);
const stopped = (id: string, role = "implementer", revision = 1) => event("member.stopped", { role, reason: "stall" }, id, revision);

test("the version 7 cursor keeps its loss count and advances through the first live search", () => {
  const f = schedulerFixture();
  let store = openStore(f, f.key);
  try {
    store.register(configurationModule());
    store.register({ ...outcomeModule(), version: 7 });
    const old = new EventOutbox(store);
    const original = outcomeProjector(store);
    old.registerProjector({ ...original, kinds: original.kinds.filter(kind => !/^(search|relay)\./.test(kind)) });
    assert.ok(old.flush([event("run.created", { projectId: "example" }), started("member"), stopped("member")]).stored);
    store.write(tx => tx.run("UPDATE projector_cursors SET lost=2 WHERE name='outcomes'"));
    store.close();
    store = openStore(f, f.key);
    const next = new EventOutbox(store);
    store.register(configurationModule());
    store.register(outcomeModule());
    next.registerProjector(outcomeProjector(store));
    const cursor = () => store.read(db => db.get("SELECT seq,lost FROM projector_cursors WHERE name='outcomes'"));
    assert.deepEqual({ ...cursor() }, { seq: 3, lost: 2 });
    assert.ok(next.flush([event("search.started", { searchId: "s", mode: "live", armedAt: at }, "member")]).stored);
    assert.deepEqual(next.advance().blocked, []);
    assert.deepEqual({ ...cursor() }, { seq: 4, lost: 2 });
    assert.equal(store.read(db => readOutcome(db, "run-1:member"))?.source, "search");
  } finally { store.close(); f.close(); }
});

test("measure and terminal searches before arming retain ordinary attribution in either delivery order", () => {
  const f = schedulerFixture();
  const store = openStore(f, f.key);
  try {
    store.register(configurationModule());
    store.register(outcomeModule());
    const events = new EventOutbox(store);
    events.registerProjector(outcomeProjector(store));
    events.flush([event("run.created", { projectId: "example" })]);
    for (const id of ["measure", "early", "late", "hold", "late-hold"]) {
      const data = { searchId: id, mode: id === "measure" ? "measure" : "live" };
      const admission = event("search.admitted", data, id);
      const end = id.endsWith("hold")
        ? event("search.resolved", { ...data, state: "exhausted", reason: "hold" }, id)
        : event(id === "measure" ? "search.measured" : "search.abandoned", { ...data, reason: "base-pass" }, id);
      assert.deepEqual(events.flush([started(id), ...(id.startsWith("late") ? [end, admission] : [admission, end]), stopped(id)]),
        { stored: true, refused: 0 });
      const row = store.read(db => readOutcome(db, `run-1:${id}`));
      assert.deepEqual([row?.source, row?.experimentRef], ["production", null]);
    }
    assert.equal(store.read(db => selectRoutingEvidence(db, identity, "start", at)).length, 5);
  } finally { store.close(); f.close(); }
});

test("a clean handoff marks the whole run across revisions and excludes scouts from routing", () => {
  const f = schedulerFixture();
  const store = openStore(f, f.key);
  try {
    store.register(configurationModule());
    store.register(outcomeModule());
    const events = new EventOutbox(store);
    events.registerProjector(outcomeProjector(store));
    events.flush([event("run.created", { projectId: "example", purpose: "work", relayApplied: true }), started("m"), stopped("m")]);
    assert.deepEqual(store.read(db => selectRoutingEvidence(db, identity, "start", at)), []);
    events.flush([event("relay.applied", {}), started("s", "scout", 2), stopped("s", "scout", 2), started("r", "reviewer", 2)]);
    store.read(db => {
      assert.equal(readSummary(db, runId)?.source, "relay");
      assert.equal(readMemberResult(db, "run-1:r")?.source, "relay");
      for (const member of ["m", "s"]) {
        const row = readOutcome(db, `run-1:${member}`);
        assert.deepEqual([row?.source, row?.experimentRef], ["relay", runId]);
      }
      assert.deepEqual(selectScoutEvidence(db, identity, at), []);
    });
  } finally { store.close(); f.close(); }
});

test("restart reconstructs lost search receipts before pending terminal outcomes and deduplicates each member", () => {
  const f = schedulerFixture();
  const store = openStore(f, f.key);
  try {
    const { id: runId, baseCommit, createdAt: at } = f.run;
    const taskId = "a";
    const members = ["primary", "other", "winner"].map((memberId, i) => ({
      ...f.run.members[0]!, role: "implementer" as const, taskId, memberId, sessionId: randomUUID(),
      status: "reported" as const, report: { kind: "result" as const, summary: `Result ${i}` },
    }));
    const run: TeamRun = {
      ...f.run, status: "paused", members, searches: [{
        id: "search", mode: "live", start: "together", state: "resolved", decisionKey: taskId,
        criterionId: "check", command: "private-command", baseCommit, widened: true, armedAt: at,
        base: { result: "fail-check", ms: 10, at }, class: "rescued", winner: "winner",
        contestants: members.map(({ memberId }, index) => ({
          memberId, profileId: memberId, resultAt: at, commit: baseCommit, tree: "b".repeat(40), captured: index + 1,
          ...(index === 1 ? {} : { gate: { result: index === 0 ? "fail-check" as const : "pass" as const, ms: 12, at } }),
        })),
      }],
    };
    const terminal = { key: "integrated", kind: "task.integrated", at, taskId, runId, revision: 1, memberId: "winner", data: { v: 1, commit: baseCommit } };
    f.writeTeam({ run, outbox: [terminal] });
    store.register(configurationModule());
    store.register(outcomeModule());
    const events = new EventOutbox(store);
    events.registerProjector(outcomeProjector(store));
    f.openTeam({ events });
    f.openTeam({ events });
    const saved = allEvents(store, runId);
    const ids = (kind: string) => saved.filter(item => item.kind === kind).map(item => item.memberId).sort();
    assert.deepEqual(ids("search.admitted"), ["primary"]);
    assert.deepEqual(ids("search.started"), ["primary"]);
    assert.deepEqual(ids("search.widened"), ["other", "winner"]);
    assert.deepEqual(ids("search.captured"), ["other", "primary", "winner"]);
    assert.deepEqual(ids("search.gated"), ["primary", "winner"]);
    assert.deepEqual(ids("search.resolved"), ["primary"]);
    assert.ok(saved.find(item => item.kind === "search.started")!.seq < saved.find(item => item.key === terminal.key)!.seq);
    assert.doesNotMatch(JSON.stringify(saved), /private-command/);
    store.read(db => {
      const row = (id: string) => readOutcome(db, `${runId}:${id}`);
      assert.equal(row("primary")?.disposition, "gate-failed");
      assert.equal(row("other")?.disposition, "not-chosen");
      assert.equal(row("other")?.exclusion, "search");
      assert.equal(row("winner")?.disposition, "integrated");
      assert.equal(row("winner")?.source, "search");
    });
  } finally { store.close(); f.close(); }
});
