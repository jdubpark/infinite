import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { prepareMemberTrace } from "../packages/host/src/member-traces.js";
import type { Config } from "../packages/host/src/types.js";
import type { TeamAssignment } from "../packages/host/src/team-types.js";

const MANIFEST = "infinite-trace.json";
const require = createRequire(import.meta.url);
const fsModule = require("node:fs") as Record<string, unknown>;

type FsFn = (...args: unknown[]) => unknown;

function withPatchedFs<T>(patches: Record<string, (original: FsFn) => FsFn>, body: () => T): T {
  const originals: [string, unknown][] = [];
  for (const [name, wrap] of Object.entries(patches)) {
    const original = fsModule[name];
    originals.push([name, original]);
    fsModule[name] = Object.assign(wrap(original as FsFn), original);
  }
  syncBuiltinESMExports();
  try {
    return body();
  } finally {
    for (const [name, original] of originals) fsModule[name] = original;
    syncBuiltinESMExports();
  }
}

function captureWarnings<T>(body: () => T): { result: T; logged: string[] } {
  const logged: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    logged.push(args.map(arg => arg instanceof Error ? `${arg.message} ${arg.stack}` : String(arg)).join(" "));
  };
  try {
    return { result: body(), logged };
  } finally {
    console.warn = warn;
  }
}

function traceSetup() {
  const root = mkdtempSync(join(tmpdir(), "inf-trace-wave4-"));
  const runId = randomUUID();
  const memberId = randomUUID();
  const config = {
    stateDir: root,
    teams: { workspaceDir: join(root, "workspace"), memberTraces: { enabled: true, memberBytes: 1000, runBytes: 5000 } },
  } satisfies Pick<Config, "stateDir" | "teams">;
  const assignment = { runId, memberId, revision: 1, role: "implementer", taskId: "a" } satisfies TeamAssignment;
  const traceDir = join(root, "teams", "traces", runId, memberId);
  return { root, config, assignment, traceDir };
}

function isTempManifestPath(traceDir: string, value: unknown): boolean {
  const path = String(value);
  return path.startsWith(traceDir) && path.includes(`.${MANIFEST}.`) && path.endsWith(".tmp");
}

test("prepareMemberTrace loops on short writeSync returns, fsyncs, sets 0o600, and removes temp files", () => {
  const { root, config, assignment, traceDir } = traceSetup();
  const sessionId = `session-\u2713-\u00e9-${randomUUID()}`;
  let targetFd: number | undefined;
  let writeCalls = 0;
  let fsyncCalls = 0;
  try {
    const prepared = withPatchedFs({
      openSync: original => (...args) => {
        const fd = original(...args) as number;
        if (isTempManifestPath(traceDir, args[0])) targetFd = fd;
        return fd;
      },
      writeSync: original => (...args) => {
        if (args[0] !== targetFd) return original(...args);
        writeCalls++;
        const [fd, buffer, offset, length, position] = args;
        const available = typeof length === "number" ? length : (buffer as Uint8Array).byteLength;
        const chunk = Math.min(available, 13);
        return position === undefined ? original(fd, buffer, offset, chunk) : original(fd, buffer, offset, chunk, position);
      },
      fsyncSync: original => (...args) => {
        if (args[0] === targetFd) fsyncCalls++;
        return original(...args);
      },
      closeSync: original => (...args) => {
        if (args[0] === targetFd) targetFd = undefined;
        return original(...args);
      },
    }, () => prepareMemberTrace(config, sessionId, "codex", assignment, { command: process.execPath, args: [] }));

    assert.equal(prepared, traceDir);
    assert.ok(writeCalls > 1, "expected multiple writeSync calls for short writes");
    assert.equal(fsyncCalls, 1);
    assert.deepEqual(readdirSync(traceDir), [MANIFEST]);
    assert.equal(statSync(join(traceDir, MANIFEST)).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(join(traceDir, MANIFEST), "utf8")) as Record<string, unknown>;
    assert.equal(parsed.version, 1);
    assert.equal(parsed.sessionId, sessionId);
    assert.equal(parsed.state, "recording");
    assert.deepEqual(parsed.caps, { memberBytes: 1000, runBytes: 5000 });
    assert.equal(parsed.sessionRecord, "kept");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepareMemberTrace returns undefined and leaves no manifest or temp files when writeSync throws mid-write", () => {
  const { root, config, assignment, traceDir } = traceSetup();
  const sessionId = randomUUID();
  let targetFd: number | undefined;
  let writeCalls = 0;
  try {
    const { result, logged } = captureWarnings(() => withPatchedFs({
      openSync: original => (...args) => {
        const fd = original(...args) as number;
        if (isTempManifestPath(traceDir, args[0])) targetFd = fd;
        return fd;
      },
      writeSync: original => (...args) => {
        if (args[0] !== targetFd) return original(...args);
        writeCalls++;
        if (writeCalls === 1) {
          const [fd, buffer, offset, length] = args;
          const chunk = Math.min(typeof length === "number" ? length : (buffer as Uint8Array).byteLength, 10);
          return original(fd, buffer, offset, chunk);
        }
        throw Object.assign(new Error("No space left on device"), { code: "ENOSPC" });
      },
      closeSync: original => (...args) => {
        if (args[0] === targetFd) targetFd = undefined;
        return original(...args);
      },
    }, () => prepareMemberTrace(config, sessionId, "codex", assignment, { command: process.execPath, args: [] })));

    assert.equal(result, undefined);
    assert.equal(writeCalls, 2);
    assert.equal(existsSync(join(traceDir, MANIFEST)), false);
    assert.deepEqual(readdirSync(traceDir), []);
    assert.equal(logged.length, 1);
    assert.match(logged[0]!, /ENOSPC/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepareMemberTrace returns undefined and removes orphaned temp files when renameSync throws", () => {
  const { root, config, assignment, traceDir } = traceSetup();
  const sessionId = randomUUID();
  let renameCalls = 0;
  try {
    const { result, logged } = captureWarnings(() => withPatchedFs({
      renameSync: original => (...args) => {
        if (isTempManifestPath(traceDir, args[0])) {
          renameCalls++;
          throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        }
        return original(...args);
      },
    }, () => prepareMemberTrace(config, sessionId, "codex", assignment, { command: process.execPath, args: [] })));

    assert.equal(result, undefined);
    assert.equal(renameCalls, 1);
    assert.equal(existsSync(join(traceDir, MANIFEST)), false);
    assert.deepEqual(readdirSync(traceDir), []);
    assert.equal(logged.length, 1);
    assert.match(logged[0]!, /EACCES/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
