import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { workerCall, type WorkerError } from "../packages/host/src/ipc.js";
import { readEvents, unseal } from "../packages/host/src/vault.js";
import { DEFAULT_TERMINAL_SIZE, readTerminalSizeIndex, TERMINAL_SIZE_INDEX_FILE } from "../packages/host/src/terminal-size.js";
import { waitFor } from "./helpers.js";
import type { Bootstrap, ControlLease, Event, Receipt, WorkerRequest, WorkerState } from "../packages/host/src/types.js";

const BURST = 4 * 1024 * 1024;
const HOST_CALL_TIMEOUT_MS = 4000;
const WAIT_MS = 60_000;
const AGENT = String.raw`
import { execFileSync } from "node:child_process";
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdout.write("READY\r\n");
let pending = "", row = 0;
const rows = size => {
  let text = "";
  while (text.length < size) {
    row++;
    text += "\x1b[3" + (row % 7 + 1) + "mROW " + row + " café 界 " + "lorem ipsum dolor sit amet ".repeat(3) + "\x1b[0m\r\n";
  }
  return text;
};
let burstOnResize;
process.stdout.on("resize", () => {
  if (burstOnResize) process.stdout.write(burstOnResize);
  burstOnResize = undefined;
});
process.stdin.on("data", data => {
  pending += data;
  let end;
  while ((end = pending.indexOf("\n")) >= 0) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    if (line.startsWith("flood ")) {
      const [delay, size] = line.slice(6).split(" ").map(Number);
      setTimeout(() => process.stdout.write(rows(size) + "BURST DONE\r\n", () => process.exit(0)), delay);
    } else if (line === "exit") process.stdout.write(rows(64 * 1024), () => setTimeout(() => process.stdout.write(rows(12 * 1024) + "BURST DONE\r\n", () => process.exit(0)), 300));
    else if (line === "size") {
      const [height, width] = execFileSync("stty", ["size"], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" }).trim().split(" ");
      process.stdout.write("SIZE " + width + "x" + height + "\r\n");
    } else if (line.startsWith("burst-on-resize ")) {
      burstOnResize = rows(Number(line.slice(16))) + "BURST DONE\r\n";
      process.stdout.write("ARMED\r\n");
    } else process.stdout.write(rows(Number(line)) + "BURST DONE\r\n");
  }
});
`;

function assertAnswersInTime(syncs: number, delayMs: number) {
  assert.ok(syncs > 0, "a state call waited for a journal sync");
  assert.ok(syncs * delayMs < HOST_CALL_TIMEOUT_MS, `a state call waited for ${syncs} syncs of ${delayMs} ms, past the host's ${HOST_CALL_TIMEOUT_MS} ms timeout`);
}

async function start(env: Record<string, string>) {
  const root = mkdtempSync("/tmp/inf-flush-");
  const id = randomUUID();
  const key = randomBytes(32);
  const runDir = join(root, "run");
  const stateDir = join(root, "state");
  const report = join(root, "journal-sync.json");
  mkdirSync(runDir);
  writeFileSync(join(root, "agent.mjs"), AGENT);
  const bootstrap: Bootstrap = {
    session: { id, provider: "demo", title: "Output flush", projectId: "fixture", cwd: root, createdAt: new Date().toISOString(), status: "starting", contextVersion: 0, context: "", initialPrompt: "", runtime: { id: randomUUID(), location: "cloud", transport: "pty" } },
    profile: { command: process.execPath, args: [join(root, "agent.mjs")] },
    runDir, stateDir, key: key.toString("base64"), prompt: "",
    attention: { idleAfterMs: 60_000, hooks: { claude: true, codex: true } },
  };
  const worker = spawn(process.execPath, ["--import", "tsx", resolve("packages/host/src/worker.ts")], {
    stdio: ["pipe", "ignore", "pipe"],
    env: {
      ...process.env, ...env, INFINITE_TEST_JOURNAL_SYNC_REPORT: report,
      NODE_OPTIONS: ["journal-sync.mjs", "terminal-drain.mjs"].map(file => `--import=${pathToFileURL(resolve("tests/fixtures", file)).href}`).join(" "),
    },
  });
  let diagnostics = "";
  worker.stderr.on("data", data => { diagnostics += data; });
  worker.stdin.end(JSON.stringify(bootstrap));
  const call = <T = WorkerState>(request: WorkerRequest, timeout = WAIT_MS) => workerCall<T>(runDir, id, request, timeout);
  const read = (type: Event["type"]) => {
    const events: Event[] = [];
    for (let cursor = 0, more = true; more;) {
      const page = readEvents(join(stateDir, "sessions", id, "events"), key, id, cursor, 200, new Set([type]));
      events.push(...page.events);
      cursor = page.cursor;
      more = page.more;
    }
    return events;
  };
  const output = () => read("output").map(event => String(event.data.text));
  const sizes = async () => {
    await call<Receipt>({ op: "raw", requestId: randomUUID(), text: "size\n" });
    const { screen } = await waitFor(() => call({ op: "state", screen: true }), state => /SIZE \d+x\d+/.test(state.screen), WAIT_MS);
    const [, cols, rows] = /SIZE (\d+)x(\d+)/.exec(screen)!;
    const index = readTerminalSizeIndex(join(stateDir, "sessions", id, TERMINAL_SIZE_INDEX_FILE), key, id).entries.at(-1);
    return {
      program: { cols: Number(cols), rows: Number(rows) },
      state: (await call({ op: "state" })).terminalSize,
      index: index && { cols: index.cols, rows: index.rows },
      resizes: read("lifecycle").filter(event => event.data.event === "resize").length,
    };
  };
  const synced = () => JSON.parse(readFileSync(report, "utf8")) as { synced: number; largest: number; syncs: number; syncsAtAnswer: number };
  let mostSyncs = 0;
  const readScreen = async () => {
    const before = synced().syncs;
    const { screen } = await call({ op: "state", screen: true });
    mostSyncs = Math.max(mostSyncs, synced().syncsAtAnswer - before);
    return screen;
  };
  const stop = async (agent?: number) => {
    if (agent) try { process.kill(agent, "SIGKILL"); } catch {}
    try {
      const actor = { id: "test-cleanup", label: "Cleanup" };
      const lease = await call<ControlLease>({ op: "control", action: "claim", actor, takeover: true }, HOST_CALL_TIMEOUT_MS);
      await call({ op: "stop", requestId: randomUUID(), actor, leaseId: lease.id }, HOST_CALL_TIMEOUT_MS);
    } catch {}
    if (worker.exitCode === null && worker.signalCode === null)
      await Promise.race([new Promise(resolve => worker.once("exit", resolve)), new Promise(resolve => setTimeout(resolve, 3500))]);
    worker.kill();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    await waitFor(async () => {
      try { return await call({ op: "state", screen: true }); }
      catch (error) { if (worker.exitCode !== null) throw new Error(diagnostics || String(error)); return undefined; }
    }, state => Boolean(state?.screen.includes("READY")), WAIT_MS);
  } catch (error) { await stop(); throw error; }
  return {
    call, output, sizes, stop, synced, readScreen,
    mostSyncs: () => mostSyncs,
    burst: (size: number) => call<Receipt>({ op: "raw", requestId: randomUUID(), text: `${size}\n` }),
    journal: () => {
      const events: Event[] = [];
      for (let cursor = 0, more = true; more;) {
        const page = readEvents(join(stateDir, "sessions", id, "events"), key, id, cursor, 200);
        events.push(...page.events);
        cursor = page.cursor;
        more = page.more;
      }
      return events;
    },
    saved: () => unseal<WorkerState>(key, `${id}:status`, readFileSync(join(stateDir, "sessions", id, "status.sealed"), "utf8")),
  };
}

test("a 4 MiB output burst on a slow journal disk is synced in bounded flushes while state calls answer within the host's timeout", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_JOURNAL_SYNC_DELAY_MS: "100" });
  try {
    await worker.burst(BURST);
    const failures: string[] = [];
    const until = Date.now() + 120_000;
    let screen = "";
    while (!screen.includes("BURST DONE") && !failures.length && Date.now() < until) {
      try { screen = await worker.readScreen(); }
      catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(failures, []);
    assert.match(screen, /BURST DONE/);
    assertAnswersInTime(worker.mostSyncs(), 100);
    await waitFor(async () => worker.output().join("").includes("BURST DONE"), Boolean, WAIT_MS);
    const chunks = worker.output();
    assert.ok(chunks.join("").length > BURST, "the whole burst is recorded");
    assert.ok(chunks.every(text => text.length <= 8192), "output events keep their 8192-character chunks");
    assert.ok(worker.synced().largest > 1, "a flush syncs its output events together, not one at a time");
    assert.ok(worker.synced().largest <= 40, `one sync holds at most 256 Ki characters of output plus one read, not ${worker.synced().largest} events`);
  } finally {
    await worker.stop();
  }
});

test("a full snapshot queue on a slow journal disk is released in order while state calls answer between its flushes", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_JOURNAL_SYNC_DELAY_MS: "700", INFINITE_TEST_TERMINAL_DRAIN_DELAY_MS: "900" });
  try {
    await worker.burst(BURST);
    const failures: string[] = [];
    const until = Date.now() + 120_000;
    let screen = "", refused = 0;
    const running = () => !screen.includes("BURST DONE") && !failures.length && Date.now() < until;
    await Promise.all([
      (async () => {
        while (running()) {
          try { screen = await worker.readScreen(); }
          catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      })(),
      (async () => {
        while (running()) {
          try { await worker.call({ op: "snapshot" }); }
          catch (error) {
            if ((error as WorkerError).code === "snapshot-unavailable") refused++;
            else failures.push(error instanceof Error ? error.message : String(error));
          }
        }
      })(),
    ]);
    assert.deepEqual(failures, []);
    assertAnswersInTime(worker.mostSyncs(), 700);
    assert.ok(refused > 0, "a snapshot's output queue filled before the renderer drained");
    await waitFor(async () => worker.output().join("").includes("BURST DONE"), Boolean, WAIT_MS);
    const rows = [...worker.output().join("").matchAll(/ROW (\d+) /g)].map(match => Number(match[1]));
    assert.ok(rows.length > 1000 && rows.every((row, index) => row === index + 1), "every row is recorded once, in order");
  } finally {
    await worker.stop();
  }
});

test("a child's last output, written while a journal sync blocks the worker just before it exits, is recorded", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_JOURNAL_SYNC_DELAY_MS: "700" });
  try {
    await worker.call<Receipt>({ op: "raw", requestId: randomUUID(), text: "exit\n" });
    const saved = await waitFor(async () => worker.saved(), state => state.exitCode !== undefined, WAIT_MS);
    assert.equal(saved.status, "exited");
    assert.equal(saved.exitCode, 0);
    const text = worker.output().join("");
    const rows = [...text.matchAll(/ROW (\d+) /g)].map(match => Number(match[1]));
    assert.match(text, /BURST DONE/, "the child's last line is recorded");
    assert.ok(rows.length > 500 && rows.every((row, index) => row === index + 1), "every row is recorded once, in order");
  } finally {
    await worker.stop();
  }
});

test("a child that exits while a full snapshot queue is released keeps the output it wrote before exiting", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_JOURNAL_SYNC_DELAY_MS: "700", INFINITE_TEST_TERMINAL_DRAIN_DELAY_MS: "900" });
  try {
    await worker.call<Receipt>({ op: "raw", requestId: randomUUID(), text: `flood 1100 ${2 * 1024 * 1024 + 16 * 1024}\n` });
    try { await worker.call({ op: "snapshot" }); }
    catch (error) { if ((error as WorkerError).code !== "snapshot-unavailable") throw error; }
    const saved = await waitFor(async () => worker.saved(), state => state.exitCode !== undefined, WAIT_MS);
    assert.equal(saved.status, "exited");
    const text = worker.output().join("");
    const rows = [...text.matchAll(/ROW (\d+) /g)].map(match => Number(match[1]));
    assert.match(text, /BURST DONE/, "the child's last line is recorded");
    assert.ok(rows.every((row, index) => row === index + 1), "every row is recorded once, in order");
  } finally {
    await worker.stop();
  }
});

test("a failed journal sync during an output flush enters recording-error and reports none of that flush", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_JOURNAL_SYNC_FAIL: "1" });
  let agent: number | undefined;
  try {
    agent = (await worker.call({ op: "state" })).pid;
    await worker.burst(256 * 1024);
    const state = await waitFor(() => worker.call({ op: "state" }), state => state.status === "recording-error", WAIT_MS);
    assert.equal(state.seq, worker.synced().synced, "the worker reports only events whose sync succeeded");
  } finally {
    await worker.stop(agent);
  }
});

test("after a failed sync the journal takes no more events, so it reads end to end once the disk recovers, and the child's exit is still saved", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_JOURNAL_SYNC_FAIL: "once" });
  let agent: number | undefined;
  try {
    agent = (await worker.call({ op: "state" })).pid;
    await worker.burst(1024 * 1024);
    const failed = await waitFor(() => worker.call({ op: "state" }), state => state.status === "recording-error", WAIT_MS);
    await new Promise(resolve => setTimeout(resolve, 600));
    const later = await worker.call({ op: "state" });
    assert.deepEqual([later.status, later.seq], ["recording-error", failed.seq]);
    const events = worker.journal();
    assert.deepEqual(events.map(event => event.seq), events.map((_, index) => index + 1));
    process.kill(agent!, "SIGKILL");
    const saved = await waitFor(async () => worker.saved(), state => state.exitCode !== undefined, WAIT_MS);
    assert.equal(saved.status, "recording-error");
    assert.equal(worker.journal().length, events.length);
  } finally {
    await worker.stop(agent);
  }
});

test("a resize refused by a full output queue leaves the program, the worker's state, the journal and the size index at the old size", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_TERMINAL_DRAIN_DELAY_MS: "5000" });
  try {
    await worker.call<Receipt>({ op: "raw", requestId: randomUUID(), text: `burst-on-resize ${BURST}\n` });
    await waitFor(() => worker.call({ op: "state", screen: true }), state => state.screen.includes("ARMED"), WAIT_MS);
    await assert.rejects(worker.call({ op: "resize", cols: 100, rows: 30 }), { message: "Snapshot output queue is full" });
    const old = { ...DEFAULT_TERMINAL_SIZE };
    assert.deepEqual(await worker.sizes(), { program: old, state: old, index: old, resizes: 0 });
  } finally {
    await worker.stop();
  }
});

test("a resize refused at the drain deadline leaves the program, the worker's state, the journal and the size index at the last applied size", { timeout: 180_000 }, async () => {
  const worker = await start({ INFINITE_TEST_TERMINAL_DRAIN_DELAY_MS: "1500", INFINITE_TEST_TERMINAL_DRAIN_FAST: "1" });
  try {
    await worker.call({ op: "resize", cols: 110, rows: 31 });
    await assert.rejects(worker.call({ op: "resize", cols: 100, rows: 30 }), { message: "Terminal renderer is busy" });
    const applied = { cols: 110, rows: 31 };
    assert.deepEqual(await worker.sizes(), { program: applied, state: applied, index: applied, resizes: 1 });
  } finally {
    await worker.stop();
  }
});
