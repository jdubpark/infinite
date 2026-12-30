import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_STATES, MONKEY_COLORS, STATE_LABEL, STATE_MARK, buildSwarm, findUnit, monkeyFur, monkeyPixels } from "@infinite/attention/swarm";
import { cells, colorDepth } from "../packages/host/src/swarm-canvas.js";
import { handleSwarmClientCommand, swarmScreen } from "../packages/host/src/swarm-cli.js";
import { boardFrame, homeFrame, noticeFrame, type SwarmAnswerPanel, type SwarmFrameOptions } from "../packages/host/src/swarm-render.js";
import { swarmBoard, swarmHome } from "../packages/host/src/swarm-view.js";
import { swarmFixture } from "./fixtures/swarm-data";
import {
  BOARD_ANSWER_KEYS, BOARD_KEYS, HOME_ANSWER_KEYS, HOME_KEYS, LEAVE_SCREEN, MISSION_ANSWER_KEYS, MISSION_KEYS, NOW, QUESTION, SENT_WARNING, STALE,
  assertSprite, at, blockOf, boardOf, entriesOf, homeOf, hostApi, override, pixelsOf, sleep, snapshotOf, strip, teamOf, waitUntil, withScreen, withTerminal, withoutPrompt,
} from "./swarm-harness.js";

const WATCH_LEAVE = "\x1b[?25h\x1b[?1049l";
const RLO = String.fromCodePoint(0x202e), ZWSP = String.fromCodePoint(0x200b), ACUTE = String.fromCodePoint(0x301);
const WIDE_GLYPH = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Emoji_Presentation}]$/u;
const JOINING = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const count = (text: string, needle: string) => text.split(needle).length - 1;
const chips = (text: string) => Array.from(text.matchAll(/\[[A-Z]{2} /g)).length;
const folded = (text: string) => Array.from(text.matchAll(/^ *[┣┗]━ [✓■] (\d+) (?:reported|stopped)/gm)).reduce((sum, match) => sum + Number(match[1]), 0);
const terminalListeners = () => [process.stdin.listenerCount("data"), process.stdout.listenerCount("resize"), ...["SIGINT", "SIGTERM", "SIGHUP"].map(signal => process.listenerCount(signal))];
const signalTo = (signal: NodeJS.Signals) => { (process.listeners(signal).at(-1) as (name: string) => void)(signal); };

function cellsOf(line: string): number {
  let width = 0;
  for (const char of strip(line)) {
    const code = char.codePointAt(0)!;
    width += JOINING.test(char) ? 0 : WIDE_GLYPH.test(char) || (code >= 0xff01 && code <= 0xff60) ? 2 : 1;
  }
  return width;
}

test("the home frame seats each active agent and folds reported and stopped agents into one row per state", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "payments").members[1]!.status = "stopped";
  const snapshot = snapshotOf(fixture);
  const lines = homeOf(snapshot, { width: 200 });
  const text = lines.join("\n");
  const { totals } = snapshot.model;
  assert.equal(chips(text), totals.agents - totals.byState.reported - totals.byState.stopped);
  assert.equal(folded(text), totals.byState.reported + totals.byState.stopped);
  for (const state of AGENT_STATES) {
    assert.ok(totals.byState[state] > 0, `the fixture has no ${state} agent`);
    assert.ok(lines[1]!.includes(`${STATE_MARK[state].mark} ${totals.byState[state]} ${STATE_LABEL[state]}`), `${state} count in the header`);
    const seated = state === "reported" || state === "stopped" ? 0 : totals.byState[state];
    assert.equal(Array.from(text.matchAll(new RegExp(`\\[[A-Z]{2} ${STATE_MARK[state].mark} ${STATE_LABEL[state]}\\]`, "g"))).length, seated, `${state} chips`);
  }
  assert.match(lines[0]!, new RegExp(`^Swarm · ${totals.agents} agents · \\d\\d:\\d\\d:\\d\\d$`));
  assert.match(lines[1]!, /^2 waiting on you {3}◆ 1 needs you .* {3}cpu 37% {3}cost \$8\.91\+ \(2 not measured\)$/);
  assert.equal(lines[2], "─".repeat(200));
  assert.match(text, new RegExp([
    "^ {2}┃ payments {2}plan›scout›build›integ›\\[check\\]›review›ship · \\$1\\.22 · branch payments",
    " {2}┣━ \\[PM ○ waiting\\] project-manager 1 ♛ · Opus xhigh · now +\\[IN ● working\\] integrator 4 · Sonnet high · now",
    " {2}┣━ ✓ 1 reported {2}IM",
    " {2}┗━ ■ 1 stopped {2}IM$",
  ].join("\n"), "m"));
  assert.match(text, /^┃ fix-login {2}plan›scout›\(build\)›integ›check›review›ship · needs input · \$0\.81 · branch fix-login$/m);
  assert.match(text, /^┃ Solo sessions · cost not measured$/m);
  assert.ok(homeOf(snapshot).join("\n").includes([
    "┃ search-index  plan›scout›[build]›integ›check›review›ship · $1.70 · branch search-index",
    "┣━ [PM ● working] project-manager 1 ♛ · Opus xhigh · now",
    "┣━ [IM ● working] implementer 2 · Luna high · now",
    "┣━ [IM ◆ needs you] implementer 3 · Sonnet high · now",
    "┣━ [IM ✕ fault] implementer 4 · Flash high · now",
    "┗━ [IM · queued] implementer 5 · Haiku high · now",
    "   ▸ Implementer (implementer 3) is waiting for you in its session.",
    "",
  ].join("\n")));
  assert.doesNotMatch(text, /[▀▄═❦]|q quit|\[a\] answer/);
});

test("color frames draw the shared sprites as half-blocks and blink the needs-you badge", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const lead = (tick: number) => monkeyPixels("orchestrator", monkeyFur(0), "needs-you", tick, "mini");
  assertSprite(homeOf(snapshot, { color: "truecolor" }), 0, 0, lead(0));
  for (const tick of [0, 2]) assertSprite(homeOf(snapshot, { color: "truecolor", animate: true, tick }), 0, 0, lead(tick));
  assert.notDeepEqual(lead(0), lead(2));

  const board = boardOf(snapshot, "search-index", { color: "truecolor" });
  assertSprite(board, 0, 0, monkeyPixels("orchestrator", monkeyFur(0), "working", 0, "mini"));
  const rosterTop = board.findIndex(line => strip(line).startsWith("Roster ·")) + 1;
  assertSprite(board, 5, rosterTop, monkeyPixels("orchestrator", monkeyFur(0), "working", 0, "mini"));
  assertSprite(board, 5 + 47, rosterTop, monkeyPixels("member", monkeyFur(1), "working", 0, "mini"));
  assertSprite(board, 5, rosterTop + 4, monkeyPixels("member", monkeyFur(4), "queued", 0, "mini"));
  const limbs = [0, 1, 2, 3, 4, 5].map(row => pixelsOf(board[rosterTop + row]!).slice(2, 4));
  assert.deepEqual(limbs.map(limb => limb.map(cell => cell.ch).join("")), ["┣━", "┃ ", "┣━", "┃ ", "┗━", "  "]);
  assert.ok(limbs.flat().filter(cell => cell.ch !== " ").every(cell => cell.fg === MONKEY_COLORS.bark[2].join(";")));
});

test("sections that need the owner sort first, and the answer key shows only for a decision the host and the role allow", () => {
  const fixture = withoutPrompt(swarmFixture(NOW));
  const decisionId = teamOf(fixture, "fix-login").decisions[0]!.id;
  const snapshot = snapshotOf(fixture);
  const home = swarmHome(snapshot, NOW);
  assert.deepEqual(home.stops.map(stop => stop.title), ["fix-login", "search-index", "checkout-v2", "api", "payments", "web", "Solo sessions"]);
  assert.deepEqual(home.stops.map(stop => stop.urgency), [0, 1, 2, 2, 2, 2, 2]);
  assert.deepEqual(home.stops.map(stop => stop.open?.kind), ["team", "team", "mission", "team", "team", "team", undefined]);
  assert.deepEqual(home.stops.map(stop => stop.decision?.decisionId), [decisionId, undefined, undefined, undefined, undefined, undefined, undefined]);
  assert.deepEqual([home.stops[0]!.decision!.revision, home.stops[0]!.decision!.options], [1, ["Ship", "Hold"]]);

  const elsewhere = homeOf(snapshot, { interactive: true, selected: home.stops[1]!.key }).map(line => line.trimEnd());
  assert.match(blockOf(elsewhere, "fix-login"), new RegExp(`^ {5}▸ ${QUESTION.replace("?", "\\?")}$`, "m"));
  assert.match(blockOf(elsewhere, "search-index"), /^▌ {4}▸ Fault: Implementer \(implementer 4\)$/m);
  assert.ok(blockOf(elsewhere, "search-index").split("\n").filter(Boolean).every(line => line.startsWith("▌ ")));
  assert.equal(count(elsewhere.join("\n"), "▌"), blockOf(elsewhere, "search-index").split("\n").filter(Boolean).length);
  assert.equal(count(elsewhere.join("\n"), "[a] answer"), 0);
  assert.equal(elsewhere.at(-1), HOME_KEYS);

  const chosen = homeOf(snapshot, { interactive: true, selected: home.stops[0]!.key }).map(line => line.trimEnd());
  assert.match(blockOf(chosen, "fix-login"), new RegExp(`^▌ {4}▸ ${QUESTION.replace("?", "\\?")} {2}\\[a\\] answer$`, "m"));
  assert.equal(count(chosen.join("\n"), "[a] answer"), 1);
  assert.equal(chosen.at(-1), HOME_ANSWER_KEYS);
  assert.equal(homeOf(snapshot, { interactive: true, selected: "solo" }).at(-1), "↑↓ select · q quit");

  const refused = snapshotOf(fixture, { answerable: [] });
  const held = swarmHome(refused, NOW).stops[0]!;
  assert.deepEqual([held.title, held.urgency, held.note, held.decision], ["fix-login", 0, "A decision is waiting for an answer.", undefined]);
  const quiet = homeOf(refused, { interactive: true, selected: held.key });
  assert.equal(count(quiet.join("\n"), "[a] answer"), 0);
  assert.equal(quiet.at(-1), HOME_KEYS);

  fixture.missions[0]!.decisions.push({ id: "decision-m1" });
  teamOf(fixture, "api").decisions.push({ id: "decision-sub", revision: teamOf(fixture, "api").revision });
  const mixed = snapshotOf(fixture);
  const answerable = (role: string) => swarmHome(mixed, NOW, role).stops.filter(stop => stop.decision).map(stop => stop.title).sort();
  assert.deepEqual(answerable("owner"), ["checkout-v2", "fix-login"]);
  assert.deepEqual(answerable("controller"), ["fix-login"]);
  assert.deepEqual(answerable("viewer"), []);
  for (const role of ["controller", "viewer"]) {
    const mission = swarmHome(mixed, NOW, role).stops.find(stop => stop.title === "checkout-v2")!;
    const frame = homeOf(mixed, { interactive: true, selected: mission.key }, role);
    assert.equal(count(frame.join("\n"), "[a] answer"), 0);
    assert.equal(frame.at(-1), MISSION_KEYS);
  }

  const prompted = snapshotOf(swarmFixture(NOW));
  const asking = swarmHome(prompted, NOW).stops.find(stop => stop.title === "search-index")!;
  assert.deepEqual([asking.urgency, asking.note, asking.decision], [0, "Implementer (implementer 3) is waiting for you in its session.", undefined]);
  const waiting = swarmFixture(NOW);
  waiting.missions.push({ ...waiting.missions[0]!, id: "mission-waiting", title: "billing-plan", status: "needs-input", coordinator: undefined, subtasks: [], decisions: [] });
  const notes = (role: string) => ["search-index", "billing-plan"].map(title => swarmHome(snapshotOf(waiting), NOW, role).stops.find(stop => stop.title === title)?.note);
  assert.deepEqual(notes("owner"), ["Implementer (implementer 3) is waiting for you in its session.", "Waiting on you."]);
  for (const role of ["controller", "viewer"]) assert.deepEqual(notes(role), ["Implementer (implementer 3) is waiting for the owner in its session.", "Waiting on the owner."]);
});

test("standing goals and routines are compact rows after the trees", () => {
  const fixture = swarmFixture(NOW);
  const running = teamOf(fixture, "search-index");
  const snapshot = snapshotOf(fixture, {
    goals: [
      { id: "goal-audit", title: "weekly audit", status: "paused", standing: {}, cycles: [{}], nextCycleAt: at(48), reason: "Paused by the owner." },
      { id: "goal-index", title: "nightly index", status: "running", standing: {}, cycles: [{}, {}], activeTeamId: running.id, nextCycleAt: at(3) },
      { id: "goal-finite", title: "one finite goal", status: "running", cycles: [] },
    ],
    routines: [
      { id: "routine-bumps", status: "scheduled", goal: { title: "dependency bumps" }, maxOccurrences: 10, nextRunAt: at(5), occurrences: [{ goalId: "goal-old", startedAt: at(-20), endedAt: at(-19) }] },
      { id: "routine-done", status: "completed", goal: { title: "finished routine" }, maxOccurrences: 1, nextRunAt: at(-5), occurrences: [] },
    ],
  });
  const home = swarmHome(snapshot, NOW);
  assert.equal(home.stops.at(-1)!.key, "standing");
  const lines = homeOf(snapshot);
  assert.deepEqual(lines.slice(lines.indexOf("Standing goals and routines")), [
    "Standing goals and routines",
    "◎ weekly audit  standing · paused · cycle 1 · next in 2d",
    "  ▸ Paused by the owner.",
    "◎ nightly index  standing · cycle 2 · running search-index",
    "↻ dependency bumps  run 1/10 · next in 5h · last ended 19h ago",
  ]);
  assert.match(lines.join("\n"), /^┃ search-index {2}plan›scout›\[build\]›/m);
  assert.equal(lines[lines.indexOf("Standing goals and routines") - 1], "");
});

test("a blocked team outside a mission or goal is a needs-you block with the host's reason", () => {
  const R = "Waiting on a provider permission that only the owner can answer.";
  const waiting = snapshotOf(swarmFixture(NOW)).model.totals.waitingOnPerson;
  const stopsOf = (tree: ReturnType<typeof swarmHome>["trees"][number]) => (tree.kind === "mission" ? [tree.stop, ...tree.branches] : tree.kind === "team" ? [tree.branch] : [tree.stop]);
  const blocked = (patch: object) => {
    const fixture = swarmFixture(NOW);
    const team = Object.assign(teamOf(fixture, "legacy-cleanup"), patch);
    return { fixture, team };
  };

  const { fixture, team } = blocked({ status: "blocked", reason: R });
  const snapshot = snapshotOf(fixture);
  const home = swarmHome(snapshot, NOW);
  const stop = home.stops.find(item => item.key === `team:${team.id}`)!;
  assert.deepEqual([stop.urgency, stop.note], [0, R]);
  const position = home.trees.findIndex(tree => tree.kind === "team" && tree.branch.key === `team:${team.id}`);
  assert.ok(position >= 0);
  home.trees.forEach((tree, index) => {
    if (stopsOf(tree).every(item => item.urgency > 0)) assert.ok(position < index, "the blocked team sorts before every tree that does not need you");
  });
  assert.equal(snapshot.model.totals.waitingOnPerson, waiting + 1);
  const lines = homeOf(snapshot);
  assert.match(lines.find(line => line.includes("legacy-cleanup"))!, /blocked/);
  assert.ok(lines.some(line => line.includes(`▸ ${R}`)));
  assert.ok(lines.some(line => line.includes(`${waiting + 1} waiting on you`)));
  const board = boardFrame(swarmBoard(snapshot, home, team, [], NOW), { width: 100, color: "none", now: NOW });
  assert.ok(board.some(line => line.includes(`▸ ${R}`)));

  const bare = blocked({ status: "blocked", reason: undefined });
  const bareStop = swarmHome(snapshotOf(bare.fixture), NOW).stops.find(item => item.key === `team:${bare.team.id}`)!;
  assert.deepEqual([bareStop.urgency, bareStop.note], [0, "Blocked."]);
  for (const status of ["cancelled", "merged"]) {
    const done = blocked({ status, reason: R });
    assert.equal(swarmHome(snapshotOf(done.fixture), NOW).stops.some(item => item.key === `team:${done.team.id}`), false, status);
  }

  const goaled = blocked({ status: "blocked", reason: R, goal: { id: "goal-cycle", cycle: 3 } });
  const owned = snapshotOf(goaled.fixture, {
    goals: [{ id: "goal-cycle", title: "cycle goal", status: "running", standing: {}, cycles: [{}, {}, {}], activeTeamId: goaled.team.id }],
  });
  assert.equal(swarmHome(owned, NOW).stops.some(item => item.key === `team:${goaled.team.id}`), false);
  assert.equal(owned.model.totals.waitingOnPerson, waiting);
  assert.doesNotMatch(homeOf(owned).find(line => line.includes("cycle goal"))!, /running legacy-cleanup/);

  const mission = swarmFixture(NOW);
  const payments = Object.assign(teamOf(mission, "payments"), { status: "blocked", reason: "Payments sandbox credentials expired." });
  const missionSnapshot = snapshotOf(mission);
  const branch = swarmHome(missionSnapshot, NOW).stops.find(item => item.key === `team:${payments.id}`)!;
  assert.deepEqual([branch.urgency, branch.note], [1, "Payments sandbox credentials expired."]);
  assert.equal(missionSnapshot.model.totals.waitingOnPerson, waiting);
});

test("color follows NO_COLOR, the terminal and COLORTERM, and a plain frame carries no escape codes", () => {
  assert.equal(colorDepth({ COLORTERM: "truecolor" }, true), "truecolor");
  assert.equal(colorDepth({ COLORTERM: "24bit" }, true), "truecolor");
  assert.equal(colorDepth({ TERM: "xterm-256color" }, true), "256");
  assert.equal(colorDepth({ COLORTERM: "truecolor", NO_COLOR: "1" }, true), "none");
  assert.equal(colorDepth({ COLORTERM: "truecolor", TERM: "dumb" }, true), "none");
  assert.equal(colorDepth({ COLORTERM: "truecolor" }, false), "none");
  assert.equal(colorDepth({ COLORTERM: "truecolor", NO_COLOR: "" }, true), "truecolor");

  const snapshot = snapshotOf(swarmFixture(NOW));
  const live: Partial<SwarmFrameOptions> = { interactive: true, animate: true, tick: 3, height: 60, notice: "Update failed: timeout. Showing the last received swarm.", selected: "solo" };
  for (const frame of [homeOf(snapshot, live), boardOf(snapshot, "search-index", live)]) assert.doesNotMatch(frame.join("\n"), /\x1b/);
  for (const draw of [(color: SwarmFrameOptions["color"]) => homeOf(snapshot, { ...live, color }), (color: SwarmFrameOptions["color"]) => boardOf(snapshot, "search-index", { ...live, color })]) {
    const truecolor = draw("truecolor").join("\n"), indexed = draw("256").join("\n");
    assert.match(truecolor, /\x1b\[38;2;\d+;\d+;\d+;48;2;\d+;\d+;\d+m▀/);
    assert.doesNotMatch(truecolor, /[34]8;5;/);
    assert.match(indexed, /\x1b\[38;5;\d+;48;5;\d+m▀/);
    assert.doesNotMatch(indexed, /[34]8;2;/);
    assert.equal(strip(indexed), strip(truecolor));
    assert.match(strip(truecolor), /Update failed: timeout\. Showing the last received swarm\./);
  }
});

test("text from the host and a pasted draft cannot put control codes or direction overrides on the terminal", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "fix-login").title = `fix\x1b[2J-login${RLO}${ZWSP}`;
  const snapshot = snapshotOf(fixture);
  const unsafe = new RegExp(`[\\x00-\\x09\\x0b-\\x1f\\x7f-\\x9f${String.fromCodePoint(0x202a)}-${RLO}${ZWSP}]`);
  const plain = homeOf(snapshot).join("\n");
  assert.match(plain, /^┃ fix \[2J-login {2}plan›/m);
  assert.doesNotMatch(plain, unsafe);
  const team = snapshot.teams.find(item => item.title.startsWith("fix"))!;
  const board = swarmBoard(snapshot, swarmHome(snapshot, NOW), team, [{ ...entriesOf(team)[0]!, summary: `done\x1b]0;x\x07 ${RLO}` }], NOW);
  const answer: SwarmAnswerPanel = { title: `fix\x1b[2J`, question: `Ship\x07 it?${RLO}`, options: [`Yes\x1b[0m`], composer: `typed \x9b2J${RLO} text `, phase: "closed", message: `Gone\x1b[H.` };
  for (const color of ["none", "truecolor"] as const) {
    const options = { width: 100, color, now: NOW, interactive: true, notice: "Update failed: \x1b]0;x\x07.", message: { entryId: "entry-1", lines: ["Output: \x1b[2Jgone"] }, answer };
    for (const lines of [boardFrame(board, options), homeFrame(snapshot, swarmHome(snapshot, NOW), options)]) {
      const text = lines.join("\n");
      assert.match(text, /Gone \[H\./);
      assert.doesNotMatch(color === "none" ? text : text.replace(/\x1b\[[0-9;]*m/g, ""), unsafe);
    }
  }
  assert.deepEqual(noticeFrame(`Update failed: \x1b[2J${RLO}host said no.`, 24), ["Update failed: [2Jhost …"]);
});

test("a narrow or short terminal wraps the roster, clips text and scrolls instead of overflowing", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const answer: SwarmAnswerPanel = {
    title: "fix-login", question: "Should the session cookie keep its current lifetime or move to the shorter one? ".repeat(4),
    options: ["Keep the current lifetime", "Move to the shorter one"], composer: "Keep it for now and revisit after the audit", phase: "editing",
  };
  for (const width of [20, 32, 48, 64, 80, 140]) {
    for (const options of [{}, { interactive: true, animate: true, selected: "solo" }, { interactive: true, color: "truecolor" as const, answer }]) {
      for (const lines of [homeOf(snapshot, { width, ...options }), boardOf(snapshot, "api", { width, ...options })]) {
        for (const line of lines) assert.ok(cellsOf(line) <= width, `width ${width}: ${JSON.stringify(strip(line))} is ${cellsOf(line)} cells`);
      }
    }
    const home = homeOf(snapshot, { width }).join("\n"), roster = boardOf(snapshot, "api", { width }).join("\n");
    assert.equal(chips(home) + folded(home), snapshot.model.totals.agents, `width ${width} keeps every monkey`);
    assert.deepEqual([chips(roster), folded(roster)], [5, 3], `width ${width} keeps the roster`);
  }
  const short = homeOf(snapshot, { width: 80, height: 20, interactive: true, selected: "solo" });
  assert.equal(short.length, 20);
  assert.ok(short.some(line => line.startsWith("▌ ┃ Solo sessions")));
  assert.ok(short.some(line => /↑ \d+ more lines/.test(line)));
  assert.equal(short.at(-1), "↑↓ select · q quit");
  for (const height of [14, 6]) {
    for (const cramped of [homeOf(snapshot, { width: 80, height, interactive: true, answer }), boardOf(snapshot, "fix-login", { width: 80, height, interactive: true, answer })]) {
      assert.equal(cramped.length, height);
      assert.equal(cramped.at(-1), "enter send · esc cancel");
      assert.match(cramped.at(-2)!, /^❯ .*▏$/);
    }
  }
  for (const phase of ["sending", "uncertain", "closed"] as const) {
    const held = boardOf(snapshot, "fix-login", { width: 80, height: 14, interactive: true, answer: { ...answer, phase, message: phase === "closed" ? STALE : undefined } });
    assert.equal(held.at(-1), { sending: "Sending the answer…", uncertain: "enter retry the same answer · esc stop", closed: "esc close" }[phase]);
    assert.equal(held.at(-2), "❯ Keep it for now and revisit after the audit");
    assert.equal(held.includes(STALE), phase === "closed");
  }
});

test("wide characters count as two cells, and no terminal size makes a frame overflow or throw", () => {
  assert.deepEqual(["abc", "✅", "検索", "한글", "ｆｕｌｌ", `e${ACUTE}`, "✅ 検索"].map(cells), [3, 2, 4, 4, 8, 1, 7]);
  const widths = (codes: number[]) => codes.map(code => cells(String.fromCodePoint(code)));
  assert.deepEqual(widths([0x1f7f0, 0x1f6dd, 0x1fae0, 0x1f9ff, 0x1f004, 0x231a, 0x2705, 0x3042, 0xff21]), [2, 2, 2, 2, 2, 2, 2, 2, 2]);
  assert.deepEqual(widths([0x1f321, 0x2764, 0xa9, 0x25cf, 0x265b, 0x2026]), [1, 1, 1, 1, 1, 1]);
  assert.equal(cells(String.fromCodePoint(0x2764, 0xfe0f)), 2);
  const fixture = swarmFixture(NOW);
  const team = teamOf(fixture, "fix-login");
  team.title = "検索インデックス ✅ 로그인";
  team.members[1]!.title = "調査員 ✅";
  const snapshot = snapshotOf(fixture);
  const board = swarmBoard(snapshot, swarmHome(snapshot, NOW), team, [{ ...entriesOf(team)[0]!, summary: "検索は14か所から呼ばれています ✅ 캐시를 우회합니다" }], NOW);
  const answer: SwarmAnswerPanel = { title: team.title, question: "有効期限を短くしますか？ ✅", options: ["はい", "いいえ"], composer: "短くする ✅ 그리고 다시 확인", phase: "editing" };
  assert.match(homeOf(snapshot).join("\n"), /^┃ 検索インデックス ✅ 로그인 {2}plan›/m);
  for (const width of [1, 2, 3, 5, 9, 20, 33, 64, 100]) {
    for (const height of [undefined, 1, 2, 3, 12]) {
      for (const color of ["none", "truecolor"] as const) {
        const options = { width, height, color, now: NOW, interactive: true, animate: true, selected: `team:${team.id}`, notice: "更新に失敗しました ✅", answer: height === 12 ? answer : undefined };
        for (const lines of [homeFrame(snapshot, swarmHome(snapshot, NOW), options), boardFrame(board, { ...options, focus: "member" })]) {
          if (height !== undefined) assert.equal(lines.length, height);
          for (const line of lines) assert.ok(cellsOf(line) <= width, `width ${width}, height ${height}: ${JSON.stringify(strip(line))} is ${cellsOf(line)} cells`);
        }
      }
    }
    for (const line of noticeFrame("ホストから読み込んでいます ✅ 잠시만 기다려 주세요", width)) assert.ok(cellsOf(line) <= width);
  }
});

test("the team board shows the overview, the roster, the posts and the selected message", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const team = snapshot.teams.find(item => item.title === "search-index")!;
  const plain = boardOf(snapshot, "search-index");
  const text = plain.join("\n");
  assert.equal(plain[0], 'Swarm "search-index" · branch infinite/search-index · 3 posts · $1.70');
  assert.equal(plain[1], "stage plan › scout › [build] › integ › check › review › ship");
  assert.equal(plain[2], "▸ Implementer (implementer 3) is waiting for you in its session.");
  assert.match(text, /^Overview · 0 of 4 tasks integrated\n {2}Ship search-index behind a flag\.$/m);
  assert.match(text, /^ {2}● query-api +in progress +implementer 3 needs you$/m);
  assert.ok(text.includes([
    "Roster · 5 members, 1 waiting · on the trunk main",
    "  ┣━ [PM ● working] project-manager 1 ♛ · Opus xhigh · now",
    "  ┣━ [IM ● working] implementer 2 · Luna high · now",
    "  ┣━ [IM ◆ needs you] implementer 3 · Sonnet high · now",
    "  ┣━ [IM ✕ fault] implementer 4 · Flash high · now",
    "  ┗━ [IM · queued] implementer 5 · Haiku high · now",
    "─".repeat(100),
    "Posts · 3 total",
  ].join("\n")));
  assert.match(text, /^Posts · 3 total\n {2}#1 {4}\d\d:\d\d project-manager 1 direction Split the work into index and planner\.\n {2}#2 {4}\d\d:\d\d implementer 2 finding Search is called from 14 sites\.\n> #3 {4}\d\d:\d\d host check npm test passed on revision 1\.$/m);
  assert.match(text, /^Message · #3 host · \d\d:\d\d\n {2}npm test passed on revision 1\.$/m);
  assert.doesNotMatch(text, /q quit|\[a\] answer|▸ Project manager/);

  const detail = { entryId: "entry-1", lines: ["Authority: Agent claim", "Status: passed · exit 0"] };
  const chosen = boardOf(snapshot, "search-index", { interactive: true, post: "entry-1", member: team.members[2]!.memberId, focus: "member", message: detail });
  const picked = chosen.join("\n");
  assert.match(picked, /^> #1 {4}\d\d:\d\d project-manager 1 direction/m);
  assert.match(picked, /^Message · #1 project-manager 1 · \d\d:\d\d\n {2}Authority: Agent claim\n {2}Status: passed · exit 0$/m);
  assert.match(picked, /▸\[IM ◆ needs you\] implementer 3 · /);
  assert.match(picked, /^ {2}▸ Implementer · implementer 3 · needs you · active now · task query-api · Sonnet high$/m);
  assert.equal(chosen.at(-1), BOARD_KEYS);
  assert.equal(count(picked, "[a] answer"), 0);
  const other = boardOf(snapshot, "search-index", { interactive: true, post: "entry-2", message: detail }).join("\n");
  assert.match(other, /^Message · #2 implementer 2 · \d\d:\d\d\n {2}Search is called from 14 sites\.$/m);
  assert.doesNotMatch(other, /Authority: Agent claim/);

  const asking = boardOf(snapshot, "fix-login", { interactive: true });
  assert.match(asking.join("\n"), new RegExp(`^▸ ${QUESTION.replace("?", "\\?")} {2}\\[a\\] answer$`, "m"));
  assert.equal(asking.at(-1), BOARD_ANSWER_KEYS);
  const viewing = boardOf(snapshot, "fix-login", { interactive: true }, "viewer");
  assert.equal(count(viewing.join("\n"), "[a] answer"), 0);
  assert.equal(viewing.at(-1), BOARD_KEYS);

  const scrolled = boardOf(snapshot, "search-index", { interactive: true, height: 16, focus: "post" });
  assert.equal(scrolled.length, 16);
  assert.ok(scrolled.some(line => line.startsWith("> #3")));
  assert.ok(scrolled.some(line => /↑ \d+ more lines/.test(line)));
  assert.equal(scrolled.at(-1), BOARD_KEYS);
});

test("a closed team outside the model's quiet window keeps the label the model gives it inside the window", () => {
  for (const [status, label] of [["merged", "merge reported (agent report)"], ["ready-for-review", "review ready"], ["no-change", "no change"], ["cancelled", "cancelled"]] as const) {
    const recent = swarmFixture(NOW), old = swarmFixture(NOW);
    for (const [fixture, hours] of [[recent, -5], [old, -100]] as const) Object.assign(teamOf(fixture, "rate-limits"), { status, updatedAt: at(hours), lastActivityAt: at(hours) });
    const [inside, outside] = [recent, old].map(fixture => {
      const snapshot = snapshotOf(fixture), team = teamOf(fixture, "rate-limits");
      return { unit: findUnit(snapshot.model, team.id), board: swarmBoard(snapshot, swarmHome(snapshot, NOW), team, [], NOW) };
    });
    assert.equal(inside!.unit?.terminal !== undefined, true);
    assert.equal(outside!.unit, undefined);
    assert.deepEqual([inside!.board.rest, outside!.board.rest, outside!.board.facts], [label, label, []]);
    assert.ok(boardFrame(outside!.board, { width: 100, color: "none", now: NOW }).includes(label));
  }
});

test("without a terminal the command prints one plain frame, and --json prints what it read", async () => {
  const restore = withTerminal(false);
  try {
    const fixture = swarmFixture(Date.now());
    const { api, paths } = hostApi(fixture);
    const out: string[] = [];
    assert.equal(await swarmScreen(api, {}, { write: chunk => out.push(chunk) }), undefined);
    assert.deepEqual([...paths].sort(), ["/goals", "/machine/resources", "/me", "/missions", "/routines", "/sessions", "/teams?view=list"]);
    assert.equal(out.length, 1);
    assert.doesNotMatch(out[0]!, /\x1b|[▀▄]|q quit|\[a\] answer/);
    assert.match(out[0]!, /^Swarm · \d+ agents · \d\d:\d\d:\d\d\n[^─]*cpu 12%/);
    assert.match(out[0]!, /^┃ search-index {2}plan›scout›\[build\]›integ›check›review›ship · \$1\.70 · branch search-index$/m);
    assert.match(out[0]!, /^┣━ \[PM ○ waiting\] project-manager 1 ♛ · Opus xhigh · now\n┣━ \[IM ○ waiting\] implementer 3 · Sonnet high · now\n┗━ ✓ 1 reported {2}SC$/m);

    const encoded: string[] = [];
    await swarmScreen(api, { "--json": true }, { write: chunk => encoded.push(chunk) });
    const printed = JSON.parse(encoded.join(""));
    assert.deepEqual(Object.keys(printed), ["model", "goals", "routines"]);
    assert.equal(printed.model.totals.agents, buildSwarm({ ...fixture, now: fixture.now }).totals.agents);
    assert.deepEqual(printed.goals.map((goal: { id: string }) => goal.id), ["goal-finite"]);

    const team = teamOf(fixture, "fix-login");
    const board: string[] = [];
    paths.length = 0;
    await swarmScreen(api, {}, { teamId: team.id, write: chunk => board.push(chunk) });
    assert.ok([`/teams/${team.id}`, `/teams/${team.id}/entries?limit=100`, `/teams/${team.id}/entries/entry-3`].every(path => paths.includes(path)));
    assert.doesNotMatch(board.join(""), /\x1b|q quit/);
    assert.match(board.join(""), /^Swarm "fix-login" · branch infinite\/fix-login · 3 posts/);
    assert.match(board.join(""), /^Message · #3 host · \d\d:\d\d\n {2}Authority: Host receipt · kind: check · state: active · revision: 1\n {2}Status: passed · exit 0\n {2}Summary: Body of entry-3\.$/m);

    const detail: string[] = [];
    await swarmScreen(api, { "--json": true }, { teamId: team.id, write: chunk => detail.push(chunk) });
    const record = JSON.parse(detail.join(""));
    assert.deepEqual(Object.keys(record), ["team", "entries"]);
    assert.deepEqual([record.team.id, record.entries.length], [team.id, 3]);
  } finally {
    restore();
  }
});

test("the terminal view keeps the last swarm through a failed read, opens a team board and hands a mission off", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  let reads = 0, withdrawn = false;
  const { api, paths } = hostApi(fixture, path => {
    if (path === "/sessions") {
      reads += 1;
      if (reads === 2) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
    }
    if (withdrawn && path === `/teams/${team.id}/entries?limit=100`) return { entries: entriesOf(team).map(entry => (entry.seq === 3 ? { ...entry, state: "withdrawn" } : entry)), cursor: 3, more: false };
    return undefined;
  });
  await withScreen(api, {}, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes("Update failed: Service Unavailable. Showing the last received swarm.") && latest().includes("▌ ┃ fix-login"), "failed read notice over the last swarm");
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && !latest().includes("Update failed"), "recovery on the next read");
    assert.ok(latest().includes(HOME_ANSWER_KEYS));

    press("\x1b[B");
    await waitUntil(() => latest().includes("▌ ┃ search-index") && latest().includes(HOME_KEYS), "fault team selected, with no answer key");
    press("a");
    await waitUntil(() => latest().includes("The selected row has no decision you can answer here."), "fault team refuses an answer");
    assert.ok(!paths.includes(`/teams/${teamOf(fixture, "search-index").id}`));

    press("\x1b[A");
    press("\r");
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("> #3") && latest().includes("state: active") && latest().includes("Status: passed · exit 0"), "team board with the latest post and its message");
    assert.ok(latest().includes("▸ Project manager · project-manager 1 · waiting"));
    assert.ok(latest().includes(BOARD_ANSWER_KEYS));
    withdrawn = true;
    await waitUntil(() => latest().includes("state: withdrawn") && latest().includes("Summary: Body of entry-3.") && /Message · #3 host · \d\d:\d\d · withdrawn/.test(latest()), "a withdrawal shows on the cached body");
    assert.ok(!latest().includes("state: active"));
    assert.equal(count(paths.join("\n"), `/teams/${team.id}/entries/entry-3`), 1);

    press("\x1b[A");
    await waitUntil(() => latest().includes("> #2") && latest().includes("Body of entry-2."), "earlier post selected and its message loaded");
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸ Implementer · implementer 3 · waiting"), "next seated member selected");
    press("\x1b[D\x1b[D");
    await waitUntil(() => latest().includes("▸ Scout · scout 2 · reported"), "member selection wraps to the folded members");

    press("\x1b");
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && latest().includes(HOME_ANSWER_KEYS), "Esc returns to the home screen");
    press("\x1b[B\x1b[B");
    await waitUntil(() => latest().includes("▌ ┃ Mission checkout-v2"), "mission selected");
    press("\r");
    assert.deepEqual(await screen, { kind: "mission", id: fixture.missions[0]!.id, selected: `mission:${fixture.missions[0]!.id}` });
  });
  await withScreen(api, { teamId: team.id }, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("> #3"), "board opened by team ID");
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸ Implementer · implementer 3 · waiting"), "member selected before the log hand-off");
    press("l");
    assert.deepEqual(await screen, { kind: "log", teamId: team.id, member: team.members[2]!.memberId });
  });
  await withScreen(api, { teamId: team.id }, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes("▸ Project manager · project-manager 1 · waiting"), "the first member is highlighted before any selection");
    press("l");
    assert.deepEqual(await screen, { kind: "log", teamId: team.id, member: team.members[0]!.memberId });
  });
});

test("an unconfirmed answer locks the draft, retries with one request ID, and holds navigation in flight", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  const posts: { requestId: string; revision: number; text: string }[] = [];
  let release!: () => void;
  let started!: () => void;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const { api } = hostApi(fixture, async (path, body) => {
    if (path !== `/teams/${team.id}/decisions/${team.decisions[0]!.id}/answer`) return undefined;
    posts.push(body as (typeof posts)[number]);
    if (posts.length !== 2) throw Object.assign(new Error("Temporary outage"), { status: 503 });
    started();
    await new Promise<void>(resolve => { release = resolve; });
    return {};
  });
  const unconfirmed = "Answer not confirmed: Temporary outage. Press Enter to retry the same answer, or Esc to stop.";
  await withScreen(api, { pollIntervalMs: 50 }, async ({ raw, latest, press, screen }) => {
    await waitUntil(() => latest().includes("▌ ┃ fix-login"), "home with the decision team selected");
    press("\r");
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("[a] answer"), "team board with an open decision");
    press("a");
    await waitUntil(() => latest().includes("Answer for fix-login") && latest().includes(QUESTION) && latest().includes("1. Ship"), "answer panel with the question");
    press("\x1b[B");
    await waitUntil(() => latest().includes("Press Esc to cancel the answer before moving."), "selection keys are held while composing");

    press("Ship it");
    press("\r");
    await waitUntil(() => latest().includes(unconfirmed) && latest().includes("enter retry the same answer · esc stop"), "unconfirmed answer notice");
    assert.equal(posts.length, 1);
    for (const keys of [" now", "\x7f", "\x7f", "\x1b[A", "q", "l", "a"]) press(keys);
    await sleep(30);
    assert.ok(latest().includes("❯ Ship it\n") && latest().includes(unconfirmed), "the draft is locked while the result is unknown");

    press("\r");
    await inFlight;
    press("\x1b[B");
    await waitUntil(() => latest().includes("Answer submission is in progress."), "navigation locked while in flight");
    press("\x1b");
    press("\r");
    await sleep(30);
    assert.ok(latest().includes('Swarm "fix-login"') && latest().includes("Sending the answer…"));
    assert.equal(posts.length, 2);
    assert.equal(posts[1]!.requestId, posts[0]!.requestId);
    assert.deepEqual({ revision: posts[1]!.revision, text: posts[1]!.text }, { revision: team.revision, text: "Ship it" });
    release();
    await waitUntil(() => latest().includes("Answer submitted."), "accepted answer");

    press("a");
    press("Hold");
    press("\r");
    await waitUntil(() => latest().includes(unconfirmed), "a second unconfirmed answer");
    assert.notEqual(posts[2]!.requestId, posts[0]!.requestId);
    press("\x1b");
    await waitUntil(() => latest().includes("The answer for fix-login was not confirmed. Check the decision before answering again.") && !latest().includes("Answer for fix-login"), "Esc abandons the unconfirmed answer");
    assert.equal(posts.length, 3);
    press("q");
    assert.equal(await screen, undefined);
    assert.deepEqual(raw.slice(raw.lastIndexOf(LEAVE_SCREEN)), [LEAVE_SCREEN, SENT_WARNING]);
  });
});

test("an answer that was sent and never confirmed is reported on the normal screen after the terminal is restored", async () => {
  for (const [replies, warned] of [[[503, 403], 1], [[503, 409], 1], [[503], 1], [[408], 1], [[403], 0], [[503, 200], 0], [[503, "again", 200], 0]] as const) {
    const statuses = replies.filter(reply => reply !== "again");
    let posts = 0;
    const { api } = hostApi(withoutPrompt(swarmFixture(Date.now())), (_path, body) => {
      if (body === undefined) return undefined;
      const status = statuses[posts++];
      if (status === 200) return {};
      throw Object.assign(new Error(status === 403 ? "Forbidden" : "Refused"), { status });
    });
    await withScreen(api, {}, async ({ raw, latest, press, screen }) => {
      await waitUntil(() => latest().includes(HOME_ANSWER_KEYS), "the selected row offers an answer");
      press("aShip");
      let sent = 0;
      for (const reply of replies) {
        if (reply === "again") { press("\x1b"); press("aHold"); continue; }
        press("\r");
        sent += 1;
        const shown = reply === 200 ? "Answer submitted." : reply === 503 || reply === 408 ? "enter retry the same answer · esc stop" : "esc close";
        await waitUntil(() => posts === sent && latest().includes(shown), `reply ${reply} of ${replies.join(", ")}`);
      }
      if (replies.join() === "503,403") assert.ok(latest().includes("Forbidden. The answer sent earlier was not confirmed. Check the decision before answering again."));
      press("\x1b");
      press("q");
      assert.equal(await screen, undefined);
      const after = raw.slice(raw.lastIndexOf(LEAVE_SCREEN) + 1);
      assert.deepEqual([after, raw.filter(chunk => chunk === SENT_WARNING).length], [Array.from({ length: warned }, () => SENT_WARNING), warned], `replies ${replies.join(", ")}`);
    });
  }
});

test("a failed board read, a removed team and a downgraded key each change what the view offers", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  let role = "owner", boardStatus = 0;
  const posts: string[] = [];
  const { api } = hostApi(fixture, (path, body) => {
    if (body !== undefined && !path.endsWith("/entries/sync")) { posts.push(path); return {}; }
    if (path === "/me") return { role };
    if (path === `/teams/${team.id}` && boardStatus) throw Object.assign(new Error({ 403: "Forbidden", 404: "Team not found" }[boardStatus] ?? "Service Unavailable"), { status: boardStatus });
    return undefined;
  });
  await withScreen(api, {}, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes(HOME_ANSWER_KEYS), "home offers the answer");
    press("\r");
    await waitUntil(() => latest().includes(BOARD_ANSWER_KEYS), "the board offers the answer");
    boardStatus = 503;
    team.decisions[0]!.answer = "Ship";
    await waitUntil(() => latest().includes("Update failed: Service Unavailable. Showing the last received swarm.") && latest().includes(BOARD_KEYS), "the swarm refreshes while the board read fails");
    delete team.decisions[0]!.answer;
    boardStatus = 404;
    await waitUntil(() => latest().includes("This team is not on the host.") && latest().includes(HOME_ANSWER_KEYS), "a removed team closes its board");
    press("aHold");
    press("\r");
    await waitUntil(() => latest().includes(STALE) && latest().includes("❯ Hold\n") && latest().includes("esc close"), "a 404 on the check closes the draft");
    press("\r");
    press("\x1b");
    boardStatus = 503;
    press("aHold");
    press("\r");
    await waitUntil(() => latest().includes("The decision could not be checked: Service Unavailable. Nothing was sent. Press Enter to try again.") && latest().includes("❯ Hold▏"), "a failed check keeps the draft open");
    boardStatus = 403;
    press("\r");
    await waitUntil(() => latest().includes("Forbidden.") && latest().includes("❯ Hold\n") && latest().includes("esc close"), "a 403 on the check closes the draft");
    press("\x1b");
    press("aHold");
    await waitUntil(() => latest().includes("❯ Hold▏"), "a new draft");
    role = "viewer";
    await waitUntil(() => latest().includes("This key can no longer answer the decision.") && latest().includes("esc close"), "a downgraded key closes the draft");
    press("\x1b");
    await waitUntil(() => latest().includes(HOME_KEYS) && !latest().includes("[a] answer"), "a viewer is offered no answer");
    press("a");
    await waitUntil(() => latest().includes("The selected row has no decision you can answer here."), "a viewer cannot start an answer");
    assert.deepEqual(posts, []);
    press("q");
    assert.equal(await screen, undefined);
  });
});

test("a post older than the revalidated tail takes its state from the detail read", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  const heads = Array.from({ length: 130 }, (_, index) => ({ ...entriesOf(team)[1]!, entryId: `entry-${index + 1}`, seq: index + 1, summary: `Finding ${index + 1}.` }));
  const withdrawn = new Set<string>();
  const current = (head: (typeof heads)[number]) => (withdrawn.has(head.entryId) ? { ...head, state: "withdrawn" as const } : head);
  const { api, paths } = hostApi(fixture, path => {
    const base = `/teams/${team.id}/entries`;
    if (!path.startsWith(base)) return undefined;
    const rest = path.slice(base.length);
    if (!rest.startsWith("?")) {
      const head = heads.find(item => rest === `/${item.entryId}`);
      return head && { head: current(head), body: { summary: `Body of ${head.entryId}.` } };
    }
    const since = Number(new URLSearchParams(rest.slice(1)).get("since") ?? 0);
    const page = heads.filter(head => head.seq > since).slice(0, 100).map(current);
    const cursor = page.at(-1)?.seq ?? since;
    return { entries: page, cursor, more: cursor < heads.length };
  });
  await withScreen(api, { teamId: team.id }, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes("> #130 ") && latest().includes("Body of entry-130."), "a board with 130 posts");
    press("\x1b[A".repeat(125));
    await waitUntil(() => latest().includes("> #5 ") && latest().includes("Body of entry-5.") && latest().includes("state: active"), "an old post");
    withdrawn.add("entry-5");
    await waitUntil(() => latest().includes("state: withdrawn") && /Message · #5 scout 2 · \d\d:\d\d · withdrawn/.test(latest()), "a later withdrawal of the shown old post");
    withdrawn.add("entry-9");
    press("\x1b[B".repeat(4));
    await waitUntil(() => latest().includes("> #9 ") && /Message · #9 scout 2 · \d\d:\d\d · withdrawn/.test(latest()), "a withdrawn old post on its first read");
    press("\x1b[A".repeat(4));
    await waitUntil(() => latest().includes("> #5 ") && /#5 +\d\d:\d\d scout 2 finding \(withdrawn\)/.test(latest()), "the merged state stays in the post list");
    assert.equal(paths.filter(path => path.endsWith("/entries/entry-130")).length, 1);
    press("q");
    assert.equal(await screen, undefined);
  });
});

test("a decision resolved elsewhere while the owner types keeps the draft and takes no key except Esc", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  const posts: string[] = [];
  const { api, paths } = hostApi(fixture, (path, body) => {
    if (body === undefined) return undefined;
    posts.push(path);
    return {};
  });
  await withScreen(api, {}, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && latest().includes(HOME_ANSWER_KEYS), "home with the decision team selected");
    press("a");
    press("Hold un");
    await waitUntil(() => latest().includes("❯ Hold un▏"), "draft in progress");
    team.decisions[0]!.answer = "Ship";
    await waitUntil(() => latest().includes(STALE) && latest().includes("esc close"), "stale notice after the next read");
    for (const keys of ["til Friday", "a", "\r", "\x1b[B", "l", "q", "\x7f"]) press(keys);
    await sleep(60);
    assert.ok(latest().includes(STALE) && latest().includes("❯ Hold un\n") && latest().includes("Answer for fix-login"), "the draft stays and no key leaves the panel");
    assert.deepEqual(posts, []);
    assert.ok(!paths.includes(`/teams/${team.id}`));
    press("\x1b");
    await waitUntil(() => !latest().includes("Answer for fix-login") && latest().includes(HOME_KEYS), "Esc closes the stale draft");
    press("q");
    assert.equal(await screen, undefined);
  });
});

test("keys typed with `a` reach the draft, and Ctrl+C before the answer is posted sends nothing", async () => {
  for (const [owner, posted] of [["team", false], ["mission", false], ["team", true], ["mission", true]] as const) {
    const fixture = withoutPrompt(swarmFixture(Date.now()));
    const team = teamOf(fixture, "fix-login"), mission = fixture.missions[0]!;
    const decisionId = team.decisions[0]!.id;
    if (owner === "mission") {
      team.decisions.length = 0;
      mission.decisions.push({ id: "decision-m1" });
    }
    const [selected, title, checkPath, answerPath] = owner === "mission"
      ? [`mission:${mission.id}`, "checkout-v2", `/missions/${mission.id}`, `/missions/${mission.id}/answer/decision-m1`]
      : [`team:${team.id}`, "fix-login", `/teams/${team.id}`, `/teams/${team.id}/decisions/${decisionId}/answer`];
    const posts: unknown[] = [];
    let release = () => {};
    let reached!: () => void;
    const held = new Promise<void>(resolve => { reached = resolve; });
    const hold = async () => { reached(); await new Promise<void>(resolve => { release = resolve; }); };
    const { api, signals } = hostApi(fixture, async (path, body) => {
      if (body !== undefined) {
        posts.push([path, (body as { text: string }).text]);
        if (posted) await hold();
        return {};
      }
      if (path === checkPath && !posted) await hold();
      return undefined;
    });
    await withScreen(api, { selected }, async ({ raw, latest, press, screen }) => {
      await waitUntil(() => latest().includes(owner === "mission" ? MISSION_ANSWER_KEYS : HOME_ANSWER_KEYS), `${owner}: the selected row offers an answer`);
      press("ado not");
      press(" deploy");
      await waitUntil(() => latest().includes("❯ do not deploy▏"), `${owner}: every key after a is in the draft`);
      press("\r");
      await held;
      press("\x03");
      assert.equal(await screen, undefined);
      if (!posted) assert.equal(signals.get(checkPath)?.aborted, true, `${owner}: the check carries the screen's abort signal`);
      release();
      await sleep(40);
      const warned = raw.join("").includes(`The answer for ${title} was sent but not confirmed. Check the decision before answering again.`);
      assert.deepEqual([posts, warned], posted ? [[[answerPath, "do not deploy"]], true] : [[], false], `${owner}, posted ${posted}`);
      assert.equal(raw.filter(chunk => chunk === LEAVE_SCREEN).length, 1);
    });
  }
});

test("the terminal is restored when setup or a repaint fails, and a tiny terminal does not fail", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const { api } = hostApi(fixture);
  const listeners = terminalListeners, before = listeners();

  const restore = withTerminal(true);
  const rawCalls: boolean[] = [];
  override(process.stdin, "setRawMode", (on: boolean) => { rawCalls.push(on); if (on) throw new Error("raw mode refused"); return process.stdin; });
  const out: string[] = [];
  try {
    await assert.rejects(swarmScreen(api, {}, { write: chunk => out.push(chunk) }), /raw mode refused/);
    assert.deepEqual([out.at(-1), rawCalls, listeners()], [LEAVE_SCREEN, [true], before]);
  } finally {
    restore();
  }

  const restoreTiny = withTerminal(true);
  const rawModes: boolean[] = [];
  override(process.stdin, "setRawMode", (on: boolean) => { rawModes.push(on); return process.stdin; });
  const written: string[] = [];
  let broken = false;
  const screen = swarmScreen(api, {}, { pollIntervalMs: 15, write: chunk => {
    if (broken && chunk.startsWith("\x1b[H")) throw new Error("write failed");
    written.push(chunk);
  } });
  screen.catch(() => {});
  try {
    await waitUntil(() => written.some(chunk => strip(chunk).includes("▌ ┃ fix-login")), "first frame");
    for (const [columns, rows] of [[1, 1], [2, 2], [3, 1], [1, 40]]) {
      Object.assign(process.stdout, { columns, rows });
      const from = written.length;
      process.stdout.emit("resize");
      const frame = strip(written.slice(from).join("")).split("\n");
      assert.ok(frame.length <= rows! && frame.every(line => cellsOf(line) <= columns!), `${columns}x${rows} frame fits`);
    }
    Object.assign(process.stdout, { columns: 120, rows: 80 });
    process.stdout.emit("resize");
    assert.ok(strip(written.at(-1)!).includes("▌ ┃ fix-login"));
    broken = true;
    process.stdout.emit("resize");
    await assert.rejects(screen, /write failed/);
    assert.deepEqual([written.at(-1), rawModes, listeners()], [LEAVE_SCREEN, [true, false], before]);
  } finally {
    process.stdin.emit("data", "\x03");
    await screen.catch(() => {});
    restoreTiny();
  }
});

test("`l` opens the selected member's log in team watch and returns to the board with that member", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login"), scout = team.members[1]!;
  const { api, paths } = hostApi(fixture, path => {
    if (path === `/sessions/${scout.sessionId}`) return { screen: "scout terminal screen", seq: 3 };
    if (path.startsWith(`/sessions/${scout.sessionId}/events?`)) return { events: [] };
    return undefined;
  });
  const frames: string[] = [];
  const latest = () => frames.at(-1) ?? "";
  const press = (keys: string) => { process.stdin.emit("data", keys); };
  const restore = withTerminal(true);
  const done = handleSwarmClientCommand([team.id], {}, api, { pollIntervalMs: 15, write: chunk => { if (strip(chunk).trim()) frames.push(strip(chunk)); } });
  done.catch(() => {});
  try {
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("> #3"), "board opened by team ID");
    press("\x1b[C\x1b[C");
    await waitUntil(() => latest().includes("▸ Scout · scout 2 · reported"), "member selected");
    press("l");
    await waitUntil(() => latest().includes("review logs · agent") && latest().includes("scout terminal screen"), "team watch shows the selected member's log");
    assert.ok(latest().includes("SCOUT · reported · scout 2"));
    assert.deepEqual([...new Set(paths.filter(path => /^\/sessions\/[^/]+$/.test(path)))], [`/sessions/${scout.sessionId}`]);
    press("q");
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("▸ Scout · scout 2 · reported"), "back on the board with the member kept");
    press("q");
    assert.equal(await done, true);
    await assert.rejects(handleSwarmClientCommand(["one", "two"], {}, api), /Usage: infinite swarm \[TEAM_ID\] \[--json\]/);
  } finally {
    press("\x03");
    await sleep(20);
    press("\x03");
    await done.catch(() => {});
    restore();
  }
});

test("both views restore the terminal on a signal or a failed setup, and at once on a second signal", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login"), lead = team.members[0]!;
  let hang = false, held = false, release = () => {};
  const park = (path: string) => new Promise<boolean>(resolve => {
    const timer = setTimeout(() => release(), 3000);
    [held, release] = [true, () => { clearTimeout(timer); resolve(Boolean(host.signals.get(path)?.aborted)); }];
  });
  const host = hostApi(fixture, async (path, body) => {
    if (body !== undefined) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
    if (hang && (path === "/sessions" || path === `/teams/${team.id}`) && await park(path)) throw new Error("This operation was aborted");
    if (path === `/sessions/${lead.sessionId}`) return { screen: "lead terminal screen", seq: 3 };
    return path.startsWith(`/sessions/${lead.sessionId}/events?`) ? { events: [] } : undefined;
  });
  const hung = async () => { held = false; hang = true; await waitUntil(() => held, "a read that does not end"); };
  const freed = () => { hang = false; release(); };
  const before = terminalListeners();
  for (const [signal, again] of [["SIGTERM"], ["SIGHUP"], ["SIGINT"], ["SIGTERM", "SIGINT"]] as const) {
    const raised: string[] = [];
    let out: string[] = [];
    await withScreen(host.api, { raise: name => { raised.push(`${name} after ${JSON.stringify(out.at(-1))}`); } }, async ({ raw, latest, press, screen }) => {
      out = raw;
      const ended = (name: string) => (name === "SIGINT" && !again ? [] : [`${name} after ${JSON.stringify(SENT_WARNING)}`]);
      const restored = (name: string) => assert.deepEqual([raw.slice(raw.indexOf(LEAVE_SCREEN)), raised, terminalListeners()], [[LEAVE_SCREEN, SENT_WARNING], ended(name), before], `${signal}, then ${again}`);
      await waitUntil(() => latest().includes(HOME_ANSWER_KEYS), "home");
      press("aShip");
      press("\r");
      await waitUntil(() => latest().includes("enter retry the same answer · esc stop"), "an unconfirmed answer");
      assert.deepEqual(terminalListeners(), before.map(count => count + 1));
      if (again) await hung();
      signalTo(signal);
      if (again) await sleep(30);
      if (again) assert.deepEqual([raw.includes(LEAVE_SCREEN), raised], [false, []], "the first signal waits for the read");
      if (again) { signalTo(again); restored(again); freed(); }
      assert.equal(await screen, undefined);
      restored(again ?? signal);
    });
  }
  for (const fault of ["raw mode", "SIGTERM", "SIGTERM twice"] as const) {
    const out: string[] = [], raised: string[] = [];
    const restore = withTerminal(true);
    let raws = 0;
    if (fault === "raw mode") override(process.stdin, "setRawMode", (on: boolean) => { if (on && ++raws === 2) throw new Error("raw mode refused"); return process.stdin; });
    const done = handleSwarmClientCommand([team.id], {}, host.api, { pollIntervalMs: 15, write: chunk => { out.push(chunk); }, raise: name => { raised.push(name); } });
    done.catch(() => {});
    const leaves = () => out.filter(chunk => chunk === WATCH_LEAVE).length;
    const restored = () => assert.deepEqual([out.at(-1), leaves(), raised, terminalListeners()], [WATCH_LEAVE, 1, fault === "raw mode" ? [] : ["SIGTERM"], before], fault);
    try {
      await waitUntil(() => out.some(chunk => strip(chunk).includes('Swarm "fix-login"')), "the board");
      process.stdin.emit("data", "l");
      if (fault === "raw mode") await assert.rejects(done, /raw mode refused/);
      else {
        await waitUntil(() => out.some(chunk => strip(chunk).includes("lead terminal screen")), "the highlighted member's log");
        if (fault === "SIGTERM twice") { await hung(); signalTo("SIGTERM"); await sleep(30); }
        assert.deepEqual([out.includes(WATCH_LEAVE), raised], [false, []], "nothing is restored before the last signal");
        signalTo("SIGTERM");
        if (fault === "SIGTERM twice") { restored(); freed(); }
        assert.equal(await Promise.race([done, sleep(2000)]), true);
      }
      restored();
    } finally {
      freed();
      process.stdin.emit("data", "\x03");
      await done.catch(() => {});
      restore();
    }
  }
});
