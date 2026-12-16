import test from "node:test";
import assert from "node:assert/strict";
import { CellGrid, colorEquals, rgb, type Rect } from "../packages/tui/src/render/cell.js";
import { diffFrames } from "../packages/tui/src/render/diff.js";
import { XtermPane } from "../packages/tui/src/render/xterm-pane.js";
import { ComposerController } from "../packages/tui/src/state/composer.js";
import { createInitialWorkbenchState, reduceWorkbench } from "../packages/tui/src/state/store.js";
import type {
  EntryHead,
  MissionProgressPage,
  MissionProgressResyncReason,
  SessionSummary,
  SystemSubTab,
  TeamSubTab,
  WorkbenchState,
} from "../packages/tui/src/state/types.js";
import { VirtualTerminal } from "../packages/tui/src/testing/virtual-terminal.js";
import {
  FOREST_DARK_THEME,
  NO_COLOR_THEME,
  WARM_PAPER_THEME,
  type Theme,
} from "../packages/tui/src/theme/tokens.js";
import {
  BRIEF_HONESTY_FOOTER,
  formatBalance,
  formatBytes,
  formatClock,
  formatCompactAge,
  formatHonestMoney,
  sanitizeControlChars,
  type InspectorDataBundle,
  type InspectorRenderContext,
} from "../packages/tui/src/views/inspector-helpers.js";
import { formatClockHHMMSS } from "../packages/tui/src/views/view-types.js";
import { renderMissionView } from "../packages/tui/src/views/mission.js";
import { renderSessionDetailView, renderSessionsView } from "../packages/tui/src/views/sessions.js";
import { renderSystemView } from "../packages/tui/src/views/system.js";
import { renderTeamView } from "../packages/tui/src/views/team.js";

const VIEWPORTS: readonly (readonly [number, number])[] = [
  [60, 20],
  [80, 24],
  [110, 32],
  [160, 48],
];

const THEMES: readonly Theme[] = [WARM_PAPER_THEME, FOREST_DARK_THEME, NO_COLOR_THEME];
const NOW_MS = Date.parse("2026-12-16T14:30:00Z");

function makeContext(
  state: WorkbenchState,
  theme: Theme,
  options?: {
    xtermPanes?: ReadonlyMap<string, XtermPane>;
    inspectorData?: InspectorDataBundle;
  },
): InspectorRenderContext {
  const composer = new ComposerController().getState();
  return {
    state,
    theme,
    composer,
    composerDisplayColumn: 0,
    nowMs: NOW_MS,
    ...(options?.xtermPanes ? { xtermPanes: options.xtermPanes } : {}),
    ...(options?.inspectorData ? { inspectorData: options.inspectorData } : {}),
  };
}

function renderToVt(
  width: number,
  height: number,
  theme: Theme,
  draw: (grid: CellGrid, rect: Rect) => void,
): { grid: CellGrid; vt: VirtualTerminal; text: string } {
  const grid = new CellGrid(width, height, theme.styles.base);
  const rect: Rect = { x: 0, y: 0, width, height };
  draw(grid, rect);
  const ansi = diffFrames(null, grid, {
    synchronized: true,
    colorDepth: theme.colorDepth,
    fullRedraw: true,
  });
  const vt = new VirtualTerminal(width, height);
  vt.feed(ansi);
  assert.equal(vt.unbalancedSyncCount, 0);
  const mismatches = vt.diffAgainstGrid(grid, { ignoreColors: !theme.colorEnabled });
  assert.deepEqual(mismatches, [], `VirtualTerminal mismatch at ${width}x${height} (${theme.name})`);
  return { grid, vt, text: vt.text() };
}

function sampleEntries(): EntryHead[] {
  return [
    {
      entryId: "entry-11111111",
      seq: 1,
      scope: "run",
      runId: "team-8c21f0ab",
      revision: 2,
      at: "2026-12-16T14:10:00Z",
      kind: "check",
      author: "host",
      authority: "receipt",
      taskId: "t-core",
      headCommit: "abcdef1234567890",
      paths: ["packages/tui/src/views/team.ts"],
      summary: "Initial check failed on lint",
      bodyBytes: 120,
      state: "superseded",
    },
    {
      entryId: "entry-22222222",
      seq: 2,
      scope: "run",
      runId: "team-8c21f0ab",
      revision: 2,
      at: "2026-12-16T14:15:00Z",
      kind: "direction",
      author: "owner",
      authority: "direction",
      paths: [],
      summary: "Keep header band fixed across polls",
      bodyBytes: 64,
      state: "active",
    },
    {
      entryId: "entry-33333333",
      seq: 3,
      scope: "run",
      runId: "team-8c21f0ab",
      revision: 2,
      at: "2026-12-16T14:22:09Z",
      kind: "report",
      author: "member",
      authority: "claim",
      authorMemberId: "mem-impl-1",
      authorRole: "implementer",
      taskId: "t-core",
      headCommit: "1234567890abcdef",
      paths: ["packages/tui/src/views/team.ts", "packages/tui/src/views/mission.ts"],
      summary: "Implemented inspector views with 한글 지원 🚀",
      bodyBytes: 420,
      supersedes: "entry-11111111",
      state: "active",
    },
  ];
}

function sampleTeamBundle(): InspectorDataBundle {
  return {
    team: {
      id: "team-8c21f0ab",
      title: "Build Native CLI Inspectors 한글 🚀",
      status: "implementing",
      revision: 2,
      projectId: "infinite",
      branch: "feat/native-cli-tui",
      linearId: "INF-612",
      linearUrl: "https://linear.app/example/issue/INF-612",
      waitReasons: [
        { kind: "linear-sync", summary: "Syncing Linear status" },
        { kind: "stalled", summary: "Scout stalled on long grep" },
        { kind: "owner-decision", summary: "Confirm dual-read retention" },
      ],
      decisions: [
        {
          id: "dec-team-1",
          question: "Keep fallback flag for legacy scripts?",
          options: ["Yes", "No"],
          revision: 2,
          recommendation: { answers: ["Yes"], reason: "Prevents breaking non-TTY scripts" },
        },
      ],
      criteria: [
        { id: "c1", statement: "Zero flicker on split views", provisionalState: "partially-met" },
      ],
      tasks: [
        { id: "t-core", title: "Core helpers", status: "integrated", criterionIds: ["c1"], commit: "12345678", profileId: "gpt-6.3" },
        { id: "t-views", title: "Inspector screens", status: "running", dependsOn: ["t-core"], criterionIds: ["c1"], profileId: "neon-4" },
      ],
      members: [
        {
          memberId: "mem-impl-1",
          sessionId: "sess-mem-1",
          role: "implementer",
          title: "Views author",
          status: "running",
          revision: 2,
          taskId: "t-views",
          modelLabel: "neon-4",
          stalledAt: "2026-12-16T14:25:00Z",
          spinnerOnlySince: "2026-12-16T14:26:00Z",
          pendingLimit: true,
          replacesMemberId: "mem-old-9",
          usage: { tokens: 124_500, usd: 1.42, unpriced: 1, measured: true },
        },
        {
          memberId: "mem-old-9",
          sessionId: "sess-mem-old",
          role: "scout",
          title: "Initial scout",
          status: "stopped",
          revision: 1,
          exitConfirmedAt: "2026-12-16T14:05:00Z",
          stoppedReason: "completed discovery",
          replacedByMemberId: "mem-impl-1",
          usage: { tokens: null, usd: null, measured: false },
        },
      ],
      entryDetails: {
        "entry-33333333": {
          entryId: "entry-33333333",
          body: {
            command: { command: "npm", args: ["run", "check"] },
            status: "passed",
            exitCode: 0,
            round: 2,
            report: {
              verdict: "approved",
              summary: "All **inspector** rendering checks passed.",
              acceptance: [
                { criterion: "c1", verdict: "pass", evidence: "Verified across 4 viewports" },
              ],
            },
            changedPaths: { paths: ["packages/tui/src/views/team.ts", "packages/tui/src/views/mission.ts"] },
            output: "PASS tests/tui-views-inspectors.test.ts\nok 1 - team view",
          },
        },
        "entry-11111111": {
          entryId: "entry-11111111",
          body: { status: "failed", exitCode: 1, output: "lint error on line 12" },
        },
      },
      memberEvents: {
        "sess-mem-1": [
          { at: "2026-12-16T14:28:10Z", text: "Input delivered: run cloud check" },
          { at: "2026-12-16T14:29:02Z", text: "Signal tool-start: bash" },
        ],
      },
      brief: {
        state: "ready",
        engine: "jevcode",
        authorRole: "project-manager",
        generatedAt: "2026-12-16T14:20:00Z",
        summary: "Added pure cell-grid inspectors for Team, Mission, Sessions, and System.",
        architecture: [
          {
            text: "Inspector views share InspectorRenderContext with zero runtime coupling.",
            citations: [{ source: "packages/tui/src/views/inspector-helpers.ts", line: 1, url: "https://example.com/helpers" }],
          },
        ],
        review: [
          { priority: "P1", area: "Honesty footers", why: "Briefs must never imply approval", question: "Is disclaimer visible at 60x20?" },
        ],
        changes: [{ text: "Implemented five inspector view modules" }],
        checks: [{ text: "VirtualTerminal diff verified with 0 mismatches" }],
        guidance: [{ basis: "observed", text: "Keep zero comments in tracked TS files" }],
        unknowns: ["Wave 3 runtime wiring pending merge"],
      },
      checks: [
        {
          revision: 2,
          round: 2,
          status: "passed",
          headCommit: "1234567890abcdef",
          exitCode: 0,
          command: "npx tsx --test tests/tui-views-inspectors.test.ts",
          outputTail: "ok 1 - all viewports clean",
        },
      ],
      usageTotal: { tokens: 124_500, usd: 1.42, unpriced: 1, measuredMembers: 1, unmeasuredMembers: 1 },
    },
  };
}

function sampleMissionState(reason: MissionProgressResyncReason | null, showEntries: boolean, showDetail: boolean): WorkbenchState {
  let state = createInitialWorkbenchState({
    initialDeepView: { kind: "mission", missionId: "miss-1000" },
  });
  const page: MissionProgressPage = {
    missionId: "miss-1000",
    generation: "11111111-1111-4111-8111-111111111111",
    cursor: "mp1.11111111-1111-4111-8111-111111111111.22222222-2222-4222-8222-222222222222.33333333-3333-4333-8333-333333333333.7",
    observedAt: "2026-12-16T14:29:00Z",
    resync: reason ? { required: true, reason } : { required: false },
    observations: [],
    snapshot: {
      mission: {
        id: "miss-1000",
        title: "Ship Multi-Repo Native TUI",
        status: "working",
        revision: 4,
        coordinator: {
          runId: "miss-1000",
          memberId: "coord-1",
          sessionId: "sess-coord-1",
          revision: 4,
          role: "mission-coordinator",
          recordedStatus: "running",
          workerStatus: "alive",
        },
      },
      subtasks: [
        {
          id: "sub-tui",
          title: "Build TUI Inspectors",
          repoProjectId: "infinite",
          status: "running",
          child: {
            kind: "linked",
            runId: "team-child-77",
            missionId: "miss-1000",
            projectId: "infinite",
            revision: 2,
            status: "implementing",
            assignments: [
              {
                runId: "team-child-77",
                memberId: "m-active",
                sessionId: "s-active",
                revision: 2,
                role: "implementer",
                taskId: "t-1",
                recordedStatus: "running",
                workerStatus: "alive",
              },
              {
                runId: "team-child-77",
                memberId: "m-done-1",
                sessionId: "s-done-1",
                revision: 1,
                role: "scout",
                taskId: "t-0",
                recordedStatus: "stopped",
                workerStatus: "exited",
                exitConfirmedAt: "2026-12-16T14:00:00Z",
              },
              {
                runId: "team-child-77",
                memberId: "m-done-2",
                sessionId: "s-done-2",
                revision: 1,
                role: "reviewer",
                recordedStatus: "reported",
                workerStatus: "exited",
                exitConfirmedAt: "2026-12-16T14:02:00Z",
              },
            ],
            checks: [
              {
                revision: 2,
                round: 1,
                headCommit: "cafe12345678",
                status: "passed",
                startedAt: "2026-12-16T14:20:00Z",
                exitCode: 0,
              },
            ],
          },
        },
        {
          id: "sub-cli",
          title: "Wire CLI Entrypoint",
          repoProjectId: "infinite-cli",
          status: "queued",
          child: { kind: "mismatched" },
        },
      ],
    },
  };
  state = reduceWorkbench(state, { type: "mission-progress-received", page });
  state = reduceWorkbench(state, {
    type: "mission-child-entries-synced",
    teamId: "team-child-77",
    entries: sampleEntries(),
    cursor: 3,
    more: false,
  });
  if (showEntries) state = reduceWorkbench(state, { type: "mission-toggle-entries" });
  if (showDetail) state = reduceWorkbench(state, { type: "mission-toggle-detail" });
  return state;
}

test("inspector helpers enforce sanitization, honest money/balance formatting, and structural ViewRenderContext compatibility", () => {
  assert.equal(sanitizeControlChars("hello\x1b[31mred\x1b[0m\x07\nworld"), "hellored world");
  assert.equal(formatHonestMoney({ usd: 4.5, unpriced: 2 }), "≥ $4.50");
  assert.equal(formatHonestMoney({ usd: 4.5, unpriced: 0 }), "$4.50");
  assert.equal(formatHonestMoney({ usd: null, unpriced: 0 }), "—");
  assert.equal(formatBalance(null), "—");
  assert.equal(formatBalance({ amount: 18.5, currency: "USD", stale: true }), "USD 18.50 stale");
  assert.equal(formatBytes(null), "—");
  assert.equal(formatBytes(1536), "1.5 KiB");
  assert.equal(formatCompactAge("2026-12-16T14:25:00Z", NOW_MS), "5m");

  const bareViewCtx: {
    state: WorkbenchState;
    theme: Theme;
    composer: ReturnType<ComposerController["getState"]>;
    composerDisplayColumn: number;
    nowMs: number;
    xtermPanes?: ReadonlyMap<string, XtermPane>;
  } = {
    state: createInitialWorkbenchState(),
    theme: WARM_PAPER_THEME,
    composer: new ComposerController().getState(),
    composerDisplayColumn: 0,
    nowMs: NOW_MS,
  };
  const renderers: readonly ((grid: CellGrid, rect: Rect, ctx: typeof bareViewCtx) => void)[] = [
    renderTeamView,
    renderMissionView,
    renderSessionsView,
    renderSessionDetailView,
    renderSystemView,
  ];
  for (const renderFn of renderers) {
    const { vt } = renderToVt(80, 24, WARM_PAPER_THEME, (grid, rect) => renderFn(grid, rect, bareViewCtx));
    assert.ok(vt.text().trim().length > 0);
  }
});

test("Team Inspector renders all 5 sub-tabs, ordered wait reasons, OSC 8 Linear link, authority badges, xterm color blit, and Brief disclaimer across viewports and themes", async () => {
  const pane = new XtermPane({ cols: 60, rows: 12 });
  await pane.write("\x1b[38;2;40;220;130mLIVE-AGENT-GREEN\x1b[0m\r\nrunning checks...\r\n");
  const xtermPanes = new Map<string, XtermPane>([["sess-mem-1", pane]]);
  const bundle = sampleTeamBundle();
  const tabs: readonly TeamSubTab[] = ["board", "overview", "live", "brief", "checks"];

  for (const [w, h] of VIEWPORTS) {
    for (const theme of THEMES) {
      for (const tab of tabs) {
        let state = createInitialWorkbenchState({
          initialDeepView: { kind: "team", teamId: "team-8c21f0ab", tab },
        });
        state = reduceWorkbench(state, {
          type: "team-entries-synced",
          teamId: "team-8c21f0ab",
          entries: sampleEntries(),
          cursor: 3,
          ticks: 1,
        });
        if (w < 110 && tab === "board") {
          state = reduceWorkbench(state, { type: "team-toggle-detail" });
        }
        const ctx = makeContext(state, theme, { xtermPanes, inspectorData: bundle });
        const { vt, text } = renderToVt(w, h, theme, (grid, rect) => renderTeamView(grid, rect, ctx));

        assert.ok(text.includes("WAIT REASONS (3)"), `missing WAIT REASONS at ${w}x${h}`);
        assert.ok(text.includes("[owner-decision]"), `owner-decision must sort first at ${w}x${h}`);
        assert.ok(text.includes("DECISIONS FOR YOU (1)"), `missing decisions strip at ${w}x${h}`);
        assert.ok(text.includes("[a]"), `missing inline answer hint at ${w}x${h}`);

        if (w >= 80) {
          let foundLinearLink = false;
          for (let x = 0; x < w; x += 1) {
            if (vt.getCell(x, 0)?.linkUrl === "https://linear.app/example/issue/INF-612") {
              foundLinearLink = true;
              break;
            }
          }
          assert.equal(foundLinearLink, true, `OSC 8 Linear link missing on row 0 at ${w}x${h}`);
        }

        if (tab === "board") {
          assert.ok(text.includes("filter:all [p]"));
          assert.ok(text.includes("follow:on [f]"));
          if (w >= 110) {
            assert.ok(text.includes("[RECEIPT]"));
            assert.ok(text.includes("[CLAIM]"));
            assert.ok(text.includes("[OWNER]"));
            assert.ok(text.includes("Supersedes: entry-11111111"));
            assert.ok(text.includes("npm run check"));
            assert.ok(text.includes("[PASS]"));
            assert.ok(text.includes("packages/tui/src/views/team.ts"));
          }
        } else if (tab === "overview") {
          assert.ok(text.includes("provisional evaluator: partially-met (not approval)"));
          if (h >= 24) {
            assert.ok(text.includes("stalled"));
            assert.ok(text.includes("spinner-only"));
            assert.ok(text.includes("lim"));
            assert.ok(text.includes("Finished (1)"));
          }
        } else if (tab === "live") {
          assert.ok(text.includes("LIVE-AGENT-GREEN"));
          if (theme.colorEnabled) {
            let foundRgb = false;
            for (let y = 0; y < h; y += 1) {
              for (let x = 0; x < w; x += 1) {
                const c = vt.getCell(x, y);
                if (c?.grapheme === "L" && colorEquals(c.fg, rgb(40, 220, 130))) {
                  foundRgb = true;
                }
              }
            }
            assert.equal(foundRgb, true, `xterm truecolor fg lost at ${w}x${h} (${theme.name})`);
          }
          if (h >= 24) assert.ok(text.includes("RECENT CONTROL EVENTS"));
        } else if (tab === "brief") {
          const compactText = text.replace(/\s+/g, " ");
          assert.ok(
            compactText.includes(BRIEF_HONESTY_FOOTER),
            `Brief honesty footer missing at ${w}x${h} (${theme.name})`,
          );
        } else if (tab === "checks") {
          assert.ok(text.includes("VERIFICATION CHECKS (1)"));
          if (h >= 24) {
            assert.ok(text.includes("≥ $1.42"));
            assert.ok(text.includes("—"));
          }
        }
      }
    }
  }

  let expandedState = createInitialWorkbenchState({
    initialDeepView: { kind: "team", teamId: "team-8c21f0ab", tab: "overview" },
  });
  expandedState = reduceWorkbench(expandedState, { type: "team-toggle-finished" });
  const expRes = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderTeamView(grid, rect, makeContext(expandedState, WARM_PAPER_THEME, { inspectorData: bundle })),
  );
  assert.ok(expRes.text.includes("▾ Finished (1)"));
  assert.ok(expRes.text.includes("Initial scout"));

  let supersessionState = createInitialWorkbenchState({
    initialDeepView: { kind: "team", teamId: "team-8c21f0ab", tab: "board" },
  });
  supersessionState = reduceWorkbench(supersessionState, {
    type: "team-entries-synced",
    teamId: "team-8c21f0ab",
    entries: sampleEntries(),
    cursor: 3,
    ticks: 1,
  });
  supersessionState = reduceWorkbench(supersessionState, { type: "team-entry-move", offset: "top" });
  const supRes = renderToVt(160, 48, FOREST_DARK_THEME, (grid, rect) =>
    renderTeamView(grid, rect, makeContext(supersessionState, FOREST_DARK_THEME, { inspectorData: bundle })),
  );
  assert.ok(supRes.text.includes("Superseded by: #3(entry-33)"));
  pane.dispose();
});

test("Mission Inspector renders all 6 RESYNC NOTICE reasons, responsive split, coordinator recorded vs worker, DAG, Finished (N), and child blackboard", () => {
  const resyncReasons: readonly MissionProgressResyncReason[] = [
    "host-restarted",
    "history-evicted",
    "retention-gap",
    "cursor-ahead",
    "invalid-cursor",
    "mission-mismatch",
  ];
  const bundle: InspectorDataBundle = {
    mission: {
      id: "miss-1000",
      groupName: "infinite-workspace",
      objective: "Coordinate multi-repo TUI rollout safely.",
      repoProjectIds: ["infinite", "infinite-cli"],
      decisions: [
        {
          id: "mdec-1",
          question: "Allow beta opt-in on host?",
          recommendation: { answers: ["Yes"], reason: "Staged rollout" },
        },
      ],
      subtasks: [
        { id: "sub-tui", title: "Build TUI Inspectors", repoProjectId: "infinite", status: "running", teamId: "team-child-77" },
        { id: "sub-cli", title: "Wire CLI Entrypoint", repoProjectId: "infinite-cli", status: "queued", dependsOn: ["sub-tui"] },
      ],
    },
  };

  for (const reason of resyncReasons) {
    const state = sampleMissionState(reason, true, false);
    const { text } = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
      renderMissionView(grid, rect, makeContext(state, WARM_PAPER_THEME, { inspectorData: bundle })),
    );
    assert.ok(text.includes(`RESYNC NOTICE (${reason})`), `missing banner for ${reason}`);
  }

  const initialState = sampleMissionState("initial", false, false);
  const initialRender = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderMissionView(grid, rect, makeContext(initialState, WARM_PAPER_THEME, { inspectorData: bundle })),
  );
  assert.equal(initialRender.text.includes("RESYNC NOTICE"), false);

  for (const [w, h] of VIEWPORTS) {
    for (const theme of THEMES) {
      const state = sampleMissionState("host-restarted", true, false);
      const { text } = renderToVt(w, h, theme, (grid, rect) =>
        renderMissionView(grid, rect, makeContext(state, theme, { inspectorData: bundle })),
      );
      assert.ok(text.includes("recorded:running"));
      assert.ok(text.includes("worker:alive"));
      assert.ok(text.includes("Build TUI Inspectors"));
      if (w >= 110) {
        assert.ok(text.includes("[Enter] Open Child Team"));
        assert.ok(text.includes("Finished (2)"));
        assert.ok(text.includes("deps:sub-tui"));
        assert.ok(text.includes("CHILD BLACKBOARD ENTRIES [e:on]"));
        assert.ok(text.includes("[RECEIPT]"));
      }
    }
  }

  let mismatchedState = sampleMissionState(null, true, true);
  mismatchedState = reduceWorkbench(mismatchedState, { type: "mission-move-subtask", offset: 1 });
  const misRes = renderToVt(160, 48, FOREST_DARK_THEME, (grid, rect) =>
    renderMissionView(grid, rect, makeContext(mismatchedState, FOREST_DARK_THEME, { inspectorData: bundle })),
  );
  assert.ok(misRes.text.includes("Blackboard entries suppressed"));
  assert.equal(misRes.text.includes("[Enter] Open Child Team"), false);
});

test("Sessions List obeys Title First Rule and Session Detail renders Chat transcript/recording + tool blocks, monitor-only terminal, hybrid-laptop files notice, Brief, and fixed receipt slot", async () => {
  const sessions: SessionSummary[] = [
    {
      id: "a1b2c3d4-1111-4111-8111-111111111111",
      title: "Fix Resize Race on Reconnect",
      provider: "codex",
      projectId: "infinite",
      status: "running",
      executionLocation: "laptop",
      controlHolder: "owner-cli",
    },
    {
      id: "f9e8d7c6-2222-4222-8222-222222222222",
      title: "Audit Permission Replay Log",
      provider: "claude",
      projectId: "infinite",
      status: "needs-input",
      executionLocation: "cloud",
      controlHolder: null,
    },
  ];

  let listState = createInitialWorkbenchState({ initialWorkspace: "sessions" });
  listState = reduceWorkbench(listState, { type: "sessions-snapshot", items: sessions });
  const metaBundle: InspectorDataBundle = {
    sessionMetaById: {
      "a1b2c3d4-1111-4111-8111-111111111111": {
        cwd: "/workspace/infinite",
        checkpointCapturedAt: "2026-12-16T14:29:15Z",
        cloudReady: true,
      },
    },
  };

  for (const [w, h] of VIEWPORTS) {
    for (const theme of THEMES) {
      const { text } = renderToVt(w, h, theme, (grid, rect) =>
        renderSessionsView(grid, rect, makeContext(listState, theme, { inspectorData: metaBundle })),
      );
      const titlePos = text.indexOf("Fix Resize Race");
      const providerPos = text.indexOf("codex");
      const statusPos = text.indexOf("running");
      assert.ok(titlePos >= 0 && providerPos > titlePos, `Title First violated vs provider at ${w}x${h}`);
      assert.ok(statusPos < 0 || statusPos > titlePos, `Title First violated vs status at ${w}x${h}`);
      assert.ok(text.includes("a1b2c3d4"));
      assert.ok(text.includes("laptop · cp 45s"));
      assert.ok(text.includes("lease:owner-cli"));
    }
  }

  const termPane = new XtermPane({ cols: 50, rows: 10 });
  await termPane.write("\x1b[38;2;250;190;60mMONITOR-PTY-OUTPUT\x1b[0m\r\n");
  const xtermPanes = new Map<string, XtermPane>([["f9e8d7c6-2222-4222-8222-222222222222", termPane]]);

  const chatDetailBase: InspectorDataBundle = {
    sessionDetail: {
      sessionId: "f9e8d7c6-2222-4222-8222-222222222222",
      messageSource: "transcript",
      messages: [
        { id: "m1", role: "user", text: "Run the check suite", ts: "2026-12-16T14:20:00Z" },
        {
          id: "m2",
          role: "tool",
          toolName: "Bash",
          toolInputSummary: "npm run check",
          text: "line 1\nline 2\nline 3\nPASS all checks",
          ts: "2026-12-16T14:20:05Z",
        },
        {
          id: "m3",
          role: "assistant",
          text: "Diff applied:\n```diff\n@@ -1,2 +1,2 @@\n-old line\n+new line\n```",
          ts: "2026-12-16T14:20:10Z",
        },
      ],
      files: [
        { path: "packages/tui/src", kind: "dir" },
        { path: "packages/tui/src/views/sessions.ts", kind: "file", size: 4096 },
      ],
      selectedFilePath: "packages/tui/src/views/sessions.ts",
      filePreview: {
        path: "packages/tui/src/views/sessions.ts",
        size: 4096,
        mimeType: "text/plain",
        text: "export function renderSessionsView() {}\n",
      },
      brief: {
        state: "ready",
        engine: "jevcode",
        summary: "Session verified transcript rendering and terminal monitor mode.",
      },
      deliveryReceipt: null,
    },
  };

  let detailState = createInitialWorkbenchState({
    initialDeepView: { kind: "session", sessionId: "f9e8d7c6-2222-4222-8222-222222222222", tab: "chat" },
  });
  detailState = reduceWorkbench(detailState, { type: "sessions-snapshot", items: sessions });

  const idleChat = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderSessionDetailView(grid, rect, makeContext(detailState, WARM_PAPER_THEME, { inspectorData: chatDetailBase })),
  );
  assert.ok(idleChat.text.includes("[TRANSCRIPT]"));
  assert.ok(idleChat.text.includes("● Bash(npm run check)"));
  assert.ok(idleChat.text.includes("⎿ 4 lines · Ctrl+O expand"));
  assert.equal(idleChat.text.includes("PASS all checks"), false);

  const deliveredBundle: InspectorDataBundle = {
    sessionDetail: {
      ...chatDetailBase.sessionDetail!,
      messageSource: "recording",
      expandAllTools: true,
      deliveryReceipt: { state: "delivered", deliveredAt: "2026-12-16T14:22:09Z" },
    },
  };
  const deliveredChat = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderSessionDetailView(grid, rect, makeContext(detailState, WARM_PAPER_THEME, { inspectorData: deliveredBundle })),
  );
  assert.ok(deliveredChat.text.includes("[RECORDING]"));
  assert.ok(deliveredChat.text.includes("PASS all checks"));
  const expectedDeliveredClock = formatClockHHMMSS("2026-12-16T14:22:09Z");
  assert.equal(formatClock("2026-12-16T14:22:09Z"), expectedDeliveredClock);
  assert.ok(deliveredChat.vt.line(31).includes(`Delivered to terminal ${expectedDeliveredClock} · agent execution unconfirmed`));
  assert.equal(
    idleChat.vt.lines().findIndex(line => line.includes("Run the check suite")),
    deliveredChat.vt.lines().findIndex(line => line.includes("Run the check suite")),
  );

  const termState = reduceWorkbench(detailState, { type: "sessions-set-tab", tab: "terminal" });
  const termRender = renderToVt(110, 32, FOREST_DARK_THEME, (grid, rect) =>
    renderSessionDetailView(grid, rect, makeContext(termState, FOREST_DARK_THEME, { xtermPanes, inspectorData: deliveredBundle })),
  );
  assert.ok(termRender.text.includes("MONITOR-ONLY PREVIEW"));
  assert.ok(termRender.text.includes("MONITOR-PTY-OUTPUT"));

  const filesState = reduceWorkbench(detailState, { type: "sessions-set-tab", tab: "files" });
  const cloudFiles = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderSessionDetailView(grid, rect, makeContext(filesState, WARM_PAPER_THEME, { inspectorData: chatDetailBase })),
  );
  assert.ok(cloudFiles.text.includes("packages/tui/src/views/sessions.ts"));
  assert.ok(cloudFiles.text.includes("export function renderSessionsView"));

  let laptopDetail = createInitialWorkbenchState({
    initialDeepView: { kind: "session", sessionId: "a1b2c3d4-1111-4111-8111-111111111111", tab: "files" },
  });
  laptopDetail = reduceWorkbench(laptopDetail, { type: "sessions-snapshot", items: sessions });
  const laptopFiles = renderToVt(80, 24, NO_COLOR_THEME, (grid, rect) =>
    renderSessionDetailView(grid, rect, makeContext(laptopDetail, NO_COLOR_THEME, { inspectorData: metaBundle })),
  );
  assert.ok(laptopFiles.text.includes("HYBRID LAPTOP SESSION"));
  assert.ok(laptopFiles.text.includes("disabled for hybrid laptop"));

  const briefState = reduceWorkbench(detailState, { type: "sessions-set-tab", tab: "brief" });
  const briefRender = renderToVt(60, 20, WARM_PAPER_THEME, (grid, rect) =>
    renderSessionDetailView(grid, rect, makeContext(briefState, WARM_PAPER_THEME, { inspectorData: chatDetailBase })),
  );
  assert.ok(briefRender.text.replace(/\s+/g, " ").includes(BRIEF_HONESTY_FOOTER));
  termPane.dispose();
});

test("System & Governance view renders all 5 sub-tabs across viewports and themes with honest volume, cost, fuse/halt, permissions, and understanding data", () => {
  const daily30 = Array.from({ length: 30 }, (_, idx) => ({
    date: `2026-11-${String((idx % 28) + 1).padStart(2, "0")}`,
    usd: (idx + 1) * 0.5,
  }));
  const systemBundle: InspectorDataBundle = {
    system: {
      resources: {
        capturedAt: "2026-12-16T14:29:50Z",
        uptimeSeconds: 72_000,
        cpuPercent: 34.5,
        logicalCpus: 8,
        loadAverage: [1.2, 1.0, 0.8],
        memoryTotalBytes: 16 * 1024 ** 3,
        memoryAvailableBytes: 6 * 1024 ** 3,
        swapTotalBytes: 4 * 1024 ** 3,
        swapUsedBytes: 512 * 1024 ** 2,
        netRxBytesPerSec: 120_000,
        netTxBytesPerSec: 45_000,
        cpuHistory: [12, 24, 40, 34, 52, 34.5],
        memoryHistory: [55, 58, 60, 62.5],
        swapHistory: [10, 11, 12.5],
        netHistory: [50_000, 90_000, 165_000],
        volumes: [
          {
            label: "state",
            totalBytes: 100 * 1024 ** 3,
            availableBytes: 20 * 1024 ** 3,
            totalInodes: 1_000_000,
            availableInodes: 800_000,
            fullness: 0.8,
          },
          {
            label: "workspaces",
            totalBytes: 200 * 1024 ** 3,
            availableBytes: 120 * 1024 ** 3,
            totalInodes: 1_000_000,
            availableInodes: 100_000,
            fullness: 0.9,
          },
        ],
        sessions: [
          { sessionId: "a1b2c3d4-1111", pid: 4120, cpuPercent: 12.3, rssBytes: 256 * 1024 ** 2 },
        ],
      },
      usage: {
        monthSpent: { usd: 42.15, unpriced: 3 },
        previousSpent: { usd: 31.0, unpriced: 0 },
        plansUsd: 200,
        unmeasuredSessions: 2,
        accounts: [
          { id: "anthropic-api", kind: "metered", month: { usd: 42.15, unpriced: 3 }, balance: null },
          { id: "claude-max", kind: "subscription", planUsd: 200, balance: { amount: 50, currency: "USD" } },
        ],
        daily: daily30,
        repairLoops: { total: 5, measured: 4, unmeasured: 1, medianTokens: 45_000, medianUsd: 0.42 },
        interruptedTasks: { total: 2, totalTasks: 18, topReason: "provider-limit" },
      },
      fuseHalt: {
        fuseScopes: [
          {
            name: "Host",
            state: "open",
            hourLaunches: 20,
            hourLimit: 20,
            day: { available: true, spentUsd: 18.5, spentUsdLimit: 20 },
            tripCause: "day metered spend limit",
            ownerClose: true,
          },
        ],
        haltReadable: true,
        haltScopes: [
          { scope: "Host", halted: false },
          { scope: "Project infinite", halted: true, at: "2026-12-16T14:00Z", by: "owner", reason: "incident freeze" },
        ],
      },
      permissions: {
        agent: "perm-agent-v2",
        policyVersion: 4,
        ready: true,
        delegatedWorkspaces: [{ name: "infinite", delegated: true }],
        headlessActive: 2,
        headlessTotal: 3,
        lastHourDecisions: 14,
        lastDayDecisions: 88,
        log: [
          {
            id: "pl-1",
            at: "2026-12-16T14:10:00Z",
            workspace: "infinite",
            verdict: "allow",
            tool: "bash",
            summary: "npm run check",
            sessionId: "a1b2c3d4-1111",
          },
          {
            id: "pl-2",
            at: "2026-12-16T14:12:00Z",
            workspace: "infinite",
            verdict: "reject",
            code: "outside-workspace",
            tool: "write",
            summary: "/etc/hosts",
            sessionId: "a1b2c3d4-1111",
            rejectState: "locked",
          },
          {
            id: "pl-3",
            at: "2026-12-16T14:15:00Z",
            workspace: "infinite",
            verdict: "owner",
            interruptClass: "production-deploy",
            tool: "bash",
            summary: "deploy prod",
            sessionId: "a1b2c3d4-1111",
            rateFlagged: true,
          },
        ],
      },
      understanding: {
        workspaces: [{ id: "ws-inf", name: "Infinite", revision: 9, observedAt: "2026-12-16T14:25:00Z", selected: true }],
        briefs: [{ repositoryId: "infinite", state: "fresh", head: "deadbeef1234", summary: "Core host and TUI workspace", diagramsCount: 3 }],
        components: [{ id: "comp-tui", name: "Native CLI TUI", repositories: ["infinite"], pinned: true, description: "CellGrid workbench" }],
        behaviors: [{ id: "beh-freshness", title: "Freshness lockout", status: "passed", passed: 10, total: 10, summary: "All invariants held" }],
      },
    },
  };

  const tabs: readonly SystemSubTab[] = ["resources", "usage", "fuse", "permissions", "understanding"];
  for (const [w, h] of VIEWPORTS) {
    for (const theme of THEMES) {
      for (const tab of tabs) {
        let state = createInitialWorkbenchState({ initialWorkspace: "system", role: "owner" });
        state = reduceWorkbench(state, { type: "system-set-tab", tab });
        const { text } = renderToVt(w, h, theme, (grid, rect) =>
          renderSystemView(grid, rect, makeContext(state, theme, { inspectorData: systemBundle })),
        );

        if (tab === "resources") {
          assert.ok(text.includes("CPU"));
          assert.ok(text.includes("34.5%"));
          assert.ok(text.includes("80% (bytes)"));
          assert.ok(text.includes("90% (inodes)"));
          if (h >= 24) assert.ok(text.includes("4120"));
        } else if (tab === "usage") {
          assert.ok(text.includes("≥ $42.15"));
          assert.ok(text.includes("balance —"));
          assert.ok(text.includes("30-DAY SPEND CHART"));
          if (h >= 24) {
            assert.ok(text.includes("Repairs"));
            assert.ok(text.includes("Interrupted"));
          }
        } else if (tab === "fuse") {
          assert.ok(text.includes("OPEN (TRIPPED)"));
          assert.ok(text.includes("HALTED"));
          assert.ok(text.includes("[c] Close tripped fuse"));
        } else if (tab === "permissions") {
          assert.ok(text.includes("READY"));
          assert.ok(text.includes("OWNER-ONLY DECISION LOG"));
          if (h >= 24) assert.ok(text.includes("npm run check"));
        } else if (tab === "understanding") {
          assert.ok(text.includes("Infinite (ws-inf)"));
          assert.ok(text.includes("REPOSITORY BRIEFS (1)"));
          if (h >= 24) {
            assert.ok(text.includes("Native CLI TUI"));
            assert.ok(text.includes("Freshness lockout"));
          }
        }
      }
    }
  }

  let rejState = createInitialWorkbenchState({ initialWorkspace: "system", role: "owner" });
  rejState = reduceWorkbench(rejState, { type: "system-set-tab", tab: "permissions" });
  rejState = reduceWorkbench(rejState, { type: "system-set-permissions-filter", filter: "rejected" });
  const rejRes = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderSystemView(grid, rect, makeContext(rejState, WARM_PAPER_THEME, { inspectorData: systemBundle })),
  );
  assert.ok(rejRes.text.includes("outside-workspace"));
  assert.equal(rejRes.text.includes("npm run check"), false);
  assert.equal(rejRes.text.includes("production-deploy"), false);

  const raisedState = reduceWorkbench(rejState, { type: "system-set-permissions-filter", filter: "raised" });
  const raisedRes = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderSystemView(grid, rect, makeContext(raisedState, WARM_PAPER_THEME, { inspectorData: systemBundle })),
  );
  assert.ok(raisedRes.text.includes("production-deploy"));
  assert.equal(raisedRes.text.includes("outside-workspace"), false);

  const viewerState = reduceWorkbench(rejState, { type: "set-role", role: "viewer" });
  const viewerRes = renderToVt(110, 32, WARM_PAPER_THEME, (grid, rect) =>
    renderSystemView(grid, rect, makeContext(viewerState, WARM_PAPER_THEME, { inspectorData: systemBundle })),
  );
  assert.ok(viewerRes.text.includes("Owner-only surface"));
  assert.equal(viewerRes.text.includes("outside-workspace"), false);
});
