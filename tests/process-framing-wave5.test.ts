import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newWitness, operationCensus } from "../packages/host/src/process-census.js";
import { RepositoryGraphs } from "../packages/host/src/repository-graphs.js";
import type { Config } from "../packages/host/src/types.js";

const headA = "a".repeat(40);
const headB = "b".repeat(40);

test("process-census wrapper assembles multi-byte UTF-8 split across stdout chunks", { timeout: 15000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "process-framing-census-")));
  const scriptPath = join(root, "wrapper.mjs");
  const sudoPath = join(root, "sudo");
  const providerPath = join(root, "provider");
  const wrapperPath = join(root, "process-census");
  const expectedProblem = `utf8-${"\u{1F600}\u3042\u00E9".repeat(5)}`;
  const script = `
const payload = Buffer.from(JSON.stringify({ ok: false, problem: ${JSON.stringify(expectedProblem)} }) + "\\n", "utf8");
const splitA = payload.indexOf(0xf0) + 2;
const splitB = payload.indexOf(0xe3, splitA) + 1;
process.stdout.write(payload.subarray(0, splitA));
setTimeout(() => {
  process.stdout.write(payload.subarray(splitA, splitB));
  setTimeout(() => {
    process.stdout.write(payload.subarray(splitB));
  }, 15);
}, 15);
`;
  try {
    writeFileSync(scriptPath, script);
    writeFileSync(wrapperPath, "");
    writeFileSync(sudoPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`);
    chmodSync(sudoPath, 0o755);
    const result = await operationCensus(newWitness(), root, { command: sudoPath, args: ["-n", "--", providerPath] });
    assert.deepEqual(result, { ok: false, problem: expectedProblem });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("process-census wrapper rejects multi-byte UTF-8 output exceeding byte bound even when UTF-16 length is smaller", { timeout: 15000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "process-framing-census-max-")));
  const scriptPath = join(root, "wrapper.mjs");
  const sudoPath = join(root, "sudo");
  const providerPath = join(root, "provider");
  const wrapperPath = join(root, "process-census");
  const script = `
const chunk = Buffer.from("\\u3042".repeat(100_000), "utf8");
process.stdout.write(Buffer.from('{"ok":false,"problem":"', "utf8"));
let count = 0;
const timer = setInterval(() => {
  count += 1;
  process.stdout.write(chunk);
  if (count >= 15) {
    clearInterval(timer);
    process.stdout.write(Buffer.from('"}\\n', "utf8"));
  }
}, 2);
`;
  try {
    writeFileSync(scriptPath, script);
    writeFileSync(wrapperPath, "");
    writeFileSync(sudoPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`);
    chmodSync(sudoPath, 0o755);
    const result = await operationCensus(newWitness(), root, { command: sudoPath, args: ["-n", "--", providerPath] });
    assert.deepEqual(result, { ok: false, problem: "census wrapper output too large" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RepositoryGraphs assembles multi-byte UTF-8 split across stdout chunks", { timeout: 15000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "repo-graphs-utf8-")));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const expectedReason = `utf8-${"\u{1F600}\u3042\u00E9".repeat(5)}`;
  const script = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(1);
const value = key => { const index = args.indexOf(key); return index < 0 ? undefined : args[index + 1]; };
const ref = value("--ref");
const cache = value("--cache-dir");
fs.mkdirSync(cache, { recursive: true });
const graphPath = path.join(cache, "graph.json");
fs.writeFileSync(graphPath, "{}\\n");
const payload = Buffer.from(JSON.stringify({ status: "ready", requestedHead: ref, head: ref, graphPath, mode: "incremental", changedFiles: 1, deletedFiles: 0, reason: ${JSON.stringify(expectedReason)} }) + "\\n", "utf8");
const splitA = payload.indexOf(0xf0) + 2;
const splitB = payload.indexOf(0xe3, splitA) + 1;
process.stdout.write(payload.subarray(0, splitA));
setTimeout(() => {
  process.stdout.write(payload.subarray(splitA, splitB));
  setTimeout(() => {
    process.stdout.write(payload.subarray(splitB));
  }, 15);
}, 15);
`;
  const projects = [{ id: "sample-project", name: "Sample", path: project, team: {} }] as Config["projects"];
  const service = new RepositoryGraphs({ command: process.execPath, args: ["-e", script, "--"], graphifyCommand: "graphify", cacheDir: join(root, "cache"), timeoutMs: 5000, debounceMs: 0, intervalMs: 86_400_000 }, projects, root);
  try {
    const result = await service.refresh("sample-project", project, headA, "shared");
    assert.equal(result.status, "ready");
    assert.equal(result.reason, expectedReason);
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("RepositoryGraphs bounds oversized stderr without corrupting UTF-8 tail characters", { timeout: 15000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "repo-graphs-stderr-")));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const multiChunkScript = `
const head = Buffer.from("ab" + "\\u{1F600}".repeat(100), "utf8");
const spaces = Buffer.alloc(1_048_576 - 199, 0x20);
process.stderr.write(head);
setTimeout(() => {
  process.stderr.write(spaces, () => process.exit(2));
}, 15);
`;
  const singleChunkScript = `
const head = Buffer.from("ab" + "\\u{1F600}".repeat(100), "utf8");
const spaces = Buffer.alloc(1_048_576 - 199, 0x20);
process.stderr.write(Buffer.concat([head, spaces]), () => process.exit(2));
`;
  const projects = [{ id: "sample-project", name: "Sample", path: project, team: {} }] as Config["projects"];
  const multiService = new RepositoryGraphs({ command: process.execPath, args: ["-e", multiChunkScript, "--"], graphifyCommand: "graphify", cacheDir: join(root, "cache-multi"), timeoutMs: 5000, debounceMs: 0, intervalMs: 86_400_000 }, projects, root);
  const singleService = new RepositoryGraphs({ command: process.execPath, args: ["-e", singleChunkScript, "--"], graphifyCommand: "graphify", cacheDir: join(root, "cache-single"), timeoutMs: 5000, debounceMs: 0, intervalMs: 86_400_000 }, projects, root);
  try {
    const multiResult = await multiService.refresh("sample-project", project, headA, "shared");
    assert.equal(multiResult.status, "failed");
    assert.equal(multiResult.reason, "\u{1F600}".repeat(49));
    assert.equal(multiResult.reason?.includes("\uFFFD"), false);

    const singleResult = await singleService.refresh("sample-project", project, headB, "shared");
    assert.equal(singleResult.status, "failed");
    assert.equal(singleResult.reason, "\u{1F600}".repeat(49));
    assert.equal(singleResult.reason?.includes("\uFFFD"), false);
  } finally {
    multiService.close();
    singleService.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("RepositoryGraphs fails when stdout exceeds byte limit", { timeout: 15000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "repo-graphs-max-")));
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const script = `
const chunk = Buffer.from("\\u3042".repeat(100_000), "utf8");
let count = 0;
const timer = setInterval(() => {
  count += 1;
  process.stdout.write(chunk);
  if (count >= 5) clearInterval(timer);
}, 2);
`;
  const projects = [{ id: "sample-project", name: "Sample", path: project, team: {} }] as Config["projects"];
  const service = new RepositoryGraphs({ command: process.execPath, args: ["-e", script, "--"], graphifyCommand: "graphify", cacheDir: join(root, "cache"), timeoutMs: 5000, debounceMs: 0, intervalMs: 86_400_000 }, projects, root);
  try {
    const result = await service.refresh("sample-project", project, headA, "shared");
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "Graph builder output exceeded the limit.");
  } finally {
    service.close();
    rmSync(root, { recursive: true, force: true });
  }
});
