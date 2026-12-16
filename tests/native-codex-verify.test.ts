import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { startNativeCodex } from "../packages/host/src/native-codex.js";
import { makeExecutor, startFakeExecServer } from "./fixtures/codex-environment-harness.js";
import { waitFor } from "./helpers.js";

type Native = Awaited<ReturnType<typeof startNativeCodex>>;

async function setup(env: Record<string, string>, verifyExecution: (hostVersion: string | undefined) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "infinite-native-verify-")));
  const hostCwd = join(root, "host"), execCwd = join(root, "exec");
  mkdirSync(hostCwd); mkdirSync(execCwd);
  const exec = await startFakeExecServer(execCwd);
  const start = () => startNativeCodex({
    profile: { command: process.execPath, args: [resolve("tests/fixtures/native-codex.mjs")] },
    cwd: hostCwd,
    env: { PATH: process.env.PATH ?? "", ...env },
    execution: makeExecutor("verify-env-1", exec),
    environmentState: { file: join(root, "verify.sealed"), key: randomBytes(32), scope: `session-${randomUUID()}:codex-environments` },
    verifyExecution,
    checkControl: () => {},
    onThread: () => {},
    onExit: () => {},
    onSignal: () => {},
    noAltScreen: false,
    record: () => {},
  });
  const cleanup = async () => { await exec.close(); rmSync(root, { recursive: true, force: true }); };
  return { hostCwd, exec, start, cleanup };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("startNativeCodex passes the host app-server version to verifyExecution and starts when it accepts", { timeout: 20000 }, async () => {
  const seen: Array<string | undefined> = [];
  const ctx = await setup({ FIXTURE_USER_AGENT: "codex_cli_rs/0.177.1 (Linux; x86_64)" }, async version => { seen.push(version); });
  let native: Native | undefined;
  try {
    native = await ctx.start();
    assert.deepEqual(seen, ["0.177.1"]);
  } finally {
    native?.stop();
    await ctx.cleanup();
  }
});

test("startNativeCodex rejects with the verifyExecution error, kills the app-server and never contacts the executor", { timeout: 20000 }, async () => {
  const failure = new Error("Sprite codex 0.176.0 does not match host 0.177.1");
  const ctx = await setup({ FIXTURE_USER_AGENT: "codex_cli_rs/0.177.1 (Linux; x86_64)" }, async () => { throw failure; });
  try {
    await assert.rejects(ctx.start(), error => error === failure);
    const pid = Number(readFileSync(join(ctx.hostCwd, "provider-pid"), "utf8"));
    await waitFor(async () => alive(pid), running => !running, 5000);
    assert.deepEqual(ctx.exec.received, []);
  } finally {
    await ctx.cleanup();
  }
});

test("startNativeCodex gives verifyExecution undefined when the app-server reports no version", { timeout: 20000 }, async () => {
  const seen: Array<string | undefined> = [];
  const ctx = await setup({ FIXTURE_OMIT_USER_AGENT: "1" }, async version => { seen.push(version); });
  let native: Native | undefined;
  try {
    native = await ctx.start();
    assert.deepEqual(seen, [undefined]);
  } finally {
    native?.stop();
    await ctx.cleanup();
  }
});
