import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { startHost } from "./helpers.js";
import { PushStore } from "../packages/host/src/push.js";
import { readConfig } from "../packages/host/src/config.js";
import { writeSealed } from "../packages/host/src/vault.js";

const TOKEN = "ExponentPushToken[abcdefghijkl]";

test("device push routes validate input, accept any paired role, and delete", { timeout: 30000 }, async () => {
  const host = await startHost();
  try {
    const store = () => new PushStore(host.config.stateDir, readFileSync(host.config.keyFile));
    const ok = await host.fetchApi("/devices/push", "controller", { token: TOKEN, platform: "android" });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { ok: true, push: false });
    assert.equal((await host.fetchApi("/devices/push", "controller", { token: TOKEN, platform: "android" })).status, 200);
    assert.deepEqual(store().list().map((d) => [d.deviceId, d.token]), [["controller", TOKEN]]);
    assert.equal((await host.fetchApi("/devices/push", "controller", { token: "nope", platform: "android" })).status, 400);
    assert.equal((await host.fetchApi("/devices/push", "controller", { token: TOKEN, platform: "android", extra: 1 })).status, 400);
    assert.equal((await host.fetchApi("/devices/push", "viewer", { token: "ExponentPushToken[viewerviewer1]", platform: "ios" })).status, 200);
    assert.equal(store().list().length, 2);
    const del = await host.fetchApi("/devices/push", "controller", { token: TOKEN }, {}, "DELETE");
    assert.equal(del.status, 200);
    assert.deepEqual(store().list().map((d) => d.deviceId), ["viewer"]);
  } finally {
    await host.stop();
  }
});

test("push routes keep one registration per device and unregister only the caller's own row", { timeout: 30000 }, async () => {
  const host = await startHost();
  try {
    const store = () => new PushStore(host.config.stateDir, readFileSync(host.config.keyFile));
    const other = "ExponentPushToken[controllerTwo]";
    assert.deepEqual((await host.fetchApi("/devices/push", "controller", { token: TOKEN, platform: "android" })).body, { ok: true, push: false });
    const first = store().list()[0]!;
    assert.deepEqual((await host.fetchApi("/devices/push", "controller", { token: other, platform: "android" })).body, { ok: true, push: false });
    const rows = store().list();
    assert.deepEqual(rows.map((row) => [row.deviceId, row.token]), [["controller", other]]);
    assert.ok(rows[0]!.generation > first.generation);
    const viewerDelete = await host.fetchApi("/devices/push", "viewer", { token: other }, {}, "DELETE");
    assert.equal(viewerDelete.status, 200);
    assert.deepEqual(viewerDelete.body, { ok: true });
    assert.deepEqual(store().list().map((row) => row.deviceId), ["controller"]);
    assert.equal((await host.fetchApi("/devices/push", "controller", { token: other, generation: 1 }, {}, "DELETE")).status, 400);
    assert.deepEqual((await host.fetchApi("/devices/push", "controller", { token: other }, {}, "DELETE")).body, { ok: true });
    assert.deepEqual(store().list(), []);
  } finally {
    await host.stop();
  }
});

test("host startup migrates v1 push rows and drops rows of devices no longer paired", { timeout: 60000 }, async () => {
  const host = await startHost();
  try {
    await host.stopApi();
    const key = readFileSync(host.config.keyFile);
    const newer = "ExponentPushToken[ownerNewer01]";
    writeSealed(join(host.config.stateDir, "push-devices.sealed"), key, "push-devices", [
      { deviceId: "owner", token: TOKEN, platform: "ios", addedAt: "2026-01-01T00:00:00.000Z" },
      { deviceId: "owner", token: newer, platform: "ios", addedAt: "2026-02-01T00:00:00.000Z" },
      { deviceId: "revoked-phone", token: "ExponentPushToken[revokedPhone]", platform: "android", addedAt: "2026-02-01T00:00:00.000Z" },
    ]);
    const before = Date.now();
    await host.start();
    const rows = new PushStore(host.config.stateDir, key).list();
    assert.deepEqual(rows.map((row) => [row.deviceId, row.token, row.addedAt]), [["owner", newer, "2026-02-01T00:00:00.000Z"]]);
    const expires = Date.parse(rows[0]!.expiresAt);
    assert.ok(expires >= before + 90 * 86_400_000 && expires <= Date.now() + 90 * 86_400_000, `expiry ${rows[0]!.expiresAt} is 90 days after startup`);
  } finally {
    await host.stop();
  }
});

test("/api/me reports capabilities by role", { timeout: 30000 }, async () => {
  const host = await startHost();
  try {
    assert.deepEqual((await host.fetchApi("/me", "controller")).body.capabilities, {
      headlessTransport: 1,
      liveEvents: 2,
      operationCorrelation: 1,
      signals: true, answer: true, push: false, workspaceMirror: 1, mirrorForget: 1, projectSetup: 1,
      desktop: { resources: 1, files: 1, fileTransfer: 1, chunkBytes: 49152, maxFileBytes: 268435456 },
      swarmContext: 1,
      feed: 1,
    });
    const viewer = (await host.fetchApi("/me", "viewer")).body.capabilities;
    assert.equal(viewer.answer, false);
    assert.equal(viewer.feed, 1);
  } finally {
    await host.stop();
  }
});

test("readConfig validates the push access token file", () => {
  const root = mkdtempSync("/tmp/inf-cfg-");
  try {
    mkdirSync(join(root, "state"));
    mkdirSync(join(root, "other"));
    writeFileSync(join(root, "key"), Buffer.alloc(32, 1), { mode: 0o600 });
    const write = (push: unknown) => {
      const file = join(root, "config.json");
      writeFileSync(file, JSON.stringify({
        port: 1, origin: "http://127.0.0.1", stateDir: join(root, "state"), runDir: join(root, "run"), keyFile: join(root, "key"),
        environment: "local", tokens: [{ id: "a", label: "a", role: "owner", hash: "a".repeat(64) }],
        projects: [{ id: "p", name: "P", path: join(root, "other") }], push,
      }));
      return file;
    };
    const secret = (path: string, mode: number) => { writeFileSync(path, "exp-secret\n"); chmodSync(path, mode); return path; };
    assert.throws(() => readConfig(write({ enabled: true, accessTokenFile: "rel/token" })), /Push access token file/);
    assert.throws(() => readConfig(write({ enabled: true, accessTokenFile: secret(join(root, "other", "loose"), 0o644) })), /Push access token file/);
    assert.throws(() => readConfig(write({ enabled: true, accessTokenFile: secret(join(root, "state", "inside"), 0o600) })), /Push access token file/);
    const defaults = readConfig(write({ enabled: true, accessTokenFile: secret(join(root, "other", "good"), 0o600) })).config.push;
    assert.equal(defaults?.enabled, true);
    assert.deepEqual(defaults?.events, ["needs-you", "recording-error", "goal-started", "goal-finished", "goal-stuck", "goal-cancelled", "team-started", "team-finished", "team-stuck", "team-cancelled", "host-storage", "autonomy-interrupt", "main-check", "sprites-hold"]);
    assert.equal(defaults?.events.includes("turn-finished"), false);
    assert.equal(defaults?.events.includes("exited"), false);
    assert.equal(readConfig(write({ enabled: false })).config.push?.enabled, false);
    assert.equal(defaults?.registrationDays, 90);
    assert.equal(readConfig(write({ enabled: false, registrationDays: 7 })).config.push?.registrationDays, 7);
    assert.throws(() => readConfig(write({ enabled: false, registrationDays: 6 })));
    assert.throws(() => readConfig(write({ enabled: false, registrationDays: 366 })));
    assert.throws(() => readConfig(write({ enabled: false, acessTokenFile: "/x" })));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
