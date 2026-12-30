import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { collectManifest } from "../packages/host/src/sprites/collect.js";
import { SpriteBudget } from "../packages/host/src/sprites/budget.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import type { SpritesService } from "../packages/host/src/sprites/service.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import { TeamPermissionAgent, type PermissionHost } from "../packages/host/src/team-permission-agent.js";
import { permissionScratch } from "../packages/host/src/team-permission-adapter.js";
import { permissionEvidenceDigest } from "../packages/host/src/team-permission-evidence.js";
import type { Stored, TeamServiceOptions } from "../packages/host/src/teams.js";
import { assertMemberReadOnly, assertMemberScope, captureMemberResult, commandScope, prepareMemberScratch, TeamError } from "../packages/host/src/team-workspace.js";
import { commit, git, setup } from "./fixtures/sprite-collect.js";
import { launcherFixture } from "./fixtures/sprite-launcher.js";
import { inProcessHost } from "./helpers.js";
import { fixture as spritePlatform } from "./sprite-launch-fake.js";

test("TeamLauncher assigns host scratch and a subsequent collect writes the launched member's evidence there", async t => {
  const s = setup(t);
  const { launch, stored, member, sprites } = await launcherFixture(t, s.base);
  git(s.guest, "clone", "-q", "--no-local", "--", s.guest, member.cwd);
  await launch();
  assert.equal(member.status, "running");
  const expected = join(dirname(stored.run.workspace), "scratch", member.memberId);
  assert.equal(member.scratchDirectory, expected);
  assert.equal(member.sprite?.scratch, SPRITE_SCRATCH);
  const work = new SpriteMemberWork({ ...sprites, api: {
    ...s.api, getSprite: sprites.api.getSprite.bind(sprites.api),
    exec: (name, input) => {
      assert.equal(name, member.sprite?.name);
      return s.api.exec(s.name, input);
    },
  } });
  writeFileSync(join(s.scratch, "check"), "evidence");
  await work.collect(stored, member);
  assert.equal(readFileSync(join(expected, "check"), "utf8"), "evidence");
});

test("TeamLauncher keeps a replacement in a Sprite and sends both the inherited HEAD and the dirty collect", async t => {
  const s = setup(t);
  const { f, launch, stored, member } = await launcherFixture(t, s.base);
  git(s.guest, "clone", "-q", "--no-local", "--", s.guest, member.cwd);
  member.stalledSourceMemberId = "prior";
  const prior = structuredClone(member);
  prior.memberId = "prior";
  prior.sessionId = "previous";
  prior.status = "stopped";
  prior.sprite = { name: "previous", cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  stored.run.members.unshift(prior);
  writeFileSync(join(member.cwd, "tracked"), "committed");
  const head = commit(member.cwd);
  writeFileSync(join(member.cwd, "tracked"), "pending");
  writeFileSync(join(member.cwd, "new"), "untracked");
  git(member.cwd, "add", "-A");
  prior.sprite.collected = { head, tree: git(member.cwd, "write-tree") };
  f.config.members = undefined;
  f.state.hasBase = false;
  await launch();
  assert.equal(member.status, "running");
  assert.equal(member.baseCommit, s.base);
  assert.equal(member.sprite?.seed?.head, head);
  const delta = f.streams.find(({ command }) => command.argv.at(-1) === head);
  assert.ok(delta?.bytes.includes(`\n-${s.base} `));
  assert.ok(delta.bytes.includes(head + " HEAD"));
  const overlay = f.streams.find(({ command }) => command.argv.at(-1) === "refs/infinite/collect");
  assert.ok(overlay?.bytes.includes(" refs/infinite/collect"));
  assert.deepEqual(overlay?.command.argv.slice(-3), [head, member.sprite?.seed?.tree, "refs/infinite/collect"]);
});

test("the next collect migrates a stored guest scratch path and seals the host path", async t => {
  const { f, member, run, scratch, sprites } = setup(t);
  member.scratchDirectory = SPRITE_SCRATCH;
  member.status = "stopped";
  run.status = "cancelled";
  f.state.status = "exited";
  f.writeTeam();
  writeFileSync(join(scratch, "proof"), "saved");
  const options: TeamServiceOptions = { sprites: sprites as unknown as SpritesService };
  const service = f.openTeam(options);
  try {
    service.start();
    await service.idle();
    const saved = f.readRecord<Stored>("team", run.id).run.members[0];
    const target = join(dirname(run.workspace), "scratch", member.memberId);
    assert.equal(saved.scratchDirectory, target);
    assert.equal(readFileSync(join(target, "proof"), "utf8"), "saved");
  } finally { await service.close(); }
});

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
  assert.equal(await captureMemberResult(member.cwd, base, {}), undefined);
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
  await assert.rejects(assertMemberScope(member.cwd, base, { allowed: ["tracked"] }), { code: "task-scope-violation" });
  const scope = { allowed: ["tracked", "untracked", "remove"] };
  const actual = await captureMemberResult(member.cwd, base, scope);
  const expected = await captureMemberResult(guest, base, scope);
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

test("collection preserves an index-only host edit even when the files still match the seed", async t => {
  const s = setup(t);
  const path = join(s.member.cwd, "tracked");
  writeFileSync(path, "staged");
  git(s.member.cwd, "add", "tracked");
  writeFileSync(path, "original");
  await assert.rejects(s.work.collect(s, s.member), { code: "sprite-workspace-changed" });
  assert.equal(git(s.member.cwd, "show", ":tracked"), "staged");
  assert.equal(readFileSync(path, "utf8"), "original");
});

test("each collect reader can abort independently and the last departure stops the shared transfer", { timeout: 20000 }, async t => {
  const s = setup(t);
  const lookup = s.api.getSprite;
  for (const cancel of ["first", "second", "both"]) {
    let entered!: (value: AbortSignal) => void, release!: () => void;
    const started = new Promise<AbortSignal>(resolve => { entered = resolve; });
    const pending = new Promise<void>(resolve => { release = resolve; });
    s.api.getSprite = async (name, signal) => {
      assert.ok(signal);
      entered(signal);
      await pending;
      return lookup(name);
    };
    const readers = [new AbortController(), new AbortController()];
    const witnessed = [0, 0];
    const calls = readers.map((reader, index) => commandScope.run({
      starting: () => reader.signal.aborted ? Promise.reject(new Error("closed recorder")) : undefined,
      started: () => { witnessed[index]++; },
    }, () => s.work.collect(s, s.member, reader.signal)));
    const shared = await started;
    const i = cancel === "second" ? 1 : 0;
    const cancelled = assert.rejects(calls[i], { name: "AbortError" });
    readers[i].abort();
    await cancelled;
    assert.equal(shared.aborted, false);
    if (cancel === "both") {
      const last = assert.rejects(calls[1], { name: "AbortError" });
      readers[1].abort();
      await last;
      assert.equal(shared.aborted, true);
    }
    release();
    if (cancel !== "both") {
      await calls[1 - i];
      assert.equal(witnessed[i], 0);
      assert.ok(witnessed[1 - i] > 0);
    }
  }
  s.api.getSprite = lookup;
  await s.work.collect(s, s.member);
  assert.equal(s.counts.manifests, 3);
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
  const consume = work.result(s, member, async () => { reads++; return captureMemberResult(member.cwd, base, {}); });
  const signal = new AbortController().signal;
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
  faults.missing = true;
  await assert.rejects(consume(signal), { code: "sprite-work-lost" });
  assert.equal(reads, 1);
  assert.equal(s.reopen().get(name)?.state, "deleted");
  assert.equal(member.savedWork?.state, "lost");
});

test("scratch evidence skips links and oversized files and a malformed copy cannot reject Git work", async t => {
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
  writeFileSync(join(s.guest, "tracked"), "preserve Git");
  faults.corruptScratch = JSON.stringify({ entries: [["../escape", "YWJj"]], truncated: false });
  await work.collect(s, member);
  assert.equal(member.sprite?.scratchIssue, "unavailable");
  assert.equal(readFileSync(join(member.cwd, "tracked"), "utf8"), "preserve Git");
  assert.ok(!existsSync(join(dirname(target), "escape")));
  faults.corruptScratch = "";
  writeFileSync(source, Buffer.alloc(4 * 1024 * 1024 + 1));
  writeFileSync(join(scratch, "scripts", "small"), "fits");
  await work.collect(s, member);
  assert.equal(member.sprite?.scratchIssue, "truncated");
  assert.equal(readFileSync(join(target, "scripts", "small"), "utf8"), "fits");
  assert.ok(!existsSync(join(target, "scripts", "probe.sh")));
  for (let i = 0; i < 1025; i++) writeFileSync(join(scratch, String(i)), "");
  await work.collect(s, member);
  assert.equal(readdirSync(target).length, 1024);
  assert.equal(member.sprite?.scratchIssue, "truncated");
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
  const nanocode = { authFile: join(member.scratchDirectory, "archive", "file.json"), binaryPath: join(member.cwd, "reviewer"), sha256: "a".repeat(64) };
  const review = new Review({ config: { permissionAgent: { nanocode } }, memberWork: work, prefixFor: () => undefined } as unknown as PermissionHost);
  for (const body of ["echo one", "echo two"]) {
    writeFileSync(join(scratch, "probe.sh"), body);
    const { evidence } = await review.read();
    assert.equal(evidence.files[0]?.path, "@scratch/0/probe.sh");
    assert.equal(evidence.files[0]?.content, body);
    assert.equal(input.command, command);
  }
  mkdirSync(join(scratch, "archive"));
  writeFileSync(join(scratch, "archive", "helper.sh"), "echo omitted");
  writeFileSync(join(scratch, "probe.sh"), 'source "./archive/helper.sh"');
  const imported = await review.read();
  assert.deepEqual(imported.evidence.files.map(file => file.path), ["@scratch/0/probe.sh"]);
  assert.match(imported.evidence.limitations.join(" "), /reviewer login directory/);
  writeFileSync(join(scratch, "probe.sh"), "echo two");
  writeFileSync(join(scratch, "large"), Buffer.alloc(4 * 1024 * 1024 + 1));
  const { evidence } = await review.read();
  assert.equal(evidence.files[0]?.content, "echo two");
  assert.equal(permissionScratch(member), member.scratchDirectory);
  assert.match(evidence.limitations.join(" "), /truncated/);
  assert.equal(evidence.digest, permissionEvidenceDigest(evidence));
  faults.corruptScratch = "{}";
  const stale = await review.read();
  assert.equal(stale.evidence.files.length, 0);
  assert.equal(permissionScratch(member), undefined);
  assert.match(stale.evidence.limitations.join(" "), /excluded the previous copy/);
  faults.offline = true;
  await assert.rejects(review.read(), { code: "sprite-unavailable" });
});

test("a stopped replacement source saves the guest's work before a scope check without an operation source", async t => {
  const s = setup(t);
  const { member, work, base, guest } = s;
  member.status = "stopped";
  writeFileSync(join(guest, "outside"), "pending");
  const operation = work.withSource(s, member, () => work.result(s, undefined, signal => assertMemberScope(member.cwd, base, { allowed: ["tracked"] }, undefined, signal)));
  await assert.rejects(operation(new AbortController().signal), { code: "task-scope-violation" });
  assert.equal(git(member.cwd, "show", "infinite-wip:outside"), "pending");
});

for (const drift of [false, true]) test(drift
  ? "a conflicting host edit blocks Sprite result processing without resetting the workspace"
  : "a reported result integrates the Sprite's work through the team scheduler", async t => {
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
  if (drift) writeFileSync(join(member.cwd, "tracked"), "owner edit");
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
    if (drift) {
      assert.equal(stored.run.status, "blocked");
      assert.equal(stored.run.blockCode, "sprite-workspace-changed");
      assert.match(stored.run.reason ?? "", /no longer matches/);
      assert.equal(readFileSync(join(member.cwd, "tracked"), "utf8"), "owner edit");
      assert.equal(git(run.workspace, "show", "HEAD:tracked"), "original");
      return;
    }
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
  assert.equal(counts.stops, 0);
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

test("seeded loss recovery never releases a Sprite before the loss and event are durable", async t => {
  const seed = Number(process.env.SPRITE_LOSS_SEED ?? 573) >>> 0;
  t.diagnostic("SPRITE_LOSS_SEED=" + seed);
  const simulate = async (discard: boolean, mutation?: "early" | "false-loss" | "missing-event") => {
    let rng = seed;
    const random = () => rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const { f, run, member, name, sprites, reopen } = setup(t);
    run.status = "cancelled";
    member.status = "stopped";
    f.state.status = "exited";
    f.writeTeam();
    const steps = ["present", "write-fault", ...Array.from({ length: 2 }, () => random() % 2 ? "present" : "write-fault"),
      "settle", "settle"];
    let settled = false;
    for (const step of steps) {
      const ledger = reopen();
      const runtime = { ...sprites, ledger } as unknown as SpritesService;
      const options: TeamServiceOptions = { sprites: runtime };
      const service = f.openTeam(options);
      const settle = () => discard ? service.retireSprite(run.id, member.memberId, {
        sessionId: member.sessionId, revision: run.revision, discardUncollectedWork: true,
      }) : runtime.reconcileMember!(name, true);
      try {
        if (step === "present") await runtime.reconcileMember!(name, mutation === "false-loss");
        else if (step === "write-fault") {
          const restore = f.blockRecordWrites("team", run.id);
          try { await assert.rejects(settle()); } finally { restore(); }
          if (mutation === "early") ledger.markDeleted(name);
        } else {
          await settle();
          settled = true;
        }
      } finally { await service.close(); }
      const saved = f.readRecord<Stored>("team", run.id);
      if (settled && mutation === "missing-event") {
        saved.run.events = [];
        f.writeRecord("team", run.id, saved);
      }
      const durable = f.readRecord<Stored>("team", run.id).run;
      const loss = durable.members[0].savedWork;
      assert.equal(loss?.state === "lost", settled, "only a confirmed loss is saved");
      assert.equal(reopen().get(name)?.state, settled ? discard ? "retiring" : "deleted" : "live", "release requires a sealed loss");
      assert.equal(durable.events.filter(event => event.text.includes("lost its uncollected work")).length,
        Number(settled), "a loss has exactly one event");
    }
  };
  await simulate(false);
  await simulate(true);
  await assert.rejects(simulate(false, "early"), /release requires a sealed loss/);
  await assert.rejects(simulate(false, "false-loss"), /only a confirmed loss is saved/);
  await assert.rejects(simulate(true, "missing-event"), /a loss has exactly one event/);
});

test("a confirmed missing Sprite records loss before freeing its slot and allowing deletion after restart", async t => {
  const { f, run, member, name, ledger, reopen, sprites, faults } = setup(t);
  const platform = await spritePlatform(t);
  const gate = new SpriteBudget({ ...platform.config, maxSprites: 2 }, ledger, platform.api);
  await gate.refresh();
  assert.equal(gate.status().hold?.cause, "count");
  member.status = "stopped";
  run.status = "cancelled";
  f.state.status = "exited";
  f.writeTeam();
  faults.missing = true;
  const options: TeamServiceOptions = { sprites: sprites as unknown as SpritesService };
  const service = f.openTeam(options);
  try {
    service.start();
    await service.idle();
    const saved = f.readRecord<Stored>("team", run.id).run;
    assert.equal(saved.members[0].savedWork?.state, "lost");
    assert.equal(saved.members[0].sprite?.collected, undefined);
    assert.match(saved.members[0].stoppedReason ?? "", /missing/);
    assert.equal(saved.events.filter(event => event.text.includes("lost its uncollected work")).length, 1);
    assert.equal(reopen().get(name)?.state, "deleted");
    assert.equal(gate.status().liveCount, 1);
    assert.ok(ledger.records().some(record => record.golden && record.state === "live"));
    assert.equal(gate.status().hold, null);
  } finally { await service.close(); }
  const restart: TeamServiceOptions = { sprites: { ...sprites, ledger: reopen() } as unknown as SpritesService };
  const restored = f.openTeam(restart);
  const removed = await restored.removeRun(run.id);
  assert.equal(removed.members[0]?.savedWork?.state, "lost");
  assert.throws(() => restored.get(run.id), { code: "team-not-found" });
});

function publicationRemote(f: ReturnType<typeof setup>["f"]) {
  const remote = join(f.config.stateDir, "remote.git");
  f.config.projects[0]!.source = { mode: "github", repository: "example/app", baseBranch: "main" };
  f.config.source = { remoteOverrides: { fixture: remote } };
  return remote;
}

test("seeded host saves after Sprite loss preserve the loss and retry publication across restarts", async t => {
  const seed = Number(process.env.SPRITE_LOSS_SEED ?? 573) >>> 0;
  t.diagnostic("SPRITE_LOSS_SEED=" + seed);
  const simulate = async (discard: boolean, mutation?: "erase-loss" | "forget-save") => {
    let rng = seed;
    const random = () => rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const s = setup(t);
    const { f, run, member, sprites, reopen, guest } = s;
    const remote = publicationRemote(f);
    const content = "collected " + random();
    writeFileSync(join(guest, "tracked"), content);
    await s.work.collect(s, member);
    writeFileSync(join(guest, "tracked"), "never collected");
    run.status = "cancelled";
    member.status = "stopped";
    f.state.status = "exited";
    f.writeTeam();
    let now = Date.now();
    const failures = 1 + random() % 2;
    const open = () => {
      const options: TeamServiceOptions = { sprites: { ...sprites, ledger: reopen() } as unknown as SpritesService, now: () => now };
      return f.openTeam(options);
    };
    const service = open();
    try {
      if (discard) await service.retireSprite(run.id, member.memberId, {
        sessionId: member.sessionId, revision: run.revision, discardUncollectedWork: true,
      });
      else {
        s.faults.missing = true;
        service.start();
        await service.idle();
      }
    } finally { await service.close(); }
    const read = () => f.readRecord<Stored>("team", run.id);
    const loss = read().run.members[0].savedWork;
    assert.ok(loss?.state === "lost" && loss.reason === (discard ? "discarded" : "missing"));
    for (let attempt = 1; attempt <= failures + 1; attempt++) {
      const current = open();
      const pending = async () => {
        await assert.rejects(current.removeRun(run.id), { code: "member-work-not-saved" });
        await current.idle();
      };
      try {
        if (attempt > 1) {
          const saved = read().run.members[0].sprite?.hostSave;
          assert.ok(saved?.state === "retrying");
          now = Date.parse(saved.failure.retryAt) - 1;
          await pending();
          assert.deepEqual(read().run.members[0].sprite?.hostSave, saved);
          now++;
        }
        if (attempt > failures) git(f.config.stateDir, "init", "--bare", "-q", remote);
        await pending();
      } finally { await current.close(); }
      if (mutation) {
        const record = read();
        if (mutation === "erase-loss") delete record.run.members[0].savedWork;
        else delete record.run.members[0].sprite!.hostSave;
        f.writeRecord("team", run.id, record);
      }
      const durable = read().run.members[0];
      assert.deepEqual(durable.savedWork, loss, "the loss remains visible");
      const save = durable.sprite?.hostSave;
      if (attempt <= failures) {
        assert.equal(save?.failure?.attempts, attempt, "the host save survives restart");
        assert.equal(git(member.cwd, "show", "infinite-wip:tracked"), content);
      } else {
        assert.equal(save?.state, "published");
        assert.equal(git(remote, "show", run.branch + "-wip-" + member.memberId + ":tracked"), content);
      }
    }
    const restored = open();
    try {
      const removed = await restored.removeRun(run.id);
      assert.deepEqual(removed.members[0].savedWork, loss);
      assert.equal(removed.events.filter(event => event.text.includes("lost its uncollected work")).length, 1);
      assert.ok(!existsSync(member.cwd));
    } finally { await restored.close(); }
  };
  await simulate(false);
  await simulate(true);
  await assert.rejects(simulate(false, "erase-loss"), /the loss remains visible/);
  await assert.rejects(simulate(true, "forget-save"), /the host save survives restart/);
});

for (const applied of [false, true]) test(applied
  ? "a lost replacement publishes its later host tree without verifying the predecessor's stale snapshot"
  : "a lost replacement does not prevent publication of its predecessor's verified work", async t => {
  const s = setup(t);
  const { f, run, member, ledger, sprites } = s;
  const remote = publicationRemote(f);
  git(f.config.stateDir, "init", "--bare", "-q", remote);
  run.status = "cancelled";
  member.status = "stopped";
  f.state.status = "exited";
  writeFileSync(join(s.guest, "tracked"), "predecessor");
  await s.work.collect(s, member);
  await s.work.retire(s, member);
  const replacement = structuredClone(member);
  replacement.memberId = randomUUID();
  replacement.sessionId = randomUUID();
  const { name } = ledger.begin({ kind: "team-member", runId: run.id, memberId: replacement.memberId });
  ledger.bindSource(name, s.source);
  ledger.markLive(name);
  replacement.sprite = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  run.members.push(replacement);
  if (applied) {
    replacement.status = "running";
    replacement.sprite.seed = member.sprite?.collected;
    writeFileSync(join(s.guest, "later"), "replacement");
    await s.work.collect(s, replacement);
  }
  f.writeTeam();
  const options: TeamServiceOptions = { sprites: sprites as unknown as SpritesService };
  const service = f.openTeam(options);
  try {
    await options.sprites!.reconcileMember!(name, true);
    await assert.rejects(service.removeRun(run.id), { code: "member-work-not-saved" });
    await service.idle();
    const saved = f.readRecord<Stored>("team", run.id).run;
    assert.equal(saved.members[1].savedWork?.state, "lost");
    const published = saved.members[1].sprite?.hostSave;
    assert.ok(published?.state === "published");
    assert.equal(published.branch, run.branch + "-wip-" + replacement.memberId);
    assert.equal(saved.members[0].savedWork?.state, "published");
    assert.equal(git(remote, "show", saved.members[0].savedWork?.branch + ":tracked"), "predecessor");
    assert.equal(git(remote, "show", published.branch + ":tracked"), "predecessor");
    if (applied) assert.equal(git(remote, "show", published.branch + ":later"), "replacement");
    await service.removeRun(run.id);
  } finally { await service.close(); }
});

test("only the owner can request Sprite retirement and work loss must be explicit", async t => {
  const host = await inProcessHost();
  t.after(() => host.stop());
  const path = "/teams/" + randomUUID() + "/members/" + randomUUID() + "/retire-sprite";
  const body = { revision: 1, sessionId: randomUUID(), discardUncollectedWork: true };
  for (const role of ["viewer", "controller"] as const) assert.equal((await host.fetchApi(path, role, body)).status, 403);
  assert.equal((await host.fetchApi(path, "owner", { ...body, discardUncollectedWork: false })).status, 400);
  assert.equal((await host.fetchApi(path, "owner", body)).body.code, "team-not-found");
});

test("the owner can retire an uncollectible member once, retaining a cold checkpoint and explicit loss", async t => {
  const { f, run, member, name, reopen, sprites, counts, faults } = setup(t);
  run.status = "cancelled";
  member.status = "stopped";
  f.state.status = "exited";
  faults.manifest = JSON.stringify({ head: member.baseCommit, tree: git(member.cwd, "write-tree"),
    treeChanged: false, baseIsAncestor: true, untrackedNested: ["nested"] });
  f.writeTeam();
  let now = Date.now();
  const options: TeamServiceOptions = { sprites: sprites as unknown as SpritesService, now: () => now };
  const service = f.openTeam(options);
  try {
    service.start();
    await service.idle();
    assert.equal(counts.manifests, 1);
    for (let attempt = 0; attempt < 3; attempt++) {
      now += 61_000;
      await assert.rejects(service.removeRun(run.id), { code: "sprite-retirement-pending" });
      await service.idle();
      assert.equal(counts.stops, attempt === 0 ? 0 : 1);
    }
    assert.equal(counts.manifests, 3);
    assert.equal((await sprites.api.getSprite(name))?.status, "cold");
    assert.ok(service.get(run.id).events.some(event => event.text.includes("three refusals")));
    assert.equal(reopen().get(name)?.state, "live");
    const body = { revision: run.revision, sessionId: member.sessionId, discardUncollectedWork: true };
    const retire = (input: unknown) => service.retireSprite(run.id, member.memberId, input);
    for (const stale of [{ sessionId: randomUUID() }, { revision: run.revision + 1 }])
      await assert.rejects(retire({ ...body, ...stale }), { code: "sprite-retirement-mismatch" });
    assert.equal(counts.checkpoints, 0);
    faults.loseCheckpointReply = true;
    await assert.rejects(retire(body), { code: "sprite-retirement-failed" });
    assert.equal(reopen().get(name)?.state, "live");
    assert.equal(service.get(run.id).members[0]?.savedWork, undefined);
    faults.loseCheckpointReply = false;
    await retire(body);
    await retire(body);
    const saved = f.readRecord<Stored>("team", run.id).run;
    assert.deepEqual(saved.members[0].savedWork, { state: "lost", revision: member.revision, reason: "discarded", at: new Date(now).toISOString() });
    assert.equal(saved.events.filter(event => event.text.includes("without a final collect")).length, 1);
    assert.equal(counts.manifests, 3);
    assert.equal(counts.checkpoints, 1);
    assert.equal(counts.stops, 1);
    assert.equal(reopen().get(name)?.state, "retiring");
    assert.equal(reopen().get(name)?.retireAfter, new Date(now + 60 * 60_000).toISOString());
    assert.equal((await service.removeRun(run.id)).status, "cancelled");
  } finally { await service.close(); }
});

test("a paused Sprite retries a failed cold stop without collecting again until restart", async t => {
  const { f, run, member, name, guest, sprites, counts, faults, reopen } = setup(t);
  run.status = "cancelled";
  member.status = "stopped";
  f.state.status = "exited";
  f.writeTeam();
  writeFileSync(join(guest, "tracked"), "recoverable");
  faults.manifest = "{}";
  faults.stopUnavailable = true;
  let now = Date.now();
  const options: TeamServiceOptions = { sprites: sprites as unknown as SpritesService, now: () => now };
  const service = f.openTeam(options);
  try {
    const advance = async (ms: number) => {
      now += ms;
      await assert.rejects(service.removeRun(run.id), { code: "sprite-retirement-pending" });
      await service.idle();
    };
    for (let i = 0; i < 3; i++) await advance(60_000);
    assert.equal(counts.manifests, 3);
    assert.equal(counts.stops, 0);
    faults.stopUnavailable = false;
    faults.manifest = "";
    await advance(59_999);
    assert.equal(counts.stops, 0);
    await advance(1);
    await advance(60_000);
    assert.equal(counts.stops, 1);
    assert.equal((await sprites.api.getSprite(name))?.status, "cold");
    assert.equal(reopen().get(name)?.state, "live");
    assert.equal(counts.checkpoints, 0);
    assert.equal(counts.manifests, 3);
    assert.equal(service.get(run.id).members[0].savedWork, undefined);
  } finally { await service.close(); }
  const restored = f.openTeam(options);
  try {
    restored.start();
    await restored.idle();
    assert.equal(git(member.cwd, "show", "infinite-wip:tracked"), "recoverable");
    assert.equal(counts.manifests, 4);
    assert.equal(counts.checkpoints, 1);
    assert.equal(counts.stops, 2);
    assert.equal(reopen().get(name)?.state, "retiring");
  } finally { await restored.close(); }
});

test("the member sweep preserves unsettled work, retires settled and orphaned Sprites and confirms absence through the organization API", async t => {
  const s = setup(t);
  const { f, run, member, name, ledger, reopen } = s;
  const platform = await spritePlatform(t);
  const { api, config } = platform;
  const sprites = { ...s.sprites, api } as unknown as SpritesService;
  const create = async (runId: string, memberId: string, labels = [sprites.ownerLabel]) => {
    const { name } = ledger.begin({ kind: "team-member", runId, memberId });
    ledger.markLive(name);
    await api.createSprite({ name, labels });
    return name;
  };
  const orphan = await create(randomUUID(), randomUUID());
  const other = await create(randomUUID(), randomUUID(), ["different-owner"]);
  const done = structuredClone(member);
  done.memberId = randomUUID();
  done.sessionId = randomUUID();
  done.status = "stopped";
  const finished = await create(run.id, done.memberId);
  done.sprite = { name: finished, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH,
    collected: { head: member.baseCommit, tree: git(member.cwd, "write-tree") } };
  run.members.push(done);
  member.status = "unavailable";
  f.writeTeam();
  const options: TeamServiceOptions = { sprites };
  const service = f.openTeam(options);
  try {
    const sweep = new SpriteSweep(config, ledger, api, sprites.ownerLabel, Date.now, () => false, sprites.reconcileMember);
    const lookup = api.getSprite.bind(api);
    api.getSprite = async id => {
      if (id === name) throw new Error("transient failure");
      return lookup(id);
    };
    await sweep.sweep();
    assert.equal(reopen().get(name)?.state, "live");
    assert.equal(service.get(run.id).members[0]?.savedWork, undefined);
    for (const id of [orphan, finished]) {
      assert.equal(reopen().get(id)?.state, "retiring");
      assert.equal((await lookup(id))?.status, "stopped");
      assert.ok((await api.listCheckpoints(id)).some(checkpoint => checkpoint.id === "infinite-final"));
    }
    assert.equal(reopen().get(other)?.state, "live");
    api.getSprite = lookup;
    await sweep.sweep();
    assert.equal(reopen().get(name)?.state, "deleted");
    const saved = f.readRecord<Stored>("team", run.id).run;
    assert.equal(saved.status, "blocked");
    assert.equal(saved.members[0].savedWork?.state, "lost");
    assert.equal(saved.members[0].status, "stopped");
    assert.equal(saved.members[1].savedWork, undefined);
    assert.ok(platform.calls.some(call => call.method === "GET" && call.url === "/v1/sprites/" + name));
  } finally { await service.close(); }
});
