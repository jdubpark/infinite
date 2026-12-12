import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fetchBundle, seedRepository } from "../packages/host/src/sprites/seed.js";
import { fixture, request } from "./sprite-launch-fake.js";

test("the agent commands received by the Sprite apply a real Git delta and replay both file and directory replacements", async t => {
  const { api, dir, streams } = await fixture(t);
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
});
