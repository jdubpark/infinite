import assert from "node:assert/strict";
import test from "node:test";
import { DetailLoader } from "../packages/tui/src/runtime/detail-loader.js";
import { createInitialWorkbenchState } from "../packages/tui/src/state/store.js";
import type { WorkbenchApi } from "../packages/tui/src/state/types.js";
import { openPanels, SESSION, team, TEAM_A, TEAM_B, type Handler } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";

const busy = Object.assign(new Error("Host returned HTTP 503. The host is busy."), { status: 503 });
const status = (sessionId: string) => `/sessions/${sessionId}/summary?status=1`;
const write = (sessionId: string) => `/sessions/${sessionId}/summary?after=0`;
const never = () => new Promise<never>(() => {});
const report = (text: string, at: string) => ({ engine: "jevcode", text, at, messages: 4, repository: { generatedAt: at, brief: { summary: text, changes: [{ text: `Changes of ${text}`, citations: [] }] } } });
const ready = (text: string, at: string) => ({ state: "ready", summary: report(text, at) });
const member = (id: string, role: string, title: string, revision = 3) => ({ memberId: id, sessionId: `s-${id}`, role, title, status: "running", revision });
const lead = member("lead", "project-manager", "Lead the run"), worker = member("worker", "implementer", "Write the parser");
const run = (id: string, revision = 3, members: object[] = [worker, lead]) => ({ ...team(id, "Draft the parser", "running"), revision, members });
const teamBrief = { kind: "team", teamId: TEAM_A, tab: "brief" } as const;

for (const [name, own, author, text] of [
  ["the coordinator's Brief before a newer one", () => ready("The plan is set.", "2026-12-16T10:00:00Z"), "BRIEF · Coordinator", "The plan is set."],
  ["another agent's Brief while the coordinator has none", () => ({ state: "empty" }), "BRIEF · Implementer", "The parser is done."],
  ["another agent's Brief and the failure while the coordinator's cannot be read", () => { throw busy; }, "BRIEF · Implementer", "The parser is done."],
] as [string, () => unknown, string, string][]) {
  test(`a team's Brief tab shows ${name}`, async t => {
    const ui = await openPanels(t, {
      view: teamBrief,
      get: path => path === `/teams/${TEAM_A}` ? run(TEAM_A) : path === status("s-lead") ? own() : path === status("s-worker") ? ready("The parser is done.", "2026-12-16T11:00:00Z") : undefined,
    });
    await ui.shows(author, text, `Changes of ${text}`);
    assert.equal(ui.screen().includes("Could not load the Brief of Lead the run: Host returned HTTP 503."), name.includes("cannot be read"));
  });
}

test("a Brief that is loading, unreadable or impossible is not reported as missing", async t => {
  for (const [members, answer, text] of [
    [[lead], never, "Loading…"],
    [[worker, lead], never, "Loading…"],
    [[lead], () => { throw busy; }, "Not loaded."],
    [[], never, "No agent of this team has a session yet."],
    [[lead], () => ({ state: "failed", error: "The writer stopped." }), "The writer stopped."],
  ] as [object[], () => unknown, string][]) {
    const ui = await openPanels(t, { view: teamBrief, get: path => path === `/teams/${TEAM_A}` ? run(TEAM_A, 3, members) : path === status("s-lead") ? answer() : path === status("s-worker") ? ready("The parser is done.", "2026-12-16T11:00:00Z") : undefined });
    if (members.length > 1) {
      await waitForCondition(() => ui.reads(status("s-worker")) === 1);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    await ui.shows("Draft the parser", text);
    assert.ok(!/No Brief yet|The parser is done/.test(ui.screen()), ui.screen());
  }
});

test("a refresh replaces the shown Brief while the tab stays open", async t => {
  let answer: () => unknown = () => ready("The old reading.", "2026-12-16T10:00:00Z");
  const ui = await openPanels(t, {
    view: teamBrief,
    get: path => path === `/teams/${TEAM_A}` ? run(TEAM_A, 3, [lead]) : path === status("s-lead") ? answer() : path === write("s-lead") ? report("The new reading.", "2026-12-16T12:00:00Z") : undefined,
  });
  await ui.shows("The old reading.");
  answer = never;
  ui.send("r");
  await ui.shows("The new reading.", "Brief refreshed.");
  assert.ok(!ui.screen().includes("The old reading."));
});

test("a refresh says when the host wrote nothing, returned a session summary, or failed", async t => {
  const old = ready("The old reading.", "2026-12-16T10:00:00Z");
  for (const [before, answer, texts] of [
    [old, () => ({ engine: "jevcode", text: "", messages: 0, at: "2026-12-16T12:00:00Z" }), ["This session has no recorded activity, so the host wrote no Brief.", "The old reading."]],
    [old, () => old.summary, ["The Brief is unchanged.", "The old reading."]],
    [old, () => { throw busy; }, ["The host is busy.", "The old reading."]],
    [{ state: "unavailable", error: "Repository briefings are not configured on this host." }, () => ({ model: "small", text: "The agent fixed the parser.", messages: 3, at: "2026-12-16T12:00:00Z" }),
      ["This host returned a session summary. It wrote no repository Brief.", "SESSION SUMMARY", "The agent fixed the parser."]],
  ] as [object, () => unknown, string[]][]) {
    const ui = await openPanels(t, {
      view: { kind: "session", sessionId: SESSION.id, tab: "brief" },
      get: path => path === `/sessions/${SESSION.id}` ? SESSION : path === status(SESSION.id) ? before : path === write(SESSION.id) ? answer() : undefined,
    });
    await ui.shows(before === old ? "The old reading." : "Repository briefings are not configured on this host.");
    ui.send("r");
    await ui.shows(...texts);
    assert.ok(!ui.screen().includes("Brief refreshed."));
  }
});

test("a repository Brief that the host withholds later is not shown again", async t => {
  let answer: unknown = ready("The old reading.", "2026-12-16T10:00:00Z");
  const ui = await openPanels(t, {
    view: { kind: "session", sessionId: SESSION.id, tab: "brief" },
    get: path => path === `/sessions/${SESSION.id}` ? SESSION : path === status(SESSION.id) ? answer : path === write(SESSION.id) ? report("The new reading.", "2026-12-16T12:00:00Z") : undefined,
  });
  await ui.shows("The old reading.");
  answer = { state: "unavailable", error: "This session source is unavailable for repository briefing." };
  ui.send("r");
  await ui.shows("This session source is unavailable for repository briefing.");
  assert.ok(!/The (old|new) reading/.test(ui.screen()), ui.screen());
});

test("a session summary is kept while the host has no Brief status, and forgotten when the loader is cleared", async t => {
  const answers: Record<string, unknown> = {
    [`/sessions/${SESSION.id}`]: SESSION, [status(SESSION.id)]: { state: "unavailable", error: "Repository briefings are not configured on this host." },
    [write(SESSION.id)]: { model: "small", text: "The agent fixed the parser.", messages: 3, at: "2026-12-16T12:00:00Z" },
  };
  const state = createInitialWorkbenchState({ initialDeepView: { kind: "session", sessionId: SESSION.id, tab: "brief" } });
  const loader = new DetailLoader({ json: async (path: string) => answers[path] } as unknown as WorkbenchApi, () => {});
  t.after(() => loader.clear());
  const brief = () => loader.data(state).sessionDetail?.brief;
  loader.show(state, false);
  await waitForCondition(() => brief()?.state === "unavailable");
  await loader.refreshBrief(state, AbortSignal.timeout(5000));
  await waitForCondition(() => brief()?.state === "unavailable");
  assert.equal(brief()?.summary, "The agent fixed the parser.");
  loader.clear();
  loader.show(state, false);
  await waitForCondition(() => brief()?.state === "unavailable");
  assert.equal(brief()?.summary, undefined);
});

test("a second refresh of one session waits until the first has ended", async t => {
  let finish: (value: unknown) => void = () => {}, answer: unknown = { state: "empty" };
  const ui = await openPanels(t, {
    view: { kind: "session", sessionId: SESSION.id, tab: "brief" },
    get: path => path === `/sessions/${SESSION.id}` ? SESSION : path === status(SESSION.id) ? answer : path === write(SESSION.id) ? new Promise(resolve => { finish = resolve; }) : undefined,
  });
  await ui.shows("No Brief yet.");
  ui.send("r");
  await waitForCondition(() => ui.reads(write(SESSION.id)) === 1);
  ui.send("r");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(ui.reads(write(SESSION.id)), 1);
  assert.equal(ui.state().statusMessage, "The host is still writing this Brief.");
  answer = ready("The new reading.", "2026-12-16T12:00:00Z");
  finish(report("The new reading.", "2026-12-16T12:00:00Z"));
  await ui.shows("The new reading.", "Brief refreshed.");
  ui.send("r");
  await waitForCondition(() => ui.reads(write(SESSION.id)) === 2);
});

test("a Brief from an earlier revision is named as one, and a refresh asks no earlier agent", async t => {
  const ui = await openPanels(t, {
    view: teamBrief,
    get: path => path === `/teams/${TEAM_A}` ? run(TEAM_A, 4) : path === status("s-lead") ? ready("The first plan.", "2026-12-16T10:00:00Z") : path === status("s-worker") ? { state: "empty" } : undefined,
  });
  await ui.shows("The first plan.", "This Brief is from revision 3. The team is at revision 4.");
  ui.send("r");
  await waitForCondition(() => ui.state().statusMessage?.endsWith("No agent of the current revision has a session that can write one.") === true);
  assert.equal(ui.reads(write("s-lead")) + ui.reads(write("s-worker")), 0);
});

test("a late refresh for one team changes nothing under the next team", async t => {
  let finish: (value: unknown) => void = () => {};
  const other = member("other", "project-manager", "Lead the next run");
  const get: Handler = path => path === `/teams/${TEAM_A}` ? run(TEAM_A, 3, [lead]) : path === `/teams/${TEAM_B}` ? run(TEAM_B, 3, [other])
    : path === status("s-lead") ? ready("The first team.", "2026-12-16T10:00:00Z") : path === status("s-other") ? ready("The second team.", "2026-12-16T10:00:00Z")
    : path === write("s-lead") ? new Promise(resolve => { finish = resolve; }) : undefined;
  const ui = await openPanels(t, { view: teamBrief, get });
  await ui.shows("The first team.");
  ui.send("r");
  await waitForCondition(() => ui.reads(write("s-lead")) === 1);
  ui.send(`/team ${TEAM_B}\r`);
  await waitForCondition(() => ui.state().teamView.teamId === TEAM_B);
  ui.send("s");
  await ui.shows("The second team.");
  assert.doesNotMatch(ui.state().statusMessage ?? "", /Brief/, "the progress of the first team's refresh does not stay on the screen");
  const shown = ui.state().statusMessage, reads = ui.reads(status("s-other"));
  finish(report("The late reading.", "2026-12-16T12:00:00Z"));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(ui.state().statusMessage, shown);
  assert.equal(ui.reads(status("s-other")), reads);
  assert.ok(ui.screen().includes("The second team.") && !ui.screen().includes("The late reading."));
});
