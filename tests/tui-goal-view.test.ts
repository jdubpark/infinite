import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { CellGrid } from "../packages/tui/src/render/cell.js";
import { ComposerController } from "../packages/tui/src/state/composer.js";
import { createInitialWorkbenchState } from "../packages/tui/src/state/store.js";
import type { DeviceRole } from "../packages/tui/src/state/types.js";
import { WARM_PAPER_THEME } from "../packages/tui/src/theme/tokens.js";
import { renderGoalView } from "../packages/tui/src/views/goal.js";
import { openPanels } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";

const GOAL = "3f2a9c1e-0000-4000-8000-000000000001";
const escape = "\x1b[27u";
const home = "\x1b[H", end = "\x1b[F";
const at = (hours: number) => new Date(Date.now() + hours * 3_600_000 + 30_000 * Math.sign(hours)).toISOString();
const runOf = (cycle: number) => `${String(cycle).padStart(8, "0")}-0000-4000-8000-000000000000`;
const cycleOf = (cycle: number, status: string, hours: number, extra: object = {}) => ({ cycle, teamId: runOf(cycle), status, startedAt: at(-hours), memberCount: 4, ...extra });
const brief = (title: string) => ({ brief: { title } });

function standingGoal(extra: object = {}) {
  return {
    id: GOAL, projectId: "repo-1", title: "Keep the cold start of the session list under 800 ms", objective: "Keep the cold start of the session list under 800 ms on a phone.",
    status: "running", revision: 4, standing: { shape: "objective", cadenceMinutes: 360, base: "best" }, deadlineAt: at(-2),
    nextCycleAt: at(3), nextBase: { cycle: 5, reason: "It has the trusted value closest to the bound." },
    steering: [{ text: "Read the list in two steps.", revision: 2, at: at(-30) }, { text: "Do not change the wire format of the list.", revision: 3, at: at(-20) }], outcomes: [], events: [],
    cycles: [
      cycleOf(1, "ready-for-review", 39, brief("Measure the cold start")), cycleOf(2, "cancelled", 33), cycleOf(3, "ready-for-review", 27, brief("Read in two steps")),
      cycleOf(4, "no-change", 21), cycleOf(5, "ready-for-review", 15, brief("Load the first screen")),
      cycleOf(6, "blocked", 9, { ...brief("Drop the second sort"), startedFrom: 5, reason: "Three repairs of the same check failed." }),
      cycleOf(7, "ready-for-review", 3, { ...brief("Cache the parsed rows"), startedFrom: 5 }),
    ],
    ...extra,
  };
}

const finite = (extra: object = {}) => standingGoal({ standing: undefined, nextCycleAt: undefined, nextBase: undefined, maxRuns: 9, deadlineAt: at(2), ...extra });
const metrics = (value: number, extra: object = {}) => ({
  series: [{ command: "a".repeat(64), label: "npm run bench:list", name: "cold_start_ms", configured: true, points: [{ cycle: 5, value: 1200 }, { cycle: 7, value, bounds: [{ atMost: 800, unit: "ms" }] }] }],
  omittedSeries: 0, omittedValues: 0, dropped: 0, ...extra,
});
const boardGoal = { kind: "goal", id: GOAL, title: "Keep the cold start fast", groupId: "proj-1", projectName: "Alpha", column: "working", status: "running", detail: "", createdAt: at(-40), updatedAt: at(-3) };

type Options = Parameters<typeof openPanels>[1] & { goal?: object; metrics?: () => unknown; decisions?: object[] };

async function openGoal(t: TestContext, { goal = standingGoal(), metrics: values = () => metrics(905), decisions = [], ...options }: Options = {}) {
  const host = { goal, values, posted: (_path: string): unknown => ({ ok: true }) };
  const ui = await openPanels(t, {
    view: { kind: "goal", goalId: GOAL }, cols: 120, rows: 34,
    get: path => path === `/goals/${GOAL}` ? host.goal : path === `/goals/${GOAL}/metrics` ? host.values() : path === "/board" ? { items: [boardGoal] }
      : path === "/decision-queue" ? { decisions } : path.startsWith("/teams/") ? { id: path.slice(7), title: "A run", status: "implementing", revision: 1 } : undefined,
    post: path => host.posted(path), ...options,
  });
  const deep = () => { const top = ui.state().navigationStack.at(-1); return top?.kind === "deep" ? top.view : undefined; };
  const chosen = () => { const view = deep(); return view?.kind === "goal" ? Number(view.cycleTeamId?.slice(0, 8)) : undefined; };
  const posts = () => ui.requests.filter(request => request.method === "POST").map(({ path, body }) => ({ path, ...body as { requestId: string; revision: number; text?: string } }));
  return {
    ...ui, host, deep, chosen, posts,
    panel: () => ui.screen().split("\n").map(line => line.slice(23).trimEnd()),
    choose: async (keys: string, cycle: number) => {
      ui.send(keys);
      await waitForCondition(() => chosen() === cycle).catch(() => assert.fail(`cycle ${chosen()} is chosen in place of ${cycle}`));
      await ui.shows(`▸ ${cycle}  `);
    },
    sent: (count: number) => waitForCondition(() => posts().length === count && Object.values(ui.state().mutations.entries).every(entry => entry.state === "uncertain"))
      .catch(() => assert.fail(`${JSON.stringify(posts())}\n${ui.state().statusMessage}`)),
  };
}

test("the goal view shows the goal's facts, its cycles from the newest, and the latest metric values", async t => {
  const ui = await openGoal(t, { cols: 100 });
  await ui.shows("CYCLES (7), newest first", "  cold_start_ms (npm run bench:list): 905 in cycle 7 · bound at most 800", "▸ 7 ");
  const text = ui.panel().join("\n");
  assert.match(text, /^ ?GOAL 3f2a9c1e · ● running · r4 · 7 cycles, one every 360 minutes$/m);
  const facts = [
    "Keep the cold start of the session list under 800 ms on a phone.", "Latest of 2 directions: Do not change the wire format of the list.", "Next cycle due ", "Next cycle starts from cycle 5. ",
    "You can use: s steer · /pause · /cancel", "CYCLES (7), newest first", "▸ 7  ◐ ready-for-review · Cache the parsed rows · 3h ago · from cycle 5", "  6  ✕ blocked · Drop the second sort · 9h ago · from cycle 5",
    "Three repairs of the same check failed.", "  5  ◐ ready-for-review · Load the first screen · 15h ago", `  4  ■ no-change · team ${runOf(4).slice(0, 8)} · 21h ago`, "  1  ◐ ready-for-review · Measure the cold start · 39h ago",
    "Latest metric values the project's checks reported:",
  ].map(fact => [fact, text.indexOf(fact)] as const);
  assert.ok(facts.every(([, place], index) => place > (facts[index - 1]?.[1] ?? -1)), `${JSON.stringify(facts)}\n${text}`);
  assert.match(text, /Next cycle due \d\d:\d\d \(in 3h\)/);
  assert.ok(!/Time limit|Recorded outcome|Reason:/.test(text), "between two cycles a standing goal has no time limit");

  const narrow = await openGoal(t, { cols: 60, rows: 40 });
  narrow.send("\x02");
  await narrow.shows("▸ 7  ◐ ready-for-review · Cache the parsed rows · 3h ago", "GOAL 3f2a9c1e · ● running · r4 · 7 cycles, one every 360");
  assert.match(narrow.screen(), /Latest of 2 directions: Do not change the wire format of[^]* 3h ago[ ·]*…\s*\n/);

  const running = await openGoal(t, { goal: standingGoal({ activeTeamId: runOf(7), nextCycleAt: undefined, nextBase: undefined, deadlineAt: at(1), cycleTotals: { reviewed: 3, failed: 1 } }) });
  await running.shows("11 cycles, one every 360 minutes", "4 earlier cycles are summarized", "(in 1h)");
  assert.match(running.screen(), /Time limit \d\d:\d\d \(in 1h\)/);
  assert.ok(!running.screen().includes("Next cycle"), "the view works out no next cycle when the host names none");

  const limited = await openGoal(t, { goal: finite({ cycles: [], steering: [], reason: "The host waits for a free slot." }) });
  await limited.shows("0 of 9 cycles", "Reason: The host waits for a free slot.", "No cycle has started.", "(in 2h)");
});

test("Enter opens a goal from the Board and the palette, and the chosen cycle's team from the goal", async t => {
  const decision = { kind: "team", key: "team:six:1", since: at(-1), origin: { id: runOf(6), title: "Drop the second sort" }, answerPath: `/teams/${runOf(6)}/answer`, revision: 1, decision: { id: "1", question: "Keep the sort?", options: ["Yes", "No"], createdAt: at(-1) } };
  const attached: string[] = [];
  const ui = await openGoal(t, { view: undefined, decisions: [decision], onPtyHandoff: async ({ sessionId }) => { attached.push(sessionId); } });
  await ui.shows("Keep the cold start fast", "[Enter] Open Goal");
  ui.send("\r");
  await ui.shows("▸ 7 ");
  assert.deepEqual([ui.deep(), ui.state().focus], [{ kind: "goal", goalId: GOAL, cycleTeamId: runOf(7) }, "navigation"]);
  await ui.choose("j", 6);
  ui.send("a");
  await waitForCondition(() => ui.state().overlays.at(-1)?.kind === "decision-inline");
  ui.send(escape);
  await waitForCondition(() => ui.state().overlays.length === 0);
  ui.send("\r");
  await waitForCondition(() => ui.deep()?.kind === "team");
  assert.deepEqual(ui.deep(), { kind: "team", teamId: runOf(6), tab: "board" });
  ui.send(escape);
  await ui.shows("▸ 6 ");
  assert.equal(ui.chosen(), 6);
  ui.send(escape);
  await waitForCondition(() => ui.deep() === undefined);
  ui.send("\x1b[52;5u");
  await ui.shows("Shell worker");
  const listed = () => { const { selectedSessionId, activeTab } = ui.state().sessions; return { selectedSessionId, activeTab }; };
  const before = listed();
  assert.ok(before.selectedSessionId && before.activeTab);
  ui.send("\x0bOpen goal");
  await ui.shows("Open goal: Keep the cold start fast");
  ui.send("\r");
  await ui.shows("CYCLES (7), newest first");
  assert.equal(ui.deep()?.kind, "goal");
  assert.deepEqual(listed(), before, "the Sessions list keeps its selection");
  ui.send("\x07");
  await waitForCondition(() => ui.state().statusMessage === "No session selected for PTY handoff.");
  ui.send("/attach\r");
  await waitForCondition(() => ui.state().statusMessage === "Open or select a session first, or pass /attach <session-id>.");
  assert.deepEqual(attached, [], "neither a key nor a command acts on the list under the goal");
});

test("a new cycle leaves the choice on its cycle, and the view follows the host without a key", async t => {
  const ui = await openGoal(t);
  await ui.shows("▸ 7 ");
  await ui.choose("j", 6);
  ui.host.goal = standingGoal({ revision: 5, cycles: [...standingGoal().cycles, cycleOf(8, "implementing", 0.5)] });
  await ui.shows("CYCLES (8), newest first", "8  ● implementing", "· r5 ·", "▸ 6 ");
  ui.send("\r");
  await waitForCondition(() => ui.deep()?.kind === "team");
  assert.deepEqual(ui.deep(), { kind: "team", teamId: runOf(6), tab: "board" });
});

test("a long goal keeps the chosen cycle on the screen, and the pager has the whole text", async t => {
  const documents: { title: string; text: string }[] = [];
  const cycles = Array.from({ length: 50 }, (_, index) => cycleOf(index + 1, "ready-for-review", 200 - index, index === 9 ? { reason: "The tenth reason." } : {}));
  const words = (count: number, last: string) => `${"word ".repeat(count)}${last}`;
  const goal = finite({ title: "A long goal", objective: words(900, "OBJECTIVE-END"), steering: [{ text: words(600, "DIRECTION-END"), revision: 2, at: at(-1) }], maxRuns: 60, cycles });
  const ui = await openGoal(t, { goal, rows: 24, onOpenPager: async document => { documents.push(document); } });
  await ui.shows("▸ 50 ");
  for (const [keys, cycle] of [["j".repeat(49), 1], ["k".repeat(20), 21], ["j".repeat(80), 1], ["k".repeat(80), 50]] as const) await ui.choose(keys, cycle);
  await ui.choose("j".repeat(30), 20);
  assert.ok(!ui.screen().includes("GOAL 3f2a9c1e"));
  ui.send(home);
  await ui.shows("GOAL 3f2a9c1e");
  assert.ok(!/OBJECTIVE-END|DIRECTION-END/.test(ui.screen()), ui.screen());
  assert.deepEqual(ui.panel().filter(line => line.includes("word word")).map(line => line.includes("…")), [false, false, false, true, false, false, true], "4 lines of the sentence and 3 of the direction");
  ui.send(end);
  await ui.shows("cold_start_ms (npm run bench:list): 905");
  await ui.choose("j", 19);
  await ui.choose("\x1b[<65;50;10M", 18);
  await ui.choose("\x1b[<64;50;10M", 19);
  ui.send("\x19");
  await waitForCondition(() => documents.length === 1);
  assert.equal(documents[0]!.title, `Goal ${GOAL}`);
  for (const text of [goal.objective, goal.steering[0]!.text, "Cycle 10: The tenth reason."]) assert.ok(documents[0]!.text.includes(text));
});

test("the view names only the controls that the goal's state and the device's role allow", async t => {
  const owner = "You can use: s steer · /pause · /cancel", paused = { status: "paused", nextCycleAt: undefined };
  const cases: [DeviceRole, object, string | undefined][] = [
    ["owner", standingGoal(), owner],
    ["owner", standingGoal({ status: "needs-input" }), owner],
    ["owner", standingGoal(paused), "You can use: /resume · /cancel"],
    ["owner", finite({ ...paused, deadlineAt: at(1) }), "You can use: /resume · /cancel"],
    ["owner", finite({ ...paused, deadlineAt: at(-1) }), "You can use: /cancel"],
    ["owner", standingGoal({ status: "blocked" }), "You can use: /cancel"],
    ["owner", standingGoal({ status: "cancelled" }), undefined],
    ["owner", standingGoal({ status: "achieved" }), undefined],
    ["controller", standingGoal(), "You can use: s steer"],
    ["controller", standingGoal(paused), "Owner role is required for this mutation."],
    ["viewer", standingGoal(), "Viewer role cannot submit mutations."],
  ];
  for (const [role, goal, line] of cases) {
    const ui = await openGoal(t, { role, goal }), named = `${role}: ${line}`;
    await ui.shows("CYCLES (7)");
    const lines = ui.panel(), controls = lines.slice(0, lines.findIndex(text => text.includes("CYCLES (7)"))).filter(text => /You can use|[Rr]ole/.test(text)).map(text => text.trim());
    assert.deepEqual(controls, line === undefined ? [] : [line], named);
    for (const verb of ["steer", "pause", "resume"]) {
      const before = ui.posts().length, sends = role === "owner" || (role === "controller" && verb === "steer");
      ui.send(`/${verb}${verb === "steer" ? " Go on" : ""}\r`);
      if (sends) await ui.sent(before + 1);
      else await waitForCondition(() => /role/i.test(ui.state().statusMessage ?? ""));
      assert.equal(ui.posts().length, before + Number(sends), `${named} ${verb}`);
    }
  }
});

test("a direction, a pause, a resume and a cancel reach the goal with the host's present revision", async t => {
  const ui = await openGoal(t);
  await ui.shows("· r4 ·", "Steer Goal · 3f2a9c1e", "j/k cycle · Enter open team · s steer");
  ui.host.goal = standingGoal({ revision: 9 });
  ui.send("s");
  await waitForCondition(() => ui.state().focus === "composer");
  ui.send("Check the links first\r");
  await ui.sent(1);
  for (const [index, command] of ["/steer Check the docs", "/pause", "/resume"].entries()) {
    ui.send(`${command}\r`);
    await ui.sent(index + 2);
  }
  ui.send("/cancel\r");
  await ui.shows("Cancel goal 3f2a9c1e? Press Enter to confirm or Esc to abort.");
  ui.send(escape);
  await waitForCondition(() => ui.state().overlays.length === 0);
  assert.equal(ui.posts().length, 4, "cancel waits for the confirmation");
  await ui.confirm("/cancel");
  await ui.sent(5);
  assert.deepEqual(ui.posts().map(({ requestId, ...post }) => post), [
    { path: `/goals/${GOAL}/steer`, revision: 9, text: "Check the links first" }, { path: `/goals/${GOAL}/steer`, revision: 9, text: "Check the docs" },
    ...["pause", "resume", "cancel"].map(verb => ({ path: `/goals/${GOAL}/${verb}`, revision: 9 })),
  ]);
  assert.equal(new Set(ui.posts().map(post => post.requestId)).size, 5);

  const board = await openGoal(t, { view: undefined });
  await board.shows("[Enter] Open Goal");
  await board.confirm(`/cancel ${GOAL}`);
  await board.sent(1);
  assert.deepEqual([board.posts()[0]!.path, board.posts()[0]!.revision], [`/goals/${GOAL}/cancel`, 4]);
});

test("a control without an answer keeps its request, and a direction is sent again unchanged", async t => {
  const ui = await openGoal(t);
  await ui.shows("▸ 7 ");
  ui.host.posted = () => { throw new Error("The connection closed."); };
  ui.send("/pause\r");
  await ui.sent(1);
  await ui.shows(`Delivery unconfirmed (req ${ui.posts()[0]!.requestId.slice(0, 8)})`);
  ui.send("/pause\r");
  await waitForCondition(() => /Retry or discard the pending request first/.test(ui.state().statusMessage ?? ""));
  assert.equal(ui.posts().length, 1);
  ui.send("\x18");
  await waitForCondition(() => Object.keys(ui.state().mutations.entries).length === 0);

  const other = await openGoal(t);
  await other.shows("▸ 7 ");
  other.host.posted = () => { throw new Error("The connection closed."); };
  other.send("/steer Keep the API stable\r");
  await other.sent(1);
  other.send("Keep the API stable\r");
  await waitForCondition(() => /Retry or discard the pending request first/.test(other.state().statusMessage ?? ""));
  await other.shows("❯ Keep the API stable");
  assert.equal(other.posts().length, 1, "the plain composer does not send a direction again that /steer sent");

  ui.send("Keep the API stable\r");
  await ui.sent(2);
  await ui.shows(`Delivery unconfirmed (req ${ui.posts()[1]!.requestId.slice(0, 8)})`);
  ui.host.goal = standingGoal({ revision: 9 });
  ui.host.posted = () => ({ ok: true });
  ui.send("\r");
  await ui.sent(3);
  await waitForCondition(() => Object.keys(ui.state().mutations.entries).length === 0);
  assert.deepEqual(ui.posts()[2], ui.posts()[1]);
  assert.deepEqual(ui.posts()[1], { path: `/goals/${GOAL}/steer`, requestId: ui.posts()[1]!.requestId, revision: 4, text: "Keep the API stable" });

  ui.send("Half a direction");
  await ui.shows("Half a direction");
  ui.send(escape);
  ui.send(escape);
  await waitForCondition(() => ui.deep() === undefined);
  await ui.shows("[Enter] Open Goal");
  assert.ok(!ui.screen().includes("Half a direction"), "a direction that was not sent stays with its goal");
});

test("a refused control shows the host's words and leaves the goal as it was", async t => {
  const ui = await openGoal(t);
  await ui.shows("▸ 7 ");
  ui.host.posted = () => { throw Object.assign(new Error("Only a paused goal can resume."), { status: 409 }); };
  ui.send("/resume\r");
  await ui.shows("Only a paused goal can resume.", "● running · r4");
  assert.deepEqual([ui.posts().length, ui.state().mutations.entries], [1, {}]);
});

test("a failed read of the metric values or of the goal is named, and never reads as no values", async t => {
  const failed = () => { throw Object.assign(new Error("Host returned HTTP 503. The host is busy."), { status: 503 }); };
  const ui = await openGoal(t, { metrics: failed });
  await ui.shows("Could not load the metric values: Host returned HTTP 503. The host is busy.", "Metric values: Not loaded.", "▸ 7 ");
  assert.ok(!/No reviewed cycle|No metric values/.test(ui.screen()), ui.screen());
  const none = await openGoal(t, { metrics: () => metrics(0, { series: [] }) });
  await none.shows("No reviewed cycle reported a metric.");

  const odd = await openGoal(t, { view: undefined, goal: { id: GOAL } });
  await odd.shows("[Enter] Open Goal");
  odd.send("\r");
  await odd.shows("Could not load the goal: The host returned no goal.", "GOAL 3f2a9c1e", "Keep the cold start fast");
  assert.ok(!odd.panel().some(line => line.includes("running")), odd.screen());

  const cancelled = await openGoal(t, { view: undefined });
  await cancelled.shows("[Enter] Open Goal");
  cancelled.send("\r");
  await cancelled.shows("● running · r4");
  cancelled.host.posted = () => { cancelled.host.goal = { id: GOAL }; return { status: "cancelled" }; };
  await cancelled.confirm("/cancel");
  await cancelled.shows("Could not load the goal: The host returned no goal.", "Keep the cold start fast");
  assert.ok(!cancelled.panel().some(line => line.includes("running")), `The Board's old state is not the goal's state:\n${cancelled.screen()}`);
});

test("only the owner's recorded outcome says that a goal was achieved", async t => {
  const verdict = /achieved|\bmet\b|passed|within|succe/i;
  const ui = await openGoal(t, { metrics: () => metrics(790) });
  await ui.shows("790 in cycle 7 · bound at most 800 ms", "ready-for-review");
  assert.doesNotMatch(ui.panel().join("\n"), verdict);
  ui.host.goal = standingGoal({ status: "achieved", outcomes: [{ result: "achieved", summary: "The list opens in 790 ms.", evidence: "Read", at: at(-1), revision: 4 }] });
  await ui.shows("achieved · r4", "Recorded outcome: achieved · The list opens in 790 ms.");

  const drawn = (value: number) => {
    const grid = new CellGrid(100, 30, WARM_PAPER_THEME.styles.base), state = createInitialWorkbenchState({ role: "owner", initialDeepView: { kind: "goal", goalId: GOAL } });
    renderGoalView(grid, { x: 0, y: 0, width: 100, height: 30 }, { state, theme: WARM_PAPER_THEME, composer: new ComposerController().getState(), nowMs: Date.now(), inspectorData: { goal: { record: standingGoal(), metrics: metrics(value) } } });
    return Array.from({ length: 3000 }, (_, cell) => grid.getCell(cell % 100, Math.floor(cell / 100))!);
  };
  const inside = drawn(790), outside = drawn(905);
  const style = ({ fg, bg, attrs }: (typeof inside)[number]) => ({ fg, bg, attrs });
  assert.deepEqual(inside.map(style), outside.map(style), "a value inside its bound has no style of its own");
  assert.equal(inside.filter((cell, index) => cell.grapheme !== outside[index]!.grapheme).length, 3, "only the digits differ");
});

test("the goal is read while its view is open, and not after it closed", async t => {
  const ui = await openGoal(t), path = `/goals/${GOAL}`;
  await ui.shows("▸ 7 ");
  await waitForCondition(() => ui.reads(path) >= 2, 5000);
  assert.equal(ui.reads(`${path}/metrics`), 1, "the metric values rest longer than the goal");
  ui.send(escape);
  await waitForCondition(() => ui.deep() === undefined);
  await ui.shows("[Enter] Open Goal");
  const reads = ui.reads(path);
  await new Promise(resolve => setTimeout(resolve, 2600));
  assert.equal(ui.reads(path), reads);
});
