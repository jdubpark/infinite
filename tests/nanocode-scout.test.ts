import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNanocodeScoutOutput, runNanocodeScout } from "../packages/host/src/nanocode-scout.js";
import { handleNanocodeScoutCommand } from "../packages/host/src/nanocode-scout-cli.js";

test("parseNanocodeScoutOutput extracts final answer, usage, cost, and gate decisions", () => {
  const jsonl = [
    JSON.stringify({
      protocol_version: 1,
      seq: 1,
      type: "gate.allowed",
      payload: { call_id: "c1", tool: "exec_command", cmd: "rg -n egress packages/host/src" },
    }),
    JSON.stringify({
      protocol_version: 1,
      seq: 2,
      type: "gate.denied",
      payload: { call_id: "c2", tool: "exec_command", reason: "command 'touch' is not in the read-only allowlist" },
    }),
    JSON.stringify({
      protocol_version: 1,
      seq: 3,
      type: "assistant.message",
      payload: {
        type: "assistant.message",
        payload: { phase: "commentary", text: "checking files" },
      },
    }),
    JSON.stringify({
      protocol_version: 1,
      seq: 4,
      type: "assistant.message",
      payload: {
        type: "assistant.message",
        payload: { phase: "final_answer", text: "{\"totalFilesMatched\":34}" },
      },
    }),
    "not-valid-json",
    JSON.stringify({
      protocol_version: 1,
      seq: 5,
      type: "run.completed",
      payload: {
        type: "run.completed",
        payload: {
          cost_usd: 0.1368392,
          model_calls: 5,
          tool_calls: 9,
          usage: {
            input_tokens: 44973,
            cached_input_tokens: 35323,
            cache_write_input_tokens: 9635,
            output_tokens: 656,
            reasoning_output_tokens: 0,
            total_tokens: 45629,
          },
        },
      },
    }),
  ].join("\n");

  const parsed = parseNanocodeScoutOutput(jsonl);
  assert.equal(parsed.text, "{\"totalFilesMatched\":34}");
  assert.equal(parsed.modelCalls, 5);
  assert.equal(parsed.toolCalls, 9);
  assert.equal(parsed.gateAllowed, 1);
  assert.deepEqual(parsed.gateDenied, [
    { callId: "c2", reason: "command 'touch' is not in the read-only allowlist" },
  ]);
  assert.equal(parsed.malformedLines, 1);
  assert.deepEqual(parsed.usage, {
    inputTokens: 44973,
    cachedInputTokens: 35323,
    cacheWriteInputTokens: 9635,
    outputTokens: 656,
    reasoningOutputTokens: 0,
    totalTokens: 45629,
    estimatedCostUsd: 0.1368392,
  });
});

test("parseNanocodeScoutOutput retains failed-run usage and error diagnostics", () => {
  const jsonl = [
    JSON.stringify({ type: "assistant.delta", payload: { payload: { delta: "part1-" } } }),
    JSON.stringify({ type: "assistant.delta", payload: { payload: { delta: "part2" } } }),
    JSON.stringify({
      type: "run.error",
      payload: { payload: { error: "stream dropped" } },
    }),
    JSON.stringify({
      type: "run.failed",
      payload: {
        payload: {
          cost_usd: 0.041,
          model_calls: 2,
          tool_calls: 1,
          usage: {
            input_tokens: 2000,
            cached_input_tokens: 1000,
            cache_write_input_tokens: 200,
            output_tokens: 80,
            reasoning_output_tokens: 0,
            total_tokens: 2080,
          },
        },
      },
    }),
  ].join("\n");

  const parsed = parseNanocodeScoutOutput(jsonl);
  assert.equal(parsed.text, "part1-part2");
  assert.equal(parsed.failureMessage, "stream dropped");
  assert.equal(parsed.modelCalls, 2);
  assert.equal(parsed.toolCalls, 1);
  assert.equal(parsed.usage?.totalTokens, 2080);
  assert.equal(parsed.usage?.estimatedCostUsd, 0.041);
});

test("runNanocodeScout enforces env allowlist, streaming parse, worker timeout, and cancellation cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "infinite-nc-scout-"));
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  const prevCustom = process.env.CUSTOM_SECRET_TOKEN;
  process.env.ANTHROPIC_API_KEY = "should-not-leak";
  process.env.CUSTOM_SECRET_TOKEN = "should-not-leak";
  try {
    const pidFile = join(dir, "child.pid");
    const fakeWorker = join(dir, "fake-worker.mjs");
    writeFileSync(
      fakeWorker,
      [
        "#!/usr/bin/env node",
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        "const args = process.argv.slice(2);",
        "const prompt = args[args.length - 1];",
        "if (prompt === 'hang') {",
        "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        "  setInterval(() => {}, 1000);",
        "} else if (prompt === 'worker-timeout') {",
        "  console.error('infinite-nanocode-worker: worker timed out after 5s');",
        "  process.exit(124);",
        "} else if (prompt === 'fail') {",
        "  console.log(JSON.stringify({ type: 'run.error', payload: { payload: { error: '403 Forbidden' } } }));",
        "  console.log(JSON.stringify({ type: 'run.failed', payload: { payload: { model_calls: 1, tool_calls: 0, cost_usd: 0.01, usage: { input_tokens: 500, output_tokens: 10, total_tokens: 510 } } } }));",
        "  process.exit(1);",
        "} else if (prompt === 'large-stream') {",
        "  const filler = 'x'.repeat(32768);",
        "  for (let i = 0; i < 160; i++) {",
        "    console.log(JSON.stringify({ type: 'tool.result', payload: { output: filler } }));",
        "  }",
        "  console.log(JSON.stringify({ type: 'assistant.message', payload: { payload: { phase: 'final_answer', text: '{\"streamed\":true}' } } }));",
        "  console.log(JSON.stringify({ type: 'run.completed', payload: { payload: { model_calls: 3, tool_calls: 160, cost_usd: 0.05, usage: { input_tokens: 5000, output_tokens: 100, total_tokens: 5100 } } } }));",
        "} else {",
        "  const envCheck = {",
        "    hasOpenAi: process.env.OPENAI_API_KEY === 'sk-test-metered',",
        "    hasAnthropic: 'ANTHROPIC_API_KEY' in process.env,",
        "    hasCustom: 'CUSTOM_SECRET_TOKEN' in process.env,",
        "    httpsProxy: process.env.HTTPS_PROXY || null,",
        "    injectedIgnored: 'INJECTED_NON_EGRESS' in process.env,",
        "  };",
        "  console.log(JSON.stringify({ type: 'gate.allowed', payload: { call_id: 'c1', cmd: 'ls' } }));",
        "  console.log(JSON.stringify({ type: 'assistant.message', payload: { payload: { phase: 'final_answer', text: JSON.stringify(envCheck) } } }));",
        "  console.log(JSON.stringify({ type: 'run.completed', payload: { payload: { model_calls: 2, tool_calls: 1, cost_usd: 0.02, usage: { input_tokens: 1000, cached_input_tokens: 500, cache_write_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 0, total_tokens: 1050 } } } }));",
        "}",
      ].join("\n"),
      "utf8",
    );
    chmodSync(fakeWorker, 0o755);

    await assert.rejects(
      runNanocodeScout({ binaryPath: fakeWorker, cwd: dir, prompt: "hello", apiKey: "   " }),
      /OPENAI_API_KEY/,
    );
    await assert.rejects(
      runNanocodeScout({ binaryPath: join(dir, "missing"), cwd: dir, prompt: "hello", apiKey: "sk-test" }),
      /missing or not executable/,
    );

    const result = await runNanocodeScout({
      binaryPath: fakeWorker,
      cwd: dir,
      prompt: "inspect",
      apiKey: "sk-test-metered",
      egress: {
        HTTPS_PROXY: "http://127.0.0.1:43210",
        INJECTED_NON_EGRESS: "blocked",
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.gateAllowed, 1);
    assert.equal(result.modelCalls, 2);
    assert.equal(result.toolCalls, 1);
    assert.equal(result.usage?.totalTokens, 1050);
    assert.deepEqual(JSON.parse(result.text), {
      hasOpenAi: true,
      hasAnthropic: false,
      hasCustom: false,
      httpsProxy: "http://127.0.0.1:43210",
      injectedIgnored: false,
    });

    const streamed = await runNanocodeScout({
      binaryPath: fakeWorker,
      cwd: dir,
      prompt: "large-stream",
      apiKey: "sk-test-metered",
    });
    assert.equal(streamed.ok, true);
    assert.equal(streamed.text, "{\"streamed\":true}");
    assert.equal(streamed.usage?.totalTokens, 5100);
    assert.equal(streamed.oversizedLines, 0);

    const failed = await runNanocodeScout({
      binaryPath: fakeWorker,
      cwd: dir,
      prompt: "fail",
      apiKey: "sk-test-metered",
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.error, "403 Forbidden");
    assert.equal(failed.usage?.totalTokens, 510);
    assert.equal(failed.usage?.estimatedCostUsd, 0.01);

    const timedOut = await runNanocodeScout({
      binaryPath: fakeWorker,
      cwd: dir,
      prompt: "worker-timeout",
      apiKey: "sk-test-metered",
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.exitCode, 124);
    assert.equal(timedOut.timedOut, true);

    const controller = new AbortController();
    const waitPidAndAbort = (async () => {
      const deadline = Date.now() + 3000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise(resolvePromise => setTimeout(resolvePromise, 20));
      }
      controller.abort();
    })();
    const [aborted] = await Promise.all([
      runNanocodeScout({
        binaryPath: fakeWorker,
        cwd: dir,
        prompt: "hang",
        apiKey: "sk-test-metered",
        signal: controller.signal,
      }),
      waitPidAndAbort,
    ]);
    assert.equal(aborted.ok, false);
    assert.equal(aborted.cancelled, true);
    assert.equal(existsSync(pidFile), true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false, "descendant process must be cleaned up on cancellation");
  } finally {
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    if (prevCustom === undefined) delete process.env.CUSTOM_SECRET_TOKEN;
    else process.env.CUSTOM_SECRET_TOKEN = prevCustom;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handleNanocodeScoutCommand handles help, validation errors, and --json output", async () => {
  assert.equal(await handleNanocodeScoutCommand(["other-command"]), false);

  const out: string[] = [];
  const err: string[] = [];
  let code = 0;

  assert.equal(
    await handleNanocodeScoutCommand(["nanocode-scout", "--help"], {
      stdout: s => out.push(s),
      stderr: s => err.push(s),
      setExitCode: c => { code = c; },
    }),
    true,
  );
  assert.match(out[0] ?? "", /Usage: infinite nanocode-scout/);
  assert.equal(code, 0);

  out.length = 0;
  err.length = 0;
  code = 0;
  assert.equal(
    await handleNanocodeScoutCommand(["nanocode-scout", "--", "inspect"], {
      env: {},
      stdout: s => out.push(s),
      stderr: s => err.push(s),
      setExitCode: c => { code = c; },
    }),
    true,
  );
  assert.equal(code, 2);
  assert.match(err[0] ?? "", /OPENAI_API_KEY is required/);

  out.length = 0;
  err.length = 0;
  code = 0;
  let capturedPrompt = "";
  let capturedThinking = "";
  assert.equal(
    await handleNanocodeScoutCommand(
      ["nanocode-scout", "--thinking", "high", "--json", "--", "map egress"],
      {
        env: { OPENAI_API_KEY: "sk-cli-test" },
        cwd: "/tmp",
        stdout: s => out.push(s),
        stderr: s => err.push(s),
        setExitCode: c => { code = c; },
        run: async opts => {
          capturedPrompt = opts.prompt;
          capturedThinking = opts.thinking ?? "";
          return {
            ok: true,
            exitCode: 0,
            timedOut: false,
            cancelled: false,
            text: "{\"ok\":true}",
            usage: null,
            modelCalls: 1,
            toolCalls: 1,
            durationMs: 100,
            gateAllowed: 1,
            gateDenied: [],
            oversizedLines: 0,
          };
        },
      },
    ),
    true,
  );
  assert.equal(code, 0);
  assert.equal(capturedPrompt, "map egress");
  assert.equal(capturedThinking, "high");
  assert.equal(JSON.parse(out[0] ?? "{}").text, "{\"ok\":true}");
});
