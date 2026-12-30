import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { hostProcesses } from "../packages/host/src/process-census.js";
import type { ReadOutput } from "../packages/host/src/read-request.js";
import { isReadOnlyPinnedScoutProvider, prepareSharedReadWorkspace, sharedReadBasePath, sharedReadStagingPath } from "../packages/host/src/scout-workspace.js";
import type { TeamCommand, TeamMember, TeamReport } from "../packages/host/src/team-types.js";
import { assertMemberReadOnly, prepareMemberWorkspace, removeTeamWorkspace, teamGitArgs, teamGitEnvironment, writeTeamContext } from "../packages/host/src/team-workspace.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import type { Provider, TeamLaunchScope } from "../packages/host/src/types.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { waitFor } from "./helpers.js";
import { rand } from "./outcome-sim-script.js";

const contextFile = (id: string) => `.git/infinite-team-context-${id}.json`;
const legacyContext = ".git/infinite-team-context.json";
const entries = (path: string) => existsSync(path) ? readdirSync(path).sort() : [];

function openPool(outputs: ReadOutput[], concurrency: number, provider: Provider = "codex") {
  const f = schedulerFixture();
  const { workspace, id } = f.run;
  const commit = f.run.baseCommit!;
  const root = dirname(workspace), base = join(root, "read-bases", commit);
  const marker = join(root, "setup-called");
  f.config.projects[0]!.team = { checks: [], setup: { command: "touch", args: [marker] } };
  f.config.teams!.stallMinutes = 60;
  f.run.provider = provider;
  f.run.headCommit = commit;
  f.writeTeam();
  const headers = new Map<string, string | undefined>();
  const create = f.manager.createTeamSession;
  f.manager.createTeamSession = async (request, assignment, cwd, profile, _root?: string, _trusted?: boolean, header?: TeamLaunchScope) => {
    headers.set(assignment.memberId, header?.teamContextPath);
    return create(request, assignment, cwd, profile);
  };
  const inspected: string[] = [];
  const options: TeamServiceOptions = { processes: { ...hostProcesses, census: async (_witness, directory) => {
    inspected.push(directory);
    const active = host.stored.run.members.some(member => member.role === "scout" && member.status === "running" && member.cwd === directory);
    return { ok: true, findings: active ? [{ pid: 99, reason: "working-directory" }] : [] };
  } } };
  function open() {
    const service = f.openTeam(options);
    const scheduler = service as unknown as { record(id: string): Stored; step(stored: Stored): Promise<void> };
    const stored = scheduler.record(id);
    const tick = async () => {
      await scheduler.step(stored);
      assert.notEqual(stored.run.status, "blocked", stored.run.reason);
    };
    const settle = () => waitFor(async () => !stored.pending || stored.run.status === "blocked", Boolean, 30000);
    return { service, stored, tick, settle };
  }
  let host = open();
  function report(member: TeamMember, report: TeamReport) {
    f.report(member.sessionId, { requestId: randomUUID(), runId: id, memberId: member.memberId, revision: member.revision, report });
  }
  report(host.stored.run.members[0]!, { kind: "read", summary: "Inspect the repository", concurrency, phases: [{
    id: "review", steps: outputs.map((output, i) => ({
      id: `step-${i}`, title: `Module ${i}`, instructions: `Inspect module ${i} for callers.`, output,
    })),
  }] });
  const scouts = async () => {
    await host.tick();
    await host.settle();
    return host.stored.run.members.filter(member => member.role === "scout");
  };
  const running = (count: number, excluding?: string) => waitFor(async () => (await scouts())
    .filter(member => member.status === "running" && member.memberId !== excluding), members => members.length === count, 30000);
  const stop = async () => { await host.service.close(); await host.service.idle(); };
  const reopen = async () => { await stop(); host = open(); };
  async function reopenDuringPreparation(siblings: number, sharedRestoreDirectory: boolean) {
    const saved = await waitFor(async () => {
      await host.tick();
      const active = host.stored.run.members.filter(member => member.role === "scout" && member.status === "running");
      if (host.stored.pending?.readClone && active.length === siblings) return f.readRecord<Stored>("team", id);
      await host.settle();
    }, Boolean, 30000);
    assert.ok(saved?.pending);
    const { readClone, source } = saved.pending;
    assert.ok(readClone);
    const live = saved.run.members.filter(member => member.role === "scout" && member.status === "running");
    assert.equal(live.length, siblings);
    assert.ok(live.every(member => member.cwd === base));
    const staging = join(root, "read-bases", `.tmp-${readClone.memberId}`);
    assert.equal(source?.memberId, readClone.memberId, "restore attribution");
    assert.equal(source?.cwd, staging, "restore attribution");
    await host.settle();
    await stop();
    if (sharedRestoreDirectory) readClone.directory = sharedReadBasePath(workspace, commit);
    f.writeRecord("team", id, saved);
    host = open();
    await host.tick();
    if (sharedRestoreDirectory) {
      assert.equal(inspected[0], base);
      assert.equal(host.stored.census?.state, "in-use");
    }
    assert.notEqual(host.stored.pending?.id, saved.pending.id, "restore attribution: a sibling blocked recovery");
    assert.equal(inspected[0], staging, "restore attribution");
    assert.equal(readClone.directory, staging, "restore attribution");
    await host.settle();
    const readers = await running(siblings + 1);
    assert.ok(live.every(member => readers.some(reader => reader.memberId === member.memberId)), "restore attribution");
    assert.ok(readers.some(reader => reader.taskId === readClone.taskId), "restore attribution");
    return readers;
  }
  return { f, workspace, root, commit, base, marker, headers, inspected, running, scouts, report, stop, reopen, reopenDuringPreparation,
    close: async () => { await stop(); f.close(); } };
}

test("concurrent pool scouts share the checkout and receive only their own context path without project setup", async t => {
  const outputs: ReadOutput[] = ["findings", "list", "locations"];
  const pool = openPool(outputs, 3);
  t.after(pool.close);
  const { f, root, base, commit, marker, headers } = pool;
  const readers = await pool.running(3);
  assert.deepEqual(entries(join(root, "read-bases")), [commit]);
  assert.deepEqual(entries(join(root, "members")), []);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(base, legacyContext)), false);
  for (const [index, reader] of readers.entries()) {
    assert.equal(reader.cwd, base);
    const path = contextFile(reader.memberId);
    const launch = f.launches.find(launch => launch.requestId === reader.sessionId);
    assert.ok(launch && launch.prompt.includes(path));
    assert.ok(!launch.prompt.includes(legacyContext));
    assert.equal(headers.get(reader.memberId), path);
    const file = join(base, path);
    assert.equal(lstatSync(file).mode & 0o777, 0o400);
    const context = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(context.assignment.memberId, reader.memberId);
    assert.equal(context.readOutput, outputs[index]);
  }
});

for (const provider of ["antigravity", "opencode"] as const) {
  test(`${provider} scouts launch in isolated checkouts with separate default context files`, async t => {
    const pool = openPool(["findings", "list"], 2, provider);
    t.after(pool.close);
    const readers = await pool.running(2);
    assert.deepEqual(entries(join(pool.root, "read-bases")), []);
    assert.equal(existsSync(pool.marker), false);
    for (const reader of readers) {
      assert.equal(reader.provider, provider);
      assert.equal(reader.cwd, join(pool.root, "members", reader.memberId));
      assert.equal(pool.headers.get(reader.memberId), undefined);
      const context = JSON.parse(readFileSync(join(reader.cwd, legacyContext), "utf8"));
      assert.equal(context.assignment.memberId, reader.memberId);
    }
    writeFileSync(join(readers[0]!.cwd, "external.txt"), "external edit");
    assert.equal(existsSync(join(readers[1]!.cwd, "external.txt")), false);
  });
}

test("a dirty shared checkout stays intact while the replacement scout gets a clean isolated clone", async t => {
  const pool = openPool(["findings", "list"], 2, "claude");
  t.after(pool.close);
  const { f, base, root, marker, headers } = pool;
  const [original, sibling] = await pool.running(2);
  assert.ok(original && sibling);
  const otherFile = join(base, contextFile(sibling.memberId));
  const previous = readFileSync(otherFile, "utf8");
  writeFileSync(join(base, "unexpected.txt"), "external edit");
  f.exitWithoutNativeSession(original.sessionId);
  const running = await pool.running(2, original.memberId);
  const replacement = running.find(member => member.taskId === original.taskId);
  assert.ok(replacement);
  assert.equal(replacement.cwd, join(root, "members", replacement.memberId));
  assert.equal(existsSync(join(replacement.cwd, "unexpected.txt")), false);
  assert.equal(headers.get(replacement.memberId), undefined);
  const context = JSON.parse(readFileSync(join(replacement.cwd, legacyContext), "utf8"));
  assert.equal(context.assignment.memberId, replacement.memberId);
  assert.equal(context.readOutput, "findings");
  assert.equal(readFileSync(join(base, "unexpected.txt"), "utf8"), "external edit");
  assert.equal(readFileSync(otherFile, "utf8"), previous);
  assert.equal(existsSync(marker), false);
});

for (const wrapped of [false, true]) {
  test(`scout preparation survives a cancelled waiter and run removal clears read bases (prefix=${wrapped})`, async t => {
    const f = schedulerFixture();
    t.after(() => f.close());
    const { workspace } = f.run, commit = f.run.baseCommit!;
    const root = dirname(workspace), log = join(dirname(root), "commands");
    const prefix = wrapped ? { command: "sh", args: ["-c", 'echo "$@" >> "$0"; exec "$@"', log] } : undefined;
    const first = new AbortController();
    const cancelled = prepareSharedReadWorkspace(workspace, commit, prefix, first.signal, "first");
    const other = prepareSharedReadWorkspace(workspace, commit, prefix, undefined, "second");
    first.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    const base = await other;
    assert.equal(base, join(root, "read-bases", commit));
    assert.deepEqual(entries(join(root, "read-bases")), [commit]);
    await removeTeamWorkspace(root, prefix, undefined, dirname(root));
    assert.equal(existsSync(root), false);
    if (wrapped) {
      const commands = readFileSync(log, "utf8").split("\n");
      const clones = commands.filter(line => line.includes(" clone "));
      assert.equal(clones.length, 1);
      assert.ok(clones[0]!.endsWith(join(root, "read-bases", ".tmp-first")));
      assert.ok(commands.some(line => line.startsWith("rm -rf -- ") && line.includes("read-bases")));
    }
  });
}

test("cancelling every waiter drains staging and permits a fresh preparation", async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const { workspace } = f.run, commit = f.run.baseCommit!;
  const parent = join(workspace, "..", "read-bases");
  const controllers = [new AbortController(), new AbortController()];
  const pending = controllers.map(({ signal }) => prepareSharedReadWorkspace(workspace, commit, undefined, signal));
  for (const controller of controllers) controller.abort();
  await Promise.all(pending.map(result => assert.rejects(result, { name: "AbortError" })));
  assert.deepEqual(entries(parent), []);
  assert.equal(await prepareSharedReadWorkspace(workspace, commit), join(parent, commit));
  assert.deepEqual(entries(parent), [commit]);
});

for (const competitor of ["checkout", "link"] as const) {
  test(`a ${competitor} that appears during a preparation is refused and kept, and the prepared clone is removed`, async t => {
    const f = schedulerFixture();
    t.after(() => f.close());
    const { workspace } = f.run, commit = f.run.baseCommit!;
    const parent = join(workspace, "..", "read-bases"), target = join(parent, commit);
    const other = await prepareMemberWorkspace(workspace, "other", commit, undefined, undefined, { readOnly: true });
    const pending = prepareSharedReadWorkspace(workspace, commit, { command: "env", args: [] });
    assert.equal(existsSync(target), false);
    if (competitor === "link") symlinkSync(other, target);
    else renameSync(other, target);
    const inode = lstatSync(target).ino;
    assert.equal(await pending, undefined);
    assert.equal(lstatSync(target).ino, inode);
    assert.deepEqual(entries(parent), [commit]);
  });
}

for (const origin of ["planted with a hidden edit", "planted with another worktree", "left by an earlier host process", "swapped after the host published it"] as const) {
  test(`a shared checkout ${origin} is refused, although Git reports it clean, and stays as it was`, async t => {
    const f = schedulerFixture();
    t.after(() => f.close());
    const { workspace } = f.run, target = (commit: string) => join(workspace, "..", "read-bases", commit);
    writeFileSync(join(workspace, "source.txt"), "committed\n");
    git(workspace, "add", "source.txt");
    git(workspace, "commit", "-m", "Add a source file");
    const commit = git(workspace, "rev-parse", "HEAD"), base = target(commit);
    if (origin === "swapped after the host published it") {
      assert.equal(await prepareSharedReadWorkspace(workspace, commit), base);
      assert.equal(await prepareSharedReadWorkspace(workspace, commit), base, "the host's own checkout is reused");
      renameSync(base, join(workspace, "..", "moved"));
    } else mkdirSync(dirname(base));
    const copy = await prepareMemberWorkspace(workspace, "copy", commit, undefined, undefined, { readOnly: true });
    const edited = origin !== "left by an earlier host process";
    if (edited) {
      if (origin === "planted with another worktree") git(copy, "config", "core.worktree", workspace);
      else git(copy, "update-index", "--skip-worktree", "source.txt");
      writeFileSync(join(copy, "source.txt"), "planted\n");
    }
    renameSync(copy, base);
    const { ino } = lstatSync(base);
    await assertMemberReadOnly(base, commit);
    for (const prefix of [undefined, { command: "env", args: [] }]) assert.equal(await prepareSharedReadWorkspace(workspace, commit, prefix), undefined);
    assert.equal(lstatSync(base).ino, ino);
    assert.equal(readFileSync(join(base, "source.txt"), "utf8"), edited ? "planted\n" : "committed\n");
    assert.deepEqual(entries(dirname(base)), [commit]);
  });
}

test("scouts launch in fresh isolated checkouts when a member planted the shared one", async t => {
  const pool = openPool(["findings", "list"], 2);
  t.after(pool.close);
  const { workspace, root, base, commit } = pool;
  mkdirSync(dirname(base));
  const copy = await prepareMemberWorkspace(workspace, "copy", commit, undefined, undefined, { readOnly: true });
  writeFileSync(join(copy, "planted.txt"), "planted\n");
  writeFileSync(join(copy, ".git/info/exclude"), "planted.txt\n");
  renameSync(copy, base);
  await assertMemberReadOnly(base, commit);
  for (const reader of await pool.running(2)) {
    assert.equal(reader.cwd, join(root, "members", reader.memberId));
    assert.equal(existsSync(join(reader.cwd, "planted.txt")), false);
    assert.equal(git(reader.cwd, "rev-parse", "HEAD"), commit);
  }
  assert.equal(readFileSync(join(base, "planted.txt"), "utf8"), "planted\n");
});

for (const state of ["queued", "running"] as const) {
  test(`a scout ${state} in a shared checkout of another host process ${state === "queued" ? "launches" : "is replaced"} in an isolated copy`, async t => {
    const pool = openPool(["findings"], 1);
    t.after(pool.close);
    const { f, workspace, root, base, commit, headers } = pool;
    const [first] = await waitFor(pool.scouts, scouts => scouts.some(scout => scout.status === state), 30000);
    assert.equal(first!.cwd, base);
    renameSync(base, join(root, "earlier"));
    const prepare = `import { prepareSharedReadWorkspace } from ${JSON.stringify(new URL("../packages/host/src/scout-workspace.ts", import.meta.url).href)};
      await prepareSharedReadWorkspace(...process.argv.slice(1));`;
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", prepare, workspace, commit]);
    await assertMemberReadOnly(base, commit);
    await pool.reopen();
    if (state === "running") {
      f.config.teams!.stallMinutes = 5;
      const [prior, next] = await waitFor(pool.scouts, scouts => scouts.length === 2, 30000);
      f.config.teams!.stallMinutes = 60;
      assert.equal(prior!.cwd, base, "a launched scout keeps its directory");
      assert.equal(next!.stalledSourceMemberId, first!.memberId);
    }
    const [scout] = await pool.running(1, state === "running" ? first!.memberId : undefined);
    assert.equal(scout!.cwd, join(root, "members", scout!.memberId));
    assert.equal(git(scout!.cwd, "rev-parse", "HEAD"), commit);
    assert.equal(headers.get(scout!.memberId), undefined);
    assert.ok(existsSync(join(scout!.cwd, legacyContext)));
  });
}

test("invalid pins and unsafe parents are rejected and corrupt or linked bases are left untouched", async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const { workspace } = f.run, commit = f.run.baseCommit!;
  const parent = join(workspace, "..", "read-bases");
  assert.throws(() => sharedReadBasePath(workspace, "../integration"), { status: 409, code: "invalid-commit" });
  assert.throws(() => sharedReadStagingPath(workspace, "../integration"), { status: 409, code: "invalid-workspace" });
  assert.equal(sharedReadBasePath(workspace, "a".repeat(64)), join(parent, "a".repeat(64)));
  mkdirSync(parent);
  const stale = join(parent, ".tmp-stale");
  mkdirSync(stale);
  writeFileSync(join(stale, "retained"), "existing work");
  await assert.rejects(prepareSharedReadWorkspace(workspace, commit, undefined, undefined, "stale"), { code: "workspace-exists" });
  assert.equal(readFileSync(join(stale, "retained"), "utf8"), "existing work");
  symlinkSync(workspace, join(parent, commit));
  assert.equal(await prepareSharedReadWorkspace(workspace, commit), undefined);
  assert.ok(lstatSync(join(parent, commit)).isSymbolicLink());
  const corrupt = "b".repeat(40);
  mkdirSync(join(parent, corrupt, ".git"), { recursive: true });
  assert.equal(await prepareSharedReadWorkspace(workspace, corrupt), undefined);
  assert.ok(existsSync(join(parent, corrupt)));
  const other = join(dirname(workspace), "other", "integration");
  mkdirSync(other, { recursive: true });
  symlinkSync(parent, join(other, "..", "read-bases"));
  await assert.rejects(prepareSharedReadWorkspace(other, commit), { code: "team-root-unsafe" });
});

const mutations = {
  legacyContextFilename: "context isolation",
  alwaysIsolated: "clean reuse",
  skipDirtyFallback: "dirty fallback",
  sharedRestoreDirectory: "restore attribution",
  nonPinnedShared: "provider isolation",
  skipReadBasesCleanup: "run cleanup",
} as const;
type Fault = keyof typeof mutations;
type Operation =
  | { kind: "race"; pin: number; wrapped: boolean; waiters: number; abort: number[] }
  | { kind: "prepare" | "write" | "isolate" | "dirty" | "fallback"; pin: number; wrapped: boolean }
  | { kind: "restore" | "replace" | "finish" | "remove" };

function schedule(seed: number) {
  const random = rand(seed);
  const siblings = random.int(1, 2);
  const pinned = random.pick(["claude", "codex"] as const);
  const unpinned = random.pick(["antigravity", "opencode"] as const);
  const wrappedRace = random.int(0, 1), dirty = random.int(0, 1);
  const operations: Operation[] = [];
  for (const pin of [0, 1]) {
    const waiters = random.int(2, 5);
    const survivor = random.int(0, waiters - 1);
    const candidates = Array.from({ length: waiters }, (_, i) => i).filter(i => i !== survivor);
    const abort = candidates.filter(() => random.chance(0.5));
    if (!abort.length) abort.push(random.pick(candidates));
    operations.push({ kind: "race", pin, wrapped: pin === wrappedRace, waiters, abort });
    for (let extra = random.int(1, 2); extra > 0; extra--)
      operations.push({ kind: "prepare", pin, wrapped: random.chance(0.5) });
    operations.push({ kind: "write", pin, wrapped: random.chance(0.5) });
  }
  operations.push({ kind: "isolate", pin: random.int(0, 1), wrapped: random.chance(0.5) },
    { kind: "dirty", pin: dirty, wrapped: false },
    { kind: "fallback", pin: dirty, wrapped: random.chance(0.5) },
    { kind: "prepare", pin: 1 - dirty, wrapped: random.chance(0.5) });
  const restart = random.int(1, operations.length - 1);
  operations.splice(restart, 0, { kind: "restore" });
  const replace = random.int(restart + 1, operations.length);
  operations.splice(replace, 0, { kind: "replace" });
  operations.splice(random.int(replace + 1, operations.length), 0, { kind: "finish" });
  operations.push({ kind: "remove" });
  return { siblings, pinned, unpinned, operations };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", teamGitArgs(cwd, args), { cwd, encoding: "utf8", env: teamGitEnvironment() }).trim();
}

function createPins(workspace: string) {
  const tree = git(workspace, "rev-parse", "HEAD^{tree}");
  return [0, 1].map(index => {
    const commit = git(workspace, "commit-tree", tree, "-p", "HEAD", "-m", `Scout revision ${index}`);
    git(workspace, "update-ref", `refs/heads/scout-${index}`, commit);
    return commit;
  });
}

async function race(workspace: string, commit: string, prefix: TeamCommand | undefined, op: Extract<Operation, { kind: "race" }>) {
  const target = join(workspace, "..", "read-bases", commit);
  assert.equal(existsSync(target), false, "a creation race requires a fresh commit");
  const waiters = Array.from({ length: op.waiters }, () => new AbortController());
  const pending = waiters.map(({ signal }, i) => prepareSharedReadWorkspace(workspace, commit, prefix, signal, `race-${op.pin}-${i}`));
  for (const index of op.abort) waiters[index]!.abort();
  const results = await Promise.allSettled(pending);
  for (const [i, result] of results.entries()) {
    if (op.abort.includes(i)) {
      assert.ok(result.status === "rejected" && result.reason?.name === "AbortError", "waiter cancellation");
    } else {
      assert.equal(result.status, "fulfilled", "a sibling cancellation stopped a live waiter");
      assert.equal(result.value, target, "clean reuse");
    }
  }
  assert.equal(git(target, "rev-parse", "HEAD"), commit, "clean reuse");
}

async function simulate(seed: number, fault?: Fault) {
  const { operations, pinned, unpinned, siblings } = schedule(seed);
  const pool = openPool(Array<ReadOutput>(siblings + 2).fill("findings"), siblings + 1, pinned);
  const { f, workspace, root, base, commit } = pool;
  const parent = dirname(base);
  const published = new Map<string, number>();
  const contexts = new Map<string, { file: string; output: ReadOutput; previous?: string }>();
  let dirty: string | undefined;
  let readers: TeamMember[] = [];
  let removed = false;

  function remember(memberId: string, cwd: string, output: ReadOutput, shared: boolean) {
    const file = join(cwd, shared ? contextFile(memberId) : legacyContext);
    const existing = contexts.get(memberId);
    if (existing) assert.equal(existing.file, file, "context isolation");
    else contexts.set(memberId, { file, output });
  }

  function check(where: string) {
    if (removed) {
      assert.equal(existsSync(parent), false, `run cleanup: ${where}`);
      assert.equal(existsSync(root), false, `run cleanup: ${where}`);
      return;
    }
    assert.deepEqual(entries(parent), [...published.keys()].sort(), `clean reuse: ${where}`);
    for (const [pin, inode] of published) {
      const cwd = join(parent, pin);
      assert.equal(lstatSync(cwd).ino, inode, `clean reuse: ${where}`);
      assert.equal(existsSync(join(cwd, "unexpected.txt")), dirty === pin, `dirty fallback: ${where}`);
      assert.equal(existsSync(join(cwd, legacyContext)), false, `context isolation: ${where}`);
    }
    for (const [id, expected] of contexts) {
      assert.ok(existsSync(expected.file), `context isolation: ${where}`);
      const bytes = readFileSync(expected.file, "utf8");
      const context = JSON.parse(bytes);
      assert.equal(context.assignment.memberId, id, `context isolation: ${where}`);
      assert.equal(context.readOutput, expected.output, `context isolation: ${where}`);
      if (expected.previous !== undefined) assert.equal(bytes, expected.previous, `sibling preservation: ${where}`);
      expected.previous = bytes;
    }
    assert.equal(existsSync(pool.marker), false, `scout setup: ${where}`);
  }

  try {
    const pins = createPins(workspace);
    for (const [step, op] of operations.entries()) {
      const where = `seed ${seed}, step ${step} (${op.kind})`;
      if ("pin" in op) {
        const pin = pins[op.pin]!, target = join(parent, pin);
        const prefix = op.wrapped ? { command: "env", args: [] } : undefined;
        if (op.kind === "race") {
          await race(workspace, pin, prefix, op);
          published.set(pin, lstatSync(target).ino);
        } else if (op.kind === "write") {
          await Promise.all((["list", "locations"] as const).map(async readOutput => {
            const memberId = `reader-${step}-${readOutput}`;
            const context = { assignment: { memberId }, readOutput };
            remember(memberId, target, readOutput, true);
            if (fault === "legacyContextFilename") await writeTeamContext(target, context, prefix);
            else await writeTeamContext(target, context, prefix, undefined, memberId);
          }));
        } else if (op.kind === "dirty") {
          writeFileSync(join(target, "unexpected.txt"), "external edit");
          dirty = pin;
        } else {
          const memberId = `reader-${step}`;
          const provider = op.kind === "isolate" ? unpinned : pinned;
          const share = fault === "nonPinnedShared" || (fault !== "alwaysIsolated" && isReadOnlyPinnedScoutProvider(provider));
          let cwd = share ? await prepareSharedReadWorkspace(workspace, pin, prefix, undefined, memberId) : undefined;
          if (!cwd && (!share || fault !== "skipDirtyFallback"))
            cwd = await prepareMemberWorkspace(workspace, memberId, pin, prefix, undefined, { readOnly: true });
          const expected = op.kind === "prepare" ? target : join(root, "members", memberId);
          const invariant = op.kind === "prepare" ? "clean reuse" : op.kind === "isolate" ? "provider isolation" : "dirty fallback";
          assert.equal(cwd, expected, `${invariant}: ${where}`);
          if (op.kind !== "prepare") {
            assert.equal(existsSync(join(cwd, "unexpected.txt")), false, `${invariant}: ${where}`);
            assert.equal(git(cwd, "rev-parse", "HEAD"), pin, `${invariant}: ${where}`);
            await writeTeamContext(cwd, { assignment: { memberId }, readOutput: "findings" }, prefix);
            remember(memberId, cwd, "findings", false);
          }
        }
      } else if (op.kind === "remove") {
        await pool.stop();
        if (fault === "skipReadBasesCleanup") {
          for (const entry of readdirSync(root)) {
            if (entry !== "read-bases") rmSync(join(root, entry), { recursive: true, force: true });
          }
        } else await removeTeamWorkspace(root, undefined, undefined, dirname(root));
        removed = true;
      } else {
        if (op.kind === "restore") {
          readers = await pool.reopenDuringPreparation(siblings, fault === "sharedRestoreDirectory");
          published.set(commit, lstatSync(base).ino);
        } else {
          const prior = readers.at(-1)!;
          if (op.kind === "replace") f.exitWithoutNativeSession(prior.sessionId);
          else pool.report(prior, { kind: "findings", summary: "Checked this module.",
            evidence: [{ source: "source", observation: "The module exports a function." }] });
          readers = await pool.running(siblings + 1, prior.memberId);
          assert.equal(readers.some(reader => reader.taskId === prior.taskId), op.kind === "replace", where);
        }
        for (const reader of readers) {
          assert.equal(reader.cwd, base, `clean reuse: ${where}`);
          remember(reader.memberId, base, "findings", true);
        }
      }
      check(where);
    }
  } finally { await pool.close(); }
}

test("seeded scout checkout races, replacements and service reopens in one process reject production-path mutations", async t => {
  const seed = Number(process.env.SCOUT_WORKSPACE_SEED ?? 0x51c0);
  t.diagnostic(`SCOUT_WORKSPACE_SEED=${seed} ${JSON.stringify(schedule(seed))}`);
  await simulate(seed);
  for (const fault of Object.keys(mutations) as Fault[]) {
    await t.test(fault, async () => {
      await assert.rejects(simulate(seed, fault), { name: "AssertionError", message: new RegExp(mutations[fault]) });
    });
  }
});
