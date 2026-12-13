import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { startNativeCodex } from "../packages/host/src/native-codex.js";
import type { ProviderLimitEvent } from "../packages/host/src/provider-limits.js";
import { ProviderAccountRegistry } from "../packages/host/src/provider-accounts.js";
import { QuotaPoolStore } from "../packages/host/src/quota-pools.js";
import { parseClaudeRateLimitEvent, parseCodexRateLimitSnapshot, QuotaProbeService } from "../packages/host/src/quota-probes.js";
import { estimateQuotaPoolWindows, providerHeadroom, quotaSnapshotHeadroom } from "../packages/host/src/routing-headroom.js";
import { TranscriptTail } from "../packages/host/src/transcript.js";
import { extractTranscriptQuotaObservations, UsageTail } from "../packages/host/src/transcript-usage.js";
import type { Config } from "../packages/host/src/types.js";
import { usageModule, writeRecord, writeSession } from "../packages/host/src/usage-store.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeTempConfig(root: string, overrides: Partial<Config> = {}): Config {
  const stateDir = join(root, "state");
  const runDir = join(root, "run");
  const projectDir = join(root, "workspace");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  return {
    port: 0, origin: "http://127.0.0.1:4000", stateDir, runDir, keyFile: join(root, "secret"),
    tokens: [{ id: "tok-1", label: "Owner", role: "owner", hash: "a".repeat(64) }],
    projects: [{ id: "work-app", name: "Work App", path: projectDir }],
    agents: {}, environment: "local", enableDemo: false, maxSessions: 8, ...overrides,
  };
}

function writeCred(filePath: string, content: string): string {
  writeFileSync(filePath, content, { mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await fn();
    if (predicate(value)) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test("passive Claude and Codex transcript observations ingest into QuotaPoolStore with bindingVersion and replay fencing", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-nat-qobs-"));
  const secret = randomBytes(32);
  const nowMs = Date.parse("2026-12-13T12:00:00.000Z");

  try {
    const claudeCred = writeCred(join(root, "claude-cred.json"), "{\"tok\":1}");
    const codexCred = writeCred(join(root, "codex-cred.json"), "{\"tok\":1}");
    const cfg = makeTempConfig(root, {
      providerAccounts: {
        accounts: [
          { id: "acct-claude", provider: "claude", label: "Claude Sub", kind: "subscription", quotaPoolId: "pool-claude", authFile: claudeCred, enabled: true },
          { id: "acct-codex", provider: "codex", label: "Codex Sub", kind: "subscription", quotaPoolId: "pool-codex", authFile: codexCred, enabled: true },
        ],
        instances: [],
        continuations: [],
        quotaPools: [
          { id: "pool-claude", provider: "claude", label: "Claude Pool", staleAfterMs: 60_000, probe: { kind: "claude-events" } },
          { id: "pool-codex", provider: "codex", label: "Codex Pool", staleAfterMs: 60_000, probe: { kind: "codex-app-server" } },
        ],
      },
    });
    const registry = new ProviderAccountRegistry(cfg, secret);
    const store = new QuotaPoolStore(cfg, secret);
    const service = new QuotaProbeService(cfg, registry, store, { now: () => nowMs });

    const claudeObservations: unknown[] = [];
    const tail = new TranscriptTail("claude", 4096, undefined, payload => claudeObservations.push(payload));
    const singleEventLine = JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 0.42, resetsAt: "2026-12-13T17:00:00.000Z", status: "allowed" },
    });
    const splitAt = Math.floor(singleEventLine.length / 2);
    assert.deepEqual(tail.ingest(singleEventLine.slice(0, splitAt)), []);
    const secondRow = JSON.stringify({
      type: "rate_limit_event",
      rate_limit_info: {
        five_hour: { used_percent: 38, resets_at: Math.floor((nowMs + 5 * HOUR_MS) / 1000) },
        seven_day: { usedPercent: 61, resetsAt: "2026-12-19T00:00:00.000Z" },
      },
    });
    assert.deepEqual(tail.ingest(`${singleEventLine.slice(splitAt)}\n${secondRow}\n`), []);
    assert.equal(claudeObservations.length, 2);

    const w1 = parseClaudeRateLimitEvent(claudeObservations[0], nowMs);
    assert.equal(w1.length, 1);
    assert.equal(w1[0]?.kind, "session");
    assert.equal(w1[0]?.usedPercent, 42);
    assert.equal(w1[0]?.remainingPercent, 58);
    assert.equal(w1[0]?.resetsAt, "2026-12-13T17:00:00.000Z");

    const w2 = parseClaudeRateLimitEvent(claudeObservations[1], nowMs);
    assert.deepEqual(w2.map(w => [w.id, w.kind, w.usedPercent]), [["five_hour", "session", 38], ["seven_day", "weekly", 61]]);

    const codexObs: unknown[] = [];
    const usageTail = new UsageTail({ provider: "codex", onQuotaObservation: payload => codexObs.push(payload) });
    const codexTokenRow = {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          rate_limits: {
            primary: { used_percent: 27, window_minutes: 300, resets_at: Math.floor((nowMs + 4 * HOUR_MS) / 1000) },
            secondary: { used_percent: 64, window_minutes: 10080, resets_at: "2026-12-20T00:00:00.000Z" },
          },
        },
      },
    };
    const codexMultiBucketRow = {
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          rate_limits_by_limit_id: {
            codex: { limit_id: "codex", limit_name: "Codex", primary: { used_percent: 80, window_minutes: 300 }, secondary: { used_percent: 55, window_minutes: 10080 } },
            codex_spark: { limit_id: "codex_spark", limit_name: "Spark", primary: { used_percent: 12, window_minutes: 300 } },
          },
        },
      },
    };
    usageTail.push(codexTokenRow);
    usageTail.push(codexMultiBucketRow);
    assert.equal(codexObs.length, 2);
    assert.equal(extractTranscriptQuotaObservations("codex", JSON.stringify(codexTokenRow)).length, 1);

    const codexWin1 = parseCodexRateLimitSnapshot(codexObs[0], nowMs);
    assert.deepEqual(codexWin1.map(w => [w.kind, w.usedPercent, w.remainingPercent]), [["session", 27, 73], ["weekly", 64, 36]]);
    const codexWin2 = parseCodexRateLimitSnapshot(codexObs[1], nowMs);
    assert.equal(codexWin2.length, 3);
    assert.equal(codexWin2[0]?.usedPercent, 80);

    assert.equal(service.ingestProviderObservation({ quotaPoolId: "pool-claude", source: "observed", windows: w2, bindingVersion: 1, nowMs }), true);
    assert.equal(service.ingestProviderObservation({ quotaPoolId: "pool-codex", source: "observed", windows: codexWin1, bindingVersion: 1, nowMs }), true);
    const storedClaude = store.get("pool-claude", nowMs);
    assert.equal(storedClaude?.source, "observed");
    assert.equal(storedClaude?.status, "available");
    assert.equal(storedClaude?.bindingVersion, 1);
    assert.equal(storedClaude?.windows[1]?.usedPercent, 61);
    assert.equal(store.get("pool-codex", nowMs)?.windows[0]?.usedPercent, 27);

    assert.equal(service.ingestProviderObservation({ quotaPoolId: "pool-claude", source: "observed", windows: w1, bindingVersion: 1, nowMs: nowMs - 5_000 }), false);
    assert.equal(store.get("pool-claude", nowMs)?.windows.length, 2);

    registry.rotateBinding("acct-claude");
    assert.equal(store.get("pool-claude", nowMs)?.status, "unknown");
    assert.equal(store.get("pool-claude", nowMs)?.bindingVersion, 2);
    assert.equal(service.ingestProviderObservation({ quotaPoolId: "pool-claude", source: "observed", windows: w2, bindingVersion: 1, nowMs: nowMs + 1_000 }), false);
    assert.equal(service.ingestProviderObservation({ quotaPoolId: "pool-claude", source: "observed", windows: w1, bindingVersion: 2, nowMs: nowMs + 1_000 }), true);
    assert.equal(store.get("pool-claude", nowMs + 1_000)?.status, "available");
    assert.equal(store.get("pool-claude", nowMs + 1_000)?.bindingVersion, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startNativeCodex forwards account/rateLimits/updated and RPC rateLimits into onRateLimits resiliently", { timeout: 20_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-nat-qlive-"));
  const serverScript = join(root, "fake-app-server.mjs");
  const secret = randomBytes(32);
  const nowMs = Date.parse("2026-12-13T12:00:00.000Z");

  writeFileSync(serverScript, [
    "import { createServer } from \"node:http\";",
    "import { createHash } from \"node:crypto\";",
    "import { createRequire } from \"node:module\";",
    `const requireFromRepo = createRequire(${JSON.stringify(import.meta.url)});`,
    "const { WebSocketServer } = requireFromRepo(\"ws\");",
    "const args = process.argv.slice(2);",
    "const expectedHash = args[args.indexOf(\"--ws-token-sha256\") + 1];",
    "const http = createServer();",
    "const wss = new WebSocketServer({ noServer: true });",
    "http.on(\"upgrade\", (req, socket, head) => {",
    "  const tok = req.headers.authorization?.replace(/^Bearer /, \"\") ?? \"\";",
    "  if (createHash(\"sha256\").update(tok).digest(\"hex\") !== expectedHash) { socket.end(\"HTTP/1.1 403 Forbidden\\r\\n\\r\\n\"); return; }",
    "  wss.handleUpgrade(req, socket, head, client => {",
    "    client.on(\"message\", raw => {",
    "      const msg = JSON.parse(raw.toString());",
    "      if (msg.method === \"initialize\") client.send(JSON.stringify({ id: msg.id, result: { userAgent: \"codex-fixture/0.180.0\" } }));",
    "      else if (msg.method === \"thread/start\") {",
    "        client.send(JSON.stringify({ id: msg.id, result: { thread: { id: \"thread-ql-1\", turns: [] } } }));",
    "        client.send(JSON.stringify({ method: \"account/rateLimits/updated\", params: { rateLimits: { limitId: \"codex\", primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: \"2026-12-13T17:00:00.000Z\" }, secondary: { usedPercent: 72, windowDurationMins: 10080, resetsAt: \"2026-12-20T00:00:00.000Z\" } } } }));",
    "      } else if (msg.method === \"account/rateLimits/read\") {",
    "        client.send(JSON.stringify({ id: msg.id, result: { rateLimits: { limitId: \"codex\", primary: { usedPercent: 36, windowDurationMins: 300 }, secondary: { usedPercent: 73, windowDurationMins: 10080 } } } }));",
    "      } else if (msg.id !== undefined) client.send(JSON.stringify({ id: msg.id, result: {} }));",
    "    });",
    "  });",
    "});",
    "http.listen(0, \"127.0.0.1\", () => console.log(\"listening on: ws://127.0.0.1:\" + http.address().port));",
  ].join("\n"));

  let native: Awaited<ReturnType<typeof startNativeCodex>> | undefined;
  let ws: WebSocket | undefined;

  try {
    const captured: unknown[] = [];
    let callbackCount = 0;
    native = await startNativeCodex({
      profile: { command: process.execPath, args: [], appServerCommand: process.execPath, appServerArgs: [serverScript] },
      cwd: root,
      env: { PATH: process.env.PATH ?? "" },
      checkControl: () => {},
      onThread: () => {},
      onExit: () => {},
      onSignal: () => {},
      onRateLimits: payload => {
        captured.push(payload);
        callbackCount += 1;
        if (callbackCount === 1) throw new Error("transient handler failure");
      },
      noAltScreen: true,
      record: () => {},
    });

    ws = new WebSocket(native.url, { headers: { Authorization: `Bearer ${native.observerToken}` } });
    await new Promise<void>((resolve, reject) => { ws!.once("open", resolve); ws!.once("error", reject); });
    const incoming: any[] = [];
    ws.on("message", data => incoming.push(JSON.parse(data.toString())));

    let nextId = 1;
    const rpc = async (method: string, params: unknown = {}) => {
      const id = nextId++;
      ws!.send(JSON.stringify({ id, method, params }));
      return waitFor(() => incoming.find(item => item.id === id), Boolean);
    };

    await rpc("initialize", { clientInfo: { name: "infinite_test", version: "1" } });
    ws.send(JSON.stringify({ method: "initialized" }));
    const started = await rpc("thread/start", {});
    assert.equal(started.result?.thread?.id, "thread-ql-1");
    await waitFor(() => captured.length, len => len >= 1);

    const readReply = await rpc("account/rateLimits/read", {});
    assert.equal(readReply.result?.rateLimits?.primary?.usedPercent, 36);
    await waitFor(() => captured.length, len => len >= 2);

    const cfg = makeTempConfig(root, {
      providerAccounts: {
        accounts: [{ id: "acct-codex", provider: "codex", label: "Codex", kind: "subscription", quotaPoolId: "pool-codex", enabled: true }],
        instances: [],
        continuations: [],
        quotaPools: [{ id: "pool-codex", provider: "codex", label: "Codex Pool", staleAfterMs: 60_000, probe: { kind: "codex-app-server" } }],
      },
    });
    const registry = new ProviderAccountRegistry(cfg, secret);
    const store = new QuotaPoolStore(cfg, secret);
    const service = new QuotaProbeService(cfg, registry, store, { now: () => nowMs });

    const notifWindows = parseCodexRateLimitSnapshot(captured[0], nowMs);
    assert.deepEqual(notifWindows.map(w => [w.kind, w.usedPercent, w.remainingPercent]), [["session", 34, 66], ["weekly", 72, 28]]);
    assert.equal(service.ingestProviderObservation({ quotaPoolId: "pool-codex", source: "observed", windows: notifWindows, nowMs }), true);
    const snap = store.get("pool-codex", nowMs);
    assert.equal(snap?.source, "observed");
    assert.equal(snap?.status, "available");
    assert.equal(snap?.windows[0]?.usedPercent, 34);
  } finally {
    ws?.close();
    native?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("statistical estimated 5h and 7d quota fallback estimates windows, preserves observed priority, and reports estimated headroom", async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-nat-qest-"));
  const secret = randomBytes(32);
  let clockMs = Date.parse("2026-12-13T12:00:00.000Z");
  const prices = { "anthropic/claude-opus-5-5": { input: 5, output: 25 } };
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(root), vaultKey: secret });

  try {
    store.register(usageModule);
    const cfg = makeTempConfig(root, {
      providerAccounts: {
        accounts: [{ id: "acct-claude", provider: "claude", label: "Claude", kind: "subscription", quotaPoolId: "pool-claude", enabled: true }],
        instances: [],
        continuations: [],
        quotaPools: [{ id: "pool-claude", provider: "claude", label: "Claude Pool", staleAfterMs: 60_000, probe: { kind: "claude-events" } }],
      },
    });
    const registry = new ProviderAccountRegistry(cfg, secret);
    const quotaStore = new QuotaPoolStore(cfg, secret);
    const events: ProviderLimitEvent[] = [];

    const service = new QuotaProbeService(cfg, registry, quotaStore, {
      now: () => clockMs,
      estimateWindows: (pool, accountIds, atMs) =>
        store.read(db => estimateQuotaPoolWindows(db, { quotaPoolId: pool.id, provider: pool.provider, accountIds }, events, prices, atMs)),
    });

    const seedUsage = (sessionId: string, records: { messageId: string; atMs: number; inputTokens: number }[]) => {
      store.write(tx => {
        assert.equal(writeSession(tx, {
          sessionId, provider: "claude", projectId: "work-app",
          createdAt: new Date(records[0]!.atMs - 60_000).toISOString(), accountId: "acct-claude", quotaPoolId: "pool-claude",
        }, { coverage: "complete", cursor: 1, seen: records.length, refused: 0, exited: true }), true);
        for (const rec of records) {
          assert.equal(writeRecord(tx, sessionId, {
            provider: "claude", providerId: "anthropic", modelId: "claude-opus-5-5",
            messageId: rec.messageId, partId: "", modelSource: "reported",
            completedAt: new Date(rec.atMs).toISOString(),
            tokens: { input: rec.inputTokens, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, reportedCost: 0,
          }), "inserted");
        }
      });
    };

    const unready = await service.refreshPool("pool-claude");
    assert.equal(unready.status, "unknown");
    assert.deepEqual(unready.windows, []);

    const long1At = clockMs - 20 * DAY_MS;
    const long2At = clockMs - 11 * DAY_MS;
    const short1At = clockMs - 9 * DAY_MS;
    const short2At = clockMs - 8 * DAY_MS;

    seedUsage("sess-hist", [
      { messageId: "m-l1", atMs: long1At - 2 * DAY_MS, inputTokens: 10_000_000 },
      { messageId: "m-l2", atMs: long2At - 2 * DAY_MS, inputTokens: 10_000_000 },
      { messageId: "m-s1", atMs: short1At - HOUR_MS, inputTokens: 2_000_000 },
      { messageId: "m-s2", atMs: short2At - HOUR_MS, inputTokens: 2_000_000 },
      { messageId: "m-cur-7d", atMs: clockMs - 2 * DAY_MS, inputTokens: 2_800_000 },
      { messageId: "m-cur-5h", atMs: clockMs - HOUR_MS, inputTokens: 1_200_000 },
    ]);

    events.push(
      { provider: "claude", limit: "usage", detectedAt: new Date(long1At).toISOString(), resetsAt: new Date(long1At + 7 * DAY_MS).toISOString(), sessionId: "s-l1", accountId: "acct-claude", quotaPoolId: "pool-claude" },
      { provider: "claude", limit: "usage", detectedAt: new Date(long2At).toISOString(), sessionId: "s-l2", accountId: "acct-claude", quotaPoolId: "pool-claude" },
      { provider: "claude", limit: "usage", detectedAt: new Date(short1At).toISOString(), resetsAt: new Date(short1At + 5 * HOUR_MS).toISOString(), sessionId: "s-s1", accountId: "acct-claude", quotaPoolId: "pool-claude" },
    );

    const onlyOneShort = store.read(db => estimateQuotaPoolWindows(db, { quotaPoolId: "pool-claude", provider: "claude", accountIds: ["acct-claude"] }, events, prices, clockMs));
    assert.deepEqual(onlyOneShort.map(w => [w.id, w.kind, w.usedPercent, w.remainingPercent]), [["estimated-7d", "weekly", 40, 60]]);

    events.push({ provider: "claude", limit: "usage", detectedAt: new Date(short2At).toISOString(), resetsAt: new Date(short2At + 5 * HOUR_MS).toISOString(), sessionId: "s-s2", accountId: "acct-claude", quotaPoolId: "pool-claude" });

    const estimated = await service.refreshPool("pool-claude");
    assert.equal(estimated.source, "estimated");
    assert.equal(estimated.status, "available");
    assert.deepEqual(estimated.windows, [
      { id: "estimated-5h", kind: "session", label: "5h estimated", usedPercent: 60, remainingPercent: 40, unit: "percent" },
      { id: "estimated-7d", kind: "weekly", label: "7d estimated", usedPercent: 40, remainingPercent: 60, unit: "percent" },
    ]);

    const estHeadroom = quotaSnapshotHeadroom(estimated, clockMs);
    assert.equal(estHeadroom?.basis, "estimated");
    assert.equal(estHeadroom?.headroom, 0.4);
    assert.equal(estHeadroom?.near, false);
    assert.equal(providerHeadroom({ provider: "claude", limited: new Set(), events: [], usage: [], now: new Date(clockMs).toISOString(), quotaSnapshot: estimated }).basis, "estimated");

    const observedAt = clockMs + 5_000;
    clockMs = observedAt;
    assert.equal(service.ingestProviderObservation({ quotaPoolId: "pool-claude", source: "observed", windows: [{ id: "five_hour", kind: "session", label: "5h session", usedPercent: 25, remainingPercent: 75 }], nowMs: observedAt }), true);
    const keepObserved = await service.refreshPool("pool-claude");
    assert.equal(keepObserved.source, "observed");
    assert.equal(keepObserved.windows[0]?.usedPercent, 25);
    const obsHeadroom = quotaSnapshotHeadroom(keepObserved, observedAt);
    assert.equal(obsHeadroom?.basis, "observed");
    assert.equal(obsHeadroom?.headroom, 0.75);

    clockMs = observedAt + 120_000;
    seedUsage("sess-over", [{ messageId: "m-over", atMs: clockMs - 60_000, inputTokens: 1_200_000 }]);
    const staleFallback = await service.refreshPool("pool-claude");
    assert.equal(staleFallback.source, "estimated");
    assert.equal(staleFallback.status, "limited");
    assert.deepEqual(staleFallback.windows[0], { id: "estimated-5h", kind: "session", label: "5h estimated", usedPercent: 100, remainingPercent: 0, unit: "percent" });
    assert.equal(quotaSnapshotHeadroom(staleFallback, clockMs)?.basis, "limited");
    assert.equal(quotaSnapshotHeadroom(staleFallback, clockMs)?.headroom, 0);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
