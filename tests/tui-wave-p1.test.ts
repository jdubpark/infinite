import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClientApi } from "../packages/host/src/client-api.js";
import { formatSessionLine, handleClientCommand, parseClientArgs } from "../packages/host/src/client.js";
import { handleMoveClientCommand, handleThreadClientCommand, parseMoveArgs, parseThreadSwitchArgs } from "../packages/host/src/thread-cli.js";
import { runInteractiveTui } from "../packages/host/src/tui-cli.js";
import { matchSlashCommands, parseSlashInput } from "../packages/host/src/tui-commands.js";
import { renderTuiFrame } from "../packages/host/src/tui-render.js";
import { createInitialTuiState } from "../packages/host/src/tui-state.js";
import type { TuiHostSnapshot, TuiState } from "../packages/host/src/tui-types.js";
import { enrichSessionLaunchMutation, handleWaveP1SlashCommand, parseWaveP1SessionArgs } from "../packages/host/src/tui-wave-p1.js";
import type { Session, WorkerState } from "../packages/host/src/types.js";
import type { FollowUpItem, SoloSpriteBudgetStatus, Thread, ThreadMoveReceipt, ThreadSwitchResponse } from "../packages/host/src/wave-p1-types.js";

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.from(chunk)));
    req.on("end", () => resolve(chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {}));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sampleSnapshot(session: Session & Partial<WorkerState>): TuiHostSnapshot {
  return {
    machineLabel: "cloud-host",
    origin: "https://host.example.test",
    role: "owner",
    projects: [{ key: "core", groupId: "core", groupName: "Core", repoProjectId: "core-repo", repoName: "Core repo", checkoutId: "core-repo", checkoutName: "Core repo", boundToCwd: true, primary: true }],
    board: { items: [] },
    sessions: [session],
    tasks: [{
      identity: `session:${session.id}`,
      kind: "session",
      id: session.id,
      title: session.title,
      projectLabel: "Core repo",
      projectId: session.projectId,
      bucket: "sessions",
      status: `${session.provider} · ${session.status}`,
      detail: `${session.provider} · ${session.executionLocation ?? "cloud"}`,
      updatedAt: session.createdAt,
    }],
    decisionQueue: [],
  };
}

test("CLI arg parsing and session formatting support --sprite, move, and thread commands", () => {
  const claudeSprite = parseClientArgs(["claude", "--sprite"]);
  assert.equal(claudeSprite.command, "claude");
  assert.equal(claudeSprite.options["--sprite"], true);
  assert.deepEqual(claudeSprite.args, []);

  const codexSpritePrompt = parseClientArgs(["--sprite", "codex", "Investigate"]);
  assert.equal(codexSpritePrompt.command, "codex");
  assert.equal(codexSpritePrompt.options["--sprite"], true);
  assert.deepEqual(codexSpritePrompt.args, ["Investigate"]);

  const nativeModelKept = parseClientArgs(["codex", "--model", "gpt-5.4", "Inspect"]);
  assert.deepEqual(nativeModelKept.args, ["--model", "gpt-5.4", "Inspect"]);

  const tuiSprite = parseClientArgs(["tui", "--sprite", "--project", "core"]);
  assert.equal(tuiSprite.command, "tui");
  assert.equal(tuiSprite.options["--sprite"], true);
  assert.equal(tuiSprite.options["--project"], "core");

  assert.throws(() => parseClientArgs(["--sprite", "--cloud", "claude"]), /execution location/);
  assert.throws(() => parseClientArgs(["--sprite", "--laptop", "codex"]), /execution location/);
  assert.throws(() => parseClientArgs(["tui", "--sprite", "--cloud"]), /execution location/);
  assert.throws(() => parseClientArgs(["--cloud", "--laptop", "codex"]), /either cloud execution or --laptop/);

  const sessionId = "11111111-1111-4111-8111-111111111111";
  const parsedMove = parseClientArgs(["move", sessionId, "--to", "sprite"]);
  assert.equal(parsedMove.command, "move");
  assert.deepEqual(parsedMove.args, [sessionId]);
  assert.deepEqual(parseMoveArgs(parsedMove.args, parsedMove.options), { targetId: sessionId, targetLocation: "sprite", json: false });

  const threadId = "22222222-2222-4222-8222-222222222222";
  const parsedSwitch = parseClientArgs(["thread", "switch", threadId, "--provider", "codex", "--account", "codex-pro", "--effort", "xhigh"]);
  assert.equal(parsedSwitch.command, "thread");
  assert.deepEqual(parsedSwitch.args, ["switch", threadId]);
  const switchBody = parseThreadSwitchArgs(threadId, parsedSwitch.options);
  assert.equal(switchBody.provider, "codex");
  assert.equal(switchBody.accountId, "codex-pro");
  assert.equal(switchBody.effort, "xhigh");

  const laptopSwitch = parseClientArgs(["thread", "switch", threadId, "--laptop"]);
  assert.equal(parseThreadSwitchArgs(threadId, laptopSwitch.options).executionLocation, "laptop");

  const baseSession: Session = {
    id: sessionId,
    provider: "claude",
    status: "running",
    title: "Sprite run",
    projectId: "core-repo",
    cwd: "/home/dev/projects/infinite",
    createdAt: "2026-12-12T00:00:00.000Z",
    contextVersion: 1,
    context: "",
    initialPrompt: "",
    executionLocation: "sprite",
    spriteName: "sp-alpha",
    spritePreviewUrl: "https://sp-alpha.sprites.dev:8080",
  };
  const spriteLineOnline = formatSessionLine({
    ...baseSession,
    execution: { location: "sprite", state: "online", cloudReady: true, spriteName: "sp-alpha", previewUrl: "https://sp-alpha.sprites.dev:8080", idleCostPerHourUsd: 0 },
  }, "cloud-host");
  assert.ok(spriteLineOnline.includes("sprite sandbox") && spriteLineOnline.includes("sp-alpha") && spriteLineOnline.includes("https://sp-alpha.sprites.dev:8080"));
  assert.ok(!spriteLineOnline.includes("zzz $0/hr"));

  const spriteLineCold = formatSessionLine({
    ...baseSession,
    spriteName: "sp-beta",
    execution: { location: "sprite", state: "cold", cloudReady: true, spriteName: "sp-beta", idleCostPerHourUsd: 0 },
  }, "cloud-host");
  assert.ok(spriteLineCold.includes("sprite sandbox") && spriteLineCold.includes("sp-beta") && spriteLineCold.includes("zzz $0/hr"));
});

test("CLI handlers and TUI Wave P1 commands execute against HTTP endpoints and render Sprite and queue pills", async () => {
  const sess1 = "11111111-1111-4111-8111-111111111111";
  const sess2 = "33333333-3333-4333-8333-333333333333";
  const sess3 = "44444444-4444-4444-8444-444444444444";
  const threadId = "22222222-2222-4222-8222-222222222222";
  const followUp1Id = "55555555-5555-4555-8555-555555555555";
  const followUp2Id = "66666666-6666-4666-8666-666666666666";

  const createdSessions: Record<string, unknown>[] = [];
  const switchCalls: Record<string, unknown>[] = [];
  const moveCalls: { path: string; body: Record<string, unknown> }[] = [];
  const followUpCalls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const spriteCalls: string[] = [];

  let currentSession: Session & Partial<WorkerState> = {
    id: sess1,
    threadId,
    provider: "claude",
    status: "running",
    title: "Wave P1 test session",
    projectId: "core-repo",
    cwd: "/home/dev/projects/infinite",
    createdAt: "2026-12-12T00:00:00.000Z",
    contextVersion: 1,
    context: "",
    initialPrompt: "hello",
    executionLocation: "cloud",
  };
  let currentThread: Thread = {
    id: threadId,
    projectId: "core-repo",
    title: "Wave P1 thread",
    cwd: "/home/dev/projects/infinite",
    createdAt: "2026-12-12T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    activeSessionId: sess1,
    sessionIds: [sess1],
    currentSelection: { provider: "claude", executionLocation: "cloud" },
    objectiveHeader: { objective: "Ship Wave P1", acceptedConstraints: ["Zero comments"] },
    turns: [],
    nativeBindings: {},
    handoffs: [],
    receipts: [],
    autoRotateEnabled: true,
  };
  let followUpItems: FollowUpItem[] = [];
  const budgetStatus: SoloSpriteBudgetStatus = {
    monthlyCapUsd: 300,
    currentMonthSpendUsd: 12.5,
    remainingBudgetUsd: 287.5,
    maxConcurrentActive: 32,
    activeSprites: 1,
    sleepingSprites: 2,
    heldRequests: 0,
    admissionAllowed: true,
  };

  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && path === "/api/me") {
      return sendJson(res, 200, { role: "owner", machine: { label: "cloud-host" }, terminal: { stream: true, raw: true }, projects: [{ id: "core-repo", name: "Core repo" }] });
    }
    if (req.method === "GET" && path === "/api/project-groups") {
      return sendJson(res, 200, { groups: [{ id: "core", name: "Core", repos: [{ projectId: "core-repo", name: "Core repo", path: "/home/dev/projects/infinite", checkouts: [{ projectId: "core-repo", name: "Core repo", path: "/home/dev/projects/infinite", primary: true, teamReady: true }] }] }] });
    }
    if (req.method === "GET" && path === "/api/board") return sendJson(res, 200, { items: [] });
    if (req.method === "GET" && path === "/api/decision-queue") return sendJson(res, 200, { decisions: [] });
    if (req.method === "GET" && path === "/api/halt") return sendJson(res, 200, { readable: true, host: null, projects: [] });
    if (req.method === "GET" && path === "/api/fuse") return sendJson(res, 200, { host: { state: "closed" }, projects: [] });
    if (req.method === "GET" && path === "/api/provider-accounts") {
      return sendJson(res, 200, { accounts: [{ id: "codex-pro", provider: "codex", label: "Codex Pro", enabled: true, quotaPoolId: "pool-1", continuationId: "c1", bindingVersion: 1 }], instances: [], continuations: [], quotaPools: [] });
    }
    if (req.method === "GET" && path === "/api/sessions") return sendJson(res, 200, { sessions: [currentSession] });
    if (req.method === "POST" && path === "/api/sessions") {
      const body = await readBody(req);
      createdSessions.push(body);
      return sendJson(res, 201, { ...currentSession, id: sess3, executionLocation: body.executionLocation ?? "cloud", title: body.title });
    }
    if (req.method === "GET" && path.startsWith("/api/sessions/") && path.endsWith("/followups")) {
      const sid = path.split("/")[3]!;
      followUpCalls.push({ method: "GET", path });
      return sendJson(res, 200, { threadId, sessionId: sid, paused: false, items: followUpItems });
    }
    if (req.method === "POST" && path.startsWith("/api/sessions/") && path.endsWith("/followups")) {
      const sid = path.split("/")[3]!;
      const body = await readBody(req);
      followUpCalls.push({ method: "POST", path, body });
      const newItem: FollowUpItem = {
        id: followUpItems.length === 0 ? followUp1Id : followUp2Id,
        requestId: String(body.requestId),
        revision: 1,
        threadId,
        sessionId: sid,
        text: String(body.text),
        mode: body.mode === "steer" ? "steer" : "queue",
        status: "queued",
        createdAt: "2026-12-12T00:01:00.000Z",
        updatedAt: "2026-12-12T00:01:00.000Z",
      };
      followUpItems = [...followUpItems, newItem];
      return sendJson(res, 201, { threadId, sessionId: sid, paused: false, items: followUpItems });
    }
    if (req.method === "PUT" && path.includes("/followups/")) {
      const fid = path.split("/")[5]!;
      const body = await readBody(req);
      followUpCalls.push({ method: "PUT", path, body });
      followUpItems = followUpItems.map(item => {
        if (item.id !== fid || item.status !== "queued") return item;
        if (typeof body.revision !== "number" || body.revision <= item.revision) return item;
        return {
          ...item,
          revision: body.revision,
          ...(typeof body.text === "string" ? { text: body.text } : {}),
          ...(body.mode === "queue" || body.mode === "steer" ? { mode: body.mode } : {}),
        };
      });
      return sendJson(res, 200, { threadId, sessionId: currentSession.id, paused: false, items: followUpItems });
    }
    if (req.method === "DELETE" && path.includes("/followups/")) {
      const fid = path.split("/")[5]!;
      followUpCalls.push({ method: "DELETE", path });
      followUpItems = followUpItems.filter(item => item.id !== fid);
      return sendJson(res, 200, { threadId, sessionId: currentSession.id, paused: false, items: followUpItems });
    }
    if (req.method === "GET" && path.startsWith("/api/sessions/")) return sendJson(res, 200, currentSession);
    if (req.method === "POST" && path.endsWith("/move")) {
      const body = await readBody(req);
      moveCalls.push({ path, body });
      const targetLoc = body.targetLocation as "cloud" | "laptop" | "sprite";
      currentSession = {
        ...currentSession,
        id: sess3,
        executionLocation: targetLoc,
        spriteName: targetLoc === "sprite" ? "sp-moved" : undefined,
        spritePreviewUrl: targetLoc === "sprite" ? "https://sp-moved.sprites.dev:8080" : undefined,
      };
      currentThread = { ...currentThread, activeSessionId: sess3, sessionIds: [...currentThread.sessionIds, sess3], currentSelection: { ...currentThread.currentSelection, executionLocation: targetLoc } };
      const receipt: ThreadMoveReceipt = {
        transferKey: "tk-1",
        transferId: "tr-1",
        sourceMachineId: "m-1",
        sourceThreadId: threadId,
        targetThreadId: threadId,
        targetSessionId: sess3,
        targetCwd: "/home/dev/projects/infinite-moved",
        detachedWorktree: true,
        milestones: [
          { milestone: "workspace-installed", at: "2026-12-12T00:02:00.000Z" },
          { milestone: "conversation-imported", at: "2026-12-12T00:02:01.000Z" },
          { milestone: "continuation-dispatched", at: "2026-12-12T00:02:02.000Z" },
          { milestone: "continuation-observed", at: "2026-12-12T00:02:03.000Z" },
        ],
        completed: true,
      };
      return sendJson(res, 200, receipt);
    }
    if (req.method === "GET" && path === "/api/threads") return sendJson(res, 200, { threads: [currentThread] });
    if (req.method === "GET" && path === `/api/threads/${threadId}`) return sendJson(res, 200, currentThread);
    if (req.method === "POST" && path === `/api/threads/${threadId}/switch`) {
      const body = await readBody(req);
      switchCalls.push(body);
      currentThread = {
        ...currentThread,
        activeSessionId: sess2,
        sessionIds: [...new Set([...currentThread.sessionIds, sess2])],
        currentSelection: {
          ...currentThread.currentSelection,
          ...(typeof body.provider === "string" ? { provider: body.provider as Thread["currentSelection"]["provider"] } : {}),
          ...(typeof body.accountId === "string" ? { accountId: body.accountId } : {}),
          ...(typeof body.model === "string" ? { model: body.model } : {}),
          ...(typeof body.effort === "string" ? { effort: body.effort as Thread["currentSelection"]["effort"] } : {}),
        },
      };
      currentSession = { ...currentSession, id: sess2, provider: currentThread.currentSelection.provider };
      const response: ThreadSwitchResponse = {
        thread: currentThread,
        previousSessionId: sess1,
        activeSessionId: sess2,
        resumedMode: "context-handoff",
        receipt: { id: "rec-1", kind: "provider-switched", at: "2026-12-12T00:03:00.000Z", summary: `Switched thread to ${currentThread.currentSelection.provider}` },
      };
      return sendJson(res, 200, response);
    }
    if (req.method === "GET" && path === "/api/solo-sprites/status") { spriteCalls.push("GET /solo-sprites/status"); return sendJson(res, 200, budgetStatus); }
    if (req.method === "POST" && (path.endsWith("/sleep") || path.endsWith("/wake"))) {
      spriteCalls.push(`POST ${path}`);
      return sendJson(res, 200, { sprite: { spriteName: "sp-1", state: path.endsWith("/sleep") ? "cold" : "online", previewUrl: "https://sp-1.sprites.dev:8080" } });
    }
    return sendJson(res, 404, { error: "Not found" });
  });

  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address() as { port: number };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "infinite-wave-p1-test-")));
  const cfgPath = join(dir, "client.json");
  const clientConfig = { origin: `http://127.0.0.1:${address.port}`, token: "t".repeat(40), projectId: "core-repo" };
  writeFileSync(cfgPath, JSON.stringify(clientConfig), { mode: 0o600 });
  const api = createClientApi(clientConfig);

  try {
    assert.ok(matchSlashCommands("/sw").some(spec => spec.name === "switch"));
    assert.ok(matchSlashCommands("/sp").some(spec => spec.name === "sprite"));
    assert.equal(parseSlashInput("/queue add test")?.spec?.name, "queue");
    assert.equal(parseSlashInput("/steer fix now")?.spec?.name, "steer");

    assert.equal(await handleClientCommand(["--client-config", cfgPath, "--project", "core-repo", "--detach", "claude", "--sprite"]), true);
    assert.equal(createdSessions.at(-1)?.executionLocation, "sprite");
    assert.equal(await handleMoveClientCommand([sess1], { "--to": "sprite" }, api), true);
    assert.equal(moveCalls[0]?.path, `/api/sessions/${sess1}/move`);
    assert.equal(moveCalls[0]?.body.targetLocation, "sprite");
    assert.equal(await handleThreadClientCommand(["list"], { "--json": true }, api), true);
    assert.equal(await handleThreadClientCommand(["show", threadId], { "--json": true }, api), true);
    assert.equal(await handleThreadClientCommand(["switch", threadId], { "--provider": "codex", "--account": "codex-pro", "--effort": "xhigh" }, api), true);
    assert.equal(switchCalls[0]?.provider, "codex");
    assert.equal(switchCalls[0]?.accountId, "codex-pro");
    assert.equal(switchCalls[0]?.effort, "xhigh");

    currentSession = { ...currentSession, id: sess1, provider: "claude", executionLocation: "cloud" };
    let state: TuiState = { ...createInitialTuiState(sampleSnapshot(currentSession)), focus: { kind: "session", id: sess1, title: "Wave P1 test session", projectLabel: "Core repo" }, selectedSessionId: sess1, activeThread: currentThread };

    const spriteToggle = await handleWaveP1SlashCommand(api, state, "sprite", "", "/sprite");
    assert.equal(spriteToggle.handled, true);
    if (spriteToggle.handled) { state = spriteToggle.state; assert.equal(state.defaultExecutionLocation, "sprite"); assert.equal(state.soloSpriteBudget?.monthlyCapUsd, 300); }
    assert.ok(spriteCalls.includes("GET /solo-sprites/status"));

    const spriteSleep = await handleWaveP1SlashCommand(api, state, "sprite", "sleep sp-1", "/sprite sleep sp-1");
    assert.equal(spriteSleep.handled, true);
    assert.ok(spriteCalls.includes("POST /api/solo-sprites/sp-1/sleep"));

    const switchRes = await handleWaveP1SlashCommand(api, state, "switch", "codex codex-pro --model gpt-5.4 --effort xhigh", "/switch codex codex-pro --model gpt-5.4 --effort xhigh");
    assert.equal(switchRes.handled, true);
    if (switchRes.handled) { state = switchRes.state; assert.equal(state.selectedSessionId, sess2); assert.equal(state.focus?.id, sess2); assert.equal(state.transcript.at(-1)?.authority, "host-receipt"); }

    const queuedRes = await handleWaveP1SlashCommand(api, state, "queue", "Run verification", "/queue Run verification");
    assert.equal(queuedRes.handled, true);
    if (queuedRes.handled) state = queuedRes.state;
    assert.equal(followUpCalls.at(-1)?.method, "POST");
    assert.equal(followUpCalls.at(-1)?.path, `/api/sessions/${sess2}/followups`);
    assert.equal(followUpCalls.at(-1)?.body?.mode, "queue");

    const steerRes = await handleWaveP1SlashCommand(api, state, "steer", "Check race conditions", "/steer Check race conditions");
    assert.equal(steerRes.handled, true);
    if (steerRes.handled) state = steerRes.state;
    assert.equal(followUpCalls.at(-1)?.method, "POST");
    assert.equal(followUpCalls.at(-1)?.body?.mode, "steer");

    const promoteRes = await handleWaveP1SlashCommand(api, state, "queue", "promote 1", "/queue promote 1");
    assert.equal(promoteRes.handled, true);
    if (promoteRes.handled) state = promoteRes.state;
    assert.equal(followUpCalls.at(-1)?.method, "PUT");
    assert.equal(followUpCalls.at(-1)?.path, `/api/sessions/${sess2}/followups/${followUp1Id}`);
    assert.equal(followUpCalls.at(-1)?.body?.revision, 2);
    assert.equal(followUpCalls.at(-1)?.body?.mode, "steer");
    assert.equal(followUpCalls.at(-1)?.body?.position, 0);
    assert.equal(followUpItems.find(item => item.id === followUp1Id)?.mode, "steer");
    assert.equal(followUpItems.find(item => item.id === followUp1Id)?.revision, 2);

    followUpItems = followUpItems.map(item => (item.id === followUp1Id ? { ...item, revision: 3, mode: "queue" } : item));
    const staleState: TuiState = {
      ...state,
      followUps: followUpItems.map(item => (item.id === followUp1Id ? { ...item, revision: 1, mode: "queue" } : item)),
    };
    await assert.rejects(
      () => handleWaveP1SlashCommand(api, staleState, "queue", "promote 1", "/queue promote 1"),
      /could not be promoted to steer/,
    );

    const rmRes = await handleWaveP1SlashCommand(api, state, "queue", "rm 1", "/queue rm 1");
    assert.equal(rmRes.handled, true);
    if (rmRes.handled) state = rmRes.state;
    assert.equal(followUpCalls.at(-1)?.method, "DELETE");
    assert.equal(followUpCalls.at(-1)?.path, `/api/sessions/${sess2}/followups/${followUp1Id}`);

    const moveRes = await handleWaveP1SlashCommand(api, state, "move", "sprite", "/move sprite");
    assert.equal(moveRes.handled, true);
    if (moveRes.handled) { state = moveRes.state; assert.equal(state.selectedSessionId, sess3); assert.equal(state.focus?.id, sess3); }

    const onlineSpriteState: TuiState = {
      ...state,
      followUps: followUpItems,
      followUpsPausedReason: "owner-halt",
      snapshot: sampleSnapshot({
        ...currentSession,
        id: sess3,
        executionLocation: "sprite",
        spriteName: "sp-moved",
        spritePreviewUrl: "https://sp-moved.sprites.dev:8080",
        execution: { location: "sprite", state: "online", cloudReady: true, spriteName: "sp-moved", previewUrl: "https://sp-moved.sprites.dev:8080", idleCostPerHourUsd: 0 },
      }),
    };
    const onlineFrame = renderTuiFrame(onlineSpriteState, null, { columns: 140, rows: 20, color: false });
    assert.ok(onlineFrame.plainLines[0]!.includes("[queued: 1]") && onlineFrame.plainLines[0]!.includes("[paused: owner-halt]"));
    assert.ok(onlineFrame.plainLines[1]!.includes("[sprite:online :8080]"));
    assert.ok(onlineFrame.plainLines.join("\n").includes("◆ [host receipt] "));

    const coldSpriteState: TuiState = {
      ...onlineSpriteState,
      snapshot: sampleSnapshot({
        ...currentSession,
        id: sess3,
        executionLocation: "sprite",
        execution: { location: "sprite", state: "cold", cloudReady: true, spriteName: "sp-moved", idleCostPerHourUsd: 0 },
      }),
    };
    assert.ok(renderTuiFrame(coldSpriteState, null, { columns: 140, rows: 20, color: false }).plainLines[1]!.includes("[sprite:cold zzz $0/hr]"));

    const p1SessionArgs = parseWaveP1SessionArgs("claude --sprite --model claude-opus-4-6 --effort high Fix bug");
    assert.equal(p1SessionArgs.executionLocation, "sprite");
    assert.equal(p1SessionArgs.model, "claude-opus-4-6");
    assert.equal(p1SessionArgs.effort, "high");
    const enriched = enrichSessionLaunchMutation(
      { requestId: "r1", label: "s", endpoint: "/sessions", method: "POST", body: { requestId: "r1" } },
      { ...state, defaultExecutionLocation: "sprite" },
    );
    assert.equal((enriched.body as Record<string, unknown>).executionLocation, "sprite");

    await runInteractiveTui(api, clientConfig, cfgPath, { "--sprite": true }, ["/session claude Launch in sprite"], {
      tty: false,
      output: { write: () => true } as unknown as NodeJS.WritableStream,
    });
    assert.equal(createdSessions.at(-1)?.executionLocation, "sprite");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
});
