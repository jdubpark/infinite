import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initialAttention } from "@infinite/attention";
import { socketPath } from "../packages/host/src/ipc.js";
import { headlessLaunch } from "../packages/host/src/launch.js";
import { Manager } from "../packages/host/src/manager.js";
import type { Config, Session } from "../packages/host/src/types.js";
import { seal, writeSealed } from "../packages/host/src/vault.js";

function makeFixture(maxSessions = 4) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inf-meta-unseal-")));
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const projectDir = join(root, "project");
  const keyFile = join(root, "key");
  const key = randomBytes(32);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, key, { mode: 0o600 });
  const config = {
    port: 0,
    origin: "http://127.0.0.1",
    keyFile,
    stateDir,
    runDir,
    environment: "local",
    enableDemo: true,
    maxSessions,
    tokens: [],
    projects: [{ id: "proj-1", name: "Project 1", path: projectDir }],
    agents: { demo: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] } },
  } as Config;
  const manager = new Manager(config, key);
  const metaPath = (id: string) => join(stateDir, "sessions", id, "meta.sealed");
  const writeMeta = (id: string, payload: unknown, scope = `${id}:meta`, sealingKey = key) => {
    const dir = join(stateDir, "sessions", id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeSealed(join(dir, "meta.sealed"), sealingKey, scope, payload);
  };
  const validHandoffPolicy = (id: string) => ({
    sourceSessionId: id,
    projectId: "proj-1",
    path: projectDir,
    userRequest: "Finish the change",
    lineup: {
      coordinator: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" },
      implementers: [{ id: "impl", label: "Implementer", provider: "codex", model: "gpt-5.4", effort: "medium", tier: "light" }],
      integrator: { id: "int", label: "Integrator", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" },
      reviewer: { id: "rev", label: "Reviewer", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" },
    },
    project: { checks: [{ command: "npm", args: ["test"] }] },
    workspaceDir: "/home/dev/projects/infinite",
    maxMinutes: 60,
    maxMembers: 16 as const,
    parallelism: 2 as const,
  });
  const validSession = (id: string, extra: Partial<Session> = {}): Session => ({
    id,
    provider: "claude",
    title: "Session title",
    projectId: "proj-1",
    cwd: projectDir,
    createdAt: "2026-11-26T00:00:00.000Z",
    status: "exited",
    contextVersion: 2,
    context: "shared context",
    initialPrompt: "verify metadata",
    backend: "infinite",
    executionLocation: "cloud",
    executionIdentity: "production",
    purpose: "work",
    runtime: { id: "rt-1", location: "local", transport: "pty" },
    headless: { channel: true, allowlist: ["Bash"] },
    workspace: { cwd: "/home/dev/projects/infinite", roots: ["/home/dev/projects/infinite"] },
    team: { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer", taskId: "task-1" },
    teamModelProfile: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-4-6", effort: "high", tier: "strong" },
    handoff: { policy: validHandoffPolicy(id) as unknown as NonNullable<Session["handoff"]>["policy"] },
    contextSources: [{ projectId: "proj-1", version: 2 }],
    nativeArgs: ["--print"],
    ...extra,
  });
  return { root, stateDir, runDir, projectDir, key, config, manager, metaPath, writeMeta, validSession, validHandoffPolicy, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("Manager.meta round-trips valid sealed session metadata and normalizes legacy empty headless allowlists", async () => {
  const f = makeFixture();
  try {
    const id = randomUUID();
    const session = f.validSession(id);
    const fingerprint = "a".repeat(64);
    f.writeMeta(id, { session, fingerprint });

    const stored = f.manager.meta(id);
    assert.deepEqual(stored, { session, fingerprint });

    const listed = await f.manager.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.id, id);
    assert.equal(listed[0]?.title, session.title);
    assert.deepEqual(listed[0]?.runtime, session.runtime);

    assert.deepEqual(headlessLaunch("claude", { command: "claude", args: ["-p", "--allowedTools", ""] }), { headless: true, allowlist: [] });
    assert.deepEqual(headlessLaunch("claude", { command: "claude", args: ["-p", "--allowedTools", "", "Read"] }), { headless: true, allowlist: ["Read"] });

    const legacyEmptyAllowlistId = randomUUID();
    f.writeMeta(legacyEmptyAllowlistId, {
      session: f.validSession(legacyEmptyAllowlistId, { headless: { channel: true, allowlist: [""] } }),
      fingerprint: "d".repeat(64),
    });
    assert.deepEqual(f.manager.meta(legacyEmptyAllowlistId).session.headless, { channel: true });

    const legacyMixedAllowlistId = randomUUID();
    f.writeMeta(legacyMixedAllowlistId, {
      session: f.validSession(legacyMixedAllowlistId, { headless: { channel: false, reason: "policy", allowlist: ["", "Read"] } }),
      fingerprint: "e".repeat(64),
    });
    assert.deepEqual(f.manager.meta(legacyMixedAllowlistId).session.headless, { channel: false, reason: "policy", allowlist: ["Read"] });
  } finally {
    f.close();
  }
});

test("Manager.meta fails closed on tampered, wrong-scope, mismatched-id, and malformed sealed metadata", async () => {
  const f = makeFixture();
  try {
    const baseId = randomUUID();
    const otherId = randomUUID();
    const baseSession = f.validSession(baseId);
    const baseStored = { session: baseSession, fingerprint: "b".repeat(64) };
    const { fingerprint: _noFp, ...withoutFingerprint } = baseStored;
    const { session: _noSession, ...withoutSession } = baseStored;
    const { cwd: _noCwd, ...sessionWithoutCwd } = baseSession;
    const validPolicy = f.validHandoffPolicy(baseId);
    const { maxMinutes: _noMaxMinutes, ...policyWithoutMaxMinutes } = validPolicy;

    const badPayloads: { name: string; payload: unknown; keepSessionId?: boolean }[] = [
      { name: "null payload", payload: null },
      { name: "array payload", payload: [] },
      { name: "missing session", payload: withoutSession },
      { name: "null session", payload: { session: null, fingerprint: "fp" } },
      { name: "array session", payload: { session: [], fingerprint: "fp" } },
      { name: "string session", payload: { session: "bad", fingerprint: "fp" } },
      { name: "missing fingerprint", payload: withoutFingerprint },
      { name: "empty fingerprint", payload: { ...baseStored, fingerprint: "" } },
      { name: "non-string fingerprint", payload: { ...baseStored, fingerprint: 123 } },
      { name: "mismatched session id", payload: { session: f.validSession(otherId), fingerprint: "fp" }, keepSessionId: true },
      { name: "unknown provider", payload: { ...baseStored, session: { ...baseSession, provider: "unknown-ai" } } },
      { name: "unknown status", payload: { ...baseStored, session: { ...baseSession, status: "zombie" } } },
      { name: "missing cwd", payload: { ...baseStored, session: sessionWithoutCwd } },
      { name: "negative contextVersion", payload: { ...baseStored, session: { ...baseSession, contextVersion: -1 } } },
      { name: "fractional contextVersion", payload: { ...baseStored, session: { ...baseSession, contextVersion: 1.5 } } },
      { name: "non-string initialPrompt", payload: { ...baseStored, session: { ...baseSession, initialPrompt: 42 } } },
      { name: "invalid runtime transport", payload: { ...baseStored, session: { ...baseSession, runtime: { id: "rt", location: "local", transport: "ssh" } } } },
      { name: "invalid headless false without reason", payload: { ...baseStored, session: { ...baseSession, headless: { channel: false } } } },
      { name: "invalid headless non-string allowlist", payload: { ...baseStored, session: { ...baseSession, headless: { channel: true, allowlist: [42] } } } },
      { name: "invalid team assignment revision string", payload: { ...baseStored, session: { ...baseSession, team: { runId: "r", memberId: "m", revision: "1", role: "implementer" } } } },
      { name: "negative team assignment revision", payload: { ...baseStored, session: { ...baseSession, team: { runId: "r", memberId: "m", revision: -1, role: "implementer" } } } },
      { name: "unknown team assignment role", payload: { ...baseStored, session: { ...baseSession, team: { runId: "r", memberId: "m", revision: 1, role: "superuser" } } } },
      { name: "mismatched teamModelProfile provider", payload: { ...baseStored, session: { ...baseSession, provider: "opencode", teamModelProfile: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-4-6", effort: "high" } } } },
      { name: "malformed teamModelProfile missing effort", payload: { ...baseStored, session: { ...baseSession, teamModelProfile: { id: "coord", label: "Coordinator", provider: "claude", model: "claude-opus-4-6" } } } },
      { name: "malformed contextSources empty record", payload: { ...baseStored, session: { ...baseSession, contextSources: [{}] } } },
      { name: "malformed handoff policy missing maxMinutes", payload: { ...baseStored, session: { ...baseSession, handoff: { policy: policyWithoutMaxMinutes } } } },
      { name: "malformed handoff policy zero maxMinutes", payload: { ...baseStored, session: { ...baseSession, handoff: { policy: { ...validPolicy, maxMinutes: 0 } } } } },
      { name: "malformed handoff policy huge maxMinutes", payload: { ...baseStored, session: { ...baseSession, handoff: { policy: { ...validPolicy, maxMinutes: 1e30 } } } } },
      { name: "malformed handoff policy maxMinutes exceeding project snapshot", payload: { ...baseStored, session: { ...baseSession, handoff: { policy: { ...validPolicy, maxMinutes: 120 } } } } },
      { name: "malformed handoff policy excessive maxMembers", payload: { ...baseStored, session: { ...baseSession, handoff: { policy: { ...validPolicy, maxMembers: 160 } } } } },
      { name: "malformed handoff policy wrong parallelism", payload: { ...baseStored, session: { ...baseSession, handoff: { policy: { ...validPolicy, parallelism: 4 } } } } },
      { name: "malformed handoff policy empty implementers", payload: { ...baseStored, session: { ...baseSession, handoff: { policy: { ...validPolicy, lineup: { ...validPolicy.lineup, implementers: [] } } } } } },
      { name: "invalid workspace roots", payload: { ...baseStored, session: { ...baseSession, workspace: { cwd: "/home/dev/projects/infinite", roots: [123] } } } },
      { name: "invalid nativeArgs", payload: { ...baseStored, session: { ...baseSession, nativeArgs: ["--ok", 99] } } },
      { name: "invalid purpose", payload: { ...baseStored, session: { ...baseSession, purpose: "rogue" } } },
      { name: "invalid executionIdentity", payload: { ...baseStored, session: { ...baseSession, executionIdentity: "root" } } },
    ];

    for (const item of badPayloads) {
      const id = randomUUID();
      const raw = item.payload;
      const payload = !item.keepSessionId
        && raw && typeof raw === "object" && !Array.isArray(raw)
        && "session" in raw && raw.session && typeof raw.session === "object" && !Array.isArray(raw.session)
        ? { ...(raw as Record<string, unknown>), session: { ...(raw.session as Record<string, unknown>), id } }
        : raw;
      f.writeMeta(id, payload);
      assert.throws(() => f.manager.meta(id), /Invalid session metadata/, item.name);
    }

    const wrongScopeId = randomUUID();
    f.writeMeta(wrongScopeId, { session: f.validSession(wrongScopeId), fingerprint: "fp" }, `${otherId}:meta`);
    assert.throws(() => f.manager.meta(wrongScopeId));

    const wrongKeyId = randomUUID();
    f.writeMeta(wrongKeyId, { session: f.validSession(wrongKeyId), fingerprint: "fp" }, `${wrongKeyId}:meta`, randomBytes(32));
    assert.throws(() => f.manager.meta(wrongKeyId));

    const tamperedId = randomUUID();
    const rawSealed = seal(f.key, `${tamperedId}:meta`, { session: f.validSession(tamperedId), fingerprint: "fp" });
    const parsedEnvelope = JSON.parse(rawSealed) as { v: number; n: string; c: string; t: string };
    const tamperedBytes = Buffer.from(parsedEnvelope.c, "base64");
    tamperedBytes[0] ^= 0xff;
    parsedEnvelope.c = tamperedBytes.toString("base64");
    mkdirSync(join(f.stateDir, "sessions", tamperedId), { recursive: true, mode: 0o700 });
    writeFileSync(f.metaPath(tamperedId), JSON.stringify(parsedEnvelope));
    assert.throws(() => f.manager.meta(tamperedId));

    const listed = await f.manager.list();
    assert.deepEqual(listed, []);
  } finally {
    f.close();
  }
});

test("Manager.meta strips __proto__, constructor, and prototype keys at every nesting level", async () => {
  const f = makeFixture();
  try {
    const id = randomUUID();
    const session = f.validSession(id);
    const { runtime, team, ...sessionRest } = session;
    const runtimeJson = JSON.stringify(runtime);
    const teamJson = JSON.stringify(team);
    const restJson = JSON.stringify(sessionRest);
    const injectedSession = JSON.parse(
      `{"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true},`
      + `"runtime":{"__proto__":{"rtPolluted":true},"constructor":{"bad":1},"prototype":{"bad":2},${runtimeJson.slice(1)},`
      + `"team":{"__proto__":{"teamPolluted":true},"constructor":{"bad":1},"prototype":{"bad":2},${teamJson.slice(1)},`
      + `${restJson.slice(1)}`,
    ) as Record<string, unknown>;
    const injectedEnvelope = JSON.parse(
      `{"__proto__":{"topPolluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"extraTop":"drop-me","session":${JSON.stringify(injectedSession)},"fingerprint":"${"c".repeat(64)}"}`,
    ) as Record<string, unknown>;
    assert.equal(Object.hasOwn(injectedEnvelope, "__proto__"), true);
    assert.equal(Object.hasOwn(injectedSession, "__proto__"), true);
    assert.equal(Object.hasOwn(injectedSession.runtime as object, "__proto__"), true);
    assert.equal(Object.hasOwn(injectedSession.team as object, "__proto__"), true);
    f.writeMeta(id, injectedEnvelope);

    const stored = f.manager.meta(id);
    assert.equal(stored.session.id, id);
    assert.equal(stored.fingerprint, "c".repeat(64));
    for (const target of [stored, stored.session, stored.session.runtime, stored.session.team]) {
      assert.ok(target && typeof target === "object");
      assert.equal(Object.hasOwn(target, "__proto__"), false);
      assert.equal(Object.hasOwn(target, "constructor"), false);
      assert.equal(Object.hasOwn(target, "prototype"), false);
    }
    assert.equal(Object.hasOwn(stored, "extraTop"), false);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
    assert.equal(({} as Record<string, unknown>).topPolluted, undefined);
    assert.equal(({} as Record<string, unknown>).rtPolluted, undefined);
    assert.equal(({} as Record<string, unknown>).teamPolluted, undefined);

    const listed = await f.manager.list();
    assert.equal(listed.length, 1);
    assert.equal(Object.hasOwn(listed[0]!, "__proto__"), false);
    assert.equal(Object.hasOwn(listed[0]!, "constructor"), false);
    assert.equal(Object.hasOwn(listed[0]!, "prototype"), false);
  } finally {
    f.close();
  }
});

test("A live worker with malformed metadata stays hidden from Manager.list but still counts toward maxSessions", async () => {
  const f = makeFixture(1);
  const brokenId = randomUUID();
  let server: Server | undefined;
  try {
    f.writeMeta(brokenId, {
      session: { ...f.validSession(brokenId), contextVersion: -1 },
      fingerprint: "f".repeat(64),
    });
    server = createServer(socket => {
      socket.on("error", () => {});
      let buf = "";
      socket.on("data", chunk => {
        buf += chunk;
        if (buf.includes("\n")) {
          socket.end(`${JSON.stringify({ result: { status: "running", seq: 1, screen: "", attention: initialAttention(new Date().toISOString(), false) } })}\n`);
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(socketPath(f.runDir, brokenId), resolve);
    });

    assert.deepEqual(await f.manager.list(), []);
    const unreadable = await f.manager.unreadableActiveStates();
    assert.equal(unreadable.length, 1);
    assert.equal(unreadable[0]?.id, brokenId);
    assert.equal(unreadable[0]?.state.status, "running");

    await assert.rejects(
      f.manager.create({ requestId: randomUUID(), provider: "demo", projectId: "proj-1", title: "Second", prompt: "" }),
      /session limit/,
    );
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    f.close();
  }
});

test("A dead-socket unreadable session with a live saved workerPid still counts toward maxSessions", async () => {
  const f = makeFixture(1);
  const brokenId = randomUUID();
  try {
    f.writeMeta(brokenId, {
      session: { ...f.validSession(brokenId), contextVersion: -1 },
      fingerprint: "f".repeat(64),
    });
    writeSealed(join(f.stateDir, "sessions", brokenId, "status.sealed"), f.key, `${brokenId}:status`, {
      status: "running",
      seq: 2,
      screen: "",
      workerPid: process.pid,
      attention: initialAttention(new Date().toISOString(), false),
    });

    assert.deepEqual(await f.manager.list(), []);
    const unreadable = await f.manager.unreadableActiveStates();
    assert.equal(unreadable.length, 1);
    assert.equal(unreadable[0]?.state.status, "unavailable");
    assert.equal(unreadable[0]?.state.workerPid, process.pid);

    await assert.rejects(
      f.manager.create({ requestId: randomUUID(), provider: "demo", projectId: "proj-1", title: "Second", prompt: "" }),
      /session limit/,
    );
  } finally {
    f.close();
  }
});

test("assertHandoffAlone ignores exited sessions with malformed metadata while still failing closed on non-exited ones", async () => {
  const f = makeFixture();
  try {
    const sourceId = randomUUID();
    const exitedBrokenId = randomUUID();
    f.writeMeta(sourceId, { session: f.validSession(sourceId, { status: "running" }), fingerprint: "a".repeat(64) });
    f.writeMeta(exitedBrokenId, { session: { ...f.validSession(exitedBrokenId), contextVersion: -1 }, fingerprint: "b".repeat(64) });
    writeSealed(join(f.stateDir, "sessions", exitedBrokenId, "status.sealed"), f.key, `${exitedBrokenId}:status`, {
      status: "exited",
      seq: 1,
      screen: "",
      attention: initialAttention(new Date().toISOString(), false),
    });

    await f.manager.assertHandoffAlone(sourceId);

    const liveBrokenId = randomUUID();
    f.writeMeta(liveBrokenId, { session: { ...f.validSession(liveBrokenId), contextVersion: -1 }, fingerprint: "c".repeat(64) });
    await assert.rejects(() => f.manager.assertHandoffAlone(sourceId), /Invalid session metadata/);
  } finally {
    f.close();
  }
});

test("meta and list accept antigravity sessions with recorded model and reject invalid model values", async () => {
  const f = makeFixture();
  try {
    const id = randomUUID();
    f.writeMeta(id, {
      session: f.validSession(id, {
        provider: "antigravity",
        model: "gemini-4-neon-xhigh",
        teamModelProfile: { id: "neon", label: "Neon", provider: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh", tier: "strong" },
      }),
      fingerprint: "a".repeat(64),
    });
    const stored = f.manager.meta(id);
    assert.equal(stored.session.provider, "antigravity");
    assert.equal(stored.session.model, "gemini-4-neon-xhigh");
    const listed = await f.manager.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.provider, "antigravity");
    assert.equal("model" in (listed[0] as Record<string, unknown>), false);

    const emptyModelId = randomUUID();
    f.writeMeta(emptyModelId, { session: { ...f.validSession(emptyModelId), model: "" }, fingerprint: "b".repeat(64) });
    assert.throws(() => f.manager.meta(emptyModelId), /Invalid session metadata/);
  } finally {
    f.close();
  }
});
