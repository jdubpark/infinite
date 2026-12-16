import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_STATES, MONKEY_COLORS, STATE_LABEL, STATE_MARK, buildSwarm, monkeyFur, monkeyPixels, type PixelGrid } from "@infinite/attention/swarm";
import { colorDepth } from "../packages/host/src/swarm-canvas.js";
import { swarmScreen } from "../packages/host/src/swarm-cli.js";
import { boardFrame, homeFrame, type BoardFrameOptions, type SwarmFrameOptions } from "../packages/host/src/swarm-render.js";
import { swarmBoard, swarmHome, type BoardEntry, type SwarmSnapshot, type SwarmTeamRecord } from "../packages/host/src/swarm-view.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/web-swarm-data";

const NOW = Date.parse("2026-11-13T14:00:00.000Z");
const HOME_KEYS = "↑↓ select · enter open · a answer · q quit";
const BOARD_KEYS = "↑↓ post · ←→ member · a answer · l member log · esc back · q quit";
const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
const cellsOf = (line: string) => Array.from(strip(line)).length;
const count = (text: string, needle: string) => text.split(needle).length - 1;
const statusCells = (text: string, status: string) => text.split("\n").reduce((sum, line) => sum + line.split(/ {2,}/).filter(cell => cell === status).length, 0);
const teamOf = (fixture: SwarmFixture, title: string) => fixture.teams.find(team => team.title === title) as SwarmTeamRecord;
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();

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

function snapshotOf(fixture: SwarmFixture, extra: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  const { sessions, teams, missions, now } = branched(fixture);
  return { model: buildSwarm({ sessions, teams, missions, now }), teams, missions, goals: [], routines: [], cpuPercent: 37.2, ...extra };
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
  assert.equal(Array.from(text.matchAll(/\[[A-Z]{2}\]/g)).length, totals.agents);
  for (const state of AGENT_STATES) {
    assert.ok(totals.byState[state] > 0, `the fixture has no ${state} agent`);
    assert.ok(lines.slice(0, 4).join("\n").includes(`${STATE_MARK[state].mark} ${totals.byState[state]} ${STATE_LABEL[state]}`), `${state} count in the header`);
    assert.equal(statusCells(text, `${STATE_MARK[state].mark} ${STATE_LABEL[state]}`), totals.byState[state], `${state} cards`);
  }
  assert.match(lines[0]!, new RegExp(`^Swarm · ${totals.agents} agents · \\d\\d:\\d\\d:\\d\\d$`));
  assert.match(lines[1]!, /cpu 37% {3}cost \$8\.91\+ \(2 not measured\)/);
  assert.match(text, /^ {2}payments · branch infinite\/payments · \$1\.22\n {2}stage plan › scout › build › integ › \[check\] › review › ship$/m);
  assert.match(text, /^fix-login · branch infinite\/fix-login · needs input · \$0\.81\nstage plan › scout › \(build\) › integ › check › review › ship$/m);
  assert.match(text, /^Solo sessions · cost not measured$/m);
  assert.match(text, /^\[PM\] project-manager 1 ♛ +\[IM\] implementer 2/m);
  assert.match(text, /^ +● working +● working +◆ needs you +✕ fault$/m);
  assert.match(text, /^═+$/m);
  assert.doesNotMatch(text, /[▀▄]|q quit|\[a\] answer/);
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

test("trees that need the owner sort first, and only an open decision offers the answer key", () => {
  const fixture = withoutPrompt(swarmFixture(NOW));
  const snapshot = snapshotOf(fixture);
  const home = swarmHome(snapshot, NOW);
  assert.deepEqual(home.stops.map(stop => stop.title), ["fix-login", "search-index", "checkout-v2", "api", "payments", "web", "Solo sessions"]);
  assert.deepEqual(home.stops.map(stop => stop.urgency), [0, 1, 2, 2, 2, 2, 2]);
  assert.deepEqual(home.stops.map(stop => stop.open?.kind), ["team", "team", "mission", "team", "team", "team", undefined]);
  assert.equal(home.stops[0]!.decision?.decisionId, teamOf(fixture, "fix-login").decisions[0]!.id);
  assert.equal(home.stops[1]!.decision, undefined);

  const lines = homeOf(snapshot, { interactive: true, selected: home.stops[1]!.key }).map(line => line.trimEnd());
  const text = lines.join("\n");
  assert.match(blockOf(lines, "fix-login"), /^ {2}▸ A decision is waiting for an answer\. {2}\[a\] answer$/m);
  assert.match(blockOf(lines, "search-index"), /^▌ ▸ Fault: Implementer \(implementer 4\)$/m);
  assert.ok(blockOf(lines, "search-index").split("\n").filter(Boolean).every(line => line.startsWith("▌ ")));
  assert.equal(count(text, "[a] answer"), 1);
  assert.equal(count(text, "▌"), blockOf(lines, "search-index").split("\n").filter(Boolean).length);
  assert.equal(lines.at(-1), HOME_KEYS);

  const prompted = snapshotOf(swarmFixture(NOW));
  const asking = swarmHome(prompted, NOW).stops[0]!;
  assert.deepEqual([asking.title, asking.urgency, asking.note, asking.decision], ["search-index", 0, "Implementer (implementer 3) is waiting for you in its session.", undefined]);
  assert.equal(count(homeOf(snapshot, { interactive: true }, "viewer").join("\n"), "[a] answer"), 0);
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

test("text from the host cannot put control codes or direction overrides on the terminal", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "fix-login").title = "fix\u001b[2J-login\u202e\u200b";
  const snapshot = snapshotOf(fixture);
  const unsafe = /[\x00-\x09\x0b-\x1f\u202a-\u202e\u200b]/;
  const plain = homeOf(snapshot).join("\n");
  assert.match(plain, /^fix \[2J-login · branch /m);
  assert.doesNotMatch(plain, unsafe);
  const team = snapshot.teams.find(item => item.title.startsWith("fix"))!;
  const board = swarmBoard(snapshot, swarmHome(snapshot, NOW), team, [{ ...entriesOf(team)[0]!, summary: "done\u001b]0;x\u0007 \u202e" }], NOW);
  for (const color of ["none", "truecolor"] as const) {
    const options = { width: 100, color, now: NOW, interactive: true, notice: "Update failed: \u001b]0;x\u0007.", message: ["Output: \u001b[2Jgone"] };
    assert.doesNotMatch(strip(boardFrame(board, options).join("\n")), unsafe);
    assert.doesNotMatch(strip(homeFrame(snapshot, swarmHome(snapshot, NOW), options).join("\n")), unsafe);
  }
});

test("a narrow or short terminal wraps the roster, clips text and scrolls instead of overflowing", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const answer = { title: "fix-login", question: "Should the session cookie keep its current lifetime or move to the shorter one? ".repeat(4), options: ["Keep the current lifetime", "Move to the shorter one"], composer: "Keep it for now and revisit after the audit", sending: false };
  for (const width of [20, 32, 48, 64, 80, 140]) {
    for (const options of [{}, { interactive: true, animate: true, selected: "solo" }, { interactive: true, color: "truecolor" as const, answer }]) {
      for (const lines of [homeOf(snapshot, { width, ...options }), boardOf(snapshot, "api", { width, ...options })]) {
        for (const line of lines) assert.ok(cellsOf(line) <= width, `width ${width}: ${JSON.stringify(strip(line))} is ${cellsOf(line)} cells`);
      }
    }
    assert.equal(Array.from(homeOf(snapshot, { width }).join("\n").matchAll(/\[[A-Z]{2}\]/g)).length, snapshot.model.totals.agents, `width ${width} keeps every monkey`);
    assert.equal(Array.from(boardOf(snapshot, "api", { width }).join("\n").matchAll(/\[[A-Z]{2}\]/g)).length, 8, `width ${width} keeps the roster`);
  }
  const short = homeOf(snapshot, { width: 80, height: 20, interactive: true, selected: "solo" });
  assert.equal(short.length, 20);
  assert.ok(short.some(line => line.startsWith("▌ Solo sessions")));
  assert.ok(short.some(line => /↑ \d+ more lines/.test(line)));
  assert.equal(short.at(-1), HOME_KEYS);
  for (const height of [14, 6]) {
    for (const cramped of [homeOf(snapshot, { width: 80, height, interactive: true, answer }), boardOf(snapshot, "fix-login", { width: 80, height, interactive: true, answer })]) {
      assert.equal(cramped.length, height);
      assert.equal(cramped.at(-1), "enter send · esc cancel");
      assert.match(cramped.at(-2)!, /^❯ .*▏$/);
    }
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
  assert.match(text, /^Roster · 5 members, 1 waiting · on the trunk main$/m);
  assert.match(text, /^ {2}\[PM\] project-manager 1 ♛ +\[IM\] implementer 2/m);
  assert.match(text, /^Posts · 3 total\n {2}#1 {4}\d\d:\d\d project-manager 1 direction Split the work into index and planner\.\n {2}#2 {4}\d\d:\d\d implementer 2 finding Search is called from 14 sites\.\n> #3 {4}\d\d:\d\d host check npm test passed on revision 1\.$/m);
  assert.match(text, /^Message · #3 host · \d\d:\d\d\n {2}npm test passed on revision 1\.$/m);
  assert.doesNotMatch(text, /q quit|\[a\] answer|▸ Project manager/);

  const chosen = boardOf(snapshot, "search-index", { interactive: true, post: "entry-1", member: team.members[2]!.memberId, focus: "member", message: ["Authority: Agent claim", "Status: passed · exit 0"] });
  const picked = chosen.join("\n");
  assert.match(picked, /^> #1 {4}\d\d:\d\d project-manager 1 direction/m);
  assert.match(picked, /^Message · #1 project-manager 1 · \d\d:\d\d\n {2}Authority: Agent claim\n {2}Status: passed · exit 0$/m);
  assert.match(picked, /\[IM\]▸implementer 3/);
  assert.match(picked, /^ {2}▸ Implementer · implementer 3 · needs you · active now · task query-api · Sonnet high$/m);
  assert.equal(chosen.at(-1), BOARD_KEYS);
  assert.equal(count(picked, "[a] answer"), 0);

  const asking = boardOf(snapshot, "fix-login", { interactive: true }).join("\n");
  assert.match(asking, /^▸ A decision is waiting for an answer\. {2}\[a\] answer$/m);
  assert.equal(count(boardOf(snapshot, "fix-login", { interactive: true }, "viewer").join("\n"), "[a] answer"), 0);

  const scrolled = boardOf(snapshot, "search-index", { interactive: true, height: 16, focus: "post" });
  assert.equal(scrolled.length, 16);
  assert.ok(scrolled.some(line => line.startsWith("> #3")));
  assert.ok(scrolled.some(line => /↑ \d+ more lines/.test(line)));
  assert.equal(scrolled.at(-1), BOARD_KEYS);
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
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

function hostApi(fixture: SwarmFixture, route: (path: string, body: unknown) => unknown = () => undefined) {
  branched(fixture);
  const paths: string[] = [];
  const json = async (path: string, body?: unknown) => {
    paths.push(path);
    const custom = await route(path, body);
    if (custom !== undefined) return custom;
    if (path === "/me") return { role: "owner" };
    if (path === "/sessions") return { sessions: fixture.sessions };
    if (path === "/teams?view=list") return { teams: fixture.teams };
    if (path === "/missions") return { missions: fixture.missions };
    if (path === "/goals") return { goals: [{ id: "goal-finite", title: "one finite goal", status: "running", cycles: [] }] };
    if (path === "/routines") return { routines: [] };
    if (path === "/machine/resources") return { cpu: { usagePercent: 12 } };
    const [, teamId, rest] = /^\/teams\/([^/?]+)(.*)$/.exec(path) ?? [];
    const team = fixture.teams.find(item => item.id === teamId) as SwarmTeamRecord | undefined;
    if (team && rest === "") return { ...team, decisions: team.decisions.map(decision => ({ ...decision, question: "Ship the cookie fix?", options: ["Ship", "Hold"] })) };
    if (team && rest?.startsWith("/entries?")) {
      const since = Number(new URLSearchParams(rest.slice(9)).get("since") ?? 0);
      return { entries: entriesOf(team).filter(entry => entry.seq > since), cursor: 3, more: false };
    }
    const head = team && entriesOf(team).find(entry => rest === `/entries/${entry.entryId}`);
    if (head) return { head, body: { status: "passed", exitCode: 0, summary: `Body of ${head.entryId}.` } };
    throw new Error(`Unexpected path: ${path}`);
  };
  return { api: { json } as never, paths };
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
  let reads = 0;
  const { api, paths } = hostApi(fixture, path => {
    if (path !== "/sessions") return undefined;
    reads += 1;
    if (reads === 2) throw Object.assign(new Error("Service Unavailable"), { status: 503 });
    return undefined;
  });
  const frames: string[] = [];
  const latest = () => frames[frames.length - 1] ?? "";
  const press = (keys: string) => process.stdin.emit("data", keys);
  const restore = withTerminal(true);
  let screen: ReturnType<typeof swarmScreen> | undefined;
  try {
    screen = swarmScreen(api, {}, { pollIntervalMs: 15, write: chunk => { if (strip(chunk)) frames.push(strip(chunk)); } });
    await waitUntil(() => frames.some(frame => frame.includes("Update failed: Service Unavailable. Showing the last received swarm.") && frame.includes("▌ fix-login")), "failed read notice over the last swarm");
    await waitUntil(() => latest().includes("▌ fix-login") && !latest().includes("Update failed"), "recovery on the next read");

    press("\x1b[B");
    await waitUntil(() => latest().includes("▌ search-index"), "fault team selected");
    press("a");
    await waitUntil(() => latest().includes("The selected row has no decision to answer here."), "fault team refuses an answer");
    assert.ok(!paths.includes(`/teams/${teamOf(fixture, "search-index").id}`));

    press("\x1b[A");
    press("\r");
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("> #3") && latest().includes("Status: passed · exit 0"), "team board with the latest post and its message");
    assert.ok(latest().includes("▸ Project manager · project-manager 1 · waiting"));
    assert.ok(latest().includes(BOARD_KEYS));
    press("\x1b[A");
    await waitUntil(() => latest().includes("> #2") && latest().includes("Body of entry-2."), "earlier post selected and its message loaded");
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸ Scout · scout 2 · reported"), "next member selected");
    press("\x1b[D\x1b[D");
    await waitUntil(() => latest().includes("▸ Implementer · implementer 3 · waiting"), "member selection wraps");

    press("\x1b");
    await waitUntil(() => latest().includes("▌ fix-login") && latest().includes(HOME_KEYS), "Esc returns to the home screen");
    press("\x1b[B\x1b[B");
    await waitUntil(() => latest().includes("▌ Mission checkout-v2"), "mission selected");
    press("\r");
    assert.deepEqual(await screen, { kind: "mission", id: fixture.missions[0]!.id, selected: `mission:${fixture.missions[0]!.id}` });

    screen = swarmScreen(api, {}, { teamId: team.id, pollIntervalMs: 15, write: chunk => { if (strip(chunk)) frames.push(strip(chunk)); } });
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("> #3"), "board opened by team ID");
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸ Scout · scout 2 · reported"), "member selected before the log hand-off");
    press("l");
    assert.deepEqual(await screen, { kind: "log", teamId: team.id, member: team.members[1]!.memberId });
  } finally {
    press("\u0003");
    await screen?.catch(() => {});
    restore();
  }
});

test("answering from the team board reuses one request ID across a retry and locks navigation in flight", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  const decisionId = team.decisions[0]!.id;
  const posts: { requestId: string; revision: number; text: string }[] = [];
  let release!: () => void;
  let started!: () => void;
  const inFlight = new Promise<void>(resolve => { started = resolve; });
  const { api } = hostApi(fixture, async (path, body) => {
    if (path !== `/teams/${team.id}/decisions/${decisionId}/answer`) return undefined;
    posts.push(body as (typeof posts)[number]);
    if (posts.length === 1) throw Object.assign(new Error("Temporary outage"), { status: 503 });
    started();
    await new Promise<void>(resolve => { release = resolve; });
    return {};
  });
  const frames: string[] = [];
  const latest = () => frames[frames.length - 1] ?? "";
  const press = (keys: string) => process.stdin.emit("data", keys);
  const restore = withTerminal(true);
  let screen: ReturnType<typeof swarmScreen> | undefined;
  try {
    screen = swarmScreen(api, {}, { pollIntervalMs: 50, write: chunk => { if (strip(chunk)) frames.push(strip(chunk)); } });
    await waitUntil(() => latest().includes("▌ fix-login"), "home with the decision team selected");
    press("\r");
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("[a] answer"), "team board with an open decision");
    press("a");
    await waitUntil(() => latest().includes("Answer for fix-login") && latest().includes("Ship the cookie fix?") && latest().includes("1. Ship"), "answer panel with the question");
    press("\x1b[B");
    await waitUntil(() => latest().includes("Press Esc to cancel the answer before moving."), "selection keys are held while composing");

    press("Ship it");
    press("\r");
    await waitUntil(() => latest().includes("Answer not confirmed: Temporary outage. Press Enter to retry the same answer."), "unconfirmed answer notice");
    assert.equal(posts.length, 1);

    press("\r");
    await inFlight;
    press("\x1b[B");
    await waitUntil(() => latest().includes("Answer submission is in progress."), "navigation locked while in flight");
    press("\x1b");
    press("\r");
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(latest().includes('Swarm "fix-login"') && latest().includes("Sending the answer…"));
    assert.equal(posts.length, 2);
    assert.equal(posts[1]!.requestId, posts[0]!.requestId);
    assert.deepEqual({ revision: posts[1]!.revision, text: posts[1]!.text }, { revision: team.revision, text: "Ship it" });

    release();
    await waitUntil(() => latest().includes("Answer submitted."), "accepted answer");
    press("q");
    assert.equal(await screen, undefined);
  } finally {
    press("\u0003");
    await screen?.catch(() => {});
    restore();
  }
});
