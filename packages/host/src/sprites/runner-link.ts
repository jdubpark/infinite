import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import {
  encodeLine, helloSchema, hostFrameSchema, JsonLines, type HostFrame, type OutRecord, type RunnerFrame,
} from "./link-protocol.js";
import type { serveHooks } from "./runner-hooks.js";
import type { RunnerStore } from "./runner-store.js";

export async function claimRunner(dir: string) {
  const path = join(dir, "attach.sock");
  if (process.platform === "linux") {
    const key = createHash("sha256").update(realpathSync(dir)).digest("hex");
    const lock = createServer(socket => socket.destroy());
    lock.listen("\0infinite-sprite-" + key);
    await once(lock, "listening");
  }
  try {
    if (!lstatSync(path).isSocket()) throw new Error("Expected a Sprite socket");
    if (process.platform !== "linux") {
      const probe = createConnection(path);
      try {
        await once(probe, "connect");
        throw new Error("Sprite runner already active");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
      } finally { probe.destroy(); }
    }
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return path;
}

export function serveLink(path: string, store: RunnerStore, hooks: Awaited<ReturnType<typeof serveHooks>>, apply: (frame: HostFrame) => void) {
  let current: Socket | undefined;
  let live: ((record: OutRecord) => void) | undefined;

  function disconnect(socket: Socket) {
    if (current !== socket) return;
    current = undefined;
    live = undefined;
    hooks.detach();
    socket.destroy();
  }

  const server = createServer(socket => {
    if (current) disconnect(current);
    current = socket;
    const lines = new JsonLines();
    let replay: Generator<OutRecord> | undefined;
    let ready = false;

    const send = (frame: RunnerFrame) => {
      if (current === socket) socket.write(encodeLine(frame));
    };
    const pump = () => {
      while (current === socket && replay && !socket.writableNeedDrain) {
        const next = replay.next();
        if (next.done) replay = undefined;
        else send(next.value);
      }
    };
    const start = (value: unknown) => {
      const { hello } = helloSchema.parse(value);
      if (hello.outFrom > store.lastOut) throw new Error("Sprite log cursor ahead of runner");
      if (hello.inNext > store.lastApplied + 1) throw new Error("Sprite input cursor ahead of runner");
      const pending = hooks.attach(send);
      socket.write(encodeLine({ hello: { lastApplied: store.lastApplied, pending } }));
      ready = true;
      replay = store.after(hello.outFrom);
      pump();
      live = record => {
        if (replay) return;
        if (socket.writableNeedDrain) replay = store.after(record.n - 1);
        else send(record);
      };
    };

    socket.on("drain", pump);
    socket.on("error", () => disconnect(socket));
    socket.on("close", () => disconnect(socket));
    socket.on("end", () => disconnect(socket));
    socket.on("data", (chunk: Buffer) => {
      if (current !== socket) return;
      const incoming = lines.push(chunk);
      while (current === socket) {
        let frame: HostFrame;
        try {
          const next = incoming.next();
          if (next.done) return;
          if (!ready) {
            start(next.value);
            continue;
          }
          frame = hostFrameSchema.parse(next.value);
        } catch {
          disconnect(socket);
          return;
        }
        const ack = store.accept(frame, apply);
        send({ ack });
      }
    });
  });
  server.listen(path, () => chmodSync(path, 0o600));
  return (record: OutRecord) => live?.(record);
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
