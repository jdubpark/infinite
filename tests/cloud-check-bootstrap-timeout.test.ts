import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const BOOTSTRAP_PATH = fileURLToPath(new URL("../scripts/cloud-check/bootstrap.py", import.meta.url));
const CAPACITY_NEEDLE = 'name = "\\0infinite-check-capacity-" + hashlib.sha256(expected.encode("ascii")).hexdigest()';

function workspaceSelection(): string {
  const marker = "/etc/infinite-check-workspace";
  return existsSync(marker) ? readFileSync(marker, "utf8").trim() : "-";
}

function isolatedBootstrapSource(namespace: string): string {
  const source = readFileSync(BOOTSTRAP_PATH, "utf8");
  const occurrences = source.split(CAPACITY_NEEDLE).length - 1;
  assert.equal(occurrences, 1, "bootstrap.py must keep a single capacity socket naming line");
  const replacement = `name = "\\0infinite-check-capacity-" + hashlib.sha256((expected + ":" + ${JSON.stringify(namespace)}).encode("ascii")).hexdigest()`;
  return source.replace(CAPACITY_NEEDLE, replacement);
}

interface SpawnedBootstrap {
  child: ReturnType<typeof spawn>;
  firstLine: Promise<string>;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

function spawnBootstrap(script: string, expected: string, envOverrides: Record<string, string> = {}): SpawnedBootstrap {
  const child = spawn("python3", ["-c", script, expected], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...envOverrides },
  });
  let stdout = "";
  let stderr = "";
  let resolvedFirstLine = false;
  let resolveFirstLine!: (line: string) => void;
  const firstLine = new Promise<string>((resolve) => {
    resolveFirstLine = resolve;
  });

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
    if (!resolvedFirstLine && stdout.includes("\n")) {
      resolvedFirstLine = true;
      resolveFirstLine(stdout.slice(0, stdout.indexOf("\n")));
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve) => {
    child.once("close", (code, signal) => {
      if (!resolvedFirstLine) {
        resolvedFirstLine = true;
        resolveFirstLine(stdout.trim());
      }
      resolve({ code, signal, stdout, stderr });
    });
  });

  return { child, firstLine, closed };
}

async function probeAvailability(script: string, expected: string, timeoutSec = "1.5") {
  const probe = spawnBootstrap(script, expected, { INFINITE_CHECK_FRAME_TIMEOUT: timeoutSec });
  const line = await probe.firstLine;
  probe.child.stdin?.end();
  const result = await probe.closed;
  return { line, ...result };
}

test("stalled verification frame times out promptly and releases the guest capacity reservation", {
  timeout: 20_000,
  skip: process.platform !== "linux" && "abstract Unix capacity sockets require Linux",
}, async (t) => {
  const expected = workspaceSelection();
  const script = isolatedBootstrapSource(`timeout-${randomUUID()}`);

  const headerStall = spawnBootstrap(script, expected, { INFINITE_CHECK_FRAME_TIMEOUT: "1.5" });
  t.after(() => { if (headerStall.child.exitCode === null) headerStall.child.kill("SIGKILL"); });

  assert.equal(await headerStall.firstLine, "INFINITE-CHECK-READY-v3");
  const startedAt = Date.now();

  const stalledResult = await headerStall.closed;
  const elapsedMs = Date.now() - startedAt;
  assert.equal(stalledResult.code, 2, stalledResult.stderr);
  assert.match(stalledResult.stderr, /remote bootstrap: timed out waiting for verification frame/);
  assert.ok(elapsedMs < 4000, `expected timeout exit within 4s, took ${elapsedMs}ms`);

  const immediateReuse = await probeAvailability(script, expected);
  assert.equal(immediateReuse.line, "INFINITE-CHECK-READY-v3", immediateReuse.stderr);
  assert.equal(immediateReuse.code, 2);
  assert.match(immediateReuse.stderr, /remote bootstrap: missing verification frame/);

  const payloadStall = spawnBootstrap(script, expected, { INFINITE_CHECK_FRAME_TIMEOUT: "1.5" });
  t.after(() => { if (payloadStall.child.exitCode === null) payloadStall.child.kill("SIGKILL"); });
  assert.equal(await payloadStall.firstLine, "INFINITE-CHECK-READY-v3");
  const payloadStartedAt = Date.now();
  const frameHeader = Buffer.alloc(8);
  frameHeader.writeBigUInt64BE(64n);
  payloadStall.child.stdin?.write(Buffer.concat([frameHeader, Buffer.from("partial")]));

  const payloadResult = await payloadStall.closed;
  const payloadElapsedMs = Date.now() - payloadStartedAt;
  assert.equal(payloadResult.code, 2, payloadResult.stderr);
  assert.match(payloadResult.stderr, /remote bootstrap: timed out waiting for verification frame/);
  assert.ok(payloadElapsedMs < 4000, `expected payload timeout exit within 4s, took ${payloadElapsedMs}ms`);

  const reuseAfterPayload = await probeAvailability(script, expected);
  assert.equal(reuseAfterPayload.line, "INFINITE-CHECK-READY-v3", reuseAfterPayload.stderr);
});

test("steady frame progress beyond one inactivity window does not falsely time out", {
  timeout: 20_000,
  skip: process.platform !== "linux" && "abstract Unix capacity sockets require Linux",
}, async (t) => {
  const expected = workspaceSelection();
  const script = isolatedBootstrapSource(`progress-${randomUUID()}`);

  const slow = spawnBootstrap(script, expected, { INFINITE_CHECK_FRAME_TIMEOUT: "0.7" });
  t.after(() => { if (slow.child.exitCode === null) slow.child.kill("SIGKILL"); });
  assert.equal(await slow.firstLine, "INFINITE-CHECK-READY-v3");

  const emptyTar = Buffer.alloc(1024, 0);
  const header = Buffer.alloc(8);
  header.writeBigUInt64BE(BigInt(emptyTar.length));
  slow.child.stdin?.write(header);
  for (let offset = 0; offset < emptyTar.length; offset += 256) {
    await delay(300);
    slow.child.stdin?.write(emptyTar.subarray(offset, offset + 256));
  }
  slow.child.stdin?.end();

  const result = await slow.closed;
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /remote bootstrap: incomplete verification payload/);
});

test("SIGTERM during a blocked frame read exits promptly and releases the guest capacity reservation", {
  timeout: 20_000,
  skip: process.platform !== "linux" && "abstract Unix capacity sockets require Linux",
}, async (t) => {
  const expected = workspaceSelection();
  const script = isolatedBootstrapSource(`sigterm-${randomUUID()}`);

  const blocked = spawnBootstrap(script, expected, { INFINITE_CHECK_FRAME_TIMEOUT: "30" });
  t.after(() => { if (blocked.child.exitCode === null) blocked.child.kill("SIGKILL"); });

  assert.equal(await blocked.firstLine, "INFINITE-CHECK-READY-v3");

  const busyProbe = await probeAvailability(script, expected);
  assert.equal(busyProbe.line, "INFINITE-CHECK-BUSY-v1");
  assert.equal(busyProbe.code, 75);

  const signalAt = Date.now();
  blocked.child.kill("SIGTERM");
  const result = await blocked.closed;
  const elapsedMs = Date.now() - signalAt;

  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /remote bootstrap: interrupted verification frame/);
  assert.ok(elapsedMs < 3000, `expected SIGTERM exit within 3s, took ${elapsedMs}ms`);

  const immediateReuse = await probeAvailability(script, expected);
  assert.equal(immediateReuse.line, "INFINITE-CHECK-READY-v3", immediateReuse.stderr);
});
