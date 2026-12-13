import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { CommandOutputHub } from "../packages/host/src/command-output-hub.js";
import { workerCall, type SocketTarget } from "../packages/host/src/ipc.js";
import { readEvents, unseal } from "../packages/host/src/vault.js";
import {
  buildSpriteSanitizedEnv,
  HttpSpritesApiClient,
  RemoteSoloSpriteServiceProxy,
  SPRITES_API_BETA_VERSION,
  SpriteExecSessionGoneError,
  soloSpritesConfigSchema,
  type KeepAwakeLease,
  type SoloSpriteBudgetStatus,
  type SoloSpriteWorkerBootstrap,
  type SoloSpritesConfig,
  type SpriteApiCheckpoint,
  type SpriteApiSprite,
  type SpriteExecOpenRequest,
  type SpriteExecSocket,
  type SpritesApiClient,
} from "../packages/host/src/solo-sprites/solo-sprite-types.js";
import {
  DefaultSpriteBudgetGate,
  SoloSpriteService,
  toExecutionState,
} from "../packages/host/src/solo-sprites/solo-sprite-service.js";
import {
  runSoloSpriteWorkerFromStdin,
  SoloSpriteSessionRuntime,
} from "../packages/host/src/solo-sprites/solo-sprite-worker.js";
import type { Session } from "../packages/host/src/types.js";

function waitFor(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => (condition() ? resolve() : Date.now() >= deadline ? reject(new Error("Timed out")) : setTimeout(tick, 15));
    tick();
  });
}

function makeConfig(overrides: Partial<SoloSpritesConfig> = {}): SoloSpritesConfig {
  return soloSpritesConfigSchema.parse({ enabled: true, apiBaseUrl: "http://127.0.0.1:19999", orgSlug: "acme", ...overrides });
}

function makeSession(id: string, cwd: string, provider: Session["provider"] = "claude"): Session {
  return {
    id,
    threadId: id,
    executionLocation: "sprite",
    provider,
    title: "Solo Sprite Test",
    projectId: "proj-1",
    cwd,
    createdAt: new Date().toISOString(),
    status: "starting",
    contextVersion: 0,
    context: "",
    initialPrompt: "hello sprite",
    runtime: { id: randomUUID(), location: "sprite", transport: "pty" },
  };
}

class MockSpritesApi implements SpritesApiClient {
  readonly checkpoints: SpriteApiCheckpoint[] = [];
  readonly sprites = new Map<string, SpriteApiSprite>();
  readonly createdNames: string[] = [];
  holdNextCreate: Promise<void> | null = null;
  forcePublicPreview = false;
  failDestroyError: Error | null = null;
  failGetError: Error | null = null;
  failAcquireKeepAwakeError: Error | null = null;
  failSleepError: Error | null = null;

  async createCheckpoint(input: { projectId: string; lockfileHash: string; toolchainReceipt: string }): Promise<SpriteApiCheckpoint> {
    const cp: SpriteApiCheckpoint = { id: `cp-${this.checkpoints.length + 1}`, ...input, createdAt: "2026-12-13T00:00:00.000Z" };
    this.checkpoints.push(cp);
    return cp;
  }
  async createSprite(input: { name: string; checkpointId?: string; preview: { port: number; auth: "org-private" } }): Promise<SpriteApiSprite> {
    const sprite: SpriteApiSprite = {
      id: `id-${input.name}`,
      name: input.name,
      state: "running",
      checkpointId: input.checkpointId,
      previewUrl: `https://${input.name}-acme.sprites.app`,
      previewAuth: this.forcePublicPreview ? "public" : input.preview.auth,
      orgSlug: "acme",
    };
    this.sprites.set(input.name, sprite);
    this.createdNames.push(input.name);
    if (this.holdNextCreate) {
      const p = this.holdNextCreate;
      this.holdNextCreate = null;
      await p;
    }
    return sprite;
  }
  async getSprite(spriteName: string): Promise<SpriteApiSprite | null> {
    if (this.failGetError) throw this.failGetError;
    return this.sprites.get(spriteName) ?? null;
  }
  async listSprites(): Promise<SpriteApiSprite[]> { return [...this.sprites.values()]; }
  async configurePreview(spriteName: string): Promise<{ previewUrl: string; auth: "org-private" }> {
    return { previewUrl: `https://${spriteName}-acme.sprites.app`, auth: (this.forcePublicPreview ? "public" : "org-private") as "org-private" };
  }
  async acquireKeepAwake(spriteName: string): Promise<KeepAwakeLease> {
    if (this.failAcquireKeepAwakeError) throw this.failAcquireKeepAwakeError;
    const s = this.sprites.get(spriteName);
    if (s) s.state = "running";
    return { leaseId: `lease-${spriteName}`, spriteName, acquiredAt: new Date().toISOString() };
  }
  async releaseKeepAwake(spriteName: string): Promise<void> {
    const s = this.sprites.get(spriteName);
    if (s && s.state === "running") s.state = "warm";
  }
  async sleepSprite(spriteName: string): Promise<SpriteApiSprite> {
    if (this.failSleepError) throw this.failSleepError;
    const s = this.sprites.get(spriteName);
    if (!s) throw new Error(`Missing sprite ${spriteName}`);
    s.state = "cold";
    return s;
  }
  async wakeSprite(spriteName: string): Promise<SpriteApiSprite> {
    const s = this.sprites.get(spriteName);
    if (!s) throw new Error(`Missing sprite ${spriteName}`);
    s.state = "running";
    return s;
  }
  async destroySprite(spriteName: string): Promise<void> {
    if (this.failDestroyError) throw this.failDestroyError;
    this.sprites.delete(spriteName);
  }
  async openExecSocket(_input: SpriteExecOpenRequest): Promise<SpriteExecSocket> {
    throw new Error("Not used in MockSpritesApi");
  }
}

test("INF-583 reuses golden checkpoints across matching lockfiles and forks new checkpoint on lockfile change", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-sprite-cp-"));
  const stateDir = join(dir, "state");
  const projectDir = join(dir, "project");
  mkdirSync(projectDir, { recursive: true });
  const api = new MockSpritesApi();
  const service = new SoloSpriteService({ stateDir, key: randomBytes(32), config: makeConfig(), api });
  try {
    const r0 = await service.provisionSoloSprite({ sessionId: "sess-0", threadId: "t-0", projectId: "proj-a", projectDir, provider: "claude" });
    assert.equal(r0.checkpoint?.lockfileHash, "unlocked");

    writeFileSync(join(projectDir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, name: "v1" }));
    const r1 = await service.provisionSoloSprite({ sessionId: "sess-1", threadId: "t-1", projectId: "proj-a", projectDir, provider: "claude" });
    const r2 = await service.provisionSoloSprite({ sessionId: "sess-2", threadId: "t-2", projectId: "proj-a", projectDir, provider: "claude" });
    assert.equal(r1.checkpoint?.checkpointId, r2.checkpoint?.checkpointId);
    assert.equal(api.checkpoints.length, 2);
    assert.equal(r1.previewUrl, `https://${r1.spriteName}-acme.sprites.app`);

    writeFileSync(join(projectDir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, name: "v2" }));
    const r3 = await service.provisionSoloSprite({ sessionId: "sess-3", threadId: "t-3", projectId: "proj-a", projectDir, provider: "claude" });
    assert.notEqual(r3.checkpoint?.checkpointId, r1.checkpoint?.checkpointId);
    assert.equal(api.checkpoints.length, 3);
    assert.deepEqual(toExecutionState(r3), {
      location: "sprite",
      state: "online",
      cloudReady: true,
      spriteName: r3.spriteName,
      previewUrl: r3.previewUrl,
      idleCostPerHourUsd: 0,
      checkpoint: { id: r3.checkpoint!.checkpointId, capturedAt: r3.checkpoint!.createdAt },
    });
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INF-583 strips all subscription logins/API keys and wires gateway/exec-server plus org-private preview", async () => {
  const dirty = {
    PATH: "/usr/local/bin:/usr/bin",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-openai-secret",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
    CODEX_HOME: "/home/dev/.codex",
    CLAUDE_CONFIG_DIR: "/home/dev/.claude",
    FOO_BEARER_TOKEN: "bearer-secret",
    SPRITES_API_TOKEN: "fly-token",
    AUTH_FILE_PATH: "/home/dev/.codex/auth.json",
    CREDS_PATH: "/home/dev/.claude/.credentials.json",
    TERM: "xterm-256color",
  };
  const claudeEnv = buildSpriteSanitizedEnv({ provider: "claude", config: makeConfig(), baseEnv: dirty });
  assert.equal(claudeEnv.mode, "sprite-gateway");
  assert.equal(claudeEnv.env.ANTHROPIC_BASE_URL, "http://sprite.internal/v1/gateway/anthropic");
  assert.equal(claudeEnv.env.INFINITE_CONNECTOR_MODE, "sprite-gateway");
  assert.equal(claudeEnv.env.TERM, "xterm-256color");
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "FOO_BEARER_TOKEN", "SPRITES_API_TOKEN", "AUTH_FILE_PATH", "CREDS_PATH"]) {
    assert.equal(claudeEnv.env[k], undefined);
  }
  const codexGw = buildSpriteSanitizedEnv({ provider: "codex", config: makeConfig(), baseEnv: dirty });
  assert.equal(codexGw.env.OPENAI_BASE_URL, "http://sprite.internal/v1/gateway/openai");
  assert.equal(codexGw.env.INFINITE_CONNECTOR_MODE, "sprite-gateway");
  assert.deepEqual(codexGw.args, []);
  const codexSplit = buildSpriteSanitizedEnv({ provider: "codex", config: makeConfig({ codexExecServerUrl: "wss://infinitebox.internal/codex-exec" }), baseEnv: dirty });
  assert.equal(codexSplit.mode, "codex-remote-exec-server");
  assert.deepEqual(codexSplit.args, ["--remote-exec-server", "wss://infinitebox.internal/codex-exec"]);
  assert.equal(codexSplit.env.INFINITE_CODEX_EXEC_SERVER_URL, "wss://infinitebox.internal/codex-exec");
  assert.equal(codexSplit.env.OPENAI_API_KEY, undefined);

  const dir = mkdtempSync(join(tmpdir(), "inf-sprite-priv-"));
  const api = new MockSpritesApi();
  api.forcePublicPreview = true;
  const service = new SoloSpriteService({ stateDir: join(dir, "state"), key: randomBytes(32), config: makeConfig(), api });
  try {
    await assert.rejects(
      () => service.provisionSoloSprite({ sessionId: "sess-pub", threadId: "t-1", projectId: "p-1", projectDir: dir, provider: "claude" }),
      /org-private/,
    );
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INF-583 enforces 32-concurrent-Sprite and $300/month hard caps with hold notifications and recovery on cold sleep", async () => {
  const clamped = new DefaultSpriteBudgetGate({ monthlyBudgetCapUsd: 999, maxConcurrentSprites: 99 });
  assert.equal(clamped.monthlyCapUsd, 300);
  assert.equal(clamped.maxConcurrentActive, 32);

  const dir = mkdtempSync(join(tmpdir(), "inf-sprite-cap-"));
  const holds: { sessionId: string; reason: string; status: SoloSpriteBudgetStatus }[] = [];
  const api = new MockSpritesApi();
  const service = new SoloSpriteService({
    stateDir: join(dir, "state"),
    key: randomBytes(32),
    config: makeConfig({ maxConcurrentSprites: 32, monthlyBudgetCapUsd: 300, activeHourlyRateUsd: 0.1 }),
    api,
    onBudgetHold: event => holds.push({ sessionId: event.sessionId, reason: event.reason, status: event.status }),
  });
  try {
    const batch = await Promise.all(
      Array.from({ length: 33 }, (_, i) =>
        service.provisionSoloSprite({ sessionId: `sess-cap-${i}`, threadId: `t-${i}`, projectId: "proj-cap", projectDir: dir, provider: "claude" }),
      ),
    );
    const online = batch.filter(r => r.state === "online");
    const held = batch.filter(r => r.state === "held");
    assert.equal(online.length, 32);
    assert.equal(held.length, 1);
    assert.equal(api.createdNames.length, 32);
    assert.equal(holds.length, 1);
    assert.match(holds[0]!.reason, /32/);

    const warm = await service.releaseKeepAwake(online[0]!.sessionId);
    assert.equal(warm.state, "warm");
    const cold = await service.sleepSprite(online[0]!.sessionId);
    assert.equal(cold.state, "cold");
    assert.equal(cold.idleCostPerHourUsd, 0);

    const retried = await service.provisionSoloSprite({ sessionId: held[0]!.sessionId, threadId: held[0]!.threadId, projectId: "proj-cap", projectDir: dir, provider: "claude" });
    assert.equal(retried.state, "online");
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const dir2 = mkdtempSync(join(tmpdir(), "inf-sprite-usd-"));
  let clockMs = Date.parse("2026-12-13T00:00:00.000Z");
  const budgetHolds: string[] = [];
  const svc2 = new SoloSpriteService({
    stateDir: join(dir2, "state"),
    key: randomBytes(32),
    config: makeConfig({ monthlyBudgetCapUsd: 300, activeHourlyRateUsd: 50 }),
    api: new MockSpritesApi(),
    now: () => clockMs,
    onBudgetHold: e => budgetHolds.push(e.reason),
  });
  try {
    assert.equal((await svc2.provisionSoloSprite({ sessionId: "s-1", threadId: "t-1", projectId: "p-1", projectDir: dir2, provider: "codex" })).state, "online");
    clockMs += 6 * 3_600_000;
    const heldSpend = await svc2.provisionSoloSprite({ sessionId: "s-2", threadId: "t-2", projectId: "p-1", projectDir: dir2, provider: "codex" });
    assert.equal(heldSpend.state, "held");
    assert.equal(budgetHolds.length, 1);
    const status = await svc2.getBudgetStatus();
    assert.ok(status.currentMonthSpendUsd >= 300);
    assert.equal(status.remainingBudgetUsd, 0);
    assert.equal(status.admissionAllowed, false);

    await svc2.sleepSprite("s-1");
    const spendAtSleep = (await svc2.getBudgetStatus()).currentMonthSpendUsd;
    clockMs += 100 * 3_600_000;
    assert.equal((await svc2.getBudgetStatus()).currentMonthSpendUsd, spendAtSleep);
  } finally {
    svc2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("INF-583 persists write-ahead fork in ledger.sealed and reaps orphaned remote Sprite after crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-sprite-wal-"));
  const stateDir = join(dir, "state");
  const key = randomBytes(32);
  const api = new MockSpritesApi();
  let resolveHold!: () => void;
  api.holdNextCreate = new Promise<void>(resolve => { resolveHold = resolve; });

  const service1 = new SoloSpriteService({ stateDir, key, config: makeConfig(), api });
  const pendingProvision = service1.provisionSoloSprite({ sessionId: "sess-crash-1", threadId: "t-crash", projectId: "proj-crash", projectDir: dir, provider: "claude" });
  await waitFor(() => api.createdNames.length === 1);

  const crashedName = api.createdNames[0]!;
  const decoded = unseal<{ pendingForks: Record<string, { spriteName: string }> }>(
    key,
    "solo-sprites:ledger",
    readFileSync(join(stateDir, "solo-sprites", "ledger.sealed"), "utf8"),
  );
  assert.ok(decoded.pendingForks[crashedName]);

  const service2 = new SoloSpriteService({ stateDir, key, config: makeConfig(), api });
  const recovery = await service2.reconcileOrphans();
  assert.deepEqual(recovery.reaped, [crashedName]);
  assert.equal(api.sprites.has(crashedName), false);
  assert.equal(service2.getRecord("sess-crash-1")?.state, "destroyed");

  resolveHold();
  await pendingProvision.catch(() => {});
  service1.close();
  service2.close();
  rmSync(dir, { recursive: true, force: true });
});

test("INF-583 streams WebSocket TTY, reconnects via ?id=SESSION_ID across blip and cold sleep-wake, and handles sleep/input race", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inf-sp-")));
  const stateDir = join(dir, "s");
  const runDir = join(dir, "r");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);

  const seenUrls: string[] = [];
  const remoteSprites = new Map<string, SpriteApiSprite>();
  const sockets = new Set<WebSocket>();
  let execCounter = 0;
  let sleepDelayMs = 0;

  const httpServer = createServer((req, res) => {
    assert.equal(req.headers["sprites-api-beta"], SPRITES_API_BETA_VERSION);
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0]!;
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && path === "/v1/sprites/checkpoints") {
        res.end(JSON.stringify({ id: "cp-live-1", createdAt: "2026-12-13T00:00:00.000Z" }));
        return;
      }
      if (req.method === "POST" && path === "/v1/sprites") {
        const parsed = JSON.parse(body) as { name: string; checkpointId?: string };
        const sprite: SpriteApiSprite = { id: `sp-${parsed.name}`, name: parsed.name, state: "running", checkpointId: parsed.checkpointId, previewUrl: `https://${parsed.name}-acme.sprites.app`, previewAuth: "org-private", orgSlug: "acme" };
        remoteSprites.set(parsed.name, sprite);
        res.end(JSON.stringify(sprite));
        return;
      }
      const match = /^\/v1\/sprites\/([^/]+)(?:\/(preview|keep-awake|sleep|wake))?$/.exec(path);
      const sprite = match ? remoteSprites.get(decodeURIComponent(match[1]!)) : undefined;
      if (!match || !sprite) { res.statusCode = 404; res.end("{}"); return; }
      const action = match[2];
      if (action === "preview") { res.end(JSON.stringify({ previewUrl: sprite.previewUrl, auth: "org-private" })); return; }
      if (action === "keep-awake") {
        sprite.state = req.method === "POST" ? "running" : "warm";
        res.end(JSON.stringify({ leaseId: `lease-${sprite.name}`, spriteName: sprite.name, acquiredAt: "2026-12-13T00:00:00.000Z" }));
        return;
      }
      if (action === "sleep") {
        setTimeout(() => {
          sprite.state = "cold";
          for (const ws of sockets) ws.close(1001, "sleeping");
          res.end(JSON.stringify(sprite));
        }, sleepDelayMs);
        return;
      }
      if (action === "wake") { sprite.state = "running"; res.end(JSON.stringify(sprite)); return; }
      res.end(JSON.stringify(sprite));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on("headers", headers => { headers.push(`X-Sprites-Exec-Session-Id: exec-live-${execCounter}`); });
  httpServer.on("upgrade", (req, socket, head) => {
    assert.equal(req.headers["sprites-api-beta"], SPRITES_API_BETA_VERSION);
    const url = req.url ?? "";
    seenUrls.push(url);
    const envHeader = req.headers["x-sprites-env"];
    if (typeof envHeader === "string") {
      const parsedEnv = JSON.parse(envHeader) as Record<string, string>;
      assert.equal(parsedEnv.ANTHROPIC_API_KEY, undefined);
      assert.equal(parsedEnv.ANTHROPIC_BASE_URL, "http://sprite.internal/v1/gateway/anthropic");
    }
    if (!new URL(url, "http://127.0.0.1").searchParams.get("id")) execCounter += 1;
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.send("Claude ready\r\n> ");
      ws.on("message", data => { ws.send(`OUT:${data.toString("utf8")}\r\n> `); });
    });
  });

  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as { port: number }).port;
  const config = makeConfig({ apiBaseUrl: `http://127.0.0.1:${port}/v1/sprites`, idleReleaseAfterMs: 1000 });
  const api = new HttpSpritesApiClient({ apiBaseUrl: config.apiBaseUrl, orgSlug: "acme" });
  const service = new SoloSpriteService({ stateDir, key, config, api, warmToColdAfterMs: 80 });
  const sessionId = randomUUID();
  const record = await service.provisionSoloSprite({ sessionId, threadId: sessionId, projectId: "proj-1", projectDir: dir, provider: "claude" });
  const runtime = new SoloSpriteSessionRuntime({
    session: makeSession(sessionId, dir, "claude"),
    profile: { command: "claude", args: [] },
    stateDir,
    key,
    prompt: "hello",
    spriteName: record.spriteName,
    spriteRecord: record,
    api,
    soloSpritesConfig: config,
    spriteService: service,
    runDir,
    serveSocket: true,
    idleAfterMs: 50,
    idleReleaseAfterMs: 60,
    reconnectDelayMs: 20,
    baseEnv: { ANTHROPIC_API_KEY: "sk-leaked", PATH: "/usr/bin" },
  });
  const hub = new CommandOutputHub({ coalesceMs: 0 });
  try {
    await runtime.start();
    assert.match(seenUrls[0]!, new RegExp(`^/v1/sprites/${record.spriteName}/exec\\?tty=true&cols=120&rows=32`));
    await waitFor(() => runtime.screen().includes("Claude ready"));
    await runtime.flushOutput();
    const events1 = readEvents(join(stateDir, "sessions", sessionId, "events"), key, sessionId, 0, 100);
    for (const ev of events1.events) if (ev.type === "output") hub.append(sessionId, String(ev.data.text));
    assert.ok(hub.read(sessionId).frames.length >= 1);
    assert.match((await runtime.snapshot()).ansi, /Claude ready/);

    [...sockets][0]!.close(1012, "network blip");
    await waitFor(() => seenUrls.length >= 2 && sockets.size === 1);
    assert.match(seenUrls[1]!, /\?id=exec-live-1&tty=true/);
    await new Promise(r => setTimeout(r, 40));
    await runtime.flushOutput();

    runtime.recordSignal({ kind: "turn-end", message: "All done" }, "hook");
    await waitFor(() => service.getRecord(sessionId)?.state === "warm");
    await waitFor(() => service.getRecord(sessionId)?.state === "cold");
    assert.equal(runtime.getState(false).status, "running");
    assert.equal(runtime.getState(false).execution?.idleCostPerHourUsd, 0);

    const target: SocketTarget = { runDir };
    const wake1 = await workerCall<{ state: string }>(target, sessionId, { op: "input", requestId: randomUUID(), text: "wake prompt", submit: true });
    assert.equal(wake1.state, "delivered");
    assert.equal(service.getRecord(sessionId)?.state, "online");
    assert.match(seenUrls.at(-1)!, /\?id=exec-live-1&tty=true/);
    await waitFor(() => runtime.screen().includes("OUT:wake prompt"));

    sleepDelayMs = 40;
    const sleepInFlight = service.sleepSprite(sessionId);
    await new Promise(r => setTimeout(r, 8));
    const wakeRace = await workerCall<{ state: string }>(target, sessionId, { op: "input", requestId: randomUUID(), text: "race prompt", submit: true });
    await sleepInFlight;
    assert.equal(wakeRace.state, "delivered");
    assert.equal(service.getRecord(sessionId)?.state, "online");
    await waitFor(() => runtime.screen().includes("OUT:race prompt"));

    await runtime.stop(0);
    assert.equal(runtime.getState(false).status, "exited");
  } finally {
    await runtime.stop(0).catch(() => {});
    hub.close();
    service.close();
    for (const ws of sockets) ws.terminate();
    wss.close();
    httpServer.closeAllConnections();
    httpServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INF-583 routes worker lifecycle via authenticated host Unix RPC control socket as single ledger writer", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inf-sp-rpc-")));
  const stateDir = join(dir, "s");
  const runDir = join(dir, "r");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);

  const remoteSprites = new Map<string, SpriteApiSprite>();
  const sockets = new Set<WebSocket>();
  let execCounter = 0;
  let upgradeCount = 0;

  const httpServer = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0]!;
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && path === "/v1/sprites/checkpoints") {
        res.end(JSON.stringify({ id: "cp-rpc-1", createdAt: "2026-12-13T00:00:00.000Z" }));
        return;
      }
      if (req.method === "POST" && path === "/v1/sprites") {
        const parsed = JSON.parse(body) as { name: string };
        const sprite: SpriteApiSprite = { id: `sp-${parsed.name}`, name: parsed.name, state: "running", previewUrl: `https://${parsed.name}-acme.sprites.app`, previewAuth: "org-private", orgSlug: "acme" };
        remoteSprites.set(parsed.name, sprite);
        res.end(JSON.stringify(sprite));
        return;
      }
      const match = /^\/v1\/sprites\/([^/]+)(?:\/(preview|keep-awake|sleep|wake))?$/.exec(path);
      const sprite = match ? remoteSprites.get(decodeURIComponent(match[1]!)) : undefined;
      if (!match || !sprite) { res.statusCode = 404; res.end("{}"); return; }
      const action = match[2];
      if (action === "preview") { res.end(JSON.stringify({ previewUrl: sprite.previewUrl, auth: "org-private" })); return; }
      if (action === "keep-awake") { sprite.state = req.method === "POST" ? "running" : "warm"; res.end(JSON.stringify({ leaseId: `lease-${sprite.name}`, spriteName: sprite.name, acquiredAt: "2026-12-13T00:00:00.000Z" })); return; }
      if (action === "sleep") { sprite.state = "cold"; for (const ws of sockets) ws.close(1001, "sleeping"); res.end(JSON.stringify(sprite)); return; }
      if (action === "wake") { sprite.state = "running"; res.end(JSON.stringify(sprite)); return; }
      res.end(JSON.stringify(sprite));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on("headers", headers => { headers.push(`X-Sprites-Exec-Session-Id: exec-rpc-${execCounter}`); });
  httpServer.on("upgrade", (req, socket, head) => {
    upgradeCount += 1;
    if (!new URL(req.url ?? "", "http://127.0.0.1").searchParams.get("id")) execCounter += 1;
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.send("Claude ready\r\n> ");
      ws.on("message", d => ws.send(`OUT:${d.toString("utf8")}\r\n> `));
    });
  });

  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as { port: number }).port;
  const config = makeConfig({ apiBaseUrl: `http://127.0.0.1:${port}/v1/sprites`, maxConcurrentSprites: 1, idleReleaseAfterMs: 1_000 });
  const api = new HttpSpritesApiClient({ apiBaseUrl: config.apiBaseUrl, orgSlug: "acme" });
  const service = new SoloSpriteService({ stateDir, key, config, api, controlSocketDir: runDir });

  let runtime: SoloSpriteSessionRuntime | undefined;
  try {
    const sess1 = randomUUID();
    const record = await service.provisionSoloSprite({ sessionId: sess1, threadId: sess1, projectId: "proj-1", projectDir: dir, provider: "claude" });
    const endpoint = service.controlEndpoint();
    assert.ok(endpoint);
    assert.equal(existsSync(endpoint.socketPath), true);

    const badProxy = new RemoteSoloSpriteServiceProxy({ socketPath: endpoint.socketPath, token: "wrong-token" });
    await assert.rejects(() => badProxy.getRecord(sess1), /Unauthorized/);

    const goodProxy = new RemoteSoloSpriteServiceProxy({ socketPath: endpoint.socketPath, token: endpoint.token });
    assert.equal((await goodProxy.getRecord(sess1))?.state, "online");
    await goodProxy.updateExecSessionId(sess1, "exec-pre-1");
    assert.equal(service.getRecord(sess1)?.execSessionId, "exec-pre-1");
    assert.equal((await goodProxy.releaseKeepAwake(sess1)).state, "warm");
    assert.equal((await goodProxy.sleepSprite(sess1)).state, "cold");
    assert.equal((await goodProxy.wakeSprite(sess1)).state, "online");
    await service.destroySprite(sess1);

    const sessWorker = randomUUID();
    const workerRecord = await service.provisionSoloSprite({ sessionId: sessWorker, threadId: sessWorker, projectId: "proj-1", projectDir: dir, provider: "claude" });

    const baseBootstrap = {
      session: { ...makeSession(sessWorker, dir, "claude"), executionIdentity: "production" as const, spriteName: workerRecord.spriteName },
      executionIdentity: "production" as const,
      profile: { command: "claude", args: [] },
      stateDir,
      runDir,
      key: key.toString("base64"),
      prompt: "hello",
      codeMode: false,
      attention: { hooks: { claude: false, codex: false }, idleAfterMs: 30, limitConfirmMs: 30_000 },
      soloSprites: { ...config, idleReleaseAfterMs: 60 },
    };

    const missingRecordStdin = new PassThrough();
    missingRecordStdin.end(JSON.stringify(baseBootstrap));
    await assert.rejects(
      () => runSoloSpriteWorkerFromStdin(missingRecordStdin, () => api, { registerSignalHandlers: false, onExit: () => {} }),
      /spriteRecord/,
    );

    const partialControlStdin = new PassThrough();
    partialControlStdin.end(JSON.stringify({ ...baseBootstrap, spriteRecord: workerRecord, controlSocketPath: endpoint.socketPath }));
    await assert.rejects(
      () => runSoloSpriteWorkerFromStdin(partialControlStdin, () => api, { registerSignalHandlers: false, onExit: () => {} }),
      /controlToken/,
    );

    const validStdin = new PassThrough();
    validStdin.end(JSON.stringify({
      ...baseBootstrap,
      spriteRecord: workerRecord,
      controlSocketPath: endpoint.socketPath,
      controlToken: endpoint.token,
    } satisfies SoloSpriteWorkerBootstrap));

    runtime = await runSoloSpriteWorkerFromStdin(validStdin, () => api, { registerSignalHandlers: false, onExit: () => {} });
    await waitFor(() => service.getRecord(sessWorker)?.execSessionId === "exec-rpc-1");
    await waitFor(() => service.getRecord(sessWorker)?.state === "warm");

    const target: SocketTarget = { runDir };
    const wokenInput = await workerCall<{ state: string }>(target, sessWorker, { op: "input", requestId: randomUUID(), text: "hi", submit: true });
    assert.equal(wokenInput.state, "delivered");
    assert.equal(service.getRecord(sessWorker)?.state, "online");

    await service.sleepSprite(sessWorker);
    const sess2 = randomUUID();
    const record2 = await service.provisionSoloSprite({ sessionId: sess2, threadId: sess2, projectId: "proj-1", projectDir: dir, provider: "claude" });
    assert.equal(record2.state, "online");

    const upgradesBeforeHeld = upgradeCount;
    await assert.rejects(
      () => workerCall(target, sessWorker, { op: "input", requestId: randomUUID(), text: "blocked", submit: true }),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "unsupported",
    );
    assert.equal(upgradeCount, upgradesBeforeHeld);
    assert.equal(runtime.getState(false).execution?.state, "held");
    assert.equal(service.getRecord(sessWorker)?.state, "held");

    await runtime.stop(0);
    service.close();
    assert.equal(service.controlEndpoint(), undefined);
    assert.equal(existsSync(endpoint.socketPath), false);
  } finally {
    await runtime?.stop(0).catch(() => {});
    service.close();
    for (const ws of sockets) ws.terminate();
    wss.close();
    httpServer.closeAllConnections();
    httpServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INF-583 retains active reservation on uncertain cleanup until reconcileOrphans or automatic admission sweep", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-sp-uncertain-"));
  const stateDir = join(dir, "s");
  const key = randomBytes(32);
  const api = new MockSpritesApi();
  const service = new SoloSpriteService({ stateDir, key, config: makeConfig({ maxConcurrentSprites: 1 }), api });
  try {
    api.forcePublicPreview = true;
    api.failDestroyError = new Error("destroy ETIMEDOUT");
    api.failGetError = new Error("get ETIMEDOUT");

    await assert.rejects(
      () => service.provisionSoloSprite({ sessionId: "s-uncertain-1", threadId: "t-1", projectId: "p-1", projectDir: dir, provider: "claude" }),
      /org-private/,
    );

    const statusDuringOutage = await service.getBudgetStatus();
    assert.equal(statusDuringOutage.activeSprites, 1);
    assert.equal(statusDuringOutage.admissionAllowed, false);

    const sealed = unseal<{ pendingForks: Record<string, { spriteName: string }> }>(
      key,
      "solo-sprites:ledger",
      readFileSync(join(stateDir, "solo-sprites", "ledger.sealed"), "utf8"),
    );
    const uncertainName = service.getRecord("s-uncertain-1")!.spriteName;
    assert.ok(sealed.pendingForks[uncertainName]);

    const heldWhileOutage = await service.provisionSoloSprite({ sessionId: "s-blocked", threadId: "t-2", projectId: "p-1", projectDir: dir, provider: "claude" });
    assert.equal(heldWhileOutage.state, "held");

    api.forcePublicPreview = false;
    api.failDestroyError = null;
    api.failGetError = null;

    const autoAdmitted = await service.provisionSoloSprite({ sessionId: "s-auto", threadId: "t-3", projectId: "p-1", projectDir: dir, provider: "claude" });
    assert.equal(autoAdmitted.state, "online");
    assert.equal(service.getRecord("s-uncertain-1")?.state, "destroyed");
    assert.equal(api.sprites.has(uncertainName), false);

    await service.sleepSprite("s-auto");
    api.failAcquireKeepAwakeError = new Error("keep-awake 503");
    api.failSleepError = new Error("sleep 503");
    api.failGetError = new Error("get 503");
    await assert.rejects(() => service.wakeSprite("s-auto"), /keep-awake 503/);
    assert.equal((await service.getBudgetStatus()).activeSprites, 1);

    const restarted = new SoloSpriteService({ stateDir, key, config: makeConfig({ maxConcurrentSprites: 1 }), api });
    try {
      assert.equal((await restarted.getBudgetStatus()).activeSprites, 1);
      api.failAcquireKeepAwakeError = null;
      api.failSleepError = null;
      api.failGetError = null;
      const recovery = await restarted.reconcileOrphans();
      assert.deepEqual(recovery.slept, [autoAdmitted.spriteName]);
      assert.equal((await restarted.getBudgetStatus()).activeSprites, 0);
      assert.equal((await restarted.getBudgetStatus()).admissionAllowed, true);
    } finally {
      restarted.close();
    }
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INF-583 preserves execSessionId across transient 502/503 errors and clears only on 404/410", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inf-sp-exec-")));
  const stateDir = join(dir, "s");
  const runDir = join(dir, "r");
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);

  const seenUrls: string[] = [];
  const upgradeQueue: number[] = [];
  const sockets = new Set<WebSocket>();
  const remoteSprites = new Map<string, SpriteApiSprite>();
  let execCounter = 0;

  const httpServer = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const path = (req.url ?? "").split("?")[0]!;
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && path === "/v1/sprites/checkpoints") {
        res.end(JSON.stringify({ id: "cp-exec-1", createdAt: "2026-12-13T00:00:00.000Z" }));
        return;
      }
      if (req.method === "POST" && path === "/v1/sprites") {
        const parsed = JSON.parse(body) as { name: string };
        const sprite: SpriteApiSprite = { id: `sp-${parsed.name}`, name: parsed.name, state: "running", previewUrl: `https://${parsed.name}-acme.sprites.app`, previewAuth: "org-private", orgSlug: "acme" };
        remoteSprites.set(parsed.name, sprite);
        res.end(JSON.stringify(sprite));
        return;
      }
      const match = /^\/v1\/sprites\/([^/]+)(?:\/(preview|keep-awake|sleep|wake))?$/.exec(path);
      const sprite = match ? remoteSprites.get(decodeURIComponent(match[1]!)) : undefined;
      if (!match || !sprite) { res.statusCode = 404; res.end("{}"); return; }
      if (match[2] === "preview") { res.end(JSON.stringify({ previewUrl: sprite.previewUrl, auth: "org-private" })); return; }
      if (match[2] === "keep-awake") { sprite.state = req.method === "POST" ? "running" : "warm"; res.end(JSON.stringify({ leaseId: `lease-${sprite.name}`, spriteName: sprite.name, acquiredAt: "2026-12-13T00:00:00.000Z" })); return; }
      if (match[2] === "sleep") { sprite.state = "cold"; for (const ws of sockets) ws.close(1001, "sleeping"); res.end(JSON.stringify(sprite)); return; }
      if (match[2] === "wake") { sprite.state = "running"; res.end(JSON.stringify(sprite)); return; }
      res.end(JSON.stringify(sprite));
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on("headers", headers => { headers.push(`X-Sprites-Exec-Session-Id: exec-persist-${execCounter}`); });
  httpServer.on("upgrade", (req, socket, head) => {
    const url = req.url ?? "";
    seenUrls.push(url);
    const forcedStatus = upgradeQueue.shift();
    if (forcedStatus) {
      socket.write(`HTTP/1.1 ${forcedStatus} Forced\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    if (!new URL(url, "http://127.0.0.1").searchParams.get("id")) execCounter += 1;
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
      ws.send("Claude ready\r\n> ");
      ws.on("message", d => ws.send(`OUT:${d.toString("utf8")}\r\n> `));
    });
  });

  await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  const port = (httpServer.address() as { port: number }).port;
  const config = makeConfig({ apiBaseUrl: `http://127.0.0.1:${port}/v1/sprites`, idleReleaseAfterMs: 60_000 });
  const api = new HttpSpritesApiClient({ apiBaseUrl: config.apiBaseUrl, orgSlug: "acme" });
  const service = new SoloSpriteService({ stateDir, key, config, api });
  const sessionId = randomUUID();
  const record = await service.provisionSoloSprite({ sessionId, threadId: sessionId, projectId: "proj-1", projectDir: dir, provider: "claude" });

  const runtime = new SoloSpriteSessionRuntime({
    session: makeSession(sessionId, dir, "claude"),
    profile: { command: "claude", args: [] },
    stateDir,
    key,
    prompt: "hello",
    spriteName: record.spriteName,
    spriteRecord: record,
    api,
    soloSpritesConfig: config,
    spriteService: service,
    runDir,
    serveSocket: true,
    reconnectDelayMs: 15,
    maxReconnectAttempts: 4,
    nativeResumeArgs: ["--resume", "native-1"],
  });

  try {
    upgradeQueue.push(410, 503);
    await assert.rejects(
      () => api.openExecSocket({ spriteName: record.spriteName, command: "claude", args: [], env: {}, tty: true, cols: 80, rows: 24, execSessionId: "exec-gone-check" }),
      (err: unknown) => err instanceof SpriteExecSessionGoneError && err.statusCode === 410,
    );
    await assert.rejects(
      () => api.openExecSocket({ spriteName: record.spriteName, command: "claude", args: [], env: {}, tty: true, cols: 80, rows: 24, execSessionId: "exec-transient-check" }),
      (err: unknown) => !(err instanceof SpriteExecSessionGoneError) && /503/.test((err as Error).message),
    );
    seenUrls.length = 0;

    await runtime.start();
    assert.equal(execCounter, 1);
    await waitFor(() => service.getRecord(sessionId)?.execSessionId === "exec-persist-1");

    upgradeQueue.push(503, 502);
    [...sockets][0]!.close(1012, "transient blip");
    await waitFor(() => seenUrls.length >= 4 && sockets.size === 1);
    assert.equal(execCounter, 1);
    for (let i = 1; i < seenUrls.length; i++) assert.match(seenUrls[i]!, /\?id=exec-persist-1&tty=true/);

    await service.sleepSprite(sessionId);
    await waitFor(() => sockets.size === 0);
    upgradeQueue.push(503);
    const target: SocketTarget = { runDir };
    await assert.rejects(
      () => workerCall(target, sessionId, { op: "input", requestId: randomUUID(), text: "retry me", submit: true }),
      /503/,
    );
    assert.equal(service.getRecord(sessionId)?.execSessionId, "exec-persist-1");
    assert.equal(execCounter, 1);

    const retriedWake = await workerCall<{ state: string }>(target, sessionId, { op: "input", requestId: randomUUID(), text: "recovered", submit: true });
    assert.equal(retriedWake.state, "delivered");
    assert.equal(execCounter, 1);
    assert.match(seenUrls.at(-1)!, /\?id=exec-persist-1&tty=true/);

    upgradeQueue.push(404);
    [...sockets][0]!.close(1012, "gone check");
    await waitFor(() => execCounter === 2 && sockets.size === 1);
    assert.match(seenUrls.at(-1)!, /--resume/);
    await waitFor(() => service.getRecord(sessionId)?.execSessionId === "exec-persist-2");

    await runtime.stop(0);
  } finally {
    await runtime.stop(0).catch(() => {});
    service.close();
    for (const ws of sockets) ws.terminate();
    wss.close();
    httpServer.closeAllConnections();
    httpServer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("INF-583 does not postpone idle Sprite sleep across periodic screenCheckTimer ticks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-sp-idle-"));
  const key = randomBytes(32);
  let dataListener: ((chunk: string | Buffer) => void) | undefined;
  let sleepCalls = 0;
  let clockMs = Date.parse("2026-12-13T00:00:00.000Z");

  const fakeSocket: SpriteExecSocket = {
    url: "ws://127.0.0.1/exec",
    execSessionId: "exec-idle-1",
    isOpen: () => true,
    sendInput: () => {},
    resize: () => {},
    close: () => {},
    onData: l => { dataListener = l; return () => { dataListener = undefined; }; },
    onSessionId: () => () => {},
    onExit: () => () => {},
    onClose: () => () => {},
  };

  const api = new MockSpritesApi();
  api.openExecSocket = async () => fakeSocket;

  const sessionId = randomUUID();
  const config = makeConfig({ idleReleaseAfterMs: 1_000 });
  const runtime = new SoloSpriteSessionRuntime({
    session: makeSession(sessionId, dir, "claude"),
    profile: { command: "claude", args: [] },
    stateDir: join(dir, "s"),
    key,
    prompt: "hello",
    spriteName: "solo-idle-test",
    api,
    soloSpritesConfig: config,
    idleAfterMs: 25,
    idleReleaseAfterMs: 130,
    onIdleSleep: () => {
      sleepCalls += 1;
      const nowIso = new Date(clockMs).toISOString();
      return {
        id: sessionId, spriteName: "solo-idle-test", sessionId, threadId: sessionId, projectId: "proj-1",
        provider: "claude", state: "warm", previewPort: 8080, keepAwakeActive: false, idleCostPerHourUsd: 0,
        estimatedActiveSpendUsd: 0, createdAt: nowIso, updatedAt: nowIso, lastActiveAt: nowIso, sleptAt: nowIso,
      };
    },
  });

  try {
    await runtime.start();
    dataListener?.("Claude ready\r\n> ");
    await runtime.flushOutput();
    await waitFor(() => runtime.screen().includes("Claude ready"));
    await waitFor(() => sleepCalls === 1, 1500);
    assert.equal(runtime.getState(false).execution?.state, "warm");
  } finally {
    await runtime.stop(0);
    rmSync(dir, { recursive: true, force: true });
  }
});
