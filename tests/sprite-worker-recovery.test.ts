import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { appendRunEvent } from "../packages/host/src/run-events.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { SpriteWorkerRecovery, type RecoveryHost } from "../packages/host/src/sprites/worker-resume.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Session, WorkerState } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { launcherFixture, team } from "./fixtures/sprite-launcher.js";
import { recoveryManager } from "./fixtures/sprite-recovery-host.js";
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
  const reopen = () => new SpriteWorkerRecovery(host, sprites, async input => {
    starts.push(input.session.id);
    throw new Error("Worker could not attach");
  });
  const detect = () => reopen().detect(id, state);
  const tokens = () => f.calls.filter(call => call.url === "/v1/tokens/attenuate").length;
  return { id, state, saveState, member, stored, host, sprites, detect, starts, tokens, name };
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

test("three failed starts across API restarts leave one run event and keep the assignment", async t => {
  const { id, state, saveState, member, host, detect, starts, tokens } = await unavailable(t);
  state.status = "recording-error";
  saveState();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (let attempt = 1; attempt <= 5; attempt++) {
    await Promise.all([detect(), detect()]);
    await detect();
    assert.equal(starts.length, Math.min(3, attempt));
    now += 10_000;
  }
  assert.equal(tokens(), 3);
  const run = host.sealedRun(team.runId)!;
  assert.equal(run.events.filter(event => event.text.includes("after 3 attempts")).length, 1);
  assert.equal(run.members[0].status, "unavailable");
  assert.equal(member.sessionId, id);
  assert.equal(member.exitConfirmedAt, undefined);
  assert.equal(member.savedWork, undefined);
});
