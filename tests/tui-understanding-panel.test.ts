import assert from "node:assert/strict";
import test from "node:test";
import { DetailLoader } from "../packages/tui/src/runtime/detail-loader.js";
import { createInitialWorkbenchState, reduceWorkbench } from "../packages/tui/src/state/store.js";
import type { WorkbenchApi } from "../packages/tui/src/state/types.js";
import { openPanels, type Handler } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";

const base = "/project-groups/proj-1/understanding", at = "2026-12-16T10:00:00Z";
const failure = (status: number, text: string, code?: string) => Object.assign(new Error(`Host returned HTTP ${status}${code ? ` (${code})` : ""}. ${text}`), { status, code });
const brief = (repositoryId: string, summary: string, state = "ready") => ({ repositoryId, head: "abcdef1234", generatedAt: at, state, brief: { summary }, coverage: [] });
const repository = (id: string, extra: object = {}) => ({ id, name: id, state: "ready", current: [], warnings: [], coverage: [], ...extra });

function snapshot(repositories: object[], briefs: object[], coverage: string[]) {
  return {
    workspace: { id: "proj-1", name: "Alpha", revision: 4 }, observedAt: at, repositories, coverage: [],
    knowledge: { briefs, coverage, components: [{ name: "Lexer", description: "Splits the text", pinned: true }] },
  };
}

async function openUnderstanding(t: Parameters<typeof openPanels>[0], get: Handler, project?: null) {
  const ui = await openPanels(t, { get, rows: 80, ...(project === null ? { project } : {}) });
  ui.send("/understand\r");
  await waitForCondition(() => ui.state().system.tab === "understanding" && ui.state().activeWorkspace === "system");
  return ui;
}

test("Understanding shows each repository's Brief and tells a Brief that is absent from one that was left out or failed", async t => {
  const ui = await openUnderstanding(t, path => {
    if (path === base) return snapshot([
      repository("parser"), repository("lexer"), repository("docs"), repository("web"),
      repository("tools", { current: [{ ...brief("tools", "An agent changed the tools."), sessionId: "s-1" }], warnings: ["The latest brief attempt failed: The writer stopped."] }),
    ], [brief("parser", "The parser reads every file.", "stale")], ["Briefs: 1 of 3 shown here; the rest are available on the detail pages."]);
    if (path === `${base}/brief?repository=lexer`) return brief("lexer", "The lexer keeps comments.");
    if (path === `${base}/brief?repository=web`) throw failure(503, "The host is busy.");
    if (path.startsWith(`${base}/brief?`)) throw failure(404, "No brief is available for this repository.");
    if (path === `${base}/behaviors`) return { behaviors: [{ id: "b1", definition: { title: "Commas survive" }, status: "passed" }], coverage: ["One model was not checked."] };
    return undefined;
  });
  await ui.shows(
    "Alpha · r4 · observed", "REPOSITORY BRIEFS (5)", "Briefs: 1 of 3 shown here", "The parser reads every file.", "This Brief describes an earlier commit.",
    "The lexer keeps comments.", "An agent changed the tools.", "from an agent session", "The latest brief attempt failed: The writer stopped.",
    "Could not load the Brief of web: Host returned HTTP 503.", "• Lexer [pinned]", "Splits the text", "Commas survive", "One model was not checked.",
  );
  const row = (name: string) => ui.screen().split("\n").findIndex(line => line.includes(`${name} · ready`));
  assert.match(ui.screen().split("\n")[row("docs") + 1]!, /No Brief yet\./);
  assert.match(ui.screen().split("\n")[row("web") + 1]!, /The host left this Brief out of its answer\./);
  assert.equal(ui.reads(`${base}/brief?repository=parser`), 0, "a Brief that the host sent is not read again");
});

test("a missing route and an unavailable repository are not reported as a missing Brief", async t => {
  const ui = await openUnderstanding(t, path => {
    if (path === base) return snapshot([
      repository("lexer"), repository("docs"),
      repository("sealed", { state: "unavailable", coverage: ["Retained snapshots: 0 of 2 shown here; the rest are available on the detail pages."] }),
    ], [], ["Briefs: 0 of 1 shown here; the rest are available on the detail pages."]);
    if (path === `${base}/brief?repository=lexer`) throw failure(404, "Endpoint not found", "route-not-found");
    if (path.startsWith(`${base}/brief?`)) throw failure(404, "No brief is available for this repository.");
    return path === `${base}/behaviors` ? { behaviors: [] } : undefined;
  });
  await ui.shows("REPOSITORY BRIEFS (3)", "Retained snapshots: 0 of 2 shown here", "No Brief yet.");
  const under = (name: string) => { const rows = ui.screen().split("\n"); return rows[rows.findIndex(line => line.includes(`${name} · `)) + 1]!; };
  assert.match(under("lexer"), /The host left this Brief out of its answer\./);
  assert.match(under("docs"), /No Brief yet\./);
  assert.match(under("sealed"), /The Briefs of this repository are unavailable\./);
  await ui.shows("Could not load the Brief of lexer: Host returned HTTP 404 (route-not-found).");
});

test("the Briefs that the host left out are read once for each answer about the project", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = snapshot([repository("lexer")], [], ["Briefs: 0 of 1 shown here; the rest are available on the detail pages."]);
  const reads: string[] = [];
  let next: Promise<unknown> = Promise.resolve(answer), release: (value: unknown) => void = () => {};
  const state = reduceWorkbench(createInitialWorkbenchState({ initialWorkspace: "system", activeProjectId: "proj-1" }), { type: "system-set-tab", tab: "understanding" });
  const loader = new DetailLoader({
    json: (path: string) => { reads.push(path); return path === base ? next : Promise.resolve(path.endsWith("/behaviors") ? { behaviors: [] } : brief("lexer", "The lexer keeps comments.")); },
  } as unknown as WorkbenchApi, () => loader.show(state, false));
  const settled = () => new Promise(resolve => setImmediate(resolve));
  const briefs = () => reads.filter(path => path.startsWith(`${base}/brief?`)).length;
  loader.show(state, false);
  await settled();
  assert.equal(briefs(), 1);
  next = new Promise(resolve => { release = resolve; });
  t.mock.timers.tick(60_000);
  await settled();
  assert.deepEqual([reads.filter(path => path === base).length, briefs()], [2, 1], "no Brief is read before the project's next answer");
  release(answer);
  await settled();
  assert.equal(briefs(), 2);
  next = Promise.resolve(answer);
  loader.live({ topic: "refetch", data: {} });
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(briefs(), 3, "an event that concerns every panel");
  loader.suspend(true);
  loader.suspend(false);
  await settled();
  assert.deepEqual([reads.filter(path => path === base).length, briefs()], [4, 4], "a return from the terminal");
  loader.clear();
});

test("Understanding shows what loaded while another part fails, and reads at most eight Briefs that were left out", async t => {
  const names = Array.from({ length: 12 }, (_, index) => `repo-${index}`);
  const ui = await openUnderstanding(t, path => {
    if (path === base) return snapshot(names.map(name => repository(name)), [], ["Briefs: 0 of 12 shown here; the rest are available on the detail pages."]);
    if (path === `${base}/behaviors`) throw failure(503, "The host is busy.");
    return path.startsWith(`${base}/brief?`) ? brief("any", "A late Brief.") : undefined;
  });
  await ui.shows("REPOSITORY BRIEFS (12)", "A late Brief.", "Could not load the behavior checks: Host returned HTTP 503.", "BEHAVIOR CHECKS");
  assert.equal(ui.requests.filter(request => request.path.startsWith(`${base}/brief?`)).length, 8);
  await waitForCondition(() => ui.screen().split("The host left this Brief out of its answer.").length === 5);
  assert.ok(!ui.screen().includes("The host lists no behavior checks."));
});

test("Understanding without a selected project asks for one and reads nothing", async t => {
  const ui = await openUnderstanding(t, () => undefined, null);
  await ui.shows("No project is selected. Press Ctrl+K and choose a project.");
  assert.equal(ui.requests.filter(request => request.path.startsWith("/project-groups")).length, 0);
});
