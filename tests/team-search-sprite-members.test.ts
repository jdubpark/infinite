import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { searchPolicy, step, type SearchEvent } from "../packages/host/src/search-engine.js";
import { SpriteChecks } from "../packages/host/src/sprites/check-run.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { TeamReplay } from "../packages/host/src/team-replay.js";
import { searchBackendKey } from "../packages/host/src/team-search-backend.js";
import { TeamSearchRuntime } from "../packages/host/src/team-search-runtime.js";
import type { TeamMember, TeamTask } from "../packages/host/src/team-types.js";
import { commit, git } from "./fixtures/sprite-collect.js";
import { launcherFixture } from "./fixtures/sprite-launcher.js";
import { limitLineup } from "./team-fixture.js";

async function contest(t: TestContext, primaryProvider: "codex" | "claude", options: { maxSprites?: number; missingConnector?: boolean; fallback?: boolean } = {}) {
  const fixture = await launcherFixture(t, undefined, { members: 0, parallelism: 2, maxSessions: 2, prepare: true });
  const { f, launcher, hostConfig, services, sprites, state, stored } = fixture;
  if (options.maxSprites) f.config.maxSprites = options.maxSprites;
  if (options.missingConnector) delete f.config.connectors.claude;
  const { run } = stored;
  const { baseCommit } = run;
  const { projectId } = run;
  run.lineup = structuredClone(limitLineup);
  const champion = run.lineup.implementers.find(profile => profile.provider === primaryProvider)!;
  const challenger = run.lineup.implementers.find(profile => profile.provider !== primaryProvider)!;
  if (options.fallback) {
    champion.limitFallback = "backup";
    run.lineup.fallbacks = [{ ...challenger, id: "backup", limitFallback: undefined }];
  }
  hostConfig.agents = { ...hostConfig.agents, codex: { command: "codex", args: [] } };
  hostConfig.projects[0]!.team = {
    checks: [], setup: { command: "node", args: ["-e", "const fs=require('fs'); fs.copyFileSync('tracked', '.git/setup')"] },
  };
  Object.assign(sprites, { golden: f.golden, checks: new SpriteChecks({ ...f.host, config: f.config, golden: f.golden }) });
  launcher["host"].replays.setupFor = TeamReplay.prototype.setupFor;
  let admitted = false;
  Object.assign(launcher["host"].searchRuntime, {
    findOpenMemberSearch: TeamSearchRuntime.prototype.findOpenMemberSearch,
    admitTaskSearch() { admitted = true; },
    dispatchEvent(_target: unknown, id: string, event: SearchEvent) {
      const previous = run.searches![0]!;
      assert.equal(id, previous.id);
      const result = step(previous, event, { now: new Date().toISOString(), policy: searchPolicy({ mode: "live", start: "together" }),
        checkMinutes: 1, otherSearchWide: false, candidates: [], spareWorkerSlots: 1, freeSessionSlots: 1, spareAttempts: 1, widened: [] });
      run.searches![0] = result.search;
      for (const decision of result.decisions) {
        if (decision.kind !== "stop") continue;
        for (const id of decision.memberIds) run.members.find(m => m.memberId === id)!.status = "stopped";
      }
      return result.search;
    },
  });
  const graphPath = join(hostConfig.stateDir, "graph.json");
  Object.assign(services, { graphs: {
    async refresh(_id: string, cwd: string, requestedHead: string) {
      const head = git(cwd, "rev-parse", "HEAD");
      writeFileSync(graphPath, JSON.stringify([head, readFileSync(join(cwd, ".git/setup"), "utf8")]));
      return { status: "ready", requestedHead, head, graphPath };
    },
  } });
  const task: TeamTask = { id: "edit", title: "Edit", instructions: "Edit tracked", paths: ["tracked"],
    dependsOn: [], revision: run.revision, status: "pending", agentProfileId: champion.id };
  run.tasks.push(task);
  launcher.prepareMember(stored, "implementer", task);
  await state.operation;
  const primary = run.members[0]!;
  writeFileSync(join(run.workspace, "tracked"), "newer");
  run.headCommit = commit(run.workspace);
  if (admitted) run.searches = [{ id: "contest", mode: "live", start: "together", state: "armed", decisionKey: task.id,
    spriteBackend: searchBackendKey(hostConfig, launcher["host"].options?.sprites, run),
    criterionId: "edit-check", command: "check-digest", baseCommit, contestants: [{ memberId: primary.memberId, profileId: champion.id }] }];
  const prepare = async () => {
    let prepared: TeamMember[] | undefined;
    launcher.prepareChallengers(stored, {
      task, baseCommit, signal: new AbortController().signal, eligible: () => [challenger],
      complete(members) { prepared = members; },
    });
    await state.operation;
    assert.ok(prepared);
    for (const member of prepared) run.searches![0]!.contestants.push({ memberId: member.memberId, profileId: challenger.id });
    return prepared;
  };
  return { ...fixture, run, task, primary, prepare, graphPath, projectId };
}

for (const provider of ["codex", "claude"] as const) {
  test(`a ${provider} primary and its challenger use the same base with separate host and Sprite contexts`, async t => {
    const { f, launcher, state, stored, run, primary, task, prepare, graphPath } = await contest(t, provider);
    const [challenger] = await prepare();
    assert.ok(challenger);
    assert.equal(task.memberId, primary.memberId);
    assert.notEqual(primary.cwd, challenger.cwd);
    assert.notEqual(run.headCommit, primary.baseCommit);
    assert.equal(git(challenger.cwd, "rev-parse", "HEAD"), primary.baseCommit);
    assert.deepEqual(JSON.parse(readFileSync(graphPath, "utf8")), [primary.baseCommit, "original"]);
    const [guest, host] = provider === "claude" ? [primary, challenger] : [challenger, primary];
    assert.ok(guest.prompt.includes(graphPath));
    await launcher.launch(stored, primary);
    await launcher.launch(stored, challenger);
    assert.deepEqual(state.hosts, ["codex"]);
    assert.ok(guest.sprite?.name);
    assert.equal(host.sprite, undefined);
    assert.equal(f.calls.filter(call => call.url.endsWith("/fork")).length, 1);
    const contextPath = ".git/infinite-team-context.json";
    const context = f.streams.find(item => item.command.argv.at(-1) === contextPath)!.bytes.toString();
    const launch = f.streams.find(item => item.command.argv.at(-1)?.endsWith("/launch.json"))!.bytes.toString();
    assert.equal(JSON.parse(context).memberBaseCommit, primary.baseCommit);
    assert.equal(JSON.parse(context).cwd, SPRITE_WORK);
    assert.equal(JSON.parse(context).scratchDirectory, SPRITE_SCRATCH);
    assert.equal(JSON.parse(context).assignment.memberId, guest.memberId);
    for (const privateValue of [host.memberId, graphPath, guest.cwd, run.workspace, "Repository graph checkpoint:"])
      assert.equal((context + launch).includes(privateValue), false, privateValue);
    assert.equal(existsSync(join(guest.cwd, contextPath)), false);
    assert.equal(readFileSync(join(host.cwd, contextPath), "utf8").includes(guest.memberId), false);
  });
}

test("a Sprite limit holds a challenger without a host launch or an extra reservation", async t => {
  const { f, launcher, state, stored, prepare } = await contest(t, "codex", { maxSprites: 2 });
  const [guest] = await prepare();
  assert.ok(guest);
  const other = f.host.ledger.begin({ kind: "check", checkId: "other" });
  await launcher.launch(stored, guest);
  assert.equal(guest.status, "queued");
  assert.equal(guest.sprite?.name, undefined);
  assert.equal(state.sessions.length, 0);
  assert.equal(f.host.ledger.records().length, 2);
  f.host.ledger.markDeleted(other.name);
  await launcher.launch(stored, guest);
  assert.equal(guest.status, "running");
  assert.ok(guest.sprite?.name);
  assert.deepEqual(state.hosts, []);
});

test("a queued Sprite contestant cannot move to the host when the project drops Sprite checks", async t => {
  const { launcher, state, stored, prepare, hostConfig, services } = await contest(t, "codex");
  const [guest] = await prepare();
  assert.ok(guest);
  delete hostConfig.sprites;
  delete services.sprites;
  await launcher.launch(stored, guest);
  assert.equal(guest.status, "stopped");
  assert.deepEqual(state.hosts, []);
  assert.equal(state.sessions.length, 0);
});

test("a private path releases the primary before the ordinary launcher chooses its placement", async t => {
  const { launcher, state, stored, primary, run, slots, projectId, hostConfig } = await contest(t, "claude");
  slots.projectContexts.setContext(projectId, `Read ${hostConfig.stateDir}/private`, 1, slots.projectContexts.context(projectId).bindingId!);
  await launcher.launch(stored, primary);
  assert.equal(run.searches![0]!.state, "abandoned");
  assert.equal(primary.status, "queued");
  assert.equal(primary.sprite, undefined);
  assert.equal(state.sessions.length, 0);
  await launcher.launch(stored, primary);
  assert.deepEqual(state.hosts, ["claude"]);
});

test("a limited host primary can use its approved fallback after leaving the search", async t => {
  const { launcher, state, stored, primary, run } = await contest(t, "codex", { fallback: true });
  state.limits = [{ provider: "codex", detectedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
    sessionId: "limited", confidence: "corroborated" }];
  await launcher.launch(stored, primary);
  assert.equal(run.searches![0]!.state, "abandoned");
  assert.equal(primary.modelProfile?.provider, "codex");
  assert.equal(state.sessions.length, 0);
  await launcher.launch(stored, primary);
  assert.equal(primary.modelProfile?.id, "backup");
  assert.equal(primary.status, "running");
  assert.ok(primary.sprite?.name);
  assert.deepEqual(state.hosts, []);
});

for (const guest of [false, true]) {
  test(`the host stops a ${guest ? "Sprite" : "host"} challenger if search ends during session creation`, async t => {
    const { launcher, state, stored, prepare, run, sprites } = await contest(t, guest ? "codex" : "claude");
    const [challenger] = await prepare();
    assert.ok(challenger);
    const host = launcher["host"];
    const stop: string[] = [];
    Object.assign(host, { stopped: async (member: TeamMember) => {
      assert.equal(state.sessions.length, 1);
      stop.push(member.memberId);
      member.status = "stopped";
      return { status: "exited" };
    } });
    const end = () => { host.searchRuntime.dispatchEvent(stored, run.searches![0]!.id, { kind: "halt", reason: "pause" }); };
    if (guest) {
      const launch = sprites.operations.launch.bind(sprites.operations);
      sprites.operations.launch = async input => { const result = await launch(input); end(); return result; };
    } else state.beforeHost = async () => end();
    await launcher.launch(stored, challenger);
    assert.equal(challenger.status, "stopped");
    assert.deepEqual(stop, [challenger.memberId]);
    assert.equal(state.records.at(-1)?.members.at(-1)?.status, "stopped");
  });
}

test("a closed search cannot hold its queued host primary after a configuration change", async t => {
  const { launcher, state, stored, primary, run, hostConfig, services } = await contest(t, "codex");
  run.searches![0]!.state = "abandoned";
  delete hostConfig.sprites;
  delete services.sprites;
  await launcher.launch(stored, primary);
  assert.equal(primary.status, "running");
  assert.deepEqual(state.hosts, ["codex"]);
});

test("a missing primary connector skips search admission and preserves ordinary placement", async t => {
  const { launcher, state, stored, primary, run } = await contest(t, "claude", { missingConnector: true });
  assert.equal(run.searches, undefined);
  await launcher.launch(stored, primary);
  assert.equal(primary.status, "running");
  assert.deepEqual(state.hosts, ["claude"]);
});

test("an admitted guest waits for its Antigravity connector without creating a host session", async t => {
  const { launcher, state, stored, primary, run, f, sprites, hostConfig } = await contest(t, "claude");
  f.config.golden!.agy = { version: "1.0.0", installer: ["install", "{version}"] };
  Object.assign(sprites, { agy: { ready: () => false } });
  primary.provider = "antigravity";
  run.searches![0]!.spriteBackend = searchBackendKey(hostConfig, launcher["host"].options?.sprites, run);
  await launcher.launch(stored, primary);
  assert.equal(primary.status, "queued");
  assert.match(run.reason ?? "", /Antigravity connector/);
  assert.equal(state.sessions.length, 0);
});

test("a search cannot prepare a Sprite challenger without its connector or a matching runtime", async t => {
  const { services, hostConfig, prepare, run, sprites } = await contest(t, "codex");
  const connectors = sprites.config.connectors;
  sprites.config.connectors = {};
  assert.deepEqual(await prepare(), []);
  sprites.config.connectors = connectors;
  hostConfig.sprites = { ...sprites.config, maxSprites: sprites.config.maxSprites + 1 };
  assert.deepEqual(await prepare(), []);
  hostConfig.sprites = sprites.config;
  delete services.sprites;
  assert.deepEqual(await prepare(), []);
  assert.equal(run.members.length, 1);
});

test("a private host path after a golden hold cannot redirect a search challenger to the host", async t => {
  const { launcher, state, stored, prepare, slots, hostConfig, projectId } = await contest(t, "codex");
  const [guest] = await prepare();
  assert.ok(guest);
  state.ready = false;
  await launcher.launch(stored, guest);
  assert.equal(guest.status, "queued");
  assert.ok(guest.sprite);
  slots.projectContexts.setContext(projectId, `Read ${hostConfig.stateDir}/private`, 1, slots.projectContexts.context(projectId).bindingId!);
  state.ready = true;
  await assert.rejects(launcher.launch(stored, guest), /Sprite/);
  assert.equal(state.sessions.length, 0);
  assert.ok(guest.sprite);
});
