import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { HeadlessProcessRuntime, type HeadlessExit, type HeadlessProcessOptions } from "../packages/host/src/headless-runtime.js";
import { workerCall } from "../packages/host/src/ipc.js";
import { sessionRuntimeSchema, type Bootstrap, type ControlLease, type Event, type Receipt, type WorkerRequest, type WorkerState } from "../packages/host/src/types.js";
import { readEvents, unseal } from "../packages/host/src/vault.js";
import { waitFor } from "./helpers.js";

const seed = Number(process.env.HEADLESS_SEED ?? 0x3b2026) >>> 0;
const timeout = 45_000;

function child(t: TestContext, script: string, options: Omit<HeadlessProcessOptions, "command" | "args">) {
  const runtime = new HeadlessProcessRuntime({ ...options, command: process.execPath, args: ["-e", script] });
  t.after(async () => { await runtime.stop(0); });
  return runtime;
}

test("headless placement requires an explicit stream protocol and excludes native terminals", () => {
  const base = { id: "fixture", location: "cloud", transport: "headless" };
  for (const protocol of ["jsonl", "text"]) {
    const runtime = { ...base, protocol };
    assert.deepEqual(sessionRuntimeSchema.parse(runtime), runtime);
    assert.equal(sessionRuntimeSchema.safeParse({ ...runtime, nativeUi: "codex" }).success, false);
  }
  for (const protocol of [undefined, "pty", "json"]) assert.equal(sessionRuntimeSchema.safeParse({ ...base, protocol }).success, false);
});

const fragmentWriter = String.raw`
  const { createInterface } = require("node:readline");
  createInterface({ input: process.stdin }).on("line", line => {
    const { stream, bytes, ack } = JSON.parse(line);
    process[stream].write(Buffer.from(bytes), () => {
      if (ack) process[stream === "stdout" ? "stderr" : "stdout"].write("ACK\n");
    });
  });
`;

for (const protocol of ["text", "jsonl"] as const) {
  test(`${protocol} decodes split UTF-8 and flushes a final line without LF`, { timeout }, async t => {
    let output = "";
    const lines: string[] = [];
    const runtime = child(t, fragmentWriter, {
      protocol, onOutput: chunk => { output += chunk; }, onRawLine: line => lines.push(line),
    });
    let acknowledgements = 0;
    for (const stream of ["stderr", "stdout"]) {
      const raw = protocol === "jsonl" && stream === "stdout" ? JSON.stringify({ type: "text", text: "雪🐈é" }) : "雪🐈é";
      const bytes = Buffer.from(raw);
      const cut = bytes.indexOf("🐈") + 2;
      await runtime.writeInput(JSON.stringify({ stream, bytes: [...bytes.subarray(0, cut)], ack: true }) + "\n");
      acknowledgements++;
      await waitFor(async () => output, value => value.split("ACK\n").length === acknowledgements + 1);
      await runtime.writeInput(JSON.stringify({ stream, bytes: [...bytes.subarray(cut)] }) + "\n");
      if (stream === "stderr") await waitFor(async () => output, value => value.includes("🐈é"));
    }
    runtime.closeInput();
    assert.deepEqual(await runtime.exited, { exitCode: 0, signal: null, outputTailIncomplete: false });
    assert.equal(output.replaceAll("ACK\n", ""), "雪🐈é雪🐈é");
    if (protocol === "jsonl") assert.deepEqual(lines, ["ACK", JSON.stringify({ type: "text", text: "雪🐈é" })]);
    await assert.rejects(runtime.writeInput("late"), /cannot receive input/);
  });
}

interface Trace {
  events: string[];
  raw: string[];
  drops: number;
  exits: HeadlessExit[];
}

function invariant(expected: Trace, actual: Trace) {
  assert.deepEqual(actual.events, expected.events, "event sequence");
  assert.deepEqual(actual.raw, expected.raw, "line boundaries");
  assert.equal(actual.drops, expected.drops, "discarded lines");
  assert.deepEqual(actual.exits, expected.exits, "exit after drain");
}

test(`seed ${seed} preserves events across framing faults and a child exit`, { timeout }, async t => {
  t.diagnostic(`HEADLESS_SEED=${seed}`);
  let state = seed;
  const next = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
  const expected: Trace = { events: [], raw: [], drops: 0, exits: [] };
  const actual: Trace = { events: [], raw: [], drops: 0, exits: [] };
  let ack = 0;
  const runtime = child(t, String.raw`
    const { createInterface } = require("node:readline");
    createInterface({ input: process.stdin }).on("line", command => {
      const { line, cut, cr } = JSON.parse(command);
      const bytes = Buffer.from(line + (cr ? "\r\n" : "\n"));
      process.stdout.write(bytes.subarray(0, cut));
      process.stdout.write(bytes.subarray(cut));
      console.log('{"type":"text","text":"ACK"}');
    }).on("close", () => { process.exitCode = 7; });
  `, {
    protocol: "jsonl", maxLineBytes: 128,
    onRawLine: line => { if (line !== '{"type":"text","text":"ACK"}') actual.raw.push(line); },
    onSignal: signal => actual.events.push(`signal ${signal.kind}`),
    onOutput: chunk => { if (chunk === "ACK") ack++; else actual.events.push(`output ${chunk}`); },
    onUsage: usage => actual.events.push(`usage ${usage.tokens.input} ${usage.tokens.output}`),
    onMessage: msg => actual.events.push(`message ${msg.role} ${msg.text}`),
    onExit: exit => actual.exits.push(exit),
  });
  for (let i = 0; i < 36; i++) {
    const cr = next(3) === 1;
    const word = `界🐈-${next(1000)}`;
    const cases = [
      { line: JSON.stringify({ type: "message", role: "assistant", text: word }), event: `message assistant ${word}` },
      { line: JSON.stringify({ type: "usage", usage: { input_tokens: i, output_tokens: 4 } }), event: `usage ${i} 4` },
      { line: JSON.stringify({ type: "signal", signal: { kind: "turn-start" } }), event: "signal turn-start" },
      { line: JSON.stringify({ type: "result", result: word }), event: "signal turn-end" },
      { line: JSON.stringify({ type: "error", message: word }), event: "signal error" },
      { line: JSON.stringify({ type: "text", text: word }), event: `output ${word}` },
      { line: "雪".repeat(45 + next(40)) },
      { line: `bad {${word}`, event: `output bad {${word}${cr ? "\r\n" : "\n"}` },
      { line: '{"type":"signal","kind":"answer"}', event: 'output {"type":"signal","kind":"answer"}' + (cr ? "\r\n" : "\n") },
    ];
    const { line, event } = cases[i < cases.length ? i : next(cases.length)];
    if (event) { expected.raw.push(line); expected.events.push(event); }
    else expected.drops++;
    await runtime.writeInput(JSON.stringify({ line, cr, cut: next(Buffer.byteLength(line)) }) + "\n");
    await waitFor(async () => ack, n => n === i + 1);
    actual.drops = runtime.oversizedLines;
    invariant(expected, actual);
  }
  runtime.closeInput();
  await runtime.exited;
  expected.exits.push({ exitCode: 7, signal: null, outputTailIncomplete: true });
  invariant(expected, actual);
  const mutants: [RegExp, (trace: Trace) => void][] = [
    [/event sequence/, trace => trace.events.splice(1, 1)],
    [/line boundaries/, trace => trace.raw.push("partial")],
    [/discarded lines/, trace => trace.drops--],
    [/exit after drain/, trace => trace.exits.push(trace.exits[0])],
  ];
  for (const [name, mutate] of mutants) {
    const mutant = structuredClone(actual);
    mutate(mutant);
    assert.throws(() => invariant(expected, mutant), name);
  }
});

test("provider JSONL normalizes messages, usage, explicit turn results and diagnostics", { timeout }, async t => {
  const nano = (type: string, payload: unknown) => ({ protocol_version: 1, request_id: "job", seq: 1, type, payload: { type, payload } });
  const rows = [
    nano("assistant.delta", { delta: "delta " }),
    nano("assistant.message", { message: { content: [{ text: "nano" }] } }),
    nano("run.completed", { usage: { input_tokens: 8, cached_input_tokens: 2, output_tokens: 3 } }),
    { type: "assistant", message: { id: "a", model: "test", content: [{ type: "text", text: "claude" }], usage: { input_tokens: 10, output_tokens: 2 } } },
    { type: "result", result: "done", is_error: false, usage: { input_tokens: 10, output_tokens: 2 } },
    { type: "text", part: { id: "part", text: "open" } },
    { type: "step_finish", part: { type: "step-finish", messageID: "msg", id: "step", tokens: { input: 4, output: 9, cache: { read: 3 } } } },
    { type: "error", error: { data: { message: "rate limited" } } },
    { type: "result", is_error: true, result: "failure" },
  ];
  const messages: string[] = [], signals: string[] = [], usage: string[] = [];
  let output = "";
  const script = `for (const row of ${JSON.stringify(rows)}) console.log(JSON.stringify(row));
    console.log("diagnostic");
    console.error('{"type":"result","result":"stderr"}');`;
  const runtime = child(t, script, {
    protocol: "jsonl", model: "test/model",
    onOutput: data => { output += data; }, onMessage: msg => messages.push(msg.text),
    onSignal: signal => signals.push(signal.kind === "error" ? signal.message :
      signal.kind === "turn-end" && signal.failed ? "failed" : signal.kind),
    onUsage: ({ provider, tokens }) => usage.push([provider, tokens.input, tokens.output, tokens.cacheRead].join(" ")),
  });
  assert.equal((await runtime.exited).exitCode, 0);
  assert.deepEqual(messages, ["nano", "claude", "open"]);
  assert.deepEqual(signals, ["turn-end", "turn-end", "rate limited", "failure", "failed"]);
  assert.deepEqual(usage, ["codex 6 3 2", "claude 10 2 0", "opencode 4 9 3"]);
  for (const value of ["delta ", "open", "diagnostic\n", '"result":"stderr"']) assert.ok(output.includes(value));
});

test("headless JSONL drops prompt signals unless a channel accepts them", { timeout }, async t => {
  for (const options of [{}, { allowPromptSignals: false }, { allowPromptSignals: true }]) {
    const signals: string[] = [];
    const runtime = child(t, `
      for (const signal of [
        { kind: "prompt-open", prompt: { kind: "permission", title: "Allow?" } },
        { kind: "prompt-closed", promptId: 1, reason: "resolved" },
        { kind: "turn-end" }
      ]) console.log(JSON.stringify({ type: "signal", signal }));
    `, { ...options, protocol: "jsonl", onSignal: signal => signals.push(signal.kind) });
    assert.equal((await runtime.exited).exitCode, 0);
    assert.deepEqual(signals, options.allowPromptSignals ? ["prompt-open", "prompt-closed", "turn-end"] : ["turn-end"]);
  }
});

test("headless JSONL limits provider results and explicit signal text to 4000 characters", { timeout }, async t => {
  const signals: unknown[] = [];
  const runtime = child(t, `
    const message = "x".repeat(70000);
    for (const row of [
      { type: "run.failed", message },
      { type: "error", message },
      { type: "signal", signal: { kind: "turn-end", message } },
      { type: "signal", signal: { kind: "error", message } },
      { type: "signal", signal: { kind: "notice", type: "info", title: message, detail: message, message } }
    ]) console.log(JSON.stringify(row));
  `, { protocol: "jsonl", onSignal: signal => signals.push(signal) });
  assert.equal((await runtime.exited).exitCode, 0);
  const message = "x".repeat(4000);
  const error = { kind: "error", where: "provider", message };
  assert.deepEqual(signals, [
    error, { kind: "turn-end", failed: true, message }, error, { kind: "turn-end", message }, error,
    { kind: "notice", type: "info", title: message, detail: message, message },
  ]);
});

test("Claude block expansion cannot multiply an oversized ID or timestamp", { timeout }, async t => {
  const ids: string[] = [];
  let diagnostics = "";
  const runtime = child(t, `
    const block = { type: "text", text: "ok" };
    for (const size of [3, 400]) console.log(JSON.stringify({
      type: "assistant", uuid: "a".repeat(4000), timestamp: "x".repeat(4000),
      message: { content: Array(size).fill(block) },
    }));
  `, {
    protocol: "jsonl", onMessage: msg => ids.push(msg.id + (msg.ts ?? "")),
    onOutput: chunk => { diagnostics += chunk; },
  });
  assert.equal((await runtime.exited).exitCode, 0);
  assert.deepEqual(ids, ["line-1:0", "line-1:1", "line-1:2"]);
  assert.equal(JSON.parse(diagnostics).message.content.length, 400);
});

test("a large discarded line cannot swallow the next event or exhaust the input queue", { timeout }, async t => {
  let output = "";
  const runtime = child(t, String.raw`
    process.stdout.write("x".repeat(1024 * 1024 + 1) + '\n{"type":"text","text":"next"}\n');
    process.stdin.resume();
  `, { protocol: "jsonl", onOutput: data => { output += data; } });
  await assert.rejects(runtime.writeInput("x".repeat(1024 * 1024 + 1)), /buffer is full/);
  runtime.closeInput();
  assert.equal((await runtime.exited).outputTailIncomplete, true);
  assert.equal(runtime.oversizedLines, 1);
  assert.equal(output, "next");
});

test("the shared stdout and stderr cap stops an otherwise live child", { timeout }, async t => {
  let output = "";
  const runtime = child(t, 'process.stdout.write("abcd"); process.stderr.write("efgh"); process.stdin.resume()', {
    protocol: "text", maxOutputBytes: 5, onOutput: chunk => { output += chunk; },
  });
  assert.equal((await runtime.exited).outputTailIncomplete, true);
  assert.equal(output.length, 5);
});

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return true;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

for (const cooperative of [false, true]) {
  test(`stop escalates for the group when the leader ${cooperative ? "exits first" : "ignores TERM"}`, { timeout }, async t => {
    const member = `
      process.on("SIGTERM", () => console.log("member TERM"));
      setInterval(() => {}, 60000);
      console.log("ready", process.pid);
    `;
    const script = `
      process.on("SIGTERM", () => { console.log("leader TERM"); ${cooperative ? "process.exitCode = 0;" : ""} });
      const member = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(member)}], {stdio:"inherit"});
      ${cooperative ? 'member.unref(); process.once("SIGTERM", () => process.exit(0));' : ""}
      setInterval(() => {}, 60000);
    `;
    let log = "";
    const runtime = child(t, script, { protocol: "text", onOutput: chunk => { log += chunk; } });
    await waitFor(async () => log, value => /ready \d+\n/.test(value));
    const pid = Number(/ready (\d+)/.exec(log)![1]);
    assert.ok(alive(pid));
    t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
    const stopped = runtime.stop(350);
    assert.equal(runtime.stop(), stopped);
    const exit = await stopped;
    assert.match(log, /member TERM/);
    assert.equal(exit.signal, cooperative ? null : "SIGKILL");
    assert.equal(exit.outputTailIncomplete, false);
    await waitFor(async () => alive(pid), running => !running);
  });
}

test("a clean leader exit also stops descendants without inherited pipes", { timeout }, async t => {
  let output = "";
  const runtime = child(t, `
    const member = require("node:child_process").spawn(process.execPath, ["-e",
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 60000); process.send(process.pid);'
    ], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    member.once("message", pid => { console.log(pid); member.disconnect(); member.unref(); });
  `, { protocol: "text", onOutput: data => { output += data; } });
  const exit = await runtime.exited;
  const pid = Number(output.trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  t.after(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  assert.equal(exit.exitCode, 0);
  await waitFor(async () => alive(pid), running => !running);
});

const guard = String.raw`
  import { createRequire, register, syncBuiltinESMExports } from "node:module";
  import { isMainThread } from "node:worker_threads";
  import fs, { appendFileSync } from "node:fs";
  const terminalModules = ["@xterm/headless", "@xterm/addon-serialize", "node-pty"];
  if (isMainThread) {
    register(import.meta.url);
    process.once("SIGUSR2", () => { throw new Error("Injected worker failure"); });
    process.once("exit", () => {
      for (const file of Object.keys(createRequire(import.meta.url).cache)) {
        if (terminalModules.some(name => file.includes("/node_modules/" + name + "/")))
          appendFileSync(new URL("./loads", import.meta.url), "terminal dependency loaded\n");
      }
    });
    const rename = fs.renameSync;
    const fault = new URL("./fail-status", import.meta.url);
    fs.renameSync = (from, to) => {
      if (String(to).endsWith("status.sealed") && fs.existsSync(fault)) {
        fs.unlinkSync(fault);
        throw new Error("Injected status write failure");
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    appendFileSync(new URL("./loads", import.meta.url), "armed\n");
  }
  export function resolve(name, context, next) {
    if (terminalModules.includes(name)) {
      appendFileSync(new URL("./loads", import.meta.url), name + "\n");
      throw new Error("Unexpected terminal dependency " + name);
    }
    return next(name, context);
  }
`;

const agent = String.raw`
  if (process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY) process.exit(9);
  const emit = value => console.log(JSON.stringify(value));
  process.on("SIGTERM", () => {});
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    if (line === "fault") {
      emit({ type: "text", text: "x".repeat(32000) });
      emit({ type: "result", result: "must not be recorded" });
      return;
    }
    emit({ type: "text", text: "echo " + line });
    emit({ type: "message", message: { id: "a", role: "assistant", text: line } });
    emit({ type: "usage", input: 5, output: 8 });
    emit({ type: "result", result: line });
  });
  setInterval(() => {}, 60000);
  emit({ type: "signal", signal: { kind: "turn-start", prompt: "ready" } });
`;

const deferringAgent = String.raw`
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 60000);
  fetch(process.env.INFINITE_HOOK_URL + "/permission-check/1", {
    method: "POST", headers: { authorization: "Bearer " + process.env.INFINITE_HOOK_TOKEN },
    body: JSON.stringify({ session_id: "fixture", tool_use_id: "call", tool_name: "Write", tool_input: { file_path: "sample" } }),
  }).then(response => response.json()).then(async reply => {
    if (reply.decision !== "defer") process.exit(1);
    const hook = await fetch(process.env.INFINITE_HOOK_URL + "/claude", {
      method: "POST", headers: { authorization: "Bearer " + process.env.INFINITE_HOOK_TOKEN },
      body: JSON.stringify({ hook_event_name: "PermissionRequest", tool_name: "Write", tool_input: {} }),
    });
    if (!hook.ok) process.exit(1);
    console.log(JSON.stringify({ type: "signal", signal: { kind: "prompt-open", prompt: { kind: "permission", title: "Allow?" } } }));
    console.log(JSON.stringify({ type: "signal", signal: { kind: "turn-start", prompt: "ready" } }));
  });
`;

async function startWorker(t: TestContext, mode: "normal" | "journal-fault" | "defer" = "normal") {
  const root = mkdtempSync(join(tmpdir(), "inf-hl-"));
  const runDir = join(root, "run"), stateDir = join(root, "state");
  const id = randomUUID(), key = randomBytes(32);
  const directory = join(stateDir, "sessions", id);
  const loader = join(root, "guard.mjs");
  mkdirSync(runDir);
  writeFileSync(loader, guard);
  const bootstrap: Bootstrap = {
    session: { id, provider: "demo", title: "Headless stream", projectId: "fixture", cwd: root,
      createdAt: new Date().toISOString(), status: "starting", contextVersion: 0, context: "", initialPrompt: "",
      runtime: { id: randomUUID(), location: "cloud", transport: "headless", protocol: "jsonl" } },
    executionIdentity: "production", profile: { command: process.execPath, args: ["-e", agent] },
    runDir, stateDir, key: key.toString("base64"), prompt: "", codeMode: false,
    attention: { idleAfterMs: 60_000, limitConfirmMs: 30_000, hooks: { claude: false, codex: false } },
  };
  if (mode === "defer") {
    const socket = join(root, "permission.sock");
    const channel = createServer(connection => {
      connection.once("data", () => connection.end(JSON.stringify({ result: "owner", interruptClass: "destructive", rule: "write" }) + "\n"));
    });
    await new Promise<void>((resolve, reject) => { channel.once("error", reject); channel.listen(socket, resolve); });
    t.after(() => { channel.close(); });
    bootstrap.permissionChannel = { socket };
    bootstrap.session.headless = { channel: true };
    bootstrap.session.provider = "claude";
    bootstrap.profile.args = ["-e", deferringAgent, "--"];
  }
  const worker = spawn(process.execPath, ["--import", "tsx", "--import", loader,
    ...(mode === "journal-fault" ? ["--import", resolve("tests/fixtures/journal-sync.mjs")] : []), resolve("packages/host/src/worker.ts")], {
    stdio: ["pipe", "ignore", "pipe"],
    env: { ...process.env, INFINITE_TEST_JOURNAL_SYNC_FAIL: mode === "journal-fault" ? "once" : "0" },
  });
  let diagnostics = "";
  worker.stderr.on("data", data => { diagnostics += data; });
  worker.stdin.end(JSON.stringify(bootstrap));
  const call = <T = WorkerState>(request: WorkerRequest) => workerCall<T>(runDir, id, request, 6000);
  const saved = () => unseal<WorkerState>(key, id + ":status", readFileSync(join(directory, "status.sealed"), "utf8"));
  const history = () => readEvents(join(directory, "events"), key, id).events;
  const loads = () => readFileSync(join(root, "loads"), "utf8");
  const exited = new Promise<number | null>(resolve => worker.once("exit", resolve));
  t.after(async () => {
    if (worker.exitCode === null && !worker.signalCode) {
      try {
        const pid = saved().pid;
        if (pid && alive(pid)) process.kill(-pid, "SIGKILL");
      } catch {}
      worker.kill("SIGKILL");
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  });
  await waitFor(async () => {
    if (worker.exitCode !== null || worker.signalCode) throw new Error(diagnostics || "The worker exited during bootstrap");
    return existsSync(join(directory, "status.sealed")) && history().some(event => event.data.prompt === "ready");
  }, Boolean, 25_000);
  const state = await call({ op: "state", screen: true });
  assert.equal(state.status, "running");
  assert.ok(state.pid);
  return { call, saved, history, loads, exited, pid: state.pid, state, directory, root, worker };
}

test("the headless worker records one encrypted delivery under the current lease with no terminal", { timeout }, async t => {
  const { call, saved, history, loads, exited, pid, state, directory } = await startWorker(t);
  assert.deepEqual(state.capabilities, { headlessStream: 1, inputControl: 1 });
  assert.equal(state.terminalSize, undefined);
  assert.equal(state.screen, "");
  assert.equal(loads(), "armed\n");
  const actor = { id: "controller", label: "Controller" };
  const lease = await call<ControlLease>({ op: "control", action: "claim", actor });
  const input = { op: "input", requestId: randomUUID(), text: "roundtrip 🐈", submit: true } as const;
  await assert.rejects(call(input), { code: "control-busy" });
  const owner = { id: "owner", label: "Owner" };
  const replacement = await call<ControlLease>({ op: "control", action: "claim", actor: owner, takeover: true });
  await assert.rejects(call({ ...input, actor, leaseId: lease.id }), { code: "control-lost" });
  const control = { actor: owner, leaseId: replacement.id };
  const screenOps: WorkerRequest[] = [
    { op: "snapshot" }, { op: "resize", cols: 90, rows: 25 },
    { op: "answer", promptId: 1, requestId: randomUUID(), option: 0 },
    { op: "key", key: "enter", requestId: randomUUID() },
  ];
  for (const op of screenOps) await assert.rejects(call(op), {
    code: "unsupported", message: "Headless sessions do not provide a terminal screen",
  });
  const request = { ...input, ...control };
  const receipt = await call<Receipt>(request);
  assert.equal(receipt.state, "delivered");
  assert.deepEqual(await call<Receipt>(request), receipt);
  await assert.rejects(call({ ...request, text: "different" }), /already belongs/);
  await waitFor(async () => saved(), value => value.attention.state === "turn-finished");
  const page = await call<ReturnType<typeof readEvents>>({ op: "events", after: 0 });
  assert.deepEqual(page.events, history());
  assert.deepEqual(page.events.map(e => e.seq), page.events.map((_, i) => i + 1));
  const data = (type: Event["type"]) => page.events.filter(e => e.type === type).map(e => e.data);
  assert.deepEqual(data("input-intent").map(d => d.requestId), [input.requestId]);
  assert.deepEqual(data("input-result"), [{ requestId: input.requestId, state: "delivered", message: input.text }]);
  assert.deepEqual(data("output"), [{ text: "echo " + input.text }]);
  assert.deepEqual(data("message"), [{ id: "a", role: "assistant", text: input.text }]);
  assert.deepEqual(data("usage").map(d => d.tokens), [{ input: 5, output: 8, cacheRead: 0, cacheWrite: 0, reasoning: 0 }]);
  assert.deepEqual(data("signal").map(d => [d.kind, d.source]), [["turn-start", "protocol"], ["turn-end", "protocol"]]);
  const journal = readFileSync(join(directory, "events", "0000000000.journal"), "utf8");
  assert.ok(!journal.includes(input.text));
  const stop = { op: "stop", requestId: randomUUID(), ...control } as const;
  const stopping = await call<Receipt>(stop);
  assert.equal(stopping.state, "delivered");
  assert.deepEqual(await call<Receipt>(stop), stopping);
  assert.equal(await exited, 0);
  assert.equal(alive(pid), false);
  assert.equal(saved().status, "exited");
  assert.equal(saved().control, null);
  assert.equal(saved().seq, history().length);
  assert.deepEqual(history().filter(e => e.type === "lifecycle" && e.data.status).map(e => e.data.status), ["starting", "running", "exited"]);
  assert.equal(history().at(-1)?.data.signal, "SIGKILL");
  assert.equal(loads(), "armed\n");
});

test("a fatal worker exception stops a detached provider that ignores SIGTERM", { timeout }, async t => {
  const { worker, pid, exited } = await startWorker(t);
  t.after(() => { if (alive(pid)) process.kill(-pid, "SIGKILL"); });
  assert.ok(worker.kill("SIGUSR2"));
  assert.equal(await exited, 1);
  assert.equal(alive(pid), false);
});

test("journal sync failure latches recording-error and stops the headless process", { timeout }, async t => {
  const { call, saved, exited, pid, history } = await startWorker(t, "journal-fault");
  const receipt = await call<Receipt>({ op: "input", requestId: randomUUID(), text: "fault", submit: true });
  assert.equal(receipt.state, "delivered");
  await waitFor(async () => saved(), state => state.status === "recording-error");
  assert.equal(await exited, 0);
  assert.equal(alive(pid), false);
  const state = saved();
  assert.equal(state.status, "recording-error");
  assert.equal(state.attention.state, "recording-error");
  assert.equal(state.seq, receipt.seq);
  assert.ok(history().every(event => event.data.kind !== "turn-end" && event.data.status !== "exited"));
});

test("a transient status save failure cannot become a successful exit", { timeout }, async t => {
  const { root, call, saved, exited, pid } = await startWorker(t);
  writeFileSync(join(root, "fail-status"), "");
  await assert.rejects(call({ op: "control", action: "claim", actor: { id: "owner", label: "Owner" } }),
    /Injected status write failure/);
  assert.equal(await exited, 0);
  assert.equal(alive(pid), false);
  assert.equal(saved().status, "recording-error");
  assert.equal(saved().attention.state, "recording-error");
});

test("stop retires a deferred call even if the group leader exits successfully", { timeout }, async t => {
  const { call, saved, history, exited } = await startWorker(t, "defer");
  assert.ok(history().every(event => event.data.kind !== "prompt-open"));
  const stop = await call<Receipt>({ op: "stop", requestId: randomUUID() });
  assert.equal(stop.state, "delivered");
  await waitFor(async () => saved(), state => state.status === "exited" || Boolean(state.permissionChannel?.waiting));
  assert.equal(saved().status, "exited");
  assert.equal(await exited, 0);
  assert.equal(saved().exitCode, 0);
  assert.equal(saved().permissionChannel?.waiting, undefined);
  const channel = history().flatMap(event => {
    const entry = event.data.permissionChannel as { event: string; callId: string; reason?: string } | undefined;
    return entry ? [[entry.event, entry.callId, entry.reason]] : [];
  });
  assert.deepEqual(channel, [["deferred", "call", undefined], ["retired", "call", "stopped"]]);
});
