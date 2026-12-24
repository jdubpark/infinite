import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  adaptInputEvent,
  keyEventToDecisionKeyInput,
} from "../packages/tui/src/runtime/key-adapter.js";
import {
  parseMentions,
  parseSlashCommand,
  planComposerMutation,
  planSlashExecution,
  stripScopeMentions,
} from "../packages/tui/src/runtime/slash.js";
import {
  formatExitReceipt,
  runWorkbenchLoop,
  type WorkbenchInputStream,
  type WorkbenchOutputStream,
} from "../packages/tui/src/runtime/runner.js";
import { ComposerController } from "../packages/tui/src/state/composer.js";
import { DECISION_DRIFT_NOTICE } from "../packages/tui/src/state/decision-queue.js";
import { createInitialWorkbenchState, reduceWorkbench } from "../packages/tui/src/state/store.js";
import { createFreshnessState } from "../packages/tui/src/state/sync.js";
import type {
  BoardSnapshot,
  DecisionQueueSnapshot,
  QueueDecision,
  WorkbenchApi,
  WorkbenchState,
} from "../packages/tui/src/state/types.js";
import { VirtualTerminal } from "../packages/tui/src/testing/virtual-terminal.js";
import {
  adaptClientApiToWorkbenchApi,
  formatUnpairedTtyHint,
  handleBareTtyEntry,
  handleTuiClientCommand,
  parseOpenTarget,
  shouldUseNativeTui,
} from "../packages/host/src/tui-bridge.js";
import { parseClientArgs } from "../packages/host/src/client.js";
import type { ClientApi, ClientConfig } from "../packages/host/src/client-api.js";

class MockTtyInput extends EventEmitter implements WorkbenchInputStream {
  isTTY = true;
  rawMode = false;
  paused = false;
  resumed = false;
  encoding: BufferEncoding | null = null;

  setRawMode(mode: boolean): void {
    this.rawMode = mode;
  }

  resume(): void {
    this.paused = false;
    this.resumed = true;
  }

  pause(): void {
    this.paused = true;
  }

  setEncoding(encoding: BufferEncoding): void {
    this.encoding = encoding;
  }

  send(chunk: string): void {
    this.emit("data", chunk);
  }
}

class MockTtyOutput extends EventEmitter implements WorkbenchOutputStream {
  isTTY = true;
  columns: number;
  rows: number;
  readonly chunks: string[] = [];
  readonly vt: VirtualTerminal;
  onWriteHook?: (chunk: string) => void;

  constructor(cols = 100, rows = 30) {
    super();
    this.columns = cols;
    this.rows = rows;
    this.vt = new VirtualTerminal(cols, rows);
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    this.vt.feed(chunk);
    this.onWriteHook?.(chunk);
    return true;
  }

  allOutput(): string {
    return this.chunks.join("");
  }
}

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

function makeMockApi(options: {
  board?: BoardSnapshot;
  decisions?: DecisionQueueSnapshot;
  sessions?: unknown[];
  delayMs?: number;
  onGet?: (path: string) => Promise<unknown> | unknown;
  onPost?: (path: string, body: unknown, attempt: number) => Promise<unknown> | unknown;
} = {}): { api: WorkbenchApi; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const postAttempts = new Map<string, number>();
  const wait = async (ms: number, signal?: AbortSignal) => {
    if (ms <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      if (signal) {
        const onAbort = () => { clearTimeout(timer); reject(new Error("aborted")); };
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  };
  const api: WorkbenchApi = {
    async request(path, body, signal, _headers, method) {
      requests.push({ method: method ?? (body === undefined ? "GET" : "POST"), path, body });
      if (options.delayMs) await wait(options.delayMs, signal);
      if (path.startsWith("/events")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
            const close = () => { try { controller.close(); } catch { return; } };
            if (signal?.aborted) close();
            else signal?.addEventListener("abort", close, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return new Response("", { status: 200 });
    },
    async json<T>(path: string, body?: unknown, signal?: AbortSignal, _headers?: Record<string, string>, method?: string): Promise<T> {
      const resolvedMethod = method ?? (body === undefined ? "GET" : "POST");
      requests.push({ method: resolvedMethod, path, body });
      if (options.delayMs) await wait(options.delayMs, signal);
      if (resolvedMethod !== "GET") {
        const attempt = (postAttempts.get(path) ?? 0) + 1;
        postAttempts.set(path, attempt);
        if (options.onPost) {
          return (await options.onPost(path, body, attempt)) as T;
        }
        return { ok: true, id: `created-${attempt}` } as T;
      }
      if (options.onGet) {
        const custom = await options.onGet(path);
        if (custom !== undefined) return custom as T;
      }
      if (path === "/board") return (options.board ?? { items: [] }) as T;
      if (path === "/decision-queue" || path === "/decisions") return (options.decisions ?? { decisions: [] }) as T;
      if (path === "/sessions") return ({ sessions: options.sessions ?? [] }) as T;
      if (path === "/resources") return ({ capturedAt: "2026-12-16T00:00:00Z", cpuPercent: 12.5 }) as T;
      return {} as T;
    },
  };
  return { api, requests };
}

function makeLiveState(overrides: Partial<Parameters<typeof createInitialWorkbenchState>[0]> = {}): WorkbenchState {
  const base = createInitialWorkbenchState({
    role: "owner",
    activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
    ...overrides,
  });
  return reduceWorkbench(base, { type: "freshness-event", event: { type: "sync-ok", now: 1000 } });
}

function makeDestructiveDecision(): QueueDecision {
  return {
    kind: "session",
    key: "session:sess-1:prompt:7",
    since: "2026-12-16T00:00:00Z",
    origin: { id: "sess-1", title: "Shell worker", projectId: "proj-1" },
    answerPath: "/sessions/sess-1/prompt",
    prompt: {
      id: 7,
      kind: "permission",
      title: "Run rm -rf /tmp/build?",
      options: [
        { index: 0, label: "Allow once", role: "accept" },
        { index: 1, label: "Reject", role: "reject" },
      ],
      acceptsText: false,
      destructive: { pattern: "rm -rf" },
      source: "hook",
    },
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("key-adapter maps lowercase decoder names to DOM decision keys and routes destructive confirmation typing", () => {
  const noMods = { shift: false, ctrl: false, alt: false, meta: false };
  assert.deepEqual(
    keyEventToDecisionKeyInput({ type: "key", name: "enter", modifiers: noMods, protocol: "legacy", raw: "\r" }),
    { key: "Enter", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false },
  );
  assert.deepEqual(
    keyEventToDecisionKeyInput({ type: "key", name: "escape", modifiers: noMods, protocol: "legacy", raw: "\x1b" }),
    { key: "Escape", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false },
  );
  assert.deepEqual(
    keyEventToDecisionKeyInput({ type: "key", name: "backspace", modifiers: noMods, protocol: "legacy", raw: "\x7f" }),
    { key: "Backspace", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false },
  );
  assert.deepEqual(
    keyEventToDecisionKeyInput({ type: "key", name: "up", modifiers: noMods, protocol: "legacy", raw: "\x1b[A" }),
    { key: "ArrowUp", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false },
  );
  assert.deepEqual(
    keyEventToDecisionKeyInput({ type: "key", name: "down", modifiers: noMods, protocol: "legacy", raw: "\x1b[B" }),
    { key: "ArrowDown", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false },
  );

  let state = makeLiveState({ initialWorkspace: "decisions" });
  state = reduceWorkbench(state, { type: "decision-queue-snapshot", queue: { decisions: [makeDestructiveDecision()] } });
  state = reduceWorkbench(state, {
    type: "decision-key",
    input: { key: "A", shiftKey: true },
    now: 2000,
    sessionStatus: "running",
  });
  assert.ok(state.decisions.destructiveConfirm);
  const emptyComposer = new ComposerController().getState();

  const typed = adaptInputEvent(
    { type: "key", name: "q", text: "q", modifiers: noMods, protocol: "legacy", raw: "q" },
    state,
    emptyComposer,
    { now: 2001 },
  );
  assert.equal(typed.length, 1);
  assert.equal(typed[0]!.kind, "store");
  if (typed[0]!.kind === "store") {
    assert.equal(typed[0]!.action.type, "decision-key");
    if (typed[0]!.action.type === "decision-key") {
      assert.equal(typed[0]!.action.input.key, "q");
    }
  }

  const ctrlC = adaptInputEvent(
    { type: "key", name: "c", modifiers: { ...noMods, ctrl: true }, protocol: "legacy", raw: "\x03" },
    state,
    emptyComposer,
    { now: 2002 },
  );
  assert.equal(ctrlC.length, 1);
  assert.equal(ctrlC[0]!.kind, "store");
  if (ctrlC[0]!.kind === "store" && ctrlC[0]!.action.type === "decision-key") {
    assert.equal(ctrlC[0]!.action.input.key, "Escape");
  }

  const pasted = adaptInputEvent(
    { type: "paste", text: "allow", raw: "\x1b[200~allow\x1b[201~" },
    state,
    emptyComposer,
    { now: 2003 },
  );
  assert.equal(pasted.length, 0);
});

test("slash commands plan missions, halts and fuse actions, and refuse a mission while stale", () => {
  const parsed = parseSlashCommand("/mission @project:proj-2 Ship native TUI");
  assert.ok(parsed);
  assert.equal(parsed.name, "mission");
  assert.equal(parsed.rawArgs, "@project:proj-2 Ship native TUI");
  const mentions = parseMentions(parsed.rawArgs);
  assert.deepEqual(mentions, [{ scope: "project", value: "proj-2", raw: "@project:proj-2", start: 0, end: 15 }]);
  assert.equal(stripScopeMentions(parsed.rawArgs), "Ship native TUI");

  const staleFreshness = { ...createFreshnessState(), phase: "stale" as const, connected: false, mutationsAllowed: false, visuallyStale: true };

  const liveState = makeLiveState({
    projects: [
      { id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] },
      { id: "proj-2", name: "Beta", repoProjectIds: ["repo-2"] },
    ],
  });
  const missionPlan = planSlashExecution("/mission @project:proj-2 Ship native TUI", liveState);
  assert.equal(missionPlan.kind, "mutation");
  if (missionPlan.kind === "mutation") {
    assert.equal(missionPlan.mutation.path, "/missions");
    assert.equal(missionPlan.mutation.payload.groupId, "proj-2");
    assert.equal(missionPlan.mutation.payload.objective, "Ship native TUI");
  }
  const composed = planComposerMutation({ ...liveState, activeProjectId: "proj-2" }, "Ship native TUI", "req-1", 1000);
  assert.equal(composed.ok, true);
  if (composed.ok) assert.equal(composed.mutation.payload.groupId, "proj-2", "an ordinary mission goes to the selected group");

  const haltPlan = planSlashExecution("/halt on --host Maintenance", liveState);
  assert.equal(haltPlan.kind, "confirm");
  if (haltPlan.kind === "confirm") {
    assert.equal(haltPlan.overlay.actionTag, "halt-engage");
    assert.deepEqual(haltPlan.overlay.payload, { scope: "host", reason: "Maintenance" });
  }

  const fusePlan = planSlashExecution("/fuse close --host", liveState);
  assert.equal(fusePlan.kind, "confirm");
  if (fusePlan.kind === "confirm") {
    assert.equal(fusePlan.overlay.actionTag, "fuse-close");
    assert.deepEqual(fusePlan.overlay.payload, { scope: "host" });
  }

  const staleState = { ...liveState, freshness: staleFreshness };
  const blockedPlan = planSlashExecution("/mission Ship while offline", staleState);
  assert.equal(blockedPlan.kind, "error");
});

test("runWorkbenchLoop pauses stdin on early abort during terminal appearance probe", async () => {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(80, 24);
  const { api } = makeMockApi();
  const abort = new AbortController();
  setTimeout(() => {
    stdin.send("\x1b]11;rgb:ffff/ffff/ffff\x07");
    abort.abort();
  }, 5);

  const result = await runWorkbenchLoop({
    api,
    stdin,
    stdout,
    probeAppearance: true,
    probeTimeoutMs: 50,
    syncEnabled: false,
    installSignalHandlers: false,
    signal: abort.signal,
  });

  assert.equal(result.exitReason, "abort");
  assert.equal(stdin.paused, true);
});

test("runWorkbenchLoop locks uncertain send without auto-retry and reuses requestId on manual Enter retry", async () => {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(100, 30);
  const abort = new AbortController();
  const missionPosts: Record<string, unknown>[] = [];
  const { api } = makeMockApi({
    onPost(path, body, attempt) {
      if (path === "/missions") {
        missionPosts.push(body as Record<string, unknown>);
        if (attempt === 1) {
          const error = new Error("Service temporarily unavailable") as Error & { status?: number };
          error.status = 503;
          throw error;
        }
        return { id: "mission-1" };
      }
      return { ok: true };
    },
  });
  let latestState: WorkbenchState | null = null;

  const runPromise = runWorkbenchLoop({
    api,
    stdin,
    stdout,
    role: "owner",
    activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha" }],
    probeAppearance: false,
    syncEnabled: true,
    installSignalHandlers: false,
    signal: abort.signal,
    onStateChange: next => { latestState = next; },
  });

  try {
    await waitForCondition(() => Boolean(latestState?.freshness.mutationsAllowed && stdout.vt.syncFramesCount >= 1));
    stdin.send("i");
    stdin.send("Ship guarded fix");
    stdin.send("\r");

    await waitForCondition(() => Boolean(latestState && Object.values(latestState.mutations.entries).some(e => e.state === "uncertain")));
    assert.equal(missionPosts.length, 1);
    const firstRequestId = missionPosts[0]!.requestId;

    stdin.send("extra");
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(missionPosts.length, 1);

    stdin.send("\r");
    await waitForCondition(() => missionPosts.length === 2);
    assert.equal(missionPosts[1]!.requestId, firstRequestId);
    assert.equal(missionPosts[1]!.objective, "Ship guarded fix");
    await waitForCondition(() => Boolean(latestState && Object.keys(latestState.mutations.entries).length === 0));

    stdin.send("\x1b");
    await new Promise(resolve => setTimeout(resolve, 40));
    stdin.send("q");
    await runPromise;
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});

test("runWorkbenchLoop suspends for PTY handoff and pager then invalidates buffer for full redraw", async () => {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(100, 30);
  const abort = new AbortController();
  const { api } = makeMockApi();
  const handoffs: string[] = [];
  const pagerDocs: string[] = [];
  let sawAltExitBeforeHandoff = false;
  let sawAltExitBeforePager = false;

  const runPromise = runWorkbenchLoop({
    api,
    stdin,
    stdout,
    initialWorkspace: "sessions",
    initialDeepView: { kind: "session", sessionId: "sess-42", tab: "chat" },
    role: "owner",
    probeAppearance: false,
    syncEnabled: false,
    installSignalHandlers: false,
    signal: abort.signal,
    onPtyHandoff: async req => {
      sawAltExitBeforeHandoff = stdout.allOutput().includes("\x1b[?1049l");
      handoffs.push(`${req.sessionId}:${req.reason}`);
    },
    onOpenPager: async doc => {
      sawAltExitBeforePager = stdout.allOutput().includes("\x1b[?1049l");
      pagerDocs.push(doc.title);
    },
  });

  try {
    await waitForCondition(() => stdout.vt.syncFramesCount >= 1);
    const framesBeforeHandoff = stdout.vt.syncFramesCount;
    const bytesBeforeHandoff = stdout.vt.bytesReceived;

    stdin.send("\x07");
    await waitForCondition(() => handoffs.length === 1 && stdout.vt.syncFramesCount > framesBeforeHandoff);
    assert.equal(sawAltExitBeforeHandoff, true);
    assert.equal(handoffs[0], "sess-42:attach");
    assert.ok(stdout.vt.bytesReceived > bytesBeforeHandoff + 100);

    const framesBeforePager = stdout.vt.syncFramesCount;
    stdin.send("\x19");
    await waitForCondition(() => pagerDocs.length === 1 && stdout.vt.syncFramesCount > framesBeforePager);
    assert.equal(sawAltExitBeforePager, true);
    assert.ok(pagerDocs[0]!.length > 0);

    const expectedReceipt = formatExitReceipt(makeLiveState({
      initialWorkspace: "sessions",
      initialDeepView: { kind: "session", sessionId: "sess-42", tab: "chat" },
    }));
    stdin.send("\x1b");
    await new Promise(resolve => setTimeout(resolve, 40));
    stdin.send("q");
    const result = await runPromise;
    assert.equal(result.receipt, expectedReceipt);
    assert.equal(formatExitReceipt(makeLiveState()), "Closed Infinite board. Reopen: infinite board");
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});

test("local composer typing stays under 8ms p95 under 1000ms simulated network RTT", async () => {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(100, 30);
  const abort = new AbortController();
  const { api, requests } = makeMockApi({ delayMs: 1000 });

  const runPromise = runWorkbenchLoop({
    api,
    stdin,
    stdout,
    role: "owner",
    activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha" }],
    probeAppearance: false,
    syncEnabled: true,
    installSignalHandlers: false,
    signal: abort.signal,
  });

  try {
    await waitForCondition(() => stdout.vt.syncFramesCount >= 1);
    stdin.send("i");
    await new Promise(resolve => setTimeout(resolve, 10));

    const samples: number[] = [];
    const typed = "hello world 12345678";
    for (const ch of typed) {
      let flushedAt = 0;
      stdout.onWriteHook = chunk => {
        if (chunk.includes("\x1b[?2026l") && flushedAt === 0) {
          flushedAt = performance.now();
        }
      };
      const started = performance.now();
      stdin.send(ch);
      stdout.onWriteHook = undefined;
      assert.ok(flushedAt > 0, `expected immediate frame flush for '${ch}'`);
      samples.push(flushedAt - started);
    }

    samples.sort((a, b) => a - b);
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))]!;
    assert.ok(p95 < 8, `expected p95 < 8ms, got ${p95.toFixed(2)}ms`);
    assert.equal(requests.filter(r => r.method !== "GET").length, 0);

    stdin.send("\x03");
    stdin.send("\x03");
    stdin.send("\x03");
    const result = await runPromise;
    assert.equal(result.exitReason, "double-ctrl-c");
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});

test("tui-bridge gates TTY cleanly, handles unpaired TTY hint, normalizes /resources, and routes CLI commands", async () => {
  assert.equal(shouldUseNativeTui({ stdin: { isTTY: true }, stdout: { isTTY: true }, env: {} }), true);
  assert.equal(shouldUseNativeTui({ stdin: { isTTY: false }, stdout: { isTTY: true }, env: {} }), false);
  assert.equal(shouldUseNativeTui({ stdin: { isTTY: true }, stdout: { isTTY: false }, env: {} }), false);
  assert.equal(shouldUseNativeTui({ stdin: { isTTY: true }, stdout: { isTTY: true }, json: true, env: {} }), false);
  assert.equal(shouldUseNativeTui({ stdin: { isTTY: true }, stdout: { isTTY: true }, runtimeOverride: true, env: {} }), false);
  assert.equal(shouldUseNativeTui({ stdin: { isTTY: true }, stdout: { isTTY: true }, env: { INFINITE_LEGACY_TUI: "1" } }), false);

  const requestedPaths: string[] = [];
  const clientApi: ClientApi = {
    async request(path) {
      requestedPaths.push(path);
      return new Response("{}", { status: 200 });
    },
    async json<T>(path: string): Promise<T> {
      requestedPaths.push(path);
      if (path === "/machine/resources") {
        return {
          capturedAt: "2026-12-16T01:02:03Z",
          cpu: { logicalCount: 8, usagePercent: 37.5, loadAverage: [1, 1, 1] },
          memory: { totalBytes: 10_000, availableBytes: 2_500, availableKind: "available" },
        } as T;
      }
      if (path === "/decision-queue") return { decisions: [] } as T;
      if (path === "/board") return { items: [] } as T;
      if (path === "/me") return { role: "owner", projects: [{ id: "p1", name: "One" }] } as T;
      if (path === "/project-groups") return { groups: [{ id: "g1", name: "Group 1", repos: [{ projectId: "p1", checkouts: [] }] }] } as T;
      return {} as T;
    },
  };

  const adapted = adaptClientApiToWorkbenchApi(clientApi);
  const resources = await adapted.json<{ capturedAt: string; cpuPercent?: number; memoryUsedBytes?: number; memoryTotalBytes?: number }>("/resources");
  assert.equal(requestedPaths[0], "/machine/resources");
  assert.equal(resources.cpuPercent, 37.5);
  assert.equal(resources.memoryTotalBytes, 10_000);
  assert.equal(resources.memoryUsedBytes, 7_500);

  const tempDir = mkdtempSync(join(tmpdir(), "infinite-tui-bridge-"));
  try {
    const missingConfig = join(tempDir, "client.json");
    assert.equal(await handleBareTtyEntry([], { stdin: { isTTY: false }, stdout: { isTTY: false, write: () => true }, configPath: missingConfig, env: {} }), false);
    let printed = "";
    assert.equal(await handleBareTtyEntry([], { stdin: { isTTY: true }, stdout: { isTTY: true, write: chunk => { printed += chunk; return true; } }, configPath: missingConfig, env: {} }), true);
    assert.equal(printed, `${formatUnpairedTtyHint(missingConfig)}\n`);
    assert.ok(printed.includes("infinite pair https://HOST --token-file FILE"));
    assert.ok(printed.includes("infinite --help"));
    assert.ok(printed.split("\n").length < 15);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  assert.deepEqual(parseOpenTarget(["decisions"]), { workspace: "decisions" });
  assert.deepEqual(parseOpenTarget(["team", "team-7"], { "--logs": true }), { workspace: "board", deepView: { kind: "team", teamId: "team-7", tab: "live" } });
  assert.deepEqual(parseOpenTarget(["mission", "m-9"]), { workspace: "board", deepView: { kind: "mission", missionId: "m-9" } });
  assert.deepEqual(parseOpenTarget(["session", "s-3"]), { workspace: "sessions", deepView: { kind: "session", sessionId: "s-3", tab: "chat" } });

  const parsedDecisions = parseClientArgs(["decisions", "--project", "g1", "--no-mouse"]);
  assert.equal(parsedDecisions.command, "decisions");
  assert.equal(parsedDecisions.options["--project"], "g1");
  assert.equal(parsedDecisions.options["--no-mouse"], true);

  const parsedOpen = parseClientArgs(["open", "team", "team-7", "--no-mouse"]);
  assert.equal(parsedOpen.command, "open");
  assert.deepEqual(parsedOpen.args, ["team", "team-7"]);

  const config: ClientConfig = { origin: "https://example.invalid", token: "a".repeat(40) };
  const fakeCfg = "/home/dev/.config/infinite/client.json";
  const nonTtyGate = { stdin: { isTTY: false }, stdout: { isTTY: false }, env: {} };
  let launchedOptions: unknown = null;
  await handleTuiClientCommand("open", ["team", "team-7"], { "--no-mouse": true }, config, clientApi, fakeCfg, { stdin: { isTTY: true }, stdout: { isTTY: true }, env: {} }, async opts => {
    launchedOptions = opts;
    return { exitReason: "quit", receipt: "Detached from team team-7. Reopen: infinite team watch team-7", finalState: makeLiveState(), framesRendered: 1 };
  });
  assert.ok(launchedOptions);
  assert.deepEqual((launchedOptions as { initialDeepView?: unknown }).initialDeepView, { kind: "team", teamId: "team-7", tab: "board" });
  assert.equal((launchedOptions as { mouse?: boolean }).mouse, false);

  await assert.rejects(() => handleTuiClientCommand("open", ["board"], {}, config, clientApi, fakeCfg, nonTtyGate), /requires an interactive terminal/);

  const capturedLogs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { capturedLogs.push(args.join(" ")); };
  try {
    await handleTuiClientCommand("decisions", [], {}, config, clientApi, fakeCfg, nonTtyGate);
    await handleTuiClientCommand("swarm", [], {}, config, clientApi, fakeCfg, nonTtyGate);
  } finally {
    console.log = origLog;
  }
  assert.deepEqual(capturedLogs, ["No open decisions.", "No active swarm units."]);
});

test("session-create omits generatedTitle unless true, resolves repo projectId, and sends prompt from Board composer", () => {
  const liveState = makeLiveState({
    activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
  });
  const slashWithPrompt = planSlashExecution("/claude Inspect repo", liveState);
  assert.equal(slashWithPrompt.kind, "mutation");
  if (slashWithPrompt.kind === "mutation") {
    assert.equal(slashWithPrompt.mutation.payload.projectId, "repo-1");
    assert.equal("generatedTitle" in slashWithPrompt.mutation.payload, false);
    assert.deepEqual(slashWithPrompt.mutation.payload.nativeArgs, ["Inspect", "repo"]);
  }
  const slashEmpty = planSlashExecution("/claude", liveState);
  assert.equal(slashEmpty.kind, "mutation");
  if (slashEmpty.kind === "mutation") {
    assert.equal(slashEmpty.mutation.payload.generatedTitle, true);
  }
  const sessionModeState: WorkbenchState = {
    ...liveState,
    board: { ...liveState.board, composerMode: "session" },
  };
  const boardSession = planComposerMutation(sessionModeState, "Check tests", "req-1", 1000);
  assert.equal(boardSession.ok, true);
  if (boardSession.ok) {
    assert.equal(boardSession.mutation.path, "/sessions");
    assert.equal(boardSession.mutation.payload.projectId, "repo-1");
    assert.equal(boardSession.mutation.payload.prompt, "Check tests");
    assert.equal("generatedTitle" in boardSession.mutation.payload, false);
    assert.equal("nativeArgs" in boardSession.mutation.payload, false);
  }
});

test("decision-inline overlay supports c custom answer typing, Escape unfocus, submit routing, and auto-pop", async () => {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(100, 30);
  const abort = new AbortController();
  const teamDecision: QueueDecision = {
    kind: "team",
    key: "team:team-1:decision:q-1",
    since: "2026-12-16T00:00:00Z",
    origin: { id: "team-1", title: "Alpha team", projectId: "repo-1" },
    answerPath: "/teams/team-1/answer/q-1",
    revision: 4,
    decision: { id: "q-1", question: "Pick rollout?", options: ["A", "B"], createdAt: "2026-12-16T00:00:00Z" },
  };
  const board: BoardSnapshot = {
    items: [{
      kind: "team", id: "team-1", title: "Alpha team", groupId: "proj-1", projectName: "Alpha",
      column: "needs-input", status: "waiting", detail: "Pick rollout?",
      createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z",
    }],
  };
  const { api, requests } = makeMockApi({ board, decisions: { decisions: [teamDecision] } });
  let latestState: WorkbenchState | null = null;
  const runPromise = runWorkbenchLoop({
    api, stdin, stdout, role: "owner", activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
    probeAppearance: false, syncEnabled: true, installSignalHandlers: false, signal: abort.signal,
    onStateChange: next => { latestState = next; },
  });
  try {
    await waitForCondition(() => Boolean(latestState?.freshness.mutationsAllowed && latestState.board.snapshot.items.length === 1 && latestState.decisions.decisions.length === 1));
    stdin.send("a");
    await waitForCondition(() => latestState?.overlays.at(-1)?.kind === "decision-inline");
    stdin.send("c");
    await waitForCondition(() => latestState?.focus === "composer");
    stdin.send("\x1b");
    await waitForCondition(() => latestState?.focus === "navigation" && latestState.overlays.at(-1)?.kind === "decision-inline");
    stdin.send("c");
    await waitForCondition(() => latestState?.focus === "composer");
    stdin.send("Use option B\r");
    await waitForCondition(() => requests.some(r => r.path === "/teams/team-1/answer/q-1"));
    assert.equal(requests.some(r => r.path === "/missions"), false);
    const answerPost = requests.find(r => r.path === "/teams/team-1/answer/q-1")!;
    assert.equal((answerPost.body as Record<string, unknown>).revision, 4);
    assert.equal((answerPost.body as Record<string, unknown>).text, "Use option B");
    await waitForCondition(() => latestState?.overlays.length === 0 && latestState.focus === "navigation");
    stdin.send("q");
    await runPromise;
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});

test("an inline text answer is held for review when the request changed after the owner opened it", async () => {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(100, 30);
  const abort = new AbortController();
  const shown = "a".repeat(64);
  const changed = "b".repeat(64);
  const answerPath = "/sessions/sess-1/answer";
  const changedQuestion = "Ship from the release branch?";
  const sessionDecision = (revision: string, title: string, session = "sess-1"): QueueDecision => ({
    kind: "session",
    key: `session:${session}:prompt:7`,
    since: "2026-12-16T00:00:00Z",
    origin: { id: session, title: "Shell worker", projectId: "repo-1" },
    answerPath: `/api/sessions/${session}/answer`,
    prompt: {
      id: 7, kind: "question", title, acceptsText: true, source: "hook", hash: `hash-${revision.slice(0, 4)}`, revision,
      options: [
        { index: 0, label: "Yes", role: "accept" },
        { index: 1, label: "No", role: "reject" },
        { index: 2, label: "Tell the agent what to do instead", role: "reject-with-feedback" },
      ],
    },
  });
  let queued = sessionDecision(shown, "Ship from main?");
  const board: BoardSnapshot = {
    items: [{
      kind: "session", id: "sess-1", title: "Shell worker", groupId: "proj-1", projectName: "Alpha",
      column: "needs-input", status: "waiting", detail: "Waiting for an answer",
      createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z",
    }],
  };
  const { api, requests } = makeMockApi({ board, onGet: path => (path === "/decision-queue" ? { decisions: [queued] } : undefined) });
  const answers = () => requests.filter(r => r.path === answerPath).map(r => r.body as Record<string, unknown>);
  let latestState: WorkbenchState | null = null;
  const runPromise = runWorkbenchLoop({
    api, stdin, stdout, role: "owner", activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
    probeAppearance: false, syncEnabled: true, installSignalHandlers: false, signal: abort.signal, frameIntervalMs: 60_000,
    onStateChange: next => { latestState = next; },
  });
  try {
    await waitForCondition(() => Boolean(latestState?.freshness.mutationsAllowed && latestState.board.snapshot.items.length === 1 && latestState.decisions.decisions.length === 1));
    stdin.send("a");
    await waitForCondition(() => latestState?.overlays.at(-1)?.kind === "decision-inline");
    queued = sessionDecision(shown, "Deploy the other service?", "sess-2");
    await waitForCondition(() => latestState?.decisions.decisions[0]?.key === queued.key, 6000);
    stdin.send("z");
    stdin.send("1\r");
    assert.deepEqual(requests.filter(r => r.path.endsWith("/answer")), [], "keys under an inline request that left the queue answer no other request");
    queued = sessionDecision(shown, "Ship from main?");
    await waitForCondition(() => latestState?.decisions.decisions[0]?.key === queued.key, 6000);
    stdin.send("c");
    await waitForCondition(() => latestState?.focus === "composer");
    const opened = (latestState as WorkbenchState | null)?.overlays.at(-1);
    assert.equal(opened?.kind === "decision-inline" ? opened.revision : undefined, shown, "the overlay records the revision it opened on");
    stdin.send("Use the release branch");
    queued = sessionDecision(changed, changedQuestion);
    await waitForCondition(() => {
      const listed = latestState?.decisions.decisions[0];
      return listed?.kind === "session" && listed.prompt.revision === changed;
    }, 6000);
    stdin.send("\x1b[27u2\r");
    await waitForCondition(() => latestState?.statusMessage === DECISION_DRIFT_NOTICE || answers().length > 0);
    assert.deepEqual(answers(), [], "an option key and Enter typed before any frame showed the changed request send nothing");
    await waitForCondition(() => stdout.vt.text().includes(changedQuestion) && stdout.vt.text().includes(DECISION_DRIFT_NOTICE.slice(0, 28)));
    stdin.send("c");
    await waitForCondition(() => latestState?.focus === "composer");
    stdin.send("\r\x1b[200~ today\x1b[201~\r\x1b[50;5uc\r");
    await waitForCondition(() => latestState?.overlays.length === 0 || answers().length > 0);
    assert.deepEqual(answers(), [], "a second Enter, and Enter from the Decisions page reached in the same chunk, send nothing");
    assert.equal(latestState?.activeWorkspace, "decisions");
    assert.ok(stdout.vt.text().includes("release branch today"), "text pasted after the refused Enter stays in the draft");
    assert.ok(stdout.vt.text().includes(DECISION_DRIFT_NOTICE.slice(0, 28)));
    stdin.send("\r");
    await waitForCondition(() => answers().length > 0);
    assert.deepEqual(answers().map(body => [body.promptId, body.revision, body.text]), [[7, changed, "Use the release branch today"]]);
    stdin.send("\x1b[27u");
    await waitForCondition(() => latestState?.overlays.length === 0 && latestState.focus === "navigation");
    stdin.send("q");
    const quit = await Promise.race([
      runPromise.then(result => result.exitReason),
      new Promise<string>(resolve => { setTimeout(resolve, 2000, "timeout").unref(); }),
    ]);
    assert.equal(quit, "quit");
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});

test("an option answer from the inline overlay names the decision it shows after j moves the queue", async () => {
  const [stdin, stdout, abort] = [new MockTtyInput(), new MockTtyOutput(100, 30), new AbortController()];
  const decide = (n: number, revision: number, question: string, options: string[]): QueueDecision => ({
    kind: "team", key: `team:team-${n}:decision:q-${n}`, since: "2026-12-16T00:00:00Z",
    origin: { id: `team-${n}`, title: `Team ${n}`, projectId: "repo-1" }, answerPath: `/teams/team-${n}/answer/q-${n}`, revision,
    decision: { id: `q-${n}`, question, options, createdAt: "2026-12-16T00:00:00Z" },
  });
  const [first, second] = [decide(1, 4, "Pick rollout?", ["A", "B"]), decide(2, 9, "Pick region?", ["C", "D"])];
  const item = (n: number): BoardSnapshot["items"][number] => ({
    kind: "team", id: `team-${n}`, title: `Team ${n}`, groupId: "proj-1", projectName: "Alpha", column: "needs-input",
    status: "waiting", detail: "Waiting", createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z",
  });
  const { api, requests } = makeMockApi({ board: { items: [item(1), item(2)] }, decisions: { decisions: [first, second] } });
  const answers = () => requests.filter(r => r.path.includes("/answer/")).map(r => [r.path, (r.body as Record<string, unknown>).revision, (r.body as Record<string, unknown>).text]);
  let latestState: WorkbenchState | null = null;
  const runPromise = runWorkbenchLoop({
    api, stdin, stdout, role: "owner", activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
    probeAppearance: false, syncEnabled: true, installSignalHandlers: false, signal: abort.signal,
    onStateChange: next => { latestState = next; },
  });
  const shown = () => { const top = (latestState as WorkbenchState | null)?.overlays.at(-1); return top?.kind === "decision-inline" ? top.decisionKey : undefined; };
  try {
    await waitForCondition(() => Boolean(latestState?.freshness.mutationsAllowed && latestState.board.snapshot.items.length === 2 && latestState.decisions.decisions.length === 2));
    stdin.send("a");
    await waitForCondition(() => shown() !== undefined);
    assert.equal(shown(), first.key);
    stdin.send("j");
    assert.equal(shown(), first.key, "j leaves the overlay on the decision it opened on");
    for (const key of ["1", "\r"]) stdin.send(key);
    await waitForCondition(() => latestState?.statusMessage === DECISION_DRIFT_NOTICE || answers().length > 0);
    assert.equal(answers().some(([path]) => path === second.answerPath), false, "no answer reaches the decision the overlay does not show");
    if (answers().length === 0) {
      for (const key of ["k", "1", "\r"]) stdin.send(key);
      await waitForCondition(() => answers().length > 0);
    }
    assert.deepEqual(answers(), [[first.answerPath, 4, "A"]]);
    await waitForCondition(() => latestState?.overlays.length === 0 && latestState.focus === "navigation");
    stdin.send("q");
    const quit = await Promise.race([
      runPromise.then(result => result.exitReason),
      new Promise<string>(resolve => { setTimeout(resolve, 2000, "timeout").unref(); }),
    ]);
    assert.equal(quit, "quit");
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});

test("a Decisions page text answer carries the revision on screen when typing began, or waits for review", async () => {
  const [stdin, stdout, abort] = [new MockTtyInput(), new MockTtyOutput(100, 30), new AbortController()];
  const [first, second] = ["c".repeat(64), "d".repeat(64)];
  const [firstTitle, secondTitle] = ["Ship from main?", "Ship from the release branch?"];
  const sessionDecision = (revision: string, title: string): QueueDecision => ({
    kind: "session",
    key: "session:sess-1:prompt:7",
    since: "2026-12-16T00:00:00Z",
    origin: { id: "sess-1", title: "Shell worker", projectId: "repo-1" },
    answerPath: "/api/sessions/sess-1/answer",
    prompt: {
      id: 7, kind: "question", title, acceptsText: true, source: "hook", hash: `hash-${revision.slice(0, 4)}`, revision,
      options: [
        { index: 0, label: "Yes", role: "accept" },
        { index: 1, label: "No", role: "reject" },
        { index: 2, label: "Tell the agent what to do instead", role: "reject-with-feedback" },
      ],
    },
  });
  let queued = sessionDecision(first, firstTitle);
  const board: BoardSnapshot = {
    items: [{
      kind: "session", id: "sess-1", title: "Shell worker", groupId: "proj-1", projectName: "Alpha",
      column: "needs-input", status: "waiting", detail: "Waiting for an answer",
      createdAt: "2026-12-16T00:00:00Z", updatedAt: "2026-12-16T00:00:00Z",
    }],
  };
  const { api, requests } = makeMockApi({ board, onGet: path => (path === "/decision-queue" ? { decisions: [queued] } : undefined) });
  const answers = () => requests.filter(r => r.path === "/sessions/sess-1/answer").map(r => r.body as Record<string, unknown>);
  let latestState: WorkbenchState | null = null;
  const runPromise = runWorkbenchLoop({
    api, stdin, stdout, role: "owner", activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
    probeAppearance: false, syncEnabled: true, installSignalHandlers: false, signal: abort.signal, frameIntervalMs: 60_000,
    initialWorkspace: "decisions",
    onStateChange: next => { latestState = next; },
  });
  try {
    await waitForCondition(() => Boolean(latestState?.freshness.mutationsAllowed && latestState.decisions.decisions.length === 1));
    stdin.send("c");
    await waitForCondition(() => latestState?.focus === "composer" && stdout.vt.text().includes(firstTitle));
    queued = sessionDecision(second, secondTitle);
    await waitForCondition(() => {
      const listed = latestState?.decisions.decisions[0];
      return listed?.kind === "session" && listed.prompt.revision === second;
    }, 6000);
    assert.ok(stdout.vt.text().includes(firstTitle) && !stdout.vt.text().includes(secondTitle), "no frame has shown the changed request yet");
    stdin.send("Use the release branch");
    assert.ok(stdout.vt.text().includes(secondTitle), "typing paints the changed request");
    stdin.send("\r\r");
    await waitForCondition(() => latestState?.statusMessage === DECISION_DRIFT_NOTICE || answers().length > 0);
    assert.deepEqual(answers(), [], "Enter held for review sends nothing");
    await waitForCondition(() => stdout.vt.text().includes(DECISION_DRIFT_NOTICE.slice(0, 28)));
    stdin.send("\r");
    await waitForCondition(() => answers().length > 0);
    assert.deepEqual(answers().map(body => [body.promptId, body.revision, body.text]), [[7, second, "Use the release branch"]]);
    stdin.send("\x1b[27u");
    await waitForCondition(() => latestState?.focus === "navigation");
    stdin.send("q");
    const quit = await Promise.race([
      runPromise.then(result => result.exitReason),
      new Promise<string>(resolve => { setTimeout(resolve, 2000, "timeout").unref(); }),
    ]);
    assert.equal(quit, "quit");
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});

test("composer unlocks cleanly when pre-send revision lookup fails or mutation-begin is refused", async () => {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(100, 30);
  const abort = new AbortController();
  let getTeamCalls = 0;
  let releaseDelayedGet!: () => void;
  const { api, requests } = makeMockApi({
    async onGet(path) {
      if (path === "/teams/team-9") {
        getTeamCalls += 1;
        if (getTeamCalls === 1) {
          const err = new Error("Host busy") as Error & { status?: number };
          err.status = 503;
          throw err;
        }
        if (getTeamCalls === 2) {
          await new Promise<void>(resolve => { releaseDelayedGet = resolve; });
          return { revision: 3 };
        }
        return { revision: 3 };
      }
      return undefined;
    },
  });
  let latestState: WorkbenchState | null = null;
  const runPromise = runWorkbenchLoop({
    api, stdin, stdout,
    initialWorkspace: "board", initialDeepView: { kind: "team", teamId: "team-9", tab: "overview" },
    role: "owner", activeProjectId: "proj-1",
    projects: [{ id: "proj-1", name: "Alpha", repoProjectIds: ["repo-1"] }],
    probeAppearance: false, syncEnabled: true, installSignalHandlers: false, signal: abort.signal,
    onStateChange: next => { latestState = next; },
  });
  try {
    await waitForCondition(() => Boolean(latestState?.freshness.mutationsAllowed));
    stdin.send("i");
    stdin.send("Focus");
    stdin.send("\r");
    await waitForCondition(() => getTeamCalls === 1 && latestState?.statusMessage?.includes("Host busy") === true);
    assert.equal(requests.some(r => r.path === "/teams/team-9/steer"), false);
    stdin.send(" tests");
    stdin.send("\r");
    await waitForCondition(() => getTeamCalls === 2);
    stdin.send("\x1b[O");
    await waitForCondition(() => latestState?.freshness.mutationsAllowed === false);
    releaseDelayedGet();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(requests.some(r => r.path === "/teams/team-9/steer"), false);
    stdin.send("\x1b[I");
    await waitForCondition(() => Boolean(latestState?.freshness.mutationsAllowed));
    stdin.send(" now\r");
    await waitForCondition(() => requests.some(r => r.path === "/teams/team-9/steer"));
    const steerPost = requests.find(r => r.path === "/teams/team-9/steer")!;
    assert.equal((steerPost.body as Record<string, unknown>).revision, 3);
    assert.equal((steerPost.body as Record<string, unknown>).text, "Focus tests now");
    stdin.send("\x1b");
    await new Promise(resolve => setTimeout(resolve, 40));
    stdin.send("q");
    await runPromise;
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }
});
