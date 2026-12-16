import test from "node:test";
import assert from "node:assert/strict";
import {
  Attr,
  CellGrid,
  stringWidth,
  type Rect,
} from "../packages/tui/src/render/cell.js";
import { DoubleBuffer } from "../packages/tui/src/render/diff.js";
import { ComposerController } from "../packages/tui/src/state/composer.js";
import {
  createInitialWorkbenchState,
  reduceWorkbench,
} from "../packages/tui/src/state/store.js";
import type {
  BoardSnapshot,
  DecisionQueueSnapshot,
  QueueDecision,
  WorkbenchState,
} from "../packages/tui/src/state/types.js";
import {
  ANSI_16_THEME,
  FOREST_DARK_THEME,
  NO_COLOR_THEME,
  THEMES,
  WARM_PAPER_THEME,
  type Theme,
} from "../packages/tui/src/theme/tokens.js";
import { VirtualTerminal } from "../packages/tui/src/testing/virtual-terminal.js";
import { renderBoardView } from "../packages/tui/src/views/board.js";
import { renderDecisionsView } from "../packages/tui/src/views/decisions.js";
import {
  renderWorkbenchFrame,
  resolveWorkbenchFrameLayout,
} from "../packages/tui/src/views/frame.js";
import {
  SLASH_COMMANDS,
  buildCommandPaletteEntries,
  buildMentionPaletteEntries,
  buildSlashPaletteEntries,
  filterPaletteEntries,
  renderOverlay,
} from "../packages/tui/src/views/palette.js";
import { renderSparkline, renderSwarmView } from "../packages/tui/src/views/swarm.js";
import { createWorkbenchScreenRenderer } from "../packages/tui/src/views/workbench-screen.js";
import {
  computeComposerScreenColumn,
  formatClockHHMM,
  formatClockHHMMSS,
  type BoardItemMeta,
  type SwarmRenderData,
  type ViewRenderContext,
} from "../packages/tui/src/views/view-types.js";

const BASE_NOW_MS = Date.UTC(2026, 11, 16, 14, 22, 9);

const VIEWPORTS: readonly { readonly width: number; readonly height: number }[] = [
  { width: 60, height: 20 },
  { width: 80, height: 24 },
  { width: 110, height: 32 },
  { width: 160, height: 48 },
];

function makeSampleDecisions(): DecisionQueueSnapshot {
  const teamDecision: QueueDecision = {
    kind: "team",
    key: "team:team-1:dec-1",
    since: new Date(BASE_NOW_MS - 4 * 60_000).toISOString(),
    origin: {
      id: "team-1",
      title: "Auth refactor",
      projectId: "proj-inf",
    },
    answerPath: "/api/teams/team-1/decisions/dec-1/answer",
    revision: 3,
    decision: {
      id: "dec-1",
      question: "Should the token migration drop legacy cookie format in this PR or keep dual-read for one release?",
      options: [
        "Keep dual-read for one release",
        "Drop legacy cookie format now",
        "Pause and wait for schema audit",
      ],
      answerMode: "single",
      createdAt: new Date(BASE_NOW_MS - 4 * 60_000).toISOString(),
      recommendation: {
        answers: ["Keep dual-read for one release"],
        reason: "Zero downtime during rolling host upgrades",
      },
    },
  };

  const destructiveSession: QueueDecision = {
    kind: "session",
    key: "session:sess-1:prompt-7",
    since: new Date(BASE_NOW_MS - 2 * 60_000).toISOString(),
    origin: {
      id: "sess-1",
      title: "codex · prod",
      projectId: "proj-inf",
    },
    answerPath: "/api/sessions/sess-1/prompts/answer",
    prompt: {
      id: 7,
      kind: "permission",
      title: "Run bash command: rm -rf ./build-cache && git clean -fdx",
      detail: "Destructive cleanup inside workspace root",
      options: [
        { index: 0, label: "Allow once", role: "accept" },
        { index: 1, label: "Deny", role: "reject" },
      ],
      acceptsText: false,
      destructive: { pattern: "rm -rf" },
      tool: { name: "Bash", input: { command: "rm -rf ./build-cache" } },
      source: "hook",
    },
  };

  const terminalOnlySession: QueueDecision = {
    kind: "session",
    key: "session:sess-2:prompt-9",
    since: new Date(BASE_NOW_MS - 90_000).toISOString(),
    origin: {
      id: "sess-2",
      title: "claude · interactive",
      projectId: "proj-inf",
    },
    answerPath: "/api/sessions/sess-2/prompts/answer",
    terminalOnly: true,
    prompt: {
      id: 9,
      kind: "menu",
      title: "Interactive TUI credential chooser requires terminal attachment",
      options: [{ index: 0, label: "Continue", role: "accept" }],
      acceptsText: false,
      source: "screen",
    },
  };

  const missionDecision: QueueDecision = {
    kind: "mission",
    key: "mission:miss-1:dec-9",
    since: new Date(BASE_NOW_MS - 60_000).toISOString(),
    origin: {
      id: "miss-1",
      title: "Fix resize race on reconnect",
      projectId: "proj-inf",
    },
    answerPath: "/api/missions/miss-1/decisions/dec-9/answer",
    revision: 4,
    decision: {
      id: "dec-9",
      question: "Keep legacy HTTP fallback on 503?",
      options: ["Yes, retry at 250/500/1000 ms", "Fail fast without retry"],
      answerMode: "single",
      createdAt: new Date(BASE_NOW_MS - 60_000).toISOString(),
      recommendation: {
        answers: ["Yes, retry at 250/500/1000 ms"],
        reason: "Handles short proxy restarts cleanly",
      },
    },
  };

  return {
    decisions: [teamDecision, destructiveSession, terminalOnlySession, missionDecision],
  };
}

function makeSampleBoard(): BoardSnapshot {
  return {
    items: [
      {
        kind: "mission",
        id: "miss-1",
        title: "Fix resize race on reconnect",
        groupId: "proj-inf",
        projectName: "infinite",
        column: "needs-input",
        status: "needs-input",
        detail: "Waiting on owner decision for HTTP fallback",
        createdAt: new Date(BASE_NOW_MS - 20 * 60_000).toISOString(),
        updatedAt: new Date(BASE_NOW_MS - 4 * 60_000).toISOString(),
        subtasks: { total: 4, running: 1, done: 2 },
      },
      {
        kind: "session",
        id: "sess-1",
        title: "Approve bash: npm run check",
        groupId: "proj-inf",
        projectName: "infinite",
        column: "needs-input",
        status: "needs-input",
        detail: "Prompt waiting in codex session",
        createdAt: new Date(BASE_NOW_MS - 10 * 60_000).toISOString(),
        updatedAt: new Date(BASE_NOW_MS - 60_000).toISOString(),
      },
      {
        kind: "team",
        id: "team-1",
        title: "Native CLI TUI foundation",
        groupId: "proj-inf",
        projectName: "infinite",
        column: "working",
        status: "implementing",
        detail: "Wave 2 views rendering in progress",
        createdAt: new Date(BASE_NOW_MS - 45 * 60_000).toISOString(),
        updatedAt: new Date(BASE_NOW_MS - 12 * 60_000).toISOString(),
      },
      {
        kind: "team",
        id: "team-2",
        title: "Audit permission replay log",
        groupId: "proj-inf",
        projectName: "infinite",
        column: "working",
        status: "reviewing",
        detail: "1 worker waiting on verification slot",
        createdAt: new Date(BASE_NOW_MS - 60 * 60_000).toISOString(),
        updatedAt: new Date(BASE_NOW_MS - 28 * 60_000).toISOString(),
      },
      {
        kind: "team",
        id: "team-3",
        title: "Shard monolithic test suites",
        groupId: "proj-inf",
        projectName: "infinite",
        column: "review",
        status: "ready-for-review",
        detail: "checked · reviewed",
        createdAt: new Date(BASE_NOW_MS - 90 * 60_000).toISOString(),
        updatedAt: new Date(BASE_NOW_MS - 60 * 60_000).toISOString(),
      },
      {
        kind: "mission",
        id: "miss-ended-1",
        title: "Archive completed rollout",
        groupId: "proj-inf",
        projectName: "infinite",
        column: "ended",
        status: "merged",
        detail: "Completed cleanly",
        createdAt: new Date(BASE_NOW_MS - 180 * 60_000).toISOString(),
        updatedAt: new Date(BASE_NOW_MS - 120 * 60_000).toISOString(),
      },
    ],
  };
}

function makeSampleSwarmData(): SwarmRenderData {
  return {
    units: [
      {
        key: "team:team-1",
        kind: "team",
        id: "team-1",
        title: "Native CLI TUI foundation",
        projectName: "infinite",
        status: "implementing",
        revision: 3,
        activeStage: "build",
        reachedStage: "build",
        live: true,
        costUsd: 1.42,
        unmeasured: 1,
        waitingCount: 2,
        waitReasons: [
          { kind: "owner-decision", summary: "Keep dual-read for one release?" },
          { kind: "worker-slot", summary: "1 scout queued for worker slot" },
        ],
        agents: [
          {
            id: "a-pm",
            unitKey: "team:team-1",
            role: "PM",
            stage: "plan",
            state: "reported",
            title: "Lead planner",
            provider: "claude",
            model: "Opus 4.6",
            observable: true,
            costUsd: 0.42,
            sparklineBuckets: [1, 2, 4, 3, 2, 1, 0, 0, 0, 0],
          },
          {
            id: "a-im",
            unitKey: "team:team-1",
            role: "IM",
            stage: "build",
            state: "working",
            title: "Views author",
            provider: "codex",
            model: "Codex 5",
            tool: "Bash(npm run check)",
            observable: true,
            costUsd: 1.0,
            sparklineBuckets: [0, 1, 2, 5, 7, 6, 8, 9, 7, 8],
          },
          {
            id: "a-rv",
            unitKey: "team:team-1",
            role: "RV",
            stage: "review",
            state: "needs-you",
            title: "Verifier",
            provider: "grok",
            model: "Grok",
            stalled: true,
            spinnerOnly: true,
            limited: true,
            observable: false,
            unmeasured: true,
            sparklineBuckets: [0, 0, 0, 0, 1, 0, 0, 0, 0, 0],
          },
        ],
      },
      {
        key: "team:team-2",
        kind: "team",
        id: "team-2",
        title: "Unmeasured scout run",
        projectName: "infinite",
        status: "discovering",
        revision: 1,
        activeStage: "scout",
        live: true,
        unmeasured: 1,
        waitReasons: [],
        agents: [
          {
            id: "a-sc",
            unitKey: "team:team-2",
            role: "SC",
            stage: "scout",
            state: "waiting",
            title: "Code scout",
            provider: "opencode",
            observable: false,
            unmeasured: true,
          },
        ],
      },
      {
        key: "team:team-old",
        kind: "team",
        id: "team-old",
        title: "Settled cleanup",
        status: "merged",
        live: false,
        waitReasons: [],
        agents: [],
      },
    ],
    areas: [
      {
        id: "packages/tui/src/views",
        projectName: "infinite",
        files: 6,
        links: [
          { agentId: "a-pm", agentRole: "PM", unitTitle: "Native CLI TUI", kind: "planned", observable: true },
          { agentId: "a-im", agentRole: "IM", unitTitle: "Native CLI TUI", kind: "read", observable: true },
          { agentId: "a-im", agentRole: "IM", unitTitle: "Native CLI TUI", kind: "edit", observable: true },
          { agentId: "a-rv", agentRole: "RV", unitTitle: "Native CLI TUI", kind: "integrated", observable: false },
        ],
      },
    ],
  };
}

function makeRichState(workspace: WorkbenchState["activeWorkspace"] = "board"): WorkbenchState {
  let state = createInitialWorkbenchState({
    initialWorkspace: workspace,
    role: "owner",
    activeProjectId: "proj-inf",
    projects: [
      { id: "proj-inf", name: "infinite" },
      { id: "proj-docs", name: "docs" },
    ],
  });
  state = reduceWorkbench(state, {
    type: "freshness-event",
    event: { type: "sync-ok", now: BASE_NOW_MS },
  });
  state = reduceWorkbench(state, { type: "board-snapshot", board: makeSampleBoard() });
  state = reduceWorkbench(state, { type: "decision-queue-snapshot", queue: makeSampleDecisions() });
  state = reduceWorkbench(state, {
    type: "sessions-snapshot",
    items: [
      {
        id: "sess-1",
        title: "Approve bash: npm run check",
        provider: "codex",
        projectId: "proj-inf",
        status: "running",
        executionLocation: "cloud",
      },
    ],
  });
  return state;
}

function makeContext(
  state: WorkbenchState,
  theme: Theme,
  composerController = new ComposerController(),
  extra?: Partial<ViewRenderContext>,
): ViewRenderContext {
  const composer = composerController.getState();
  const boardMeta = new Map<string, BoardItemMeta>([
    [
      "mission:miss-1",
      {
        revision: 4,
        waitReasons: ["Waiting on owner answer for HTTP 503 fallback"],
      },
    ],
    [
      "team:team-2",
      {
        revision: 2,
        activeStage: "review",
        waitingCount: 1,
        waitReasons: ["1 worker waiting on check runner"],
      },
    ],
  ]);
  return {
    state,
    theme,
    composer,
    composerDisplayColumn: computeComposerScreenColumn(composer),
    nowMs: BASE_NOW_MS,
    host: {
      hostName: "prod-box",
      executionLocation: "cloud",
      fuseLabel: "OK (18% day)",
      haltLabel: "off",
      permsLabel: "ready",
    },
    boardMeta,
    swarmData: makeSampleSwarmData(),
    mentionFiles: ["packages/tui/src/views/frame.ts", "packages/tui/src/views/swarm.ts"],
    ...extra,
  };
}

function renderToVirtualTerminal(
  width: number,
  height: number,
  ctx: ViewRenderContext,
  renderMain: (grid: CellGrid, rect: Rect, ctx: ViewRenderContext) => void,
): { vt: VirtualTerminal; grid: CellGrid; ansi: string; cursor?: { x: number; y: number } } {
  const buf = new DoubleBuffer(width, height);
  const { cursor } = renderWorkbenchFrame(buf.back, ctx, renderMain, renderOverlay);
  const commit = buf.commit({
    colorDepth: ctx.theme.colorDepth,
    cursor: cursor ? { x: cursor.x, y: cursor.y, visible: true } : { x: 0, y: 0, visible: false },
  });
  const vt = new VirtualTerminal(width, height);
  vt.feed(commit.output);
  const mismatches = vt.diffAgainstGrid(buf.back, { ignoreColors: !ctx.theme.colorEnabled });
  assert.deepEqual(mismatches, [], `VirtualTerminal mismatch at ${width}x${height} (${ctx.theme.name})`);
  return { vt, grid: buf.back, ansi: commit.output, cursor };
}

test("frame + primary views render cleanly across all 4 viewports and 4 themes with strict color degradation", () => {
  const workspaces: readonly {
    readonly id: WorkbenchState["activeWorkspace"];
    readonly render: (grid: CellGrid, rect: Rect, ctx: ViewRenderContext) => void;
  }[] = [
    { id: "board", render: renderBoardView },
    { id: "decisions", render: renderDecisionsView },
    { id: "swarm", render: renderSwarmView },
  ];

  for (const theme of Object.values(THEMES)) {
    for (const vp of VIEWPORTS) {
      for (const ws of workspaces) {
        const state = makeRichState(ws.id);
        const vpState = vp.width < 90
          ? reduceWorkbench(state, { type: "toggle-rail", visible: false })
          : state;
        const ctx = makeContext(vpState, theme);
        const { vt, ansi } = renderToVirtualTerminal(vp.width, vp.height, ctx, ws.render);

        assert.equal(vt.syncFramesCount, 1);
        assert.equal(vt.unbalancedSyncCount, 0);
        for (let y = 0; y < vp.height; y += 1) {
          assert.equal(
            stringWidth(vt.line(y)),
            vp.width,
            `row ${y} width drifted in ${ws.id} ${vp.width}x${vp.height} ${theme.name}`,
          );
        }

        const topRow = vt.line(0);
        if (vp.width < 90) {
          assert.ok(topRow.includes("[1]Brd"), `expected compact tabs at ${vp.width}`);
          assert.ok(topRow.includes("[2]Dec(4)"), `expected compact decision count at ${vp.width}`);
        } else {
          assert.ok(topRow.includes("[1]Board"), `expected full tabs at ${vp.width}`);
          assert.ok(topRow.includes("[2]Decisions(4)"), `expected full decision count at ${vp.width}`);
        }

        if (theme.name === "no-color") {
          assert.equal(/\x1b\[(?:[0-9;]*;)?(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/.test(ansi), false);
        } else if (theme.name === "ansi") {
          assert.equal(/\x1b\[(?:[0-9;]*;)?(?:38|48);(?:2|5);[0-9;]*m/.test(ansi), false);
        }
      }
    }
  }
});

test("frame preserves zero layout jump on stale/receipt transitions and aligns CJK/emoji cursor + paste pills + uncertain lock", () => {
  const composerCtrl = new ComposerController({ generateRequestId: () => "req-9a1f0000" });
  let state = makeRichState("board");
  state = reduceWorkbench(state, { type: "set-focus-area", focus: "composer" });

  const liveCtx = makeContext(state, WARM_PAPER_THEME, composerCtrl);
  const liveLayout = resolveWorkbenchFrameLayout(new CellGrid(110, 32), liveCtx);
  const liveRun = renderToVirtualTerminal(110, 32, liveCtx, renderBoardView);
  const liveLines = liveRun.vt.lines();
  const clock = formatClockHHMM(BASE_NOW_MS);
  assert.ok(liveLines[0]!.includes(`● live ${clock}`));

  const receiptCtx = makeContext(state, WARM_PAPER_THEME, composerCtrl, {
    receiptText: "Delivered to terminal 14:22:09 · agent execution unconfirmed",
  });
  const receiptRun = renderToVirtualTerminal(110, 32, receiptCtx, renderBoardView);
  const receiptLines = receiptRun.vt.lines();
  assert.ok(receiptLines[liveLayout.receiptSlot!.y]!.includes("Delivered to terminal 14:22:09"));
  for (let row = 1; row < liveLayout.receiptSlot!.y; row += 1) {
    assert.equal(receiptLines[row], liveLines[row], `body row ${row} jumped on receipt`);
  }
  assert.equal(receiptLines[liveLayout.footer.y], liveLines[liveLayout.footer.y]);

  let staleState = reduceWorkbench(state, {
    type: "freshness-event",
    event: { type: "sync-error", now: BASE_NOW_MS + 1000, error: "timeout" },
  });
  staleState = reduceWorkbench(staleState, {
    type: "freshness-event",
    event: { type: "tick", now: BASE_NOW_MS + 5000 },
  });
  const staleCtx = makeContext(staleState, WARM_PAPER_THEME, composerCtrl);
  const staleLayout = resolveWorkbenchFrameLayout(new CellGrid(110, 32), staleCtx);
  assert.deepEqual(staleLayout.body, liveLayout.body);
  assert.deepEqual(staleLayout.composer, liveLayout.composer);
  assert.deepEqual(staleLayout.footer, liveLayout.footer);
  const staleRun = renderToVirtualTerminal(110, 32, staleCtx, renderBoardView);
  assert.ok(staleRun.vt.line(0).includes(`▲ stale · last ${clock}`));
  assert.equal(staleRun.vt.line(0).includes("Decisions(4)"), false);

  composerCtrl.insertText("한글🚀a");
  const cjkState = makeContext(state, FOREST_DARK_THEME, composerCtrl, {
    composerDisplayColumn: composerCtrl.getState().cursor.displayColumn,
  });
  const cjkRun = renderToVirtualTerminal(110, 32, cjkState, renderBoardView);
  assert.ok(cjkRun.cursor, "composer cursor must be emitted while focused");
  const expectedCursorX = liveLayout.composer.x + 1 + 2 + stringWidth("한글🚀a");
  assert.equal(cjkRun.cursor!.x, expectedCursorX);
  assert.equal(cjkRun.cursor!.y, liveLayout.composer.y + 1);
  assert.equal(cjkRun.vt.cursorX, expectedCursorX);

  composerCtrl.insertText(" ");
  const longPaste = Array.from({ length: 8 }, (_, idx) => `line ${idx + 1}`).join("\n");
  const pill = composerCtrl.paste(longPaste);
  assert.ok(pill && pill.label === "[Pasted #1 · 8 lines]");
  const pillCtx = makeContext(state, FOREST_DARK_THEME, composerCtrl);
  const pillRun = renderToVirtualTerminal(110, 32, pillCtx, renderBoardView);
  const composerBodyRow = pillRun.vt.line(liveLayout.composer.y + 1);
  assert.ok(composerBodyRow.includes("[Pasted #1 · 8 lines]"));

  const submitted = composerCtrl.submit();
  assert.equal(submitted.ok, true);
  const lockedCtx = makeContext(state, FOREST_DARK_THEME, composerCtrl);
  const lockedRun = renderToVirtualTerminal(110, 32, lockedCtx, renderBoardView);
  const lockedScreen = lockedRun.vt.text();
  assert.ok(lockedScreen.includes("READ-ONLY LOCK"));
  assert.ok(lockedScreen.includes("Delivery unconfirmed"));
  assert.ok(lockedScreen.includes("Ctrl+R mark unsent"));
  assert.ok(lockedScreen.includes("Ctrl+X discard"));
});

test("palette, slash, mention, decision-inline, confirm, and help overlays enforce role gating and anchoring", () => {
  assert.ok(SLASH_COMMANDS.length >= 30);
  const viewerState = reduceWorkbench(makeRichState("board"), { type: "set-role", role: "viewer" });
  const viewerCtx = makeContext(viewerState, WARM_PAPER_THEME);

  const viewerPaletteEntries = buildCommandPaletteEntries(viewerCtx);
  const missionCmd = viewerPaletteEntries.find(entry => entry.label === "/mission");
  assert.ok(missionCmd);
  assert.equal(missionCmd.disabled, true);
  assert.ok(missionCmd.disabledReason?.includes("owner"));

  const ranked = filterPaletteEntries(buildSlashPaletteEntries(viewerCtx), "dec");
  assert.equal(ranked[0]?.label, "/decisions");

  const paletteState = reduceWorkbench(viewerState, {
    type: "push-overlay",
    overlay: { kind: "palette", query: "mission", selectedIndex: 0 },
  });
  const paletteRun = renderToVirtualTerminal(110, 32, makeContext(paletteState, WARM_PAPER_THEME), renderBoardView);
  assert.ok(paletteRun.vt.text().includes("Command Palette (Ctrl+K)"));
  assert.ok(paletteRun.vt.text().includes("owner only"));

  const slashState = reduceWorkbench(viewerState, {
    type: "push-overlay",
    overlay: { kind: "slash", query: "halt", selectedIndex: 0 },
  });
  const slashRun = renderToVirtualTerminal(110, 32, makeContext(slashState, FOREST_DARK_THEME), renderBoardView);
  assert.ok(slashRun.vt.text().includes("Slash Commands · /halt"));
  assert.ok(slashRun.vt.text().includes("/halt"));
  assert.ok(slashRun.vt.text().includes("owner only"));

  const mentionEntries = buildMentionPaletteEntries(viewerCtx);
  assert.ok(mentionEntries.some(entry => entry.label === "@project:infinite"));
  assert.ok(mentionEntries.some(entry => entry.label === "@file:packages/tui/src/views/frame.ts"));
  const mentionState = reduceWorkbench(viewerState, {
    type: "push-overlay",
    overlay: { kind: "mention", query: "frame", selectedIndex: 0, scope: "file" },
  });
  const mentionRun = renderToVirtualTerminal(110, 32, makeContext(mentionState, FOREST_DARK_THEME), renderBoardView);
  assert.ok(mentionRun.vt.text().includes("@file:packages/tui/src/views/frame.ts"));

  const inlineState = reduceWorkbench(makeRichState("board"), {
    type: "push-overlay",
    overlay: {
      kind: "decision-inline",
      decisionKey: "team:team-1:dec-1",
      targetKind: "team",
      targetId: "team-1",
    },
  });
  const inlineRun = renderToVirtualTerminal(110, 32, makeContext(inlineState, WARM_PAPER_THEME), renderBoardView);
  assert.ok(inlineRun.vt.text().includes("Inline Decision"));
  assert.ok(inlineRun.vt.text().includes("★ Agent recommendation (not approval)"));

  const confirmState = reduceWorkbench(makeRichState("board"), {
    type: "push-overlay",
    overlay: {
      kind: "confirm",
      id: "confirm-allow",
      title: "Confirm Destructive Command",
      message: "Allow rm -rf ./build-cache?",
      confirmPhrase: "allow",
      typedPhrase: "all",
      actionTag: "destructive-allow",
    },
  });
  const confirmRun = renderToVirtualTerminal(80, 24, makeContext(confirmState, WARM_PAPER_THEME), renderBoardView);
  assert.ok(confirmRun.vt.text().includes('Type "allow" and press Enter'));
  assert.ok(confirmRun.vt.text().includes("❯ all_"));
  assert.ok(confirmRun.vt.text().includes("[required]"));

  const helpState = reduceWorkbench(makeRichState("decisions"), {
    type: "push-overlay",
    overlay: { kind: "help", context: "decisions" },
  });
  const helpRun = renderToVirtualTerminal(110, 32, makeContext(helpState, NO_COLOR_THEME), renderDecisionsView);
  assert.ok(helpRun.vt.text().includes("Keybinding Cheat Sheet (?)"));
  assert.ok(helpRun.vt.text().includes("Shift+A"));
});

test("board renders Needs You, Working with mission/team tracks, Ready for review, collapsible Ended, and responsive preview", () => {
  const state = makeRichState("board");
  const wideRun = renderToVirtualTerminal(160, 48, makeContext(state, WARM_PAPER_THEME), renderBoardView);
  const wideText = wideRun.vt.text();
  assert.ok(wideText.includes("NEEDS YOU (2)"));
  assert.ok(wideText.includes("WORKING (2)"));
  assert.ok(wideText.includes("READY FOR REVIEW (1)"));
  assert.ok(wideText.includes("Ended (1 collapsed · press Space)"));
  assert.ok(wideText.includes("2/4"));
  assert.ok(wideText.includes("P·S·●·I·C·R·D"));
  assert.ok(wideText.includes("P·S·B·I·C·●·D"));
  assert.ok(wideText.includes("1w"));
  assert.ok(wideText.includes("PREVIEW · Fix resize race on reconnect"));
  assert.ok(wideText.includes("★ Agent recommendation (not approval)"));
  assert.ok(wideText.includes("[a] Answer inline"));

  const expandedState = reduceWorkbench(state, { type: "board-toggle-ended" });
  const expandedRun = renderToVirtualTerminal(110, 32, makeContext(expandedState, FOREST_DARK_THEME), renderBoardView);
  assert.ok(expandedRun.vt.text().includes("Archive completed rollout"));

  const compactState = reduceWorkbench(state, { type: "toggle-rail", visible: false });
  const compactNoPreview = renderToVirtualTerminal(80, 24, makeContext(compactState, WARM_PAPER_THEME), renderBoardView);
  assert.equal(compactNoPreview.vt.text().includes("PREVIEW ·"), false);

  const compactToggledPreview = renderToVirtualTerminal(
    80,
    24,
    makeContext(compactState, WARM_PAPER_THEME, new ComposerController(), { boardPreviewOpen: true }),
    renderBoardView,
  );
  assert.ok(compactToggledPreview.vt.text().includes("PREVIEW · Fix resize race on reconnect"));

  const compactRailOverlay = renderToVirtualTerminal(80, 24, makeContext(state, WARM_PAPER_THEME), renderBoardView);
  assert.ok(compactRailOverlay.vt.text().includes("WORKSPACES"));
  assert.ok(compactRailOverlay.vt.text().includes("HOST"));
});

test("decisions view enforces two-step select vs submit, destructive guard, terminalOnly, role notices, and instant stale dim", () => {
  let state = makeRichState("decisions");
  const initialRun = renderToVirtualTerminal(110, 32, makeContext(state, WARM_PAPER_THEME), renderDecisionsView);
  const initialText = initialRun.vt.text();
  assert.ok(initialText.includes("DECISIONS WAITING (4)"));
  assert.ok(initialText.includes("DECISION 1 OF 4"));
  assert.ok(initialText.includes("★ Agent recommendation (not approval):"));
  assert.ok(initialText.includes("▲ codex · prod"));

  state = reduceWorkbench(state, {
    type: "decision-key",
    input: { key: "1" },
    now: BASE_NOW_MS + 100,
  });
  const selectedRun = renderToVirtualTerminal(110, 32, makeContext(state, WARM_PAPER_THEME), renderDecisionsView);
  assert.ok(selectedRun.vt.text().includes("selected]"));
  assert.ok(selectedRun.vt.text().includes("[Enter] Submit selected option"));
  assert.equal(selectedRun.vt.text().includes("submitted · pending"), false);

  const submittedState = reduceWorkbench(state, {
    type: "decision-key",
    input: { key: "Enter" },
    now: BASE_NOW_MS + 200,
    requestId: "req-dec-1111",
  });
  const submittedRun = renderToVirtualTerminal(110, 32, makeContext(submittedState, WARM_PAPER_THEME), renderDecisionsView);
  assert.ok(submittedRun.vt.text().includes("submitted · pending"));
  assert.ok(submittedRun.vt.text().includes("Submitting (req req-dec-)"));

  let destrState = reduceWorkbench(makeRichState("decisions"), {
    type: "decision-key",
    input: { key: "j" },
    now: BASE_NOW_MS + 300,
  });
  destrState = reduceWorkbench(destrState, {
    type: "decision-key",
    input: { key: "A", shiftKey: true },
    now: BASE_NOW_MS + 400,
  });
  destrState = reduceWorkbench(destrState, {
    type: "decision-key",
    input: { key: "a" },
    now: BASE_NOW_MS + 410,
  });
  const destrRun = renderToVirtualTerminal(110, 32, makeContext(destrState, FOREST_DARK_THEME), renderDecisionsView);
  assert.ok(destrRun.vt.text().includes("DESTRUCTIVE PROMPT"));
  assert.ok(destrRun.vt.text().includes('Press Shift+A and type "allow"'));
  assert.ok(destrRun.vt.text().includes("❯ a_"));

  let termState = reduceWorkbench(makeRichState("decisions"), {
    type: "decision-key",
    input: { key: "j" },
    now: BASE_NOW_MS + 500,
  });
  termState = reduceWorkbench(termState, {
    type: "decision-key",
    input: { key: "j" },
    now: BASE_NOW_MS + 510,
  });
  const termRun = renderToVirtualTerminal(110, 32, makeContext(termState, WARM_PAPER_THEME), renderDecisionsView);
  assert.ok(termRun.vt.text().includes("TERMINAL ONLY"));
  assert.ok(termRun.vt.text().includes("[t] Attach Live Terminal"));

  let controllerMissionState = reduceWorkbench(termState, {
    type: "decision-key",
    input: { key: "j" },
    now: BASE_NOW_MS + 520,
  });
  controllerMissionState = reduceWorkbench(controllerMissionState, { type: "set-role", role: "controller" });
  const ctrlRun = renderToVirtualTerminal(110, 32, makeContext(controllerMissionState, WARM_PAPER_THEME), renderDecisionsView);
  assert.ok(ctrlRun.vt.text().includes("owner only for mission decisions"));

  const viewerState = reduceWorkbench(makeRichState("decisions"), { type: "set-role", role: "viewer" });
  const viewerRun = renderToVirtualTerminal(110, 32, makeContext(viewerState, NO_COLOR_THEME), renderDecisionsView);
  assert.ok(viewerRun.vt.text().includes("Role (viewer): read-only"));

  let staleDecisions = reduceWorkbench(makeRichState("decisions"), {
    type: "freshness-event",
    event: { type: "sync-error", now: BASE_NOW_MS + 1000, error: "lost connection" },
  });
  staleDecisions = reduceWorkbench(staleDecisions, {
    type: "freshness-event",
    event: { type: "tick", now: BASE_NOW_MS + 4500 },
  });
  const liveDecisionRun = renderToVirtualTerminal(110, 32, makeContext(makeRichState("decisions"), FOREST_DARK_THEME), renderDecisionsView);
  const staleDecisionRun = renderToVirtualTerminal(110, 32, makeContext(staleDecisions, FOREST_DARK_THEME), renderDecisionsView);
  assert.ok(staleDecisionRun.vt.text().includes("STALE"));

  const liveQuestionRow = liveDecisionRun.vt.lines().findIndex(line => line.includes("Should the token migration"));
  const staleQuestionRow = staleDecisionRun.vt.lines().findIndex(line => line.includes("Should the token migration"));
  assert.ok(liveQuestionRow > 0);
  assert.equal(staleQuestionRow, liveQuestionRow, "question line shifted when feed became stale");

  const questionCol = staleDecisionRun.vt.line(staleQuestionRow).indexOf("Should");
  assert.ok(questionCol >= 0);
  const dimmedCell = staleDecisionRun.vt.getCell(questionCol, staleQuestionRow)!;
  assert.equal((dimmedCell.attrs & Attr.Dim) !== 0, true, "stale decision card text must be dimmed");
});

test("swarm renders lanes, wall sparklines, separated code areas with no signal, State With Words legend, and fixed inspector strip", () => {
  assert.equal(renderSparkline([0, 1, 4, 8], 6), "▁▁▁▂▅█");

  const lanesState = makeRichState("swarm");
  const lanesRun = renderToVirtualTerminal(160, 48, makeContext(lanesState, FOREST_DARK_THEME), renderSwarmView);
  const lanesText = lanesRun.vt.text();
  for (const col of ["PLAN", "SCOUT", "BUILD", "INTEG", "CHECK", "REV", "SHIP"]) {
    assert.ok(lanesText.includes(col), `missing lane column ${col}`);
  }
  assert.ok(lanesText.includes("2 waits"));
  assert.ok(lanesText.includes("stall"));
  assert.ok(lanesText.includes("spin"));
  assert.ok(lanesText.includes("lim"));
  assert.ok(lanesText.includes("$1.42+"));
  assert.ok(lanesText.includes("—"));
  assert.ok(lanesText.includes("◉ needs you"));
  assert.ok(lanesText.includes("● working"));
  assert.ok(lanesText.includes("INSPECT · Native CLI TUI foundation"));

  const wallState = reduceWorkbench(lanesState, { type: "swarm-set-subview", subView: "wall" });
  const wallRun = renderToVirtualTerminal(160, 48, makeContext(wallState, WARM_PAPER_THEME), renderSwarmView);
  const wallText = wallRun.vt.text();
  assert.ok(wallText.includes("Bash(npm run check)"));
  assert.ok(wallText.includes("● working"));
  assert.ok(/[▁▂▃▄▅▆▇█]{6,}/.test(wallText));

  const areasState = reduceWorkbench(lanesState, { type: "swarm-set-subview", subView: "areas" });
  const areasRun = renderToVirtualTerminal(160, 48, makeContext(areasState, NO_COLOR_THEME), renderSwarmView);
  const areasText = areasRun.vt.text();
  assert.ok(areasText.includes("packages/tui/src/views"));
  assert.ok(areasText.includes("╌ planned:"));
  assert.ok(areasText.includes("· read:"));
  assert.ok(areasText.includes("─ edit:"));
  assert.ok(areasText.includes("━ integrated:"));
  assert.ok(areasText.includes("no signal"));

  const lanesInspectRow = lanesRun.vt.lines().findIndex(line => line.includes("INSPECT ·"));
  const wallInspectRow = wallRun.vt.lines().findIndex(line => line.includes("INSPECT ·"));
  const areasInspectRow = areasRun.vt.lines().findIndex(line => line.includes("INSPECT ·"));
  assert.ok(lanesInspectRow > 0);
  assert.equal(wallInspectRow, lanesInspectRow, "inspector strip shifted between Lanes and Wall");
  assert.equal(areasInspectRow, lanesInspectRow, "inspector strip shifted between Lanes and Areas");

  const fallbackCtx = makeContext(lanesState, ANSI_16_THEME, new ComposerController(), {
    swarmData: undefined,
  });
  const fallbackRun = renderToVirtualTerminal(160, 48, fallbackCtx, renderSwarmView);
  assert.ok(fallbackRun.vt.text().includes("Native CLI TUI foundation"));
  assert.ok(fallbackRun.vt.text().includes("solo sessions"));
});

test("decisions submitted badge uses exact and numbered-line matching without substring collisions", () => {
  const overlappingDecision: QueueDecision = {
    kind: "team",
    key: "team:team-overlap:dec-1",
    since: new Date(BASE_NOW_MS - 30_000).toISOString(),
    origin: { id: "team-overlap", title: "Overlap check", projectId: "proj-inf" },
    answerPath: "/api/teams/team-overlap/decisions/dec-1/answer",
    revision: 2,
    decision: {
      id: "dec-1",
      question: "Pick rollout policy?",
      options: ["Yes", "Yes, retry at 250ms"],
      answerMode: "single",
      createdAt: new Date(BASE_NOW_MS - 30_000).toISOString(),
    },
  };
  let state = makeRichState("decisions");
  state = reduceWorkbench(state, { type: "decision-queue-snapshot", queue: { decisions: [overlappingDecision] } });
  state = reduceWorkbench(state, { type: "decision-key", input: { key: "2" }, now: BASE_NOW_MS + 10 });
  state = reduceWorkbench(state, { type: "decision-key", input: { key: "Enter" }, now: BASE_NOW_MS + 20, requestId: "req-overlap-1" });

  const singleRun = renderToVirtualTerminal(110, 32, makeContext(state, WARM_PAPER_THEME), renderDecisionsView);
  const singleLines = singleRun.vt.lines().slice(1);
  const opt1Line = singleLines.find(line => line.includes("[1]") && line.includes("Yes"))!;
  const opt2Line = singleLines.find(line => line.includes("[2]") && line.includes("Yes, retry at 250ms"))!;
  assert.ok(opt1Line && opt2Line);
  assert.equal(opt1Line.includes("submitted · pending"), false, `substring option falsely badged: ${opt1Line}`);
  assert.equal(opt2Line.includes("submitted · pending"), true, `submitted option missing badge: ${opt2Line}`);

  const multiDecision: QueueDecision = {
    ...overlappingDecision,
    key: "team:team-overlap:dec-2",
    decision: {
      id: "dec-2",
      question: "Select targets?",
      options: ["Keep", "Keep dual-read", "Audit"],
      answerMode: "multiple",
      createdAt: new Date(BASE_NOW_MS - 20_000).toISOString(),
    },
  };
  let multiState = makeRichState("decisions");
  multiState = reduceWorkbench(multiState, { type: "decision-queue-snapshot", queue: { decisions: [multiDecision] } });
  multiState = reduceWorkbench(multiState, { type: "decision-key", input: { key: "2" }, now: BASE_NOW_MS + 30 });
  multiState = reduceWorkbench(multiState, { type: "decision-key", input: { key: "3" }, now: BASE_NOW_MS + 35 });
  multiState = reduceWorkbench(multiState, { type: "decision-key", input: { key: "Enter" }, now: BASE_NOW_MS + 40, requestId: "req-overlap-2" });

  const multiRun = renderToVirtualTerminal(110, 32, makeContext(multiState, FOREST_DARK_THEME), renderDecisionsView);
  const multiLines = multiRun.vt.lines().slice(1);
  const m1 = multiLines.find(line => line.includes("[1]") && line.includes("Keep"))!;
  const m2 = multiLines.find(line => line.includes("[2]") && line.includes("Keep dual-read"))!;
  const m3 = multiLines.find(line => line.includes("[3]") && line.includes("Audit"))!;
  assert.ok(m1 && m2 && m3);
  assert.equal(m1.includes("submitted · pending"), false, `multi substring option falsely badged: ${m1}`);
  assert.equal(m2.includes("submitted · pending"), true);
  assert.equal(m3.includes("submitted · pending"), true);
});

test("workbench-screen composes all views and deduplicates the Session Detail receipt slot into the single frame row", () => {
  const screenRenderer = createWorkbenchScreenRenderer();
  let state = makeRichState("sessions");
  state = reduceWorkbench(state, {
    type: "push-deep-view",
    view: { kind: "session", sessionId: "sess-1", tab: "chat" },
  });
  const composerCtrl = new ComposerController();
  const deliveredAt = "2026-12-16T14:22:09Z";
  const expectedClock = formatClockHHMMSS(deliveredAt);
  const buf = new DoubleBuffer(110, 32);
  screenRenderer(buf.back, {
    state,
    theme: WARM_PAPER_THEME,
    composer: composerCtrl.getState(),
    composerDisplayColumn: 0,
    nowMs: BASE_NOW_MS,
    host: { hostName: "prod-box" },
    inspectorData: {
      sessionDetail: {
        sessionId: "sess-1",
        messageSource: "transcript",
        messages: [{ id: "m1", role: "user", text: "Check status" }],
        deliveryReceipt: { state: "delivered", deliveredAt },
      },
    },
  });
  const commit = buf.commit({ colorDepth: WARM_PAPER_THEME.colorDepth, cursor: { x: 0, y: 0, visible: false } });
  const vt = new VirtualTerminal(110, 32);
  vt.feed(commit.output);
  const receiptRows = vt.lines().filter(line => line.includes("Delivered to terminal"));
  assert.equal(receiptRows.length, 1, `expected single deduplicated receipt row, got ${receiptRows.length}`);
  assert.ok(receiptRows[0]!.includes(`Delivered to terminal ${expectedClock} · agent execution unconfirmed`));
  assert.equal(vt.text().includes("Receipt slot · ready"), false);
});
