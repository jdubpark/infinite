import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { spawn as ptySpawn } from "node-pty";
import { WebSocketServer, WebSocket } from "ws";
import { claimControl, startHost, waitFor } from "./helpers.js";
import { terminalConnection } from "../packages/host/src/client-transport.js";

const exec = promisify(execFile);
const RETRIES = 3;

async function rig(withCli = true, options: { disableDuplex?: boolean } = {}) {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `inf-resize-${randomUUID()}`);
  mkdirSync(scratch);
  const gate = join(scratch, "gate"), log = join(scratch, "drains.log");
  const host = await startHost({
    env: {
      NODE_OPTIONS: `--import=${pathToFileURL(resolve("tests/fixtures/terminal-drain.mjs")).href}`,
      INFINITE_TEST_TERMINAL_DRAIN_DELAY_MS: "1500",
      INFINITE_TEST_TERMINAL_DRAIN_GATE: gate,
      INFINITE_TEST_TERMINAL_DRAIN_LOG: log,
    },
  });
  const t0 = Date.now(), marks: string[] = [], notices: string[] = [];
  const sentResizes: { cols: number; rows: number; at: number }[] = [];
  const refusedAt: number[] = [];
  let holdNextRefusals = 0, heldRefusals: (() => void)[] = [];
  let holdStreamOn: ((frame: Record<string, unknown>) => boolean) | undefined;
  let holdingStream = false, heldStreamFrames: { frame: Record<string, unknown>; deliver: () => void }[] = [];
  let httpResizes = 0, httpResizePlan: number[] = [];
  let activeClientSocket: WebSocket | undefined;
  let syncSeq = 0;
  const relaySockets = new Set<WebSocket>();
  const proxy = createServer((req, res) => {
    if (req.method === "POST" && /^\/api\/sessions\/[^/]+\/resize$/.test(req.url ?? "")) {
      httpResizes++;
      if (httpResizePlan.length > 0) {
        const status = httpResizePlan.shift()!;
        req.resume();
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: status === 409 ? "control-lost" : "resize-refused", error: `Injected HTTP ${status}` }));
        return;
      }
    }
    const upstream = httpRequest(host.origin + req.url, { method: req.method, headers: { ...req.headers, host: new URL(host.origin).host } }, response => {
      response.on("error", () => res.destroy());
      if (options.disableDuplex && req.method === "GET" && req.url === "/api/me") {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { terminal?: Record<string, unknown> };
          if (parsed.terminal) parsed.terminal.duplex = false;
          const payload = Buffer.from(JSON.stringify(parsed));
          const { "transfer-encoding": _te, ...rest } = response.headers;
          res.writeHead(response.statusCode ?? 200, { ...rest, "content-length": String(payload.length) });
          res.end(payload);
        });
        return;
      }
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  const relay = new WebSocketServer({ noServer: true });
  proxy.on("upgrade", (req, socket, head) => relay.handleUpgrade(req, socket, head, client => {
    const upstream = new WebSocket(host.origin.replace("http:", "ws:") + req.url);
    activeClientSocket = client;
    relaySockets.add(client); relaySockets.add(upstream);
    const beforeOpen: Buffer[] = [];
    const sendUpstream = (raw: Buffer) => {
      try {
        const frame = JSON.parse(raw.toString("utf8")) as { op?: string; cols?: number; rows?: number };
        if (frame.op === "resize" && typeof frame.cols === "number" && typeof frame.rows === "number") {
          sentResizes.push({ cols: frame.cols, rows: frame.rows, at: Date.now() - t0 });
        }
      } catch {}
      if (upstream.readyState === WebSocket.OPEN) upstream.send(raw, { binary: false });
      else beforeOpen.push(raw);
    };
    client.on("message", data => sendUpstream(Buffer.from(data as Buffer)));
    upstream.on("open", () => { for (const data of beforeOpen.splice(0)) upstream.send(data, { binary: false }); });
    upstream.on("message", data => {
      const text = data.toString();
      const deliver = () => { if (client.readyState === WebSocket.OPEN) client.send(text, { binary: false }); };
      let frame: Record<string, unknown> | undefined;
      try { frame = JSON.parse(text) as Record<string, unknown>; } catch {}
      if (frame?.resizeRefusal) {
        refusedAt.push(Date.now() - t0);
        if (holdNextRefusals > 0) { holdNextRefusals--; heldRefusals.push(deliver); return; }
        deliver(); return;
      }
      if (frame && (holdingStream || holdStreamOn?.(frame))) {
        holdingStream = true;
        heldStreamFrames.push({ frame, deliver });
        return;
      }
      deliver();
    });
    upstream.on("close", code => { relaySockets.delete(upstream); if (client.readyState === WebSocket.OPEN) client.close(code === 1000 ? 1000 : 1011); });
    client.on("close", () => { if (activeClientSocket === client) activeClientSocket = undefined; relaySockets.delete(client); if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close(); });
    upstream.on("error", () => { if (client.readyState === WebSocket.OPEN) client.close(1011); });
    client.on("error", () => { if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) upstream.close(); });
  }));
  await new Promise<void>(resolveListen => proxy.listen(0, "127.0.0.1", resolveListen));
  const proxyOrigin = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const tokenFile = join(scratch, "owner.key"), clientFile = join(scratch, "client.json");
  writeFileSync(tokenFile, host.tokens.owner, { mode: 0o600 });
  const cli = ["--import", import.meta.resolve("tsx"), resolve("packages/host/src/cli.ts"), "--client-config", clientFile];
  await exec(process.execPath, [...cli, "pair", proxyOrigin, "--token-file", tokenFile]);
  const id = randomUUID();
  const created = await host.fetchApi("/sessions", "owner", { requestId: id, provider: "demo", projectId: "rehearsal", title: "Resize retry", prompt: "hello" });
  assert.equal(created.status, 201);
  const sid = created.body.id as string;
  const pty = withCli ? ptySpawn(process.execPath, [...cli, "resume", sid], { cols: 110, rows: 30, cwd: scratch, env: { ...process.env } }) : undefined;
  let output = "";
  const stripAnsi = (value: string) => value.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, "");
  let noticeTail = "";
  const outputListeners = new Set<() => void>();
  pty?.onData(text => {
    output += text;
    const chunks = (noticeTail + stripAnsi(text)).split(/\r?\n/);
    noticeTail = chunks.pop() ?? "";
    for (const line of chunks) {
      const trimmed = line.trim();
      if (trimmed.includes("[Infinite]")) notices.push(`${Date.now() - t0}ms ${trimmed}`);
    }
    for (const listener of outputListeners) listener();
  });
  const size = async () => (await host.fetchApi(`/sessions/${sid}`)).body.terminalSize as { cols: number; rows: number } | undefined;
  if (withCli) {
    await waitFor(() => Promise.resolve(output), text => text.includes("Live session connected") || text.includes("Interactive"), 30000);
    await waitFor(size, value => value?.cols === 110 && value.rows === 30, 30000);
  }
  const mark = (label: string) => { marks.push(`${Date.now() - t0}ms ${label}`); };
  const lines = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  const drains = () => lines().length;
  const pollUntil = async (fn: () => number, target: number, label: string, timeout = 20_000) => {
    const until = performance.now() + timeout;
    while (performance.now() < until) {
      const count = fn();
      if (count >= target) return count;
      await new Promise(resolvePoll => setTimeout(resolvePoll, 10));
    }
    throw new Error(`Expected at least ${target} ${label}; saw ${fn()}`);
  };
  const waitDrains = (target: number, timeout = 20_000) => pollUntil(drains, target, "drains", timeout);
  const waitRefusals = (target: number, timeout = 20_000) => pollUntil(() => refusedAt.length, target, "resize refusals", timeout);
  const waitHeldRefusals = (target: number, timeout = 20_000) => pollUntil(() => heldRefusals.length, target, "held resize refusals", timeout);
  const holdNextRefusal = (count = 1) => { mark(`hold next ${count} refusal(s)`); holdNextRefusals += count; };
  const releaseRefusals = () => { mark(`release ${heldRefusals.length} held refusal(s)`); for (const deliver of heldRefusals.splice(0)) deliver(); };
  const releaseRefusalsAndSync = async (timeout = 20_000) => {
    const marker = `[refusal-sync-${++syncSeq}]`;
    const from = output.length;
    releaseRefusals();
    if (activeClientSocket?.readyState !== WebSocket.OPEN) throw new Error("No active client WebSocket for refusal sync");
    activeClientSocket.send(JSON.stringify({ events: [{ type: "output", data: { text: marker } }] }), { binary: false });
    await new Promise<void>((resolveSync, rejectSync) => {
      const check = () => {
        if (!output.slice(from).includes(marker)) return;
        clearTimeout(timer); outputListeners.delete(check); resolveSync();
      };
      const timer = setTimeout(() => { outputListeners.delete(check); rejectSync(new Error(`Timed out waiting for ${marker}`)); }, timeout);
      outputListeners.add(check);
      check();
    });
    mark(`refusal synced ${marker}`);
  };
  const holdStreamWhen = (predicate: (frame: Record<string, unknown>) => boolean) => { mark("arm stream hold"); holdStreamOn = predicate; holdingStream = false; };
  const waitHeldStreamMatch = (predicate: (frame: Record<string, unknown>) => boolean, label: string, timeout = 20_000) =>
    pollUntil(() => heldStreamFrames.filter(item => predicate(item.frame)).length, 1, label, timeout);
  const releaseStreamFrames = () => { mark(`release ${heldStreamFrames.length} held stream frame(s)`); holdStreamOn = undefined; holdingStream = false; for (const item of heldStreamFrames.splice(0)) item.deliver(); };
  const pressUntil = async (key: string, done: string, busy = "Waiting for control acknowledgement", timeout = 20_000) => {
    let from = output.length;
    pty?.write(key);
    await waitFor(() => Promise.resolve(output.slice(from)), seen => {
      if (seen.includes(done)) return true;
      if (!seen.includes(busy)) return false;
      from = output.length;
      pty?.write(key);
      return false;
    }, timeout);
  };
  const report = async (error: unknown) => {
    const session = (await host.fetchApi(`/sessions/${sid}`).catch(() => undefined))?.body as Record<string, unknown> | undefined;
    const state = Object.fromEntries(Object.entries(session ?? {}).filter(([key]) => /status|terminalSize|control|lease|online|interactive/i.test(key)));
    const screen = stripAnsi(output).slice(-4096);
    const drained = lines().map((line, index) => `#${index + 1} ${Number(line.split(" ")[1]) - t0}ms drain`);
    const resizes = sentResizes.map((item, index) => `#${index + 1} ${item.at}ms ${item.cols}x${item.rows}`);
    process.stderr.write(`resize-retry diagnostics (${error instanceof Error ? error.message : String(error)})\nsteps:\n${marks.join("\n")}\nnotices:\n${notices.join("\n")}\nsent resizes:\n${resizes.join("\n")}\nrefusals: ${refusedAt.map(ms => `${ms}ms`).join(", ")}\ndrains:\n${drained.join("\n")}\nsession: ${JSON.stringify(state)}\nscreen tail:\n${screen}\n`);
  };
  const resize = (cols: number, rows: number) => { mark(`resize ${cols}x${rows} (drains=${drains()})`); pty?.resize(cols, rows); };
  const gateOn = () => { mark(`gate written (drains=${drains()})`); writeFileSync(gate, ""); };
  const gateOff = () => { mark(`gate removed (drains=${drains()})`); rmSync(gate, { force: true }); };
  return {
    host, sid, pty: pty!, size, gate, mark, report, resize, gateOn, gateOff, drains, waitDrains,
    waitRefusals, waitHeldRefusals, holdNextRefusal, releaseRefusals, releaseRefusalsAndSync, refusalCount: () => refusedAt.length,
    holdStreamWhen, waitHeldStreamMatch, releaseStreamFrames,
    resizesFor: (cols: number, rows: number) => sentResizes.filter(item => item.cols === cols && item.rows === rows).length,
    setHttpResizePlan: (statuses: number[]) => { httpResizePlan = [...statuses]; },
    httpResizeCount: () => httpResizes,
    pressUntil, output: () => output,
    stop: async () => {
      try { pty?.kill(); } catch {}
      for (const socket of relaySockets) socket.terminate();
      proxy.closeAllConnections();
      await new Promise<void>(resolveClose => proxy.close(() => resolveClose()));
      await host.stop();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}

test("after a refused resize the CLI reaches the session's size again without another window resize", { timeout: 90_000 }, async () => {
  const r = await rig();
  try {
    r.holdNextRefusal();
    r.gateOn();
    r.resize(90, 25);
    await r.waitHeldRefusals(1, 20_000);
    assert.deepEqual(await r.size(), { cols: 110, rows: 30 }, "the refused resize left the session at the old size");
    r.gateOff();
    r.releaseRefusals();
    await waitFor(r.size, value => value?.cols === 90 && value.rows === 25, 20_000);
    assert.ok(r.drains() >= 1);
  } catch (error) { await r.report(error); throw error; } finally { await r.stop(); }
});

test("a persistently refused resize is retried a bounded number of times and a newer resize supersedes the pending retry", { timeout: 90_000 }, async () => {
  const r = await rig();
  try {
    r.gateOn();
    r.resize(90, 25);
    await r.waitRefusals(1 + RETRIES, 40_000);
    await new Promise(resolveWait => setTimeout(resolveWait, 2500));
    assert.equal(r.drains(), 1 + RETRIES, "one send and three retries, then no more");
    assert.equal(r.resizesFor(90, 25), 1 + RETRIES, "one send and three retries sent by the CLI");
    assert.deepEqual(await r.size(), { cols: 110, rows: 30 });
    r.holdNextRefusal();
    r.resize(100, 28);
    await r.waitHeldRefusals(1, 20_000);
    r.gateOff();
    r.releaseRefusals();
    await waitFor(r.size, value => value?.cols === 100 && value.rows === 28, 20_000);
  } catch (error) { await r.report(error); throw error; } finally { await r.stop(); }
});

test("a refused resize arrives as a resizeRefusal frame on an open duplex stream and as a 503 over HTTP", { timeout: 60_000 }, async () => {
  const r = await rig(false);
  const abort = new AbortController();
  try {
    const connection = terminalConnection({ kind: "direct", origin: r.host.origin, token: r.host.tokens.owner }, r.sid, 0, abort.signal, { control: true });
    const frames: Record<string, unknown>[] = [];
    const reading = (async () => { try { for await (const page of connection.pages()) frames.push(page as Record<string, unknown>); } catch {} })();
    await waitFor(async () => frames.length, count => count > 0, 20_000);
    await connection.control("claim", true);
    r.gateOn();
    r.mark("resize 90x25");
    connection.resize(90, 25);
    const refused = await waitFor(async () => frames.find(frame => frame.resizeRefusal), Boolean, 20_000) as { resizeRefusal: { code: string; error: string } };
    assert.equal(refused.resizeRefusal.code, "resize-refused");
    assert.match(refused.resizeRefusal.error, /Terminal renderer is busy|Snapshot output queue is full/);
    assert.equal(frames.some(frame => frame.refusal), false, "a refused resize is not a control refusal");
    await connection.raw("still-open");
    const http = await claimControl(r.host, r.sid, "owner", { takeover: true });
    const response = await r.host.fetchApi(`/sessions/${r.sid}/resize`, "owner", { cols: 91, rows: 26 }, http.headers);
    assert.equal(response.status, 503);
    assert.equal(response.body.code, "resize-refused");
    abort.abort(); await reading;
  } catch (error) { await r.report(error); throw error; } finally { abort.abort(); await r.stop(); }
});

test("a newer resize cancels the pending retry of a refused one and restarts the bounded retries", { timeout: 120_000 }, async () => {
  const r = await rig();
  try {
    r.gateOn();
    r.resize(90, 25);
    await r.waitRefusals(2, 30_000);
    r.holdNextRefusal();
    await r.waitHeldRefusals(1, 30_000);
    await r.releaseRefusalsAndSync();
    r.resize(100, 28);
    await r.waitRefusals(7, 60_000);
    await new Promise(resolveWait => setTimeout(resolveWait, 2500));
    assert.equal(r.drains(), 7, "three drains before the newer resize, the newer send, then three retries: the stale retry did not fire");
    assert.equal(r.resizesFor(90, 25), 3, "the pending third retry of 90x25 was cancelled");
    assert.equal(r.resizesFor(100, 28), 4, "the newer resize sent once and retried three times");
    assert.deepEqual(await r.size(), { cols: 110, rows: 30 });
  } catch (error) { await r.report(error); throw error; } finally { await r.stop(); }
});

test("an armed resize retry paused by monitoring, control loss, or reconnect does not leak and syncs once control returns", { timeout: 120_000 }, async () => {
  const r = await rig();
  try {
    r.gateOn();
    r.resize(90, 25);
    await r.waitRefusals(2, 30_000);
    r.holdNextRefusal();
    await r.waitHeldRefusals(1, 30_000);
    await r.releaseRefusalsAndSync();
    const beforeMonitor = r.output().length;
    r.mark("enter monitoring while retry 3 armed");
    r.pty.write("\x07");
    await waitFor(() => Promise.resolve(r.output().slice(beforeMonitor)), text => text.includes("Monitoring."), 20_000);
    await new Promise(resolveWait => setTimeout(resolveWait, 1500));
    assert.equal(r.resizesFor(90, 25), 3, "monitoring cancelled the armed third retry");
    assert.equal(r.drains(), 3);
    assert.deepEqual(await r.size(), { cols: 110, rows: 30 });
    r.resize(96, 27);
    await new Promise(resolveWait => setTimeout(resolveWait, 300));
    assert.equal(r.resizesFor(96, 27), 0, "resizing while monitoring does not send without control");
    r.gateOff();
    r.mark("reacquire after monitoring");
    await r.pressUntil("\r", "Interactive. Ctrl+G");
    await waitFor(r.size, value => value?.cols === 96 && value.rows === 27, 20_000);

    const refusalsBeforeTakeover = r.refusalCount();
    r.holdNextRefusal();
    r.gateOn();
    r.resize(88, 24);
    await r.waitHeldRefusals(1, 20_000);
    const beforeControlLost = r.output().length;
    r.mark("other client takeover");
    await claimControl(r.host, r.sid, "owner", { takeover: true });
    r.releaseRefusals();
    await waitFor(() => Promise.resolve(r.output().slice(beforeControlLost)), text => text.includes("Control changed or expired"), 20_000);
    await new Promise(resolveWait => setTimeout(resolveWait, 1500));
    assert.ok(r.resizesFor(88, 24) <= 2, `control loss stopped further retries (sent ${r.resizesFor(88, 24)})`);
    assert.equal(r.refusalCount(), refusalsBeforeTakeover + 1);
    r.resize(94, 26);
    r.gateOff();
    r.mark("takeover back");
    await r.pressUntil("\x14", "Interactive. Ctrl+G");
    await waitFor(r.size, value => value?.cols === 94 && value.rows === 26, 20_000);

    const refusalsBeforeDisconnect = r.refusalCount();
    r.gateOn();
    r.resize(92, 25);
    await r.waitRefusals(refusalsBeforeDisconnect + 2, 30_000);
    r.holdNextRefusal();
    await r.waitHeldRefusals(1, 30_000);
    await r.releaseRefusalsAndSync();
    const beforeDisconnect = r.output().length;
    r.mark("stop api while retry 3 armed");
    await r.host.stopApi();
    await waitFor(() => Promise.resolve(r.output().slice(beforeDisconnect)), text => text.includes("Connection lost"), 20_000);
    await new Promise(resolveWait => setTimeout(resolveWait, 1500));
    assert.equal(r.resizesFor(92, 25), 3, "disconnect cancelled the armed third retry");
    r.resize(104, 29);
    r.gateOff();
    const beforeReconnect = r.output().length;
    r.mark("start api");
    await r.host.start();
    await waitFor(() => Promise.resolve(r.output().slice(beforeReconnect)), text => text.includes("Reconnected to the same session"), 30_000);
    assert.deepEqual(await r.size(), { cols: 94, rows: 26 }, "reconnecting stays in monitoring mode without resizing");
    r.holdNextRefusal();
    r.gateOn();
    r.mark("reacquire after reconnect");
    await r.pressUntil("\r", "Interactive. Ctrl+G");
    await r.waitHeldRefusals(1, 20_000);
    r.gateOff();
    r.releaseRefusals();
    await waitFor(r.size, value => value?.cols === 104 && value.rows === 29, 20_000);
  } catch (error) { await r.report(error); throw error; } finally { await r.stop(); }
});

test("a delayed lifecycle size event matching the local window does not cancel an active resize retry", { timeout: 90_000 }, async () => {
  const r = await rig();
  try {
    const hasLifecycleSize = (cols: number, rows: number) => (frame: Record<string, unknown>) =>
      Array.isArray(frame.events) && frame.events.some(event => {
        const data = (event as { type?: string; data?: { cols?: number; rows?: number } }).data;
        return (event as { type?: string }).type === "lifecycle" && data?.cols === cols && data?.rows === rows;
      });
    r.holdStreamWhen(hasLifecycleSize(100, 28));
    r.resize(100, 28);
    await waitFor(r.size, value => value?.cols === 100 && value.rows === 28, 20_000);
    await r.waitHeldStreamMatch(hasLifecycleSize(100, 28), "held 100x28 lifecycle frame", 20_000);
    r.resize(90, 25);
    await waitFor(r.size, value => value?.cols === 90 && value.rows === 25, 20_000);
    await r.waitHeldStreamMatch(hasLifecycleSize(90, 25), "held 90x25 lifecycle frame", 20_000);
    r.holdNextRefusal();
    r.gateOn();
    r.resize(100, 28);
    await r.waitHeldRefusals(1, 20_000);
    r.gateOff();
    await r.releaseRefusalsAndSync();
    r.releaseStreamFrames();
    await waitFor(r.size, value => value?.cols === 100 && value.rows === 28, 20_000);
  } catch (error) { await r.report(error); throw error; } finally { await r.stop(); }
});

test("the HTTP resize fallback retries transient 5xx failures within bounds and does not retry 409", { timeout: 90_000 }, async () => {
  const r = await rig(true, { disableDuplex: true });
  try {
    const beforeTransient = r.httpResizeCount();
    r.setHttpResizePlan([502, 504]);
    r.resize(95, 26);
    await waitFor(r.size, value => value?.cols === 95 && value.rows === 26, 20_000);
    assert.equal(r.httpResizeCount(), beforeTransient + 3, "502 and 504 were retried until the third send succeeded");

    const before409 = r.httpResizeCount();
    r.setHttpResizePlan([409, 409]);
    r.resize(85, 24);
    await waitFor(() => Promise.resolve(r.httpResizeCount()), count => count >= before409 + 1, 20_000);
    await new Promise(resolveWait => setTimeout(resolveWait, 2500));
    assert.equal(r.httpResizeCount(), before409 + 1, "409 control refusal is not retried over HTTP");
    assert.deepEqual(await r.size(), { cols: 95, rows: 26 });
  } catch (error) { await r.report(error); throw error; } finally { await r.stop(); }
});
