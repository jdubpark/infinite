import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_STATES, MONKEY_COLORS, STATE_LABEL, STATE_MARK, monkeyFur, monkeyPixels, type MonkeyKind, type Rgb } from "@infinite/attention/swarm";
import { handleSwarmClientCommand } from "../packages/host/src/swarm-cli.js";
import { memberSeats, rosterOf, rosterOrder, swarmHome, type Monkey, type SwarmBranch } from "../packages/host/src/swarm-view.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/web-swarm-data";
import {
  HOME_ANSWER_KEYS, HOME_KEYS, NOW, assertSprite, at, blockOf, boardOf, homeOf, hostApi, pixelsOf, sleep, snapshotOf, strip, teamOf, waitUntil, withScreen, withTerminal,
  withoutPrompt,
} from "./swarm-harness.js";

const PICKED_KEYS = "↑↓ select · ←→ member · enter open · a answer · l member log · q quit";
const PICK_NOTICE = "Select a team member with ←→ to open its log.";
const SEAT_KEYS = "↑↓ select · ←→ member · enter open · l member log · q quit";
const LIVE_ROLES = ["project-manager", "intent-checker", "project-manager", "scout", "scout", "scout", "implementer", "implementer", "implementer", "implementer", "implementer", "reviewer"];
const LIVE_TITLES = ["Hashed assignment context pack recorded per member (slice 1)", "Team members stop asking the owner for routine work, as described in the product requirements document"];
const FOLDED_ROLES = "PM♛ IC PM♛ SC SC SC IM IM IM IM IM";
const INVERSE = /\x1b\[(?:[124];)*7[;m]/;
const half = (color: Rgb) => color.map(value => Math.round(value * 0.5));
const tinted = (fur: number) => monkeyFur(fur).map(value => Math.round(value * 0.8)).join(";");
const roleOf = (monkey: Monkey) => `${monkey.agent.role}${monkey.kind === "orchestrator" ? "♛" : ""}`;

function liveLike(folded: (index: number) => string = () => "stopped"): SwarmFixture {
  const fixture = swarmFixture(NOW);
  const source = teamOf(fixture, "search-index");
  const asking = source.members[2]!;
  const prompt = fixture.sessions.find(item => item.id === asking.sessionId)!;
  const sessions: SwarmFixture["sessions"] = [];
  const teams = LIVE_TITLES.map((title, team) => {
    const members = LIVE_ROLES.map((role, index) => {
      const open = index === LIVE_ROLES.length - 1, sessionId = `live-session-${team}-${index}`;
      sessions.push(open ? { ...prompt, id: sessionId } : { ...prompt, id: sessionId, status: "exited", attention: { ...prompt.attention!, state: "exited", prompt: undefined } });
      return { ...asking, memberId: `live-member-${team}-${index}`, sessionId, role, title: `${role}: ${open ? title : `task-${index}`}`, status: open ? "running" : folded(index), taskId: undefined };
    });
    return { ...source, id: `live-team-${team}`, title, status: "reviewing" as const, members, tasks: [], decisions: [], permissions: undefined, permissionDecisions: undefined };
  });
  return { ...fixture, sessions, teams, missions: [] };
}

function crowded(): SwarmFixture {
  const fixture = swarmFixture(NOW);
  const team = teamOf(fixture, "search-index");
  for (const [index, member] of team.members.slice(1).entries()) {
    const session = fixture.sessions.find(item => item.id === member.sessionId)!;
    fixture.sessions.push({ ...session, id: `${session.id}-twin` });
    team.members.push({ ...member, memberId: `${member.memberId}-twin`, sessionId: `${session.id}-twin`, title: `${member.role}: twin ${index + 2}`, taskId: undefined });
  }
  return fixture;
}

function heldBoards() {
  const fixture = swarmFixture(NOW), old = swarmFixture(NOW);
  Object.assign(teamOf(fixture, "search-index"), { status: "paused", linear: { issue: { identifier: "ENG-123" } }, goal: { cycle: 3 } });
  Object.assign(teamOf(fixture, "rate-limits"), { status: "merged", updatedAt: at(-5), lastActivityAt: at(-5), linear: { issue: { identifier: "ENG-456" } }, goal: { cycle: 12 } });
  Object.assign(teamOf(old, "rate-limits"), { status: "merged", updatedAt: at(-100), lastActivityAt: at(-100) });
  return { snapshot: snapshotOf(fixture), closed: snapshotOf(old) };
}

function head(snapshot: ReturnType<typeof snapshotOf>, title: string, width: number, color: "none" | "truecolor" = "none"): string[] {
  const lines = boardOf(snapshot, title, { width, color }).map(strip);
  return lines.slice(1, lines.findIndex(line => line.startsWith("─")));
}

function withPlainColor<T>(run: () => Promise<T>): Promise<T> {
  const saved = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  return run().finally(() => {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
  });
}

function assertSeats(lines: string[], heading: RegExp, monkeys: readonly Monkey[], tick: number): number {
  const text = lines.map(strip);
  const top = text.findIndex(line => heading.test(line));
  assert.ok(top >= 0, `no heading ${heading}`);
  const { seats, quiet } = rosterOf(monkeys);
  let row = top + 1, from = 0;
  for (const monkey of seats) {
    const label = `${monkey.agent.role} ${monkey.task}`;
    let column = text[row]!.indexOf(label, from);
    if (column < 0) { row += 2; column = text[row]!.indexOf(label); }
    assert.ok(column >= 8, `${label} is not seated under ${heading}`);
    assertSprite(lines, column - 8, row, monkeyPixels(monkey.kind, monkeyFur(monkey.fur), monkey.agent.state, tick, "mini"));
    assert.ok(text[row + 1]!.slice(column).startsWith(`${STATE_MARK[monkey.agent.state].mark} ${monkey.status}`), `${label} shows its state`);
    from = column + label.length;
  }
  row += seats.length ? 2 : 0;
  for (const [index, group] of quiet.entries()) {
    const limb = index === quiet.length - 1 ? "┗━" : "┣━", leaf = index === quiet.length - 1 ? "  ❦" : "";
    const roles = group.monkeys.map(roleOf).join(" ");
    assert.equal(text[row + index]!.trim(), `${limb} ${STATE_MARK[group.state].mark} ${group.monkeys.length} ${STATE_LABEL[group.state]}  ${roles}${leaf}`);
  }
  return seats.length;
}

test("the mini sprites are 7 by 4 pixels, fade a stopped monkey, redden a fault and blink one needs-you pixel", () => {
  const fur = monkeyFur(2);
  const mini = (kind: MonkeyKind, state: typeof AGENT_STATES[number], frame = 0) => monkeyPixels(kind, fur, state, frame, "mini");
  for (const kind of ["member", "orchestrator"] as const) {
    for (const state of AGENT_STATES) assert.deepEqual(mini(kind, state).map(row => row.length), [7, 7, 7, 7], `${kind} ${state}`);
    const working = mini(kind, "working"), waiting = mini(kind, "waiting"), stopped = mini(kind, "stopped"), fault = mini(kind, "fault");
    const eyes = working.flatMap((row, y) => row.flatMap((pixel, x) => (pixel?.join() === MONKEY_COLORS.eye.join() ? [[y, x] as const] : [])));
    assert.equal(eyes.length, 2);
    for (const [y, x] of eyes) {
      assert.deepEqual(fault[y]![x], MONKEY_COLORS.alert);
      assert.deepEqual(waiting[y]![x], [177, 148, 115]);
    }
    waiting.forEach((row, y) => row.forEach((pixel, x) => {
      if (y === 0 && x === 6) return;
      assert.deepEqual(stopped[y]![x], pixel && half(pixel), `${kind} stopped pixel ${x},${y}`);
    }));
    for (const frame of [0, 1]) {
      const alert = mini(kind, "needs-you", frame);
      assert.deepEqual(alert[0]![6], MONKEY_COLORS.alert);
      assert.equal(alert.flat().filter((pixel, at) => pixel?.join() !== working.flat()[at]?.join()).length, 1);
    }
    for (const frame of [2, 3]) assert.deepEqual(mini(kind, "needs-you", frame), working);
    for (const state of ["waiting", "queued", "reported", "in-review"] as const) assert.notDeepEqual(mini(kind, state)[0]![6], working[0]![6], `${state} badge`);
  }
  const wide = (kind: MonkeyKind) => mini(kind, "working").filter(row => row[0] && row[6]).length;
  assert.deepEqual([wide("member"), wide("orchestrator")], [1, 3]);
  assert.notDeepEqual(mini("member", "working"), mini("orchestrator", "working"));

  assert.deepEqual(monkeyPixels("member", fur, "needs-you", 1), monkeyPixels("member", fur, "needs-you", 1, "large"));
  assert.deepEqual([monkeyPixels("member", fur, "stopped").length, monkeyPixels("orchestrator", fur, "stopped").length], [10, 12]);
  assert.ok(monkeyPixels("member", fur, "stopped").flat().some(pixel => pixel?.join() === fur.join()));
  assert.equal(monkeyPixels("member", fur, "needs-you").flat().filter(pixel => pixel?.join() === MONKEY_COLORS.alert.join()).length, 3);
});

test("the roster seats active members and folds reported and stopped members in state order", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "payments").members[1]!.status = "stopped";
  const snapshot = snapshotOf(fixture);
  const home = swarmHome(snapshot, NOW);
  const branch = (title: string) => home.stops.find(stop => stop.title === title) as SwarmBranch;
  const shape = (title: string) => {
    const { seats, quiet } = rosterOf(branch(title).monkeys);
    return { seats: seats.map(monkey => `${monkey.agent.role} ${monkey.agent.state}`), quiet: quiet.map(group => `${group.state}: ${group.monkeys.map(roleOf).join(" ")}`) };
  };
  assert.deepEqual(shape("api"), { seats: ["PM working", "IM working", "IM working", "IM in-review", "PR working"], quiet: ["reported: SC SC IM"] });
  assert.deepEqual(shape("payments"), { seats: ["PM waiting", "IN working"], quiet: ["reported: IM", "stopped: IM"] });
  assert.deepEqual(shape("search-index"), { seats: ["PM working", "IM working", "IM needs-you", "IM fault", "IM queued"], quiet: [] });
  assert.deepEqual(rosterOf([]), { seats: [], quiet: [] });

  const everyone = home.stops.flatMap(stop => ("monkeys" in stop ? (stop as SwarmBranch).monkeys : []));
  for (const state of AGENT_STATES) {
    const some = everyone.filter(monkey => monkey.agent.state === state);
    assert.ok(some.length > 0, `no ${state} team member in the fixture`);
    const { seats, quiet } = rosterOf(some);
    const folds = state === "reported" || state === "stopped";
    assert.deepEqual([seats.length, quiet.map(group => [group.state, group.monkeys.length])], folds ? [0, [[state, some.length]]] : [some.length, []], state);
  }

  const paid = branch("payments").monkeys;
  assert.deepEqual(rosterOrder(paid).map(monkey => monkey.agent.state), ["waiting", "working", "reported", "stopped"]);
  assert.deepEqual(rosterOrder([...paid].reverse()).map(monkey => monkey.agent.state), ["working", "waiting", "reported", "stopped"]);
  assert.deepEqual(memberSeats(branch("payments")).map(monkey => monkey.agent.role), ["PM", "IN"]);
  for (const key of [`mission:${fixture.missions[0]!.id}`, "solo"]) assert.deepEqual(memberSeats(home.stops.find(stop => stop.key === key)), [], key);
  assert.deepEqual(memberSeats(undefined), []);
  assert.deepEqual(branch("search-index").monkeys.map(monkey => [monkey.task, monkey.age]), [1, 2, 3, 4, 5].map(n => [`${n === 1 ? "project-manager" : "implementer"} ${n}`, "now"]));
});

test("two teams of twelve with eleven stopped members each fit the home screen in 14 rows at 140 columns", () => {
  const snapshot = snapshotOf(liveLike());
  const { totals } = snapshot.model;
  assert.deepEqual([totals.agents, totals.byState.stopped, totals.byState["needs-you"]], [24, 22, 2]);
  const lines = homeOf(snapshot, { width: 140, color: "truecolor" });
  const text = lines.map(strip);
  assert.equal(lines.length, 14);
  assert.match(text[0]!, /Swarm · 24 agents · \d\d:\d\d:\d\d$/);
  assert.match(text[1]!, /2 waiting on you {3}◆ 2 needs you {3}■ 22 stopped {3}cpu 37% {3}cost \$3\.40$/);
  assert.equal(text[2], "─".repeat(140));
  for (const [team, top] of [3, 9].entries()) {
    assert.ok(text[top]!.startsWith(`┃ ${LIVE_TITLES[team]!.slice(0, 60)}`), `team ${team} title row`);
    assert.match(text[top]!, / {2}plan›scout›build›integ›check›review›ship/);
    assert.ok(text[top + 1]!.startsWith("┣━ ") && text[top + 2]!.startsWith("┃  "));
    assert.equal(text[top + 1]!.slice(11), `RV ${LIVE_TITLES[team]!.slice(0, 42)}…`);
    assert.equal(text[top + 2]!.slice(11), "◆ needs you · Sonnet high · now");
    assertSprite(lines, 3, top + 1, monkeyPixels("member", monkeyFur(11), "needs-you", 0, "mini"));
    assert.equal(text[top + 3], `┗━ ■ 11 stopped  ${FOLDED_ROLES}  ❦`);
    assert.match(text[top + 4]!, /^ {3}▸ Reviewer \(reviewer: /);
    const chips = pixelsOf(lines[top + 3]!).slice(17, 17 + FOLDED_ROLES.length);
    assert.deepEqual([chips[0]!.fg, chips[4]!.fg, chips.at(-1)!.fg], [tinted(0), tinted(1), tinted(10)]);
    assert.equal(pixelsOf(lines[top]!)[0]!.fg, MONKEY_COLORS.alert.join(";"));
    assert.equal(pixelsOf(lines[top + 1]!)[0]!.fg, MONKEY_COLORS.bark[2].join(";"));
  }
  assert.equal(text[8], "");
  assert.equal(homeOf(snapshot, { width: 140, color: "truecolor", interactive: true, selected: "team:live-team-1" }).length, 16);
  const lone = homeOf(snapshot, { width: 80, color: "truecolor" }).map(strip);
  assert.equal(lone.find(line => line.startsWith("┣━ "))!.slice(11), `RV ${LIVE_TITLES[0]!.slice(0, 42)}…`);
  assert.deepEqual(homeOf(snapshot, { width: 140 }).slice(3, 7), [
    "┃ Hashed assignment context pack recorded per member (slice 1)  plan›scout›build›integ›check›[review]›ship · $1.70 · branch Hashed assignme…",
    "┣━ [RV ◆ needs you] Hashed assignment context pack recorded per … · Sonnet high · now",
    `┗━ ■ 11 stopped  ${FOLDED_ROLES}`,
    "   ▸ Reviewer (reviewer: Hashed assignment context pack recorded per member (slice 1)) is waiting for you in its session.",
  ]);
});

test("every seated member draws its exact mini sprite in a grid that fits the terminal, and each folded row lists every member's role", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "payments").members[1]!.status = "stopped";
  teamOf(fixture, "web").members[0]!.status = "stopped";
  const snapshot = snapshotOf(fixture);
  const home = swarmHome(snapshot, NOW);
  const mission = home.trees.find(tree => tree.kind === "mission")!, solo = home.trees.find(tree => tree.kind === "solo")!;
  assert.ok(mission.kind === "mission" && mission.coordinator && solo.kind === "solo");
  for (const tick of [0, 2]) {
    const lines = homeOf(snapshot, { width: 140, color: "truecolor", animate: true, tick });
    let seated = assertSeats(lines, /^┃ Mission checkout-v2 /, [mission.coordinator], tick) + assertSeats(lines, /^┃ Solo sessions /, solo.monkeys, tick);
    for (const stop of home.stops) {
      if ("monkeys" in stop) seated += assertSeats(lines, new RegExp(`^ *┃ ${stop.title} {2}`), (stop as SwarmBranch).monkeys, tick);
    }
    assert.equal(seated, snapshot.model.totals.agents - snapshot.model.totals.byState.reported - snapshot.model.totals.byState.stopped);
    assert.equal(lines.map(strip).join("\n").split("❦").length - 1, 5);
  }
  const web = blockOf(homeOf(snapshot, { width: 140 }), "┃ web ").split("\n");
  assert.deepEqual(web.slice(web.findIndex(line => line.includes("┃ web ")) + 1).slice(0, 3), [
    "  ┣━ [RV ● working] reviewer 6 · Opus xhigh · now",
    "  ┣━ ✓ 4 reported  SC IM IM IN",
    "  ┗━ ■ 1 stopped  PM♛",
  ]);
  const perRow = (width: number) => {
    const text = homeOf(snapshot, { width, color: "truecolor" }).map(strip);
    return (text[text.findIndex(line => /^ {2}┃ api /.test(line)) + 1]!.match(/\b(?:PM|IM|PR) /g) ?? []).length;
  };
  assert.deepEqual([44, 80, 120, 140, 200].map(perRow), [1, 2, 3, 3, 5]);
  const wide = homeOf(snapshot, { width: 140, color: "truecolor" }).map(strip);
  const columnsOf = (heading: RegExp, labels: string[]) => labels.map(label => wide[wide.findIndex(line => heading.test(line)) + 1]!.indexOf(label));
  assert.deepEqual(columnsOf(/^┃ search-index /, ["PM project-manager 1", "IM implementer 2", "IM implementer 3"]), [11, 56, 101]);
  assert.deepEqual(columnsOf(/^ {2}┃ payments /, ["PM project-manager 1", "IN integrator 4"]), [13, 69]);
});

test("folded rows wrap on a narrow terminal with every role, and a team without folded members closes its last seat row", () => {
  const live = snapshotOf(liveLike());
  assert.deepEqual(homeOf(live, { width: 30 }).slice(5, 11), [
    "┃ Hashed assign…  [review] 6/7",
    "┣━ [RV ◆ needs you] H… · now",
    "┗━ ■ 11 stopped  PM♛ IC PM♛ SC",
    "                 SC SC IM IM",
    "                 IM IM IM",
    "   ▸ Reviewer (reviewer: Hash…",
  ]);
  assert.deepEqual(homeOf(live, { width: 44, color: "truecolor" }).map(strip).slice(7, 9), [
    "┗━ ■ 11 stopped  PM♛ IC PM♛ SC SC SC IM IM",
    "                 IM IM IM  ❦",
  ]);
  const mixed = snapshotOf(liveLike(index => (index < 6 ? "reported" : "stopped")));
  assert.deepEqual(homeOf(mixed, { width: 30 }).slice(8, 11), [
    "┣━ ✓ 6 reported  PM♛ IC PM♛ SC",
    "┃                SC SC",
    "┗━ ■ 5 stopped  IM IM IM IM IM",
  ]);
  const narrow = homeOf(mixed, { width: 12 });
  const first = narrow.slice(narrow.findIndex(line => line.startsWith("┣━ ✓")), narrow.findIndex(line => line.includes("▸")));
  assert.deepEqual(first.join(" ").match(/PM♛|IC|SC|IM/g), FOLDED_ROLES.split(" "));
  assert.deepEqual(first.map(line => line.slice(0, 2)), ["┣━", "┃ ", "┃ ", "┃ ", "┗━", "  ", "  "]);
  const wide = homeOf(mixed, { width: 140, color: "truecolor" }).map(strip);
  assert.deepEqual(wide.slice(6, 8), ["┣━ ✓ 6 reported  PM♛ IC PM♛ SC SC SC", "┗━ ■ 5 stopped  IM IM IM IM IM  ❦"]);

  const open = homeOf(snapshotOf(swarmFixture(NOW)), { width: 100, color: "truecolor" }).map(strip);
  const top = open.findIndex(line => line.startsWith("┃ search-index "));
  assert.deepEqual(open.slice(top + 1, top + 7).map(line => line.slice(0, 2)), ["┣━", "┃ ", "┣━", "┃ ", "┗━", "  "]);
  assert.match(open[top + 7]!, /^ {3}▸ Implementer \(implementer 3\)/);
});

test("the title row keeps the stage track and the hold word when the title is long, and shortens the branch", () => {
  const fixture = swarmFixture(NOW);
  teamOf(fixture, "fix-login").title = "Keep the session cookie lifetime and move the login form to the shorter expiry window";
  const snapshot = snapshotOf(fixture);
  const row = (width: number) => homeOf(snapshot, { width }).find(line => line.startsWith("┃ Keep the session"))!;
  assert.equal(row(200), "┃ Keep the session cookie lifetime and move the login form to the shorter expiry window  plan›scout›(build)›integ›check›review›ship · needs input · $0.81 · branch Keep the session cookie lifetime and…");
  assert.equal(row(140), "┃ Keep the session cookie lifetime and move the login form to the shorter expiry …  plan›scout›(build)›integ›check›review›ship · needs input");
  assert.equal(row(100), "┃ Keep the session cookie lifetime and mo…  plan›scout›(build)›integ›check›review›ship · needs input");
  assert.equal(row(60), "┃ Keep the session cookie lifeti…  (build) 3/7 · needs input");
  const colored = homeOf(snapshot, { width: 140, color: "truecolor" });
  const calm = colored.find(line => strip(line).startsWith("┃ Solo sessions"))!, asking = colored.find(line => strip(line).startsWith("┃ Keep the session"))!;
  assert.deepEqual([pixelsOf(calm)[0]!.fg, pixelsOf(asking)[0]!.fg], [MONKEY_COLORS.bark[2].join(";"), MONKEY_COLORS.alert.join(";")]);
  assert.match(homeOf(snapshotOf(swarmFixture(NOW))).join("\n"), /^┃ fix-login .* · branch fix-login$/m);
});

test("a selected seat is inverse in color and marked in plain text, and a folded member cannot be selected on the home screen", () => {
  const snapshot = snapshotOf(withoutPrompt(swarmFixture(NOW)));
  const home = swarmHome(snapshot, NOW);
  const stop = home.stops[0] as SwarmBranch;
  const [lead, worker] = memberSeats(stop), scout = stop.monkeys.find(monkey => monkey.agent.state === "reported")!;
  assert.deepEqual([stop.title, lead!.agent.role, worker!.agent.role, scout.agent.role], ["fix-login", "PM", "IM", "SC"]);
  const draw = (member: string | undefined, color: "none" | "truecolor" = "truecolor") => homeOf(snapshot, { width: 140, color, interactive: true, selected: stop.key, member });
  const picked = draw(worker!.key).join("\n");
  assert.ok(picked.includes(`\x1b[1;7;38;2;${monkeyFur(worker!.fur).join(";")}mIM\x1b[0m \x1b[1;7mimplementer 3\x1b[0m`));
  assert.equal(picked.split("\x1b[1;7").length - 1, 2);
  assert.equal(strip(draw(worker!.key).at(-1)!), PICKED_KEYS);
  assert.ok(draw(worker!.key, "none").join("\n").includes("▸[IM ○ waiting] implementer 3 · Sonnet high · now"));
  for (const member of [undefined, scout.key, "no-such-member"]) {
    assert.doesNotMatch(draw(member).join("\n"), INVERSE, String(member));
    assert.doesNotMatch(draw(member, "none").join("\n"), /▸\[|SC▸/);
    assert.equal(strip(draw(member).at(-1)!), HOME_ANSWER_KEYS);
  }
  const other = homeOf(snapshot, { width: 140, color: "truecolor", interactive: true, selected: home.stops[1]!.key, member: worker!.key });
  assert.doesNotMatch(other.join("\n"), INVERSE);
  assert.equal(strip(other.at(-1)!), HOME_KEYS);

  const board = (member: string, color: "none" | "truecolor") => boardOf(snapshot, "fix-login", { color, interactive: true, member, focus: "member" }).join("\n");
  assert.match(board(scout.key, "none"), /^ {2}┗━ ✓ 1 reported {2}SC▸\n {2}▸ Scout · scout 2 · reported · /m);
  assert.ok(board(scout.key, "truecolor").includes(`\x1b[7;38;2;${tinted(scout.fur)}mSC\x1b[0m`));
  assert.match(board(worker!.key, "none"), /▸\[IM ○ waiting\] implementer 3 · /);
  assert.doesNotMatch(board(worker!.key, "none"), /SC▸/);
  const stoppedLead = swarmFixture(NOW);
  teamOf(stoppedLead, "web").members[0]!.status = "stopped";
  const first = boardOf(snapshotOf(stoppedLead), "web", { interactive: true, focus: "member" }).join("\n");
  assert.match(first, /^ {2}┣━▸\[RV ● working\] reviewer 6 · Opus xhigh · now\n {2}┣━ ✓ 4 reported {2}SC IM IM IN\n {2}┗━ ■ 1 stopped {2}PM♛\n {2}▸ Reviewer · reviewer 6 · working · /m);
});

test("the team board header takes at most three rows beside the mini orchestrator and keeps the hold word on the stage row", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const mini = monkeyPixels("orchestrator", monkeyFur(0), "working", 0, "mini");
  const board = boardOf(snapshot, "search-index", { color: "truecolor" });
  assertSprite(board, 0, 0, mini);
  assert.deepEqual(board.map(strip).slice(0, 5), [
    '▀▄▀▀▀▄▀ Swarm "search-index" · branch infinite/search-index · 3 posts · $1.70',
    "▀▀▀▀▀▀▀ stage plan › scout › build › integ › check › review › ship",
    "        ▸ Implementer (implementer 3) is waiting for you in its session.",
    "─".repeat(100),
    "Overview · 0 of 4 tasks integrated",
  ]);
  const quiet = boardOf(snapshot, "payments", { color: "truecolor" }).map(strip);
  assert.deepEqual([quiet[0], quiet[2], quiet[3]], ['▀▄▀▀▀▄▀ Swarm "payments" · branch infinite/payments · 3 posts · $1.22', "─".repeat(100), "Overview · 2 of 2 tasks integrated"]);
  assertSprite(boardOf(snapshot, "search-index", { color: "truecolor", width: 60 }), 0, 0, mini);
  assert.ok(strip(boardOf(snapshot, "search-index", { color: "truecolor", width: 23 })[0]!).startsWith('Swarm "search-ind'));

  for (const [width, stages] of [[100, "stage plan › scout › (build) › integ › check › review › ship · needs input"], [70, "stage (build) 3/7 · needs input"]] as const) {
    const held = boardOf(snapshot, "fix-login", { width });
    assert.deepEqual([held[0], held[1], held[3]], ['Swarm "fix-login" · branch infinite/fix-login · 3 posts · $0.81', stages, "─".repeat(width)]);
    assert.match(held[2]!, /^▸ /);
  }
});

test("←→ on the home screen selects a seated member, Enter opens the board on it, and a member that stops loses the selection", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login"), other = teamOf(fixture, "search-index");
  const { api, paths } = hostApi(fixture);
  await withPlainColor(() => withScreen(api, {}, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && latest().includes(HOME_ANSWER_KEYS), "home with the decision team selected");
    assert.doesNotMatch(latest(), /▸\[|l member log/);
    press("l");
    await waitUntil(() => latest().includes(PICK_NOTICE), "`l` without a selected member asks for one");
    press("\x1b[D");
    await waitUntil(() => latest().includes("▸[IM ○ waiting] implementer 3") && latest().includes(PICKED_KEYS), "Left from no selection takes the last seat");
    assert.ok(!latest().includes(PICK_NOTICE));
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸[PM ○ waiting] project-manager 1"), "Right from the last seat wraps to the first");
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸[IM ○ waiting] implementer 3"), "Right moves to the next seat");
    assert.equal(latest().split("▸[").length - 1, 1);

    press("\r");
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("▸ Implementer · implementer 3 · waiting"), "the board opens on the selected member");
    press("\x1b");
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && latest().includes("▸[IM ○ waiting] implementer 3"), "the selection survives the board");

    press("\x1b[B\x1b[A");
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && !latest().includes("▸[") && !latest().includes("l member log"), "leaving the team and coming back clears the member");
    press("\x1b[D\x1b[Bl");
    await waitUntil(() => latest().includes("▌ ┃ search-index") && latest().includes(PICK_NOTICE) && !latest().includes("▸[") && !latest().includes("l member log"), "a seat of one team is not opened from another");
    assert.ok(!paths.some(path => path.startsWith(`/teams/${other.id}`)));
    press("\x1b[A\x1b[D");
    await waitUntil(() => latest().includes("▸[IM ○ waiting] implementer 3"), "the seat is selected again");

    team.members[2]!.status = "stopped";
    await waitUntil(() => latest().includes("■ 1 stopped  IM") && !latest().includes("▸[") && !latest().includes("l member log"), "a member that stops is folded and loses the selection");
    press("l");
    await waitUntil(() => latest().includes(PICK_NOTICE), "a folded member has no log key on the home screen");
    press("\r");
    await waitUntil(() => latest().includes('Swarm "fix-login"') && latest().includes("▸ Project manager · project-manager 1 · waiting"), "the board opens on its first seat, not on the folded member");
    assert.ok(!latest().includes("IM▸"));
    press("\x1b");
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && latest().includes(HOME_ANSWER_KEYS), "back on the home screen with no seat selected");
    press("\x1b[C");
    await waitUntil(() => latest().includes("▸[PM ○ waiting] project-manager 1"), "the remaining seat can be selected");
    press("l");
    assert.deepEqual(await screen, { kind: "log", teamId: team.id, member: team.members[0]!.memberId, home: true });
  }));
});

test("`l` on a selected seat opens that member's log and returns to the home screen with the seat still selected", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login"), worker = team.members[2]!;
  const { api, paths } = hostApi(fixture, path => {
    if (path === `/sessions/${worker.sessionId}`) return { screen: "implementer terminal screen", seq: 3 };
    if (path.startsWith(`/sessions/${worker.sessionId}/events?`)) return { events: [] };
    return undefined;
  });
  const frames: string[] = [];
  const latest = () => frames.at(-1) ?? "";
  const press = (keys: string) => { process.stdin.emit("data", keys); };
  const restore = withTerminal(true);
  const done = withPlainColor(() => handleSwarmClientCommand([], {}, api, { pollIntervalMs: 15, write: chunk => { if (strip(chunk).trim()) frames.push(strip(chunk)); } }));
  done.catch(() => {});
  try {
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && latest().includes(HOME_ANSWER_KEYS), "home with the decision team selected");
    press("\x1b[D");
    await waitUntil(() => latest().includes("▸[IM ○ waiting] implementer 3"), "seat selected");
    press("l");
    await waitUntil(() => latest().includes("review logs · agent") && latest().includes("implementer terminal screen"), "team watch shows the selected member's log");
    assert.deepEqual([...new Set(paths.filter(path => /^\/sessions\/[^/]+$/.test(path)))], [`/sessions/${worker.sessionId}`]);
    press("q");
    await waitUntil(() => latest().includes("▌ ┃ fix-login") && latest().includes("▸[IM ○ waiting] implementer 3") && latest().includes(PICKED_KEYS), "back on the home screen with the seat kept");
    assert.ok(!latest().includes('Swarm "fix-login"'));
    press("q");
    assert.equal(await done, true);
  } finally {
    press("\x03");
    await sleep(20);
    press("\x03");
    await done.catch(() => {});
    restore();
  }
});

test("a short terminal scrolls the home screen to the selected seat, and keeps a whole team in view when it fits", () => {
  const snapshot = snapshotOf(crowded());
  const stop = swarmHome(snapshot, NOW).stops.find(item => item.title === "search-index")!;
  const seats = memberSeats(stop);
  assert.equal(seats.length, 9);
  for (const color of ["truecolor", "none"] as const) {
    const draw = (member?: string) => homeOf(snapshot, { width: 80, height: 12, color, interactive: true, selected: stop.key, member });
    assert.ok(draw().map(strip).some(line => line.startsWith("▌ ┃ search-index ")), `${color}: the title row shows with no seat selected`);
    for (const seat of seats) {
      const lines = draw(seat.key), text = lines.map(strip);
      const look = STATE_MARK[seat.agent.state];
      const row = color === "none"
        ? text.findIndex(line => line.includes(`▸[${seat.agent.role} ${look.mark} ${seat.status}] ${seat.task}`))
        : lines.findIndex(line => line.includes(`m${seat.agent.role}\x1b[0m \x1b[1;7m${seat.task}\x1b[0m`));
      assert.equal(lines.length, 12);
      assert.ok(row >= 0 && row < 10, `${color}: ${seat.task} is on screen`);
      if (color !== "none") assert.ok(row + 1 < 10 && text[row + 1]!.includes(`${look.mark} ${seat.status}`), `${color}: ${seat.task} shows its state row`);
      assert.equal(text.at(-1), SEAT_KEYS);
    }
    assert.ok(!draw(seats.at(-1)!.key).map(strip).some(line => line.startsWith("▌ ┃ search-index ")), `${color}: the team is taller than the screen`);
  }

  const whole = snapshotOf(swarmFixture(NOW));
  const pay = swarmHome(whole, NOW).stops.find(item => item.title === "payments")!;
  for (const member of [undefined, memberSeats(pay)[0]!.key]) {
    const text = homeOf(whole, { width: 100, height: 12, color: "truecolor", interactive: true, selected: pay.key, member }).map(strip);
    const top = text.findIndex(line => line.startsWith("▌   ┃ payments "));
    assert.ok(top >= 0, "the title row of a team that fits stays on screen");
    assert.deepEqual([text[top + 1]!.slice(0, 7), text[top + 2]!.slice(0, 7), text[top + 3]], ["▌   ┣━ ", "▌   ┃  ", "▌   ┗━ ✓ 2 reported  IM IM  ❦"]);
  }
});

test("`l` before the swarm has loaded opens no log, whether the first refresh is slow or fails", async () => {
  for (const mode of ["slow", "failing"] as const) {
    for (const origin of ["home", "board"] as const) {
      const fixture = withoutPrompt(swarmFixture(Date.now()));
      const team = teamOf(fixture, "fix-login"), worker = team.members[2]!;
      let blocked = true, release = () => {};
      const gate = new Promise<void>(resolve => { release = resolve; });
      const { api } = hostApi(fixture, async path => {
        if (path !== "/sessions" || !blocked) return undefined;
        if (mode === "failing") throw new Error("host unreachable");
        await gate;
        return undefined;
      });
      const shown = mode === "failing" ? "Update failed: host unreachable" : "Reading the swarm from the host…";
      const runtime = origin === "home" ? { selected: `team:${team.id}`, member: worker.memberId } : { teamId: team.id, member: worker.memberId };
      const log = { kind: "log", teamId: team.id, member: worker.memberId };
      await withPlainColor(() => withScreen(api, runtime, async ({ latest, press, screen }) => {
        let settled = false;
        screen.then(() => { settled = true; }, () => { settled = true; });
        try {
          await waitUntil(() => latest().includes(shown), `${mode} ${origin}: no swarm is loaded yet`);
          press("l");
          await sleep(60);
          assert.equal(settled, false, `${mode} ${origin}: nothing is handed off before the swarm loads`);
          assert.ok(latest().includes(shown) && !latest().includes(PICK_NOTICE), `${mode} ${origin}: the screen keeps its notice`);
        } finally {
          blocked = false;
          release();
        }
        const title = origin === "home" ? "▌ ┃ fix-login" : 'Swarm "fix-login"';
        await waitUntil(() => latest().includes(title) && latest().includes("▸[IM ○ waiting] implementer 3"), `${mode} ${origin}: the member is selected once the swarm loads`);
        press("l");
        assert.deepEqual(await screen, origin === "home" ? { ...log, home: true } : log);
      }));
    }
  }
});

test("a board opened without a member keeps the member it first showed after that member folds", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  const { api } = hostApi(fixture);
  await withPlainColor(() => withScreen(api, { teamId: team.id }, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes("▸[PM ○ waiting] project-manager 1") && latest().includes("▸ Project manager · project-manager 1 · waiting"), "the board opens on its first seat");
    team.members[0]!.status = "reported";
    await waitUntil(() => latest().includes("✓ 2 reported") && latest().includes("PM♛▸") && latest().includes("▸ Project manager · project-manager 1 · reported"), "the member that reported stays selected");
    assert.ok(!latest().includes("▸["));
    press("l");
    assert.deepEqual(await screen, { kind: "log", teamId: team.id, member: team.members[0]!.memberId });
  }));
});

test("a narrow board header keeps the hold or closing word whole and wraps it to its own rows", () => {
  const { snapshot, closed } = heldBoards();
  assert.deepEqual(head(snapshot, "search-index", 100), [
    "stage plan › scout › (build) › integ › check › review › ship · paused · ENG-123 · cycle 3", "▸ Implementer (implementer 3) is waiting for you in its session.",
  ]);
  assert.deepEqual(head(snapshot, "search-index", 60, "truecolor"), [
    "▀▀▀▀▀▀▀ stage build 3/7 · paused · ENG-123 · cycle 3", "        ▸ Implementer (implementer 3) is waiting for you in…",
  ]);
  assert.equal(head(snapshot, "search-index", 40, "truecolor")[0], "▀▀▀▀▀▀▀ stage build 3/7 · paused · ENG-…");
  assert.deepEqual(head(snapshot, "search-index", 24, "truecolor"), ["▀▀▀▀▀▀▀ stage build 3/7…", "        paused", "        ▸ Implementer (…"]);
  assert.deepEqual(head(snapshot, "search-index", 24), ["stage (build) 3/7 · ENG…", "paused", "▸ Implementer (implemen…"]);
  assert.deepEqual(head(snapshot, "search-index", 16), ["stage (build) 3…", "paused", "▸ Implementer (…"]);

  assert.deepEqual(head(snapshot, "rate-limits", 100), ["stage (plan) 1/7 · merge reported (agent report) · ENG-456 · cycle 12"]);
  assert.deepEqual(head(snapshot, "rate-limits", 60), ["stage (plan) 1/7 · merge reported (agent report) · ENG-456 …"]);
  assert.deepEqual(head(snapshot, "rate-limits", 40), ["stage (plan) 1/7 · ENG-456 · cycle 12", "merge reported (agent report)"]);
  assert.deepEqual(head(snapshot, "rate-limits", 24), ["stage (plan) 1/7 · ENG-…", "merge reported (agent", "report)"]);
  assert.deepEqual(head(snapshot, "rate-limits", 16), ["stage (plan) 1/7", "merge reported", "(agent report)"]);

  assert.deepEqual([head(closed, "rate-limits", 100), head(closed, "rate-limits", 16)], [["merge reported (agent report)"], ["merge reported", "(agent report)"]]);
  const text = homeOf(snapshot, { width: 140 }).join("\n");
  assert.match(text, /^┃ search-index {2}plan›scout›\(build\)›integ›check›review›ship · paused · ENG-123 · cycle 3 · \$1\.70 · branch search-index$/m);
});

test("the plain selection marker sits in the cell before the seat and survives a 20-column terminal", () => {
  const snapshot = snapshotOf(swarmFixture(NOW));
  const stop = swarmHome(snapshot, NOW).stops.find(item => item.title === "search-index")!;
  const seats = memberSeats(stop);
  for (const width of [20, 24, 40, 80, 200]) {
    for (const seat of seats) {
      const text = homeOf(snapshot, { width, interactive: true, selected: stop.key, member: seat.key }).join("\n");
      assert.equal(text.split("▸[").length - 1, 1, `one marker at ${width} columns`);
      assert.ok(text.includes(`▸[${seat.agent.role} ${STATE_MARK[seat.agent.state].mark}`), `${seat.task} is marked at ${width} columns`);
    }
    assert.ok(!homeOf(snapshot, { width, interactive: true, selected: stop.key }).join("\n").includes("▸["), `no marker without a selected seat at ${width} columns`);
  }
  const narrow = homeOf(snapshot, { width: 20, interactive: true, selected: stop.key, member: seats[2]!.key });
  assert.ok(narrow.includes("▌ ┣━▸[IM ◆ needs …"));
  const wide = homeOf(snapshot, { width: 200, interactive: true, selected: stop.key, member: seats[1]!.key }).join("\n");
  assert.match(wide, /♛ · Opus xhigh · now +▸\[IM ● working\] implementer 2 · Luna high · now {2,}\[IM ◆ needs you\] implementer 3 /);
});

test("the board header shortens the stage track before it cuts the issue or the cycle", () => {
  const { snapshot } = heldBoards();
  const facts = " · paused · ENG-123 · cycle 3", closing = " · merge reported (agent report) · ENG-456 · cycle 12";
  assert.equal(head(snapshot, "search-index", 95, "truecolor")[0], `▀▀▀▀▀▀▀ stage plan › scout › build › integ › check › review › ship${facts}`);
  for (const width of [94, 80]) assert.equal(head(snapshot, "search-index", width, "truecolor")[0], `▀▀▀▀▀▀▀ stage build 3/7${facts}`);
  assert.equal(head(snapshot, "search-index", 80)[0], `stage (build) 3/7${facts}`);
  assert.deepEqual(head(snapshot, "rate-limits", 113), [`stage (plan) › scout › build › integ › check › review › ship${closing}`]);
  assert.deepEqual(head(snapshot, "rate-limits", 112), [`stage (plan) 1/7${closing}`]);
});

test("the status word of a 12-column board header takes four rows without clipping", () => {
  const { snapshot, closed } = heldBoards();
  assert.deepEqual(head(snapshot, "rate-limits", 12), ["stage (plan)", "merge", "reported", "(agent", "report)"]);
  assert.deepEqual(head(closed, "rate-limits", 12), ["merge", "reported", "(agent", "report)"]);
  assert.deepEqual(head(snapshot, "search-index", 12), ["stage (buil…", "paused", "▸ Implement…"]);
});

test("a body of one or two rows shows the selected team or seat instead of a scroll indicator", () => {
  const snapshot = snapshotOf(crowded());
  const stop = swarmHome(snapshot, NOW).stops.find(item => item.title === "search-index")!;
  const seats = memberSeats(stop);
  for (const color of ["truecolor", "none"] as const) {
    const draw = (height?: number, member?: string) => homeOf(snapshot, { width: 80, height, color, interactive: true, selected: stop.key, member });
    const above = draw().findIndex(line => strip(line).startsWith("─")) + 1, must = color === "none" ? 1 : 2;
    const body = (room: number, member?: string) => draw(above + room + 2, member).slice(above, -2);
    for (const room of [1, 2, 3, 4, 5]) {
      const idle = body(room).map(strip);
      assert.equal(idle.length, room);
      assert.ok(idle[0]!.startsWith("▌ ┃ search-index "), `${color} ${room}: the title row leads when no seat is selected`);
      assert.equal(idle.filter(line => /^ {2}↓ \d+ more lines$/.test(line)).length, room > 1 ? 1 : 0);
      for (const seat of seats) {
        const lines = body(room, seat.key), text = lines.map(strip);
        const look = STATE_MARK[seat.agent.state];
        const row = color === "none"
          ? text.findIndex(line => line.includes(`▸[${seat.agent.role} ${look.mark} ${seat.status}] ${seat.task}`))
          : lines.findIndex(line => line.includes(`m${seat.agent.role}\x1b[0m \x1b[1;7m${seat.task}\x1b[0m`));
        assert.equal(lines.length, room);
        assert.ok(row >= 0, `${color} ${room}: ${seat.task} is on screen`);
        if (room >= must) assert.ok(text[row + must - 1]!.includes(`${look.mark} ${seat.status}`), `${color} ${room}: ${seat.task} shows its state`);
      }
      const last = body(room, seats.at(-1)!.key).map(strip);
      const marks = last.filter(line => /^ {2}[↑↓] \d+ more lines?$/.test(line));
      assert.deepEqual(marks.map(line => line[2]), ["↑", "↓"].slice(0, Math.max(0, room - must)), `${color} ${room}: indicators take only the rows the seat leaves`);
    }
    const final = swarmHome(snapshot, NOW).stops.at(-1)!;
    const ending = (height?: number) => homeOf(snapshot, { width: 80, height, color, interactive: true, selected: final.key }).slice(above, -2).map(strip);
    const whole = ending();
    for (const room of [4, 5, 6]) {
      assert.deepEqual(ending(above + room + 2), [`  ↑ ${whole.length - room + 1} more lines`, ...whole.slice(1 - room)], `${color} ${room}: the last stop ends the body with no indicator below it`);
    }
  }
});
