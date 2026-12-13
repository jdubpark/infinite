import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { unavailableState } from "../packages/host/src/session-listing.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { appendRunEvent } from "../packages/host/src/run-events.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { SpriteWorkerRecovery, type RecoveryHost } from "../packages/host/src/sprites/worker-resume.js";
import { SpriteWorkerStarts, workerGone } from "../packages/host/src/sprites/worker-resume-state.js";
import { SpriteWorkerRetry } from "../packages/host/src/sprites/worker-retry.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Session, WorkerState } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { launcherFixture, team } from "./fixtures/sprite-launcher.js";
import { recoveryManager } from "./fixtures/sprite-recovery-host.js";
import { inProcessHost } from "./helpers.js";
import { token } from "./sprite-launch-fake.js";

async function unavailable(t: TestContext) {
  const { f, hostConfig, stored, member, launch } = await launcherFixture(t);
  const id = member.sessionId = randomUUID();
  await launch();
  const { run } = stored;
  assert.equal(member.status, "running");
  assert.ok(member.sprite?.name);
  const { name, cwd, scratch } = member.sprite;
  const { manager, sprites } = recoveryManager({ ...hostConfig, stateDir: f.dir, sprites: { ...f.config, apiUrl: f.apiUrl } }, f.key, token);
  const runtime = { transport: "sprite", id: randomUUID(), location: "cloud", sprite: { name, cwd, scratch } } as const;
  const at = new Date().toISOString();
  const session: Session = {
    id, team, runtime, provider: run.provider, projectId: run.projectId, title: member.title, cwd: member.cwd,
    createdAt: at, status: "starting", contextVersion: 1, context: "", initialPrompt: member.prompt,
  };
  const state: WorkerState = {
    status: "unavailable", runtime, seq: 3, spriteEpoch: 1, spriteOutSeq: 1, spritePid: 42,
    workerPid: 2147483647, screen: "", attention: initialAttention(at, false),
  };
  const dir = join(f.dir, "sessions", id);
  writeSealed(join(dir, "meta.sealed"), f.key, id + ":meta", { session, fingerprint: randomUUID() });
  const saveState = () => writeSealed(join(dir, "status.sealed"), f.key, id + ":status", state);
  saveState();
  const file = join(f.dir, "teams", run.id + ".sealed");
  const host: RecoveryHost = {
    manager, closed: false, records: new Map([[run.id, stored]]),
    async enqueue(_runId, work) { return work(); },
    event: (record, text) => appendRunEvent(record.run, text),
    save: record => writeSealed(file, f.key, "team:" + run.id, record),
    sealedRun: () => unseal<Stored>(f.key, "team:" + run.id, readFileSync(file, "utf8")).run,
  };
  host.save(stored);
  const work = new SpriteMemberWork(sprites, undefined, undefined, undefined, {
    ...host, commands: new Map(), block: record => host.save(record),
  });
  sprites.reconcileMember = (target, missing) => work.reconcile(target, missing);
  const starts: string[] = [];
  const claim = new SpriteWorkerStarts(dir, f.key, id);
  const retry = new SpriteWorkerRetry(dir, f.key, id);
  const worker: { outcome: "spawn" | "deadline" | "mismatch" | "attached" | "stable" | "running" } = { outcome: "attached" };
  const reopen = (gone = workerGone) => new SpriteWorkerRecovery(host, sprites, async input => {
    if (worker.outcome === "spawn") throw new Error(token);
    const { profile, hooks, sprite } = input;
    await claim.starting(process.pid, { profile, sprite, attention: { hooks, idleAfterMs: 20000, limitConfirmMs: 30000 } });
    starts.push(input.session.id);
    if (worker.outcome === "deadline" || worker.outcome === "mismatch") claim.failed(sprite.epoch, worker.outcome);
    else claim.attached(sprite.epoch);
    if (worker.outcome === "running") return;
    if (worker.outcome === "stable") claim.stable(sprite.epoch);
    const saved = claim.read();
    assert.ok(saved?.worker);
    writeSealed(join(dir, "sprite-worker.sealed"), f.key, id + ":sprite-worker", {
      ...saved, worker: { ...saved.worker, born: "previous process" },
    });
  }, gone);
  const detect = () => reopen().detect(id, state);
  const tokens = () => f.calls.filter(call => call.url === "/v1/tokens/attenuate").length;
  return { id, state, saveState, member, stored, host, sprites, detect, starts, tokens, name, dir, worker, claim, retry, reopen };
}

test("a confirmed absence uses the Sprite loss path without starting a worker", async t => {
  const { sprites, member, detect, starts, tokens, name } = await unavailable(t);
  await sprites.api.deleteSprite(name);
  await detect();
  assert.equal(tokens(), 0);
  assert.deepEqual(starts, []);
  assert.equal(sprites.ledger.get(name)?.state, "deleted");
  assert.equal(member.savedWork?.state, "lost");
  assert.equal(member.status, "stopped");
});

test("recovery rechecks the member, operation, worker process and retirement before bootstrap", async t => {
  const { state, saveState, member, stored, host, sprites, detect, starts, tokens, name } = await unavailable(t);
  const owner = { kind: "team-member", runId: team.runId, memberId: team.memberId } as const;
  const started = sprites.operations.store.get(owner);
  assert.ok(started?.phase === "started");
  sprites.operations.store.save({ phase: "failed", name, owner, reason: "Setup failed", cleanup: "none" });
  await detect();
  sprites.operations.store.save(started);
  member.status = "stopped";
  await detect();
  host.save(stored);
  member.status = "running";
  await detect();
  host.save(stored);
  const old = state.workerPid;
  state.workerPid = process.pid;
  saveState();
  await detect();
  assert.equal(tokens(), 0);
  state.workerPid = old;
  saveState();
  const issue = sprites.api.workerToken.bind(sprites.api);
  sprites.api.workerToken = async target => {
    const scoped = await issue(target);
    sprites.ledger.retire(name, new Date().toISOString());
    return scoped;
  };
  await detect();
  await detect();
  assert.equal(tokens(), 1);
  assert.equal(sprites.ledger.get(name)?.state, "retiring");
  assert.deepEqual(starts, []);
});

function clock(t: TestContext) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  return (ms: number) => { now += ms; };
}

test("three workers dying after admission across API restarts leave one run event and keep the assignment", async t => {
  const { id, state, saveState, member, host, detect, starts, tokens, retry, claim } = await unavailable(t);
  state.status = "recording-error";
  saveState();
  const advance = clock(t);
  for (let attempt = 1; attempt <= 3; attempt++) {
    await Promise.all([detect(), detect()]);
    assert.equal(starts.length, attempt);
    assert.equal(claim.read()?.phase, "attached");
    assert.equal(retry.read().attempts, attempt - 1);
    await detect();
    assert.equal(retry.read().attempts, attempt);
    assert.equal(retry.read().reason, "unstable");
    advance(attempt * 2000 - 1);
    await detect();
    assert.equal(starts.length, attempt);
    advance(1);
  }
  assert.equal(tokens(), 3);
  const run = host.sealedRun(team.runId)!;
  const events = run.events.filter(event => event.text.includes("after 3 attempts"));
  assert.equal(events.length, 1);
  assert.match(events[0].text, /connection stabilized/);
  assert.match(events[0].text, /fresh requestId/);
  assert.equal(run.members[0].status, "unavailable");
  assert.equal(member.sessionId, id);
  assert.equal(member.exitConfirmedAt, undefined);
  assert.equal(member.savedWork, undefined);
  assert.equal(member.spriteRecoveryId, retry.read().exhaustion?.id);
  const meta = t.mock.method(host.manager, "meta");
  const queue = t.mock.method(host, "enqueue");
  const lock = t.mock.method(SpriteWorkerStarts.prototype, "exclusive");
  for (let i = 0; i < 5; i++) await detect();
  assert.equal(meta.mock.callCount(), 0);
  assert.equal(queue.mock.callCount(), 0);
  assert.equal(lock.mock.callCount(), 0);
});

test("a stable link clears earlier failures before the next worker dies", async t => {
  const { detect, worker, starts, retry } = await unavailable(t);
  const advance = clock(t);
  worker.outcome = "deadline";
  await detect();
  await detect();
  assert.equal(retry.read().reason, "deadline");
  advance(2000);
  worker.outcome = "mismatch";
  await detect();
  await detect();
  assert.equal(retry.read().reason, "mismatch");
  assert.equal(retry.read().attempts, 2);
  advance(4000);
  worker.outcome = "stable";
  await detect();
  worker.outcome = "running";
  await detect();
  assert.equal(starts.length, 4);
  assert.equal(retry.read().attempts, 0);
  await detect();
  assert.equal(starts.length, 4);
});

test("ten replacements in a rolling hour stop a stable crash loop across API restarts until the owner resets it", async t => {
  const { id, detect, worker, starts, tokens, host, retry, reopen } = await unavailable(t);
  const advance = clock(t);
  worker.outcome = "stable";
  for (let count = 1; count <= 10; count++) {
    await detect();
    assert.equal(starts.length, count);
    advance(61_000);
  }
  await Promise.all([detect(), detect()]);
  advance(3_600_000);
  await detect();
  assert.equal(starts.length, 10);
  assert.equal(tokens(), 10);
  assert.equal(retry.read().attempts, 0);
  assert.equal(retry.read().reason, "hourly");
  assert.equal(retry.read().exhaustion?.reported, true);
  const events = host.sealedRun(team.runId)!.events.filter(event => event.text.includes("could not reconnect"));
  assert.equal(events.length, 1);
  assert.match(events[0].text, /10 replacement workers.*past hour/);
  worker.outcome = "running";
  const recovery = reopen();
  await recovery.reset(id, randomUUID());
  await recovery.detect(id);
  assert.equal(starts.length, 11);
  assert.equal(retry.read().exhaustion, undefined);
  assert.deepEqual(retry.read().starts, []);
});

test("older retry records keep their failures and a replacement ages out one hour after its start", async t => {
  const { id, dir, host, worker, retry, starts, detect } = await unavailable(t);
  const advance = clock(t);
  writeSealed(join(dir, "sprite-retry.sealed"), host.manager.key, id + ":sprite-retry", {
    version: 1, attempts: 1, infrastructure: 0, retryAt: 0, reason: "early", resets: [],
  });
  worker.outcome = "stable";
  await detect();
  assert.equal(retry.read().attempts, 1);
  const second = Date.now() + 61_000;
  advance(61_000);
  await detect();
  assert.equal(retry.read().starts.length, 1);
  advance(3_600_000 - 61_000);
  await detect();
  assert.equal(starts.length, 3);
  assert.deepEqual(retry.read().starts, [second]);
});

test("a multi-minute Sprites outage backs off across API restarts and preserves all three worker attempts", async t => {
  const { id, sprites, starts, detect, worker, retry, tokens, claim, reopen } = await unavailable(t);
  const advance = clock(t);
  const get = sprites.api.getSprite.bind(sprites.api);
  const issue = sprites.api.workerToken.bind(sprites.api);
  let lookups = 0;
  sprites.api.getSprite = async (name, signal) => {
    if (++lookups <= 6) throw new Error(token);
    return get(name, signal);
  };
  sprites.api.workerToken = async () => { throw new Error(token); };
  for (const [index, seconds] of [5, 10, 20, 40, 60, 60, 60].entries()) {
    await detect();
    assert.equal(retry.read().reason, index < 6 ? "lookup" : "token");
    assert.equal(retry.read().attempts, 0);
    assert.equal(retry.read().infrastructure, index + 1);
    assert.equal(claim.read(), undefined);
    if (seconds === 60) {
      const budget = retry.read();
      await assert.rejects(reopen().reset(id, randomUUID()), /has not exhausted/);
      assert.deepEqual(retry.read(), budget);
    }
    advance(seconds * 1000 - 1);
    await detect();
    assert.equal(lookups, index + 1);
    advance(1);
  }
  sprites.api.workerToken = issue;
  worker.outcome = "running";
  await detect();
  assert.equal(starts.length, 1);
  assert.equal(tokens(), 1);
  assert.equal(retry.read().attempts, 0);
  assert.equal(retry.read().infrastructure, 0);
  assert.equal(claim.read()?.phase, "attached");
  assert.equal(retry.read().exhaustion, undefined);
});

test("an interrupted exhaustion notice survives event eviction and a fresh API without a duplicate", async t => {
  const { host, stored, worker, retry, detect } = await unavailable(t);
  const advance = clock(t);
  worker.outcome = "mismatch";
  for (let attempt = 1; attempt <= 3; attempt++) {
    await detect();
    if (attempt < 3) {
      await detect();
      advance(attempt * 2000);
    }
  }
  const save = host.save;
  host.save = row => {
    save(row);
    throw new Error("Interrupted before retry acknowledgement");
  };
  await detect();
  assert.equal(retry.read().exhaustion?.reported, false);
  assert.match(stored.run.events.at(-1)!.text, /replay did not match/);
  for (let i = 0; i < 301; i++) appendRunEvent(stored.run, "Progress");
  host.save = save;
  save(stored);
  const event = t.mock.method(host, "event");
  await detect();
  assert.equal(event.mock.callCount(), 0);
  assert.equal(retry.read().exhaustion?.reported, true);
  assert.equal(host.sealedRun(team.runId)!.events.every(item => item.text === "Progress"), true);
});

for (const [cause, detail] of [
  ["claim", "saved worker identity"], ["status", "saved worker status"], ["profile", "provider configuration"],
  ["spawn", "start a replacement worker"], ["lookup", "Sprites API"], ["census", "worker process"],
] as const) {
  test(`a persistent ${cause} failure reaches a bounded, sanitized event without charging a worker`, async t => {
    const { id, dir, starts, host, retry, worker, sprites, reopen } = await unavailable(t);
    const advance = clock(t);
    const file = join(dir, cause === "claim" ? "sprite-worker.sealed" : "status.sealed");
    if (cause === "claim" || cause === "status") writeFileSync(file, "damaged");
    if (cause === "profile") host.manager.config.agents = {};
    if (cause === "spawn") worker.outcome = "spawn";
    if (cause === "lookup") sprites.api.getSprite = async () => { throw new Error(token); };
    const census = cause === "census" ? async () => { throw new Error(token); } : workerGone;
    for (let index = 0; index < 10; index++) {
      await reopen(census).detect(id);
      const budget = retry.read();
      assert.equal(budget.reason, cause);
      assert.equal(budget.infrastructure, index + 1);
      assert.equal(budget.attempts, 0);
      assert.deepEqual(budget.starts, []);
      if (index < 9) assert.equal(budget.exhaustion, undefined);
      advance(60_000);
    }
    assert.equal(retry.read().exhaustion?.reported, true);
    assert.deepEqual(starts, []);
    const failure = host.sealedRun(team.runId)!.events.filter(item => item.text.includes("could not reconnect"));
    assert.equal(failure.length, 1);
    assert.ok(failure[0].text.includes(detail));
    assert.equal(failure[0].text.includes(token), false);
    if (cause === "claim" || cause === "status") assert.equal(readFileSync(file, "utf8"), "damaged");
  });
}

test("the owner resume route reopens only an exhausted eligible assignment and keeps the same session", async t => {
  const { id, dir, retry, host, member, stored, detect, sprites, name, state } = await unavailable(t);
  const advance = clock(t);
  const manager = host.manager;
  manager.useSpriteWorkers(host);
  const requestId = randomUUID();
  writeFileSync(join(dir, "status.sealed"), "damaged");
  await assert.rejects(manager.resume(id, requestId, "owner"));
  for (let index = 0; index < 10; index++) {
    await detect();
    advance(60_000);
  }
  assert.equal(retry.read().exhaustion?.reported, true);
  await assert.rejects(manager.resume(id, requestId));
  member.status = "stopped";
  host.save(stored);
  await assert.rejects(manager.resume(id, requestId, "owner"));
  member.status = "unavailable";
  host.save(stored);
  assert.equal(retry.read().exhaustion?.reported, true);
  const result = await manager.resume(id, requestId, "owner");
  assert.equal(result.id, id);
  assert.equal(result.status, "unavailable");
  assert.deepEqual(result.runtime, state.runtime);
  assert.equal(retry.read().exhaustion, undefined);
  assert.deepEqual(retry.read().resets, [requestId]);
  const replay = await manager.resume(id, requestId, "owner");
  assert.equal(replay.id, id);
  assert.equal(member.sessionId, id);
  assert.deepEqual(retry.read().resets, [requestId]);
  sprites.ledger.retire(name, new Date().toISOString());
  await assert.rejects(manager.resume(id, randomUUID(), "owner"));
});

test("a stale owner request cannot reset a later crash loop or charge a prior worker twice", async t => {
  const { id, retry, detect, starts, reopen } = await unavailable(t);
  const advance = clock(t);
  const exhaust = async () => {
    for (let count = 0; count < 3; count++) {
      await detect();
      await detect();
      advance(5000);
    }
    assert.equal(retry.read().attempts, 3);
    assert.equal(retry.read().exhaustion?.reported, true);
  };
  await exhaust();
  const requestId = randomUUID();
  const recovery = reopen();
  await recovery.reset(id, requestId);
  await recovery.detect(id);
  assert.equal(starts.length, 4);
  assert.equal(retry.read().attempts, 0);
  await exhaust();
  const exhausted = retry.read();
  await reopen().reset(id, requestId.toUpperCase());
  assert.deepEqual(retry.read(), exhausted);
  assert.equal(starts.length, 6);
});

test("an unreadable status on manager.state schedules recovery diagnostics without inventing an exit", async t => {
  const { id, host, retry, dir, state } = await unavailable(t);
  host.manager.useSpriteWorkers(host);
  writeFileSync(join(dir, "status.sealed"), "damaged");
  const unavailableState = await host.manager.state(id);
  assert.equal(unavailableState.status, "unavailable");
  assert.deepEqual(unavailableState.runtime, state.runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retry.read().reason, "status");
  assert.equal(retry.read().attempts, 0);
  assert.equal(host.sealedRun(team.runId)!.members[0].exitConfirmedAt, undefined);
});

test("the HTTP owner route reaches Sprite recovery for a mission member and keeps direct control closed", async t => {
  const host = await inProcessHost();
  t.after(() => host.stop());
  const id = randomUUID(), requestId = randomUUID(), mission = randomUUID();
  const path = "/sessions/" + id;
  const session: Session = {
    id, team, status: "starting", provider: "claude", projectId: host.config.projects[0].id,
    title: "Recovery", createdAt: new Date().toISOString(), cwd: host.config.projects[0].path,
    contextVersion: 1, context: "", initialPrompt: "",
    runtime: { transport: "sprite", id: randomUUID(), location: "cloud", sprite: {
      name: "member", cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH,
    } },
  };
  writeSealed(join(host.config.stateDir, "sessions", id, "meta.sealed"), host.manager.key, id + ":meta", { session, fingerprint: "fixture" });
  host.teams.missionIdOf = () => mission;
  const resume = t.mock.method(host.manager, "resume", async () => ({ ...session, ...unavailableState(session.createdAt) }));
  for (const role of ["viewer", "controller"] as const)
    assert.equal((await host.fetchApi(path + "/resume", role, { requestId })).status, 409);
  assert.equal((await host.fetchApi(path + "/stop", "owner", { requestId })).body.code, "mission-managed");
  assert.equal(resume.mock.callCount(), 0);
  assert.equal((await host.fetchApi(path + "/resume", "owner", { requestId })).status, 200);
  assert.deepEqual(resume.mock.calls.map(call => call.arguments), [[id, requestId, "owner"]]);
});
