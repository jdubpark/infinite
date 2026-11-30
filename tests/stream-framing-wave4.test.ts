import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JsonLineAssembler } from "../packages/host/src/opencode-usage.js";
import type { PermissionPipeline } from "../packages/host/src/permission-agent-types.js";
import { channelToken, HeadlessPermissionChannel } from "../packages/host/src/permission-headless.js";
import type { Config, Session } from "../packages/host/src/types.js";
import { runRepositoryContext } from "../packages/host/src/understanding-runtime.js";

const MAX_PARTIAL_LINE = 1024 * 1024;
const MAX_CHANNEL_LINE = 512 * 1024;

function writeSplitChunks(socket: Socket, frame: Buffer, splitOffsets: readonly number[]) {
  const parts: Buffer[] = [];
  let start = 0;
  for (const offset of splitOffsets) {
    parts.push(frame.subarray(start, offset));
    start = offset;
  }
  parts.push(frame.subarray(start));
  const sendNext = (index: number) => {
    if (socket.destroyed) return;
    if (index === parts.length - 1) {
      socket.write(parts[index]);
      return;
    }
    socket.write(parts[index], () => {
      setTimeout(() => sendNext(index + 1), 10);
    });
  };
  sendNext(0);
}

function sendRawSocket(socketPath: string, send: (socket: Socket) => void): Promise<{ data: Buffer; closed: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const socket = connect(socketPath);
    socket.once("error", err => {
      if ((err as NodeJS.ErrnoException).code === "EPIPE" || (err as NodeJS.ErrnoException).code === "ECONNRESET") {
        resolve({ data: Buffer.concat(chunks), closed: true });
        return;
      }
      reject(err);
    });
    socket.on("data", chunk => chunks.push(chunk));
    socket.once("close", () => resolve({ data: Buffer.concat(chunks), closed: true }));
    socket.once("connect", () => send(socket));
  });
}

test("JsonLineAssembler reassembles a 256 KiB JSON line split into 512-byte chunks", () => {
  const assembler = new JsonLineAssembler();
  const payload = "x".repeat(256 * 1024);
  const line = JSON.stringify({ type: "step_finish", payload }) + "\n";
  const parsed: unknown[] = [];
  for (let offset = 0; offset < line.length; offset += 512) {
    parsed.push(...assembler.push(line.slice(offset, offset + 512)));
  }
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0], { type: "step_finish", payload });
});

test("JsonLineAssembler drops a single-chunk oversized line and parses the following JSON line", () => {
  const assembler = new JsonLineAssembler();
  const oversized = JSON.stringify({ big: "a".repeat(MAX_PARTIAL_LINE + 64) });
  assert.ok(oversized.length > MAX_PARTIAL_LINE);
  const chunk = `${oversized}\n{"ok":true,"n":1}\n`;
  const parsed = assembler.push(chunk);
  assert.deepEqual(parsed, [{ ok: true, n: 1 }]);
});

test("JsonLineAssembler discards a multi-chunk oversized line and recovers cleanly on the next line", () => {
  const assembler = new JsonLineAssembler();
  const half = "b".repeat(Math.floor(MAX_PARTIAL_LINE / 2) + 128);
  assert.deepEqual(assembler.push(`{"big":"${half}`), []);
  assert.deepEqual(assembler.push(half), []);
  assert.deepEqual(assembler.push("tail-without-newline"), []);
  const recovered = assembler.push(`end"}\n{"recovered":42}\n`);
  assert.deepEqual(recovered, [{ recovered: 42 }]);
});

test("JsonLineAssembler handles CRLF, non-JSON text, arrays, primitives, and empty chunks", () => {
  const assembler = new JsonLineAssembler();
  assert.deepEqual(assembler.push(""), []);
  const chunk = [
    "plain log line\r",
    "[1, 2, 3]\r",
    "42\r",
    '"string"\r',
    "{bad json}\r",
    '{"a":1}\r',
    "",
    '{"b":2}\n',
  ].join("\n");
  assert.deepEqual(assembler.push(chunk), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(assembler.push(""), []);
});

test("HeadlessPermissionChannel decodes multi-byte UTF-8 split across chunks without corruption", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inf-perm-utf8-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const sessionId = "11111111-1111-1111-1111-111111111111";
  const token = channelToken(key, sessionId);
  const session: Session = {
    id: sessionId,
    provider: "claude",
    title: "Test session",
    projectId: "proj-1",
    cwd: dir,
    createdAt: new Date().toISOString(),
    status: "running",
    contextVersion: 1,
    context: "",
    initialPrompt: "test",
    headless: { channel: true },
  };
  let capturedInput: Record<string, unknown> | undefined;
  const pipeline: PermissionPipeline = {
    serves: () => ({ served: true }),
    classOf: req => {
      capturedInput = req.input;
      return undefined;
    },
    decide: async () => ({ kind: "not-served", reason: "not-covered" }),
    applicable: () => true,
    recordDelivery: () => {},
    taskEnded: () => {},
  };
  const channel = new HeadlessPermissionChannel({
    key,
    runDir: dir,
    sessions: { meta: () => ({ session }), list: async () => [] },
    services: { pipeline },
  });
  await channel.listen();
  t.after(() => channel.close());

  const text = "café 日本語 🚀";
  const frame = Buffer.from(
    JSON.stringify({
      v: 1,
      op: "class",
      sessionId,
      token,
      call: { toolName: "Bash", toolInput: { command: text } },
    }) + "\n",
    "utf8",
  );
  const acuteAt = frame.indexOf(Buffer.from("é", "utf8"));
  const hanAt = frame.indexOf(Buffer.from("日", "utf8"));
  const rocketAt = frame.indexOf(Buffer.from("🚀", "utf8"));
  assert.ok(acuteAt > 0 && hanAt > acuteAt && rocketAt > hanAt);

  const response = await sendRawSocket(channel.primarySocketPath(), socket => {
    writeSplitChunks(socket, frame, [acuteAt + 1, hanAt + 1, rocketAt + 2]);
  });
  assert.deepEqual(JSON.parse(response.data.toString("utf8").trim()), { result: "none" });
  assert.deepEqual(capturedInput, { command: text });
  assert.ok(!String(capturedInput?.command).includes("\uFFFD"));
});

test("HeadlessPermissionChannel enforces MAX_LINE in UTF-8 bytes, accepts exact limit, and reports invalid JSON", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inf-perm-cap-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  const sessionId = "22222222-2222-2222-2222-222222222222";
  const token = channelToken(key, sessionId);
  const session: Session = {
    id: sessionId,
    provider: "claude",
    title: "Test session",
    projectId: "proj-1",
    cwd: dir,
    createdAt: new Date().toISOString(),
    status: "running",
    contextVersion: 1,
    context: "",
    initialPrompt: "test",
    headless: { channel: true },
  };
  let lastLength = 0;
  const pipeline: PermissionPipeline = {
    serves: () => ({ served: true }),
    classOf: req => {
      lastLength = typeof req.input?.pad === "string" ? req.input.pad.length : 0;
      return undefined;
    },
    decide: async () => ({ kind: "not-served", reason: "not-covered" }),
    applicable: () => true,
    recordDelivery: () => {},
    taskEnded: () => {},
  };
  const channel = new HeadlessPermissionChannel({
    key,
    runDir: dir,
    sessions: { meta: () => ({ session }), list: async () => [] },
    services: { pipeline },
  });
  await channel.listen();
  t.after(() => channel.close());

  const oversizedUtf8Line = JSON.stringify({
    v: 1,
    op: "class",
    sessionId,
    token,
    call: { toolName: "Bash", toolInput: { pad: "日".repeat(200_000) } },
  }) + "\n";
  assert.ok(oversizedUtf8Line.length < MAX_CHANNEL_LINE);
  assert.ok(Buffer.byteLength(oversizedUtf8Line, "utf8") > MAX_CHANNEL_LINE);
  const overUtf8 = await sendRawSocket(channel.primarySocketPath(), socket => {
    socket.write(oversizedUtf8Line);
  });
  assert.equal(overUtf8.data.length, 0);
  assert.equal(overUtf8.closed, true);

  const invalidRes = await sendRawSocket(channel.primarySocketPath(), socket => {
    socket.write("{not-valid-json\n");
  });
  assert.equal(invalidRes.data.toString("utf8"), JSON.stringify({ error: "invalid" }) + "\n");

  const prefix = JSON.stringify({
    v: 1,
    op: "class",
    sessionId,
    token,
    call: { toolName: "Bash", toolInput: { pad: "" } },
  });
  const baseBytes = Buffer.byteLength(prefix + "\n", "utf8");
  const exactPadLen = MAX_CHANNEL_LINE - baseBytes;
  const exactFrame = Buffer.from(
    JSON.stringify({
      v: 1,
      op: "class",
      sessionId,
      token,
      call: { toolName: "Bash", toolInput: { pad: "a".repeat(exactPadLen) } },
    }) + "\n",
    "utf8",
  );
  assert.equal(exactFrame.length, MAX_CHANNEL_LINE);
  const exactRes = await sendRawSocket(channel.primarySocketPath(), socket => {
    writeSplitChunks(socket, exactFrame, [Math.floor(MAX_CHANNEL_LINE / 2)]);
  });
  assert.deepEqual(JSON.parse(exactRes.data.toString("utf8").trim()), { result: "none" });
  assert.equal(lastLength, exactPadLen);

  const overByOneFrame = Buffer.from(
    JSON.stringify({
      v: 1,
      op: "class",
      sessionId,
      token,
      call: { toolName: "Bash", toolInput: { pad: "a".repeat(exactPadLen + 1) } },
    }) + "\n",
    "utf8",
  );
  assert.equal(overByOneFrame.length, MAX_CHANNEL_LINE + 1);
  const overByOneRes = await sendRawSocket(channel.primarySocketPath(), socket => {
    writeSplitChunks(socket, overByOneFrame, [Math.floor(MAX_CHANNEL_LINE / 2)]);
  });
  assert.equal(overByOneRes.data.length, 0);
  assert.equal(overByOneRes.closed, true);
});

test("runRepositoryContext parses multi-chunk stdout and rejects when stdout exceeds maxBytes", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "inf-repo-ctx-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "emit-context.mjs");
  writeFileSync(
    script,
    [
      "const root = process.argv[process.argv.indexOf('--repo') + 1];",
      "const mode = process.argv[2];",
      "const payload = mode === 'oversized'",
      "  ? JSON.stringify({ pad: 'x'.repeat(4096) })",
      "  : JSON.stringify({",
      "      version: 1,",
      "      repo: root,",
      "      generatedAt: '2026-11-30T00:00:00.000Z',",
      "      head: null,",
      "      base: null,",
      "      files: { 'src/a.ts': { hash: 'a'.repeat(40), lines: 3 } },",
      "      components: [],",
      "      edges: [],",
      "      limitations: [],",
      "    });",
      "let offset = 0;",
      "const tick = () => {",
      "  if (offset >= payload.length) return;",
      "  process.stdout.write(payload.slice(offset, offset + 64));",
      "  offset += 64;",
      "  setTimeout(tick, 1);",
      "};",
      "tick();",
    ].join("\n"),
  );

  const okConfig = {
    projects: [],
    repositoryBriefings: {
      command: process.execPath,
      args: [script, "ok"],
      automatic: false,
      intervalMs: 1000,
      cooldownMs: 0,
      timeoutMs: 10_000,
    },
  } as unknown as Config;

  const ctx = await runRepositoryContext(okConfig, dir, {
    signal: new AbortController().signal,
    timeoutMs: 10_000,
    maxBytes: 1024 * 1024,
  });
  assert.equal(ctx.version, 1);
  assert.equal(ctx.repo, dir);
  assert.deepEqual(ctx.files, { "src/a.ts": { hash: "a".repeat(40), lines: 3 } });

  const oversizedConfig = {
    projects: [],
    repositoryBriefings: {
      command: process.execPath,
      args: [script, "oversized"],
      automatic: false,
      intervalMs: 1000,
      cooldownMs: 0,
      timeoutMs: 10_000,
    },
  } as unknown as Config;

  await assert.rejects(
    runRepositoryContext(oversizedConfig, dir, {
      signal: new AbortController().signal,
      timeoutMs: 10_000,
      maxBytes: 1024,
    }),
    /context-output-too-large/,
  );
});
