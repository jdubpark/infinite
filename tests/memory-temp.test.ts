import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { memoryTemp } from "../scripts/memory-temp.mjs";

test("a test run gets a private directory and clears only directories whose run is gone", () => {
  const root = mkdtempSync(join(tmpdir(), "memory-temp-"));
  try {
    const gone = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }));
    const [stale, live, other] = [`infinite-tests-${gone}-a`, `infinite-tests-${process.pid}-b`, "another-program"].map(name => join(root, name));
    for (const directory of [stale!, live!, other!]) {
      mkdirSync(directory);
      writeFileSync(join(directory, "file"), "x");
    }
    const made = memoryTemp({ root, minimumSpace: 0, minimumMemory: 0 });
    assert.ok(made);
    assert.match(basename(made), new RegExp(`^infinite-tests-${process.pid}-`));
    assert.equal(statSync(made).mode & 0o777, 0o700);
    assert.deepEqual([stale!, live!, other!].map(existsSync), [false, true, true]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tests stay on disk when memory is short or absent", () => {
  const root = mkdtempSync(join(tmpdir(), "memory-temp-"));
  try {
    assert.equal(memoryTemp({ root, minimumSpace: Number.MAX_SAFE_INTEGER, minimumMemory: 0 }), undefined);
    assert.equal(memoryTemp({ root, minimumSpace: 0, minimumMemory: Number.MAX_SAFE_INTEGER }), undefined);
    assert.equal(memoryTemp({ root: join(root, "absent") }), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
