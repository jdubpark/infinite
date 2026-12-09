import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, chownSync, mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { ProjectSync, ProjectSyncError, type SyncWriter } from "../packages/host/src/project-sync.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { captureWorkspace, encodeChunkBatch, readWorkspaceBlob } from "../packages/host/src/workspace-checkpoint.js";
import { hashToken } from "../packages/host/src/config.js";
import type { Config } from "../packages/host/src/types.js";

function fixture(sync?: Config["sync"]) {
  const root = realpathSync(mkdtempSync("/tmp/inf-psync-"));
  const laptop = join(root, "laptop"); mkdirSync(laptop);
  const cloud = join(root, "cloud"); mkdirSync(cloud);
  const key = randomBytes(32);
  const keyFile = join(root, "key"); writeFileSync(keyFile, key, { mode: 0o600 });
  const config: Config = {
    port: 0, origin: "http://127.0.0.1:1", stateDir: join(root, "state"), runDir: join(root, "run"), keyFile,
    environment: "local", enableDemo: true, maxSessions: 24, agents: {}, ...(sync ? { sync } : {}),
    projects: [{ id: "example", name: "Example", path: cloud }],
    tokens: [{ id: "o", label: "o", role: "owner", hash: hashToken("x".repeat(40)) }],
  };
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  return { root, laptop, cloud, config, key, sync: new ProjectSync(config, key) };
}

const busy = async () => true, idle = async () => false;
const testWriter: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };

async function upload(f: ReturnType<typeof fixture>, writer: SyncWriter, previous?: Awaited<ReturnType<typeof captureWorkspace>>) {
  const storeDir = join(f.root, "laptop-store");
  const manifest = await captureWorkspace({ roots: [f.laptop], cwd: f.laptop, storeDir, previous });
  const { generation } = await f.sync.begin("example", writer);
  const hashes = [...new Set(manifest.entries.flatMap(e => e.chunks ?? []))];
  for (const hash of await f.sync.missing("example", hashes, writer, generation))
    await f.sync.putBlob("example", hash, Buffer.from(await readWorkspaceBlob(storeDir, hash), "base64"), writer, generation);
  return { manifest, generation };
}

function failRenames(destination: string, matches: (from: string) => boolean) {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const original = fsp.rename;
  fsp.rename = (async (from: string, to: string) => {
    if (to === destination && matches(String(from))) throw Object.assign(new Error("injected failure"), { code: "EIO" });
    return original(from, to);
  }) as typeof fsp.rename;
  syncBuiltinESMExports();
  return () => { fsp.rename = original; syncBuiltinESMExports(); };
}
const stages = (f: { cloud: string }) => readdirSync(dirname(f.cloud)).filter(n => n.includes("infinite-stage"));

async function push(f: ReturnType<typeof fixture>, running = false, previous?: Awaited<ReturnType<typeof captureWorkspace>>) {
  const { manifest, generation } = await upload(f, testWriter, previous);
  return { manifest, status: await f.sync.commit("example", generation, manifest, running ? busy : idle, testWriter) };
}

test("first push applies onto an empty cloud directory and records both manifests", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "README.md"), "hello\n");
    mkdirSync(join(f.laptop, "src")); writeFileSync(join(f.laptop, "src/index.ts"), "export const a = 1;\n", { mode: 0o644 });
    const { manifest, status } = await push(f);
    assert.equal(status.lastSyncedManifest, manifest.id);
    assert.equal(status.appliedManifest, manifest.id);
    assert.equal(status.pendingGeneration, undefined);
    assert.equal(readFileSync(join(f.cloud, "src/index.ts"), "utf8"), "export const a = 1;\n");
    assert.equal(readFileSync(join(f.cloud, "README.md"), "utf8"), "hello\n");
    assert.deepEqual(readdirSync(dirname(f.cloud)).filter(n => n.includes("infinite-stage")), [], "stage directories are removed after publication");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a setgid parent or sync.sharedGroup makes the applied tree group-writable; otherwise laptop modes stay", async () => {
  const mode = (path: string) => statSync(path).mode & 0o7777;
  for (const setup of ["setgid", "configured", "plain"] as const) {
    const f = fixture(setup === "configured" ? { sharedGroup: true } : undefined);
    try {
      chownSync(f.root, process.getuid!(), process.getgid!());
      if (setup === "setgid") {
        chmodSync(f.root, 0o2700);
        assert.equal(mode(f.root) & 0o2000, 0o2000, "the fixture parent carries the setgid bit");
      }
      mkdirSync(join(f.laptop, "src"));
      writeFileSync(join(f.laptop, "src/index.ts"), "export {};\n");
      writeFileSync(join(f.laptop, "run.sh"), "#!/bin/sh\n");
      chmodSync(join(f.laptop, "src"), 0o755); chmodSync(join(f.laptop, "src/index.ts"), 0o644); chmodSync(join(f.laptop, "run.sh"), 0o755);
      const first = await push(f);
      writeFileSync(join(f.laptop, "src/index.ts"), "export const a = 1;\n");
      const second = await push(f, false, first.manifest);
      assert.equal(second.status.appliedManifest, second.manifest.id, setup);
      const shared = setup !== "plain";
      assert.deepEqual([mode(f.cloud), mode(join(f.cloud, "src")), mode(join(f.cloud, "src/index.ts")), mode(join(f.cloud, "run.sh"))],
        shared ? [0o2770, 0o2770, 0o660, 0o770] : [mode(f.laptop), 0o755, 0o644, 0o755], setup);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }
});

test("a non-empty cloud directory with no applied manifest needs force", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cloud, "existing.txt"), "cloud-only\n");
    writeFileSync(join(f.laptop, "README.md"), "hello\n");
    const { status } = await push(f);
    assert.equal(status.pendingGeneration?.reason, "cloud-changed");
    assert.equal(readFileSync(join(f.cloud, "existing.txt"), "utf8"), "cloud-only\n", "nothing is applied without force");
    await assert.rejects(f.sync.apply("example", { running: idle }), (error: ProjectSyncError) => error.code === "cloud-changed");
    const applied = await f.sync.apply("example", { running: idle, force: true });
    assert.equal(applied.pendingGeneration, undefined);
    assert.equal(existsSync(join(f.cloud, "existing.txt")), false);
    const previous = join(dirname(f.cloud), `.${basename(f.cloud)}.infinite-previous`);
    assert.equal(readFileSync(join(previous, "existing.txt"), "utf8"), "cloud-only\n", "the replaced tree is kept once");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a running cloud session keeps the generation pending; apply later succeeds", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const second = await push(f, true, first.manifest);
    assert.equal(second.status.pendingGeneration?.reason, "session-running");
    assert.equal(second.status.pendingGeneration?.id, second.manifest.id);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "1\n", "files are untouched while a session runs");
    await assert.rejects(f.sync.apply("example", { running: busy }), (error: ProjectSyncError) => error.code === "session-running");
    const applied = await f.sync.apply("example", { running: idle });
    assert.equal(applied.appliedManifest, second.manifest.id);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "2\n");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("host-side edits after apply make the next apply refuse without force", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    writeFileSync(join(f.cloud, "agent-wrote.txt"), "cloud edit\n");
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const second = await push(f, false, first.manifest);
    assert.equal(second.status.pendingGeneration?.reason, "cloud-changed");
    assert.equal(readFileSync(join(f.cloud, "agent-wrote.txt"), "utf8"), "cloud edit\n");
    const exported = await f.sync.exportTree("example");
    assert.ok(exported.entries.some(e => e.path === "agent-wrote.txt"), "export captures the live cloud tree");
    const forced = await f.sync.apply("example", { running: idle, force: true });
    assert.equal(forced.appliedManifest, second.manifest.id);
    assert.equal(existsSync(join(f.cloud, "agent-wrote.txt")), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a forced apply restores laptop content over cloud edits even when the generation is already applied", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "laptop\n");
    const { manifest } = await push(f);
    writeFileSync(join(f.cloud, "a.txt"), "cloud edit\n");
    const forced = await f.sync.apply("example", { force: true, running: idle });
    assert.equal(forced.appliedManifest, manifest.id);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "laptop\n");
    const previous = join(dirname(f.cloud), `.${basename(f.cloud)}.infinite-previous`);
    assert.equal(readFileSync(join(previous, "a.txt"), "utf8"), "cloud edit\n", "the replaced cloud edit is kept once");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an apply links unchanged files from the verified tree, a forced apply rewrites them, and edits to linked files still count", async () => {
  const f = fixture();
  try {
    const previous = join(dirname(f.cloud), `.${basename(f.cloud)}.infinite-previous`);
    writeFileSync(join(f.laptop, "a.txt"), "1\n"); writeFileSync(join(f.laptop, "b.txt"), "same\n");
    const first = await push(f);
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const second = await push(f, false, first.manifest);
    assert.equal(second.status.appliedManifest, second.manifest.id);
    assert.equal(statSync(join(f.cloud, "b.txt")).ino, statSync(join(previous, "b.txt")).ino, "the unchanged file is a hard link into the retired tree");
    assert.notEqual(statSync(join(f.cloud, "a.txt")).ino, statSync(join(previous, "a.txt")).ino);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "2\n");
    writeFileSync(join(f.cloud, "b.txt"), "edit\n");
    writeFileSync(join(f.laptop, "a.txt"), "3\n");
    const third = await push(f, false, second.manifest);
    assert.equal(third.status.pendingGeneration?.reason, "cloud-changed");
    const forced = await f.sync.apply("example", { running: idle, force: true });
    assert.equal(forced.appliedManifest, third.manifest.id);
    assert.equal(readFileSync(join(f.cloud, "b.txt"), "utf8"), "same\n", "a forced apply restores laptop content");
    assert.notEqual(statSync(join(f.cloud, "b.txt")).ino, statSync(join(previous, "b.txt")).ino, "a forced apply never links cloud files");
    assert.equal(readFileSync(join(previous, "b.txt"), "utf8"), "edit\n");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a failure between the two renames puts the live tree and .infinite/ back", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    mkdirSync(join(f.cloud, ".infinite")); writeFileSync(join(f.cloud, ".infinite/state.json"), "cloud\n");
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const restore = failRenames(f.cloud, from => from.includes(".infinite-stage-"));
    try {
      await assert.rejects(push(f, false, first.manifest), (error: ProjectSyncError) => error.code === "apply-failed" && error.category === "other");
    } finally { restore(); }
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "1\n");
    assert.equal(readFileSync(join(f.cloud, ".infinite/state.json"), "utf8"), "cloud\n");
    assert.deepEqual(stages(f), []);
    assert.equal(f.sync.status("example").pendingGeneration?.reason, "apply-failed");
    const applied = await f.sync.apply("example", { running: idle });
    assert.equal(applied.pendingGeneration, undefined);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "2\n");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an apply stopped between the two renames is recovered when the store starts", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    mkdirSync(join(f.cloud, ".infinite")); writeFileSync(join(f.cloud, ".infinite/state.json"), "cloud\n");
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const restore = failRenames(f.cloud, () => true);
    try { await assert.rejects(push(f, false, first.manifest)); } finally { restore(); }
    assert.equal(existsSync(f.cloud), false, "the project directory is missing");
    assert.equal(stages(f).length, 1, "the stage still holds the carried .infinite/");
    new ProjectSync(f.config, f.key);
    const deadline = Date.now() + 5000;
    while ((existsSync(f.cloud) ? stages(f).length : 1) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "1\n");
    assert.equal(readFileSync(join(f.cloud, ".infinite/state.json"), "utf8"), "cloud\n");
    assert.deepEqual(stages(f), []);
    const applied = await f.sync.apply("example", { running: idle });
    assert.equal(applied.pendingGeneration, undefined);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "2\n");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("an apply restores a missing project directory from its previous copy before it starts", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const second = await push(f, false, first.manifest);
    const previous = join(dirname(f.cloud), `.${basename(f.cloud)}.infinite-previous`);
    rmSync(previous, { recursive: true, force: true });
    renameSync(f.cloud, previous);
    writeFileSync(join(f.laptop, "a.txt"), "3\n");
    const third = await push(f, false, second.manifest);
    assert.equal(third.status.appliedManifest, third.manifest.id);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "3\n");
    assert.equal(readFileSync(join(previous, "a.txt"), "utf8"), "2\n", "the restored tree was the one replaced");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("sockets and FIFOs are left out of laptop captures and cloud scans, and the host counts them", async () => {
  const f = fixture();
  const servers: Server[] = [];
  const socket = async (path: string) => { const server = createServer(); servers.push(server); await new Promise<void>(resolve => server.listen(path, resolve)); };
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    mkdirSync(join(f.laptop, ".git")); await socket(join(f.laptop, ".git/fsmonitor--daemon.ipc"));
    execFileSync("mkfifo", [join(f.laptop, "pipe")]);
    const skipped: string[] = [];
    const manifest = await captureWorkspace({ roots: [f.laptop], cwd: f.laptop, storeDir: join(f.root, "laptop-store"), onSkipped: path => skipped.push(path) });
    assert.deepEqual(skipped.sort(), [".git/fsmonitor--daemon.ipc", "pipe"]);
    assert.ok(!manifest.entries.some(e => e.path === "pipe" || e.path.endsWith(".ipc")));
    const first = await push(f);
    assert.equal(first.status.appliedManifest, first.manifest.id);
    await socket(join(f.cloud, "dev.sock"));
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const second = await push(f, false, first.manifest);
    assert.equal(second.status.appliedManifest, second.manifest.id);
    assert.equal(second.status.skipped, 1);
    await f.sync.exportTree("example");
    assert.equal(f.sync.status("example").skipped, undefined, "the new tree holds no special file");
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("competing publishers cannot replace a live generation and foreign commits are refused", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const storeDir = join(f.root, "laptop-store");
    const manifest = await captureWorkspace({ roots: [f.laptop], cwd: f.laptop, storeDir });
    const otherWriter: SyncWriter = { deviceId: testWriter.deviceId, publisherId: randomUUID() };
    const generation = (await f.sync.begin("example", testWriter)).generation;
    assert.equal((await f.sync.begin("example", testWriter)).generation, generation, "the same identified publisher resumes its upload token");
    await assert.rejects(f.sync.begin("example", otherWriter), (error: ProjectSyncError) => error.code === "sync-in-progress");
    await assert.rejects(f.sync.commit("example", generation, manifest, idle, otherWriter), (error: ProjectSyncError) => error.code === "stale-generation");
    await assert.rejects(f.sync.commit("example", generation, manifest, idle, { deviceId: "other-device", publisherId: testWriter.publisherId }), (error: ProjectSyncError) => error.code === "stale-generation");
    await assert.rejects(f.sync.commit("example", generation, manifest, idle, testWriter), (error: ProjectSyncError) => error.code === "missing-content");
    assert.throws(() => f.sync.status("nope"), (error: ProjectSyncError) => error.code === "unknown-project");
    await assert.rejects(f.sync.missing("nope", [], testWriter, randomUUID()), (error: ProjectSyncError) => error.code === "unknown-project");
    await assert.rejects(f.sync.readBlob("nope", "0".repeat(64)), (error: ProjectSyncError) => error.code === "unknown-project");
    assert.equal(existsSync(join(f.config.stateDir, "projects", "nope")), false, "unknown projects leave no state behind");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("missing or invalid publisher and generation identities are refused with 400 and legacy leases are cleared on startup", async () => {
  const f = fixture();
  try {
    const invalidHeaders = (error: ProjectSyncError) => error instanceof ProjectSyncError && error.status === 400 && error.code === "invalid-sync-headers";
    const missingPublisher = { deviceId: "paired-owner" } as unknown as SyncWriter;
    const badPublisher: SyncWriter = { deviceId: "paired-owner", publisherId: "not-a-uuid" };
    const { generation } = await f.sync.begin("example", testWriter);
    const bytes = Buffer.from("chunk\n"), hash = "0".repeat(64), batch = encodeChunkBatch([{ hash, bytes }]);

    await assert.rejects(f.sync.begin("example", missingPublisher), invalidHeaders);
    await assert.rejects(f.sync.begin("example", badPublisher), invalidHeaders);
    for (const writer of [missingPublisher, badPublisher]) {
      await assert.rejects(f.sync.missing("example", [], writer, generation), invalidHeaders);
      await assert.rejects(f.sync.putBlob("example", hash, bytes, writer, generation), invalidHeaders);
      await assert.rejects(f.sync.putBlobs("example", batch, writer, generation), invalidHeaders);
      await assert.rejects(f.sync.commit("example", generation, {}, idle, writer), invalidHeaders);
    }
    for (const badGeneration of ["", "not-a-uuid", undefined as unknown as string]) {
      await assert.rejects(f.sync.missing("example", [], testWriter, badGeneration), invalidHeaders);
      await assert.rejects(f.sync.putBlob("example", hash, bytes, testWriter, badGeneration), invalidHeaders);
      await assert.rejects(f.sync.putBlobs("example", batch, testWriter, badGeneration), invalidHeaders);
      await assert.rejects(f.sync.commit("example", badGeneration, {}, idle, testWriter), invalidHeaders);
    }
    assert.equal((await f.sync.begin("example", testWriter)).generation, generation, "rejected requests keep the active lease intact");

    writeSealed(join(f.config.stateDir, "projects", "example", "sync", "upload-lease.sealed"), f.key, "project-sync:example:upload-lease", {
      generation: randomUUID(), writer: { deviceId: "paired-owner" }, updatedAt: new Date().toISOString(), committing: false,
    });
    const restarted = new ProjectSync(f.config, f.key);
    const fresh = await restarted.begin("example", { deviceId: "paired-owner", publisherId: randomUUID() });
    assert.match(fresh.generation, /^[0-9a-f-]{36}$/, "a legacy headerless lease on disk is discarded during recovery");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("idle upload leases expire after activity stops, while upload activity renews the bound", async () => {
  const f = fixture();
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const first: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };
    const second: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };
    const { generation } = await f.sync.begin("example", first);
    now += 4 * 60 * 1000;
    await f.sync.missing("example", [], first, generation);
    now += 4 * 60 * 1000 + 59 * 1000;
    await assert.rejects(f.sync.begin("example", second), (error: ProjectSyncError) => error.code === "sync-in-progress");
    now += 2 * 1000;
    assert.notEqual((await f.sync.begin("example", second)).generation, generation, "an idle writer can be replaced after the lease bound");
  } finally { Date.now = realNow; rmSync(f.root, { recursive: true, force: true }); }
});

test("an upload lease survives API state reconstruction for the same identified publisher", async () => {
  const f = fixture();
  try {
    const writer: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };
    const other: SyncWriter = { deviceId: writer.deviceId, publisherId: randomUUID() };
    const { generation } = await f.sync.begin("example", writer);
    const restarted = new ProjectSync(f.config, f.key);
    assert.equal((await restarted.begin("example", writer)).generation, generation);
    await assert.rejects(restarted.begin("example", other), (error: ProjectSyncError) => error.code === "sync-in-progress");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("begin waits for the expired lease unlink to become durable before publishing its replacement", async () => {
  const f = fixture();
  const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalOpen = fsModule.openSync;
  const realNow = Date.now;
  const dir = join(f.config.stateDir, "projects", "example", "sync");
  const file = join(dir, "upload-lease.sealed");
  try {
    const first = await f.sync.begin("example", testWriter);
    Date.now = () => realNow() + 6 * 60 * 1000;
    fsModule.openSync = (...args) => {
      if (args[0] === dir && args[1] === "r" && !existsSync(file)) {
        throw Object.assign(new Error("Directory sync failed after unlink"), { code: "EIO" });
      }
      return originalOpen(...args);
    };
    syncBuiltinESMExports();
    const nextWriter = { ...testWriter, publisherId: randomUUID() };
    await assert.rejects(f.sync.begin("example", nextWriter), { code: "EIO" });
    assert.equal(existsSync(file), false);
    fsModule.openSync = originalOpen;
    syncBuiltinESMExports();
    const replacement = await f.sync.begin("example", nextWriter);
    assert.notEqual(replacement.generation, first.generation);
    assert.deepEqual(await f.sync.begin("example", nextWriter), replacement);
    const restarted = new ProjectSync(f.config, f.key);
    assert.deepEqual(await restarted.begin("example", nextWriter), replacement);
  } finally {
    fsModule.openSync = originalOpen;
    syncBuiltinESMExports();
    Date.now = realNow;
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a queued commit fences its lease until it finishes, even after the idle timeout", async () => {
  const f = fixture();
  const realNow = Date.now;
  let now = realNow();
  let answerApply: ((running: boolean) => void) | undefined, applying: Promise<unknown> | undefined, queued: Promise<unknown> | undefined;
  try {
    writeFileSync(join(f.laptop, "a.txt"), "first\n");
    const initial = await push(f, true);
    assert.equal(initial.status.pendingGeneration?.reason, "session-running");

    let enterApply!: () => void;
    const atApply = new Promise<void>(resolve => { enterApply = resolve; });
    applying = f.sync.apply("example", { running: () => {
      enterApply();
      return new Promise<boolean>(resolve => { answerApply = resolve; });
    } });
    await atApply;

    const writer: SyncWriter = { deviceId: testWriter.deviceId, publisherId: randomUUID() };
    const competitor: SyncWriter = { deviceId: testWriter.deviceId, publisherId: randomUUID() };
    writeFileSync(join(f.laptop, "a.txt"), "second\n");
    const next = await upload(f, writer);
    Date.now = () => now;
    queued = f.sync.commit("example", next.generation, next.manifest, idle, writer);
    now += 10 * 60 * 1000;
    await assert.rejects(f.sync.begin("example", competitor), (error: ProjectSyncError) => error.code === "sync-in-progress");
    answerApply(false);
    await applying;
    assert.equal((await queued).appliedManifest, next.manifest.id);
    assert.notEqual((await f.sync.begin("example", competitor)).generation, next.generation, "terminal commit releases the lease");
  } finally {
    answerApply?.(false);
    await Promise.allSettled([applying, queued].filter((promise): promise is Promise<unknown> => Boolean(promise)));
    Date.now = realNow;
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("recommitting the applied generation clears a stale pending marker", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    assert.equal((await push(f, true, first.manifest)).status.pendingGeneration?.reason, "session-running");
    const retry = await f.sync.begin("example", testWriter);
    const status = await f.sync.commit("example", retry.generation, first.manifest, busy, testWriter);
    assert.equal(status.lastSyncedManifest, first.manifest.id);
    assert.equal(status.pendingGeneration, undefined, "the newest generation is already applied");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a recapture of unchanged content is marked applied without replacing the tree", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    const previous = join(dirname(f.cloud), `.${basename(f.cloud)}.infinite-previous`);
    const before = { tree: statSync(f.cloud).ino, previous: statSync(previous).ino };
    const second = await push(f, true);
    assert.notEqual(second.manifest.id, first.manifest.id, "a new capture carries a new id");
    assert.equal(second.status.appliedManifest, second.manifest.id);
    assert.equal(second.status.pendingGeneration, undefined, "nothing waits on the running session");
    assert.equal(second.status.appliedAt, first.status.appliedAt, "appliedAt stays the time the tree was published");
    assert.deepEqual({ tree: statSync(f.cloud).ino, previous: statSync(previous).ino }, before, "neither the tree nor the retired copy was swapped");
    assert.deepEqual(readdirSync(dirname(f.cloud)).filter(n => n.includes("infinite-stage")), []);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "1\n");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("read-only directories do not block later applies, and .infinite/ is carried across", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.laptop, "vendor")); writeFileSync(join(f.laptop, "vendor/lib.txt"), "v\n"); chmodSync(join(f.laptop, "vendor"), 0o555);
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    let last = await push(f);
    mkdirSync(join(f.cloud, ".infinite")); writeFileSync(join(f.cloud, ".infinite/state.json"), "{}\n");
    for (const content of ["2\n", "3\n"]) {
      writeFileSync(join(f.laptop, "a.txt"), content);
      last = await push(f, false, last.manifest);
      assert.equal(last.status.appliedManifest, last.manifest.id);
    }
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "3\n");
    assert.equal(readFileSync(join(f.cloud, ".infinite/state.json"), "utf8"), "{}\n", "Infinite's own directory survives every apply");
    assert.deepEqual(readdirSync(dirname(f.cloud)).filter(n => n.includes("infinite-stage")), []);
  } finally {
    for (const entry of readdirSync(f.root, { withFileTypes: true, recursive: true })) if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("symlinks the host wrote do not count as cloud changes", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    symlinkSync("./a.txt", join(f.laptop, "dot"));
    symlinkSync(join(f.laptop, "a.txt"), join(f.laptop, "absolute"));
    const first = await push(f);
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const second = await push(f, false, first.manifest);
    assert.equal(second.status.pendingGeneration, undefined);
    assert.equal(second.status.appliedManifest, second.manifest.id);
    assert.equal(readFileSync(join(f.cloud, "dot"), "utf8"), "2\n");
    assert.equal(readFileSync(join(f.cloud, "absolute"), "utf8"), "2\n");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("sync refuses a project path that holds the host's own state, even with force", async () => {
  const f = fixture();
  const previous = join(dirname(f.root), `.${basename(f.root)}.infinite-previous`);
  try {
    const sync = new ProjectSync({ ...f.config, projects: [{ id: "example", name: "Example", path: f.root }] }, f.key);
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    await push({ ...f, sync }, true);
    const refused = (error: ProjectSyncError) => error.code === "invalid-manifest" && error.status === 500;
    await assert.rejects(sync.apply("example", { running: idle, force: true }), refused);
    await assert.rejects(sync.apply("example", { running: idle }), refused);
    await assert.rejects(sync.exportTree("example"), refused);
    assert.ok(existsSync(join(f.config.stateDir, "projects/example/sync/received.sealed")), "the state directory stays in place");
    assert.equal(existsSync(previous), false);
  } finally { rmSync(previous, { recursive: true, force: true }); rmSync(f.root, { recursive: true, force: true }); }
});

test("the cloud .infinite/ wins over a laptop copy", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.laptop, ".infinite")); writeFileSync(join(f.laptop, ".infinite/laptop.json"), "{}\n");
    mkdirSync(join(f.cloud, ".infinite")); writeFileSync(join(f.cloud, ".infinite/state.json"), "cloud\n");
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const { manifest, status } = await push(f);
    assert.equal(status.appliedManifest, manifest.id);
    assert.equal(readFileSync(join(f.cloud, ".infinite/state.json"), "utf8"), "cloud\n");
    assert.equal(existsSync(join(f.cloud, ".infinite/laptop.json")), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a failed apply keeps the newest generation pending with a sanitized category", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.laptop, "a.txt"), "1\n");
    const first = await push(f);
    writeFileSync(join(f.laptop, "a.txt"), "2\n");
    const second = await push(f, true, first.manifest);
    writeFileSync(join(f.cloud, "unreadable.txt"), "x\n", { mode: 0o000 });
    writeFileSync(join(f.laptop, "a.txt"), "3\n");
    const refusedScan = (error: ProjectSyncError) => error.code === "apply-failed" && error.category === "permission" && !error.message.includes(f.root);
    await assert.rejects(push(f, false, second.manifest), refusedScan);
    let status = f.sync.status("example");
    assert.equal(status.pendingGeneration?.reason, "apply-failed");
    assert.equal(status.pendingGeneration?.category, "permission");
    assert.equal(status.pendingGeneration?.id, status.lastSyncedManifest, "the marker names the newest generation");
    assert.ok(status.pendingGeneration?.message && !status.pendingGeneration.message.includes(f.root), "the message never names a host path");
    await assert.rejects(f.sync.apply("example", { running: busy }), (error: ProjectSyncError) => error.code === "session-running");
    chmodSync(f.root, 0o500);
    await assert.rejects(f.sync.apply("example", { running: idle, force: true }), (error: ProjectSyncError) => error.code === "apply-failed" && error.category === "permission");
    assert.equal(f.sync.applying("example"), false, "a failed publication does not keep refusing new sessions");
    status = f.sync.status("example");
    assert.deepEqual([status.pendingGeneration?.reason, status.pendingGeneration?.category], ["apply-failed", "permission"]);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "1\n");
    chmodSync(f.root, 0o700);
    const applied = await f.sync.apply("example", { running: idle, force: true });
    assert.equal(applied.pendingGeneration, undefined);
    assert.equal(readFileSync(join(f.cloud, "a.txt"), "utf8"), "3\n");
  } finally { chmodSync(f.root, 0o700); rmSync(f.root, { recursive: true, force: true }); }
});

test("storage failures during upload or commit release the active lease immediately and active conflicts report remaining retry seconds", async () => {
  const f = fixture();
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const originalOpen = fsp.open;
  try {
    const first: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };
    const second: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };
    const third: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };
    const payload = Buffer.from("chunk-payload\n");
    const hash = createHash("sha256").update(payload).digest("hex");
    const batch = encodeChunkBatch([{ hash, bytes: payload }]);

    const firstGen = (await f.sync.begin("example", first)).generation;
    await assert.rejects(
      f.sync.begin("example", second),
      (error: ProjectSyncError) => error.code === "sync-in-progress"
        && (error.retryAfterSeconds ?? 0) > 0
        && new RegExp(`${error.retryAfterSeconds} seconds`).test(error.message),
    );

    const poolDir = join(f.config.stateDir, "workspace-pool");
    mkdirSync(poolDir, { recursive: true, mode: 0o700 });
    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
      if (String(args[0]).includes("workspace-pool")) throw Object.assign(new Error("EACCES: injected pool failure"), { code: "EACCES" });
      return originalOpen(...args);
    }) as typeof fsp.open;
    syncBuiltinESMExports();
    await assert.rejects(f.sync.putBlob("example", hash, payload, first, firstGen), (error: NodeJS.ErrnoException) => error.code === "EACCES");
    fsp.open = originalOpen;
    syncBuiltinESMExports();

    const secondGen = (await f.sync.begin("example", second)).generation;
    assert.notEqual(secondGen, firstGen, "a failed putBlob must release the active upload lease immediately");

    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
      if (String(args[0]).includes("workspace-pool")) throw Object.assign(new Error("EACCES: injected batch failure"), { code: "EACCES" });
      return originalOpen(...args);
    }) as typeof fsp.open;
    syncBuiltinESMExports();
    await assert.rejects(f.sync.putBlobs("example", batch, second, secondGen), (error: NodeJS.ErrnoException) => error.code === "EACCES");
    fsp.open = originalOpen;
    syncBuiltinESMExports();

    const thirdGen = (await f.sync.begin("example", third)).generation;
    assert.notEqual(thirdGen, secondGen, "a failed putBlobs must release the active upload lease immediately");

    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
      if (String(args[0]).includes("workspace-pool")) throw Object.assign(new Error("EACCES: injected missing failure"), { code: "EACCES" });
      return originalOpen(...args);
    }) as typeof fsp.open;
    syncBuiltinESMExports();
    await assert.rejects(f.sync.missing("example", [hash], third, thirdGen), (error: NodeJS.ErrnoException) => error.code === "EACCES");
    fsp.open = originalOpen;
    syncBuiltinESMExports();

    writeFileSync(join(f.laptop, "a.txt"), "commit-check\n");
    const uploaded = await upload(f, first);
    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
      if (String(args[0]).includes("workspace-pool")) throw Object.assign(new Error("EACCES: injected commit check failure"), { code: "EACCES" });
      return originalOpen(...args);
    }) as typeof fsp.open;
    syncBuiltinESMExports();
    await assert.rejects(f.sync.commit("example", uploaded.generation, uploaded.manifest, idle, first), (error: NodeJS.ErrnoException) => error.code === "EACCES");
    fsp.open = originalOpen;
    syncBuiltinESMExports();

    const afterCommitFailure = await f.sync.begin("example", second);
    assert.notEqual(afterCommitFailure.generation, uploaded.generation, "a failed commit storage check must release the lease immediately");

    let atApply!: () => void;
    let releaseApply!: (running: boolean) => void;
    const entered = new Promise<void>(resolve => { atApply = resolve; });
    const committingUpload = await upload(f, second);
    const inFlight = f.sync.commit("example", committingUpload.generation, committingUpload.manifest, () => {
      atApply();
      return new Promise<boolean>(resolve => { releaseApply = resolve; });
    }, second);
    await entered;
    await assert.rejects(
      f.sync.begin("example", third),
      (error: ProjectSyncError) => error.code === "sync-in-progress"
        && error.retryAfterSeconds === 5
        && /5 seconds/.test(error.message),
    );
    releaseApply(false);
    await inFlight;
  } finally {
    fsp.open = originalOpen;
    syncBuiltinESMExports();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("late upload failure cannot break an active commit fence, while 500 config, renewal, and begin dir-sync failures release the lease", async () => {
  const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const originalOpen = fsp.open;
  const originalOpenSync = fsModule.openSync;
  const realNow = Date.now;

  const owner: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };
  const competitor: SyncWriter = { deviceId: "paired-owner", publisherId: randomUUID() };

  const f1 = fixture();
  try {
    writeFileSync(join(f1.laptop, "a.txt"), "commit-fence\n");
    const uploaded = await upload(f1, owner);
    const latePayload = Buffer.from("late-chunk\n");
    const lateHash = createHash("sha256").update(latePayload).digest("hex");

    let enterLateFail!: () => void;
    let releaseLateFail!: () => void;
    const lateEntered = new Promise<void>(resolve => { enterLateFail = resolve; });
    const allowLateFail = new Promise<void>(resolve => { releaseLateFail = resolve; });
    let interceptedLate = false;
    fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
      if (!interceptedLate && String(args[0]).includes(lateHash)) {
        interceptedLate = true;
        enterLateFail();
        await allowLateFail;
        throw Object.assign(new Error("EACCES: late chunk failure"), { code: "EACCES" });
      }
      return originalOpen(...args);
    }) as typeof fsp.open;
    syncBuiltinESMExports();

    const latePut = f1.sync.putBlob("example", lateHash, latePayload, owner, uploaded.generation);
    await lateEntered;
    fsp.open = originalOpen;
    syncBuiltinESMExports();

    let enterCommit!: () => void;
    let releaseCommit!: (running: boolean) => void;
    const atCommit = new Promise<void>(resolve => { enterCommit = resolve; });
    const committing = f1.sync.commit("example", uploaded.generation, uploaded.manifest, () => {
      enterCommit();
      return new Promise<boolean>(resolve => { releaseCommit = resolve; });
    }, owner);
    await atCommit;

    releaseLateFail();
    await assert.rejects(latePut, (error: NodeJS.ErrnoException) => error.code === "EACCES");
    await assert.rejects(f1.sync.begin("example", competitor), (error: ProjectSyncError) => error.code === "sync-in-progress");
    releaseCommit(false);
    await committing;
  } finally {
    fsp.open = originalOpen;
    syncBuiltinESMExports();
    rmSync(f1.root, { recursive: true, force: true });
  }

  const f2 = fixture();
  try {
    writeFileSync(join(f2.laptop, "a.txt"), "misconfigured-host\n");
    const badRootSync = new ProjectSync({ ...f2.config, projects: [{ id: "example", name: "Example", path: f2.root }] }, f2.key);
    const misconfigured = await upload({ ...f2, sync: badRootSync }, owner);
    await assert.rejects(
      badRootSync.commit("example", misconfigured.generation, misconfigured.manifest, idle, owner),
      (error: ProjectSyncError) => error.code === "invalid-manifest" && error.status === 500,
    );
    const afterHostError = await badRootSync.begin("example", competitor);
    assert.notEqual(afterHostError.generation, misconfigured.generation, "500 invalid-manifest host misconfiguration must release the lease");
  } finally {
    rmSync(f2.root, { recursive: true, force: true });
  }

  const f3 = fixture();
  let now = realNow();
  const syncDir3 = join(f3.config.stateDir, "projects", "example", "sync");
  try {
    Date.now = () => now;
    const { generation: renewGen } = await f3.sync.begin("example", owner);
    now += 31 * 1000;
    chmodSync(syncDir3, 0o500);
    await assert.rejects(f3.sync.missing("example", [], owner, renewGen));
    await assert.rejects(f3.sync.begin("example", competitor), (error: NodeJS.ErrnoException) => error.code === "EACCES");
    chmodSync(syncDir3, 0o700);
    const afterRenewFailure = await f3.sync.begin("example", competitor);
    assert.notEqual(afterRenewFailure.generation, renewGen, "failed lease renewal persistence must release the lease once storage recovers");
  } finally {
    Date.now = realNow;
    if (existsSync(syncDir3)) chmodSync(syncDir3, 0o700);
    rmSync(f3.root, { recursive: true, force: true });
  }

  const f4 = fixture();
  const syncDir4 = join(f4.config.stateDir, "projects", "example", "sync");
  try {
    let injectedBeginDirSync = false;
    fsModule.openSync = ((...args: Parameters<typeof fsModule.openSync>) => {
      if (!injectedBeginDirSync && String(args[0]) === syncDir4 && args[1] === "r") {
        injectedBeginDirSync = true;
        throw Object.assign(new Error("EIO: injected begin dir sync failure"), { code: "EIO" });
      }
      return originalOpenSync(...args);
    }) as typeof fsModule.openSync;
    syncBuiltinESMExports();
    await assert.rejects(f4.sync.begin("example", owner), (error: NodeJS.ErrnoException) => error.code === "EIO");
    fsModule.openSync = originalOpenSync;
    syncBuiltinESMExports();
    assert.equal(existsSync(join(syncDir4, "upload-lease.sealed")), false, "failed fresh begin must not leave an unreturned lease on disk");
    const restarted = new ProjectSync(f4.config, f4.key);
    const { generation: restoreGen } = await restarted.begin("example", competitor);
    assert.match(restoreGen, /^[0-9a-f-]{36}$/);

    const missingManifest = await captureWorkspace({ roots: [f4.laptop], cwd: f4.laptop, storeDir: join(f4.root, "missing-store") });
    writeFileSync(join(f4.laptop, "missing.txt"), "not uploaded\n");
    const withMissing = await captureWorkspace({ roots: [f4.laptop], cwd: f4.laptop, storeDir: join(f4.root, "missing-store") });
    assert.ok(missingManifest.id !== withMissing.id);
    let failRestoreWrite = false;
    fsModule.openSync = ((...args: Parameters<typeof fsModule.openSync>) => {
      if (failRestoreWrite && String(args[0]).includes("upload-lease.sealed.")) {
        throw Object.assign(new Error("ENOSPC: injected restore failure"), { code: "ENOSPC" });
      }
      return originalOpenSync(...args);
    }) as typeof fsModule.openSync;
    syncBuiltinESMExports();
    const commitPromise = restarted.commit("example", restoreGen, withMissing, idle, competitor);
    failRestoreWrite = true;
    await assert.rejects(commitPromise, (error: NodeJS.ErrnoException) => error.code === "ENOSPC", "failed idle-lease restoration must surface the storage failure");
    failRestoreWrite = false;
    fsModule.openSync = originalOpenSync;
    syncBuiltinESMExports();
    const afterRestoreFail = await restarted.begin("example", owner);
    assert.notEqual(afterRestoreFail.generation, restoreGen);
  } finally {
    fsModule.openSync = originalOpenSync;
    syncBuiltinESMExports();
    rmSync(f4.root, { recursive: true, force: true });
  }
});
