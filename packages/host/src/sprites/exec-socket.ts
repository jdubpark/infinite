import { PassThrough, Readable, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { WebSocket } from "ws";
import { z } from "zod";
import { SpritesConnectionError, SpritesHttpError } from "./types.js";
import type { SpriteCommand, SpriteExecInput, SpriteExecResult, SpriteExecSession, SpriteSignal } from "./types.js";

const sessionInfo = z.object({ type: z.literal("session_info"), session_id: z.string().min(1), tty: z.boolean().default(false) });
const terminalExit = z.object({ type: z.literal("exit"), exit_code: z.int() });
const inputFrameBytes = 64 * 1024;
const maxOutputFrameBytes = 10 * 1024 * 1024 + 1;

function socketInput(socket: WebSocket, tty: boolean): Writable {
  function send(frame: Buffer, done: (error?: Error) => void) {
    const failed = () => done(new Error("Could not write Sprites exec input"));
    try {
      socket.send(frame, error => error ? failed() : done());
    } catch {
      failed();
    }
  }
  return new Writable({
    write(chunk: Buffer, _encoding, done) {
      let offset = 0;
      function next(error?: Error) {
        if (error || offset >= chunk.length) return done(error);
        const bytes = chunk.subarray(offset, offset + inputFrameBytes);
        offset += bytes.length;
        send(tty ? bytes : Buffer.concat([Buffer.from([0]), bytes]), next);
      }
      next();
    },
    final(done) {
      if (tty) done();
      else send(Buffer.from([4]), done);
    },
  });
}

export function openExecSocket(
  url: URL,
  headers: Record<string, string>,
  input: SpriteCommand & { tty?: boolean; signal?: AbortSignal },
  kill: (id: string, signal: SpriteSignal) => Promise<void>,
): Promise<SpriteExecSession> {
  const tty = input.tty ?? false;
  const endpoint = new URL(url);
  endpoint.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  for (const arg of input.argv) endpoint.searchParams.append("cmd", arg);
  for (const [key, value] of Object.entries(input.env ?? {})) endpoint.searchParams.append("env", `${key}=${value}`);
  if (input.cwd !== undefined) endpoint.searchParams.set("dir", input.cwd);
  if (input.user !== undefined) endpoint.searchParams.set("user", input.user);
  if (tty) endpoint.searchParams.set("tty", "true");

  return new Promise((resolve, reject) => {
    if (input.signal?.aborted) return reject(new Error("Sprites exec aborted"));
    let socket: WebSocket;
    try {
      socket = new WebSocket(endpoint, { headers, perMessageDeflate: false, allowSynchronousEvents: false, maxPayload: maxOutputFrameBytes });
    } catch {
      reject(new Error("Could not open Sprites exec"));
      return;
    }
    const stdin = socketInput(socket, tty);
    const stdout = new PassThrough(), stderr = new PassThrough();
    let resolveExit!: (status: number) => void, rejectExit!: (error: Error) => void;
    const exit = new Promise<number>((accept, fail) => { resolveExit = accept; rejectExit = fail; });
    void exit.catch(() => {});
    let ready = false, done = false;
    const timer = setTimeout(() => finish(new SpritesConnectionError("Opening Sprites exec timed out")), 30_000);
    const abort = () => finish(new Error("Sprites exec aborted"));
    input.signal?.addEventListener("abort", abort, { once: true });

    function finish(result: number | Error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", abort);
      if (typeof result === "number") {
        resolveExit(result);
        socket.resume();
        socket.close();
      } else {
        if (ready) rejectExit(result);
        else reject(result);
        socket.terminate();
      }
      stdin.destroy();
      stdout.end();
      stderr.end();
    }

    const disconnect = () => finish(new SpritesConnectionError("Sprites exec disconnected before exit"));
    function end() {
      if (tty) disconnect();
      else if (stdin.writable) stdin.end();
    }
    socket.on("error", disconnect);
    socket.on("close", disconnect);
    socket.on("unexpected-response", (_request, response) => {
      response.resume();
      finish(new SpritesHttpError("open exec", response.statusCode ?? 0));
    });
    stdin.on("error", disconnect);
    stdin.on("close", () => { if (!stdin.writableFinished) disconnect(); });
    for (const output of [stdout, stderr]) {
      output.on("error", disconnect);
      output.on("close", disconnect);
      output.on("drain", () => {
        if (!done && !stdout.writableNeedDrain && !stderr.writableNeedDrain) socket.resume();
      });
    }
    socket.on("message", (data, binary) => {
      if (done) return;
      const invalid = () => finish(new Error("Invalid Sprites exec message"));
      if (!Buffer.isBuffer(data)) return invalid();
      if (!binary) {
        let value: unknown;
        try { value = JSON.parse(data.toString()); } catch { return invalid(); }
        if (!ready) {
          const info = sessionInfo.safeParse(value);
          if (!info.success || info.data.tty !== tty) return invalid();
          const sessionId = info.data.session_id;
          ready = true;
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", abort);
          resolve({ sessionId, stdin, stdout, stderr, exit, end, kill: signal => kill(sessionId, signal) });
          return;
        }
        const result = terminalExit.safeParse(value);
        if (!tty || !result.success) return invalid();
        return finish(result.data.exit_code);
      }
      if (!ready) return invalid();
      if (!tty && data[0] === 3 && data.length === 2) return finish(data[1]);
      if (!tty && data[0] !== 1 && data[0] !== 2) return invalid();
      const output = tty || data[0] === 1 ? stdout : stderr;
      if (!output.write(tty ? data : data.subarray(1))) socket.pause();
    });
  });
}

export async function collectExec(session: SpriteExecSession, input: SpriteExecInput): Promise<SpriteExecResult> {
  let remaining = input.maxOutputBytes ?? 1_048_576;
  let truncated = false;
  function capture(output: Readable) {
    const decoder = new StringDecoder("utf8");
    let text = "";
    output.on("data", (chunk: Buffer) => {
      const take = Math.min(chunk.length, remaining);
      if (take < chunk.length) truncated = true;
      if (take) text += decoder.write(chunk.subarray(0, take));
      remaining -= take;
    });
    return () => truncated ? text : text + decoder.end();
  }
  const stdout = capture(session.stdout), stderr = capture(session.stderr);
  const source = input.stdin instanceof Readable ? input.stdin : Readable.from([input.stdin ?? ""]);
  let interrupt!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { interrupt = reject; });
  const timedOut = new Error("Sprites exec timed out");
  const aborted = new Error("Sprites exec aborted");
  const timer = setTimeout(() => interrupt(timedOut), input.timeoutMs ?? 30_000);
  const abort = () => interrupt(aborted);
  input.signal?.addEventListener("abort", abort, { once: true });
  try {
    const sent = input.signal?.aborted ? Promise.reject(aborted) : pipeline(source, session.stdin).then(() => session.exit);
    const exitStatus = await Promise.race([session.exit, sent, stopped]);
    await Promise.all([finished(session.stdout), finished(session.stderr)]);
    return { exitStatus, stdout: stdout(), stderr: stderr(), truncated };
  } catch (error) {
    session.stdin.destroy();
    session.stdout.destroy();
    session.stderr.destroy();
    await session.kill("KILL").catch(() => {});
    throw error === timedOut || error === aborted ? error : new Error("Sprites exec failed");
  } finally {
    input.signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    source.destroy();
  }
}
