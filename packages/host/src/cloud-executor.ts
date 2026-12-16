import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex, Readable, Writable } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { clearEgressEnvironment } from "./egress.js";
import { supervisorArgs } from "./group-supervisor.js";
import { NATIVE_MAX_BUFFERED, NATIVE_MAX_MESSAGE } from "./native-transport.js";

const STARTUP_TIMEOUT = 15000;
const STARTUP_ERROR = "The cloud executor did not become ready. No command was replayed.";

function endpoint(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let done = false;
    const buffers = ["", ""];
    const timer = setTimeout(() => finish(), STARTUP_TIMEOUT);
    const finish = (url?: string) => {
      if (done) return;
      done = true; clearTimeout(timer);
      child.off("error", failed); child.off("exit", failed);
      child.stdout?.off("data", stdout); child.stderr?.off("data", stderr);
      child.stdout?.resume(); child.stderr?.resume();
      if (url) resolve(url); else reject(new Error(STARTUP_ERROR));
    };
    const failed = () => finish();
    const read = (index: number, data: Buffer) => {
      buffers[index] = (buffers[index] + data.toString()).slice(-16384);
      const match = /(?:^|\s)ws:\/\/127\.0\.0\.1:(\d+)(?:\/)?(?=[\s"'])/.exec(buffers[index]);
      if (match && Number(match[1]) > 0 && Number(match[1]) <= 65535)
        finish(`ws://127.0.0.1:${match[1]}`);
    };
    const stdout = (data: Buffer) => read(0, data);
    const stderr = (data: Buffer) => read(1, data);
    child.on("error", failed); child.on("exit", failed);
    child.stdout?.on("data", stdout); child.stderr?.on("data", stderr);
    if (child.exitCode !== null || child.signalCode !== null) finish();
  });
}

export async function startCloudExecutor(options: { cwd: string; command?: string; commandArgs?: string[]; egress?: Record<string, string> }): Promise<{
  environment: { environmentId: string; url: string; token: string; cwd: string };
  exited: Promise<void>;
  close(): Promise<void>;
}> {
  let cwd: string;
  try {
    cwd = await realpath(options.cwd);
    if (!(await stat(cwd)).isDirectory()) throw new Error("Not a directory");
  } catch { throw new Error("The materialized cloud working directory is unavailable."); }
  const token = randomBytes(32).toString("hex");
  const env: NodeJS.ProcessEnv = { ...process.env };
  clearEgressEnvironment(env);
  Object.assign(env, options.egress ?? {});
  const child = spawn(process.execPath, supervisorArgs(options.command ?? "codex", [...(options.commandArgs ?? []), "exec-server",
    "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token",
    "--ws-token-sha256", createHash("sha256").update(token).digest("hex")], { cwd, env }), {
    cwd, env, stdio: ["pipe", "pipe", "pipe"],
  });
  let closed = false, closing: Promise<void> | undefined;
  const exited = new Promise<void>(resolve => child.once("close", () => { closed = true; resolve(); }));
  child.on("error", () => {});
  child.stdin.on("error", () => { child.kill("SIGTERM"); });
  const close = (): Promise<void> => closing ??= (async () => {
    if (closed) return;
    child.stdin.destroy(); child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 3500);
    try { await exited; } finally { clearTimeout(timer); }
  })();
  try {
    const url = await endpoint(child);
    return { environment: { environmentId: `infinite-cloud-${randomUUID()}`, url, token, cwd }, exited, close };
  } catch (error) { await close(); throw error; }
}

export interface StdioSession { stdin: Writable; stdout: Readable; stderr: Readable; exit: Promise<number>; kill(): void }
export interface RelayMessage { id?: string | number | null; method?: string; params?: unknown; result?: unknown; error?: unknown }
export interface RelayChannel { id: number; confined: boolean }
export class RelayRefusal extends Error {}
export class RelayLoss extends Error {}
export const RELAY_LOSS_REASONS = {
  closed: "The exec session closed while Codex tools were running.",
  output: "The exec session wrote invalid output.",
  open: "The exec session could not open.",
};
export interface StdioRelayOptions {
  open(signal: AbortSignal): Promise<StdioSession>;
  admit(message: RelayMessage, channel: RelayChannel): Promise<RelayMessage>;
  observe?(message: RelayMessage, channel: RelayChannel): void;
  maxChannels?: number;
}
export interface StdioRelay { url: string; token: string; lost: Promise<string>; lostReason(): string | undefined; fail(reason: string): void; close(): Promise<void> }

const RELAY_DEFAULT_CHANNELS = 16;
const RELAY_QUEUE_FRAMES = 128;
const RELAY_QUEUE_BYTES = 256 * 1024;
const RELAY_REASON_LIMIT = 200;
const RELAY_KILL_DELAY = 2000;
const RELAY_FLUSH_DELAY = 1000;
const RELAY_REFUSAL_CODE = -32000;

interface RelayState {
  info: RelayChannel;
  socket: WebSocket;
  controller: AbortController;
  queue: { message: RelayMessage; bytes: number }[];
  queuedBytes: number;
  inflight?: RelayMessage;
  session?: StdioSession;
  pumping: boolean;
  done: boolean;
  exited: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
}

function relayRefusal(message: RelayMessage, text: string): string | undefined {
  if (message.id === undefined || message.id === null) return undefined;
  return JSON.stringify({ id: message.id, error: { code: RELAY_REFUSAL_CODE, message: `This request was not executed. ${text}` } });
}

function relayFrame(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function relayObject(text: string): RelayMessage | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as RelayMessage : undefined;
  } catch { return undefined; }
}

function relayWrite(stdin: Writable, text: string): Promise<void> {
  return new Promise(resolve => {
    if (stdin.destroyed || stdin.writableEnded) return resolve();
    if (stdin.write(text)) return resolve();
    const done = () => {
      stdin.off("drain", done); stdin.off("close", done); stdin.off("error", done);
      resolve();
    };
    stdin.once("drain", done); stdin.once("close", done); stdin.once("error", done);
  });
}

function relayAuthorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  if (typeof header !== "string") return false;
  const expected = Buffer.from(`Bearer ${token}`), given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function relayReject(socket: Duplex, status: string): void {
  socket.on("error", () => {});
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export async function startStdioRelay(options: StdioRelayOptions): Promise<StdioRelay> {
  const maxChannels = options.maxChannels ?? RELAY_DEFAULT_CHANNELS;
  const token = randomBytes(32).toString("hex");
  const members = new Set<RelayState>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: NATIVE_MAX_MESSAGE, perMessageDeflate: false });
  const server = createServer((_request, response) => { response.writeHead(426, { Connection: "close" }); response.end(); });
  let nextChannel = 0, reason: string | undefined, shut = false, closing: Promise<void> | undefined;
  let resolveLost: (value: string) => void = () => {};
  const lost = new Promise<string>(resolve => { resolveLost = resolve; });

  const killSession = (state: RelayState) => {
    clearTimeout(state.killTimer); state.killTimer = undefined;
    try { state.session?.kill(); } catch { }
  };
  const forget = (state: RelayState) => {
    if (state.done && (!state.session || state.exited)) { clearTimeout(state.killTimer); members.delete(state); }
  };
  const retire = (state: RelayState) => {
    if (state.done) return;
    state.done = true;
    state.controller.abort();
    state.queue.length = 0; state.queuedBytes = 0;
    const session = state.session;
    if (session && !state.exited) {
      try { session.stdin.end(); } catch { }
      state.killTimer = setTimeout(() => killSession(state), RELAY_KILL_DELAY);
    }
    forget(state);
  };
  const endChannel = (state: RelayState, code: number) => {
    retire(state);
    try { state.socket.close(code); } catch { }
  };
  const reply = (state: RelayState, text: string | undefined) => {
    if (text !== undefined && state.socket.readyState === 1) state.socket.send(text, () => {});
  };

  const lose = (value: string) => {
    if (reason !== undefined || shut) return;
    reason = value.slice(0, RELAY_REASON_LIMIT) || RELAY_LOSS_REASONS.closed;
    const text = reason;
    resolveLost(text);
    for (const state of [...members]) {
      const pending = [...(state.inflight ? [state.inflight] : []), ...state.queue.map(item => item.message)];
      const open = !state.done;
      const socket = state.socket;
      state.inflight = undefined;
      retire(state);
      killSession(state);
      if (!open) continue;
      let waiting = 0;
      const terminate = () => { clearTimeout(timer); socket.terminate(); };
      const timer = setTimeout(terminate, RELAY_FLUSH_DELAY);
      for (const message of pending) {
        const frame = relayRefusal(message, text);
        if (frame === undefined || socket.readyState !== 1) continue;
        waiting++;
        socket.send(frame, () => { if (--waiting === 0) terminate(); });
      }
      if (waiting === 0) terminate();
    }
  };

  const pump = async (state: RelayState) => {
    if (state.pumping) return;
    state.pumping = true;
    try {
      while (!state.done && state.session && state.queue.length) {
        const message = state.queue.shift()!.message;
        state.inflight = message;
        let result: RelayMessage;
        try { result = await options.admit(message, state.info); } catch (error) {
          if (state.done) return;
          if (error instanceof RelayRefusal) {
            state.inflight = undefined;
            reply(state, relayRefusal(message, error.message));
            continue;
          }
          lose(error instanceof RelayLoss ? error.message : RELAY_LOSS_REASONS.closed);
          return;
        }
        if (state.done) return;
        state.inflight = undefined;
        await relayWrite(state.session.stdin, `${JSON.stringify(result)}\n`);
      }
    } finally { state.pumping = false; }
  };

  const attach = (state: RelayState, session: StdioSession) => {
    state.session = session;
    const { stdin, stdout, stderr } = session;
    stdin.on("error", () => {});
    stderr.on("error", () => {});
    stdout.on("error", () => {});
    stderr.on("data", () => {});
    session.exit.then(() => 0, () => 0).then(() => {
      state.exited = true;
      if (!state.done) lose(RELAY_LOSS_REASONS.closed);
      forget(state);
    });
    let chunks: Buffer[] = [], size = 0, paused = false;
    const line = (bytes: Buffer): boolean => {
      if (bytes.length > 0 && bytes[bytes.length - 1] === 13) bytes = bytes.subarray(0, bytes.length - 1);
      if (bytes.length === 0) return true;
      const text = bytes.toString("utf8");
      if (text.trim() === "") return true;
      const message = bytes.length > NATIVE_MAX_MESSAGE ? undefined : relayObject(text);
      if (!message) { lose(RELAY_LOSS_REASONS.output); return false; }
      try { options.observe?.(message, state.info); } catch { }
      if (state.socket.readyState !== 1) return true;
      state.socket.send(text, error => {
        if (error) { endChannel(state, 1011); return; }
        if (paused && state.socket.bufferedAmount <= NATIVE_MAX_BUFFERED) { paused = false; stdout.resume(); }
      });
      return true;
    };
    stdout.on("data", (data: Buffer | string) => {
      if (state.done) return;
      let chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      for (;;) {
        const end = chunk.indexOf(10);
        if (end < 0) break;
        chunks.push(chunk.subarray(0, end));
        const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        chunks = []; size = 0;
        if (!line(bytes) || state.done) return;
        chunk = chunk.subarray(end + 1);
      }
      if (chunk.length === 0) return;
      chunks.push(chunk); size += chunk.length;
      if (size > NATIVE_MAX_MESSAGE) { lose(RELAY_LOSS_REASONS.output); return; }
      if (!paused && state.socket.bufferedAmount > NATIVE_MAX_BUFFERED) { paused = true; stdout.pause(); }
    });
    void pump(state);
  };

  const connect = (socket: WebSocket, confined: boolean) => {
    const state: RelayState = {
      info: { id: ++nextChannel, confined }, socket, controller: new AbortController(),
      queue: [], queuedBytes: 0, pumping: false, done: false, exited: false,
    };
    members.add(state);
    socket.on("error", () => {});
    socket.on("close", () => retire(state));
    socket.on("message", (data: RawData, binary: boolean) => {
      if (state.done) return;
      const frame = relayFrame(data);
      const message = binary ? undefined : relayObject(frame.toString("utf8"));
      if (!message) { endChannel(state, 1007); return; }
      if (!state.session && (state.queue.length >= RELAY_QUEUE_FRAMES || state.queuedBytes + frame.length > RELAY_QUEUE_BYTES)) {
        endChannel(state, 1008);
        return;
      }
      state.queue.push({ message, bytes: frame.length });
      if (!state.session) state.queuedBytes += frame.length;
      void pump(state);
    });
    (async () => options.open(state.controller.signal))().then(session => {
      if (state.done) {
        state.session = session;
        session.exit.then(() => 0, () => 0).then(() => { state.exited = true; forget(state); });
        killSession(state);
        return;
      }
      attach(state, session);
    }, error => {
      if (state.done) return;
      lose(error instanceof RelayLoss ? error.message : RELAY_LOSS_REASONS.open);
    });
  };

  server.on("upgrade", (request, socket, head) => {
    if (request.headers.origin !== undefined) return relayReject(socket, "403 Forbidden");
    if (!relayAuthorized(request, token)) return relayReject(socket, "401 Unauthorized");
    const open = [...members].filter(state => !state.done).length;
    if (shut || reason !== undefined || open >= maxChannels) return relayReject(socket, "403 Forbidden");
    const confined = request.headers["x-infinite-confined-discovery"] === "1";
    wss.handleUpgrade(request, socket, head, client => connect(client, confined));
  });
  server.on("clientError", (_error, socket) => { socket.destroy(); });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  server.on("error", () => {});
  const port = (server.address() as AddressInfo).port;

  return {
    url: `ws://127.0.0.1:${port}`,
    token,
    lost,
    lostReason: () => reason,
    fail: value => lose(typeof value === "string" ? value : ""),
    close: () => closing ??= (async () => {
      shut = true;
      for (const state of [...members]) {
        const socket = state.socket;
        retire(state);
        killSession(state);
        socket.terminate();
        state.exited = true;
        forget(state);
      }
      wss.close();
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    })(),
  };
}
