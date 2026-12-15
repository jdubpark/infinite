import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { initialAttention } from "@infinite/attention";
import { SPRITE_WORK, spriteStartedSchema } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpriteWorkerStarts } from "../packages/host/src/sprites/worker-resume-state.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Config, Session, WorkerState } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { openRecoveryHost, recoveryManager } from "./fixtures/sprite-recovery-host.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { fixture, started, token } from "./sprite-launch-fake.js";

test("two live API processes contend for one Sprite worker start and one scoped token", { timeout: 75_000 }, async t => {
  const f = await fixture(t);
  const id = randomUUID(), project = join(f.dir, "project"), workspaceDir = join(f.dir, "workspaces");
  const team = { runId: randomUUID(), memberId: randomUUID(), role: "implementer", revision: 1 } as const;
  const workspace = join(workspaceDir, team.runId, "integration"), cwd = join(workspaceDir, team.runId, "members", team.memberId);
  for (const path of [project, workspace, cwd]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const run = smallRun({ id: team.runId, workspace, parallelismCeiling: 1 });
  const config: Config = {
    stateDir: join(f.dir, "state"), runDir: join(f.dir, "run"), keyFile: join(f.dir, "key"), maxSessions: 1,
    port: 0, origin: f.apiUrl, tokens: [], environment: "cloud", enableDemo: false, agents: { claude: { command: "claude", args: [] } },
    projects: [{ id: run.projectId, name: run.title, path: project }], teams: { workspaceDir }, sprites: { ...f.config, apiUrl: f.apiUrl },
  };
  const { sprites } = recoveryManager(config, f.key, token);
  const owner = { kind: "team-member", runId: team.runId, memberId: team.memberId } as const;
  const { name } = sprites.ledger.begin(owner);
  await f.api.createSprite({ name, labels: [sprites.ownerLabel] });
  sprites.ledger.markLive(name);
  sprites.operations.store.save({ phase: "started", owner, name, record: spriteStartedSchema.parse(started) });
  const sprite = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } as const;
  const at = new Date().toISOString();
  run.members.push({
    ...team, sprite, cwd, title: run.title, prompt: run.objective, baseCommit: run.baseCommit,
    sessionId: id, status: "running", startedAt: at, cursor: 0, stopRequestId: randomUUID(),
  });
  writeSealed(join(config.stateDir, "teams", run.id + ".sealed"), f.key, "team:" + run.id,
    { run, prepared: true, fingerprint: "fixture", receipts: {} } satisfies Stored);
  const dir = join(config.stateDir, "sessions", id);
  const runtime = { transport: "sprite", location: "cloud", id: randomUUID(), sprite } as const;
  const session: Session = {
    id, team, runtime, cwd, projectId: run.projectId, title: run.title, provider: run.provider,
    createdAt: at, status: "starting", contextVersion: 1, context: "", initialPrompt: run.objective,
  };
  writeSealed(join(dir, "meta.sealed"), f.key, id + ":meta", { session, fingerprint: randomUUID() });
  writeSealed(join(dir, "status.sealed"), f.key, id + ":status", {
    status: "unavailable", runtime, seq: 1, spriteEpoch: 1, spriteOutSeq: 1, spritePid: started.pid,
    workerPid: 2147483647, screen: "", attention: initialAttention(at, false),
  } satisfies WorkerState);

  const first = await openRecoveryHost(config, f.key, token, "observeStarts");
  let second: typeof first | undefined;
  let release!: () => void, requested!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { requested = resolve; });
  const tokens = () => f.calls.filter(call => call.url === "/v1/tokens/attenuate").length;
  f.state.beforeWorkerToken = async () => {
    requested();
    if (tokens() === 1) await gate;
  };
  try {
    second = await openRecoveryHost(config, f.key, token, "observeStarts");
    const winner = first.contend(id);
    await Promise.race([pending, winner.then(() => assert.fail("The first host did not request a worker token"))]);
    const lock = new SpriteWorkerStarts(dir, f.key, id);
    assert.equal(await lock.exclusive(async () => {}), false);
    assert.deepEqual(await second.contend(id), []);
    assert.equal(tokens(), 1);
    release();
    assert.deepEqual(await winner, [id]);
    assert.equal(await lock.exclusive(async () => {}), true);
    assert.equal(tokens(), 1);
  } finally {
    release();
    await Promise.all([first.stop(), second?.stop()]);
  }
});
