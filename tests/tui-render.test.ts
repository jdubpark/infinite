import test from "node:test";
import assert from "node:assert/strict";
import {
  Attr,
  CellGrid,
  ansi16,
  ansi256,
  colorEquals,
  createStyle,
  drawBox,
  drawRule,
  drawText,
  fillRect,
  graphemeWidth,
  hexToRgb,
  mergeStyle,
  rgb,
  stringWidth,
  truncateWidth,
  wrapWidth,
} from "../packages/tui/src/render/cell.js";
import {
  DoubleBuffer,
  FrameScheduler,
  diffFrames,
  diffFramesDetailed,
} from "../packages/tui/src/render/diff.js";
import {
  getBreakpoint,
  insetRect,
  splitHorizontal,
  splitVertical,
  workbenchFrameLayout,
  type WorkbenchFrameLayout,
} from "../packages/tui/src/render/layout.js";
import { drawStyledLines, renderMarkdown } from "../packages/tui/src/render/markdown.js";
import { XtermPane } from "../packages/tui/src/render/xterm-pane.js";
import {
  AGENT_STATE_MARKS,
  ANSI_16_THEME,
  FOREST_DARK_HEX,
  FOREST_DARK_THEME,
  NO_COLOR_THEME,
  THEMES,
  WARM_PAPER_HEX,
  WARM_PAPER_THEME,
  formatAgentState,
  resolveTheme,
  type AgentState,
  type Theme,
} from "../packages/tui/src/theme/tokens.js";
import { VirtualTerminal } from "../packages/tui/src/testing/virtual-terminal.js";

function rectsOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function renderWorkbenchSample(
  grid: CellGrid,
  layout: WorkbenchFrameLayout,
  theme: Theme,
  statusText: string,
): void {
  grid.clear(theme.styles.base);
  fillRect(grid, layout.topBar, theme.styles.rail);
  const tabs = layout.compactTabs
    ? "[1]Brd [2]Dec(3) [3]Swm [4]Ses [5]Sys"
    : "[1]Board [2]Decisions(3) [3]Swarm [4]Sessions [5]System";
  const statusWidth = Math.min(24, Math.max(10, Math.floor(layout.topBar.width / 3)));
  const titleMax = Math.max(0, layout.topBar.width - statusWidth - 1);
  drawText(
    grid,
    layout.topBar.x + 1,
    layout.topBar.y,
    truncateWidth(`◆ infinite · ${tabs}`, titleMax),
    mergeStyle(theme.styles.rail, { fg: theme.colors.accent, attrs: Attr.Bold }),
    titleMax,
  );
  drawText(
    grid,
    layout.topBar.x + layout.topBar.width - statusWidth,
    layout.topBar.y,
    truncateWidth(statusText, statusWidth),
    mergeStyle(theme.styles.rail, { fg: theme.colors.working }),
    statusWidth,
  );

  if (layout.rail) {
    fillRect(grid, layout.rail, theme.styles.rail);
    drawText(grid, layout.rail.x + 1, layout.rail.y, "WORKSPACES", theme.styles.muted, layout.rail.width - 2);
    drawText(
      grid,
      layout.rail.x + 1,
      layout.rail.y + 1,
      `${theme.selectedMarker} infinite`,
      theme.styles.selected,
      layout.rail.width - 2,
    );
    drawRule(grid, layout.rail.x + layout.rail.width, layout.rail.y, layout.rail.height, theme.styles.rule, "vertical");
  }

  drawBox(grid, layout.primaryPane, {
    style: theme.styles.rule,
    title: "BOARD",
    titleStyle: theme.styles.heading,
    fillStyle: theme.styles.base,
  });
  const innerPrimary = insetRect(layout.primaryPane, 1);
  if (innerPrimary.width > 0 && innerPrimary.height > 0) {
    const working = formatAgentState("working", theme);
    drawText(grid, innerPrimary.x, innerPrimary.y, working.text, working.style, innerPrimary.width);
  }

  if (layout.secondaryPane) {
    drawBox(grid, layout.secondaryPane, {
      style: theme.styles.rule,
      title: "INSPECTOR",
      titleStyle: theme.styles.heading,
      fillStyle: theme.styles.base,
    });
  }

  drawBox(grid, layout.composer, {
    style: theme.styles.accent,
    border: "rounded",
    title: "Composer",
    fillStyle: theme.styles.base,
  });
  if (layout.composer.height >= 3 && layout.composer.width >= 4) {
    drawText(grid, layout.composer.x + 2, layout.composer.y + 1, "❯ ", theme.styles.accent, layout.composer.width - 4);
  }

  fillRect(grid, layout.footer, theme.styles.rail);
  drawText(
    grid,
    layout.footer.x + 1,
    layout.footer.y,
    truncateWidth("owner · cloud · Ctrl+K palette · q quit", Math.max(0, layout.footer.width - 2)),
    theme.styles.muted,
    Math.max(0, layout.footer.width - 2),
  );
}

test("responsive workbench layouts across 60x20, 80x24, 110x32, and 160x48 keep bounds clean and status updates still", () => {
  const cases: readonly {
    width: number;
    height: number;
    breakpoint: "compact" | "standard" | "wide";
    expectRail: boolean;
    expectSplit: "none" | "vertical" | "horizontal";
  }[] = [
    { width: 60, height: 20, breakpoint: "compact", expectRail: false, expectSplit: "none" },
    { width: 80, height: 24, breakpoint: "compact", expectRail: false, expectSplit: "none" },
    { width: 110, height: 32, breakpoint: "standard", expectRail: true, expectSplit: "vertical" },
    { width: 160, height: 48, breakpoint: "wide", expectRail: true, expectSplit: "horizontal" },
  ];

  for (const tc of cases) {
    assert.equal(getBreakpoint(tc.width), tc.breakpoint);
    const layout = workbenchFrameLayout({ width: tc.width, height: tc.height });
    assert.equal(layout.breakpoint, tc.breakpoint);
    assert.equal(layout.compactTabs, tc.breakpoint === "compact");
    assert.equal(layout.rail !== null, tc.expectRail);
    assert.equal(layout.paneSplitDirection, tc.expectSplit);
    assert.equal(layout.secondaryPane !== null, tc.expectSplit !== "none");

    const regions = [
      layout.topBar,
      ...(layout.rail ? [layout.rail] : []),
      layout.primaryPane,
      ...(layout.secondaryPane ? [layout.secondaryPane] : []),
      layout.composer,
      layout.footer,
    ];
    for (const rect of regions) {
      assert.ok(rect.x >= 0 && rect.y >= 0, `negative origin in ${tc.width}x${tc.height}`);
      assert.ok(rect.width > 0 && rect.height > 0, `empty rect in ${tc.width}x${tc.height}`);
      assert.ok(rect.x + rect.width <= tc.width, `overflow x in ${tc.width}x${tc.height}`);
      assert.ok(rect.y + rect.height <= tc.height, `overflow y in ${tc.width}x${tc.height}`);
    }
    for (let i = 0; i < regions.length; i += 1) {
      for (let j = i + 1; j < regions.length; j += 1) {
        assert.equal(rectsOverlap(regions[i], regions[j]), false, `overlap in ${tc.width}x${tc.height}`);
      }
    }

    const buf = new DoubleBuffer(tc.width, tc.height);
    const vt = new VirtualTerminal(tc.width, tc.height);
    renderWorkbenchSample(buf.back, layout, WARM_PAPER_THEME, "● live 14:22");
    vt.feed(buf.commit().output);
    assert.deepEqual(vt.diffAgainstGrid(buf.back), []);
    const beforeLines = vt.lines();

    renderWorkbenchSample(buf.back, layout, WARM_PAPER_THEME, "▲ stale 14:22");
    const delta = buf.commit();
    vt.feed(delta.output);
    assert.deepEqual(vt.diffAgainstGrid(buf.back), []);
    const afterLines = vt.lines();

    for (let row = 1; row < tc.height; row += 1) {
      assert.equal(afterLines[row], beforeLines[row], `row ${row} shifted on status update in ${tc.width}x${tc.height}`);
    }
    assert.notEqual(afterLines[0], beforeLines[0]);
  }

  const compactWithRail = workbenchFrameLayout({ width: 80, height: 24 }, { railOpen: true });
  assert.equal(compactWithRail.rail, null);
  assert.ok(compactWithRail.railOverlay !== null && compactWithRail.railOverlay.width >= 16);

  const standardDetail = workbenchFrameLayout({ width: 110, height: 32 }, { isDetailView: true });
  assert.equal(standardDetail.rail, null);
  assert.equal(standardDetail.body.width, 110);

  const hSplit = splitHorizontal(
    { x: 0, y: 0, width: 101, height: 10 },
    [{ kind: "ratio", value: 0.45 }, { kind: "ratio", value: 0.55 }],
    1,
  );
  assert.equal(hSplit[0].width + 1 + hSplit[1].width, 101);
  const vSplit = splitVertical(
    { x: 0, y: 0, width: 40, height: 21 },
    [{ kind: "fixed", value: 3 }, { kind: "fill" }, { kind: "fixed", value: 1 }],
  );
  assert.equal(vSplit[0].height + vSplit[1].height + vSplit[2].height, 21);
});

test("all four themes preserve DESIGN.md tokens, degradation bounds, and State With Words marks", () => {
  const expectedPaper: Record<string, string> = {
    canvas: "#fafaf6",
    rail: "#eeeee7",
    ink: "#222a27",
    mutedInk: "#59645e",
    rule: "#d5d9d1",
    selectedRow: "#dce3d5",
    accent: "#23654e",
    working: "#307d54",
    needsYou: "#724314",
    needsYouSurface: "#f7e8ce",
    fault: "#9d382a",
  };
  for (const [key, hex] of Object.entries(expectedPaper)) {
    assert.equal(WARM_PAPER_HEX[key as keyof typeof WARM_PAPER_HEX], hex);
    assert.equal(
      colorEquals(WARM_PAPER_THEME.colors[key as keyof typeof WARM_PAPER_THEME.colors], hexToRgb(hex)),
      true,
    );
  }

  const expectedDark: Record<string, string> = {
    canvas: "#1b2320",
    rail: "#202923",
    ink: "#e6ebe3",
    mutedInk: "#86938c",
    rule: "#32403a",
    selectedRow: "#2a3b33",
    working: "#5ac98f",
    needsYou: "#f2b23e",
    inReview: "#6aaee6",
    fault: "#e5645a",
  };
  for (const [key, hex] of Object.entries(expectedDark)) {
    assert.equal(FOREST_DARK_HEX[key as keyof typeof FOREST_DARK_HEX], hex);
    assert.equal(
      colorEquals(FOREST_DARK_THEME.colors[key as keyof typeof FOREST_DARK_THEME.colors], hexToRgb(hex)),
      true,
    );
  }

  assert.equal(resolveTheme("auto", { appearance: "light" }), WARM_PAPER_THEME);
  assert.equal(resolveTheme("auto", { appearance: "dark" }), FOREST_DARK_THEME);
  assert.equal(resolveTheme("auto", { colorDepth: "16" }), ANSI_16_THEME);
  assert.equal(resolveTheme("paper", { noColor: true }), NO_COLOR_THEME);

  const states: readonly AgentState[] = [
    "working",
    "waiting",
    "needs-you",
    "in-review",
    "queued",
    "reported",
    "stopped",
    "fault",
  ];
  const seenGlyphs = new Set<string>();
  for (const state of states) {
    const mark = AGENT_STATE_MARKS[state];
    assert.equal(graphemeWidth(mark.glyph), 1);
    assert.equal(seenGlyphs.has(mark.glyph), false, `duplicate glyph for ${state}`);
    seenGlyphs.add(mark.glyph);
    assert.ok(mark.label.length >= 4);
  }

  for (const theme of Object.values(THEMES)) {
    const grid = new CellGrid(48, 12, theme.styles.base);
    states.forEach((state, idx) => {
      const formatted = formatAgentState(state, theme);
      assert.ok(formatted.text.includes(formatted.mark.glyph));
      assert.ok(
        formatted.text.toLowerCase().includes(formatted.mark.label),
        `missing readable word for ${state} in ${theme.name}`,
      );
      drawText(grid, 1, idx, formatted.text, formatted.style, 46);
    });
    drawText(grid, 1, 9, `${theme.selectedMarker} selected item`, theme.styles.selected, 46);

    const ansi = diffFrames(null, grid, { colorDepth: theme.colorDepth });
    const vt = new VirtualTerminal(48, 12);
    vt.feed(ansi);

    if (theme.name === "no-color") {
      assert.equal(/\x1b\[[0-9;]*(?:3[0-8]|4[0-8]|9[0-7]|10[0-7])(?:;|m)/.test(ansi), false);
      assert.ok(vt.line(2).includes("[NEEDS YOU]"));
      assert.ok(vt.line(3).includes("[IN REVIEW]"));
      assert.ok(vt.line(7).includes("[FAULT]"));
      assert.equal((vt.getCell(1, 9)!.attrs & Attr.Inverse) !== 0, true);
      assert.deepEqual(vt.diffAgainstGrid(grid, { ignoreColors: true }), []);
    } else if (theme.name === "ansi") {
      assert.equal(/\x1b\[[0-9;]*(?:38|48);(?:2|5);/.test(ansi), false);
      assert.deepEqual(vt.diffAgainstGrid(grid), []);
    } else {
      assert.deepEqual(vt.diffAgainstGrid(grid), []);
      const expectedCanvas = theme.colors.canvas;
      assert.equal(colorEquals(vt.getCell(0, 0)!.bg, expectedCanvas), true);
    }
  }
});

test("East Asian wide glyphs and emoji keep box borders aligned and clear split halves safely", () => {
  assert.equal(stringWidth("한글"), 4);
  assert.equal(stringWidth("日本語"), 6);
  assert.equal(stringWidth("中文"), 4);
  assert.equal(stringWidth("🚀"), 2);
  assert.equal(stringWidth("⚠️"), 2);
  assert.equal(stringWidth("🇰🇷"), 2);
  assert.equal(stringWidth("👩‍💻"), 2);
  assert.equal(stringWidth("e\u0301"), 1);

  const truncated = truncateWidth("한글테스트🚀완료", 7);
  assert.ok(stringWidth(truncated) <= 7);
  assert.ok(truncated.endsWith("…"));

  const wrapped = wrapWidth("한글 테스트 日本語 🚀 alignment check", 10);
  for (const line of wrapped) {
    assert.ok(stringWidth(line) <= 10, `wrapped line exceeded width 10: ${line}`);
  }

  const grid = new CellGrid(34, 8, FOREST_DARK_THEME.styles.base);
  drawBox(grid, { x: 0, y: 0, width: 34, height: 8 }, {
    style: FOREST_DARK_THEME.styles.rule,
    title: "한글 🚀 Alignment",
    titleStyle: FOREST_DARK_THEME.styles.heading,
  });

  const rows = [
    "한글 테스트 border check",
    "日本語テスト 1234567890",
    "中文对齐检查 🚀 🇰🇷 👩‍💻",
    "Warning ⚠️ and ● working",
    "한".repeat(20),
    "ASCII plain row",
  ];
  rows.forEach((text, i) => {
    drawText(grid, 2, 1 + i, truncateWidth(text, 30), FOREST_DARK_THEME.styles.base, 30);
  });

  const vt = new VirtualTerminal(34, 8);
  vt.feed(diffFrames(null, grid));
  assert.deepEqual(vt.diffAgainstGrid(grid), []);

  for (let y = 1; y <= 6; y += 1) {
    assert.equal(vt.getCell(0, y)!.grapheme, "│", `left border broken on row ${y}`);
    assert.equal(vt.getCell(33, y)!.grapheme, "│", `right border broken on row ${y}`);
    assert.equal(stringWidth(vt.line(y)), 34, `visual row width drifted on row ${y}`);
  }

  const prev = grid.clone();
  drawText(grid, 3, 1, "X", FOREST_DARK_THEME.styles.accent);
  assert.equal(grid.getCell(2, 1)!.grapheme, " ");
  assert.equal(grid.getCell(2, 1)!.width, 1);
  assert.equal(grid.getCell(3, 1)!.grapheme, "X");
  vt.feed(diffFrames(prev, grid));
  assert.deepEqual(vt.diffAgainstGrid(grid), []);
  assert.equal(vt.getCell(2, 1)!.grapheme, " ");
  assert.equal(vt.getCell(3, 1)!.grapheme, "X");
});

test("DEC 2026 diff emitter emits minimal deltas, handles SGR transitions, OSC 8 links, and 16ms FrameScheduler", () => {
  const buf = new DoubleBuffer(160, 48);
  const vt = new VirtualTerminal(160, 48);

  const layout = workbenchFrameLayout({ width: 160, height: 48 });
  renderWorkbenchSample(buf.back, layout, FOREST_DARK_THEME, "● live 14:22");
  const initial = buf.commit({ cursor: { x: 2, y: 45, visible: true } });
  assert.ok(initial.output.startsWith("\x1b[?2026h"));
  assert.ok(initial.output.endsWith("\x1b[?2026l"));
  vt.feed(initial.output);
  assert.equal(vt.syncFramesCount, 1);
  assert.equal(vt.unbalancedSyncCount, 0);
  assert.equal(vt.cursorVisible, true);
  assert.equal(vt.cursorX, 2);
  assert.equal(vt.cursorY, 45);
  assert.deepEqual(vt.diffAgainstGrid(buf.back), []);

  const noop = buf.commit();
  assert.equal(noop.output, "");
  assert.equal(noop.changedCells, 0);

  const cupBefore = vt.cupCount;
  const bytesBefore = vt.bytesReceived;
  drawText(
    buf.back,
    154,
    0,
    "23",
    mergeStyle(FOREST_DARK_THEME.styles.rail, { fg: FOREST_DARK_THEME.colors.working }),
    2,
  );
  const patch = buf.commit();
  assert.equal(patch.changedCells, 2);
  assert.ok(patch.output.startsWith("\x1b[?2026h"));
  assert.ok(patch.output.endsWith("\x1b[?2026l"));
  assert.ok(Buffer.byteLength(patch.output, "utf8") < 120, `patch too large: ${patch.output.length} bytes`);
  vt.feed(patch.output);
  assert.equal(vt.syncFramesCount, 2);
  assert.equal(vt.unbalancedSyncCount, 0);
  assert.equal(vt.cupCount - cupBefore, 1);
  assert.ok(vt.bytesReceived - bytesBefore < 120);
  assert.deepEqual(vt.diffAgainstGrid(buf.back), []);

  const sgrGrid = new CellGrid(20, 2);
  drawText(sgrGrid, 0, 0, "BD", createStyle({ attrs: Attr.Bold | Attr.Dim }));
  drawText(sgrGrid, 2, 0, "B", createStyle({ attrs: Attr.Bold }));
  drawText(sgrGrid, 3, 0, "N", createStyle({ attrs: Attr.None }));
  const linkIdA = sgrGrid.registerLink("https://linear.app/team/issue/INF-1\x07\x1b");
  drawText(sgrGrid, 0, 1, "INF-1", createStyle({ fg: ansi16(2), attrs: Attr.Underline, linkId: linkIdA }));

  const vtSmall = new VirtualTerminal(20, 2);
  const sgrOut = diffFrames(null, sgrGrid);
  vtSmall.feed(sgrOut);
  assert.deepEqual(vtSmall.diffAgainstGrid(sgrGrid), []);
  assert.equal(vtSmall.getCell(0, 0)!.attrs, Attr.Bold | Attr.Dim);
  assert.equal(vtSmall.getCell(2, 0)!.attrs, Attr.Bold);
  assert.equal(vtSmall.getCell(3, 0)!.attrs, Attr.None);
  assert.equal(vtSmall.getCell(0, 1)!.linkUrl, "https://linear.app/team/issue/INF-1");
  assert.equal(vtSmall.getCell(5, 1)!.linkUrl, "");

  const nextLinkGrid = new CellGrid(20, 2);
  drawText(nextLinkGrid, 0, 0, "BD", createStyle({ attrs: Attr.Bold | Attr.Dim }));
  drawText(nextLinkGrid, 2, 0, "B", createStyle({ attrs: Attr.Bold }));
  drawText(nextLinkGrid, 3, 0, "N", createStyle({ attrs: Attr.None }));
  const linkIdB = nextLinkGrid.registerLink("https://linear.app/team/issue/INF-2");
  assert.equal(linkIdB, linkIdA);
  drawText(nextLinkGrid, 0, 1, "INF-1", createStyle({ fg: ansi16(2), attrs: Attr.Underline, linkId: linkIdB }));
  const linkDiff = diffFramesDetailed(sgrGrid, nextLinkGrid);
  assert.equal(linkDiff.changedCells, 5);
  vtSmall.feed(linkDiff.output);
  assert.equal(vtSmall.getCell(0, 1)!.linkUrl, "https://linear.app/team/issue/INF-2");

  let clock = 100;
  let renders = 0;
  const scheduled: { id: number; at: number; cb: () => void; cancelled: boolean }[] = [];
  let nextTimerId = 1;
  const scheduler = new FrameScheduler(
    () => {
      renders += 1;
    },
    {
      frameIntervalMs: 16,
      now: () => clock,
      setTimer: (cb, ms) => {
        const entry = { id: nextTimerId++, at: clock + ms, cb, cancelled: false };
        scheduled.push(entry);
        return entry;
      },
      clearTimer: (handle) => {
        (handle as { cancelled: boolean }).cancelled = true;
      },
    },
  );

  assert.equal(scheduler.isPending(), false);
  scheduler.requestFrame();
  scheduler.requestFrame();
  scheduler.requestFrame();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].at, 100);
  scheduled[0].cb();
  assert.equal(renders, 1);
  assert.equal(scheduler.isPending(), false);

  clock = 105;
  scheduler.requestFrame();
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].at, 116);
  clock = 110;
  scheduler.flushNow();
  assert.equal(renders, 2);
  assert.equal(scheduled[1].cancelled, true);
  assert.equal(scheduler.isPending(), false);
  scheduler.dispose();
});

test("Markdown renderer styles headings, lists, inline code, links, fenced blocks, and unified diffs", () => {
  const sample = [
    "# Release Summary",
    "",
    "- Checked `packages/tui` with **zero** issues and see [spec](https://example.com/spec)",
    "  - Nested item with 한글 wrapping test for tight viewports",
    "",
    "```ts",
    "const width = 80;",
    "```",
    "",
    "```diff",
    "diff --git a/a.ts b/a.ts",
    "@@ -1,2 +1,2 @@",
    "-const oldVal = 1;",
    "+const newVal = 2;",
    " const keep = true;",
    "```",
  ].join("\n");

  for (const theme of [WARM_PAPER_THEME, FOREST_DARK_THEME]) {
    const lines = renderMarkdown(sample, 44, theme);
    for (const line of lines) {
      const w = line.spans.reduce((acc, span) => acc + stringWidth(span.text), 0);
      assert.ok(w <= 44, `markdown line exceeded width 44 (${w})`);
    }

    const heading = lines.find((l) => l.kind === "heading");
    assert.ok(heading);
    assert.equal(heading.spans[0].text, "Release Summary");
    assert.equal((heading.spans[0].style.attrs & Attr.Bold) !== 0, true);

    const addLine = lines.find((l) => l.kind === "diff-add");
    const delLine = lines.find((l) => l.kind === "diff-del");
    const hunkLine = lines.find((l) => l.kind === "diff-hunk");
    assert.ok(addLine && delLine && hunkLine);
    assert.equal(colorEquals(addLine.fillBg!, theme.colors.diffAddBg), true);
    assert.equal(colorEquals(delLine.fillBg!, theme.colors.diffDelBg), true);
    assert.equal(colorEquals(hunkLine.fillBg!, theme.colors.diffHunkBg), true);

    const grid = new CellGrid(46, lines.length + 2, theme.styles.base);
    drawStyledLines(grid, { x: 1, y: 1, width: 44, height: lines.length }, lines);
    const vt = new VirtualTerminal(46, lines.length + 2);
    vt.feed(diffFrames(null, grid));
    assert.deepEqual(vt.diffAgainstGrid(grid), []);

    const addIdx = lines.indexOf(addLine);
    const delIdx = lines.indexOf(delLine);
    const hunkIdx = lines.indexOf(hunkLine);
    assert.equal(colorEquals(vt.getCell(44, 1 + addIdx)!.bg, theme.colors.diffAddBg), true);
    assert.equal(colorEquals(vt.getCell(44, 1 + delIdx)!.bg, theme.colors.diffDelBg), true);
    assert.equal(colorEquals(vt.getCell(44, 1 + hunkIdx)!.bg, theme.colors.diffHunkBg), true);

    const linkedRow = lines.findIndex((l) => l.spans.some((s) => s.linkUrl === "https://example.com/spec"));
    assert.ok(linkedRow >= 0);
    let foundLinkCell = false;
    for (let x = 1; x < 45; x += 1) {
      if (vt.getCell(x, 1 + linkedRow)!.linkUrl === "https://example.com/spec") {
        foundLinkCell = true;
        break;
      }
    }
    assert.equal(foundLinkCell, true);
  }
});

test("a terminal link opens only a web or mail address of at most 2,048 bytes", () => {
  const longest = `https://example.com/${"a".repeat(2_028)}`;
  assert.equal(Buffer.byteLength(longest), 2_048);
  const cases: readonly (readonly [string, string])[] = [
    ["https://example.com/a", "https://example.com/a"],
    ["http://127.0.0.1:3000/", "http://127.0.0.1:3000/"],
    ["HTTPS://example.com/a", "HTTPS://example.com/a"],
    ["mailto:dev@example.com", "mailto:dev@example.com"],
    ["https://example.com/a\x1b]52;c;YWJj\x07\n", "https://example.com/a]52;c;YWJj"],
    [longest, longest],
    [`${longest}a`, ""],
    [`https://example.com/${"é".repeat(1_015)}`, ""],
    ["javascript:alert", ""],
    ["java\x00script:alert", ""],
    [" javascript:alert", ""],
    ["file:///etc/hosts", ""],
    ["vscode://file/a", ""],
    ["data:text/html,a", ""],
    ["httpsx://example.com", ""],
    ["src/client.ts:12", ""],
    ["client.ts:12", ""],
    ["", ""],
  ];
  const grid = new CellGrid(20, 2);
  for (const [url, expected] of cases) {
    const linkId = grid.registerLink(url);
    assert.equal(grid.getLink(linkId) ?? "", expected, JSON.stringify(url.slice(0, 40)));
    assert.equal(linkId > 0, expected !== "");
  }

  const lines = renderMarkdown("[good](https://example.com/a) [bad](javascript:alert)", 20, WARM_PAPER_THEME);
  const drawn = new CellGrid(20, 2);
  drawStyledLines(drawn, { x: 0, y: 0, width: 20, height: 2 }, lines);
  const vt = new VirtualTerminal(20, 2);
  vt.feed(diffFrames(null, drawn));
  assert.equal(vt.line(0).trimEnd(), "good bad");
  assert.equal(vt.getCell(0, 0)!.linkUrl, "https://example.com/a");
  assert.equal(vt.getCell(5, 0)!.linkUrl, "");
});

test("XtermPane blits truecolor, 256-color, 16-color, attributes, and wide glyphs from @xterm/headless onto CellGrid", async () => {
  const pane = new XtermPane({ cols: 36, rows: 6, scrollback: 50 });
  try {
    await pane.write("\x1b[1;38;2;90;201;143;48;2;27;35;32mTRUE\x1b[0m ");
    await pane.write("\x1b[4;38;5;208mP256\x1b[0m ");
    await pane.write("\x1b[7;31;44mA16\x1b[0m\r\n");
    await pane.write("\x1b[9mSTRIKE\x1b[0m 한글 OK");

    const grid = new CellGrid(40, 8, FOREST_DARK_THEME.styles.base);
    drawBox(grid, { x: 0, y: 0, width: 40, height: 8 }, {
      style: FOREST_DARK_THEME.styles.rule,
      title: "Live PTY",
    });
    pane.blit(grid, { x: 2, y: 1, width: 36, height: 6 }, {
      defaultStyle: FOREST_DARK_THEME.styles.rail,
    });

    const vt = new VirtualTerminal(40, 8);
    vt.feed(diffFrames(null, grid));
    assert.deepEqual(vt.diffAgainstGrid(grid), []);

    const trueCell = vt.getCell(2, 1)!;
    assert.equal(trueCell.grapheme, "T");
    assert.equal(colorEquals(trueCell.fg, rgb(90, 201, 143)), true);
    assert.equal(colorEquals(trueCell.bg, rgb(27, 35, 32)), true);
    assert.equal((trueCell.attrs & Attr.Bold) !== 0, true);

    const p256Cell = vt.getCell(7, 1)!;
    assert.equal(p256Cell.grapheme, "P");
    assert.equal(colorEquals(p256Cell.fg, ansi256(208)), true);
    assert.equal((p256Cell.attrs & Attr.Underline) !== 0, true);

    const a16Cell = vt.getCell(12, 1)!;
    assert.equal(a16Cell.grapheme, "A");
    assert.equal(colorEquals(a16Cell.fg, ansi16(1)), true);
    assert.equal(colorEquals(a16Cell.bg, ansi16(4)), true);
    assert.equal((a16Cell.attrs & Attr.Inverse) !== 0, true);

    const strikeCell = vt.getCell(2, 2)!;
    assert.equal(strikeCell.grapheme, "S");
    assert.equal((strikeCell.attrs & Attr.Strikethrough) !== 0, true);

    const hangulCell = vt.getCell(9, 2)!;
    assert.equal(hangulCell.grapheme, "한");
    assert.equal(hangulCell.width, 2);
    assert.equal(vt.getCell(10, 2)!.width, 0);
    assert.equal(vt.getCell(39, 1)!.grapheme, "│");
    assert.equal(vt.getCell(39, 2)!.grapheme, "│");

    await pane.writeSnapshot("\x1b[38;2;242;178;62mSNAP\x1b[0m", 20, 4);
    pane.blit(grid, { x: 2, y: 1, width: 36, height: 6 }, {
      defaultStyle: FOREST_DARK_THEME.styles.rail,
    });
    const vt2 = new VirtualTerminal(40, 8);
    vt2.feed(diffFrames(null, grid));
    assert.equal(vt2.getCell(2, 1)!.grapheme, "S");
    assert.equal(colorEquals(vt2.getCell(2, 1)!.fg, rgb(242, 178, 62)), true);
    assert.equal(vt2.getCell(2, 2)!.grapheme, " ");
  } finally {
    pane.dispose();
  }
});
