import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_STATES, MONKEY_COLORS, STATE_LABEL, STATE_MARK, buildSwarm, findUnit, monkeyFur, monkeyPixels, type PixelGrid } from "@infinite/attention/swarm";
import { cells, colorDepth } from "../packages/host/src/swarm-canvas.js";
import { handleSwarmClientCommand, swarmScreen, type SwarmHandoff, type SwarmRuntime } from "../packages/host/src/swarm-cli.js";
import { boardFrame, homeFrame, noticeFrame, type BoardFrameOptions, type SwarmAnswerPanel, type SwarmFrameOptions } from "../packages/host/src/swarm-render.js";
import { swarmBoard, swarmHome, type BoardEntry, type SwarmAnswerable, type SwarmSnapshot, type SwarmTeamRecord } from "../packages/host/src/swarm-view.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/web-swarm-data";

const NOW = Date.parse("2026-11-13T14:00:00.000Z");
const HOME_KEYS = "↑↓ select · enter open · q quit";
const HOME_ANSWER_KEYS = "↑↓ select · enter open · a answer · q quit";
const BOARD_KEYS = "↑↓ post · ←→ member · l member log · esc back · q quit";
const BOARD_ANSWER_KEYS = "↑↓ post · ←→ member · a answer · l member log · esc back · q quit";
const LEAVE_SCREEN = "\x1b[?25h\x1b[?1049l\x1b[?2004l";
const WATCH_LEAVE = "\x1b[?25h\x1b[?1049l";
const STALE = "This decision was answered or changed elsewhere.";
const SENT_WARNING = "The answer for fix-login was sent but not confirmed. Check the decision before answering again.\n";
const QUESTION = "Ship the cookie fix?";
const RLO = String.fromCodePoint(0x202e), ZWSP = String.fromCodePoint(0x200b), ACUTE = String.fromCodePoint(0x301);
const WIDE_GLYPH = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Emoji_Presentation}]$/u;
const JOINING = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
const count = (text: string, needle: string) => text.split(needle).length - 1;
const chips = (text: string) => Array.from(text.matchAll(/\[[A-Z]{2} /g)).length;
const teamOf = (fixture: SwarmFixture, title: string) => fixture.teams.find(team => team.title === title) as SwarmTeamRecord;
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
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

function branched(fixture: SwarmFixture): SwarmFixture {
  for (const team of fixture.teams) Object.assign(team, { branch: `infinite/${team.title}`, objective: `Ship ${team.title} behind a flag.`, delivery: { baseBranch: "main" } });
  return fixture;
}

function withoutPrompt(fixture: SwarmFixture): SwarmFixture {
  const asking = teamOf(fixture, "search-index").members[2]!;
  const session = fixture.sessions.find(item => item.id === asking.sessionId)!;
  session.attention = { ...session.attention!, state: "working", prompt: undefined };
  return fixture;
}

function queueOf(fixture: SwarmFixture): SwarmAnswerable[] {
  return [
    ...fixture.teams.filter(team => !team.missionId).flatMap(team => team.decisions.filter(item => !item.answer && item.revision === team.revision).map(item => (
      { kind: "team", origin: { id: team.id }, revision: team.revision, decision: { id: item.id, question: QUESTION, options: ["Ship", "Hold"] } }))),
    ...fixture.missions.flatMap(mission => mission.decisions.filter(item => !item.answer).map(item => (
      { kind: "mission", origin: { id: mission.id }, revision: 4, decision: { id: item.id, question: "Proceed with the migration?", options: ["Proceed", "Wait"] } }))),
  ];
}

function snapshotOf(fixture: SwarmFixture, extra: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  const { sessions, teams, missions, now } = branched(fixture);
  return { model: buildSwarm({ sessions, teams, missions, now }), teams, missions, goals: [], routines: [], cpuPercent: 37.2, answerable: queueOf(fixture), ...extra };
}

function homeOf(snapshot: SwarmSnapshot, options: Partial<SwarmFrameOptions> = {}, role = "owner"): string[] {
  return homeFrame(snapshot, swarmHome(snapshot, NOW, role), { width: 100, color: "none", now: NOW, ...options });
}

function entriesOf(team: SwarmTeamRecord): (BoardEntry & { authority: string; revision: number })[] {
  const shared = { revision: 1, state: "active" as const };
  return [
    { ...shared, entryId: "entry-1", seq: 1, at: at(-1), kind: "direction", author: "member", authority: "claim", authorMemberId: team.members[0]!.memberId, summary: "Split the work into index and planner." },
    { ...shared, entryId: "entry-2", seq: 2, at: at(-0.5), kind: "finding", author: "member", authority: "claim", authorMemberId: team.members[1]!.memberId, summary: "Search is called from 14 sites." },
    { ...shared, entryId: "entry-3", seq: 3, at: at(-0.1), kind: "check", author: "host", authority: "receipt", summary: "npm test passed on revision 1." },
  ];
}

function boardOf(snapshot: SwarmSnapshot, title: string, options: Partial<BoardFrameOptions> = {}, role = "owner"): string[] {
  const team = snapshot.teams.find(item => item.title === title)!;
  const board = swarmBoard(snapshot, swarmHome(snapshot, NOW, role), team, entriesOf(team), NOW, role);
  return boardFrame(board, { width: 100, color: "none", now: NOW, ...options });
}

function blockOf(lines: string[], title: string): string {
  const rule = "─".repeat(8);
  const sections = lines.join("\n").split(new RegExp(`^.*${rule}.*$`, "m"));
  const found = sections.find(section => section.includes(title));
  assert.ok(found, `no section for ${title}`);
  return found;
}

type Pixel = { ch: string; fg?: string; bg?: string };
function pixelsOf(line: string): Pixel[] {
  const out: Pixel[] = [];
  let fg: string | undefined, bg: string | undefined;
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    if (!part.startsWith("\x1b[")) { for (const ch of part) out.push({ ch, fg, bg }); continue; }
    fg = /(?:^|;)38;2;(\d+;\d+;\d+)/.exec(part.slice(2, -1))?.[1];
    bg = /(?:^|;)48;2;(\d+;\d+;\d+)/.exec(part.slice(2, -1))?.[1];
  }
  return out;
}

function assertSprite(lines: string[], x: number, y: number, grid: PixelGrid): void {
  for (let top = 0; top < grid.length; top += 2) {
    const row = pixelsOf(lines[y + top / 2]!);
    grid[top]!.forEach((above, column) => {
      const below = grid[top + 1]?.[column] ?? null;
      const want: Pixel = above && below ? { ch: "▀", fg: above.join(";"), bg: below.join(";") }
        : above ? { ch: "▀", fg: above.join(";"), bg: undefined } : below ? { ch: "▄", fg: below.join(";"), bg: undefined } : { ch: " ", fg: undefined, bg: undefined };
      const got = row[x + column] ?? { ch: " " };
      assert.deepEqual({ ch: got.ch, fg: got.fg, bg: got.bg }, want, `pixel ${column},${top}`);
    });
  }
}

test("the home frame seats one monkey per agent with the mark and word of its state", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "payments").members[1]!.status = "stopped";
  const snapshot = snapshotOf(fixture);
  const lines = homeOf(snapshot);
  const text = lines.join("\n");
  const { totals } = snapshot.model;
  assert.equal(chips(text), totals.agents);
  for (const state of AGENT_STATES) {
    assert.ok(totals.byState[state] > 0, `the fixture has no ${state} agent`);
    assert.ok(lines.slice(0, 4).join("\n").includes(`${STATE_MARK[state].mark} ${totals.byState[state]} ${STATE_LABEL[state]}`), `${state} count in the header`);
    assert.equal(Array.from(text.matchAll(new RegExp(`\\[[A-Z]{2} ${STATE_MARK[state].mark} ${STATE_LABEL[state]}\\]`, "g"))).length, totals.byState[state], `${state} chips`);
  }
  assert.match(lines[0]!, new RegExp(`^Swarm · ${totals.agents} agents · \\d\\d:\\d\\d:\\d\\d$`));
  assert.match(lines[1]!, /cpu 37% {3}cost \$8\.91\+ \(2 not measured\)/);
  assert.match(text, /^ {2}payments · branch infinite\/payments · \$1\.22\n {2}stage plan › scout › build › integ › \[check\] › review › ship$/m);
  assert.match(text, /^fix-login · branch infinite\/fix-login · needs input · \$0\.81\nstage plan › scout › \(build\) › integ › check › review › ship$/m);
  assert.match(text, /^Solo sessions · cost not measured$/m);
  assert.ok(text.includes([
    "search-index · branch infinite/search-index · $1.70",
    "stage plan › scout › [build] › integ › check › review › ship",
    "[PM ● working] project-manager 1 ♛   [IM ● working] implementer 2   [IM ◆ needs you] implementer 3",
    "[IM ✕ fault] implementer 4   [IM · queued] implementer 5",
    "▸ Implementer (implementer 3) is waiting for you in its session.",
  ].join("\n")));
  assert.doesNotMatch(text, /[▀▄═]|q quit|\[a\] answer/);
});

test("color frames draw the shared sprites as half-blocks and blink the needs-you badge", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const still = homeOf(snapshot, { color: "truecolor" });
  assertSprite(still, 1, 0, monkeyPixels("orchestrator", monkeyFur(0), "needs-you", 0));
  for (const tick of [0, 2]) {
    assertSprite(homeOf(snapshot, { color: "truecolor", animate: true, tick }), 1, 0, monkeyPixels("orchestrator", monkeyFur(0), "needs-you", tick));
  }
  assert.notDeepEqual(monkeyPixels("orchestrator", monkeyFur(0), "needs-you", 0), monkeyPixels("orchestrator", monkeyFur(0), "needs-you", 2));

  const board = boardOf(snapshot, "search-index", { color: "truecolor" });
  assertSprite(board, 1, 0, monkeyPixels("orchestrator", monkeyFur(0), "working", 0));
  const rosterTop = board.findIndex(line => strip(line).startsWith("Roster ·")) + 1;
  assertSprite(board, 2, rosterTop, monkeyPixels("orchestrator", monkeyFur(0), "working", 0));
  assertSprite(board, 2 + 17 + 1 + 19 + 3, rosterTop + 1, monkeyPixels("member", monkeyFur(1), "working", 0));
  const bark = pixelsOf(board[rosterTop + 6]!).slice(2, 12);
  assert.deepEqual(bark.map(cell => cell.ch), Array.from({ length: 10 }, () => "▀"));
  assert.ok(bark.every(cell => MONKEY_COLORS.bark.some(wood => wood.join(";") === cell.bg)));
  assert.equal(bark[5]!.fg, MONKEY_COLORS.leaf[5 % 3]!.join(";"));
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
  assert.match(blockOf(elsewhere, "fix-login"), new RegExp(`^ {2}▸ ${QUESTION.replace("?", "\\?")}$`, "m"));
  assert.match(blockOf(elsewhere, "search-index"), /^▌ ▸ Fault: Implementer \(implementer 4\)$/m);
  assert.ok(blockOf(elsewhere, "search-index").split("\n").filter(Boolean).every(line => line.startsWith("▌ ")));
  assert.equal(count(elsewhere.join("\n"), "▌"), blockOf(elsewhere, "search-index").split("\n").filter(Boolean).length);
  assert.equal(count(elsewhere.join("\n"), "[a] answer"), 0);
  assert.equal(elsewhere.at(-1), HOME_KEYS);

  const chosen = homeOf(snapshot, { interactive: true, selected: home.stops[0]!.key }).map(line => line.trimEnd());
  assert.match(blockOf(chosen, "fix-login"), new RegExp(`^▌ ▸ ${QUESTION.replace("?", "\\?")} {2}\\[a\\] answer$`, "m"));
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
    assert.equal(frame.at(-1), HOME_KEYS);
  }

  const prompted = snapshotOf(swarmFixture(NOW));
  const asking = swarmHome(prompted, NOW).stops.find(stop => stop.title === "search-index")!;
  assert.deepEqual([asking.urgency, asking.note, asking.decision], [0, "Implementer (implementer 3) is waiting for you in its session.", undefined]);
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
  assert.match(lines.join("\n"), /^search-index · branch infinite\/search-index/m);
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
  assert.match(plain, /^fix \[2J-login · branch /m);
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
    assert.equal(chips(homeOf(snapshot, { width }).join("\n")), snapshot.model.totals.agents, `width ${width} keeps every monkey`);
    assert.equal(chips(boardOf(snapshot, "api", { width }).join("\n")), 8, `width ${width} keeps the roster`);
  }
  const short = homeOf(snapshot, { width: 80, height: 20, interactive: true, selected: "solo" });
  assert.equal(short.length, 20);
  assert.ok(short.some(line => line.startsWith("▌ Solo sessions")));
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
  assert.match(homeOf(snapshot).join("\n"), /^検索インデックス ✅ 로그인 · branch /m);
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
    "  [PM ● working] project-manager 1 ♛   [IM ● working] implementer 2   [IM ◆ needs you] implementer 3",
    "  [IM ✕ fault] implementer 4   [IM · queued] implementer 5",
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
  assert.match(picked, /\[IM ◆ needs you\]▸implementer 3/);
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
    assert.deepEqual([inside!.board.facts.at(-1), outside!.board.facts], [label, [label]]);
    assert.ok(boardFrame(outside!.board, { width: 100, color: "none", now: NOW }).includes(label));
  }
});

function override(target: object, key: string, value: unknown): () => void {
  const saved = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (saved) Object.defineProperty(target, key, saved);
    else delete (target as Record<string, unknown>)[key];
  };
}

function withTerminal(tty: boolean): () => void {
  const { stdin, stdout } = process;
  const restorers = [
    override(stdout, "isTTY", tty), override(stdout, "columns", 120), override(stdout, "rows", 80), override(stdin, "isTTY", tty),
    override(stdin, "setRawMode", () => stdin), override(stdin, "setEncoding", () => stdin), override(stdin, "resume", () => stdin), override(stdin, "pause", () => stdin),
  ];
  return () => { for (const restore of restorers.reverse()) restore(); };
}

async function waitUntil(check: () => boolean, description: string, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function hostApi(fixture: SwarmFixture, route: (path: string, body: unknown) => unknown = () => undefined) {
  branched(fixture);
  const paths: string[] = [];
  const signals = new Map<string, AbortSignal | undefined>();
  const json = async (path: string, body?: unknown, signal?: AbortSignal) => {
    paths.push(path);
    signals.set(path, signal);
    const custom = await route(path, body);
    if (custom !== undefined) return custom;
    if (path === "/me") return { role: "owner" };
    if (path === "/sessions") return { sessions: fixture.sessions };
    if (path === "/teams?view=list") return { teams: fixture.teams };
    if (path === "/missions") return { missions: fixture.missions };
    if (path === "/decision-queue") return { decisions: queueOf(fixture) };
    if (path === "/goals") return { goals: [{ id: "goal-finite", title: "one finite goal", status: "running", cycles: [] }] };
    if (path === "/routines") return { routines: [] };
    if (path === "/machine/resources") return { cpu: { usagePercent: 12 } };
    const mission = fixture.missions.find(item => path === `/missions/${item.id}`);
    if (mission) return { ...mission, revision: 4 };
    const [, teamId, rest] = /^\/teams\/([^/?]+)(.*)$/.exec(path) ?? [];
    const team = fixture.teams.find(item => item.id === teamId) as SwarmTeamRecord | undefined;
    if (team && rest === "") return team;
    if (team && rest?.startsWith("/entries?")) {
      const since = Number(new URLSearchParams(rest.slice(9)).get("since") ?? 0);
      return { entries: entriesOf(team).filter(entry => entry.seq > since), cursor: 3, more: false };
    }
    const head = team && entriesOf(team).find(entry => rest === `/entries/${entry.entryId}`);
    if (head) return { head, body: { status: "passed", exitCode: 0, summary: `Body of ${head.entryId}.` } };
    throw new Error(`Unexpected path: ${path}`);
  };
  return { api: { json } as never, paths, signals };
}

type Screen = { raw: string[]; latest: () => string; press: (keys: string) => void; screen: Promise<SwarmHandoff | undefined> };
async function withScreen(api: never, runtime: SwarmRuntime, run: (io: Screen) => Promise<void>): Promise<void> {
  const raw: string[] = [], frames: string[] = [];
  const press = (keys: string) => { process.stdin.emit("data", keys); };
  const restore = withTerminal(true);
  const screen = swarmScreen(api, {}, { pollIntervalMs: 15, ...runtime, write: chunk => { raw.push(chunk); if (strip(chunk)) frames.push(strip(chunk)); } });
  screen.catch(() => {});
  try {
    await run({ raw, latest: () => frames.at(-1) ?? "", press, screen });
  } finally {
    press("\x03");
    await screen.catch(() => {});
    restore();
  }
}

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
    assert.match(out[0]!, /^Swarm · \d+ agents · \d\d:\d\d:\d\d\n.*cpu 12%/);
    assert.match(out[0]!, /^search-index · branch infinite\/search-index/m);
    assert.match(out[0]!, /^\[PM ○ waiting\] project-manager 1 ♛ {3}\[SC ✓ reported\] scout 2/m);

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
    await waitUntil(() => latest().includes("Update failed: Service Unavailable. Showing the last received swarm.") && latest().includes("▌ fix-login"), "failed read notice over the last swarm");
    await waitUntil(() => latest().includes("▌ fix-login") && !latest().includes("Update failed"), "recovery on the next read");
    assert.ok(latest().includes(HOME_ANSWER_KEYS));

    press("\x1b[B");
    await waitUntil(() => latest().includes("▌ search-index") && latest().includes(HOME_KEYS), "fault team selected, with no answer key");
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
    await waitUntil(() => latest().includes("▸ Scout · scout 2 · reported"), "next member selected");
    press("\x1b[D\x1b[D");
    await waitUntil(() => latest().includes("▸ Implementer · implementer 3 · waiting"), "member selection wraps");

    press("\x1b");
    await waitUntil(() => latest().includes("▌ fix-login") && latest().includes(HOME_ANSWER_KEYS), "Esc returns to the home screen");
    press("\x1b[B\x1b[B");
    await waitUntil(() => latest().includes("▌ Mission checkout-v2"), "mission selected");
    press("\r");
    assert.deepEqual(await screen, { kind: "mission", id: fixture.missions[0]!.id, selected: `mission:${fixture.missions[0]!.id}` });
  });
  await withScreen(api, { teamId: team.id }, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("> #3"), "board opened by team ID");
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸ Scout · scout 2 · reported"), "member selected before the log hand-off");
    press("l");
    assert.deepEqual(await screen, { kind: "log", teamId: team.id, member: team.members[1]!.memberId });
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
    await waitUntil(() => latest().includes("▌ fix-login"), "home with the decision team selected");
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
    if (body !== undefined) { posts.push(path); return {}; }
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
    await waitUntil(() => latest().includes("▌ fix-login") && latest().includes(HOME_ANSWER_KEYS), "home with the decision team selected");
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
      await waitUntil(() => latest().includes(HOME_ANSWER_KEYS), `${owner}: the selected row offers an answer`);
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
    await waitUntil(() => written.some(chunk => strip(chunk).includes("▌ fix-login")), "first frame");
    for (const [columns, rows] of [[1, 1], [2, 2], [3, 1], [1, 40]]) {
      Object.assign(process.stdout, { columns, rows });
      const from = written.length;
      process.stdout.emit("resize");
      const frame = strip(written.slice(from).join("")).split("\n");
      assert.ok(frame.length <= rows! && frame.every(line => cellsOf(line) <= columns!), `${columns}x${rows} frame fits`);
    }
    Object.assign(process.stdout, { columns: 120, rows: 80 });
    process.stdout.emit("resize");
    assert.ok(strip(written.at(-1)!).includes("▌ fix-login"));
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
    press("\x1b[C");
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
