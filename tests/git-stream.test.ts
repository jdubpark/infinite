import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blobArgs, blobReader, parsePinEntry, pinEntryArgs } from "../packages/host/src/git-stream.js";
import { teamGitArgs } from "../packages/host/src/team-workspace.js";
import type { TeamCommand } from "../packages/host/src/team-types.js";

const ID40 = "a".repeat(40);
const SMALL = "0123456789";

function run(cwd: string, ...args: string[]) {
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
  return result.stdout.trim();
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "git-stream-"));
  run(dir, "init", "-q", "--template=");
  run(dir, "config", "user.name", "Placeholder Author");
  run(dir, "config", "user.email", "placeholder@example.invalid");
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "a.json"), SMALL);
  writeFileSync(join(dir, "docs", "empty.txt"), "");
  writeFileSync(join(dir, "big.bin"), Buffer.alloc(1_048_577, 0x61));
  run(dir, "add", "-A");
  run(dir, "commit", "-q", "-m", "fixture");
  return { dir, head: run(dir, "rev-parse", "HEAD") };
}

function fakePrefix(dir: string): { prefix: TeamCommand; record: string; release: string } {
  const record = join(dir, "record.json"), release = join(dir, "release"), script = join(dir, "prefix.mjs");
  writeFileSync(script, `
import { writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
const argv = process.argv.slice(2);
writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, lazy: process.env.GIT_NO_LAZY_FETCH ?? null }));
while (!existsSync(${JSON.stringify(release)})) await new Promise(done => setTimeout(done, 20));
const result = spawnSync("git", argv.slice(1), { stdio: ["ignore", "inherit", "inherit"], env: process.env });
process.exitCode = result.status ?? 1;
`);
  return { prefix: { command: process.execPath, args: [script] }, record, release };
}

test("a blob read is one bounded form", async () => {
  assert.deepEqual(blobArgs(ID40, "docs/a.json"), ["cat-file", "blob", `${ID40}:docs/a.json`]);
  assert.deepEqual(blobArgs("b".repeat(64), "docs/a.json"), ["cat-file", "blob", `${"b".repeat(64)}:docs/a.json`]);

  const refusedIds = ["A".repeat(40), "a".repeat(39)];
  for (const id of refusedIds) assert.throws(() => blobArgs(id, "docs/a.json"), TypeError, `id ${id.length}`);
  const refusedPaths = ["../a", "a:b", ".", ".git/x", "x".repeat(301), "docs/a\u0001b"];
  for (const path of refusedPaths) assert.throws(() => blobArgs(ID40, path), TypeError, JSON.stringify(path));
  const revisionPaths = ["r-g6d9fcb43", "docs/r-gABCDEF", "r-g1", "a^", "a~1", "a^{tree}", "a^{/x}", "a@{1}", "a@", "a{b", "a}b"];
  for (const path of revisionPaths) assert.throws(() => blobArgs(ID40, path), TypeError, JSON.stringify(path));
  for (const path of ["r-g", "r-gz1", "g-1234", "-x", "HEAD", "a.b-c_d+e=f"]) assert.equal(blobArgs(ID40, path)[2], `${ID40}:${path}`);

  const { dir, head } = makeRepo();
  try {
    const fake = fakePrefix(dir);
    writeFileSync(fake.release, "");
    const reader = blobReader(() => fake.prefix);
    assert.deepEqual(await reader.read(dir, head, "../a", new AbortController().signal), { state: "failed" });
    assert.deepEqual(await reader.read(dir, "A".repeat(40), "docs/a.json", new AbortController().signal), { state: "failed" });
    assert.equal(existsSync(fake.record), false, "a refused read must not start the prefix");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a blob read streams within its limits", async () => {
  const { dir, head } = makeRepo();
  const signal = new AbortController().signal;
  try {
    const direct = blobReader(() => undefined);
    const small = await direct.read(dir, head, "docs/a.json", signal);
    assert.equal(small.state, "read");
    assert.deepEqual(small.state === "read" ? small.bytes : undefined, Buffer.from(SMALL));
    assert.deepEqual(await direct.read(dir, head, "docs/empty.txt", signal), { state: "read", bytes: Buffer.alloc(0) });
    assert.equal((await direct.read(dir, head, "big.bin", signal)).state, "too-large");
    assert.deepEqual(await direct.read(dir, head, "docs/missing.json", signal), { state: "failed" });

    const fake = fakePrefix(dir);
    writeFileSync(fake.release, "");
    const recorded = blobReader(() => fake.prefix);
    assert.equal((await recorded.read(dir, head, "docs/a.json", signal)).state, "read");
    const seen = JSON.parse(readFileSync(fake.record, "utf8")) as { argv: string[]; lazy: string | null };
    assert.deepEqual(seen.argv, ["git", ...teamGitArgs(dir, blobArgs(head, "docs/a.json"))]);
    assert.equal(seen.lazy, "1");
    rmSync(fake.release, { force: true });

    const stalledFake = join(dir, "stalled");
    mkdirSync(stalledFake);
    const hold = fakePrefix(stalledFake);
    const stalled = blobReader(() => hold.prefix, { timeoutMs: 200, stop: () => false });
    const started = Date.now();
    try {
      assert.deepEqual(await stalled.read(dir, head, "docs/a.json", signal), { state: "failed" });
      assert.ok(Date.now() - started >= 150 && Date.now() - started < 5000, `answered after ${Date.now() - started} ms`);
      assert.equal(stalled.stalled(), 1);
      writeFileSync(hold.release, "");
      const deadline = Date.now() + 10_000;
      while (stalled.stalled() !== 0 && Date.now() < deadline) await new Promise(done => setTimeout(done, 50));
      assert.equal(stalled.stalled(), 0);
    } finally {
      writeFileSync(hold.release, "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const BLOB40 = "c".repeat(40);
const entry = (mode: string, type: string, id: string, path: string) => Buffer.from(`${mode} ${type} ${id}\t${path}\0`);

test("a pin lookup is one bounded form", () => {
  assert.deepEqual(pinEntryArgs(ID40, "docs/a.json"), ["ls-tree", "-z", "--full-tree", ID40, "--", "docs/a.json"]);
  for (const id of ["A".repeat(40), "a".repeat(39)]) assert.throws(() => pinEntryArgs(id, "docs/a.json"), TypeError);
  for (const path of ["../a", "a:b", ".", ".git/x", "x".repeat(301), "docs/a\u0001b", "a^", "a@{1}"]) assert.throws(() => pinEntryArgs(ID40, path), TypeError, JSON.stringify(path));
});

test("a pin entry parses strictly", () => {
  const regular = (mode: "100644" | "100755") => ({ state: "regular", commit: ID40, path: "docs/a.json", mode, blob: BLOB40 });
  const table: [string, Buffer, unknown][] = [
    ["a regular file", entry("100644", "blob", BLOB40, "docs/a.json"), regular("100644")],
    ["an executable file", entry("100755", "blob", BLOB40, "docs/a.json"), regular("100755")],
    ["a sha-256 object", entry("100644", "blob", "d".repeat(64), "docs/a.json"), { ...regular("100644"), blob: "d".repeat(64) }],
    ["a symlink", entry("120000", "blob", BLOB40, "docs/a.json"), { state: "not-regular" }],
    ["a submodule", entry("160000", "commit", BLOB40, "docs/a.json"), { state: "not-regular" }],
    ["a tree", entry("040000", "tree", BLOB40, "docs/a.json"), { state: "not-regular" }],
    ["no output", Buffer.alloc(0), { state: "missing" }],
    ["another path", entry("100644", "blob", BLOB40, "docs/a.json.bak"), { state: "missing" }],
    ["a different case", entry("100644", "blob", BLOB40, "docs/A.json"), { state: "missing" }],
    ["two records", Buffer.concat([entry("100644", "blob", BLOB40, "docs/a.json"), entry("100644", "blob", BLOB40, "docs/a.json")]), { state: "missing" }],
    ["a child of the path", Buffer.concat([entry("100644", "blob", BLOB40, "docs/a.json/x"), entry("100644", "blob", BLOB40, "docs/a.json/y")]), { state: "missing" }],
    ["a partial trailing record", Buffer.concat([entry("100644", "blob", BLOB40, "docs/a.json"), Buffer.from("100644 blob")]), { state: "unreadable" }],
    ["an unterminated record", Buffer.from(`100644 blob ${BLOB40}\tdocs/a.json`), { state: "unreadable" }],
    ["a record with no tab", Buffer.from(`100644 blob ${BLOB40} docs/a.json\0`), { state: "unreadable" }],
    ["a short object id", entry("100644", "blob", "c".repeat(39), "docs/a.json"), { state: "unreadable" }],
    ["a regular mode on a tree", entry("100644", "tree", BLOB40, "docs/a.json"), { state: "unreadable" }],
    ["only a terminator", Buffer.from("\0"), { state: "unreadable" }],
  ];
  for (const [name, bytes, expected] of table) assert.deepEqual(parsePinEntry(bytes, ID40, "docs/a.json"), expected, name);
});

test("a pin lookup reads the real tree entry of a commit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "git-pin-"));
  try {
    run(dir, "init", "-q", "--template=");
    run(dir, "config", "user.name", "Placeholder Author");
    run(dir, "config", "user.email", "placeholder@example.invalid");
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "rank.mjs"), "export {};\n");
    writeFileSync(join(dir, "scripts", "run.sh"), "#!/bin/sh\n");
    symlinkSync("rank.mjs", join(dir, "scripts", "link.mjs"));
    run(dir, "add", "-A");
    run(dir, "update-index", "--chmod=+x", "scripts/run.sh");
    run(dir, "update-index", "--add", "--cacheinfo", `160000,${"e".repeat(40)},vendor/sub`);
    run(dir, "commit", "-q", "-m", "first");
    const first = run(dir, "rev-parse", "HEAD");
    const blob = run(dir, "rev-parse", "HEAD:scripts/rank.mjs");
    run(dir, "update-index", "--chmod=+x", "scripts/rank.mjs");
    run(dir, "commit", "-q", "-m", "mode");
    const second = run(dir, "rev-parse", "HEAD");
    const reader = blobReader(() => undefined);
    const signal = new AbortController().signal;
    const at = (commit: string, path: string) => reader.pin(dir, commit, path, signal);

    assert.deepEqual(await at(first, "scripts/rank.mjs"), { state: "regular", commit: first, path: "scripts/rank.mjs", mode: "100644", blob });
    assert.deepEqual(await at(second, "scripts/rank.mjs"), { state: "regular", commit: second, path: "scripts/rank.mjs", mode: "100755", blob }, "a mode change keeps the blob and changes the mode");
    assert.deepEqual(await at(first, "scripts/run.sh"), { state: "regular", commit: first, path: "scripts/run.sh", mode: "100755", blob: run(dir, "rev-parse", "HEAD~1:scripts/run.sh") });
    assert.deepEqual(await at(first, "scripts/link.mjs"), { state: "not-regular" }, "a symlink is not a regular file");
    assert.deepEqual(await at(first, "vendor/sub"), { state: "not-regular" }, "a submodule is not a regular file");
    assert.deepEqual(await at(first, "scripts"), { state: "not-regular" }, "a directory is not a regular file");
    assert.deepEqual(await at(first, "scripts/rank"), { state: "missing" }, "a prefix of a name is missing");
    assert.deepEqual(await at(first, "scripts/nothing.mjs"), { state: "missing" });
    assert.deepEqual(await at("f".repeat(40), "scripts/rank.mjs"), { state: "unreadable" }, "an unknown commit cannot be read");
    assert.deepEqual(await at(first, "../scripts"), { state: "unreadable" }, "a refused path starts no process");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
