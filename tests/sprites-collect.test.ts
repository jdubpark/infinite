import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { collectManifest } from "../packages/host/src/sprites/collect.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SpriteLedger } from "../packages/host/src/sprites/ledger.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import type { SpriteCommand, SpritesApi } from "../packages/host/src/sprites/types.js";
import { TeamPermissionAgent, type PermissionHost } from "../packages/host/src/team-permission-agent.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import { assertMemberReadOnly, assertMemberScope, captureMemberResult, prepareMemberScratch, TeamError } from "../packages/host/src/team-workspace.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function commit(cwd: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "fixture");
  return git(cwd, "rev-parse", "HEAD");
}

function setup(t: TestContext) {
  const f = schedulerFixture();
  t.after(() => f.close());
  const run = f.run, member = run.members[0]!;
  const root = dirname(run.workspace), guest = join(root, "guest"), scratch = join(root, "temporary");
  mkdirSync(scratch);
  mkdirSync(join(root, "members"));
  writeFileSync(join(run.workspace, ".gitignore"), "ignored\n");
  writeFileSync(join(run.workspace, "tracked"), "original");
  writeFileSync(join(run.workspace, "remove"), "old");
  const base = commit(run.workspace);
  run.headCommit = run.baseCommit = member.baseCommit = base;
  member.cwd = join(root, "members", member.memberId);
  for (const path of [guest, member.cwd]) {
    git(root, "clone", "-q", "--no-local", "--", run.workspace, path);
    git(path, "checkout", "--detach", "-q", base);
  }
  mkdirSync(f.config.stateDir, { recursive: true });
  const reopen = () => new SpriteLedger(f.config.stateDir, f.key, "test-");
  const ledger = reopen();
  const { name } = ledger.begin({ kind: "team-member", runId: run.id, memberId: member.memberId });
  ledger.markLive(name);
  member.sprite = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  const counts = { manifests: 0, bundles: 0, checkpoints: 0, stops: 0 };
  const faults = { missing: false, offline: false, manifest: "", loseCheckpointReply: false, corruptScratch: "" };
  const checkpoints = new Set<string>();
  const ownerLabel = "owner";
  const argv = (id: string, input: SpriteCommand) => {
    assert.equal(id, name);
    assert.equal(input.user, "agent");
    assert.equal(input.cwd, SPRITE_WORK);
    return input.argv.map(arg => arg === SPRITE_SCRATCH ? scratch : arg);
  };
  const api: Pick<SpritesApi, "exec" | "openExec" | "getSprite" | "listCheckpoints" | "checkpoint" | "stopSprite"> = {
    async exec(id, input) {
      const [program, ...args] = argv(id, input);
      if (faults.offline) throw new Error("unreachable");
      const files = args.includes(scratch);
      if (!files) counts.manifests++;
      const result = spawnSync(program, args, { cwd: guest, encoding: "utf8", timeout: 15000, maxBuffer: input.maxOutputBytes });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return { exitStatus: result.status!, stdout: (files ? faults.corruptScratch : faults.manifest) || result.stdout,
        stderr: result.stderr, truncated: false };
    },
    async openExec(id, input) {
      const [program, ...args] = argv(id, input);
      counts.bundles++;
      const child = spawn(program, args, { cwd: guest, timeout: 15000 });
      const exit = new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", status => resolve(status ?? -1));
      });
      return { sessionId: "collect", stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exit,
        end() { child.stdin.end(); }, async kill() { child.kill("SIGKILL"); } };
    },
    async getSprite(id) { return faults.missing ? undefined : { name: id, labels: [ownerLabel], status: "running" }; },
    async listCheckpoints() { return [...checkpoints].map(id => ({ id })); },
    async checkpoint(id, checkpoint) {
      assert.equal(id, name);
      counts.checkpoints++;
      assert.ok(!checkpoints.has(checkpoint));
      checkpoints.add(checkpoint);
      if (faults.loseCheckpointReply) throw new Error("reply lost");
    },
    async stopSprite(id, options) {
      assert.equal(id, name);
      assert.equal(options?.cold, true);
      assert.equal(checkpoints.size, 1);
      counts.stops++;
    },
  };
  const sprites = { api, ledger, ownerLabel, launches: { active: new Set<string>() }, bindMembers() {} };
  const work = new SpriteMemberWork(sprites);
  return { f, run, member, name, base, guest, scratch, api, sprites, work, ledger, reopen, counts, faults };
}

test("a clean Sprite, a host member and an unreserved placement send no bundle", async t => {
  const s = setup(t);
  const { work, member, counts, base } = s;
  const placement = member.sprite!;
  delete member.sprite;
  await work.collect(s, member);
  member.sprite = { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  await work.collect(s, member);
  assert.equal(counts.manifests, 0);
  member.sprite = placement;
  await work.collect(s, member);
  assert.equal(counts.manifests, 1);
  assert.equal(counts.bundles, 0);
  await assertMemberReadOnly(member.cwd, base);
  assert.equal(await captureMemberResult(member.cwd, base), undefined);
});

test("a committed change moves host HEAD and a returned base removes the old work without a new bundle", async t => {
  const s = setup(t);
  const { work, member, counts, guest, base } = s;
  writeFileSync(join(guest, "new"), "committed");
  const head = commit(guest);
  await work.collect(s, member);
  assert.equal(counts.bundles, 1);
  assert.equal(git(member.cwd, "rev-parse", "HEAD"), head);
  assert.equal(git(member.cwd, "status", "--porcelain"), "");
  assert.equal(readFileSync(join(member.cwd, "new"), "utf8"), "committed");
  await assert.rejects(assertMemberReadOnly(member.cwd, base), { code: "read-only-role-changed-files" });
  git(guest, "checkout", "--detach", "-q", base);
  await work.collect(s, member);
  assert.equal(counts.bundles, 1);
  assert.ok(!existsSync(join(member.cwd, "new")));
  await assertMemberReadOnly(member.cwd, base);
});

test("a prefixed mirror preserves the original HEAD, deletes files and captures the equivalent host result", async t => {
  const s = setup(t);
  const { member, base, guest, sprites } = s;
  const log = join(dirname(guest), "commands");
  const work = new SpriteMemberWork(sprites, () => ({
    command: "/bin/sh", args: ["-eu", "-c", 'echo "$1" >> "$0"; exec "$@"', log],
  }));
  writeFileSync(join(guest, "tracked"), "committed");
  const head = commit(guest);
  writeFileSync(join(guest, "tracked"), "staged");
  git(guest, "add", "tracked");
  const index = git(guest, "write-tree");
  writeFileSync(join(guest, "tracked"), "working");
  writeFileSync(join(guest, "untracked"), Buffer.from([0, 255, 10]));
  writeFileSync(join(guest, "ignored"), "secret");
  rmSync(join(guest, "remove"));
  await work.collect(s, member);
  assert.equal(git(guest, "write-tree"), index);
  assert.equal(git(guest, "rev-parse", "HEAD"), head);
  assert.equal(git(member.cwd, "rev-parse", "HEAD"), head);
  assert.equal(git(member.cwd, "write-tree"), git(guest, "rev-parse", "refs/infinite/collect^{tree}"));
  assert.equal(readFileSync(join(member.cwd, "tracked"), "utf8"), "working");
  assert.deepEqual(readFileSync(join(member.cwd, "untracked")), Buffer.from([0, 255, 10]));
  for (const path of ["ignored", "remove"]) assert.ok(!existsSync(join(member.cwd, path)));
  assert.match(readFileSync(log, "utf8"), /^git$/m);
  await assert.rejects(assertMemberScope(member.cwd, base, ["tracked"]), { code: "task-scope-violation" });
  const paths = ["tracked", "untracked", "remove"];
  const actual = await captureMemberResult(member.cwd, base, paths);
  const expected = await captureMemberResult(guest, base, paths);
  assert.ok(actual && expected);
  for (const suffix of ["^{tree}", "^"]) assert.equal(git(member.cwd, "rev-parse", actual + suffix), git(guest, "rev-parse", expected + suffix));
});

test("concurrent reads share the transfer, and a changed dirty tree at the same HEAD gets a fresh bundle", async t => {
  const s = setup(t);
  const { work, member, guest, counts } = s;
  const path = join(guest, "tracked");
  writeFileSync(path, "first");
  await Promise.all(Array.from({ length: 4 }, () => work.collect(s, member)));
  assert.equal(counts.manifests, 1);
  assert.equal(counts.bundles, 1);
  await work.collect(s, member);
  assert.equal(counts.manifests, 2);
  assert.equal(counts.bundles, 1);
  writeFileSync(path, "second");
  await work.collect(s, member);
  assert.equal(counts.bundles, 2);
  assert.equal(readFileSync(join(member.cwd, "tracked"), "utf8"), "second");
});

test("the guest collect ignores a repository hook that would reject its temporary ref", async t => {
  const s = setup(t);
  const hooks = join(dirname(s.guest), "hooks");
  mkdirSync(hooks);
  symlinkSync("/bin/false", join(hooks, "reference-transaction"));
  git(s.guest, "config", "core.hooksPath", hooks);
  assert.throws(() => git(s.guest, "update-ref", "refs/infinite/probe", s.base));
  writeFileSync(join(s.guest, "tracked"), "changed");
  await s.work.collect(s, s.member);
  assert.equal(git(s.member.cwd, "write-tree"), git(s.guest, "rev-parse", "refs/infinite/collect^{tree}"));
  assert.equal(git(s.guest, "rev-parse", "HEAD"), s.base);
});

test("a rewritten history is refused even if the guest lies about ancestry", async t => {
  const s = setup(t);
  const { api, work, member, base, guest, name, faults } = s;
  git(guest, "checkout", "--orphan", "other");
  commit(guest);
  const manifest = await collectManifest(api, name, base);
  assert.equal(manifest.baseIsAncestor, false);
  await assert.rejects(work.collect(s, member), { code: "workspace-operation-failed" });
  faults.manifest = JSON.stringify({ ...manifest, baseIsAncestor: true });
  await assert.rejects(work.collect(s, member), TeamError);
  assert.equal(git(member.cwd, "rev-parse", "HEAD"), base);
});

test("uncommitted files inside a nested repository prevent a partial result", async t => {
  const s = setup(t);
  const nested = join(s.guest, "nested");
  mkdirSync(nested);
  git(nested, "init", "-q");
  writeFileSync(join(nested, "tracked"), "clean");
  commit(nested);
  writeFileSync(join(nested, "untracked"), "pending");
  const manifest = await collectManifest(s.api, s.name, s.base);
  assert.deepEqual(manifest.untrackedNested, ["nested"]);
  await assert.rejects(s.work.collect(s, s.member), { code: "nested-repository" });
  assert.equal(s.counts.bundles, 0);
  assert.ok(!existsSync(join(s.member.cwd, "nested")));
});

test("unreachable, invalid or inconsistent results cannot run a stale host read", async t => {
  const s = setup(t);
  const { api, work, member, base, guest, name, faults } = s;
  const valid = await collectManifest(api, name, base);
  writeFileSync(join(guest, "tracked"), "delta");
  let reads = 0;
  const consume = work.result(s, member, async () => { reads++; return captureMemberResult(member.cwd, base); });
  const signal = new AbortController().signal;
  faults.missing = true;
  await assert.rejects(consume(signal), { code: "sprite-unavailable" });
  faults.missing = false;
  faults.offline = true;
  await assert.rejects(consume(signal), { code: "sprite-unavailable" });
  faults.offline = false;
  for (const invalid of ["{}", "not JSON", JSON.stringify({ ...valid, head: "-bad" }), JSON.stringify({ ...valid, treeChanged: true })]) {
    faults.manifest = invalid;
    await assert.rejects(consume(signal), { code: "sprite-collect-invalid" });
  }
  assert.equal(reads, 0);
  assert.equal(readFileSync(join(member.cwd, "tracked"), "utf8"), "original");
  faults.manifest = "";
  assert.ok(await consume(signal));
  assert.equal(reads, 1);
});

test("scratch evidence refreshes independently, excludes links and refuses traversal and oversized input", async t => {
  const s = setup(t);
  const { member, run, scratch, faults, work } = s;
  const target = member.scratchDirectory = prepareMemberScratch(run.workspace, member.memberId);
  mkdirSync(join(scratch, "scripts"));
  const source = join(scratch, "scripts", "probe.sh");
  writeFileSync(source, "echo ok");
  symlinkSync(source, join(scratch, "alias"));
  symlinkSync(join(scratch, "scripts"), join(scratch, "dir"));
  await work.collect(s, member);
  assert.equal(readFileSync(join(target, "scripts", "probe.sh"), "utf8"), "echo ok");
  assert.deepEqual(git(member.cwd, "status", "--porcelain"), "");
  assert.ok(!existsSync(join(target, "alias")) && !existsSync(join(target, "dir")));
  rmSync(target, { recursive: true });
  await work.collect(s, member);
  assert.equal(readFileSync(join(target, "scripts", "probe.sh"), "utf8"), "echo ok");
  rmSync(source);
  await work.collect(s, member);
  assert.ok(!existsSync(join(target, "scripts", "probe.sh")));
  faults.corruptScratch = JSON.stringify([["../escape", "YWJj"]]);
  await assert.rejects(work.collect(s, member), { code: "sprite-scratch-invalid" });
  assert.ok(!existsSync(join(dirname(target), "escape")));
  faults.corruptScratch = "";
  writeFileSync(source, Buffer.alloc(4 * 1024 * 1024 + 1));
  await assert.rejects(work.collect(s, member), { code: "sprite-scratch-invalid" });
});

test("permission evidence follows a live Sprite script without changing the provider prompt", async t => {
  const s = setup(t);
  const { member, run, scratch, work, faults } = s;
  member.scratchDirectory = prepareMemberScratch(run.workspace, member.memberId);
  const command = "bash " + SPRITE_SCRATCH + "/probe.sh";
  const input = { command };
  const stored: Stored = { run, fingerprint: "fixture", receipts: {}, prepared: true };
  class Review extends TeamPermissionAgent {
    read() {
      return this.workspaceEvidence(stored, member, { id: 1, kind: "permission", title: "Run", source: "hook",
        tool: { name: "Bash", inputComplete: true, input }, options: [], acceptsText: false }, member.cwd);
    }
  }
  const review = new Review({ memberWork: work, prefixFor: () => undefined } as unknown as PermissionHost);
  for (const body of ["echo one", "echo two"]) {
    writeFileSync(join(scratch, "probe.sh"), body);
    const { evidence } = await review.read();
    assert.equal(evidence.files[0]?.path, "@scratch/0/probe.sh");
    assert.equal(evidence.files[0]?.content, body);
    assert.equal(input.command, command);
  }
  faults.offline = true;
  await assert.rejects(review.read(), { code: "sprite-unavailable" });
});

test("a stopped replacement source saves the guest's work before a scope check without an operation source", async t => {
  const s = setup(t);
  const { member, work, base, guest } = s;
  member.status = "stopped";
  writeFileSync(join(guest, "outside"), "pending");
  const operation = work.withSource(s, member, () => work.result(s, undefined, signal => assertMemberScope(member.cwd, base, ["tracked"], undefined, signal)));
  await assert.rejects(operation(new AbortController().signal), { code: "task-scope-violation" });
  assert.equal(git(member.cwd, "show", "infinite-wip:outside"), "pending");
});

test("a reported result integrates the Sprite's work through the team scheduler", async t => {
  const s = setup(t);
  const { f, run, member, guest, sprites } = s;
  member.role = "implementer";
  member.status = "reported";
  member.taskId = "change";
  member.report = { kind: "result", summary: "Updated the tracked file." };
  run.status = "implementing";
  run.tasks.push({ id: member.taskId, title: "Update", instructions: "Update the tracked file.", paths: ["tracked"],
    dependsOn: [], memberId: member.memberId, revision: run.revision, status: "running" });
  f.state.status = "exited";
  f.writeTeam();
  writeFileSync(join(guest, "tracked"), "from the Sprite");
  const options: TeamServiceOptions = { sprites: sprites as unknown as SpritesService };
  const service = f.openTeam(options);
  try {
    service.start();
    const deadline = Date.now() + 15_000;
    let stored: Stored;
    do {
      await new Promise(resolve => setTimeout(resolve, 50));
      stored = f.readRecord<Stored>("team", run.id);
    } while (stored.run.tasks[0].status !== "integrated" && stored.run.status !== "blocked" && Date.now() < deadline);
    assert.equal(stored.run.tasks[0].status, "integrated", stored.run.reason);
    assert.equal(git(run.workspace, "show", "HEAD:tracked"), "from the Sprite");
    assert.equal(git(member.cwd, "show", "infinite-result:tracked"), "from the Sprite");
  } finally { await service.close(); }
});

test("a cancelled team recovers its stopped Sprite and retires it once, even across a lost checkpoint response", async t => {
  const s = setup(t);
  const { f, run, member, name, guest, sprites, reopen, counts, faults } = s;
  run.status = "cancelled";
  member.status = "stopped";
  f.state.status = "exited";
  f.writeTeam();
  writeFileSync(join(guest, "unpublished"), "save me");
  let now = Date.now();
  const pass = async () => {
    const options: TeamServiceOptions = { sprites: { ...sprites, ledger: reopen() } as unknown as SpritesService, now: () => now };
    const service = f.openTeam(options);
    try { service.start(); await service.idle(); }
    finally { await service.close(); }
  };
  faults.loseCheckpointReply = true;
  await pass();
  assert.equal(git(member.cwd, "show", "infinite-wip:unpublished"), "save me");
  assert.equal(f.readRecord<Stored>("team", run.id).run.members[0].sprite?.collected?.tree, git(member.cwd, "rev-parse", "infinite-wip^{tree}"));
  assert.equal(reopen().get(name)?.state, "live");
  assert.equal(counts.checkpoints, 1);
  faults.loseCheckpointReply = false;
  faults.offline = true;
  now += 1_000;
  await pass();
  const retired = reopen().get(name);
  assert.equal(retired?.state, "retiring");
  assert.equal(retired?.retireAfter, new Date(now + 60 * 60_000).toISOString());
  now += 120_000;
  await pass();
  assert.deepEqual(reopen().get(name), retired);
  assert.equal(counts.checkpoints, 1);
  assert.equal(counts.stops, 1);
  assert.equal(counts.manifests, 1);
});

test("seeded Sprite settlement preserves the final tree and fences retirement across restarts", async t => {
  const seed = Number(process.env.SPRITE_COLLECT_SEED ?? 573) >>> 0;
  t.diagnostic(`SPRITE_COLLECT_SEED=${seed}`);
  const simulate = async (mutation?: "early" | "stale") => {
    let state = seed;
    const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
    const s = setup(t);
    const { f, run, base, name, guest, sprites, counts, faults, reopen } = s;
    let member = s.member, work = s.work;
    member.status = "stopped";
    writeFileSync(join(guest, "tracked"), String(random()));
    git(guest, "add", "-A");
    const expected = { head: base, tree: git(guest, "write-tree") };
    f.writeTeam();
    const retry = ["restart", "offline", "premature"];
    const steps = ["premature", ...Array.from({ length: 3 }, () => retry[random() % retry.length]),
      "collect", "restart", "lost-reply", "restart", "retire", "restart", "retire", "drift"];
    for (const step of steps) {
      if (step === "restart") {
        member = f.readRecord<Stored>("team", run.id).run.members[0];
        run.members[0] = member;
        work = new SpriteMemberWork({ ...sprites, ledger: reopen() });
      } else if (step === "premature") {
        if (mutation === "early") reopen().retire(name, new Date().toISOString());
        else await assert.rejects(work.retire(s, member), TeamError);
      } else if (step === "offline") {
        faults.offline = true;
        await assert.rejects(work.collect(s, member), TeamError);
        faults.offline = false;
      } else if (step === "collect") {
        await work.collect(s, member);
        f.writeTeam();
      } else if (step === "lost-reply") {
        faults.loseCheckpointReply = true;
        await assert.rejects(work.retire(s, member), { code: "sprite-retirement-failed" });
        faults.loseCheckpointReply = false;
      } else if (step === "retire") {
        await work.retire(s, member);
      } else {
        writeFileSync(join(member.cwd, "tracked"), "replacement");
        if (mutation === "stale") {
          git(member.cwd, "add", "-A");
          member.sprite!.collected = { head: base, tree: git(member.cwd, "write-tree") };
          f.writeTeam();
        } else await assert.rejects(work.collect(s, member), TeamError);
      }
      const record = reopen().get(name);
      const snapshot = f.readRecord<Stored>("team", run.id).run.members[0].sprite?.collected;
      assert.ok(record?.state === "live" || snapshot && counts.checkpoints === 1 && counts.stops === 1, "retirement requires a saved snapshot and checkpoint");
      if (snapshot) assert.deepEqual(snapshot, expected, "the saved tree is immutable");
    }
    assert.equal(reopen().get(name)?.state, "retiring");
  };
  await simulate();
  await assert.rejects(simulate("early"), /retirement requires a saved snapshot and checkpoint/);
  await assert.rejects(simulate("stale"), /the saved tree is immutable/);
});
