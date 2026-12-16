import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { collectManifest } from "../packages/host/src/sprites/collect.js";
import { memberSeed, memberSources } from "../packages/host/src/sprites/member-source.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { fetchBundle, seedRepository, seedSchema } from "../packages/host/src/sprites/seed.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import type { SpritesApi } from "../packages/host/src/sprites/types.js";
import { applySpriteWork, assertTeamPath, prepareMemberWorkspace, teamGitArgs } from "../packages/host/src/team-workspace.js";
import type { Stored } from "../packages/host/src/teams.js";
import { commit, setup } from "./fixtures/sprite-collect.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";
import { fixture, request } from "./sprite-launch-fake.js";

function guest(checkout: string): Pick<SpritesApi, "exec"> {
  return {
    async exec(_name, { argv: [file, ...args], user, cwd, stdin }) {
      assert.equal(user, "agent");
      assert.equal(cwd, SPRITE_WORK);
      const input = stdin instanceof Readable ? await buffer(stdin) : stdin;
      const result = spawnSync(file, args, { cwd: checkout, input, encoding: "utf8", timeout: 10000 });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.notEqual(result.status, null);
      return { exitStatus: result.status!, stdout: result.stdout, stderr: result.stderr, truncated: false };
    },
  };
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", teamGitArgs(cwd, args), { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

test("a replacement restores a partially staged host workspace from the saved seed on launch and replay", async t => {
  const f = schedulerFixture();
  t.after(() => f.close());
  const { run } = f;
  const member = run.members[0]!;
  member.status = "queued";
  member.sprite = { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  const base = member.baseCommit;
  const host = member.cwd = await prepareMemberWorkspace(run.workspace, member.memberId, base);
  const checkout = run.workspace;
  writeFileSync(join(host, "tracked"), "committed");
  writeFileSync(join(host, "removed"), "old");
  writeFileSync(join(host, ".gitignore"), "ignored\n");
  git(host, "add", ".");
  git(host, "commit", "-qm", "predecessor");
  const head = git(host, "rev-parse", "HEAD");
  writeFileSync(join(host, "tracked"), "staged");
  git(host, "add", "tracked");
  const staged = git(host, "write-tree");
  writeFileSync(join(host, "tracked"), "pending");
  writeFileSync(join(host, "new"), Buffer.from([0, 255]));
  writeFileSync(join(host, "ignored"), "ignored");
  unlinkSync(join(host, "removed"));
  const seed = seedSchema.parse(await memberSeed(member));
  assert.equal(member.baseCommit, base);
  assert.equal(git(host, "write-tree"), member.sprite.seed?.tree);
  assert.equal(git(host, "rev-parse", "refs/infinite/seed-index"), staged);
  assert.equal(git(host, "show", ":tracked"), "pending");
  f.writeTeam();
  const owner = { kind: "team-member", runId: run.id, memberId: member.memberId } as const;
  const api = guest(checkout);
  const reopen = () => {
    const stored = f.readRecord<Stored>("team", run.id);
    return memberSources({
      records: new Map([[run.id, stored]]), prefixFor: () => undefined,
      assertRunPath: (_, path) => assertTeamPath(join(run.workspace, ".."), path),
      save: value => f.writeRecord("team", run.id, value),
    });
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const sources = reopen();
    await sources.onReserved(owner, "copy");
    await seedRepository(api, "copy", owner, base, seed, sources.openSeed);
    assert.equal(git(checkout, "rev-parse", "HEAD"), head);
    assert.equal(git(checkout, "write-tree"), git(host, "rev-parse", "HEAD^{tree}"));
    assert.equal(readFileSync(join(checkout, "tracked"), "utf8"), "pending");
    assert.deepEqual(readFileSync(join(checkout, "new")), Buffer.from([0, 255]));
    assert.equal(git(checkout, "ls-files", "--others", "--exclude-standard"), "new");
    for (const name of ["removed", "ignored"]) assert.ok(!existsSync(join(checkout, name)));
  }
  const manifest = await collectManifest(api, "copy", base);
  await applySpriteWork(host, base, manifest, undefined, undefined, undefined, member.sprite, () => f.writeTeam());
  assert.equal(git(host, "write-tree"), manifest.tree);
  assert.equal(git(host, "rev-parse", "HEAD"), head);
  writeFileSync(join(host, "tracked"), "different work");
  git(host, "add", "-A");
  await memberSeed(member);
  await assert.rejects(seedRepository(api, "copy", owner, base, seed, reopen().openSeed), /snapshot source changed/);
  assert.notEqual(readFileSync(join(checkout, "tracked"), "utf8"), "different work");
});

async function replacementSeed(t: TestContext) {
  const f = schedulerFixture();
  t.after(() => f.close());
  const { run } = f;
  const member = run.members[0]!;
  member.status = "queued";
  member.sprite = { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  const base = member.baseCommit;
  member.cwd = await prepareMemberWorkspace(run.workspace, member.memberId, base);
  const owner = { kind: "team-member", runId: run.id, memberId: member.memberId } as const;
  const commitFiles = (...names: string[]) => {
    for (const name of names) {
      writeFileSync(join(member.cwd, name), name);
      git(member.cwd, "add", name);
      git(member.cwd, "commit", "-qm", name);
    }
    return git(member.cwd, "rev-parse", "HEAD");
  };
  const open = async () => {
    await memberSeed(member);
    f.writeTeam();
    const sources = memberSources({
      records: new Map([[run.id, f.readRecord<Stored>("team", run.id)]]), prefixFor: () => undefined,
      assertRunPath: (_, path) => assertTeamPath(join(run.workspace, ".."), path),
      save: value => f.writeRecord("team", run.id, value),
    });
    await sources.onReserved(owner, "copy");
    return sources;
  };
  let inspected = 0;
  const inspect = async (stream: Readable) => {
    const bytes = await buffer(stream);
    const split = bytes.indexOf("\n\n");
    const header = bytes.subarray(0, split).toString().split("\n");
    const scratch = join(run.workspace, "..", "pack-" + inspected++);
    mkdirSync(scratch);
    execFileSync("git", ["init", "-q"], { cwd: scratch });
    execFileSync("git", ["index-pack", "--stdin"], { cwd: scratch, input: bytes.subarray(split + 2), stdio: ["pipe", "ignore", "ignore"] });
    const objects = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"], { cwd: scratch, encoding: "utf8" });
    return {
      header,
      prerequisites: header.filter(line => line.startsWith("-")).map(line => line.slice(1).split(" ")[0]),
      commits: objects.split("\n").filter(line => line.endsWith(" commit")).map(line => line.split(" ")[0]!).sort(),
    };
  };
  return { f, run, member, base, owner, commitFiles, open, inspect };
}

test("a replacement seed bundle holds only the commits after the golden commit when the golden commit is an ancestor of the seed head", async t => {
  const { run, member, base, owner, commitFiles, open, inspect } = await replacementSeed(t);
  const head = commitFiles("first", "second");
  const sources = await open();
  const { header, prerequisites, commits } = await inspect(await sources.openSeed({ owner, goldenCommit: base, baseCommit: head }));
  assert.deepEqual(prerequisites, [base]);
  assert.ok(header.includes(head + " HEAD"));
  const expected = git(member.cwd, "rev-list", base + ".." + head).split("\n").sort();
  assert.equal(expected.length, 2);
  assert.deepEqual(commits, expected);
  await seedRepository(guest(run.workspace), "copy", owner, base, { baseCommit: head }, sources.openSeed);
  assert.equal(git(run.workspace, "rev-parse", "HEAD"), head);
});

test("a replacement seed bundle falls back to the full history when the golden commit is not an ancestor of the seed head", async t => {
  const { run, member, base, owner, commitFiles, open, inspect } = await replacementSeed(t);
  const head = commitFiles("first");
  const unrelated = git(member.cwd, "commit-tree", "-m", "unrelated", git(member.cwd, "rev-parse", head + "^{tree}"));
  const sources = await open();
  const full = git(member.cwd, "rev-list", head).split("\n").sort();
  assert.ok(full.includes(base));
  for (const goldenCommit of [unrelated, "1".repeat(40)]) {
    const { prerequisites, commits } = await inspect(await sources.openSeed({ owner, goldenCommit, baseCommit: head }));
    assert.deepEqual(prerequisites, []);
    assert.deepEqual(commits, full);
  }
  const empty = join(run.workspace, "..", "empty-guest");
  mkdirSync(empty);
  execFileSync("git", ["init", "-q"], { cwd: empty });
  await seedRepository(guest(empty), "copy", owner, unrelated, { baseCommit: head }, sources.openSeed);
  assert.equal(git(empty, "rev-parse", "HEAD"), head);
});

test("the first collect in a replacement guest preserves an uncommitted gitlink until its directory is removed", async t => {
  const { f, run, base, member, guest: original, work } = setup(t);
  const dependency = join(original, "dependency");
  mkdirSync(dependency);
  git(dependency, "init", "-q");
  writeFileSync(join(dependency, "module"), "clean");
  commit(dependency);
  member.status = "stopped";
  await work.collect({ run }, member);
  const replacement = { ...member, memberId: "replacement", status: "queued" as const,
    sprite: { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } as const };
  run.members.push(replacement);
  const seed = await memberSeed(replacement, undefined, member.sprite);
  f.writeTeam();
  const sources = memberSources({
    records: new Map([[run.id, f.readRecord<Stored>("team", run.id)]]), prefixFor: () => undefined,
    assertRunPath: (_, path) => assertTeamPath(join(run.workspace, ".."), path),
    save: value => f.writeRecord("team", run.id, value),
  });
  const owner = { kind: "team-member", runId: run.id, memberId: replacement.memberId } as const;
  const api = guest(run.workspace);
  await sources.onReserved(owner, "replacement");
  await seedRepository(api, "replacement", owner, base, seed, sources.openSeed);
  assert.equal(git(run.workspace, "write-tree"), git(run.workspace, "rev-parse", "HEAD^{tree}"));
  assert.equal((await collectManifest(api, "replacement", base)).tree, member.sprite?.collected?.tree);
  rmdirSync(join(run.workspace, "dependency"));
  assert.equal((await collectManifest(api, "replacement", base)).treeChanged, false);
});

test("restarted collects accept the seed and last apply and preserve unexpected host trees and commits", async t => {
  const initial = Number(process.env.SPRITE_SEED_REPLAY ?? 573) >>> 0;
  t.diagnostic("SPRITE_SEED_REPLAY=" + initial);
  const simulate = async (mutation?: "seed" | "applied" | "drift") => {
    let rng = initial;
    const random = () => rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const { f, sprites, run, member, base, guest: checkout } = setup(t);
    const cwd = member.cwd, path = join(cwd, "partial");
    writeFileSync(path, String(random()));
    await memberSeed(member);
    const seed = member.sprite!.seed!;
    f.writeTeam();
    let expected = { head: base, tree: seed.tree };
    const pending = ["seed", "applied", "head", "tree"];
    const steps = ["seed", "applied"];
    while (pending.length) steps.push(...pending.splice(random() % pending.length, 1));
    for (const step of steps) {
      const stored = f.readRecord<Stored>("team", run.id), current = stored.run.members[0]!;
      if (mutation === "seed" || mutation === "applied") delete current.sprite![mutation];
      if (step === "seed") git(cwd, "read-tree", "--reset", "-u", seed.tree);
      writeFileSync(join(checkout, "tracked"), String(random()));
      if (step === "tree") writeFileSync(path, "owner edit");
      if (step === "head") git(cwd, "commit", "--allow-empty", "-qm", "unexpected commit");
      const work = new SpriteMemberWork(sprites, undefined, undefined, undefined, {
        records: new Map([[run.id, stored]]), closed: false, commands: new Map(), enqueue: async (_, task) => task(),
        save: value => f.writeRecord("team", run.id, value),
        block: (_, error) => assert.match(String(error), /host workspace no longer matches/),
      });
      const head = git(cwd, "rev-parse", "HEAD");
      if (step === "tree" || step === "head") {
        if (mutation === "drift") await memberSeed(current);
        await assert.rejects(work.collect(stored, current), { code: "sprite-workspace-changed" }, "drift must block collection");
        assert.equal(git(cwd, "rev-parse", "HEAD"), head);
        if (step === "tree") {
          assert.equal(readFileSync(path, "utf8"), "owner edit");
          unlinkSync(path);
        } else git(cwd, "update-ref", "--no-deref", "HEAD", base);
      } else {
        await assert.doesNotReject(work.collect(stored, current), step + " must allow collection after restart");
        assert.ok(!existsSync(path));
        expected = { head: base, tree: git(checkout, "rev-parse", "refs/infinite/collect^{tree}") };
      }
      assert.equal(git(cwd, "write-tree"), expected.tree);
      assert.deepEqual(f.readRecord<Stored>("team", run.id).run.members[0]!.sprite?.applied, expected);
    }
  };
  await simulate();
  for (const mutation of ["seed", "applied", "drift"] as const)
    await assert.rejects(simulate(mutation), new RegExp(mutation + " must"));
});

test("the agent commands received by the Sprite apply a real Git delta and replay both file and directory replacements", async t => {
  const { api, dir, streams, sprites } = await fixture(t);
  const repo = join(dir, "source"), checkout = join(dir, "checkout"), changed = join(dir, "changed");
  for (const path of [repo, checkout, changed]) mkdirSync(path);
  function git(...argv: string[]) {
    return execFileSync("git", argv, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  }
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "snapshot");
    return git("rev-parse", "HEAD").toString().trim();
  };
  git("init", "-q");
  mkdirSync(join(repo, "first"));
  writeFileSync(join(repo, "first", "old"), "old");
  writeFileSync(join(repo, "second"), "old");
  const golden = commit();
  const full = git("bundle", "create", "-", "HEAD");
  writeFileSync(join(repo, "base"), "delta");
  const baseCommit = commit();
  const delta = git("bundle", "create", "-", golden + "..HEAD");
  writeFileSync(join(changed, "first"), "new");
  mkdirSync(join(changed, "second"));
  writeFileSync(join(changed, "second", "new"), "new");
  const tar = execFileSync("tar", ["-cf", "-", "first", "second"], { cwd: changed });
  const name = "copy";
  sprites.set(name, { name, status: "running", labels: [] });
  const { owner } = request("source");
  await fetchBundle(api, name, golden, Readable.from([full]));
  await seedRepository(api, name, owner, golden, {
    baseCommit, changes: { snapshot: "snap", deleted: ["first/old", "second"] },
  }, ({ snapshot }) => Readable.from([snapshot ? tar : delta]));
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  assert.equal(streams.length, 3);
  const [image, bundle, overlay] = streams;
  for (const { command, bytes } of [image, bundle, overlay, overlay]) {
    assert.equal(command.user, "agent");
    const [file, ...args] = command.argv;
    execFileSync(file, args, { cwd: checkout, input: bytes, stdio: ["pipe", "pipe", "pipe"] });
  }
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim(), baseCommit);
  assert.equal(readFileSync(join(checkout, "base"), "utf8"), "delta");
  assert.equal(readFileSync(join(checkout, "first"), "utf8"), "new");
  assert.equal(readFileSync(join(checkout, "second", "new"), "utf8"), "new");

  const client = guest(checkout);
  await seedRepository(client, name, owner, baseCommit, { baseCommit: golden });
  const head = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
  assert.equal(head(), golden);
  assert.equal(existsSync(join(checkout, "base")), false);
  assert.equal(readFileSync(join(checkout, "first", "old"), "utf8"), "old");
  assert.equal(readFileSync(join(checkout, "second"), "utf8"), "old");
  await seedRepository(client, name, owner, baseCommit, {
    baseCommit: golden, changes: { snapshot: "old", deleted: ["first/old", "second"] },
  }, ({ snapshot }) => {
    assert.equal(snapshot, "old", "the ancestor needs no Git bundle");
    return Readable.from([tar]);
  });
  assert.equal(head(), golden);
  assert.equal(readFileSync(join(checkout, "first"), "utf8"), "new");
  assert.equal(readFileSync(join(checkout, "second", "new"), "utf8"), "new");
});

test("the overlay rejects absolute paths, traversal, Git metadata and symlink parents before writing", async t => {
  const { dir } = await fixture(t);
  const checkout = join(dir, "checkout");
  mkdirSync(checkout);
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  const client = guest(checkout);
  const { owner, seed: { baseCommit } } = request("source");
  const changes = { snapshot: "changed", deleted: [] };
  const archive = (name: string) => Readable.from([execFileSync("python3", ["-I", "-c", `
import io, sys, tarfile
with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as tar:
    entry = tarfile.TarInfo(sys.argv[1])
    entry.size = 1
    tar.addfile(entry, io.BytesIO(b"x"))
`, name])]);
  const apply = (name: string) => seedRepository(client, "copy", owner, baseCommit, { baseCommit, changes }, () => archive(name));
  symlinkSync(".git", join(checkout, "alias"));
  const file = join(dir, "sentinel");
  const head = join(checkout, ".git", "HEAD");
  const original = readFileSync(head);
  writeFileSync(file, "original");
  await apply("allowed");
  assert.equal(readFileSync(join(checkout, "allowed"), "utf8"), "x");
  for (const path of [file, "../sentinel", ".git/HEAD", "alias/HEAD"]) {
    await assert.rejects(apply(path), /overlay failed with exit status 1/);
    assert.equal(readFileSync(file, "utf8"), "original");
    assert.deepEqual(readFileSync(head), original);
  }
});
