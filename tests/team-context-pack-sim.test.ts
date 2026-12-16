import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { contextPackHash, contextPackText, type ContextPackRecord } from "../packages/host/src/context-pack-text.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { MemberPlans } from "../packages/host/src/sprites/member-source.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { commit, git } from "./fixtures/sprite-collect.js";
import { launcherFixture } from "./fixtures/sprite-launcher.js";
import { random } from "./fixtures/sprite-reconcile.js";

const CONTEXT_FILE = ".git/infinite-team-context.json";
const seeds = [574, 575, 576, 577, 578];
const mutations = ["recorded", "canonical", "saved-first", "journaled", "restart"] as const;
type Mutation = typeof mutations[number];
type Delivered = Partial<ContextPackRecord> & { text?: string };
type Coverage = { sprite: number; host: number; held: number; failed: number; restarts: number; restartsWithPacks: number; resumed: number; agents: number; steps: number };

function seedList() {
  const chosen = process.env.TEAM_CONTEXT_PACK_SIM_SEED;
  return chosen === undefined ? seeds : [Number(chosen)];
}

function recordOf(pack: Delivered | undefined) {
  return pack ? { schemaVersion: pack.schemaVersion, packHash: pack.packHash, bytes: pack.bytes } : undefined;
}

function hashOf(text: string) {
  try { return contextPackHash(JSON.parse(text)); } catch { return undefined; }
}

function agentsText(version: number) {
  return "Repository rules, version " + version + ".\n\nRun one test file at a time.\n";
}

function linearIssue(description: string): TeamRun["linear"] {
  return { status: "synced", issue: { id: "i1", identifier: "INF-1", url: "https://linear.example/INF-1", title: "Fixture issue",
    description, state: { name: "Todo", type: "unstarted" }, updatedAt: "2026-11-01T00:00:00.000Z" } };
}

function flipDigit(hash: string) {
  return (hash[0] === "0" ? "1" : "0") + hash.slice(1);
}

function tamper(text: string) {
  const at = Math.floor(text.length / 2);
  return text.slice(0, at) + (text[at] === "x" ? "y" : "x") + text.slice(at + 1);
}

async function simulateSeed(t: TestContext, initial: number, coverage: Coverage, mutation?: Mutation) {
  const pick = random(Math.imul(initial, 0x9e3779b1) >>> 0);
  const n = 6 + pick(3), steps = 30 + pick(11);
  t.diagnostic("Context pack seed " + initial + (mutation ? " with the " + mutation + " mutation" : "") + ": " + n + " members, " + steps + " steps");
  const f = await launcherFixture(t, undefined, { prepare: true, agents: agentsText(0), members: n, parallelism: n, maxSessions: n + 2 });
  const { f: fake, state, stored, launcher, sprites, options } = f;
  const members = f.members;
  fake.config.maxSprites = fake.host.gate.status().liveCount + n + 2;
  const workspace = stored.run.workspace;
  const root = dirname(members[0].cwd);
  const host = launcher as unknown as { host: { save(target: Stored): void } };
  const save = () => host.host.save(stored);
  if (mutation === "saved-first") {
    const original = host.host.save.bind(host.host);
    host.host.save = target => {
      original(target);
      for (const member of state.records.at(-1)!.members) delete member.contextPack;
    };
  }

  members.forEach((member, index) => {
    if (index > 0 && pick(3) > 0) member.role = "reviewer";
    if (member.role !== "implementer") git(member.cwd, "init", "-q");
    const task = { id: "task-" + index, title: "Change module " + index, instructions: "Change module " + index + " first version", paths: ["src/" + index],
      dependsOn: [] as string[], revision: 1, status: "running" as const, memberId: member.memberId };
    stored.run.tasks.push(task);
    member.taskId = task.id;
  });
  stored.run.linear = linearIssue("Issue text, version 0");
  save();

  let violation: string | undefined;
  const fail = (text: string) => { violation ??= text; };
  const delivered = new Map<string, string>();
  const resumed = new Map<string, string>();
  let checked = 0, version = 0, pendingBase: string | undefined;

  const queued = () => stored.run.members.filter(member => member.status === "queued");
  const sessionText = (member: TeamMember) => member.sprite ? delivered.get(member.memberId) : readFileSync(join(member.cwd, CONTEXT_FILE), "utf8");

  function verify() {
    for (const member of stored.run.members) {
      const record = member.contextPack;
      if (member.status === "running" && !record) fail("recorded: running member " + member.memberId + " has no recorded context pack");
      if (!record) continue;
      const text = sessionText(member);
      if (text === undefined) {
        if (member.status === "running") fail("recorded: no delivered pack for running member " + member.memberId);
        continue;
      }
      let parsed: { packHash?: string };
      try { parsed = JSON.parse(text) as { packHash?: string }; } catch { fail("recorded: the pack delivered to " + member.memberId + " is not JSON"); continue; }
      if (hashOf(text) !== record.packHash || parsed.packHash !== record.packHash)
        fail("recorded: " + member.memberId + " recorded " + record.packHash + " but was delivered " + hashOf(text) + " and its own packHash " + parsed.packHash);
      const checkedText = mutation === "canonical" ? JSON.stringify(parsed) : text;
      if (contextPackText(parsed) !== checkedText) fail("canonical: the pack delivered to " + member.memberId + " is not its canonical text");
      if (Buffer.byteLength(checkedText, "utf8") !== record.bytes) fail("canonical: " + member.memberId + " recorded " + record.bytes + " bytes but was delivered " + Buffer.byteLength(checkedText, "utf8"));
    }
    const entries = state.sessionSaves.slice(checked);
    checked = state.sessionSaves.length;
    for (const entry of entries) {
      if (!entry.live || !entry.header.contextPack) continue;
      if (JSON.stringify(entry.saved?.contextPack) !== JSON.stringify(recordOf(entry.header.contextPack)))
        fail("saved-first: the latest saved copy of " + entry.memberId + " carries " + JSON.stringify(entry.saved?.contextPack) + " when its session was created");
    }
    for (const entry of entries) {
      if (!entry.live) continue;
      const pack = entry.header.contextPack;
      if (!pack) { fail("journaled: the header for " + entry.memberId + " carries no context pack"); continue; }
      const text = mutation === "journaled" && pack.text !== undefined ? tamper(pack.text) : pack.text;
      if (JSON.stringify(recordOf(pack)) !== JSON.stringify(recordOf(entry.live))) fail("journaled: the header record for " + entry.memberId + " differs from the member's");
      if (text === undefined || hashOf(text) !== pack.packHash || Buffer.byteLength(text, "utf8") !== pack.bytes)
        fail("journaled: the journaled text for " + entry.memberId + " does not hash to its packHash");
    }
    assert.ok(!violation, violation);
  }

  async function launchOne(member: TeamMember) {
    if (pendingBase && !member.contextPack && !member.sprite) {
      member.baseCommit = pendingBase;
      pendingBase = undefined;
      save();
    }
    const streams = fake.streams.length;
    if (resumed.has(member.memberId)) coverage.resumed++;
    try { await launcher.launch(stored, member); } finally {
      for (const stream of fake.streams.slice(streams)) {
        if (stream.command.argv.at(-1) !== CONTEXT_FILE) continue;
        const text = stream.bytes.toString("utf8");
        delivered.set(member.memberId, text);
        const recorded = resumed.get(member.memberId);
        if (recorded !== undefined) {
          if (hashOf(text) !== recorded) fail("restart: the resumed launch of " + member.memberId + " streamed " + hashOf(text) + " instead of the recorded " + recorded);
        }
      }
    }
    if (member.status === "running") {
      resumed.delete(member.memberId);
      coverage[member.sprite ? "sprite" : "host"]++;
      if (mutation === "recorded" && member.contextPack) member.contextPack.packHash = flipDigit(member.contextPack.packHash);
    }
  }

  function change(kind: number) {
    version++;
    if (kind === 0) {
      const target = queued()[pick(queued().length)];
      const task = stored.run.tasks.find(item => item.memberId === target?.memberId);
      if (task) task.instructions = "Change " + task.id + ", version " + version;
    } else if (kind === 1) {
      stored.run.linear = linearIssue("Issue text, version " + version);
    } else {
      writeFileSync(join(workspace, "AGENTS.md"), agentsText(version));
      pendingBase = commit(workspace);
      coverage.agents++;
    }
    save();
  }

  async function restart() {
    const before = new Map(stored.run.members.map(member => [member.memberId, structuredClone(member.contextPack)]));
    const reloaded = JSON.parse(JSON.stringify(state.records.at(-1))) as TeamRun;
    if (mutation === "restart") {
      const hit = reloaded.members.find(member => member.contextPack);
      if (hit) delete hit.contextPack;
    }
    stored.run = reloaded;
    members.splice(0, members.length, ...reloaded.members);
    sprites.plans = new MemberPlans(fake.dir, fake.key);
    const reopened = fake.reopen();
    await reopened.gate.refresh();
    sprites.operations = new SpriteLaunches(reopened, new SpriteLaunchStore(fake.dir, fake.key), options);
    coverage.restarts++;
    for (const member of reloaded.members) {
      if (JSON.stringify(member.contextPack) !== JSON.stringify(before.get(member.memberId))) fail("restart: " + member.memberId + " reloaded " + JSON.stringify(member.contextPack) + " instead of " + JSON.stringify(before.get(member.memberId)));
      if (member.contextPack) coverage.restartsWithPacks++;
      if (member.contextPack && member.sprite?.name && member.status === "queued") resumed.set(member.memberId, member.contextPack.packHash);
    }
  }

  for (let step = 0; step < steps; step++) {
    coverage.steps++;
    const operation = pick(8);
    const open = queued();
    if (operation <= 2) change(operation);
    else if (operation === 3) change(pick(3));
    else if (operation === 4 && open.length) await launchOne(open[pick(open.length)]);
    else if (operation === 5) {
      const target = open.find(member => member.role === "implementer" && !member.sprite?.name);
      if (!target) { if (open.length) await launchOne(open[0]); }
      else {
        state.ready = false;
        try { await launchOne(target); } finally { state.ready = true; }
        assert.equal(target.status, "queued");
        coverage.held++;
        change(pick(3));
        await launchOne(target);
      }
    } else if (operation === 6 && open.length) {
      const target = open[pick(open.length)];
      coverage.failed++;
      if (target.role === "implementer") {
        state.failCreate = true;
        try { await assert.rejects(launchOne(target), /API restart/); } finally { state.failCreate = false; }
      } else {
        state.beforeHost = async () => { throw new Error("host session refused"); };
        try { await assert.rejects(launchOne(target), /host session refused/); } finally { state.beforeHost = async () => {}; }
      }
    } else if (operation === 7) await restart();
    verify();
  }
  for (const member of queued()) await launchOne(member);
  verify();
  assert.ok(!queued().length, "members never started");
}

async function simulate(t: TestContext, mutation?: Mutation) {
  const coverage: Coverage = { sprite: 0, host: 0, held: 0, failed: 0, restarts: 0, restartsWithPacks: 0, resumed: 0, agents: 0, steps: 0 };
  for (const seed of seedList()) await simulateSeed(t, seed, coverage, mutation);
  t.diagnostic("Coverage " + JSON.stringify(coverage));
  assert.ok(coverage.sprite > 0 && coverage.host > 0, "no seed launched both placements");
  assert.ok(coverage.held > 0 && coverage.failed > 0 && coverage.agents > 0, "no seed held a launch, failed a session or changed AGENTS.md");
  assert.ok(coverage.restartsWithPacks > 0 && coverage.resumed > 0, "no seed restarted with a recorded pack and resumed a Sprite launch");
}

test("seeded context pack launches record, deliver and journal the same pack for Sprite and host members across restarts", { timeout: 240000 }, async t => {
  await simulate(t);
});

for (const mutation of mutations) {
  test("the context pack simulator detects a " + mutation + " fault", { timeout: 240000 }, async t => {
    await assert.rejects(simulate(t, mutation), { message: new RegExp("^" + mutation + ":") });
  });
}
