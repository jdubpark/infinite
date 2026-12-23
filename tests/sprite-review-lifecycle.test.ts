import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { initialAttention } from "@infinite/attention";
import { CodexReviewer } from "../packages/host/src/sprites/codex-runtime.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK, spriteStartedSchema } from "../packages/host/src/sprites/launch-spec.js";
import { spritePlan } from "../packages/host/src/sprites/member-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpriteWorkerStarts } from "../packages/host/src/sprites/worker-resume-state.js";
import type { TeamMember } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { Config, Session, WorkerState } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { openRecoveryHost, recoveryManager } from "./fixtures/sprite-recovery-host.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { fixture, started, token } from "./sprite-launch-fake.js";

async function review(t: TestContext, role: "reviewer" | "intent-checker") {
  const f = await fixture(t);
  const id = randomUUID(), project = join(f.dir, "project"), workspaceDir = join(f.dir, "workspaces");
  const team = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role };
  const workspace = join(workspaceDir, team.runId, "integration"), cwd = join(workspace, "..", "members", team.memberId);
  for (const dir of [project, workspace, cwd]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const run = smallRun({ id: team.runId, workspace, status: "reviewing", relayApplied: true });
  const config: Config = {
    stateDir: join(f.dir, "state"), runDir: join(f.dir, "run"), keyFile: join(f.dir, "key"), maxSessions: 1,
    port: 0, origin: f.apiUrl, tokens: [], environment: "cloud", enableDemo: false,
    agents: { codex: { command: "/usr/bin/sudo", args: ["-n", "-H", "-u", "agent", "--", "/fixture/bin/codex"] } },
    projects: [{ id: run.projectId, name: run.title, path: project }], teams: { workspaceDir },
    sprites: { ...f.config, apiUrl: f.apiUrl, members: { projects: [run.projectId], roles: [role] },
      codexReviewer: { binarySha256: "a".repeat(64), accountSha256: "b".repeat(64), wrapper: "standalone" } },
  };
  const { manager, sprites } = recoveryManager(config, f.key, token);
  const owner = { kind: "team-member", runId: team.runId, memberId: team.memberId } as const;
  const { name } = sprites.ledger.begin(owner);
  await f.api.createSprite({ name, labels: [sprites.ownerLabel] });
  sprites.ledger.markLive(name);
  sprites.operations.store.save({ phase: "started", owner, name, record: spriteStartedSchema.parse(started) });
  const sprite = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } as const;
  const member: TeamMember = {
    ...team, sprite, cwd, title: run.title, prompt: run.objective, baseCommit: run.baseCommit, provider: "codex",
    modelProfile: { id: "strong", label: "Reviewer", provider: "codex", tier: "strong", model: "gpt-6.3-astra", effort: "xhigh" },
    sessionId: id, status: "running", startedAt: run.createdAt, cursor: 0, stopRequestId: randomUUID(),
  };
  run.members.push(member);
  const file = join(config.stateDir, "teams", run.id + ".sealed");
  const save = () => writeSealed(file, f.key, "team:" + run.id, { run, prepared: true, fingerprint: "fixture", receipts: {} } satisfies Stored);
  save();
  const saved = () => unseal<Stored>(f.key, "team:" + run.id, readFileSync(file, "utf8")).run;
  const plan = spritePlan(config, run, member, team, manager.projectContexts.snapshot(run.projectId), {});
  assert.ok(plan);
  const recover = async () => {
    const host = await openRecoveryHost(config, f.key, token, "observeStarts");
    try { assert.deepEqual(await host.contend(id), []); }
    finally { await host.stop(); }
  };
  return { f, id, owner, name, manager, sprites, config, team, run, member, plan, sprite, save, saved, recover };
}

for (const role of ["reviewer", "intent-checker"] as const)
  test(`the ${role} worker receives the standalone wrapper only after the host verifies it`, async t => {
    const { sprites, team, sprite, config } = await review(t, role);
    const placement = { ...sprite, dir: runnerDirectory(team.memberId) };
    const codex = new CodexReviewer(config.sprites!.codexReviewer!);
    Object.assign(sprites, { codex });
    t.after(() => codex.close());
    assert.equal((await sprites.workerBootstrap(placement, team)).codexReviewer, undefined);
    t.mock.method(codex, "ready", () => true);
    const bootstrap = await sprites.workerBootstrap(placement, team);
    const received = JSON.parse(JSON.stringify(bootstrap));
    assert.equal(received.codexReviewer.wrapper, "standalone");
    assert.deepEqual(received.codexReviewer, config.sprites!.codexReviewer);
    assert.equal((await sprites.workerBootstrap(placement, { ...team, role: "implementer" })).codexReviewer, undefined);
  });

test("a Codex readiness failure after guest launch stops the viewer and releases its slot", { timeout: 40_000 }, async t => {
  const { f, id, owner, name, manager, team, run, member, plan, sprite, saved, recover } = await review(t, "reviewer");
  await manager.withSpriteSlot(id, () => manager.createTeamSession({
    requestId: id, provider: "codex", projectId: run.projectId, title: member.title, prompt: member.prompt,
  }, team, member.cwd, member.modelProfile, undefined, false, {
    sprite: { ...sprite, dir: runnerDirectory(team.memberId) }, spritePlan: plan,
  }), owner);
  assert.ok(manager.events(id, 0, 20).events.some(event => event.data.error === "Sprite attachment failed"));
  await recover();
  assert.equal(f.sprites.get(name)?.status, "stopped");
  assert.equal(saved().status, "blocked");
  assert.equal(saved().members[0].status, "stopped");
  assert.equal(saved().members[0].report, undefined);
  const state = await manager.state(id);
  assert.equal(state.status, "exited");
  assert.equal(state.exitCode, 1);
  assert.equal(state.outputTailIncomplete, true);
  await manager.withSpriteSlot(randomUUID(), async () => {});
  assert.equal(f.calls.filter(call => call.url === "/v1/tokens/attenuate").length, 1);
});

test("only a dead Codex worker and a confirmed stop release the assigned intent viewer", { timeout: 60_000 }, async t => {
  const { f, id, name, sprites, manager, config, team, run, member, plan, sprite, save, saved, recover } = await review(t, "intent-checker");
  const dir = join(config.stateDir, "sessions", id);
  const runtime = { transport: "sprite", location: "cloud", id: randomUUID(), sprite } as const;
  const session: Session = {
    id, team, runtime, cwd: member.cwd, projectId: run.projectId, title: member.title, provider: "codex", executionIdentity: "production",
    teamModelProfile: member.modelProfile, createdAt: run.createdAt, status: "starting", contextVersion: 1, context: "", initialPrompt: run.objective,
  };
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  t.after(() => { child.kill(); });
  await once(child, "spawn");
  const pid = child.pid!;
  const claim = new SpriteWorkerStarts(dir, f.key, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await claim.launch({ session, profile: plan.profile, hooks: plan.hooks }, async () => {
    writeSealed(join(dir, "meta.sealed"), f.key, id + ":meta", { session, fingerprint: randomUUID() });
    await claim.starting(pid, { profile: plan.profile, attention: { hooks: plan.hooks, idleAfterMs: 20_000, limitConfirmMs: 30_000 },
      sprite: await sprites.workerBootstrap({ ...sprite, dir: runnerDirectory(team.memberId) }, team) });
  });
  writeSealed(join(dir, "status.sealed"), f.key, id + ":status", {
    status: "running", runtime, seq: 3, spriteEpoch: 1, spriteOutSeq: 1, spritePid: started.pid,
    workerPid: pid, screen: "", attention: initialAttention(run.createdAt, false),
  } satisfies WorkerState);
  await recover();
  assert.equal(saved().status, "reviewing");
  const exited = once(child, "exit");
  child.kill();
  await exited;
  member.sessionId = randomUUID();
  save();
  await recover();
  assert.equal(saved().status, "reviewing");
  member.sessionId = id;
  save();
  await f.api.updateSprite(name, { labels: ["other"] });
  await recover();
  assert.ok(!f.calls.some(call => call.url.endsWith("/stop")));
  await f.api.updateSprite(name, { labels: [sprites.ownerLabel] });
  f.state.stopErrors.push(503);
  await recover();
  assert.equal(saved().status, "blocked");
  assert.equal(saved().members[0].status, "unavailable");
  assert.equal((await manager.state(id)).status, "unavailable");
  await assert.rejects(manager.withSpriteSlot(randomUUID(), async () => {}), /session limit/);
  f.state.stopEvent = { type: "info" };
  await recover();
  assert.equal(saved().members[0].status, "stopped");
  assert.equal((await manager.state(id)).status, "exited");
  assert.equal(f.sprites.get(name)?.status, "stopped");
  assert.equal(f.calls.at(-1)?.method, "GET");
  assert.equal(f.calls.at(-1)?.url, "/v1/sprites/" + name);
  assert.ok(!f.calls.some(call => call.method === "DELETE"));
  assert.equal(f.calls.filter(call => call.url === "/v1/tokens/attenuate").length, 1);
});
