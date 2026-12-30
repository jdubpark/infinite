import assert from "node:assert/strict";
import test from "node:test";
import { entry, openPanels, team, TEAM_A } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";

const pageDown = "\x1b[6~", end = "\x1b[F", home = "\x1b[H", wheelDown = "\x1b[<65;10;12M";
const pad = (index: number) => String(index).padStart(3, "0");

test("every loaded file can be reached on a terminal with 24 rows", async t => {
  const entries = Array.from({ length: 200 }, (_, index) => ({ path: `src/file-${pad(index)}.ts`, kind: "file", size: 10 }));
  const ui = await openPanels(t, {
    rows: 24, view: { kind: "session", sessionId: "sess-1", tab: "files" },
    get: path => path === "/projects/repo-1/files?limit=200" ? { entries, total: 240 } : undefined,
  });
  await ui.shows("FILES (200 of 240)", "file-000.ts");
  assert.ok(!ui.screen().includes("file-199.ts"));
  ui.send(end);
  await ui.shows("file-199.ts");
  ui.send("k");
  await waitForCondition(() => !ui.screen().includes("file-199.ts") && ui.screen().includes("file-198.ts"));
  ui.send(home);
  await ui.shows("file-000.ts");
  for (let presses = 0; presses < 60 && !ui.screen().includes("file-199.ts"); presses += 1) ui.send(pageDown);
  await ui.shows("file-199.ts");
});

test("a System tab scrolls with the keys and the wheel, and a new filter starts at its top", async t => {
  const entries = Array.from({ length: 100 }, (_, index) => ({
    id: `d${index}`, at: "2026-12-16T00:00:00Z", workspaceName: "Alpha", sessionId: "sess-1", action: { tool: "shell", summary: `run ${pad(index)}` }, verdict: index % 2 ? "reject" : "allow", raised: false, marks: [],
  }));
  const ui = await openPanels(t, { rows: 24, get: path => path === "/permissions/log?limit=100" ? { entries } : undefined });
  await ui.system("permissions", "p");
  await ui.shows("PERMISSION AGENT READINESS", "run 000");
  for (let turns = 0; turns < 220 && !ui.screen().includes("run 099"); turns += 1) ui.send(wheelDown);
  await ui.shows("run 099");
  ui.send("p");
  await ui.shows("PERMISSION AGENT READINESS", "filter:rejected", "run 001");
});

test("a very long entry shows every character beside the scrollbar", async t => {
  const ids = Array.from({ length: 40 }, (_, index) => `<${pad(index)}>`).join("");
  const ui = await openPanels(t, {
    view: { kind: "team", teamId: TEAM_A, tab: "board" },
    get: path => {
      if (path === `/teams/${TEAM_A}`) return team(TEAM_A, "Draft the parser", "running");
      if (path.startsWith(`/teams/${TEAM_A}/entries?`)) return { entries: [entry(TEAM_A, 1)], cursor: 1, more: false };
      return path === `/teams/${TEAM_A}/entries/entry-1` ? { head: {}, body: { output: `${ids}${"\n".repeat(200_000)}The last line.` } } : undefined;
    },
  });
  await ui.shows("<000>");
  const pane = ui.screen().split("\n").map(row => row.split(/[│┃]/)[2]?.trim() ?? "").join("");
  assert.ok(pane.includes(ids), pane);
});

test("a page key scrolls a team's entry, moves the selection when there is nothing to scroll, and scrolls the overview", async t => {
  const body = Array.from({ length: 60 }, (_, index) => `Line ${pad(index)} of the note.`).join("\n\n");
  const ui = await openPanels(t, {
    rows: 24, view: { kind: "team", teamId: TEAM_A, tab: "board" },
    get: path => {
      if (path === `/teams/${TEAM_A}`) return { ...team(TEAM_A, "Draft the parser", "running"), tasks: Array.from({ length: 50 }, (_, index) => ({ id: `task-${pad(index)}`, title: "Build", status: "queued" })) };
      if (path.startsWith(`/teams/${TEAM_A}/entries?`)) return { entries: [entry(TEAM_A, 1), entry(TEAM_A, 2)], cursor: 2, more: false };
      if (path === `/teams/${TEAM_A}/entries/entry-1`) return { head: {}, body: { items: [{ source: "NOTES.md", observation: "A short note." }] } };
      return path === `/teams/${TEAM_A}/entries/entry-2` ? { head: {}, body: { items: [{ source: "NOTES.md", observation: body }] } } : undefined;
    },
  });
  await ui.shows("Line 000 of the note.");
  for (let presses = 0; presses < 20 && !ui.screen().includes("Line 059"); presses += 1) ui.send(pageDown);
  await ui.shows("Line 059 of the note.");
  assert.equal(ui.state().teamView.selectedEntryId, "entry-2");
  ui.send("k");
  await ui.shows("A short note.");
  ui.send(pageDown);
  await waitForCondition(() => ui.state().teamView.selectedEntryId === "entry-2");
  ui.send("l");
  await ui.shows("INTEGRATED OUTCOMES");
  ui.send(end);
  await ui.shows("ACTIVE ROSTER (1)", "Lead the run");
  assert.equal(ui.state().teamView.selectedEntryId, "entry-2");
});
