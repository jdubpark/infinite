import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import {
  encodeLine, helloSchema, hostFrameSchema, JsonLines, LINK_VERSION, pingSchema, versionError,
  type Hello, type HostFrame, type OutRecord, type RunnerFrame,
} from "./link-protocol.js";
import type { serveHooks } from "./runner-hooks.js";
import type { RunnerActions, RunnerStore } from "./runner-store.js";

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

export function serveLink(
  path: string,
  store: RunnerStore,
  hooks: Awaited<ReturnType<typeof serveHooks>>,
  actions: RunnerActions,
  silenceMs: number,
) {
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
      }
      if (error && socket.writable) {
        socket.end(encodeLine({ e: error }), () => socket.destroy());
      } else socket.destroy();
    }

    const send = (frame: RunnerFrame) => {
      if (current === attachment) socket.write(encodeLine(frame));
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
      current?.close();
      current = attachment;
      const pending = hooks.attach(send);
      socket.write(encodeLine({ hello: { v: LINK_VERSION, lastApplied: store.lastApplied, lastOut: store.lastOut, pending } }));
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
            const result = helloSchema.safeParse(value);
            if (!result.success) {
              error = result.error.issues.some(issue => issue.path.at(-1) === "v")
                ? versionError
                : malformed;
              break;
            }
            hello = result.data.hello;
            needsHello = false;
          } else if (value && typeof value === "object" && "p" in value) {
            const { p } = pingSchema.parse(value);
            socket.write(encodeLine({ q: p }));
          } else frames.push(hostFrameSchema.parse(value));
        }
      } catch { error = malformed; }
      if (error) rejecting = true;
      if (!hello && !frames.length && !error) return;
      void enqueue(async () => {
        if (closed) return;
        if (hello) welcome(hello);
        if (current === attachment) {
          if (frames.length) send({ ack: await store.accept(frames, actions, publish) });
        }
        if (error) close(error);
      });
    });
  });
  listen(server, path);
  return { publish, enqueue };
}

export function attach(path: string): void {
  const socket = createConnection(path);
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    process.stdin.destroy();
    socket.destroy();
    process.stdout.end();
  };
  socket.once("error", () => { process.exitCode = 1; stop(); });
  socket.once("close", stop);
  process.stdin.once("error", stop);
  process.stdin.once("close", stop);
  process.stdin.once("end", stop);
  process.stdout.once("error", stop);
  process.stdout.once("close", stop);
  socket.pipe(process.stdout, { end: false });
  process.stdin.pipe(socket, { end: false });
}
