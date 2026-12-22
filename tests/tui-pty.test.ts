import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { spawn as ptySpawn, type IPty } from "node-pty";
import { WebSocketServer, type WebSocket } from "ws";
import {
  LiveSyncEngine,
  TERMINAL_SEQUENCES,
  adaptInputEvent,
  createInitialWorkbenchState,
  reduceWorkbench,
  runWorkbench,
  type BoardSnapshot,
  type DecisionQueueSnapshot,
  type QueueDecision,
  type WorkbenchApi,
  type WorkbenchInputStream,
  type WorkbenchOutputStream,
  type WorkbenchState,
  type XtermPreviewHandlers,
} from "../packages/tui/src/index.js";
import { ComposerController } from "../packages/tui/src/state/composer.js";
import { VirtualTerminal } from "../packages/tui/src/testing/virtual-terminal.js";

const execFileAsync = promisify(execFile);

interface RecordedPost {
  path: string;
  body: Record<string, unknown>;
}

interface MockInfiniteHost {
  origin: string;
  token: string;
  posts: RecordedPost[];
  wsClaims: string[];
  wsRawInputs: string[];
  resetState: () => void;
  close: () => Promise<void>;
}

function makeInitialDecisions(): QueueDecision[] {
  return [
    {
      kind: "team",
      key: "team:team-1:decision:dec-1",
      since: "2026-12-16T14:00:00Z",
      origin: { id: "team-1", title: "Native TUI integration", projectId: "proj-1" },
      answerPath: "/api/teams/team-1/decisions/dec-1/answer",
      revision: 3,
      decision: {
        id: "dec-1",
        question: "Keep dual-read compatibility during rollout?",
        options: ["Keep dual-read", "Drop legacy now"],
        answerMode: "single",
        createdAt: "2026-12-16T14:00:00Z",
        recommendation: { answers: ["Keep dual-read"], reason: "Safer upgrade path" },
      },
    },
    {
      kind: "session",
      key: "session:sess-live-1:prompt:7",
      since: "2026-12-16T14:05:00Z",
      origin: { id: "sess-live-1", title: "Live worker shell", projectId: "repo-1" },
      answerPath: "/api/sessions/sess-live-1/prompts/answer",
      prompt: {
        id: 7,
        kind: "permission",
        title: "Run bash command: rm -rf ./dist",
        detail: "Destructive directory cleanup",
        options: [
          { index: 0, label: "Allow once", role: "accept" },
          { index: 1, label: "Deny", role: "reject" },
        ],
        acceptsText: false,
        destructive: { pattern: "rm -rf" },
        tool: { name: "Bash", input: { command: "rm -rf ./dist" } },
        source: "hook",
      },
    },
  ];
}

function makeInitialBoard(): BoardSnapshot {
  return {
    items: [
      {
        kind: "team",
        id: "team-1",
        title: "Native TUI integration",
        groupId: "proj-1",
        projectName: "infinite",
        column: "needs-input",
        status: "needs-input",
        detail: "Waiting on dual-read decision",
        createdAt: "2026-12-16T13:00:00Z",
        updatedAt: "2026-12-16T14:00:00Z",
      },
      {
        kind: "mission",
        id: "miss-1",
        title: "Ship workbench E2E",
        groupId: "proj-1",
        projectName: "infinite",
        column: "working",
        status: "running",
        detail: "Verifying terminal flows",
        createdAt: "2026-12-16T13:10:00Z",
        updatedAt: "2026-12-16T14:10:00Z",
        subtasks: { total: 3, running: 1, done: 1 },
      },
      {
        kind: "session",
        id: "sess-live-1",
        title: "Live worker shell",
        groupId: "proj-1",
        projectName: "infinite",
        column: "working",
        status: "running",
        detail: "claude session active",
        createdAt: "2026-12-16T13:20:00Z",
        updatedAt: "2026-12-16T14:15:00Z",
      },
    ],
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

async function startMockInfiniteHost(): Promise<MockInfiniteHost> {
  const token = "t".repeat(48);
  let decisions = makeInitialDecisions();
  const board = makeInitialBoard();
  const posts: RecordedPost[] = [];
  const wsClaims: string[] = [];
  const wsRawInputs: string[] = [];
  const sseStreams = new Set<ServerResponse>();
  const sockets = new Set<WebSocket>();

  const sendJson = (res: ServerResponse, status: number, payload: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  };

  const server = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && pathname === "/api/me") {
        sendJson(res, 200, {
          role: "owner",
          machine: { label: "mock-box" },
          terminal: { stream: true, raw: true, duplex: true, snapshot: true, control: true },
          nativeUi: [],
          projects: [{ id: "repo-1", name: "infinite" }],
        });
        return;
      }
      if (method === "GET" && pathname === "/api/project-groups") {
        sendJson(res, 200, {
          groups: [
            {
              id: "proj-1",
              name: "infinite",
              repos: [{ projectId: "repo-1", checkouts: [] }],
            },
          ],
        });
        return;
      }
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        sseStreams.add(res);
        req.on("close", () => {
          sseStreams.delete(res);
        });
        return;
      }
      if (method === "GET" && pathname === "/api/board") {
        sendJson(res, 200, board);
        return;
      }
      if (method === "GET" && pathname === "/api/decision-queue") {
        sendJson(res, 200, { decisions } satisfies DecisionQueueSnapshot);
        return;
      }
      if (method === "GET" && pathname === "/api/sessions") {
        sendJson(res, 200, {
          sessions: [
            {
              id: "sess-live-1",
              title: "Live worker shell",
              provider: "claude",
              projectId: "repo-1",
              status: "running",
              executionLocation: "cloud",
              controlHolder: null,
            },
          ],
        });
        return;
      }
      if (method === "GET" && pathname === "/api/sessions/sess-live-1") {
        sendJson(res, 200, {
          id: "sess-live-1",
          title: "Live worker shell",
          provider: "claude",
          projectId: "repo-1",
          cwd: "/home/dev/projects/infinite",
          createdAt: "2026-12-16T13:20:00Z",
          status: "running",
          contextVersion: 1,
          context: "",
          initialPrompt: "",
          runtime: { id: "rt-1", location: "cloud", transport: "pty" },
        });
        return;
      }
      if (method === "GET" && pathname === "/api/machine/resources") {
        sendJson(res, 200, {
          capturedAt: "2026-12-16T14:20:00Z",
          sampleIntervalMs: 2000,
          uptimeSeconds: 7200,
          cpu: { logicalCount: 8, usagePercent: 24.5, loadAverage: [0.5, 0.4, 0.3] },
          memory: { totalBytes: 16 * 1024 ** 3, availableBytes: 8 * 1024 ** 3, availableKind: "available" },
          swap: { totalBytes: 0, usedBytes: 0 },
          network: { receivedBytes: 4096, sentBytes: 2048, receiveBytesPerSecond: 1024, sendBytesPerSecond: 512 },
          disks: [],
          volumes: [],
          sessions: [{ sessionId: "sess-live-1", pid: 4242, cpuPercent: 1.5, rssBytes: 64 * 1024 ** 2 }],
          unavailable: [],
        });
        return;
      }
      if (method === "GET" && pathname === "/api/teams/team-1") {
        sendJson(res, 200, {
          id: "team-1",
          title: "Native TUI integration",
          status: "implementing",
          revision: 3,
          projectId: "repo-1",
          members: [
            {
              memberId: "mem-impl-1",
              sessionId: "sess-mem-1",
              role: "implementer",
              title: "Worker 1",
              status: "running",
              revision: 3,
            },
          ],
          tasks: [],
          decisions: [],
          checks: [],
        });
        return;
      }
      if (method === "POST") {
        const body = await readJsonBody(req);
        posts.push({ path: pathname, body });
        if (pathname === "/api/teams/team-1/decisions/dec-1/answer") {
          decisions = decisions.filter(item => item.key !== "team:team-1:decision:dec-1");
        } else if (pathname === "/api/sessions/sess-live-1/prompts/answer") {
          decisions = decisions.filter(item => item.key !== "session:sess-live-1:prompt:7");
        }
        sendJson(res, 200, { ok: true, id: `post-${posts.length}` });
        return;
      }
      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!parsedUrl.pathname.startsWith("/api/sessions/") || !parsedUrl.pathname.endsWith("/terminal")) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      sockets.add(ws);
      let authed = false;
      ws.on("close", () => { sockets.delete(ws); });
      ws.on("message", raw => {
        const text = typeof raw === "string" ? raw : raw.toString("utf8");
        const msg = JSON.parse(text) as Record<string, unknown>;
        if (!authed) {
          if (msg.token !== token) {
            ws.close(1008, "unauthorized");
            return;
          }
          authed = true;
          ws.send(JSON.stringify({
            open: { cursor: 1, cols: 110, rows: 32 },
            snapshot: {
              ansi: "LIVE-PTY-SESSION-BANNER\r\n$ ",
              seq: 1,
              cols: 110,
              rows: 32,
              capturedAt: "2026-12-16T14:20:00Z",
            },
            state: { status: "running", pid: 4242 },
          }));
          return;
        }
        if (msg.op === "control" && typeof msg.requestId === "string") {
          if (msg.action === "claim") {
            wsClaims.push(msg.requestId);
            ws.send(JSON.stringify({
              requestId: msg.requestId,
              control: { id: "lease-1", label: "owner", expiresAt: Date.now() + 60_000 },
            }));
          } else {
            ws.send(JSON.stringify({ requestId: msg.requestId, control: null }));
          }
          return;
        }
        if (msg.op === "raw" && typeof msg.requestId === "string" && typeof msg.text === "string") {
          wsRawInputs.push(msg.text);
          ws.send(JSON.stringify({ receipt: { requestId: msg.requestId, state: "delivered", seq: 2 } }));
          ws.send(JSON.stringify({
            events: [{ seq: 2, at: "2026-12-16T14:20:01Z", type: "output", data: { text: `ECHO:${msg.text}` } }],
          }));
        }
      });
    });
  });

  await new Promise<void>(resolveListen => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${addr.port}`,
    token,
    posts,
    wsClaims,
    wsRawInputs,
    resetState() {
      decisions = makeInitialDecisions();
      posts.length = 0;
      wsClaims.length = 0;
      wsRawInputs.length = 0;
    },
    async close() {
      for (const res of sseStreams) {
        try { res.end(); } catch { continue; }
      }
      sseStreams.clear();
      for (const ws of sockets) {
        try { ws.terminate(); } catch { continue; }
      }
      sockets.clear();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    },
  };
}

interface PtyRunHandle {
  pty: IPty;
  vt: VirtualTerminal;
  rawOutput: () => string;
  waitFor: (predicate: () => boolean, label: string, timeoutMs?: number) => Promise<void>;
  waitForExit: (timeoutMs?: number) => Promise<{ exitCode: number; signal?: number }>;
  kill: () => void;
}

function spawnBundledInPty(
  bundlePath: string,
  args: string[],
  options: { cwd: string; configPath: string; cols?: number; rows?: number },
): PtyRunHandle {
  const cols = options.cols ?? 110;
  const rows = options.rows ?? 32;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "INFINITE_LEGACY_TUI" && key !== "NO_COLOR") {
      env[key] = value;
    }
  }
  env.INFINITE_CLIENT_CONFIG = options.configPath;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.INFINITE_THEME = "dark";

  const pty = ptySpawn(process.execPath, [bundlePath, ...args], {
    name: "xterm-256color",
    cols,
    rows,
    cwd: options.cwd,
    env,
  });

  const vt = new VirtualTerminal(cols, rows);
  let raw = "";
  let exited = false;
  let exitInfo: { exitCode: number; signal?: number } | null = null;
  let osc11Replied = false;
  const exitWaiters: ((info: { exitCode: number; signal?: number }) => void)[] = [];

  pty.onData(chunk => {
    raw += chunk;
    vt.feed(chunk);
    if (!osc11Replied && raw.includes("\x1b]11;?\x07")) {
      osc11Replied = true;
      try { pty.write("\x1b]11;rgb:1b1b/2323/2020\x07"); } catch { return; }
    }
  });

  pty.onExit(ev => {
    exited = true;
    exitInfo = ev;
    for (const waiter of exitWaiters) waiter(ev);
    exitWaiters.length = 0;
  });

  return {
    pty,
    vt,
    rawOutput: () => raw,
    async waitFor(predicate, label, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for ${label}.\nScreen:\n${vt.text()}\nRaw tail:\n${JSON.stringify(raw.slice(-600))}`,
          );
        }
        await new Promise(resolveWait => setTimeout(resolveWait, 25));
      }
    },
    async waitForExit(timeoutMs = 10_000) {
      if (exitInfo) return exitInfo;
      return await new Promise<{ exitCode: number; signal?: number }>((resolveExit, rejectExit) => {
        const timer = setTimeout(() => {
          rejectExit(new Error(`Timed out waiting for PTY process exit.\nScreen:\n${vt.text()}`));
        }, timeoutMs);
        timer.unref();
        exitWaiters.push(info => {
          clearTimeout(timer);
          resolveExit(info);
        });
      });
    },
    kill() {
      if (!exited) {
        try { pty.kill(); } catch { return; }
      }
    },
  };
}

function assertTerminalModesRestored(tail: string): void {
  assert.ok(tail.includes(TERMINAL_SEQUENCES.leaveAltScreen), "missing alt-screen leave sequence");
  assert.ok(tail.includes(TERMINAL_SEQUENCES.showCursor), "missing cursor show sequence");
  assert.ok(tail.includes(TERMINAL_SEQUENCES.kittyKeyboardPop), "missing Kitty keyboard pop sequence");
  assert.ok(tail.includes(TERMINAL_SEQUENCES.modifyOtherKeysDisable), "missing modifyOtherKeys disable sequence");
  assert.ok(tail.includes(TERMINAL_SEQUENCES.bracketedPasteDisable), "missing bracketed paste disable sequence");
  assert.ok(tail.includes(TERMINAL_SEQUENCES.sgrMouseDisable), "missing SGR mouse disable sequence");
  assert.ok(tail.includes(TERMINAL_SEQUENCES.focusReportingDisable), "missing focus reporting disable sequence");
}

let tempRoot = "";
let bundlePath = "";
let configPath = "";
let mockHost: MockInfiniteHost;

before(async () => {
  tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "infinite-tui-pty-")));
  const distEntry = resolve("packages/host/dist/client-entry.js");
  const entryPoint = existsSync(distEntry) ? distEntry : resolve("packages/host/src/client-entry.ts");
  const bundled = await build({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    target: "node22",
    banner: {
      js: 'import { createRequire as bundleRequire } from "node:module"; const require = bundleRequire(import.meta.url);',
    },
  });
  assert.equal(bundled.errors.length, 0);
  writeFileSync(join(tempRoot, "package.json"), '{"type":"module"}\n');
  bundlePath = join(tempRoot, "client-entry.js");
  writeFileSync(bundlePath, bundled.outputFiles[0]!.contents);

  mockHost = await startMockInfiniteHost();
  configPath = join(tempRoot, "client.json");
  writeFileSync(configPath, JSON.stringify({ origin: mockHost.origin, token: mockHost.token }), { mode: 0o600 });
});

after(async () => {
  if (mockHost) await mockHost.close();
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

test("bundled bare infinite opens native workbench in real PTY with Shift+Enter, paste pill, Ctrl+K switching, and clean q exit", { timeout: 30_000 }, async () => {
  mockHost.resetState();
  const proc = spawnBundledInPty(bundlePath, [], { cwd: tempRoot, configPath });
  try {
    await proc.waitFor(
      () => proc.vt.text().includes("Native TUI integration")
        && proc.vt.text().includes("Start Mission")
        && proc.vt.text().includes("● live"),
      "initial workbench board frame",
    );

    const initialRaw = proc.rawOutput();
    assert.ok(initialRaw.includes("\x1b[?2026h"));
    assert.ok(initialRaw.includes("\x1b[?2026l"));
    assert.ok(initialRaw.includes(TERMINAL_SEQUENCES.enterAltScreen));
    assert.equal(proc.vt.unbalancedSyncCount, 0);
    assert.ok(proc.vt.line(0).includes("◆ infinite"));
    assert.ok(proc.vt.line(0).includes("[1]Board"));
    assert.ok(proc.vt.line(0).includes("[2]Decisions(2)"));
    assert.ok(proc.vt.text().includes("NEEDS YOU"));
    assert.ok(proc.vt.text().includes("Ship workbench E2E"));
    assert.ok(proc.vt.line(31).includes("owner · cloud"));

    proc.pty.write("iFirst line");
    proc.pty.write("\x1b[13;2u");
    proc.pty.write("Second line");
    await proc.waitFor(() => proc.vt.text().includes("Second line"), "Shift+Enter second line in composer");
    assert.equal(mockHost.posts.filter(p => p.path === "/api/missions").length, 0);

    proc.pty.write("\r");
    await proc.waitFor(
      () => mockHost.posts.filter(p => p.path === "/api/missions").length === 1
        && proc.vt.text().includes("Confirmed ("),
      "first mission POST confirmed",
    );
    assert.equal(mockHost.posts[0]!.body.groupId, "proj-1");
    assert.equal(mockHost.posts[0]!.body.objective, "First line\nSecond line");
    assert.equal(typeof mockHost.posts[0]!.body.requestId, "string");

    const pastedLines = ["L1", "L2", "L3", "L4", "L5", "L6", "L7", "L8"].join("\n");
    proc.pty.write(`\x1b[200~${pastedLines}\x1b[201~`);
    await proc.waitFor(() => proc.vt.text().includes("[Pasted #1 · 8 lines]"), "collapsed paste pill");
    proc.pty.write("\r");
    await proc.waitFor(
      () => mockHost.posts.filter(p => p.path === "/api/missions").length === 2
        && !proc.vt.text().includes("[Pasted #1 · 8 lines]"),
      "verbatim pasted mission POST confirmed",
    );
    assert.equal(mockHost.posts[1]!.body.objective, pastedLines);

    proc.pty.write("\x1b");
    await proc.waitFor(() => proc.vt.line(31).includes("/ commands"), "navigation focus after Esc");

    proc.pty.write("\x0b");
    await proc.waitFor(() => proc.vt.text().includes("Command Palette (Ctrl+K)"), "Command Palette open");
    proc.pty.write("Decisions\r");
    await proc.waitFor(() => proc.vt.text().includes("DECISIONS WAITING (2)"), "Decisions workspace via Ctrl+K");

    proc.pty.write("\x0b");
    await proc.waitFor(() => proc.vt.text().includes("Command Palette (Ctrl+K)"), "Command Palette open for Swarm");
    proc.pty.write("Swarm\r");
    await proc.waitFor(() => proc.vt.text().includes("[Lanes]") && proc.vt.text().includes("INSPECT ·"), "Swarm workspace via Ctrl+K");

    proc.pty.write("\x0b");
    await proc.waitFor(() => proc.vt.text().includes("Command Palette (Ctrl+K)"), "Command Palette open for Sessions");
    proc.pty.write("Sessions\r");
    await proc.waitFor(() => proc.vt.text().includes("SESSIONS (1/1)") && proc.vt.text().includes("Live worker shell"), "Sessions workspace via Ctrl+K");

    proc.pty.write("\x0b");
    await proc.waitFor(() => proc.vt.text().includes("Command Palette (Ctrl+K)"), "Command Palette open for System");
    proc.pty.write("System\r");
    await proc.waitFor(() => proc.vt.text().includes("SYSTEM & GOVERNANCE") && proc.vt.text().includes("24.5%"), "System workspace via Ctrl+K");

    const rawBeforeQuit = proc.rawOutput().length;
    proc.pty.write("q");
    const exit = await proc.waitForExit();
    assert.equal(exit.exitCode, 0);

    const exitTail = proc.rawOutput().slice(rawBeforeQuit);
    assertTerminalModesRestored(exitTail);
    const afterAltExit = exitTail.slice(exitTail.lastIndexOf(TERMINAL_SEQUENCES.leaveAltScreen) + TERMINAL_SEQUENCES.leaveAltScreen.length);
    const cleanedReceipt = afterAltExit.replace(/\r/g, "").trim();
    assert.equal(cleanedReceipt, "Closed Infinite system. Reopen: infinite open system");
  } finally {
    proc.kill();
  }
});

test("bundled infinite tui supports inline and destructive decision confirmation, Ctrl+G/Ctrl+] PTY handoff round-trip, and SIGINT cleanup", { timeout: 30_000 }, async () => {
  mockHost.resetState();
  const proc = spawnBundledInPty(bundlePath, ["tui"], { cwd: tempRoot, configPath });
  try {
    await proc.waitFor(
      () => proc.vt.text().includes("Native TUI integration") && proc.vt.text().includes("● live"),
      "infinite tui board ready",
    );

    proc.pty.write("a");
    await proc.waitFor(() => proc.vt.text().includes("Inline Decision"), "inline decision overlay");
    proc.pty.write("1");
    await new Promise(resolveWait => setTimeout(resolveWait, 60));
    assert.equal(mockHost.posts.filter(p => p.path === "/api/teams/team-1/decisions/dec-1/answer").length, 0);
    proc.pty.write("\r");
    await proc.waitFor(
      () => mockHost.posts.some(p => p.path === "/api/teams/team-1/decisions/dec-1/answer"),
      "inline team decision POST",
    );
    const teamAnswer = mockHost.posts.find(p => p.path === "/api/teams/team-1/decisions/dec-1/answer")!;
    assert.equal(teamAnswer.body.text, "Keep dual-read");
    assert.equal(teamAnswer.body.revision, 3);
    await proc.waitFor(() => !proc.vt.text().includes("Inline Decision"), "inline decision overlay close");

    proc.pty.write("2");
    await proc.waitFor(() => proc.vt.text().includes("DESTRUCTIVE PROMPT"), "destructive session prompt in Decisions");
    proc.pty.write("1");
    await new Promise(resolveWait => setTimeout(resolveWait, 80));
    assert.equal(mockHost.posts.filter(p => p.path === "/api/sessions/sess-live-1/prompts/answer").length, 0);

    proc.pty.write("A");
    await proc.waitFor(() => proc.vt.text().includes("Confirm destructive"), "destructive confirm prompt");
    await new Promise(resolveWait => setTimeout(resolveWait, 80));
    assert.equal(mockHost.posts.filter(p => p.path === "/api/sessions/sess-live-1/prompts/answer").length, 0);
    proc.pty.write("allow\r");
    await proc.waitFor(
      () => mockHost.posts.some(p => p.path === "/api/sessions/sess-live-1/prompts/answer")
        && proc.vt.text().includes("Answer submitted."),
      "destructive prompt answer POST confirmed",
    );
    const promptAnswer = mockHost.posts.find(p => p.path === "/api/sessions/sess-live-1/prompts/answer")!;
    assert.equal(promptAnswer.body.promptId, 7);
    assert.equal(promptAnswer.body.option, 0);
    assert.equal(typeof promptAnswer.body.requestId, "string");

    proc.pty.write("4");
    await proc.waitFor(() => proc.vt.text().includes("Live worker shell"), "Sessions workspace loaded");
    const rawBeforeHandoff = proc.rawOutput().length;
    const syncsBeforeHandoff = proc.vt.syncFramesCount;

    proc.pty.write("\x07");
    await proc.waitFor(
      () => proc.rawOutput().slice(rawBeforeHandoff).includes("LIVE-PTY-SESSION-BANNER")
        && mockHost.wsClaims.length >= 1,
      "Ctrl+G live PTY handoff",
    );
    assert.ok(proc.rawOutput().slice(rawBeforeHandoff).includes(TERMINAL_SEQUENCES.leaveAltScreen));

    const rawBeforeReturn = proc.rawOutput().length;
    proc.pty.write("\x1d");
    await proc.waitFor(
      () => proc.vt.syncFramesCount > syncsBeforeHandoff
        && proc.rawOutput().slice(rawBeforeReturn).includes(TERMINAL_SEQUENCES.enterAltScreen)
        && proc.vt.text().includes("Returned from session sess-liv"),
      "Ctrl+] return to workbench with full redraw",
    );

    const rawBeforeSigint = proc.rawOutput().length;
    process.kill(proc.pty.pid, "SIGINT");
    const exit = await proc.waitForExit();
    assert.equal(exit.exitCode, 0);

    const sigintTail = proc.rawOutput().slice(rawBeforeSigint);
    assertTerminalModesRestored(sigintTail);
    const afterAltExit = sigintTail.slice(sigintTail.lastIndexOf(TERMINAL_SEQUENCES.leaveAltScreen) + TERMINAL_SEQUENCES.leaveAltScreen.length);
    assert.equal(afterAltExit.replace(/\r/g, "").trim(), "Closed Infinite sessions. Reopen: infinite open sessions");
    assert.equal(mockHost.posts.filter(p => p.path === "/api/sessions/sess-live-1/prompts/answer").length, 1, "one confirmation sends one answer");
  } finally {
    proc.kill();
  }
});

test("bundled CLI non-TTY --help, --json, and infinite tui remain clean and machine-readable", async () => {
  mockHost.resetState();
  const env = { ...process.env, INFINITE_CLIENT_CONFIG: configPath };
  delete env.INFINITE_LEGACY_TUI;

  const helpRes = await execFileAsync(process.execPath, [bundlePath, "--help"], { env, encoding: "utf8" });
  assert.ok(helpRes.stdout.includes("infinite tui [--project ID] [--json] [--no-mouse]"));
  assert.ok(helpRes.stdout.includes("infinite decisions"));
  assert.ok(helpRes.stdout.includes("infinite swarm [TEAM_ID] [--json]"));
  assert.equal(helpRes.stdout.includes("\x1b["), false);

  const decRes = await execFileAsync(process.execPath, [bundlePath, "decisions", "--json"], { env, encoding: "utf8" });
  assert.equal(decRes.stdout.includes("\x1b["), false);
  const decJson = JSON.parse(decRes.stdout) as DecisionQueueSnapshot;
  assert.equal(decJson.decisions.length, 2);

  const tuiJsonRes = await execFileAsync(process.execPath, [bundlePath, "tui", "--json"], { env, encoding: "utf8" });
  assert.equal(tuiJsonRes.stdout.includes("\x1b["), false);
  const tuiJson = JSON.parse(tuiJsonRes.stdout) as { workspace: string; board: BoardSnapshot; decisions: unknown[]; sessions: unknown[] };
  assert.equal(tuiJson.workspace, "board");
  assert.equal(tuiJson.board.items.length, 3);
  assert.equal(tuiJson.decisions.length, 2);
  assert.equal(tuiJson.sessions.length, 1);

  const tuiNonTtyRes = await execFileAsync(process.execPath, [bundlePath, "tui", "--project", "proj-1"], { env, encoding: "utf8" });
  assert.equal(tuiNonTtyRes.stdout.includes("\x1b["), false);
  const tuiScoped = JSON.parse(tuiNonTtyRes.stdout) as { projectId: string; board: BoardSnapshot; decisions: unknown[]; sessions: unknown[] };
  assert.equal(tuiScoped.projectId, "proj-1");
  assert.equal(tuiScoped.board.items.length, 3);
  assert.equal(tuiScoped.decisions.length, 2);
  assert.equal(tuiScoped.sessions.length, 1);
});

class InlineMockInput extends EventEmitter implements WorkbenchInputStream {
  isTTY = true;
  rawMode = false;
  paused = false;
  setRawMode(mode: boolean): void { this.rawMode = mode; }
  resume(): void { this.paused = false; }
  pause(): void { this.paused = true; }
  setEncoding(): void { return; }
  send(chunk: string): void { this.emit("data", chunk); }
}

class InlineMockOutput extends EventEmitter implements WorkbenchOutputStream {
  isTTY = true;
  columns = 110;
  rows = 32;
  readonly vt = new VirtualTerminal(110, 32);
  write(chunk: string): boolean {
    this.vt.feed(chunk);
    return true;
  }
}

test("Wave 3 glue regressions: Team Live Agents resolves memberId to sessionId, Decisions deep view allows 1..5, and LiveSyncEngine deduplicates poll timers", { timeout: 20_000 }, async () => {
  const stdin = new InlineMockInput();
  const stdout = new InlineMockOutput();
  const abort = new AbortController();
  const subscribedSessionIds: string[] = [];
  const handoffSessionIds: string[] = [];
  let previewHandlers: XtermPreviewHandlers | null = null;
  let latestState: WorkbenchState | null = null;

  const api: WorkbenchApi = {
    async request(path, _body, signal) {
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
    async json<T>(path: string): Promise<T> {
      if (path === "/teams/team-1") {
        return {
          id: "team-1",
          title: "Live Agents Team",
          status: "implementing",
          revision: 2,
          members: [
            { memberId: "mem-impl-1", sessionId: "sess-mem-1", role: "implementer", title: "Worker 1", status: "running", revision: 2 },
            { memberId: "mem-rev-2", sessionId: "sess-mem-2", role: "reviewer", title: "Reviewer 2", status: "running", revision: 2 },
          ],
          tasks: [],
          decisions: [],
          checks: [],
        } as T;
      }
      if (path === "/decision-queue") return { decisions: [] } as T;
      if (path === "/board") return { items: [] } as T;
      return {} as T;
    },
  };

  const runPromise = runWorkbench({
    api,
    stdin,
    stdout,
    initialWorkspace: "board",
    initialDeepView: { kind: "team", teamId: "team-1", tab: "live" },
    role: "owner",
    probeAppearance: false,
    syncEnabled: true,
    installSignalHandlers: false,
    signal: abort.signal,
    previewSource: {
      subscribe(sessionId, handlers) {
        subscribedSessionIds.push(sessionId);
        previewHandlers = handlers;
      },
    },
    onPtyHandoff: async req => { handoffSessionIds.push(req.sessionId); },
    onStateChange: next => { latestState = next; },
  });

  try {
    const deadline = Date.now() + 3000;
    while (subscribedSessionIds.length === 0) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for team member sessionId subscription");
      await new Promise(resolveWait => setTimeout(resolveWait, 15));
    }
    assert.deepEqual(subscribedSessionIds, ["sess-mem-1"]);
    previewHandlers!.onSnapshot("TEAM-LIVE-XTERM-OK\r\n", 80, 16);

    const renderDeadline = Date.now() + 3000;
    while (!stdout.vt.text().includes("TEAM-LIVE-XTERM-OK")) {
      if (Date.now() > renderDeadline) throw new Error(`Missing xterm blit in Team Live Agents:\n${stdout.vt.text()}`);
      await new Promise(resolveWait => setTimeout(resolveWait, 15));
    }

    stdin.send("\x1b[C");
    const stepDeadline = Date.now() + 3000;
    while (subscribedSessionIds.length < 2) {
      if (Date.now() > stepDeadline) throw new Error("Timed out waiting for second member sessionId subscription");
      await new Promise(resolveWait => setTimeout(resolveWait, 15));
    }
    assert.deepEqual(subscribedSessionIds, ["sess-mem-1", "sess-mem-2"]);
    assert.equal(latestState?.teamView.selectedMemberId, "mem-rev-2");

    stdin.send("\x07");
    const handoffDeadline = Date.now() + 3000;
    while (handoffSessionIds.length === 0 || !stdout.vt.text().includes("Returned from session sess-mem")) {
      if (Date.now() > handoffDeadline) throw new Error(`Timed out waiting for team live member PTY handoff resume:\n${stdout.vt.text()}`);
      await new Promise(resolveWait => setTimeout(resolveWait, 15));
    }
    assert.deepEqual(handoffSessionIds, ["sess-mem-2"]);

    stdin.send("q");
    await runPromise;
  } finally {
    abort.abort();
    await runPromise.catch(() => {});
  }

  let deepFromDecisions = createInitialWorkbenchState({ initialWorkspace: "decisions" });
  deepFromDecisions = reduceWorkbench(deepFromDecisions, {
    type: "decision-queue-snapshot",
    queue: { decisions: makeInitialDecisions() },
  });
  deepFromDecisions = reduceWorkbench(deepFromDecisions, {
    type: "push-deep-view",
    view: { kind: "team", teamId: "team-1", tab: "board" },
  });
  const digitEffects = adaptInputEvent(
    { type: "key", name: "1", text: "1", modifiers: { ctrl: false, alt: false, shift: false, meta: false }, protocol: "legacy", raw: "1" },
    deepFromDecisions,
    new ComposerController().getState(),
    { now: 1000 },
  );
  assert.deepEqual(digitEffects, [{ kind: "store", action: { type: "navigate-workspace", workspace: "board" } }]);

  const emptyDecisionsState = createInitialWorkbenchState({ initialWorkspace: "decisions" });
  const emptyDecisionDigitEffects = adaptInputEvent(
    { type: "key", name: "4", text: "4", modifiers: { ctrl: false, alt: false, shift: false, meta: false }, protocol: "legacy", raw: "4" },
    emptyDecisionsState,
    new ComposerController().getState(),
    { now: 1000 },
  );
  assert.deepEqual(emptyDecisionDigitEffects, [{ kind: "store", action: { type: "navigate-workspace", workspace: "sessions" } }]);

  let nextTimerId = 1;
  const activeTimers = new Map<number, () => void>();
  let releaseFirstPoll!: () => void;
  let pollCalls = 0;
  const syncApi: WorkbenchApi = {
    async request(_path, _body, signal) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener("abort", () => { try { controller.close(); } catch { return; } }, { once: true });
        },
      });
      return new Response(stream, { status: 200 });
    },
    async json<T>(path: string): Promise<T> {
      if (path === "/decision-queue") {
        pollCalls += 1;
        if (pollCalls === 1) {
          await new Promise<void>(resolvePoll => { releaseFirstPoll = resolvePoll; });
        }
        return { decisions: [] } as T;
      }
      return { items: [] } as T;
    },
  };

  const engine = new LiveSyncEngine({
    api: syncApi,
    context: { decisionsVisible: true, boardVisible: false, resourcesVisible: false },
    setTimer(fn) {
      const id = nextTimerId++;
      activeTimers.set(id, fn);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(handle) {
      activeTimers.delete(handle as unknown as number);
    },
  });
  engine.start();
  engine.setContext({ decisionsVisible: false, boardVisible: false, resourcesVisible: false });
  assert.equal(activeTimers.size, 1);
  releaseFirstPoll();
  await new Promise(resolveWait => setTimeout(resolveWait, 20));
  assert.equal(activeTimers.size, 1);
  engine.stop();
  assert.equal(activeTimers.size, 0);
});
