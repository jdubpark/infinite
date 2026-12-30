import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import {
  encodeLine, helloV2Schema, helloV3Schema, hostFrameSchema, JsonLines, LEGACY_LINK_VERSION, LINK_VERSION,
  pingSchema, versionError, type Hello, type HostFrame, type OutRecord, type RunnerFrame, type Welcome,
} from "./link-protocol.js";
import type { serveHooks } from "./runner-hooks.js";
import { RunnerStore, type RunnerActions } from "./runner-store.js";

async function clearSocket(path: string) {
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (!previous) return;
  if (!previous.isSocket()) throw new Error("Expected a Sprite socket");
  const probe = createConnection(path);
  try {
    await once(probe, "connect");
    throw new Error("Sprite runner already active");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
  } finally { probe.destroy(); }
  const current = lstatSync(path);
  if (current.dev !== previous.dev || current.ino !== previous.ino) throw new Error("Sprite socket changed");
  unlinkSync(path);
}

function listen(server: ReturnType<typeof createServer>, path: string) {
  const mask = process.umask(0o077);
  try { server.listen(path, () => chmodSync(path, 0o600)); }
  finally { process.umask(mask); }
}

export async function claimRunner(dir: string) {
  const path = join(dir, "attach.sock");
  const lockPath = join(dir, "lock.sock");
  await clearSocket(lockPath);
  const lock = createServer(socket => socket.destroy());
  listen(lock, lockPath);
  await once(lock, "listening");
  await clearSocket(path);
  return path;
}

interface Attachment {
  close(): void;
  live(record: OutRecord): void;
}

interface Rejection {
  code: string;
  message: string;
}

const malformed = { code: "frame", message: "Invalid Sprite link frame" };

export function projectRecordForVersion(record: OutRecord, version: 2 | 3): OutRecord {
  if (version === LINK_VERSION) return record;
  if (record.k === "started") {
    const { attempt: _attempt, ...legacy } = record;
    return legacy;
  }
  if (record.k === "x") {
    const { watchdog: _watchdog, ...rest } = record;
    if (rest.failed === "watchdog") {
      return {
        k: "x",
        n: rest.n,
        t: rest.t,
        code: null,
        signal: null,
        lost: false,
        tailComplete: false,
        drain: "skipped",
        failed: "start",
        error: rest.error ?? "Guest watchdog expired",
      };
    }
    return rest;
  }
  return record;
}

function parseIncomingHello(value: unknown): { ok: true; hello: Hello["hello"] } | { ok: false; error: Rejection } {
  const v3 = helloV3Schema.safeParse(value);
  if (v3.success) return { ok: true, hello: v3.data.hello };
  const v2 = helloV2Schema.safeParse(value);
  if (v2.success) return { ok: true, hello: v2.data.hello };
  const rawHello = value && typeof value === "object" && "hello" in value
    ? (value as { hello?: unknown }).hello
    : undefined;
  const rawVersion = rawHello && typeof rawHello === "object" && "v" in rawHello
    ? (rawHello as { v?: unknown }).v
    : undefined;
  if (rawVersion !== LINK_VERSION && rawVersion !== LEGACY_LINK_VERSION) {
    return { ok: false, error: versionError };
  }
  return { ok: false, error: malformed };
}

function buildWelcome(hello: Hello["hello"], store: RunnerStore, pending: ReturnType<Awaited<ReturnType<typeof serveHooks>>["attach"]>): Welcome {
  if (hello.v === LINK_VERSION) {
    const status = store.watchdogStatus;
    return {
      hello: {
        v: LINK_VERSION,
        lastApplied: store.lastApplied,
        lastOut: store.lastOut,
        pending,
        caps: ["watchdog"],
        guestBoot: store.guestBoot,
        attempt: store.attempt,
        ...(status ? { watchdog: status } : {}),
      },
    };
  }
  return {
    hello: {
      v: LEGACY_LINK_VERSION,
      lastApplied: store.lastApplied,
      lastOut: store.lastOut,
      pending,
    },
  };
}

export interface ServeLinkOptions {
  onAttach?: (version: 2 | 3) => void;
  onDetach?: () => void;
  tracer?: ConformanceTracer;
  spriteName?: string;
  sessionId?: string;
  runId?: string;
  memberId?: string;
}

export function serveLink(
  path: string,
  store: RunnerStore,
  hooks: Awaited<ReturnType<typeof serveHooks>>,
  actions: RunnerActions,
  silenceMs: number,
  options: ServeLinkOptions = {},
) {
  const tracer = options.tracer ?? NOOP_TRACER;
  let current: Attachment | undefined;
  let queue = Promise.resolve();
  const publish = (record: OutRecord) => current?.live(record);
  function enqueue(work: () => Promise<void>) {
    queue = queue.then(work).catch(() => {
      console.error("Sprite runner command failed");
      process.exit(1);
    });
    return queue;
  }

  const server = createServer(socket => {
    const lines = new JsonLines();
    let replay: Generator<OutRecord> | undefined;
    let needsHello = true;
    let negotiatedVersion: 2 | 3 = LEGACY_LINK_VERSION;
    let closed = false;
    let rejecting = false;
    const idle = setTimeout(() => close(), silenceMs);

    function close(error?: Rejection) {
      if (closed) return;
      closed = true;
      clearTimeout(idle);
      if (current === attachment) {
        current = undefined;
        hooks.detach();
        options.onDetach?.();
      }
      if (error && socket.writable) {
        socket.end(encodeLine({ e: error }), () => socket.destroy());
      } else socket.destroy();
    }

    const send = (frame: RunnerFrame) => {
      if (current !== attachment) return;
      if ("k" in frame && (frame.k === "started" || frame.k === "o" || frame.k === "x")) {
        socket.write(encodeLine(projectRecordForVersion(frame, negotiatedVersion)));
        return;
      }
      if ("wda" in frame && negotiatedVersion !== LINK_VERSION) return;
      socket.write(encodeLine(frame));
    };
    const pump = () => {
      while (current === attachment && replay && !socket.writableNeedDrain) {
        const next = replay.next();
        if (next.done) replay = undefined;
        else send(next.value);
      }
    };
    const attachment: Attachment = {
      close,
      live(record) {
        if (replay) return;
        if (socket.writableNeedDrain) replay = store.after(record.n - 1);
        else send(record);
      },
    };
    function welcome(hello: Hello["hello"]) {
      if (hello.outFrom > store.lastOut || hello.inNext > store.lastApplied + 1) {
        return close({ code: "cursor", message: "Sprite cursor ahead of runner" });
      }
      if (!store.acceptEpoch(hello.epoch, hello.instance)) {
        return close({ code: "epoch", message: "Stale Sprite client epoch" });
      }
      negotiatedVersion = hello.v;
      current?.close();
      current = attachment;
      const pending = hooks.attach(send);
      socket.write(encodeLine(buildWelcome(hello, store, pending)));
      if (tracer.enabled) {
        tracer.record("sprite-substrate", options.spriteName ?? "sprite", "watchdog.negotiated", {
          spriteName: options.spriteName ?? "sprite",
          sessionId: options.sessionId ?? "session",
          runId: options.runId ?? "run",
          memberId: options.memberId ?? "member",
          protocolVersion: hello.v,
          caps: hello.v === LINK_VERSION ? "watchdog" : "none",
          attempt: store.attempt,
          guestBoot: store.guestBoot,
          epoch: hello.epoch,
          instance: hello.instance,
        });
      }
      options.onAttach?.(hello.v);
      replay = store.after(hello.outFrom);
      pump();
    }

    socket.on("drain", pump);
    socket.on("error", () => close());
    socket.on("close", () => close());
    socket.on("end", () => {
      try { lines.finish(); } catch { return close(malformed); }
      close();
    });
    socket.on("data", (chunk: Buffer) => {
      if (closed || rejecting) return;
      idle.refresh();
      let hello: Hello["hello"] | undefined;
      let error: Rejection | undefined;
      const frames: HostFrame[] = [];
      try {
        for (const value of lines.push(chunk)) {
          if (needsHello) {
            const parsed = parseIncomingHello(value);
            if (!parsed.ok) {
              error = parsed.error;
              break;
            }
            hello = parsed.hello;
            negotiatedVersion = hello.v;
            needsHello = false;
          } else if (value && typeof value === "object" && "p" in value) {
            const { p } = pingSchema.parse(value);
            socket.write(encodeLine({ q: p }));
          } else {
            const parsedFrame = hostFrameSchema.parse(value);
            if (parsedFrame.k === "wd" && negotiatedVersion !== LINK_VERSION) {
              error = malformed;
              break;
            }
            frames.push(parsedFrame);
          }
        }
      } catch { error = malformed; }
      if (error) rejecting = true;
      if (!hello && !frames.length && !error) return;
      void enqueue(async () => {
        if (closed) return;
        if (hello) welcome(hello);
        if (current === attachment) {
          if (frames.length) {
            const ack = await store.accept(frames, actions, publish, frame => send(frame));
            send({ ack });
          }
        }
        if (error) close(error);
      });
    });
  });
  listen(server, path);
  return {
    publish,
    enqueue,
    isAttached: () => current !== undefined,
    close: () => { current?.close(); server.close(); },
  };
}

function lockSocketActive(lockPath: string): Promise<boolean> {
  const info = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!info || !info.isSocket()) return Promise.resolve(false);
  return new Promise(resolve => {
    const probe = createConnection(lockPath);
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => { probe.destroy(); resolve(false); });
  });
}

export function serveExpiredReplayOn(
  dir: string,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  onClose?: () => void,
): boolean {
  let store: RunnerStore;
  try {
    store = new RunnerStore(dir, { readOnly: true });
  } catch {
    return false;
  }
  if (store.expiredAttempt < store.attempt || store.latestRecord?.k !== "x") {
    store.close();
    return false;
  }
  const lines = new JsonLines();
  let welcomed = false;
  let version: 2 | 3 = LEGACY_LINK_VERSION;
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    store.close();
    output.end();
    onClose?.();
  };
  input.on("data", (chunk: Buffer) => {
    if (closed) return;
    try {
      for (const value of lines.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) {
        if (!welcomed) {
          const parsed = parseIncomingHello(value);
          if (!parsed.ok) {
            output.write(encodeLine({ e: parsed.error }));
            return finish();
          }
          const hello = parsed.hello;
          if (hello.outFrom > store.lastOut || hello.inNext > store.lastApplied + 1) {
            output.write(encodeLine({ e: { code: "cursor", message: "Sprite cursor ahead of runner" } }));
            return finish();
          }
          if (!store.acceptEpoch(hello.epoch, hello.instance)) {
            output.write(encodeLine({ e: { code: "epoch", message: "Stale Sprite client epoch" } }));
            return finish();
          }
          welcomed = true;
          version = hello.v;
          output.write(encodeLine(buildWelcome(hello, store, [])));
          for (const record of store.after(hello.outFrom)) {
            output.write(encodeLine(projectRecordForVersion(record, version)));
          }
          return finish();
        }
        if (value && typeof value === "object" && "p" in value) {
          const { p } = pingSchema.parse(value);
          output.write(encodeLine({ q: p }));
          continue;
        }
        const frame = hostFrameSchema.parse(value);
        if (frame.k === "wd" && version === LINK_VERSION) {
          output.write(encodeLine({
            wda: {
              grantSeq: frame.grantSeq,
              attempt: store.attempt,
              guestBoot: store.guestBoot,
              accepted: false,
              reason: "expired",
            },
          }));
        }
        output.write(encodeLine({ e: { code: "expired", message: "Sprite watchdog expired" } }));
        return finish();
      }
    } catch {
      output.write(encodeLine({ e: malformed }));
      finish();
    }
  });
  input.once("end", finish);
  input.once("close", finish);
  input.once("error", finish);
  output.once("error", finish);
  return true;
}

export function attach(path: string): void {
  const socket = createConnection(path);
  let connected = false;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    process.stdin.destroy();
    socket.destroy();
    process.stdout.end();
  };
  socket.once("connect", () => {
    connected = true;
    socket.pipe(process.stdout, { end: false });
    process.stdin.pipe(socket, { end: false });
  });
  socket.once("error", (error: NodeJS.ErrnoException) => {
    if (!connected && (error.code === "ECONNREFUSED" || error.code === "ENOENT")) {
      const dir = dirname(path);
      void lockSocketActive(join(dir, "lock.sock")).then(active => {
        if (active || !serveExpiredReplayOn(dir, process.stdin, process.stdout, () => process.stdin.destroy())) {
          process.exitCode = 1;
          stop();
        }
      });
      return;
    }
    process.exitCode = 1;
    stop();
  });
  socket.once("close", () => {
    if (connected) stop();
  });
  process.stdin.once("error", stop);
  process.stdin.once("close", stop);
  process.stdin.once("end", stop);
  process.stdout.once("error", stop);
  process.stdout.once("close", stop);
}
