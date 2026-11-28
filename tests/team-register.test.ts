import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalJson } from "../packages/host/src/evidence/crypto.js";
import type { MemberPostRecord } from "../packages/host/src/evidence/blackboard.js";
import type { BlobReader, PinLookup, StreamRead } from "../packages/host/src/git-stream.js";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { GoalRecordPort } from "../packages/host/src/objective-intent.js";
import { goalRecord, REGISTER_OPS } from "../packages/host/src/objective-record.js";
import type { ObjectiveState } from "../packages/host/src/objective-record.js";
import { pinDigest, splitPinPaths } from "../packages/host/src/pin-result.js";
import type { PinResult } from "../packages/host/src/pin-result.js";
import { sealRecord } from "../packages/host/src/objective-write.js";
import { promotedSeal } from "./objective-v2-fixture.js";
import type { Assumption, Criterion, ObjectiveRecord } from "../packages/host/src/objective-types.js";
import { REGISTER_EVENTS, TeamRegister } from "../packages/host/src/team-register.js";
import type { RegisterHolder, RegisterHost } from "../packages/host/src/team-register.js";
import type { TeamCheck, TeamCommand, TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { ProductGoal } from "../packages/host/src/goal-types.js";

const HEAD = "1".repeat(40);
const OTHER = "2".repeat(40);
const AT = "2026-11-18T00:00:00.000Z";
const GOAL_ID = "6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6";
const RUN = "run-1";
const ENTRIES = "research/entries.json";
const RANK: TeamCommand = { command: "npm", args: ["run", "rank-verify"] };
const TESTS: TeamCommand = { command: "npm", args: ["test"] };
const CONFIGURED = [RANK, TESTS];
const MEMBER = { memberId: "m1", role: "reviewer" } as unknown as TeamMember;

type Ev = { runId: string; text: string };

class Port implements GoalRecordPort {
  records = new Map<string, ObjectiveRecord>();
  unavailable = false;
  failWrites = false;
  read(goalId: string): ObjectiveState {
    if (this.unavailable) return { kind: "unavailable", reason: "record-invalid" };
    const record = this.records.get(goalId);
    return record ? { kind: "ready", record } : { kind: "absent" };
  }
  write(goalId: string, expected: number, next: ObjectiveRecord): void {
    if (this.failWrites) throw new Error("disk full");
    if (this.records.get(goalId)?.version !== expected) throw new Error("version stale");
    this.records.set(goalId, next);
  }
}

class Reader implements BlobReader {
  calls: string[] = [];
  files = new Map<string, StreamRead>();
  stallFirst = 0;
  stalls = 0;
  onRead?: () => void;
  async read(_cwd: string, commit: string, path: string): Promise<StreamRead> {
    const key = `${commit}:${path}`;
    this.calls.push(key);
    if (this.calls.length <= this.stallFirst) this.stalls += 1;
    this.onRead?.();
    await Promise.resolve();
    return this.files.get(key) ?? { state: "failed" };
  }
  pins = new Map<string, PinLookup>();
  pinCalls: string[] = [];
  onPin?: (path: string) => void;
  async pin(_cwd: string, commit: string, path: string): Promise<PinLookup> {
    this.pinCalls.push(`${commit}:${path}`);
    this.onPin?.(path);
    await Promise.resolve();
    return this.pins.get(path) ?? { state: "missing" };
  }
  stalled(): number {
    return this.stalls;
  }
}

type World = { noWorkspace?: true; holders: Map<string, RegisterHolder>; events: Ev[]; saves: RegisterHolder[]; clock: { ms: number }; port: Port; reader: Reader; register: TeamRegister };

function makeRegister(w: World): TeamRegister {
  const host: RegisterHost = {
    holder: id => w.holders.get(id),
    configured: () => CONFIGURED,
    workspace: () => (w.noWorkspace ? undefined : "integration-checkout"),
    enqueue: (_runId, work) => {
      const next = chain.then(() => work());
      chain = next.catch(() => undefined);
      return next;
    },
    save: holder => { w.saves.push(holder); },
    event: (holder, text) => { w.events.push({ runId: holder.run.id, text }); },
    prefix: () => undefined,
    now: () => new Date(w.clock.ms).toISOString(),
  };
  let chain: Promise<void> = Promise.resolve();
  const register = new TeamRegister(host, w.reader);
  register.goals = w.port;
  return register;
}

function world(port = new Port(), reader = new Reader()): World {
  const w: World = { holders: new Map(), events: [], saves: [], clock: { ms: Date.parse(AT) }, port, reader, register: undefined as unknown as TeamRegister };
  w.register = makeRegister(w);
  return w;
}

function goalFixture(): ProductGoal {
  return {
    id: GOAL_ID,
    objective: "Find ranked sources for the research brief.",
    successCriteria: "A ranked shortlist with reasons and sources",
    nonGoals: ["no paid sources"],
    allowedPaths: ["research"],
    evidence: ["notes.md"],
    steering: [],
  } as unknown as ProductGoal;
}

function baseRecord(assumptions: Assumption[] = [], criteria: Criterion[] = []): ObjectiveRecord {
  const created = goalRecord(goalFixture(), AT, "created");
  if (typeof created === "string") throw new Error(`the fixture record is ${created}`);
  const changes = { assumptions, criteria: [...created.criteria, ...criteria] };
  return criteria.some(item => item.pinned !== undefined) ? promotedSeal(created, changes) : sealRecord(created, changes, []);
}

function artifactAssumption(id: string, path: string, min: number): Assumption {
  return {
    id, statement: `Assumption ${id}`, status: "assumed", origin: "intent-check", criticality: "plan",
    refutedBy: "Too few entries", test: { kind: "artifact", path, count: "/entries", threshold: { kind: "count", min } },
    evidence: [], proposals: [],
  };
}

function commandAssumption(id: string, refutesOn: "fail" | "pass"): Assumption {
  return {
    id, statement: `Assumption ${id}`, status: "assumed", origin: "intent-check", criticality: "plan",
    refutedBy: "The check fails", test: { kind: "command", command: commandDigest(RANK), refutesOn }, evidence: [], proposals: [],
  };
}

function check(status: TeamCheck["status"], revision: number, headCommit = HEAD): TeamCheck {
  return { command: RANK, status, startedAt: AT, output: "", revision, headCommit, round: 1 };
}

function runOf(parts: Record<string, unknown> = {}): TeamRun {
  return {
    id: RUN, goal: { id: GOAL_ID }, status: "ready-for-review", revision: 1, headCommit: HEAD,
    review: { verdict: "approved", summary: "Approved.", revision: 1 }, checks: [check("failed", 1)], register: "on", members: [],
    ...parts,
  } as unknown as TeamRun;
}

function holderOf(w: World, run: TeamRun, record: ObjectiveRecord): RegisterHolder {
  w.port.records.set(GOAL_ID, record);
  const holder: RegisterHolder = { run, checkHead: HEAD };
  w.holders.set(run.id, holder);
  return holder;
}

function json(value: unknown): StreamRead {
  return { state: "read", bytes: Buffer.from(JSON.stringify(value)) };
}

function digestOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(value)))).digest("hex");
}

function firstDiff(left: ObjectiveRecord, right: ObjectiveRecord): string {
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  return keys.find(key => canonicalJson((left as unknown as Record<string, unknown>)[key] ?? null) !== canonicalJson((right as unknown as Record<string, unknown>)[key] ?? null)) ?? "none";
}

test("a settled revision gets one pass", async () => {
  const w = world();
  const record = baseRecord([artifactAssumption("a2", ENTRIES, 2), commandAssumption("a4", "fail")]);
  const holder = holderOf(w, runOf(), record);
  w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [{ id: "e1" }] }));

  w.register.mark(holder);
  assert.equal(holder.register?.pass?.kind, "reviewed", "a settled revision on the reviewed head is a reviewed pass");
  assert.equal(holder.register?.pass?.state, "pending", "the mark leaves one pending pass");
  assert.equal(w.register.pending(RUN), true, "the pass is pending before the tick");

  w.register.drain();
  await w.register.idle();
  assert.deepEqual(w.reader.calls, [`${HEAD}:${ENTRIES}`], "each planned blob is read once: the command test reads nothing");
  const pass = holder.register?.pass;
  assert.equal(pass?.state, "done", "the pass ends done");
  assert.equal(pass?.wrote, 2, "the apply writes the record one version up");
  assert.equal(pass?.receipts?.length, 2, "one receipt per subject");
  assert.equal(w.port.records.get(GOAL_ID)?.version, 2, "the goal record is at version 2");
  assert.equal(w.events.length, 1, "a finished pass adds one event");
  assert.equal(w.events[0]?.text, REGISTER_EVENTS.recorded(1, { pass: 0, fail: 2, unknown: 0, changed: 2 }), "the event carries counts only");

  const first = holder.register?.pass;
  holder.run.status = "merged";
  w.register.mark(holder);
  w.register.drain();
  await w.register.idle();
  assert.equal(holder.register?.pass, first, "a second mark at merged adds no pass");
  assert.equal(w.reader.calls.length, 1, "no second read");
  assert.equal(w.port.records.get(GOAL_ID)?.version, 2, "no second write");

  holder.run.status = "blocked";
  holder.run.revision = 2;
  holder.run.checks.push(check("failed", 2));
  holder.run.review = undefined;
  holder.checkHead = undefined;
  w.register.mark(holder);
  assert.equal(holder.register?.pass?.kind, "check", "a blocked revision with checks is a check pass");
  w.register.drain();
  await w.register.idle();
  assert.equal(holder.register?.pass?.state, "done", "the check pass ends done");
  assert.equal(w.reader.calls.length, 1, "a check pass reads nothing");

  holder.run.status = "ready-for-review";
  holder.run.review = { verdict: "approved", summary: "Approved.", revision: 2 };
  holder.checkHead = HEAD;
  w.register.mark(holder);
  assert.equal(holder.register?.pass?.kind, "reviewed", "a reviewed pass follows a check pass of the same revision");
  w.register.drain();
  await w.register.idle();
  assert.equal(holder.register?.pass?.state, "done", "the reviewed pass ends done");

  const plain = runOf({ id: "run-plain", register: undefined });
  const plainHolder: RegisterHolder = { run: plain, checkHead: HEAD };
  w.register.mark(plainHolder);
  assert.equal(plainHolder.register?.pass, undefined, "an unpinned run gets no pass");

  const busyHolder: RegisterHolder = { run: runOf({ id: "run-busy", status: "implementing" }), checkHead: HEAD };
  w.register.mark(busyHolder);
  assert.equal(busyHolder.register?.pass, undefined, "a run that has not settled gets no pass");
  const unchecked = runOf({ id: "run-unchecked", revision: 2, review: { verdict: "approved", summary: "Approved.", revision: 2 } });
  const uncheckedHolder: RegisterHolder = { run: unchecked, checkHead: HEAD };
  w.register.mark(uncheckedHolder);
  assert.equal(uncheckedHolder.register?.pass, undefined, "a revision without a check at that revision gets no pass");
});

test("a pass never outlives its run or its revision", async () => {
  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a2", ENTRIES, 2)]));
    w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [] }));
    w.reader.onRead = () => { w.holders.delete(RUN); };
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(w.port.records.get(GOAL_ID)?.version, 1, "a removed run's record is unchanged");
    assert.equal(w.events.length, 0, "a removed run adds no event");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a2", ENTRIES, 2)]));
    w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [] }));
    w.reader.onRead = () => {
      if (w.reader.calls.length !== 1) return;
      holder.run.revision = 2;
      holder.run.checks.push(check("failed", 2));
      holder.run.review = { verdict: "approved", summary: "Approved.", revision: 2 };
      w.register.mark(holder);
    };
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(w.reader.calls.length, 2, "the revision 2 pass reads again");
    assert.equal(holder.register?.pass?.revision, 2, "the pass left at the end is revision 2's");
    const tested = w.port.records.get(GOAL_ID)?.log.filter(entry => entry.op === REGISTER_OPS.tested) ?? [];
    assert.equal(tested.length > 0 && tested.every(entry => (entry.after as { inline: { revision: number } }).inline.revision === 2), true,
      "every test.recorded entry is revision 2's");
    assert.equal(w.port.records.get(GOAL_ID)?.version, 2, "one write, from revision 2's pass");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a2", ENTRIES, 2)]));
    w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [] }));
    w.reader.files.set(`${OTHER}:${ENTRIES}`, json({ entries: [] }));
    w.register.mark(holder);
    Object.assign(holder.run, { revision: 2, headCommit: OTHER, review: { verdict: "approved", summary: "Approved.", revision: 2 } });
    holder.run.checks.push(check("failed", 2, OTHER));
    holder.checkHead = OTHER;
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.deepEqual(w.reader.calls, [`${OTHER}:${ENTRIES}`], "only the newer pass reads, once");
    assert.equal(w.port.records.get(GOAL_ID)?.version, 2, "one write, from the newer pass");
    assert.equal(w.events.length, 1, "one event");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a1", "p1.json", 1), artifactAssumption("a2", ENTRIES, 2)]));
    w.reader.onRead = () => { w.register.close(); };
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(w.reader.calls.length, 1, "no read starts after close");
    assert.equal(w.port.records.get(GOAL_ID)?.version, 1, "a closed register writes nothing");
    assert.equal(w.events.length, 0, "a closed register adds no event");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a2", ENTRIES, 2)]));
    w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [{ id: "e1" }, { id: "e2" }] }));
    w.reader.files.set(`${OTHER}:${ENTRIES}`, json({ entries: [] }));
    w.register.mark(holder);
    Object.assign(holder.run, { status: "running", revision: 2, headCommit: OTHER });
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.deepEqual(w.reader.calls, [`${HEAD}:${ENTRIES}`], "the pass reads at its marked commit, not the run's new head");
    assert.deepEqual(holder.register?.pass?.receipts?.map(receipt => [receipt.commit, receipt.outcome]), [[HEAD, "pass"]],
      "the receipt is a fact about the marked commit");
  }

  for (const when of ["queued", "reading"] as const) {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a2", ENTRIES, 2)]));
    w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [] }));
    const copyBack = () => {
      const next = structuredClone(holder);
      Object.assign(next.run, { status: "planning", revision: 2 });
      Object.assign(holder, next);
    };
    if (when === "reading") w.reader.onRead = copyBack;
    w.register.mark(holder);
    if (when === "queued") copyBack();
    w.register.drain();
    await w.register.idle();
    assert.equal(w.register.pending(RUN), false, `${when}: the copied pass is not left pending`);
    assert.equal(holder.register?.pass?.state, "done", when);
    assert.equal(w.port.records.get(GOAL_ID)?.version, 2, `${when}: one write, from the pass marked before the copy`);
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a2", ENTRIES, 2), commandAssumption("a4", "fail")]));
    w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [] }));
    w.port.failWrites = true;
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(holder.register?.pass?.skipped, "write-failed", "a failed write is a skip");
    assert.equal(holder.register?.pass?.receipts?.length, 2, "the receipts are kept");
    assert.deepEqual(w.events.map(event => event.text), [REGISTER_EVENTS.skipped["write-failed"]], "one skip event");
    assert.equal(w.port.records.get(GOAL_ID)?.version, 1, "the record is unchanged");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a2", ENTRIES, 2)]));
    w.port.unavailable = true;
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(holder.register?.pass?.skipped, "record-unavailable", "an unreadable record is a skip");
    assert.deepEqual(w.events.map(event => event.text), [REGISTER_EVENTS.skipped["record-unavailable"]], "one skip event");
  }

  {
    const w = world();
    const record = baseRecord([commandAssumption("a4", "fail")]);
    const full = sealRecord({ ...record, log: Array.from({ length: 380 }, (_, index) => ({ ...record.log[0]!, seq: index + 1 })) }, {}, []);
    const holder = holderOf(w, runOf(), full);
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(holder.register?.pass?.skipped, "log-full", "a full log is a skip");
    assert.equal(holder.register?.pass?.receipts?.length, 1, "the receipts are kept");
    assert.deepEqual(w.events.map(event => event.text), [REGISTER_EVENTS.skipped["log-full"]], "one skip event");
  }
});

test("stalled reads stop the pass from reading", async () => {
  const paths = [1, 2, 3, 4, 5].map(index => `p${index}.json`);
  const assumptions = paths.map((path, index) => artifactAssumption(`a${index + 1}`, path, 1));

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord(assumptions));
    w.reader.stallFirst = 4;
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(w.reader.calls.length, 4, "the fifth read does not start while four reads are stalled");
    const fifth = holder.register?.pass?.receipts?.find(receipt => receipt.id === "a5");
    assert.deepEqual(fifth?.detail, { kind: "artifact", read: "not-run", problem: "stalled" }, "the unplanned read is not-run");
    assert.equal(fifth?.outcome, "unknown", "a read that did not run is unknown");
    assert.equal(holder.register?.pass?.state, "done", "the pass still ends done");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord(assumptions));
    w.reader.onRead = () => { if (w.reader.calls.length === 1) w.clock.ms += 121_000; };
    w.register.mark(holder);
    w.register.drain();
    await w.register.idle();
    assert.equal(w.reader.calls.length, 1, "no read starts past the deadline");
    const second = holder.register?.pass?.receipts?.find(receipt => receipt.id === "a2");
    assert.deepEqual(second?.detail, { kind: "artifact", read: "not-run", problem: "deadline" }, "the rest are not-run at the deadline");
  }
});

test("proposals follow the pin and the record", async () => {
  const stance = (requestId: string): MemberPostRecord => ({
    seq: 1, at: AT,
    envelope: { op: "post", runId: RUN, memberId: "m1", revision: 1, requestId, entry: { kind: "finding", summary: "Supports a1.", paths: [], body: { items: [], assumption: { id: "a1", stance: "supports" } } } },
  } as unknown as MemberPostRecord);
  const proposal = (requestId: string, statement: string): MemberPostRecord => ({
    seq: 2, at: AT,
    envelope: {
      op: "post", runId: RUN, memberId: "m1", revision: 1, requestId,
      entry: { kind: "finding", summary: "Proposes a test.", paths: [], body: { items: [], assumption: {
        propose: { statement, refutedBy: "The check fails", test: { kind: "command", run: RANK, refutesOn: "fail" }, criticality: "plan" },
      } } },
    },
  } as unknown as MemberPostRecord);
  const ids = ["6f1c2a3e-8b4d-4c5e-9f60-718293a4b501", "6f1c2a3e-8b4d-4c5e-9f60-718293a4b502", "6f1c2a3e-8b4d-4c5e-9f60-718293a4b503"];

  {
    const w = world();
    const holder = holderOf(w, runOf({ register: undefined }), baseRecord([artifactAssumption("a1", ENTRIES, 1)]));
    w.register.propose(RUN, MEMBER, [stance(ids[0]!), proposal(ids[1]!, "The entry count is at least 40.")]);
    assert.equal(w.port.records.get(GOAL_ID)?.version, 1, "an unpinned run's record is unchanged");
    assert.equal(holder.register, undefined, "an unpinned run counts no drop");
    assert.equal(w.events.length, 0, "an unpinned run adds no event");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a1", ENTRIES, 1)]));
    const posts = [stance(ids[0]!), proposal(ids[1]!, "The entry count is at least 40.")];
    w.register.propose(RUN, MEMBER, posts);
    const once = w.port.records.get(GOAL_ID);
    assert.equal(once?.version, 2, "the page writes one version");
    assert.equal(once?.assumptions.find(item => item.id === "a1")?.proposals.length, 1, "the stance attaches to a1");
    const added = once?.assumptions.find(item => item.id === "a2");
    assert.equal(added?.origin, "member", "the proposal is a member assumption");
    assert.equal(added?.status, "unchecked", "a member proposal is unchecked");
    w.register.propose(RUN, MEMBER, posts);
    assert.equal(w.port.records.get(GOAL_ID)?.version, 2, "the same posts apply once");
    assert.equal(w.port.records.get(GOAL_ID)?.assumptions.find(item => item.id === "a1")?.proposals.length, 1, "no second stance");
    assert.equal(holder.register?.drops, undefined, "accepted proposals drop nothing");
  }

  {
    const w = world();
    const holder = holderOf(w, runOf(), baseRecord([artifactAssumption("a1", ENTRIES, 1)]));
    w.port.unavailable = true;
    w.register.propose(RUN, MEMBER, [proposal(ids[2]!, "The entry count is at least 40.")]);
    assert.equal(holder.register?.drops?.["record-unavailable"], 1, "the proposal is counted under record-unavailable");
    assert.equal(w.events.filter(event => event.text === REGISTER_EVENTS.proposalsDropped).length, 1, "one drop event");
    w.register.propose(RUN, MEMBER, [proposal(ids[2]!, "The entry count is at least 40.")]);
    assert.equal(holder.register?.drops?.["record-unavailable"], 2, "a second drop is counted");
    assert.equal(w.events.filter(event => event.text === REGISTER_EVENTS.proposalsDropped).length, 1, "a second drop adds no second event");
  }
});

const SEEDS = 100;
const STEPS = 30;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

type Step =
  | { op: "set"; status: "working" | "ready-for-review" | "merged" | "blocked"; advance: 0 | 1; head: string; reviewed: boolean; result: "passed" | "failed" }
  | { op: "drain" }
  | { op: "drain-restart" }
  | { op: "restart" }
  | { op: "propose"; stance: boolean; target: number; statement: number };

function stepsOf(seed: number): Step[] {
  const random = mulberry32(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const steps: Step[] = [];
  for (let index = 0; index < STEPS; index += 1) {
    const roll = random();
    if (roll < 0.35) {
      steps.push({
        op: "set", status: pick(["working", "ready-for-review", "merged", "blocked"] as const), advance: random() < 0.4 ? 1 : 0,
        head: random() < 0.8 ? HEAD : OTHER, reviewed: random() < 0.6, result: random() < 0.5 ? "passed" : "failed",
      });
    } else if (roll < 0.6) {
      steps.push({ op: "drain" });
    } else if (roll < 0.7) {
      steps.push({ op: "drain-restart" });
    } else if (roll < 0.8) {
      steps.push({ op: "restart" });
    } else {
      steps.push({ op: "propose", stance: random() < 0.4, target: Math.floor(random() * 4), statement: Math.floor(random() * 3) });
    }
  }
  return steps;
}

async function execute(seed: number, steps: readonly Step[], restarts: boolean): Promise<{ w: World }> {
  const w = world();
  const base = baseRecord([artifactAssumption("a1", ENTRIES, 1), commandAssumption("a2", "fail")]);
  w.port.records.set(GOAL_ID, base);
  w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [{ id: "e1" }, { id: "e2" }] }));
  w.reader.files.set(`${OTHER}:${ENTRIES}`, json({ entries: [{ id: "e1" }] }));
  w.holders.set(RUN, { run: runOf({ status: "working", revision: 1, checks: [], review: undefined }), checkHead: undefined });
  let proposed = 0;
  let revision = 1;
  const reopen = (): void => {
    w.register.close();
    w.holders = new Map([...w.holders].map(([id, holder]) => [id, JSON.parse(JSON.stringify(holder)) as RegisterHolder]));
    w.port.records = new Map([...w.port.records].map(([id, record]) => [id, JSON.parse(JSON.stringify(record)) as ObjectiveRecord]));
    w.register = makeRegister(w);
    w.register.restore(w.holders.values());
  };
  for (const [index, step] of steps.entries()) {
    const holder = w.holders.get(RUN)!;
    switch (step.op) {
      case "set": {
        revision += step.advance;
        holder.run.status = step.status;
        holder.run.revision = revision;
        holder.run.headCommit = step.head;
        holder.checkHead = step.reviewed ? step.head : holder.checkHead;
        holder.run.review = step.reviewed ? { verdict: "approved", summary: "Approved.", revision } : undefined;
        holder.run.checks.push({ ...check(step.result, revision, step.head), round: 1 });
        w.register.mark(holder);
        break;
      }
      case "drain":
        w.register.drain();
        await w.register.idle();
        break;
      case "drain-restart":
        w.register.drain();
        if (restarts) {
          reopen();
          w.register.drain();
        }
        await w.register.idle();
        break;
      case "restart":
        if (restarts) {
          await w.register.idle();
          reopen();
        }
        break;
      case "propose": {
        proposed += 1;
        const record = w.port.records.get(GOAL_ID)!;
        const target = record.assumptions[step.target];
        const requestId = `6f1c2a3e-8b4d-4c5e-9f60-${String(seed * 100 + index).padStart(12, "0")}`;
        const assumption = step.stance && target
          ? { id: target.id, stance: "supports" as const }
          : { propose: { statement: `Proposed assumption ${step.statement} of ${proposed}.`, refutedBy: "The check fails", test: { kind: "command", run: RANK, refutesOn: "fail" }, criticality: "plan" } };
        const post = {
          seq: index + 1, at: AT,
          envelope: { op: "post", runId: RUN, memberId: "m1", revision, requestId, entry: { kind: "finding", summary: `Member finding ${index}.`, paths: [], body: { items: [], assumption } } },
        } as unknown as MemberPostRecord;
        w.register.propose(RUN, MEMBER, [post]);
        break;
      }
    }
  }
  w.register.drain();
  await w.register.idle();
  w.register.drain();
  await w.register.idle();
  return { w };
}

test("seeded runs with restarts write each pass once", async () => {
  let applied = 0;
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const steps = stepsOf(seed);
    const plain = await execute(seed, steps, false);
    const restarted = await execute(seed, steps, true);

    const finalPlain = plain.w.port.records.get(GOAL_ID)!;
    const finalRestarted = restarted.w.port.records.get(GOAL_ID)!;
    assert.equal(digestOf(finalRestarted) === digestOf(finalPlain), true,
      `seed ${seed}: restarts changed the record at key ${firstDiff(finalPlain, finalRestarted)}`);

    const versions = new Map<string, Set<number>>();
    for (const entry of finalRestarted.log) {
      if (entry.op !== REGISTER_OPS.tested) continue;
      const inline = (entry.after as { inline: { revision: number; kind: string } }).inline;
      const key = `${inline.revision}:${inline.kind}`;
      versions.set(key, (versions.get(key) ?? new Set()).add(entry.version));
    }
    for (const [key, set] of versions) {
      assert.equal(set.size <= 1, true, `seed ${seed}: revision and kind ${key} wrote ${set.size} versions`);
    }

    for (const holder of restarted.w.holders.values()) {
      const state = holder.register?.pass?.state;
      assert.equal(state === undefined || state === "done", true, `seed ${seed}: a pass is still ${state}`);
      if (holder.register?.pass?.wrote !== undefined) applied += 1;
    }
  }
  assert.equal(applied > SEEDS / 4, true, `seed run: only ${applied} passes wrote a record across ${SEEDS} seeds`);
});

test("a verdict's reviewed pass is the run's only pass", async () => {
  const w = world();
  const record = baseRecord([artifactAssumption("a2", ENTRIES, 2), commandAssumption("a4", "fail")]);
  const holder = holderOf(w, runOf({ status: "reviewing" }), record);
  w.reader.files.set(`${HEAD}:${ENTRIES}`, json({ entries: [{ id: "e1" }] }));

  w.register.mark(holder);
  assert.equal(holder.register?.pass, undefined, "mark adds no pass at reviewing");
  assert.equal(w.register.reviewedReceipts(RUN, HEAD), undefined, "no pass, no receipts");

  assert.equal(w.register.markReviewed(holder), true, "the reviewed-head rule holds at reviewing");
  assert.equal(holder.register?.pass?.kind, "reviewed", "the pass is a reviewed pass");
  assert.equal(holder.register?.pass?.state, "pending", "the pass is pending");
  assert.equal(holder.register?.pass?.commit, HEAD, "the pass is marked at the head");
  assert.equal(w.saves.length, 1, "marking saves once");
  assert.equal(w.register.reviewedReceipts(RUN, HEAD), "pending", "a running pass reads as pending");
  assert.equal(w.register.reviewedReceipts(RUN, OTHER), undefined, "a wrong head gives nothing");

  assert.equal(w.register.markReviewed(holder), true, "a second call finds the pass");
  assert.equal(w.saves.length, 1, "a second call does not save");

  w.register.drain();
  await w.register.idle();
  const receipts = w.register.reviewedReceipts(RUN, HEAD);
  assert.notEqual(receipts, undefined, "a finished pass has receipts");
  assert.notEqual(receipts, "pending", "a finished pass is not pending");
  assert.equal(Array.isArray(receipts) ? receipts.length : -1, 2, "one receipt per subject");
  assert.equal(w.reader.calls.length, 1, "one blob read");
  assert.equal(w.register.reviewedReceipts(RUN, OTHER), undefined, "a wrong head still gives nothing");

  const pass = holder.register?.pass;
  holder.run.status = "ready-for-review";
  w.register.mark(holder);
  w.register.drain();
  await w.register.idle();
  assert.equal(holder.register?.pass, pass, "mark finds the reviewed pass of the same revision");
  assert.equal(w.reader.calls.length, 1, "no second read");

  const saved = w.saves.length;
  const plain: RegisterHolder = { run: runOf({ id: "run-plain", status: "reviewing", register: undefined }), checkHead: HEAD };
  assert.equal(w.register.markReviewed(plain), false, "an unpinned run gets no pass");
  assert.equal(plain.register?.pass, undefined, "no pass on an unpinned run");
  const unreviewed: RegisterHolder = { run: runOf({ id: "run-open", status: "reviewing", review: undefined }), checkHead: HEAD };
  assert.equal(w.register.markReviewed(unreviewed), false, "a run without an approval gets no pass");
  const moved: RegisterHolder = { run: runOf({ id: "run-moved", status: "reviewing" }), checkHead: OTHER };
  assert.equal(w.register.markReviewed(moved), false, "a check head that is not the run's head gets no pass");
  assert.equal(moved.register?.pass, undefined, "no pass on a moved head");
  assert.equal(w.saves.length, saved, "a refused call saves nothing");
});

const SCRIPT = "scripts/rank.mjs";
const OTHER_SCRIPT = "scripts/other.mjs";
const BLOB_A = "a".repeat(40);
const BLOB_B = "b".repeat(40);

function pinnedCriterion(id: string, paths: string[], blob = BLOB_A, mode: "100644" | "100755" = "100644"): Criterion {
  return {
    id, origin: "owner", statement: `Criterion ${id}`, check: { kind: "command", command: commandDigest(RANK) },
    producer: "host", threshold: { kind: "pass" }, state: "active", pinned: paths.map(path => ({ path, blob, mode })),
  };
}

function regular(path: string, blob = BLOB_A, mode: "100644" | "100755" = "100644"): PinLookup {
  return { state: "regular", commit: HEAD, path, mode, blob };
}

async function reviewedPass(w: World, holder: RegisterHolder): Promise<PinResult | undefined> {
  w.register.mark(holder);
  w.register.drain();
  await w.register.idle();
  const pins = w.register.reviewedPins(RUN, HEAD);
  assert.notEqual(pins, "pending");
  return pins === "pending" ? undefined : pins;
}

test("a reviewed pass looks every pin up at the head and files one state per path", async () => {
  const w = world();
  const holder = holderOf(w, runOf(), baseRecord([], [pinnedCriterion("c11", [SCRIPT, OTHER_SCRIPT, "tests/x.mjs", "tests/y.mjs", "tests/z.mjs", "tests/w.mjs"])]));
  w.reader.pins.set(SCRIPT, regular(SCRIPT));
  w.reader.pins.set(OTHER_SCRIPT, regular(OTHER_SCRIPT, BLOB_B));
  w.reader.pins.set("tests/x.mjs", regular("tests/x.mjs", BLOB_A, "100755"));
  w.reader.pins.set("tests/y.mjs", { state: "not-regular" });
  w.reader.pins.set("tests/z.mjs", { state: "unreadable" });
  const pins = await reviewedPass(w, holder);
  const record = w.port.records.get(GOAL_ID)!;
  const pinned = record.criteria.find(item => item.id === "c11")!.pinned!;
  assert.deepEqual(w.reader.pinCalls, pinned.map(item => `${HEAD}:${item.path}`), "one lookup per path, at the head");
  assert.deepEqual(pins, {
    head: HEAD,
    criteria: { c11: { pinDigest: pinDigest(pinned), entries: [
      { path: SCRIPT, state: "holds" }, { path: OTHER_SCRIPT, state: "changed" }, { path: "tests/x.mjs", state: "changed" },
      { path: "tests/y.mjs", state: "not-regular" }, { path: "tests/z.mjs", state: "unreadable" }, { path: "tests/w.mjs", state: "missing" },
    ] } },
  });
  assert.equal(w.register.reviewedPins(RUN, OTHER), undefined, "another head has no result");
});

test("a pass without pinned criteria still files a result, and a check pass files none", async () => {
  const w = world();
  const holder = holderOf(w, runOf(), baseRecord([commandAssumption("a4", "fail")]));
  assert.deepEqual(await reviewedPass(w, holder), { head: HEAD, criteria: {} });
  assert.deepEqual(w.reader.pinCalls, []);

  const check = world();
  const unreviewed = holderOf(check, runOf({ review: undefined }), baseRecord([], [pinnedCriterion("c11", [SCRIPT])]));
  unreviewed.checkHead = undefined;
  check.register.mark(unreviewed);
  assert.equal(unreviewed.register?.pass?.kind, "check");
  check.register.drain();
  await check.register.idle();
  assert.equal(unreviewed.register?.pass?.state, "done");
  assert.equal(unreviewed.register?.pass?.pins, undefined, "a check pass writes no pin result");
  assert.deepEqual(check.reader.pinCalls, [], "a check pass looks nothing up");
});

test("a criterion added or re-pinned between plan and apply is never verified", async () => {
  const added = world();
  const holder = holderOf(added, runOf(), baseRecord([], [pinnedCriterion("c11", [SCRIPT])]));
  added.reader.pins.set(SCRIPT, regular(SCRIPT));
  added.reader.onPin = () => {
    const current = added.port.records.get(GOAL_ID)!;
    added.port.records.set(GOAL_ID, sealRecord(current, { criteria: [...current.criteria, pinnedCriterion("c12", [SCRIPT])] }, []));
    added.reader.onPin = undefined;
  };
  const pins = await reviewedPass(added, holder);
  assert.deepEqual(Object.keys(pins?.criteria ?? {}), ["c11"], "a criterion that appeared after plan gets no entry");
  assert.equal(pins?.criteria.c11?.entries[0]?.state, "holds", "the criterion planned and unchanged is verified");

  const moved = world();
  const second = holderOf(moved, runOf(), baseRecord([], [pinnedCriterion("c11", [SCRIPT])]));
  moved.reader.pins.set(SCRIPT, regular(SCRIPT));
  moved.reader.onPin = () => {
    const current = moved.port.records.get(GOAL_ID)!;
    moved.port.records.set(GOAL_ID, sealRecord(current, { criteria: current.criteria.map(item => (item.id === "c11" ? pinnedCriterion("c11", [SCRIPT], BLOB_B) : item)) }, []));
  };
  const skewed = await reviewedPass(moved, second);
  const planned = pinnedCriterion("c11", [SCRIPT]).pinned!;
  assert.deepEqual(skewed?.criteria.c11, { pinDigest: pinDigest(planned), entries: [{ path: SCRIPT, state: "unverified" }] });
});

test("pin lookups stop at the deadline, a stall and a missing workspace", async () => {
  const late = world();
  const holder = holderOf(late, runOf(), baseRecord([], [pinnedCriterion("c11", [SCRIPT, OTHER_SCRIPT])]));
  late.reader.pins.set(SCRIPT, regular(SCRIPT));
  late.reader.onPin = () => { late.clock.ms += 120_000; };
  const pins = await reviewedPass(late, holder);
  assert.deepEqual(pins?.criteria.c11?.entries.map(item => item.state), ["holds", "not-run"], "the deadline stops later lookups");
  assert.deepEqual(late.reader.pinCalls, [`${HEAD}:${SCRIPT}`]);

  const stalled = world();
  const second = holderOf(stalled, runOf(), baseRecord([], [pinnedCriterion("c11", [SCRIPT])]));
  stalled.reader.stalls = 4;
  assert.deepEqual((await reviewedPass(stalled, second))?.criteria.c11?.entries, [{ path: SCRIPT, state: "not-run" }]);
  assert.deepEqual(stalled.reader.pinCalls, []);

  const bare = world();
  bare.noWorkspace = true;
  const third = holderOf(bare, runOf(), baseRecord([], [pinnedCriterion("c11", [SCRIPT])]));
  assert.deepEqual((await reviewedPass(bare, third))?.criteria.c11?.entries, [{ path: SCRIPT, state: "not-run" }]);
});

test("pin lookups share one cap of 72 distinct paths", () => {
  const plans = Array.from({ length: 10 }, (_, row) => {
    const pinned = Array.from({ length: 8 }, (_, col) => ({ path: `scripts/p${row}-${col}.mjs`, blob: BLOB_A, mode: "100644" as const }));
    return { id: `c${20 + row}`, pinDigest: pinDigest(pinned), pinned };
  });
  const split = splitPinPaths([...plans, plans[0]!]);
  assert.equal(split.read.length, 72);
  assert.equal(split.capped.length, 8);
  assert.equal(new Set([...split.read, ...split.capped]).size, 80, "a repeated path counts once");
  assert.deepEqual(split.capped, plans[9]!.pinned.map(item => item.path));
});

test("one path pinned by two criteria is looked up once", async () => {
  const w = world();
  const holder = holderOf(w, runOf(), baseRecord([], [pinnedCriterion("c11", [SCRIPT]), pinnedCriterion("c12", [SCRIPT, OTHER_SCRIPT])]));
  w.reader.pins.set(SCRIPT, regular(SCRIPT));
  const pins = await reviewedPass(w, holder);
  assert.equal(w.reader.pinCalls.length, 2);
  assert.equal(pins?.criteria.c11?.entries[0]?.state, "holds");
  assert.deepEqual(pins?.criteria.c12?.entries.map(item => item.state), ["holds", "missing"]);
});
