import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CONTEXT_PACK_SCHEMA_VERSION, contextPackHash, contextPackText, deliveredContextPack, sealContextPack } from "../packages/host/src/context-pack-text.js";
import { CONTEXT_PACK_LIMITS, CONTEXT_PACK_NOTE, FOCUSED_TESTS_NOTE, HOST_PATH, OMITTED_CREDENTIAL, buildContextPack, contextPackSources, finishContextPack, hostPathRoots, readRepositoryInstructions, type ContextPackSources } from "../packages/host/src/team-context-pack.js";
import { teamContext } from "../packages/host/src/team-prompts.js";
import type { TeamMember, TeamRun, TeamTask } from "../packages/host/src/team-types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import type { Config } from "../packages/host/src/types.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { token } from "./sprite-launch-fake.js";

const WORKSPACE = "/home/dev/team-workspaces/run1/repo";
const OWN_CWD = "/home/dev/team-workspaces/run1/work/member-a";
const OWN_SCRATCH = "/home/dev/team-workspaces/run1/scratch/member-a";
const OTHER_SCRATCH = "/home/dev/team-workspaces/run1/scratch/member-b";
const config = {
  stateDir: "/home/dev/state",
  runDir: "/home/dev/run",
  socketDir: "/home/dev/sockets",
  teams: { workspaceDir: "/home/dev/team-workspaces" },
  projects: [{ id: "example", path: "/home/dev/projects/example" }],
} as unknown as Config;

const task: TeamTask = {
  id: "t1", title: "Add the pack", instructions: "Build the context pack.", paths: ["packages/host/src/a.ts"], dependsOn: [],
  revision: 1, status: "running", memberId: "member-a",
};

function makeMember(over: Partial<TeamMember> = {}): TeamMember {
  return {
    runId: "00000000-0000-4000-8000-000000000011", memberId: "member-a", revision: 1, role: "implementer", taskId: "t1",
    sessionId: "session-a", title: "Implement t1", status: "running", cwd: OWN_CWD, scratchDirectory: OWN_SCRATCH,
    baseCommit: "a".repeat(40), prompt: "", cursor: 0, stopRequestId: "stop-a", ...over,
  } as TeamMember;
}

function makeRun(over: Partial<TeamRun> = {}, members: TeamMember[] = [makeMember(), makeMember({ memberId: "member-b", taskId: undefined, role: "reviewer", scratchDirectory: OTHER_SCRATCH })]): TeamRun {
  return smallRun({
    workspace: WORKSPACE,
    tasks: [task],
    members,
    linear: { status: "synced", checkedAt: "2026-11-01T00:00:00.000Z", issue: { id: "i1", identifier: "INF-1", url: "https://linear.example/INF-1", title: "Issue", description: "Issue body.", state: { name: "Todo", type: "unstarted" }, updatedAt: "2026-11-01T00:00:00.000Z" } },
    ...over,
  });
}

function sources(over: Partial<ContextPackSources["repositoryInstructions"]> = {}, brief: Partial<ContextPackSources["brief"]> = {}): ContextPackSources {
  return {
    brief: { role: "implementer", title: task.title, taskId: task.id, instructions: task.instructions, paths: task.paths, dependsOn: [], ...brief },
    repositoryInstructions: { path: "AGENTS.md", commit: "a".repeat(40), status: "present", text: "Repository rules.", bytes: 17, ...over } as ContextPackSources["repositoryInstructions"],
  };
}

function contextOf(run: TeamRun) {
  return teamContext(run, undefined, { checks: [{ command: "npm", args: ["run", "check"] }] }, "implementer");
}

function seal(run: TeamRun, src: ContextPackSources, memberId = "member-a", limit = CONTEXT_PACK_LIMITS.totalBytes) {
  const member = run.members.find(item => item.memberId === memberId)!;
  return finishContextPack(buildContextPack(contextOf(run), memberId, src), hostPathRoots(config, run, member), limit);
}

function reversed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversed);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reversed(item)]));
  return value;
}

test("the same inputs give the same bytes and hash, in any key order", () => {
  const run = makeRun();
  const first = seal(run, sources());
  const second = seal(run, sources());
  assert.equal(first.text, second.text);
  assert.equal(first.record.packHash, second.record.packHash);
  const shuffled = finishContextPack(reversed(buildContextPack(reversed(contextOf(run)), "member-a", sources())), hostPathRoots(config, run, run.members[0]!), CONTEXT_PACK_LIMITS.totalBytes);
  assert.equal(shuffled.text, first.text);
  assert.equal(shuffled.record.packHash, first.record.packHash);
  assert.equal(contextPackHash(JSON.parse(first.text)), first.record.packHash);
  assert.equal(first.record.bytes, Buffer.byteLength(first.text, "utf8"));
  assert.equal(first.record.schemaVersion, CONTEXT_PACK_SCHEMA_VERSION);
  assert.equal(contextPackText(JSON.parse(first.text)), first.text);
  assert.equal(JSON.stringify(first.pack, null, 2) + "\n", first.text);
  assert.equal(first.pack.packHash, first.record.packHash);
  assert.deepEqual((first.pack.hostNotes as Record<string, string>), { contextPack: CONTEXT_PACK_NOTE, focusedTests: FOCUSED_TESTS_NOTE });
});

test("a changed brief, issue text or AGENTS.md changes the hash, and Linear check times do not", () => {
  const run = makeRun();
  const base = seal(run, sources()).record.packHash;
  const changedBrief = seal(run, sources({}, { instructions: "Build something else." })).record.packHash;
  const changedAgents = seal(run, sources({ text: "Other repository rules." })).record.packHash;
  const issue = (run.linear as { issue: Record<string, unknown> }).issue;
  const changedIssue = seal(makeRun({ linear: { ...run.linear, issue: { ...issue, description: "A new issue body." } } as TeamRun["linear"] }), sources()).record.packHash;
  assert.equal(new Set([base, changedBrief, changedAgents, changedIssue]).size, 4);
  const retimed = seal(makeRun({ linear: { ...run.linear, checkedAt: "2027-01-01T00:00:00.000Z", retryAt: "2027-01-02T00:00:00.000Z" } as TeamRun["linear"] }), sources());
  assert.equal(retimed.record.packHash, base);
  assert.ok(!retimed.text.includes("checkedAt") && !retimed.text.includes("retryAt"));
});

test("the member's own recorded pack stays out of its hash and another member's goes in", () => {
  const record = { schemaVersion: 2, packHash: "c".repeat(64), bytes: 100 };
  const base = seal(makeRun(), sources());
  const own = seal(makeRun({}, [makeMember({ contextPack: record }), makeMember({ memberId: "member-b", taskId: undefined, role: "reviewer", scratchDirectory: OTHER_SCRATCH })]), sources());
  assert.equal(own.record.packHash, base.record.packHash);
  assert.ok(!own.text.includes(record.packHash));
  const other = seal(makeRun({}, [makeMember(), makeMember({ memberId: "member-b", taskId: undefined, role: "reviewer", scratchDirectory: OTHER_SCRATCH, contextPack: record })]), sources());
  assert.notEqual(other.record.packHash, base.record.packHash);
  assert.ok(other.text.includes(record.packHash));
});

test("deliveredContextPack returns the text only when it matches the recorded hash", () => {
  const sealed = seal(makeRun(), sources());
  assert.equal(deliveredContextPack(undefined, sealed.pack), undefined);
  assert.deepEqual(deliveredContextPack(sealed.record, sealed.pack), { ...sealed.record, text: sealed.text });
  assert.deepEqual(deliveredContextPack(sealed.record, { ...sealed.pack, title: "changed" }), sealed.record);
  assert.deepEqual(deliveredContextPack(sealed.record, "not an object"), sealed.record);
  assert.throws(() => sealContextPack("text"), TypeError);
});

test("a long AGENTS.md is cut on a code point boundary and listed in packNotes", () => {
  const text = "a" + "🧭".repeat(10240);
  assert.ok(Buffer.byteLength(text) > 40 * 1024);
  const sealed = seal(makeRun(), sources({ text, bytes: Buffer.byteLength(text) }));
  const instructions = sealed.pack.repositoryInstructions as { text: string; truncated: boolean };
  assert.ok(Buffer.byteLength(instructions.text) <= CONTEXT_PACK_LIMITS.repositoryInstructionsBytes);
  assert.ok(!instructions.text.includes("�"));
  assert.ok(text.startsWith(instructions.text));
  assert.ok(instructions.text.length > 0 && instructions.truncated);
  const notes = sealed.pack.packNotes as { truncated: { path: string; bytes: number; keptBytes: number }[] };
  assert.deepEqual(notes.truncated, [{ path: "/repositoryInstructions/text", bytes: Buffer.byteLength(text), keptBytes: Buffer.byteLength(instructions.text) }]);
  const long = "é".repeat(CONTEXT_PACK_LIMITS.linearDescriptionBytes);
  const issue = (makeRun().linear as { issue: Record<string, unknown> }).issue;
  const cutIssue = seal(makeRun({ linear: { status: "synced", issue: { ...issue, description: long } } as TeamRun["linear"] }), sources());
  const linearNotes = cutIssue.pack.packNotes as { truncated: { path: string }[] };
  assert.deepEqual(linearNotes.truncated.map(item => item.path), ["/linear/issue/description"]);
});

test("member reports over the limit are trimmed oldest first, and an oversized objective is refused", () => {
  const reports = Array.from({ length: 40 }, (_, index) => makeMember({
    memberId: `member-${index}`, role: "reviewer", taskId: undefined, status: "reported",
    contextPack: { schemaVersion: 2, packHash: String(index % 10).repeat(64), bytes: 10 },
    report: { kind: "result", summary: `report ${index} ` + "x".repeat(20000) } as unknown as TeamMember["report"],
  }));
  const run = makeRun({}, [makeMember(), ...reports]);
  const sealed = seal(run, sources());
  assert.ok(sealed.record.bytes <= CONTEXT_PACK_LIMITS.totalBytes);
  const notes = sealed.pack.packNotes as { trimmed: { section: string; entries: number }[] };
  assert.equal(notes.trimmed.length, 1);
  assert.equal(notes.trimmed[0]!.section, "memberReports");
  assert.ok(notes.trimmed[0]!.entries > 0);
  const entries = sealed.pack.memberReports as { memberId: string; report?: unknown; reportTrimmed?: true; contextPack?: unknown }[];
  const trimmed = entries.filter(entry => entry.reportTrimmed);
  assert.equal(trimmed.length, notes.trimmed[0]!.entries);
  assert.deepEqual(entries.filter(entry => !entry.report && entry.memberId !== "member-a").map(entry => entry.memberId), trimmed.map(entry => entry.memberId));
  assert.ok(trimmed.every(entry => entry.memberId.startsWith("member-") && entry.contextPack && !("report" in entry)));
  assert.equal(trimmed[0]!.memberId, "member-0");
  assert.ok(entries.at(-1)!.report);
  const refused = (): unknown => seal(makeRun({ objective: "x".repeat(CONTEXT_PACK_LIMITS.totalBytes + 1) }), sources());
  assert.throws(refused, error => error instanceof TeamError && error.status === 409 && error.code === "team-context-too-large");
});

test("credentials are omitted and host paths are replaced", () => {
  const key = ["-----BEGIN ", "PRIVATE", " KEY-----"].join("");
  const access = ["ghp", "_"].join("") + randomBytes(24).toString("hex");
  const instruction = `export TOKEN=${token}`;
  const description = `Use ${access} to call the API.`;
  const repositoryText = `Rules\n${key}\nbody`;
  const stateFile = `${config.stateDir}/runs/r1/file.json`;
  const homeFile = `${homedir()}/notes/todo.md`;
  const otherFile = `${OTHER_SCRATCH}/draft.txt`;
  const ownFile = `${OWN_CWD}/src/a.ts`;
  const paths = `Read ${stateFile}, ${homeFile} and (${otherFile}); edit --file=${ownFile}.`;
  const issue = (makeRun().linear as { issue: Record<string, unknown> }).issue;
  const run = makeRun({
    tasks: [{ ...task, instructions: `${instruction}\n${paths}` }],
    linear: { status: "synced", issue: { ...issue, description } } as TeamRun["linear"],
  });
  const member = run.members[0]!;
  const sealed = finishContextPack(buildContextPack(contextOf(run), "member-a", sources({ text: repositoryText }, { instructions: `${instruction}\n${paths}` })), hostPathRoots(config, run, member), CONTEXT_PACK_LIMITS.totalBytes);
  for (const planted of [token, access, key, stateFile, homeFile, otherFile]) assert.ok(!sealed.text.includes(planted), "the pack holds a planted string");
  assert.ok(!sealed.text.includes("PRIVATE KEY"));
  const notes = sealed.pack.packNotes as { omitted: { path: string; reason: string }[]; hostPaths: number };
  assert.deepEqual(notes.omitted.map(item => item.path), ["/assignmentBrief/instructions", "/linear/issue/description", "/repositoryInstructions/text", "/tasks/0/instructions"]);
  assert.ok(notes.omitted.every(item => item.reason === "credential"));
  assert.equal((sealed.pack.repositoryInstructions as { text: string }).text, OMITTED_CREDENTIAL);
  assert.equal((sealed.pack.linear as { issue: { description: string } }).issue.description, OMITTED_CREDENTIAL);
  const pathsOnly = finishContextPack(buildContextPack(contextOf(makeRun({ tasks: [{ ...task, instructions: paths }] })), "member-a", sources({}, { instructions: paths })), hostPathRoots(config, run, member), CONTEXT_PACK_LIMITS.totalBytes);
  const brief = pathsOnly.pack.assignmentBrief as { instructions: string };
  assert.equal(brief.instructions, `Read ${HOST_PATH}, ${HOST_PATH} and (${HOST_PATH}); edit --file=${ownFile}.`);
  assert.equal((pathsOnly.pack.packNotes as { hostPaths: number }).hostPaths, 6);
  assert.ok(!pathsOnly.text.includes(stateFile) && !pathsOnly.text.includes(homeFile) && !pathsOnly.text.includes(otherFile));
  assert.ok(pathsOnly.text.includes(ownFile));
});

test("a host path is replaced only when its whole token sits under a private root", () => {
  const roots = { privateRoots: ["/home/dev/state"], allowedRoots: ["/home/dev/state/own"] };
  const pack = { schemaVersion: 2, note: "/home/dev/state2/x /home/dev/state/own/y /home/dev/state/z. -C/home/dev/state/w", packNotes: { truncated: [], omitted: [], trimmed: [], hostPaths: 0, label: "/home/dev/state/q" } };
  const sealed = finishContextPack(pack, roots);
  assert.equal((sealed.pack as { note: string }).note, `/home/dev/state2/x /home/dev/state/own/y ${HOST_PATH}. -C${HOST_PATH}`);
  assert.equal((sealed.pack.packNotes as { hostPaths: number; label: string }).hostPaths, 2);
  assert.equal((sealed.pack.packNotes as { label: string }).label, "/home/dev/state/q");
  assert.equal(pack.packNotes.hostPaths, 0);
  assert.equal(pack.note.endsWith("-C/home/dev/state/w"), true);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" } }).trim();
}

function repository(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "context-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, "init", "-q");
  writeFileSync(join(dir, "README.md"), "readme\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
  const without = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "AGENTS.md"), "Use tabs.\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "second");
  return { dir, without, withFile: git(dir, "rev-parse", "HEAD") };
}

test("readRepositoryInstructions reports present, missing and unavailable", async t => {
  const repo = repository(t);
  assert.deepEqual(await readRepositoryInstructions(repo.dir, repo.withFile), { status: "present", text: "Use tabs.\n", bytes: 10 });
  assert.deepEqual(await readRepositoryInstructions(repo.dir, repo.without), { status: "missing" });
  assert.deepEqual(await readRepositoryInstructions(join(repo.dir, "absent"), repo.withFile), { status: "unavailable" });
  assert.deepEqual(await readRepositoryInstructions(repo.dir, "--version"), { status: "unavailable" });
  const large = "é".repeat(50000);
  writeFileSync(join(repo.dir, "AGENTS.md"), large);
  git(repo.dir, "commit", "-q", "-am", "large");
  const read = await readRepositoryInstructions(repo.dir, git(repo.dir, "rev-parse", "HEAD"));
  assert.equal(read.status, "present");
  if (read.status === "present") {
    assert.equal(read.bytes, Buffer.byteLength(large));
    assert.ok(Buffer.byteLength(read.text) <= 65536 && Buffer.byteLength(read.text) > 65530);
  }
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await readRepositoryInstructions(repo.dir, repo.withFile, undefined, controller.signal), { status: "unavailable" });
});

test("contextPackSources reads the member's task and survives a missing workspace", async t => {
  const repo = repository(t);
  const run = makeRun({ workspace: repo.dir });
  const got = await contextPackSources({ run, member: makeMember({ baseCommit: repo.withFile }) });
  assert.deepEqual(got.brief, { role: "implementer", title: task.title, taskId: "t1", instructions: task.instructions, paths: task.paths, dependsOn: [] });
  assert.deepEqual(got.repositoryInstructions, { path: "AGENTS.md", commit: repo.withFile, status: "present", text: "Use tabs.\n", bytes: 10 });
  const gone = await contextPackSources({ run: makeRun({ workspace: join(repo.dir, "absent") }), member: makeMember() });
  assert.equal(gone.repositoryInstructions.status, "unavailable");
  assert.equal(gone.brief.instructions, task.instructions);
  const scout = { id: "s1", title: "Look around", instructions: "Read the module." };
  const scouting = await contextPackSources({ run: makeRun({ workspace: repo.dir, discovery: { revision: 1, summary: "", tasks: [scout] } as TeamRun["discovery"] }), member: makeMember({ role: "scout", taskId: "s1", baseCommit: repo.without }) });
  assert.deepEqual(scouting.brief, { role: "scout", title: "Look around", taskId: "s1", instructions: "Read the module.", paths: [], dependsOn: [] });
  assert.equal(scouting.repositoryInstructions.status, "missing");
  const bare = await contextPackSources({ run: makeRun({ workspace: repo.dir }), member: makeMember({ role: "reviewer", taskId: undefined, title: "Review" }) });
  assert.deepEqual(bare.brief, { role: "reviewer", title: "Review", paths: [], dependsOn: [] });
});

test("teamContext copies a member's recorded context pack into memberReports", () => {
  const record = { schemaVersion: 2, packHash: "d".repeat(64), bytes: 321 };
  const run = makeRun({}, [makeMember({ contextPack: record }), makeMember({ memberId: "member-b", role: "reviewer", taskId: undefined })]);
  const reports = teamContext(run).memberReports;
  assert.deepEqual(reports[0]!.contextPack, record);
  assert.equal("contextPack" in reports[1]!, false);
});
