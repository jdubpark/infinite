import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { fetchBundle, seedRepository } from "../packages/host/src/sprites/seed.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import type { SpritesApi } from "../packages/host/src/sprites/types.js";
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
