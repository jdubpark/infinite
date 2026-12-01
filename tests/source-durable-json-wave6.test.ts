import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ProjectSourceService } from "../packages/host/src/project-source.js";
import { beginSourceUploadAttempt } from "../packages/host/src/source-upload-receipt.js";
import type { Config } from "../packages/host/src/types.js";

const require = createRequire(import.meta.url);
const fsModule = require("node:fs") as Record<string, unknown>;

type FsFn = (...args: unknown[]) => unknown;

async function withPatchedFs<T>(patches: Record<string, (original: FsFn) => FsFn>, body: () => Promise<T> | T): Promise<T> {
  const originals: [string, unknown][] = [];
  for (const [name, wrap] of Object.entries(patches)) {
    const original = fsModule[name];
    originals.push([name, original]);
    fsModule[name] = Object.assign(wrap(original as FsFn), original);
  }
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    for (const [name, original] of originals) fsModule[name] = original;
    syncBuiltinESMExports();
  }
}

function projectSourceSetup() {
  const root = mkdtempSync(join(tmpdir(), "inf-source-wave6-"));
  const stateDir = join(root, "state");
  const mirrorDir = join(root, "mirrors");
  const projectPath = join(root, "project");
  mkdirSync(join(mirrorDir, "example.git"), { recursive: true });
  mkdirSync(projectPath, { recursive: true });
  const config: Config = {
    port: 0,
    origin: "http://localhost",
    stateDir,
    runDir: join(root, "runs"),
    keyFile: join(root, "key"),
    tokens: [],
    projects: [{
      id: "example",
      name: "Example",
      path: projectPath,
      source: { mode: "github", repository: "example/product", baseBranch: "main" },
    }],
    agents: {},
    environment: "local",
    enableDemo: false,
    maxSessions: 1,
    source: { mirrorDir, remoteOverrides: { example: join(root, "missing.git") } },
  };
  const service = new ProjectSourceService(config, {
    running: async () => false,
    prefix: { command: process.execPath, args: ["-e", "process.exit(1)"] },
  });
  const statusFile = join(stateDir, "projects", "example", "source", "status.json");
  return { root, service, statusFile };
}

function isTempTargetPath(targetFile: string, value: unknown): boolean {
  const path = String(value);
  return path.startsWith(`${targetFile}.`) && path.endsWith(".tmp");
}

function receiptAttemptParams(receiptsPath: string) {
  return {
    receiptsPath,
    uploadKey: "example:upload",
    requestId: randomUUID(),
    projectId: "example",
    commit: "a".repeat(40),
    confirmEmptyBegin: async () => ({ generation: randomUUID(), emptyConfirmed: true }),
    isLockAlive: () => false,
  };
}

test("ProjectSourceService.status rejects non-object and truncated status.json payloads", () => {
  const { root, service, statusFile } = projectSourceSetup();
  try {
    mkdirSync(dirname(statusFile), { recursive: true });
    for (const payload of ["null", "[1,2]", "42"]) {
      writeFileSync(statusFile, payload, "utf8");
      assert.throws(() => service.status("example"), /Invalid project source status/);
    }
    writeFileSync(statusFile, '{"mode":"github"', "utf8");
    assert.throws(() => service.status("example"), SyntaxError);

    writeFileSync(statusFile, JSON.stringify({
      mode: "github",
      repository: "example/other",
      baseBranch: "main",
      savedBranches: ["infinite/saved-20261201-abcd1234"],
      fetchStamp: "2026-12-01T00:00:00.000Z",
    }), "utf8");
    const migrated = service.status("example");
    assert.equal(migrated.repository, "example/product");
    assert.deepEqual(migrated.savedBranches, ["infinite/saved-20261201-abcd1234"]);
    assert.equal(migrated.fetchStamp, "2026-12-01T00:00:00.000Z");

    for (const badField of [
      { savedBranches: "not-an-array" },
      { fetchStamp: 123 },
      { appliedHead: 42 },
      { mirrorHead: [] },
      { fetchFailures: -1 },
      { pending: { reason: "unknown", since: "2026-12-01T00:00:00.000Z" } },
      { pending: { reason: "fetch-failed" } },
    ]) {
      writeFileSync(statusFile, JSON.stringify({
        mode: "github",
        repository: "example/product",
        baseBranch: "main",
        ...badField,
      }), "utf8");
      assert.throws(() => service.status("example"), /Invalid project source status/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ProjectSourceService writeStatus loops on short writeSync returns, fsyncs file and parent dir, sets 0o600, and leaves no temp files", async () => {
  const { root, service, statusFile } = projectSourceSetup();
  const targetFds = new Set<number>();
  const dirFds = new Set<number>();
  let writeCalls = 0;
  let fsyncCalls = 0;
  let dirFsyncCalls = 0;
  try {
    const status = await withPatchedFs({
      openSync: original => (...args) => {
        const fd = original(...args) as number;
        if (isTempTargetPath(statusFile, args[0])) targetFds.add(fd);
        else if (String(args[0]) === dirname(statusFile)) dirFds.add(fd);
        return fd;
      },
      writeSync: original => (...args) => {
        if (!targetFds.has(args[0] as number)) return original(...args);
        writeCalls++;
        const [fd, buffer, offset, length, position] = args;
        const available = typeof length === "number" ? length : (buffer as Uint8Array).byteLength;
        const chunk = Math.min(available, 11);
        return position === undefined ? original(fd, buffer, offset, chunk) : original(fd, buffer, offset, chunk, position);
      },
      fsyncSync: original => (...args) => {
        if (targetFds.has(args[0] as number)) fsyncCalls++;
        if (dirFds.has(args[0] as number)) dirFsyncCalls++;
        return original(...args);
      },
      closeSync: original => (...args) => {
        targetFds.delete(args[0] as number);
        dirFds.delete(args[0] as number);
        return original(...args);
      },
    }, () => service.refresh("example"));

    assert.equal(status.pending?.reason, "fetch-failed");
    assert.ok(writeCalls > 1);
    assert.equal(fsyncCalls, 1);
    assert.equal(dirFsyncCalls, 1);
    assert.equal(targetFds.size, 0);
    assert.equal(dirFds.size, 0);
    assert.deepEqual(readdirSync(dirname(statusFile)), ["status.json"]);
    assert.equal(statSync(statusFile).mode & 0o777, 0o600);
    assert.equal(service.status("example").pending?.reason, "fetch-failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ProjectSourceService writeStatus cleans up temp files when writeSync throws mid-write", async () => {
  const { root, service, statusFile } = projectSourceSetup();
  const targetFds = new Set<number>();
  let writeCalls = 0;
  try {
    await assert.rejects(
      () => withPatchedFs({
        openSync: original => (...args) => {
          const fd = original(...args) as number;
          if (isTempTargetPath(statusFile, args[0])) targetFds.add(fd);
          return fd;
        },
        writeSync: original => (...args) => {
          if (!targetFds.has(args[0] as number)) return original(...args);
          writeCalls++;
          if (writeCalls === 1) {
            const [fd, buffer, offset, length] = args;
            const chunk = Math.min(typeof length === "number" ? length : (buffer as Uint8Array).byteLength, 10);
            return original(fd, buffer, offset, chunk);
          }
          throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
        },
        closeSync: original => (...args) => {
          targetFds.delete(args[0] as number);
          return original(...args);
        },
      }, () => service.refresh("example")),
      { code: "ENOSPC" },
    );
    assert.equal(targetFds.size, 0);
    assert.equal(existsSync(statusFile), false);
    assert.deepEqual(readdirSync(dirname(statusFile)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ProjectSourceService writeStatus cleans up temp files when renameSync throws", async () => {
  const { root, service, statusFile } = projectSourceSetup();
  let renameCalls = 0;
  try {
    await assert.rejects(
      () => withPatchedFs({
        renameSync: original => (...args) => {
          if (isTempTargetPath(statusFile, args[0])) {
            renameCalls++;
            throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
          }
          return original(...args);
        },
      }, () => service.refresh("example")),
      { code: "EACCES" },
    );
    assert.ok(renameCalls >= 1);
    assert.equal(existsSync(statusFile), false);
    assert.deepEqual(readdirSync(dirname(statusFile)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source-upload-receipt rejects non-object and truncated JSON receipts files", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-receipt-wave6-"));
  const receiptsPath = join(root, "receipts.json");
  try {
    for (const payload of ["null", "[]", "123", '{"broken":']) {
      writeFileSync(receiptsPath, payload, "utf8");
      await assert.rejects(
        () => beginSourceUploadAttempt(receiptAttemptParams(receiptsPath)),
        /Private CLI state is unreadable/,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source-upload-receipt writeJson loops on short writeSync returns, fsyncs file and parent dir, sets 0o600, and leaves no temp files", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-receipt-wave6-"));
  const receiptsPath = join(root, "receipts.json");
  const targetFds = new Set<number>();
  const dirFds = new Set<number>();
  let writeCalls = 0;
  let fsyncCalls = 0;
  let dirFsyncCalls = 0;
  try {
    const start = await withPatchedFs({
      openSync: original => (...args) => {
        const fd = original(...args) as number;
        if (isTempTargetPath(receiptsPath, args[0])) targetFds.add(fd);
        else if (String(args[0]) === dirname(receiptsPath)) dirFds.add(fd);
        return fd;
      },
      writeSync: original => (...args) => {
        if (!targetFds.has(args[0] as number)) return original(...args);
        writeCalls++;
        const [fd, buffer, offset, length, position] = args;
        const available = typeof length === "number" ? length : (buffer as Uint8Array).byteLength;
        const chunk = Math.min(available, 13);
        return position === undefined ? original(fd, buffer, offset, chunk) : original(fd, buffer, offset, chunk, position);
      },
      fsyncSync: original => (...args) => {
        if (targetFds.has(args[0] as number)) fsyncCalls++;
        if (dirFds.has(args[0] as number)) dirFsyncCalls++;
        return original(...args);
      },
      closeSync: original => (...args) => {
        targetFds.delete(args[0] as number);
        dirFds.delete(args[0] as number);
        return original(...args);
      },
    }, async () => {
      const result = await beginSourceUploadAttempt(receiptAttemptParams(receiptsPath));
      assert.equal(result.kind, "attempt");
      try {
        result.attempt.recordCaptured("manifest-1");
        result.attempt.markConfirmed();
      } finally {
        result.attempt.release();
      }
      return result;
    });

    assert.equal(start.kind, "attempt");
    assert.ok(writeCalls > 3);
    assert.equal(fsyncCalls, 3);
    assert.equal(dirFsyncCalls, 3);
    assert.equal(targetFds.size, 0);
    assert.equal(dirFds.size, 0);
    assert.equal(statSync(receiptsPath).mode & 0o777, 0o600);
    const entries = readdirSync(dirname(receiptsPath));
    assert.equal(entries.some(name => name.endsWith(".tmp")), false);
    assert.ok(entries.includes(basename(receiptsPath)));
    const parsed = JSON.parse(readFileSync(receiptsPath, "utf8")) as Record<string, { state: string; manifestId?: string }>;
    assert.equal(parsed["example:upload"]?.state, "confirmed");
    assert.equal(parsed["example:upload"]?.manifestId, "manifest-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source-upload-receipt writeJson cleans up temp files when writeSync throws mid-write", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-receipt-wave6-"));
  const receiptsPath = join(root, "receipts.json");
  const targetFds = new Set<number>();
  let writeCalls = 0;
  try {
    await assert.rejects(
      () => withPatchedFs({
        openSync: original => (...args) => {
          const fd = original(...args) as number;
          if (isTempTargetPath(receiptsPath, args[0])) targetFds.add(fd);
          return fd;
        },
        writeSync: original => (...args) => {
          if (!targetFds.has(args[0] as number)) return original(...args);
          writeCalls++;
          if (writeCalls === 1) {
            const [fd, buffer, offset, length] = args;
            const chunk = Math.min(typeof length === "number" ? length : (buffer as Uint8Array).byteLength, 10);
            return original(fd, buffer, offset, chunk);
          }
          throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
        },
        closeSync: original => (...args) => {
          targetFds.delete(args[0] as number);
          return original(...args);
        },
      }, () => beginSourceUploadAttempt(receiptAttemptParams(receiptsPath))),
      { code: "ENOSPC" },
    );
    assert.equal(writeCalls, 2);
    assert.equal(targetFds.size, 0);
    assert.equal(existsSync(receiptsPath), false);
    assert.equal(readdirSync(dirname(receiptsPath)).some(name => name.endsWith(".tmp")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source-upload-receipt writeJson cleans up temp files when renameSync throws", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-receipt-wave6-"));
  const receiptsPath = join(root, "receipts.json");
  let renameCalls = 0;
  try {
    await assert.rejects(
      () => withPatchedFs({
        renameSync: original => (...args) => {
          if (isTempTargetPath(receiptsPath, args[0])) {
            renameCalls++;
            throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
          }
          return original(...args);
        },
      }, () => beginSourceUploadAttempt(receiptAttemptParams(receiptsPath))),
      { code: "EACCES" },
    );
    assert.equal(renameCalls, 1);
    assert.equal(existsSync(receiptsPath), false);
    assert.equal(readdirSync(dirname(receiptsPath)).some(name => name.endsWith(".tmp")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
