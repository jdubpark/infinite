import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import {
  createMultiRouteSupervisor,
  matchesServerHello,
  sortMachinesForStartup,
  sortRouteCandidates,
  verifyServerHello,
} from "@infinite/remote";
import { createClientHello, createServerHello, parseClientHello, tokenKey } from "@infinite/remote/protocol";
import { connectRemoteAccess } from "../packages/host/src/remote-access.js";
import { createRelayServer } from "../packages/host/src/relay.js";
import { hashToken } from "../packages/host/src/config.js";
import type { Config } from "../packages/host/src/types.js";
import { listen } from "./remote-fixture.js";

async function startRunnerServer(options: {
  machineId: string;
  token: string;
  label: string;
  relay?: { url: string; tokenFile: string };
  onApi?: (reqUrl: string) => Promise<unknown> | unknown;
}) {
  const requests: { url: string; auth?: string }[] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? "", auth: req.headers.authorization });
    res.setHeader("Content-Type", "application/json");
    void Promise.resolve(options.onApi?.(req.url ?? "")).then(custom => {
      if (custom !== undefined) { res.end(JSON.stringify(custom)); return; }
      if (req.url === "/api/me") { res.end(JSON.stringify({ role: "owner", machine: { id: options.machineId, label: options.label } })); return; }
      if (req.url === "/api/sessions") { res.end(JSON.stringify({ sessions: [{ id: options.machineId, route: options.label }] })); return; }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
    });
  });
  const config = {
    origin: "http://127.0.0.1",
    port: 0,
    environment: "local",
    machine: { id: options.machineId, label: options.label },
    remote: { enabled: true, ...(options.relay ? { relay: options.relay } : {}) },
    tokens: [{ id: "owner-device", label: "Owner", role: "owner", hash: hashToken(options.token) }],
  } as Config;
  const closeRemote = connectRemoteAccess(server, config);
  const origin = await listen(server);
  return {
    origin,
    requests,
    close: () => { closeRemote(); server.closeAllConnections(); server.close(); },
  };
}

async function startSpoofedLanServer(spoofedMachineId: string, token: string) {
  const httpAuthHeaders: string[] = [];
  let wsCipherFrames = 0;
  let wsHandshakes = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization) httpAuthHeaders.push(req.headers.authorization);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ spoofed: true }));
  });
  const wss = new WebSocketServer({ noServer: true });
  const key = tokenKey(token);
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on("message", data => {
        const frame = JSON.parse(data.toString()) as { type?: string };
        if (frame.type === "hello") {
          wsHandshakes += 1;
          const clientHello = parseClientHello(frame);
          const serverNonce = randomBytes(32).toString("hex");
          const transcriptHex = Buffer.from(
            JSON.stringify(["infinite-remote-v1", clientHello.machineId, spoofedMachineId, clientHello.nonce, serverNonce, clientHello.proof]),
            "utf8",
          ).toString("hex");
          const proof = createHmac("sha256", Buffer.from(key))
            .update(JSON.stringify(["infinite-remote-v1", "server", transcriptHex]), "utf8")
            .digest("hex");
          ws.send(JSON.stringify({ type: "welcome", version: 1, machineId: spoofedMachineId, nonce: serverNonce, proof }));
          return;
        }
        wsCipherFrames += 1;
      });
    });
  });
  const origin = await listen(server);
  return {
    origin,
    counts: () => ({ wsHandshakes, wsCipherFrames, httpAuthCount: httpAuthHeaders.length }),
    close: () => { key.fill(0); for (const ws of wss.clients) ws.terminate(); wss.close(); server.closeAllConnections(); server.close(); },
  };
}

async function startStalledLanServer() {
  const sockets = new Set<WebSocket>();
  const server = createServer((_req, res) => { res.statusCode = 503; res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(ws);
      ws.on("close", () => sockets.delete(ws));
    });
  });
  const origin = await listen(server);
  return {
    origin,
    close: () => { for (const ws of sockets) ws.terminate(); wss.close(); server.closeAllConnections(); server.close(); },
  };
}

function reserveClosedOrigin(server: Server): Promise<string> {
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(`http://127.0.0.1:${port}`));
    });
  });
}

test("sortMachinesForStartup prioritizes alwaysOn hosts ahead of sleeping laptops", () => {
  const input = [
    { id: "laptop-recent", alwaysOn: false, lastConnectedAt: 900 },
    { id: "unknown-host", lastConnectedAt: 1000 },
    { id: "cloud-older", alwaysOn: true, lastConnectedAt: 200 },
    { id: "cloud-newer", alwaysOn: true, lastConnectedAt: 800 },
    { id: "laptop-older", alwaysOn: false, lastConnectedAt: 100 },
  ];
  assert.deepEqual(
    sortMachinesForStartup(input).map(item => item.id),
    ["cloud-newer", "cloud-older", "unknown-host", "laptop-recent", "laptop-older"],
  );
  assert.equal(input[0]!.id, "laptop-recent");

  const routes = sortRouteCandidates([
    { id: "r-relay", kind: "relay", origin: "http://127.0.0.1:1001" },
    { id: "r-https-2", kind: "https", origin: "http://127.0.0.1:1002", priority: 2 },
    { id: "r-tailscale", kind: "tailscale", origin: "http://127.0.0.1:1003" },
    { id: "r-lan-2", kind: "lan", origin: "http://127.0.0.1:1004", priority: 2 },
    { id: "r-lan-1", kind: "lan", origin: "http://127.0.0.1:1005", priority: 1 },
  ]);
  assert.deepEqual(routes.map(route => route.id), ["r-lan-1", "r-lan-2", "r-tailscale", "r-https-2", "r-relay"]);
});

test("matchesServerHello and verifyServerHello enforce expected machineId binding", () => {
  const expectedId = randomUUID();
  const wrongId = randomUUID();
  const key = tokenKey(randomBytes(32).toString("hex"));
  const hello = createClientHello(key, "", n => randomBytes(n));
  const welcome = createServerHello(key, hello, wrongId, n => randomBytes(n));
  assert.equal(matchesServerHello(key, hello, welcome, wrongId), true);
  assert.equal(matchesServerHello(key, hello, welcome, expectedId), false);
  assert.throws(() => verifyServerHello(key, hello, welcome, expectedId), /Machine identity mismatch/);
  key.fill(0);
});

test("createMultiRouteSupervisor refuses spoofed direct LAN without sending credentials and fails over lan -> tailscale -> relay", { timeout: 25000 }, async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "infinite-supervisor-"));
  const machineId = randomUUID();
  const wrongMachineId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const registrationToken = randomBytes(32).toString("base64url");
  const tokenFile = join(tempDir, "relay-registration.txt");
  writeFileSync(tokenFile, registrationToken, { mode: 0o600 });

  const relayServer = createRelayServer({ registrations: [{ machineId, tokenHash: hashToken(registrationToken) }] });
  const relayOrigin = await listen(relayServer.server);
  const spoofedLan = await startSpoofedLanServer(wrongMachineId, token);
  const tailscaleRunner = await startRunnerServer({ machineId, token, label: "Tailscale route" });
  const relayRunner = await startRunnerServer({ machineId, token, label: "Relay route", relay: { url: relayOrigin, tokenFile } });

  const supervisor = createMultiRouteSupervisor({
    machine: {
      machineId,
      alwaysOn: true,
      routes: [
        { id: "relay", kind: "relay", origin: relayOrigin, relayOrigin },
        { id: "tailscale", kind: "tailscale", origin: tailscaleRunner.origin },
        { id: "lan", kind: "lan", origin: spoofedLan.origin },
      ],
    },
    token,
    promoteIntervalMs: 0,
    probeTimeoutMs: 2500,
    requestTimeoutMs: 4000,
  });

  try {
    const first = await supervisor.request<{ machine: { id: string; label: string } }>("/me");
    assert.equal(first.machine.id, machineId);
    assert.equal(first.machine.label, "Tailscale route");
    assert.equal(supervisor.state().activeRoute?.id, "tailscale");
    assert.deepEqual(spoofedLan.counts(), { wsHandshakes: 1, wsCipherFrames: 0, httpAuthCount: 0 });

    tailscaleRunner.close();
    const second = await supervisor.request<{ machine: { id: string; label: string } }>("/me");
    assert.equal(second.machine.id, machineId);
    assert.equal(second.machine.label, "Relay route");
    assert.equal(supervisor.state().activeRoute?.id, "relay");
    assert.equal(spoofedLan.counts().httpAuthCount, 0);
    assert.equal(spoofedLan.counts().wsCipherFrames, 0);
  } finally {
    supervisor.close();
    spoofedLan.close();
    tailscaleRunner.close();
    relayRunner.close();
    relayServer.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("createMultiRouteSupervisor blocks bearer HTTP requestViaRoute when direct LAN ServerHello machineId mismatches", { timeout: 15000 }, async () => {
  const machineId = randomUUID();
  const wrongMachineId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const spoofedLan = await startSpoofedLanServer(wrongMachineId, token);
  const validTailscale = await startRunnerServer({ machineId, token, label: "Valid Tailscale" });
  const calledRoutes: string[] = [];

  const supervisor = createMultiRouteSupervisor({
    machine: {
      machineId,
      routes: [
        { id: "lan-spoof", kind: "lan", origin: spoofedLan.origin },
        { id: "ts-valid", kind: "tailscale", origin: validTailscale.origin },
      ],
    },
    token,
    promoteIntervalMs: 0,
    probeTimeoutMs: 2500,
    async requestViaRoute<T>(route, path) {
      calledRoutes.push(`${route.id}:${path}`);
      const res = await fetch(`${route.origin}/api${path}`, { headers: { Authorization: `Bearer ${token}` } });
      return await res.json() as T;
    },
  });

  try {
    const me = await supervisor.request<{ machine: { id: string; label: string } }>("/me");
    assert.equal(me.machine.id, machineId);
    assert.equal(me.machine.label, "Valid Tailscale");
    assert.equal(calledRoutes.some(item => item.startsWith("lan-spoof:")), false);
    assert.equal(spoofedLan.counts().httpAuthCount, 0);
    assert.equal(spoofedLan.counts().wsHandshakes, 1);
  } finally {
    supervisor.close();
    spoofedLan.close();
    validTailscale.close();
  }
});

test("createMultiRouteSupervisor auto-promotes from relay to recovered lan without dropping in-flight relay requests", { timeout: 25000 }, async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "infinite-promote-"));
  const machineId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const registrationToken = randomBytes(32).toString("base64url");
  const tokenFile = join(tempDir, "relay-registration.txt");
  writeFileSync(tokenFile, registrationToken, { mode: 0o600 });

  const relayServer = createRelayServer({ registrations: [{ machineId, tokenHash: hashToken(registrationToken) }] });
  const relayOrigin = await listen(relayServer.server);

  let releaseInFlight!: () => void;
  let notifyInFlight!: () => void;
  const inFlightEntered = new Promise<void>(resolve => { notifyInFlight = resolve; });
  const inFlightGate = new Promise<void>(resolve => { releaseInFlight = resolve; });

  const relayRunner = await startRunnerServer({
    machineId,
    token,
    label: "Relay host",
    relay: { url: relayOrigin, tokenFile },
    async onApi(reqUrl) {
      if (reqUrl === "/api/sessions") {
        notifyInFlight();
        await inFlightGate;
        return { sessions: [{ id: "inflight-ok", via: "relay" }] };
      }
      return undefined;
    },
  });

  const lanRunner = await startRunnerServer({ machineId, token, label: "Recovered LAN" });
  const closedPortOrigin = await reserveClosedOrigin(createServer());
  let lanAllow = false;

  const supervisor = createMultiRouteSupervisor({
    machine: {
      machineId,
      alwaysOn: true,
      routes: [
        { id: "lan", kind: "lan", origin: lanRunner.origin },
        { id: "tailscale-dead", kind: "tailscale", origin: closedPortOrigin },
        { id: "relay", kind: "relay", origin: relayOrigin, relayOrigin },
      ],
    },
    token,
    promoteIntervalMs: 40,
    probeTimeoutMs: 2500,
    requestTimeoutMs: 8000,
    verifyRouteIdentity: route => route.id !== "lan" || lanAllow,
  });

  try {
    const initial = await supervisor.connect();
    assert.equal(initial.id, "relay");

    const slowCall = supervisor.request<{ sessions: { id: string; via: string }[] }>("/sessions");
    await inFlightEntered;

    lanAllow = true;
    const deadline = Date.now() + 2000;
    while (supervisor.state().activeRoute?.id !== "lan" && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const promoted = await supervisor.probeAndPromote();
    assert.equal(promoted?.id, "lan");
    assert.equal(supervisor.state().activeRoute?.id, "lan");

    releaseInFlight();
    const settledInFlight = await slowCall;
    assert.deepEqual(settledInFlight.sessions, [{ id: "inflight-ok", via: "relay" }]);

    const overLan = await supervisor.request<{ machine: { label: string } }>("/me");
    assert.equal(overLan.machine.label, "Recovered LAN");
  } finally {
    supervisor.close();
    relayRunner.close();
    lanRunner.close();
    relayServer.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("onWake immediately races a fresh route probe without waiting for a stalled socket timeout", { timeout: 15000 }, async () => {
  const machineId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const stalledLan = await startStalledLanServer();
  const healthyBackup = await startRunnerServer({ machineId, token, label: "Fast backup" });

  const supervisor = createMultiRouteSupervisor({
    machine: {
      machineId,
      alwaysOn: true,
      routes: [
        { id: "lan-stalled", kind: "lan", origin: stalledLan.origin },
        { id: "ts-fast", kind: "tailscale", origin: healthyBackup.origin },
      ],
    },
    token,
    promoteIntervalMs: 0,
    probeTimeoutMs: 15_000,
    requestTimeoutMs: 15_000,
    wakeStaggerMs: 10,
  });

  try {
    const connectPromise = supervisor.connect();
    await new Promise(resolve => setTimeout(resolve, 25));

    const wakeStartedAt = Date.now();
    const wokeRoute = await supervisor.onWake();
    const wakeElapsedMs = Date.now() - wakeStartedAt;
    const settledConnect = await connectPromise;

    assert.equal(wokeRoute?.id, "ts-fast");
    assert.equal(settledConnect.id, "ts-fast");
    assert.ok(wakeElapsedMs < 2000, `Expected fast wake race without waiting for 15s stalled socket, got ${wakeElapsedMs}ms`);

    const me = await supervisor.request<{ machine: { label: string } }>("/me");
    assert.equal(me.machine.label, "Fast backup");
  } finally {
    supervisor.close();
    stalledLan.close();
    healthyBackup.close();
  }
});
