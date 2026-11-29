import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PushStore } from "../packages/host/src/push.js";
import { RepoEnrollmentService } from "../packages/host/src/repo-enrollment.js";
import { ProviderLimits } from "../packages/host/src/provider-limits.js";
import type { Config } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";

test("PushStore.list rejects malformed sealed payloads and accepts valid devices", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-push-boundary-"));
  const key = randomBytes(32);
  const file = join(dir, "push-devices.sealed");
  try {
    const store = new PushStore(dir, key);
    for (const payload of [
      {},
      null,
      ["not-an-object"],
      [null],
      [{ deviceId: "d1", platform: "android", addedAt: "2026-10-18T10:00:00.000Z" }],
      [{ deviceId: "d1", token: "ExponentPushToken[abcdefghijkl]", platform: "web", addedAt: "2026-10-18T10:00:00.000Z" }],
      [{ deviceId: 1, token: "ExponentPushToken[abcdefghijkl]", platform: "ios", addedAt: "2026-10-18T10:00:00.000Z" }],
      [{ deviceId: "d1", token: "ExponentPushToken[abcdefghijkl]", platform: "ios" }],
    ]) {
      writeSealed(file, key, "push-devices", payload);
      assert.throws(() => store.list(), { message: "Invalid push device store" });
    }

    const valid = [
      { deviceId: "controller", token: "ExponentPushToken[abcdefghijkl]", platform: "android" as const, addedAt: "2026-10-18T10:00:00.000Z" },
      { deviceId: "viewer", token: "ExponentPushToken[mnopqrstuvwx]", platform: "ios" as const, addedAt: "2026-10-18T10:05:00.000Z" },
    ];
    writeSealed(file, key, "push-devices", valid);
    assert.deepEqual(store.list(), valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RepoEnrollmentService rejects malformed sealed store payloads with exact error", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-enroll-boundary-"));
  const stateDir = join(dir, "state");
  const runDir = join(dir, "run");
  const projectDir = join(dir, "project");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const key = randomBytes(32);
  const file = join(stateDir, "repo-enrollments.sealed");
  const realProject = realpathSync(projectDir);
  const makeConfig = (): Config => ({
    port: 0,
    origin: "http://localhost",
    stateDir,
    runDir,
    keyFile: join(dir, "key"),
    tokens: [],
    projects: [{ id: "example", name: "Example", path: projectDir }],
    agents: {},
    environment: "cloud",
    enableDemo: false,
    maxSessions: 1,
  });

  try {
    for (const payload of [
      null,
      [],
      { version: 2, projects: {}, requests: {} },
      { version: 1, projects: [], requests: {} },
      { version: 1, projects: {}, requests: [] },
      { version: 1, projects: { example: null }, requests: {} },
      { version: 1, projects: { example: { path: 123, team: {}, revision: 1 } }, requests: {} },
      { version: 1, projects: { example: { path: realProject, team: [], revision: 1 } }, requests: {} },
      { version: 1, projects: { example: { path: realProject, team: {}, revision: -1 } }, requests: {} },
      { version: 1, projects: { example: { path: realProject, team: {}, revision: 1.5 } }, requests: {} },
      { version: 1, projects: {}, requests: { r1: null } },
      { version: 1, projects: {}, requests: { r1: { fingerprint: 1, projectId: "example", path: realProject, response: {} } } },
      { version: 1, projects: {}, requests: { r1: { fingerprint: "abc", projectId: "example", path: realProject, response: [] } } },
    ]) {
      writeSealed(file, key, "repo-enrollments", payload);
      assert.throws(() => new RepoEnrollmentService(makeConfig(), key), {
        message: "Unsupported repository enrollment store",
      });
    }

    const team = { checks: [{ command: "git", args: ["status"] }] };
    writeSealed(file, key, "repo-enrollments", {
      version: 1,
      projects: {
        example: { path: realProject, team, revision: 2 },
      },
      requests: {
        r1: {
          fingerprint: "fp1",
          projectId: "example",
          path: realProject,
          response: { id: "example", name: "Example", path: projectDir, revision: 2 },
          created: true,
        },
      },
    });
    const service = new RepoEnrollmentService(makeConfig(), key);
    const view = service.get("example");
    assert.equal(view.revision, 2);
    assert.deepEqual(view.team, team);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ProviderLimits falls back on invalid top-level shapes and drops malformed entries while keeping valid ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-limits-boundary-"));
  const file = join(dir, "provider-limits.sealed");
  const key = randomBytes(32);
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    for (const badTopLevel of [null, "bad", [], { limits: [], cleared: {} }, { limits: {}, cleared: [] }, { limits: {} }]) {
      writeSealed(file, key, "provider-limits", badTopLevel);
      const limits = new ProviderLimits(file, key);
      assert.deepEqual(limits.active(new Date("2026-10-18T10:05:00.000Z")), []);
    }
    assert.equal(warnings.length, 6);

    const detectedAt = "2026-10-18T10:00:00.000Z";
    const expiresAt = "2026-10-18T15:00:00.000Z";
    const clearedAt = "2026-10-18T09:30:00.000Z";
    writeSealed(file, key, "provider-limits", {
      limits: {
        claude: {
          provider: "claude",
          limit: "usage",
          detectedAt,
          expiresAt,
          sessionId: "s-valid",
          confidence: "corroborated",
        },
        codex: {
          provider: "codex",
          limit: "usage",
          detectedAt,
          expiresAt,
          sessionId: "s-bad-conf",
          confidence: "single-source",
        },
        opencode: {
          provider: "opencode",
          detectedAt,
          expiresAt: "not-a-date",
          sessionId: "s-bad-exp",
          confidence: "corroborated",
        },
        grok: {
          provider: "grok",
          limit: "invalid-kind",
          detectedAt,
          expiresAt,
          sessionId: "s-bad-kind",
          confidence: "corroborated",
        },
        demo: "not-an-object",
      },
      cleared: {
        codex: clearedAt,
        grok: "not-a-date",
        opencode: 12345,
      },
    });

    const loaded = new ProviderLimits(file, key);
    const active = loaded.active(new Date("2026-10-18T10:05:00.000Z"));
    assert.deepEqual(active.map((entry) => [entry.provider, entry.sessionId]), [["claude", "s-valid"]]);

    loaded.observe({
      provider: "codex",
      detectedAt: "2026-10-18T09:20:00.000Z",
      sessionId: "s-older-than-clear",
      confidence: "corroborated",
    });
    assert.deepEqual(loaded.active(new Date("2026-10-18T10:05:00.000Z")).map((entry) => entry.provider), ["claude"]);

    loaded.observe({
      provider: "grok",
      detectedAt: "2026-10-18T10:01:00.000Z",
      sessionId: "s-accepted-after-bad-clear-dropped",
      confidence: "corroborated",
    });
    assert.deepEqual(
      loaded.active(new Date("2026-10-18T10:05:00.000Z")).map((entry) => entry.provider).sort(),
      ["claude", "grok"],
    );

    const protoPayload = JSON.parse(
      `{"limits":{"__proto__":{"provider":"__proto__","detectedAt":"${detectedAt}","expiresAt":"${expiresAt}","sessionId":"s-p","confidence":"corroborated"},"toString":{"provider":"toString","detectedAt":"${detectedAt}","expiresAt":"${expiresAt}","sessionId":"s-t","confidence":"corroborated"},"codex":{"provider":"claude","detectedAt":"${detectedAt}","expiresAt":"${expiresAt}","sessionId":"s-mismatch","confidence":"corroborated"}},"cleared":{"__proto__":"${clearedAt}","constructor":"${clearedAt}"},"episodes":{"__proto__":{"limit":"usage","startedAt":"${detectedAt}","lastDetectedAt":"${detectedAt}","sessionId":"s-e"},"claude":{"limit":"usage","startedAt":"${detectedAt}","lastDetectedAt":"${detectedAt}","sessionId":"s-ep"}},"history":[{"provider":"claude","limit":"usage","detectedAt":"${detectedAt}","sessionId":"s-h"},{"provider":"claude","limit":"bogus","detectedAt":"${detectedAt}","sessionId":"s-h2"}]}`,
    );
    writeSealed(file, key, "provider-limits", protoPayload);
    const sanitized = new ProviderLimits(file, key);
    assert.deepEqual(sanitized.active(new Date("2026-10-18T10:05:00.000Z")), []);
    assert.equal(sanitized.history(new Date("2026-10-18T10:05:00.000Z")).length, 1);
    assert.equal(sanitized.history(new Date("2026-10-18T10:05:00.000Z"))[0]?.sessionId, "s-h");
  } finally {
    console.warn = origWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RepoEnrollmentService rejects unsafe prototype keys and malformed optional linear or source fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-vb-enroll-proto-"));
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const key = randomBytes(32);
  const file = join(dir, "repo-enrollments.sealed");
  const config = {
    stateDir: dir,
    runDir: join(dir, "run"),
    socketDir: join(dir, "sock"),
    keyFile: join(dir, "key"),
    projects: [{ id: "proj-1", name: "Repo", path: repoDir }],
  } as unknown as Config;

  try {
    const protoProjects = JSON.parse(
      `{"version":1,"projects":{"__proto__":{"path":"${repoDir}","team":{},"revision":1}},"requests":{}}`,
    );
    const protoRequests = JSON.parse(
      `{"version":1,"projects":{},"requests":{"constructor":{"fingerprint":"f","projectId":"proj-1","path":"${repoDir}","response":{}}}}`,
    );
    const badLinear = { version: 1, projects: { "proj-1": { path: repoDir, team: {}, revision: 1, linear: "bad" } }, requests: {} };
    const badSource = { version: 1, projects: { "proj-1": { path: repoDir, team: {}, revision: 1, source: 123 } }, requests: {} };

    for (const bad of [protoProjects, protoRequests, badLinear, badSource]) {
      writeSealed(file, key, "repo-enrollments", bad);
      assert.throws(() => new RepoEnrollmentService(config, key), {
        message: "Unsupported repository enrollment store",
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
