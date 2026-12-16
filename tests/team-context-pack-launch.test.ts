import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { contextPackHash, contextPackText } from "../packages/host/src/context-pack-text.js";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { MemberPlans } from "../packages/host/src/sprites/member-source.js";
import { HOST_PATH, OMITTED_CREDENTIAL } from "../packages/host/src/team-context-pack.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import { prepareMemberWorkspace, TeamError } from "../packages/host/src/team-workspace.js";
import type { Stored } from "../packages/host/src/teams.js";
import { git } from "./fixtures/sprite-collect.js";
import { launcherFixture } from "./fixtures/sprite-launcher.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

const CONTEXT_FILE = ".git/infinite-team-context.json";
const AGENTS = "Repository rules for the fixture.\n\nRun one test file at a time.\n";

type Fixture = Awaited<ReturnType<typeof launcherFixture>>;
type Parsed = Record<string, unknown> & { packHash: string; schemaVersion: number; cwd: string; repositoryInstructions: { text?: string } };

function addTask(f: Fixture, instructions = "Change the fixture.") {
  const task = { id: "t1", title: "Change the fixture", instructions, paths: ["tracked"], dependsOn: [] as string[],
    revision: f.stored.run.revision, status: "running" as const, memberId: f.member.memberId };
  f.stored.run.tasks.push(task);
  f.member.taskId = task.id;
  return task;
}

function linearIssue(description: string): TeamRun["linear"] {
  return { status: "synced", issue: { id: "i1", identifier: "INF-1", url: "https://linear.example/INF-1", title: "Fixture issue",
    description, state: { name: "Todo", type: "unstarted" }, updatedAt: "2026-11-01T00:00:00.000Z" } };
}

function checkSealed(text: string, member: TeamMember) {
  const parsed = JSON.parse(text) as Parsed;
  assert.equal(contextPackText(parsed), text);
  assert.equal(contextPackHash(parsed), parsed.packHash);
  assert.ok(member.contextPack);
  assert.equal(parsed.packHash, member.contextPack.packHash);
  assert.equal(member.contextPack.bytes, Buffer.byteLength(text, "utf8"));
  assert.equal(member.contextPack.schemaVersion, 2);
  assert.equal(parsed.schemaVersion, 2);
  return parsed;
}

function startedRecord(f: Fixture) {
  const started = f.state.emitted.filter(item => item.kind === "member.started");
  assert.equal(started.length, 1);
  return started[0]!.data.contextPack;
}

function contextStream(f: Fixture) {
  const stream = f.f.streams.find(({ command }) => command.argv.at(-1) === CONTEXT_FILE);
  assert.ok(stream);
  return stream.bytes.toString("utf8");
}

test("a host member reads a sealed pack, and its record is saved before the session starts", async t => {
  const f = await launcherFixture(t, undefined, { prepare: true, agents: AGENTS });
  const { member, state, stored, launch } = f;
  member.role = "reviewer";
  git(member.cwd, "init", "-q");
  addTask(f);
  stored.run.linear = linearIssue("The issue text.");
  const file = join(member.cwd, ".git", "infinite-team-context.json");
  let beforeSession: Parsed | undefined;
  state.beforeHost = async target => {
    assert.ok(target.contextPack);
    assert.deepEqual(state.records.at(-1)?.members[0]?.contextPack, target.contextPack);
    beforeSession = JSON.parse(readFileSync(file, "utf8")) as Parsed;
    assert.equal(beforeSession.packHash, target.contextPack.packHash);
  };
  await launch();
  assert.equal(member.status, "running");
  assert.ok(beforeSession);
  assert.equal(state.sessions.length, 1);
  assert.equal(f.f.streams.some(({ command }) => command.argv.at(-1) === CONTEXT_FILE), false);

  const text = readFileSync(file, "utf8");
  const parsed = checkSealed(text, member);
  assert.equal(member.contextPack!.bytes, statSync(file).size);
  assert.equal(parsed.repositoryInstructions.text, AGENTS);
  assert.deepEqual(parsed.assignmentBrief, { role: "reviewer", title: "Change the fixture", taskId: "t1", instructions: "Change the fixture.", paths: ["tracked"], dependsOn: [] });
  assert.equal((parsed.linear as { issue: { description: string } }).issue.description, "The issue text.");
  assert.equal(parsed.cwd, member.cwd);
  assert.deepEqual(state.sessions.at(-1)!.contextPack, { ...member.contextPack, text });
  assert.deepEqual(state.records.at(-1)!.members[0]!.contextPack, member.contextPack);
  assert.deepEqual(startedRecord(f), member.contextPack);
});

test("a Sprite member receives the same sealed pack through the guest write", async t => {
  const f = await launcherFixture(t);
  const { member, state, stored, launch } = f;
  addTask(f);
  stored.run.linear = linearIssue("The issue text.");
  state.beforeHost = async () => assert.fail("The member runs on a Sprite");
  await launch();
  assert.ok(member.sprite?.name);
  assert.equal(member.status, "running");

  const text = contextStream(f);
  const parsed = checkSealed(text, member);
  assert.equal(parsed.cwd, SPRITE_WORK);
  assert.equal((parsed.linear as { issue: { description: string } }).issue.description, "The issue text.");
  const header = state.sessions.at(-1)!;
  assert.deepEqual(header.contextPack, { ...member.contextPack, text });
  assert.deepEqual(state.records.at(-1)!.members[0]!.contextPack, member.contextPack);
  assert.deepEqual(startedRecord(f), member.contextPack);

  const hosted = await launcherFixture(t);
  hosted.member.prompt = `Inspect ${hosted.hostConfig.socketDir}.`;
  git(hosted.member.cwd, "init", "-q");
  addTask(hosted);
  hosted.stored.run.linear = linearIssue("The issue text.");
  await hosted.launch();
  assert.equal(hosted.member.sprite, undefined);
  const hostedParsed = checkSealed(readFileSync(join(hosted.member.cwd, CONTEXT_FILE), "utf8"), hosted.member);
  assert.deepEqual(Object.keys(parsed).sort(), Object.keys(hostedParsed).sort());
});

test("a Sprite launch resumed after a restart delivers the pack it recorded", async t => {
  const f = await launcherFixture(t);
  const { member, state, sprites, options, launch } = f;
  addTask(f);
  state.failCreate = true;
  await assert.rejects(launch(), /API restart/);
  assert.ok(member.sprite?.name);
  const record = structuredClone(member.contextPack);
  assert.ok(record);
  const written = contextStream(f);
  assert.equal(contextPackHash(JSON.parse(written)), record.packHash);

  state.failCreate = false;
  sprites.plans = new MemberPlans(f.f.dir, f.f.key);
  sprites.operations = new SpriteLaunches(f.f.reopen(), new SpriteLaunchStore(f.f.dir, f.f.key), options);
  await launch();
  assert.equal(member.status, "running");
  assert.deepEqual(member.contextPack, record);
  const header = state.sessions.at(-1)!;
  assert.ok(header.contextPack?.text);
  assert.equal(header.contextPack.text, written);
  assert.equal(contextPackHash(JSON.parse(header.contextPack.text)), record.packHash);
  assert.deepEqual({ ...header.contextPack, text: undefined }, { ...record, text: undefined });
  assert.deepEqual(startedRecord(f), record);
});

test("a host member's recorded pack survives a host restart", async () => {
  const f = schedulerFixture();
  try {
    const memberId = randomUUID();
    const cwd = await prepareMemberWorkspace(f.run.workspace, memberId, f.run.baseCommit, f.config.teams?.commandPrefix);
    const member = { ...f.run.members[0]!, memberId, sessionId: randomUUID(), role: "implementer" as const, taskId: "a", cwd,
      status: "queued" as const, prompt: "Write a.txt in your clone and report the result." };
    f.run.members = [member];
    f.run.status = "implementing";
    f.run.tasks = [{ id: "a", title: "Write a", instructions: "Write a.txt", paths: ["a.txt"], dependsOn: [], revision: 1, status: "running", memberId }];
    f.writeTeam();
    const teams = f.openTeam();
    const first = teams as unknown as { step(stored: unknown): Promise<void>; record(id: string): Stored };
    await first.step(first.record(f.run.id));
    await teams.idle();
    assert.ok(f.launches.some(launch => launch.requestId === member.sessionId));

    const text = readFileSync(join(cwd, CONTEXT_FILE), "utf8");
    const saved = f.readRecord<{ run: TeamRun }>("team", f.run.id).run.members.find(item => item.memberId === memberId)!;
    const parsed = checkSealed(text, saved);
    assert.equal(parsed.cwd, cwd);

    const reopened = f.openTeam() as unknown as { record(id: string): Stored };
    const reloaded = reopened.record(f.run.id).run.members.find(item => item.memberId === memberId)!;
    assert.deepEqual(reloaded.contextPack, saved.contextPack);
    assert.equal(readFileSync(join(cwd, CONTEXT_FILE), "utf8"), text);
  } finally { f.close(); }
});

test("no delivered pack carries a credential, a host state path or a planted secret", async t => {
  const plant = {
    token: ["gh", "p_"].join("") + randomBytes(24).toString("hex"),
    keyHeader: ["-----BEG", "IN RSA PRIVATE ", "KEY-----"].join(""),
  };
  const agents = `${AGENTS}\n${plant.keyHeader}\n`;
  const description = `Use ${plant.token} to read the issue.`;

  const hosted = await launcherFixture(t, undefined, { prepare: true, agents });
  hosted.member.role = "reviewer";
  git(hosted.member.cwd, "init", "-q");
  const statePath = join(hosted.hostConfig.stateDir, "teams", "private-notes.json");
  addTask(hosted, `Read ${statePath} before you start.`);
  hosted.stored.run.linear = linearIssue(description);
  await hosted.launch();
  const hostText = readFileSync(join(hosted.member.cwd, CONTEXT_FILE), "utf8");
  checkSealed(hostText, hosted.member);
  const hostDelivered = hosted.state.sessions.at(-1)!.contextPack?.text;
  assert.equal(hostDelivered, hostText);

  const sprite = await launcherFixture(t, undefined, { prepare: true, agents });
  addTask(sprite);
  sprite.stored.run.linear = linearIssue(description);
  await sprite.launch();
  assert.ok(sprite.member.sprite?.name);
  const spriteText = contextStream(sprite);
  checkSealed(spriteText, sprite.member);
  assert.equal(sprite.state.sessions.at(-1)!.contextPack?.text, spriteText);

  for (const text of [hostText, spriteText]) {
    assert.equal(text.includes(plant.token), false);
    assert.equal(text.includes(plant.keyHeader), false);
    assert.ok(text.includes(OMITTED_CREDENTIAL));
    const parsed = JSON.parse(text) as Parsed;
    assert.equal(parsed.repositoryInstructions.text, OMITTED_CREDENTIAL);
    assert.equal((parsed.linear as { issue: { description: string } }).issue.description, OMITTED_CREDENTIAL);
  }
  assert.equal(hostText.includes(hosted.hostConfig.stateDir), false);
  assert.ok(hostText.includes(`Read ${HOST_PATH}`));
  assert.ok(JSON.parse(hostText).packNotes.hostPaths >= 1);
});

test("a pack that stays over the limit after trimming stops the launch", async t => {
  const f = await launcherFixture(t, undefined, { prepare: true });
  const { member, state, stored, launch } = f;
  member.role = "reviewer";
  git(member.cwd, "init", "-q");
  addTask(f, "x".repeat(600 * 1024));
  stored.run.linear = linearIssue("The issue text.");
  await assert.rejects(launch(), (error: unknown) => error instanceof TeamError && error.code === "team-context-too-large");
  assert.equal(member.status, "queued");
  assert.equal(member.contextPack, undefined);
  assert.equal(existsSync(join(member.cwd, CONTEXT_FILE)), false);
  assert.equal(state.sessions.length, 0);
});
