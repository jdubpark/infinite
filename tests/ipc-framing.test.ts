import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectLivePermissionSockets,
  readRecordedSocketPath,
  workerCallAt,
  type WorkerError,
} from "../packages/host/src/ipc.js";
import { channelCall, type ChannelRequest } from "../packages/host/src/permission-headless.js";
import { seal } from "../packages/host/src/vault.js";

const channelRequest: ChannelRequest = {
  v: 1,
  op: "class",
  sessionId: "11111111-1111-1111-1111-111111111111",
  token: "0".repeat(64),
  call: { toolName: "Bash", toolInput: {} },
};

async function withSocketServer(answer: (socket: Socket) => void, fn: (path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "inf-ipc-"));
  const path = join(dir, "test.sock");
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    answer(socket);
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  try {
    await fn(path);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeSplitChunks(socket: Socket, frame: Buffer, splitOffsets: readonly number[]) {
  const parts: Buffer[] = [];
  let start = 0;
  for (const offset of splitOffsets) {
    parts.push(frame.subarray(start, offset));
    start = offset;
  }
  parts.push(frame.subarray(start));
  const sendNext = (index: number) => {
    if (index === parts.length - 1) {
      socket.end(parts[index]);
      return;
    }
    socket.write(parts[index], () => {
      setTimeout(() => sendNext(index + 1), 10);
    });
  };
  sendNext(0);
}

test("workerCallAt decodes multi-byte UTF-8 characters split across chunks without corruption", async () => {
  const text = "start 🚀 middle 界 end";
  const frame = Buffer.from(JSON.stringify({ result: { text } }) + "\n", "utf8");
  const rocketAt = frame.indexOf(Buffer.from("🚀", "utf8"));
  const hanAt = frame.indexOf(Buffer.from("界", "utf8"));
  await withSocketServer(
    (socket) => socket.once("data", () => writeSplitChunks(socket, frame, [rocketAt + 2, hanAt + 1])),
    async (path) => {
      const result = await workerCallAt<{ text: string }>(path, { op: "state" }, 2000);
      assert.equal(result.text, text);
      assert.ok(!result.text.includes("\uFFFD"));
    },
  );
});

test("channelCall decodes multi-byte UTF-8 characters split across chunks without corruption", async () => {
  const notice = "channel 🚀 界 reply";
  const expected = { result: "deny" as const, code: "needs-owner" as const, notice };
  const frame = Buffer.from(JSON.stringify(expected) + "\n", "utf8");
  const rocketAt = frame.indexOf(Buffer.from("🚀", "utf8"));
  const hanAt = frame.indexOf(Buffer.from("界", "utf8"));
  await withSocketServer(
    (socket) => socket.once("data", () => writeSplitChunks(socket, frame, [rocketAt + 1, hanAt + 2])),
    async (path) => {
      const reply = await channelCall(path, channelRequest, 2000);
      assert.deepEqual(reply, expected);
    },
  );
});

test("workerCallAt handles multi-chunk 1.5 MiB payloads and ignores trailing bytes after newline", async () => {
  const payload = "a".repeat(1500 * 1024);
  const line = Buffer.from(JSON.stringify({ result: { payload } }) + "\n", "utf8");
  const trailing = Buffer.from("x".repeat(600 * 1024) + "\n", "utf8");
  const full = Buffer.concat([line, trailing]);
  const chunkSize = 128 * 1024;
  const splits: number[] = [];
  for (let offset = chunkSize; offset < line.length; offset += chunkSize) splits.push(offset);
  await withSocketServer(
    (socket) => socket.once("data", () => writeSplitChunks(socket, full, splits)),
    async (path) => {
      const result = await workerCallAt<{ payload: string }>(path, { op: "state" }, 5000);
      assert.equal(result.payload.length, payload.length);
      assert.equal(result.payload, payload);
    },
  );
});

test("workerCallAt rejects multi-byte UTF-8 payloads exceeding 2 MiB byte limit even when JS length is under 2 MiB", async () => {
  const text = "界".repeat(700_000);
  const jsonLine = JSON.stringify({ result: { text } }) + "\n";
  assert.ok(jsonLine.length < 2 * 1024 * 1024);
  assert.ok(Buffer.byteLength(jsonLine, "utf8") > 2 * 1024 * 1024);
  await withSocketServer(
    (socket) => socket.once("data", () => socket.end(jsonLine)),
    async (path) => {
      await assert.rejects(
        () => workerCallAt(path, { op: "state" }, 2000),
        (error: unknown) => error instanceof Error && error.message === "Oversized worker response",
      );
    },
  );
});

test("channelCall rejects oversized replies exceeding MAX_LINE", async () => {
  const notice = "界".repeat(180_000);
  const jsonLine = JSON.stringify({ result: "deny", code: "needs-owner", notice }) + "\n";
  assert.ok(jsonLine.length < 512 * 1024);
  assert.ok(Buffer.byteLength(jsonLine, "utf8") > 512 * 1024);
  await withSocketServer(
    (socket) => socket.once("data", () => socket.end(jsonLine)),
    async (path) => {
      await assert.rejects(
        () => channelCall(path, channelRequest, 2000),
        (error: unknown) => error instanceof Error && error.message === "Oversized permission channel reply",
      );
    },
  );
});

test("workerCallAt propagates error message and code", async () => {
  await withSocketServer(
    (socket) => socket.once("data", () => socket.end(JSON.stringify({ error: "busy", code: "control-busy" }) + "\n")),
    async (path) => {
      await assert.rejects(
        () => workerCallAt(path, { op: "state" }, 2000),
        (error: unknown) =>
          error instanceof Error && error.message === "busy" && (error as WorkerError).code === "control-busy",
      );
    },
  );
});

test("channelCall rejects with refusal message when reply contains error", async () => {
  await withSocketServer(
    (socket) => socket.once("data", () => socket.end(JSON.stringify({ error: "bad" }) + "\n")),
    async (path) => {
      await assert.rejects(
        () => channelCall(path, channelRequest, 2000),
        (error: unknown) => error instanceof Error && error.message === "The permission channel refused the request",
      );
    },
  );
});

test("readRecordedSocketPath and collectLivePermissionSockets ignore sealed non-object JSON", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "st-"));
  const sockDir = mkdtempSync(join(tmpdir(), "sk-"));
  chmodSync(sockDir, 0o700);
  try {
    const key = randomBytes(32);
    const nullId = "11111111-1111-1111-1111-111111111111";
    const arrayId = "22222222-2222-2222-2222-222222222222";
    const validId = "33333333-3333-3333-3333-333333333333";
    for (const id of [nullId, arrayId, validId]) {
      mkdirSync(join(stateDir, "sessions", id), { recursive: true });
    }
    writeFileSync(join(stateDir, "sessions", nullId, "status.sealed"), seal(key, `${nullId}:status`, null));
    writeFileSync(join(stateDir, "sessions", arrayId, "status.sealed"), seal(key, `${arrayId}:status`, []));
    const workerSock = join(sockDir, "w.sock");
    const permSock = join(sockDir, "p.sock");
    writeFileSync(
      join(stateDir, "sessions", validId, "status.sealed"),
      seal(key, `${validId}:status`, { status: "running", socketPath: workerSock, permissionSocketPath: permSock }),
    );
    assert.equal(readRecordedSocketPath(stateDir, key, nullId), undefined);
    assert.equal(readRecordedSocketPath(stateDir, key, arrayId), undefined);
    assert.equal(readRecordedSocketPath(stateDir, key, validId), workerSock);
    assert.deepEqual(collectLivePermissionSockets(stateDir, key), [permSock]);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(sockDir, { recursive: true, force: true });
  }
});

test("workerCallAt and channelCall reject non-object JSON replies and partial frames without newline", async () => {
  for (const raw of ["null\n", "42\n", "[]\n", "\"ok\"\n"]) {
    await withSocketServer(
      (socket) => socket.once("data", () => socket.end(raw)),
      async (path) => {
        await assert.rejects(() => workerCallAt(path, { op: "state" }, 2000), { message: "Invalid worker response" });
        await assert.rejects(() => channelCall(path, channelRequest, 2000), { message: "Invalid permission channel reply" });
      },
    );
  }
  await withSocketServer(
    (socket) => socket.once("data", () => socket.end("{\"result\":1}")),
    async (path) => {
      await assert.rejects(() => workerCallAt(path, { op: "state" }, 2000), { message: "Worker unavailable" });
      await assert.rejects(() => channelCall(path, channelRequest, 2000), { message: "The permission channel is unavailable" });
    },
  );
});
