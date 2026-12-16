import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "../packages/host/src/evidence/crypto.js";
import { Manager } from "../packages/host/src/manager.js";
import { CONTEXT_PACK_FILE, readSessionContextPack, writeSessionContextPack, type ContextPackDelivery } from "../packages/host/src/session-context-pack.js";
import type { FuseGate } from "../packages/host/src/fuse/types.js";
import type { TeamAssignment } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";
import { stopSessionWorkers } from "./helpers.js";

const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

function rig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "session-context-pack-")));
  const project = join(root, "project"), workspaceDir = join(root, "teams"), cwd = join(workspaceDir, "run");
  const stateDir = join(root, "state"), runDir = join(root, "run"), socketDir = mkdtempSync(join(tmpdir(), "scp-"));
  for (const dir of [project, cwd, stateDir]) mkdirSync(dir, { recursive: true });
  const key = randomBytes(32), keyFile = join(root, "key");
  writeFileSync(keyFile, key, { mode: 0o600 });
  const agent = join(root, "agent.mjs");
  writeFileSync(agent, "setTimeout(() => {}, 600000);\n");
  const config = {
    port: 0, origin: "http://127.0.0.1", keyFile, stateDir, runDir, socketDir, environment: "local", enableDemo: false, maxSessions: 16,
    agents: { claude: { command: process.execPath, args: [agent] } },
    projects: [{ id: "fixture", name: "Fixture", path: project }],
    teams: { workspaceDir },
    tokens: [],
    attention: { hooks: { claude: false, codex: false }, idleAfterMs: 3000, limitConfirmMs: 30000 },
  } as unknown as Config;
  const manager = new Manager(config, key);
  manager.useFuse({
    check: () => ({ state: "closed" }) as never,
    admit: launch => ({ ok: true as const, launchId: launch.launchId }),
    release() {}, started() {},
  } satisfies FuseGate);
  return {
    root, config, key, manager, cwd,
    close: async () => {
      await stopSessionWorkers(config);
      await new Promise(done => setTimeout(done, 1000));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      rmSync(socketDir, { recursive: true, force: true });
    },
  };
}
type Rig = ReturnType<typeof rig>;

function delivery(): ContextPackDelivery {
  const body = { schemaVersion: 2, brief: "Change one file.", ownedPaths: ["src/a.ts"] };
  const packHash = sha256Hex(canonicalJson(body));
  const text = JSON.stringify({ ...body, packHash }, null, 2);
  return { schemaVersion: 2, packHash, bytes: Buffer.byteLength(text), text };
}

async function launch(r: Rig, contextPack?: ContextPackDelivery) {
  const id = randomUUID();
  const team: TeamAssignment = { runId: randomUUID(), memberId: randomUUID(), revision: 1, role: "implementer" };
  await r.manager.createTeamSession(
    { requestId: id, provider: "claude", projectId: "fixture", title: "Pack", prompt: "Say hello" },
    team, r.cwd, undefined, join(r.cwd, ".."), true, contextPack ? { contextPack } : {},
  );
  return id;
}

const starting = (manager: Manager, id: string) =>
  manager.events(id, 0, 10, new Set(["lifecycle"])).events.filter(event => event.data.status === "starting");

test("a team session's first journal event records the pack it was started with, and a new host reads it back", { timeout: 120_000 }, async () => {
  const r = rig();
  try {
    const pack = delivery();
    const id = await launch(r, pack);
    const first = r.manager.events(id, 0, 10, new Set(["lifecycle"])).events[0];
    assert.equal(first.data.status, "starting");
    assert.deepEqual(first.data.contextPack, pack);
    const { packHash, ...body } = JSON.parse(first.data.contextPack.text) as { packHash: string };
    assert.equal(sha256Hex(canonicalJson(body)), packHash);
    assert.equal(packHash, pack.packHash);
    await stopSessionWorkers(r.config);
    const reopened = new Manager(r.config, r.key);
    const again = reopened.events(id, 0, 10, new Set(["lifecycle"])).events;
    assert.equal(again[0].data.status, "starting");
    assert.deepEqual(again[0].data.contextPack, pack);
    assert.equal(starting(reopened, id).length, 1, "a restart records the pack once");
  } finally {
    await r.close();
  }
});

test("a team session without a pack has no pack in its starting event and no sealed pack file", { timeout: 120_000 }, async () => {
  const r = rig();
  try {
    const id = await launch(r);
    const [event] = starting(r.manager, id);
    assert.ok(event);
    assert.equal("contextPack" in event.data, false);
    assert.equal(existsSync(join(r.config.stateDir, "sessions", id, CONTEXT_PACK_FILE)), false);
  } finally {
    await r.close();
  }
});

test("the sealed pack record refuses a bad hash and reads as absent when no file exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "session-context-pack-unit-"));
  try {
    const key = randomBytes(32), id = randomUUID();
    assert.equal(readSessionContextPack(dir, key, id), undefined);
    const good = delivery();
    for (const packHash of ["", "A".repeat(64), "a".repeat(63), "g".repeat(64)])
      assert.throws(() => writeSessionContextPack(dir, key, id, { ...good, packHash }), packHash || "empty hash");
    assert.equal(existsSync(join(dir, CONTEXT_PACK_FILE)), false);
    writeSessionContextPack(dir, key, id, good);
    assert.deepEqual(readSessionContextPack(dir, key, id), good);
    assert.throws(() => readSessionContextPack(dir, randomBytes(32), id));
    assert.throws(() => readSessionContextPack(dir, key, randomUUID()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
