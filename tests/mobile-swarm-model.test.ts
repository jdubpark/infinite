import test from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { AGENT_STATES, MONKEY_COLORS, MONKEY_FURS, allAgents, buildSwarm, findUnit, monkeyFur, monkeyPixels, type Agent, type MonkeyKind, type SwarmModel } from "@infinite/attention/swarm";
import type { TeamEntryHead, TeamEntryPage } from "../apps/mobile/src/api/client.ts";
import { boardMessage, boardPosts, boardTasks, emptyPosts, latestPosts, POSTS_PAGE, POSTS_SWEEP_MS, readPosts, rosterLine, taskProgress } from "../apps/mobile/src/features/swarm/board-model.ts";
import {
  NEW_TRACK, feedNotes, feedState, freshness, liveRead, missionInput, nextLifecycle, partialLabel, payloadRead, readFailed, readSucceeded, sharedFeed, shownFeeds, swarmView,
  type Feed, type FeedKey, type FeedRead, type FeedSource, type FeedState,
} from "../apps/mobile/src/features/swarm/freshness.ts";
import {
  ALERT, BANANA, PIXEL_INK, SEAT, furInk, markColor, monkeySprite, nameRoom, pixelPaths, pixelRuns, rgbHex, seatRows, seatSpan, seatWidth, spriteBlinks, swarmPalette,
  type PixelRun, type Scheme,
} from "../apps/mobile/src/features/swarm/look.ts";
import {
  buildTrees, costLabel, emptyLine, foldedLabel, foldedLine, furOrder, goalRows, heldRows, heroLine, monkeyFacts, monkeyTarget, quietRows, seatName, seating, routineRows, seenWord, showsTotals, stateCounts, swarmSummary, toMonkey, treeMonkeys, unitMonkeys,
  type SwarmRoutine, type SwarmTeamRow,
} from "../apps/mobile/src/features/swarm/model.ts";
import type { ProductGoal } from "../apps/mobile/src/features/teams/model.ts";
import { buildLanes } from "../apps/mobile/src/features/swarm/lanes.ts";
import { swarmFixture } from "./fixtures/web-swarm-data.ts";

const fixture = swarmFixture();
const model = buildSwarm({ sessions: fixture.sessions, teams: fixture.teams, missions: fixture.missions, now: fixture.now });
const empty = buildSwarm({ sessions: [], teams: [], missions: [], now: fixture.now });
const rows: SwarmTeamRow[] = fixture.teams.map(team => ({ ...team, branch: team.title === "api" ? " infinite/team/api " : undefined }));
const context = { teams: rows, projectName: (id: string) => id, now: fixture.now };
const STATUS_WORDS = ["working", "waiting", "queued", "needs you", "in review", "reported", "stopped", "fault"];

function appTokens() {
  const native = new URL("./fixtures/mobile-push-native.ts", import.meta.url).href;
  nodeModule.registerHooks({
    resolve: (specifier, hookContext, next) => specifier === "react-native" ? { url: native, shortCircuit: true } : next(specifier, hookContext),
  });
  const require = nodeModule.createRequire(import.meta.url);
  return (require("../apps/mobile/src/theme.ts") as typeof import("../apps/mobile/src/theme.ts")).theme.colors;
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map(channel => {
    const share = channel / 255;
    return share <= 0.03928 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light! + 0.05) / (dark! + 0.05);
}

function redraw(runs: readonly PixelRun[], columns: number, rows: number): (string | null)[][] {
  const grid: (string | null)[][] = Array.from({ length: rows }, () => Array.from({ length: columns }, () => null));
  for (const run of runs) for (let y = run.y; y < run.y + run.height; y += 1) for (let x = run.x; x < run.x + run.width; x += 1) {
    assert.equal(grid[y]![x], null, "two runs cover one pixel");
    grid[y]![x] = run.fill;
  }
  return grid;
}

test("trees that wait on the owner come first, then trees with a fault, and the model order holds inside each rank", () => {
  for (const source of [model, { ...model, live: [...model.live].reverse() } satisfies SwarmModel]) {
    const trees = buildTrees(source, context);
    const ranks = trees.map(tree => tree.rank);
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
    for (const rank of [0, 1, 2]) {
      const expected = source.live.filter(swarm => {
        const fault = allAgents(swarm).some(agent => agent.state === "fault");
        return (swarm.waiting > 0 ? 0 : fault ? 1 : 2) === rank;
      }).map(swarm => swarm.id);
      assert.deepEqual(trees.filter(tree => tree.rank === rank).map(tree => tree.id), expected);
    }
  }
  const pinned = buildTrees(model, context).filter(tree => tree.rank === 0).map(tree => tree.title);
  assert.ok(pinned.includes("fix-login") && pinned.includes("search-index"), pinned.join(", "));
});

test("a mission tree has its coordinator as the orchestrator, one branch per team with its git branch, and a row for each queued subtask", () => {
  const mission = buildTrees(model, context).find(tree => tree.kind === "mission");
  assert.ok(mission);
  assert.equal(mission.title, "checkout-v2");
  assert.deepEqual([mission.boss?.agent.role, mission.boss?.kind, mission.boss?.fur], ["MC", "orchestrator", 0]);
  assert.deepEqual(mission.branches.map(branch => branch.title).sort(), ["api", "emails", "payments", "web"]);
  const queued = mission.branches.at(-1)!;
  assert.deepEqual({ title: queued.title, status: queued.status, monkeys: queued.monkeys, teamId: queued.teamId }, { title: "emails", status: "Queued after api, payments", monkeys: [], teamId: undefined });
  for (const branch of mission.branches.slice(0, -1)) {
    assert.equal(branch.track?.length, 7);
    assert.ok(branch.track.filter(step => step.phase === "active").length <= 1);
    assert.ok(fixture.teams.some(team => team.id === branch.teamId));
    assert.equal(branch.branch, branch.title === "api" ? "infinite/team/api" : undefined);
    assert.deepEqual(branch.monkeys.map(monkey => monkey.kind === "orchestrator"), branch.monkeys.map(monkey => monkey.agent.role === "PM"));
  }
  const swarm = model.live.find(entry => entry.kind === "mission")!;
  assert.equal(mission.detail, `Mission · 3 teams · ${allAgents(swarm).length} agents`);
});

test("a monkey keeps the fur of its position in the team's member list, and its label uses status words only", () => {
  const monkeys = buildTrees(model, context).flatMap(treeMonkeys);
  assert.ok(monkeys.length === model.totals.agents);
  for (const monkey of monkeys) {
    assert.ok(STATUS_WORDS.includes(monkey.status), monkey.status);
    const team = fixture.teams.find(row => row.members.some(member => member.memberId === monkey.agent.id));
    if (team) assert.equal(monkey.fur, team.members.findIndex(member => member.memberId === monkey.agent.id), monkey.name);
  }
  const solo = monkeys.filter(monkey => monkey.agent.role === "SO");
  assert.deepEqual(solo.map(monkey => monkey.fur), solo.map(monkey => toMonkey(monkey.agent, new Map(), 0).fur));
  assert.equal(seenWord({ lastActivityAt: new Date(fixture.now - 5_000).toISOString() }, fixture.now), "active now");
  assert.equal(seenWord({ lastActivityAt: new Date(fixture.now - 240_000).toISOString() }, fixture.now), "active 4m ago");
  assert.equal(seenWord({}, fixture.now), "");
});

test("pixel runs redraw every shared sprite pixel for pixel, and the sprite is reused across frames that look the same", () => {
  for (const kind of ["member", "orchestrator"] satisfies MonkeyKind[]) for (const state of AGENT_STATES) for (const fur of [0, 3]) for (const frame of [0, 1, 2, 3]) {
    const grid = monkeyPixels(kind, monkeyFur(fur), state, frame);
    const sprite = monkeySprite(kind, fur, state, frame);
    assert.deepEqual(redraw(sprite.runs, sprite.columns, sprite.rows), grid.map(row => row.map(cell => cell ? rgbHex(cell) : null)), `${kind} ${state} fur ${fur} frame ${frame}`);
    assert.equal(monkeySprite(kind, fur + MONKEY_FURS.length, state, frame + 4), sprite);
  }
  assert.equal(spriteBlinks("needs-you"), true);
  assert.notDeepEqual(monkeySprite("member", 0, "needs-you", 0).runs, monkeySprite("member", 0, "needs-you", 2).runs);
  assert.equal(spriteBlinks("working"), false);
  const merged = pixelRuns([[[1, 2, 3], [1, 2, 3], null, [1, 2, 3]], [[1, 2, 3], [1, 2, 3], null, [9, 9, 9]], [null, [1, 2, 3], null, [9, 9, 9]]]);
  assert.deepEqual(merged, [
    { x: 0, y: 0, width: 2, height: 2, fill: "#010203" }, { x: 3, y: 0, width: 1, height: 1, fill: "#010203" },
    { x: 3, y: 1, width: 1, height: 2, fill: "#090909" }, { x: 1, y: 2, width: 1, height: 1, fill: "#010203" },
  ]);
  assert.deepEqual(pixelPaths(merged), [{ fill: "#010203", d: "M0 0h2v2h-2zM3 0h1v1h-1zM1 2h1v1h-1z" }, { fill: "#090909", d: "M3 1h1v2h-1z" }]);
  const cells = (kind: MonkeyKind) => monkeyPixels(kind, monkeyFur(0), "working").flat().filter(Boolean).length;
  for (const kind of ["member", "orchestrator"] satisfies MonkeyKind[]) assert.ok(monkeySprite(kind, 0, "working").runs.length * 3 < cells(kind) * 2, kind);
});

test("mini sprites redraw the shared mini pixels, and a needs-you mini monkey blinks its one alert pixel", () => {
  for (const kind of ["member", "orchestrator"] satisfies MonkeyKind[]) for (const state of AGENT_STATES) for (const frame of [0, 1, 2, 3]) {
    const grid = monkeyPixels(kind, monkeyFur(2), state, frame, "mini");
    const sprite = monkeySprite(kind, 2, state, frame, "mini");
    assert.deepEqual([sprite.columns, sprite.rows], [SEAT.columns, SEAT.rows], `${kind} ${state}`);
    assert.deepEqual(redraw(sprite.runs, sprite.columns, sprite.rows), grid.map(row => row.map(cell => cell ? rgbHex(cell) : null)), `${kind} ${state} frame ${frame}`);
    assert.notEqual(sprite, monkeySprite(kind, 2, state, frame), `${kind} ${state}: the mini sprite has its own cache entry`);
  }
  const alert = rgbHex(MONKEY_COLORS.alert);
  const lit = (frame: number) => redraw(monkeySprite("member", 0, "needs-you", frame, "mini").runs, SEAT.columns, SEAT.rows).flat().filter(cell => cell === alert).length;
  assert.deepEqual([lit(0), lit(2)], [1, 0]);
});

test("seat rows keep every monkey in order, fit the card, and leave each seat a 44 point wide target or wider", () => {
  const items = Array.from({ length: 11 }, (_, index) => index);
  for (const width of [100, seatWidth(), 280, 304, 328, 374, 720]) {
    const rows = seatRows(items, width);
    assert.deepEqual(rows.flat(), items);
    const span = seatSpan(width);
    assert.ok(span % SEAT.pixel === 0 && rows.every(row => row.length * span <= width), `width ${width} span ${span}`);
    assert.ok(span >= 44, `width ${width} span ${span}`);
    assert.ok(span >= seatWidth() - SEAT.pixel || rows.every(row => row.length === 1), `width ${width} span ${span}`);
  }
  assert.equal(seatRows(items, 304)[0]!.length, 3, "a 360 point phone seats three monkeys per row in a card");
  assert.deepEqual(seatRows([], 304), []);
});

test("active members take seats with needs-you first, and reported and stopped members fold into one row of role counts", () => {
  const monkeys = buildTrees(model, context).flatMap(treeMonkeys);
  const { seats, folded } = seating(monkeys);
  assert.ok(folded && seats.length + folded.count === monkeys.length);
  assert.ok(seats.every(monkey => monkey.agent.state !== "reported" && monkey.agent.state !== "stopped"));
  assert.ok(folded.monkeys.every(monkey => monkey.agent.state === "reported" || monkey.agent.state === "stopped"));
  const hot = seats.filter(monkey => monkey.agent.state === "needs-you").length;
  assert.ok(hot > 0 && seats.slice(0, hot).every(monkey => monkey.agent.state === "needs-you"));
  assert.deepEqual(seats.slice(hot).map(monkey => monkey.key), monkeys.filter(monkey => !["needs-you", "reported", "stopped"].includes(monkey.agent.state)).map(monkey => monkey.key));
  assert.equal(folded.roles.reduce((sum, item) => sum + item.count, 0), folded.count);
  assert.ok(folded.roles.every((item, index) => index === 0 || folded.roles[index - 1]!.count >= item.count));
  assert.equal(foldedLine(folded), folded.states.map(item => `${item.count} ${item.state}`).join(" · "));
  const states = ["reported", "reported", "stopped"] as const;
  const mixed = seating(states.map((state, index) => ({
    ...monkeys[index]!, agent: { ...monkeys[index]!.agent, state },
  }))).folded!;
  assert.match(foldedLabel(mixed, false), /^2 reported, 1 stopped\. .*Show them$/);
  assert.doesNotMatch(foldedLabel(folded, false), /finished/i);
  assert.match(foldedLabel(folded, true), /Hide them$/);
  assert.deepEqual(seating(seats), { seats });
  assert.deepEqual(seating([]), { seats: [] });
});

test("an orchestrator shows its short role when its name does not fit the seat, and every other name stays whole", () => {
  const mission = buildTrees(model, context).find(tree => tree.kind === "mission")!;
  const manager = mission.branches[0]!.monkeys.find(monkey => monkey.agent.role === "PM")!;
  const member = mission.branches[0]!.monkeys.find(monkey => monkey.kind === "member")!;
  const seat = nameRoom(seatSpan(304), SEAT.pixel, true), plain = nameRoom(seatSpan(304), SEAT.pixel, false);
  assert.ok(plain > seat && seat > 0);
  assert.deepEqual([manager.name, seatName(manager, seat), seatName(manager, 200)], ["project-manager 1", "PM", "project-manager 1"]);
  assert.deepEqual([seatName(mission.boss!, seat), seatName(mission.boss!, 200)], ["MC", mission.boss!.name]);
  assert.equal(seatName({ ...manager, name: "Lead" }, seat), "Lead");
  assert.equal(seatName({ ...member, name: "a member with a very long title" }, plain), "a member with a very long title");
  assert.deepEqual([seatName({ ...member, name: "implementer 12" }, plain), seatName({ ...member, name: "implementer 12" }, 200)], [`${member.agent.role} 12`, "implementer 12"]);
});

test("text, monkey names, state marks and badges keep their contrast in the light and the dark scheme", { skip: typeof nodeModule.registerHooks !== "function" && "module.registerHooks requires Node 22.15+" }, () => {
  const tokens = appTokens();
  for (const scheme of ["light", "dark"] satisfies Scheme[]) {
    const palette = swarmPalette(tokens, scheme);
    for (const [name, ink, surface] of [
      ["ink on canvas", palette.ink, palette.canvas], ["muted on canvas", palette.mutedInk, palette.canvas],
      ["ink on card", palette.ink, palette.card], ["muted on card", palette.mutedInk, palette.card], ["muted on hot card", palette.mutedInk, palette.cardHot],
      ["hot on card", palette.hot, palette.card], ["hot on hot card", palette.hot, palette.cardHot], ["hot on canvas", palette.hot, palette.canvas],
      ["reached on card", palette.reached, palette.card], ["reached on hot card", palette.reached, palette.cardHot], ["reached on canvas", palette.reached, palette.canvas],
    ] as const) {
      assert.ok(contrast(ink, surface) >= 4.5, `${scheme}: ${name} is ${contrast(ink, surface).toFixed(2)}`);
    }
    assert.ok(contrast(palette.ink, palette.seatHot) >= 4.5, `${scheme}: ink on a needs-you seat`);
    for (const surface of [palette.canvas, palette.card, palette.cardHot, palette.seatHot]) {
      MONKEY_FURS.forEach((_, fur) => assert.ok(contrast(furInk(fur, palette), surface) >= 4.5, `${scheme}: fur ${fur} name is ${contrast(furInk(fur, palette), surface).toFixed(2)}`));
      for (const state of AGENT_STATES) assert.ok(contrast(markColor(state, palette), surface) >= 3, `${scheme}: ${state} mark is ${contrast(markColor(state, palette), surface).toFixed(2)}`);
    }
  }
  assert.ok(contrast(PIXEL_INK, BANANA) >= 4.5 && contrast(PIXEL_INK, ALERT) >= 4.5);
});

test("a tree's cost says when it is a lower bound and when nothing was measured", () => {
  assert.equal(costLabel(undefined, 0), undefined);
  assert.deepEqual(costLabel(1.5, 0), { text: "$1.50", spoken: "$1.50" });
  assert.deepEqual(costLabel(1.5, 2), { text: "≥ $1.50", spoken: "at least $1.50" });
  assert.deepEqual(costLabel(undefined, 2), { text: "—", spoken: "cost not measured" });
  assert.deepEqual(costLabel(0, 1), { text: "—", spoken: "cost not measured" });
});

test("the summary strip always counts needs-you and working, and hides other states at zero", () => {
  assert.deepEqual(stateCounts(empty).map(item => [item.state, item.count]), [["needs-you", 0], ["working", 0]]);
  const counts = stateCounts(model);
  assert.equal(counts[0]!.state, "needs-you");
  assert.equal(counts[1]!.state, "fault");
  assert.ok(counts.every(item => item.count === model.totals.byState[item.state] && item.count > 0 && STATUS_WORDS.includes(item.label)));
  assert.equal(counts.reduce((sum, item) => sum + item.count, 0), model.totals.agents);
});

test("a needs-you monkey opens the decision queue when the host serves one and its own session otherwise, and any other monkey opens its detail card", () => {
  assert.deepEqual(monkeyTarget({ state: "needs-you", sessionId: "s1" }, true), { kind: "decisions" });
  assert.deepEqual(monkeyTarget({ state: "needs-you", sessionId: "s1" }, false), { kind: "session", id: "s1" });
  assert.equal(monkeyTarget({ state: "needs-you" }, false), undefined);
  assert.equal(monkeyTarget({ state: "working", sessionId: "s2" }, true), undefined);
  assert.equal(monkeyTarget({ state: "reported", sessionId: "s3" }, false), undefined);
});

test("the detail card names role, status, title, model and cost, calls a reported agent reported, and says when cost was not measured", () => {
  const agent: Agent = {
    id: "m1", sessionId: "s1", swarmId: "t1", role: "IM", state: "reported", earlier: true, limited: false, stalled: false, spinnerOnly: false, observable: true,
    title: "implementer 2", provider: "claude", model: "Sonnet high", costUsd: 0.34, lastActivityAt: new Date(fixture.now - 120_000).toISOString(),
  };
  assert.deepEqual(monkeyFacts(toMonkey(agent, new Map([["m1", 4]]), fixture.now)), [
    { label: "Role", value: "Implementer" }, { label: "Status", value: "reported · earlier revision" }, { label: "Title", value: "implementer 2" },
    { label: "Model", value: "Sonnet high · claude" }, { label: "Cost", value: "$0.34" }, { label: "Last activity", value: "active 2m ago" },
  ]);
  const unmeasured = monkeyFacts(toMonkey({ ...agent, costUsd: undefined, model: undefined, lastActivityAt: undefined }, new Map(), fixture.now));
  assert.deepEqual(unmeasured.slice(3), [{ label: "Model", value: "claude" }, { label: "Cost", value: "not measured" }]);
  const row = quietRows(model, fixture.now).find(entry => entry.title === "rate-limits");
  assert.deepEqual([row?.detail, row?.tone, row?.open?.kind], ["Merge reported · 5h", "calm", "team"]);
});

test("goal rows leave closed goals out and put goals that need the owner first", () => {
  const goal = (id: string, status: ProductGoal["status"], updatedAt: string, extra: Partial<ProductGoal> = {}) =>
    ({ id, title: id, status, updatedAt, cycles: [], ...extra }) as ProductGoal;
  const goals = goalRows([
    goal("older", "running", "2026-11-01T00:00:00.000Z"),
    goal("done", "achieved", "2026-11-05T00:00:00.000Z"),
    goal("standing", "running", "2026-11-03T00:00:00.000Z", { standing: { shape: "objective", cadenceMinutes: 360 }, cycles: [{}, {}, {}] as ProductGoal["cycles"] }),
    goal("stuck", "blocked", "2026-10-20T00:00:00.000Z"),
    goal("dropped", "cancelled", "2026-11-06T00:00:00.000Z"),
  ]);
  assert.deepEqual(goals.map(row => [row.key, row.tone]), [["stuck", "hot"], ["standing", "live"], ["older", "live"]]);
  assert.equal(goals[1]!.detail, "Standing · every 6 h · Working · 3 cycles");
  assert.deepEqual(goals[0]!.open, { kind: "goal", id: "stuck" });
});

test("routine rows leave ended routines out, put a blocked routine first, and open the goal of the current or latest run", () => {
  const routine = (id: string, status: SwarmRoutine["status"], extra: Partial<SwarmRoutine> = {}): SwarmRoutine => ({
    id, status, goal: { title: id }, intervalMinutes: 1440, maxOccurrences: 3, nextRunAt: "2026-11-14T09:00:00.000Z", occurrences: [], ...extra,
  });
  const routines = routineRows([
    routine("nightly", "scheduled"),
    routine("finished", "completed", { occurrences: [{ goalId: "g0", startedAt: "2026-11-01T09:00:00.000Z", endedAt: "2026-11-01T10:00:00.000Z" }] }),
    routine("sweep", "running", { intervalMinutes: 360, maxOccurrences: 4, activeGoalId: "g2",
      occurrences: [{ goalId: "g1", startedAt: "2026-11-12T09:00:00.000Z", endedAt: "2026-11-12T10:00:00.000Z" }, { goalId: "g2", startedAt: "2026-11-13T09:00:00.000Z" }] }),
    routine("stuck", "blocked", { reason: "Project is halted", maxOccurrences: 5, occurrences: [{ goalId: "g3", startedAt: "2026-11-10T09:00:00.000Z", endedAt: "2026-11-10T09:30:00.000Z" }] }),
    routine("gone", "expired"),
    routine("dropped", "cancelled"),
  ], () => "Nov 14, 09:00");
  assert.deepEqual(routines.map(row => [row.key, row.tone, row.detail, row.open]), [
    ["stuck", "hot", "Blocked · Project is halted · 1 of 5 runs started", { kind: "goal", id: "g3" }],
    ["sweep", "live", "Running · every 6 h · 2 of 4 runs started", { kind: "goal", id: "g2" }],
    ["nightly", "calm", "Scheduled · every 1 d · next Nov 14, 09:00 · 0 of 3 runs started", undefined],
  ]);
});

test("the team board lists each task with its owner and the owner's status, and counts integrated tasks", () => {
  const team = fixture.teams.find(row => row.title === "api")!;
  const order = furOrder([team]), monkeys = unitMonkeys(findUnit(model, team.id)!, order, fixture.now);
  const tasks = boardTasks(team, monkeys, order);
  assert.deepEqual(tasks.map(task => [task.title, task.status, task.tone]), [
    ["orders-routes", "In progress", "active"], ["cart-totals", "In progress", "active"], ["tax-rules", "In progress", "active"], ["schema", "Integrated", "integrated"],
  ]);
  for (const [index, task] of tasks.entries()) {
    const member = team.members.find(row => row.memberId === team.tasks[index]!.memberId)!;
    assert.deepEqual([task.owner?.name, task.owner?.fur], [member.title, team.members.indexOf(member)]);
    assert.ok(STATUS_WORDS.includes(task.owner!.status!));
  }
  assert.equal(tasks[3]!.owner?.status, "reported");
  assert.equal(taskProgress(team.tasks), "1 of 4 tasks integrated");
  assert.equal(rosterLine(monkeys, "main"), `${monkeys.length} members, ${monkeys.filter(monkey => ["waiting", "queued"].includes(monkey.agent.state)).length} waiting · on the trunk main`);
  assert.deepEqual(boardTasks({ tasks: [{ id: "t", title: "Unowned", status: "pending" }], members: [] }, [], order)[0], { key: "t", title: "Unowned", status: "To do", tone: "idle", owner: undefined });
});

test("team posts come oldest first with their author, authority and state, and the message shows the recorded body", () => {
  const head = (seq: number, extra: Partial<TeamEntryHead>): TeamEntryHead => ({
    entryId: `e${seq}`, seq, revision: 1, at: "2026-11-13T12:00:00.000Z", kind: "finding", author: "member", authority: "claim", summary: `post ${seq}`, bodyBytes: 10, state: "active", ...extra,
  });
  const members = [{ memberId: "m0", title: "coordinator" }, { memberId: "m1", title: "scout 2" }];
  const posts = boardPosts([
    head(3, { author: "host", authority: "receipt", kind: "check" }),
    head(1, { authorMemberId: "m1", state: "superseded" }),
    head(2, { author: "owner", authority: "direction", kind: "direction" }),
    head(4, { authorMemberId: "gone", authorRole: "reviewer" }),
  ], members, furOrder([{ members: members.map(member => ({ ...member, sessionId: "", role: "scout", revision: 1, status: "running" })) }]), () => "12:00");
  assert.deepEqual(posts.map(post => [post.seq, post.author, post.fur, post.kind, post.authority, post.state]), [
    [1, "scout 2", 1, "finding", "Agent claim", "superseded"], [2, "Owner", undefined, "direction", "Owner direction", "active"],
    [3, "Host", undefined, "check", "Host receipt", "active"], [4, "Reviewer", undefined, "finding", "Agent claim", "active"],
  ]);
  assert.deepEqual(latestPosts(posts, 3), { shown: posts.slice(1), earlier: 1 });
  const pending = boardMessage(posts[0]!, undefined);
  assert.deepEqual(pending, { heading: "scout 2 · finding · 12:00 · Agent claim · superseded", facts: [{ label: "Summary", value: "post 1" }], output: undefined });
  const full = boardMessage(posts[2]!, { summary: "Checks passed", question: "Merge now?", output: "x".repeat(5000) });
  assert.deepEqual(full.facts, [{ label: "Summary", value: "Checks passed" }, { label: "Question", value: "Merge now?" }]);
  assert.ok(full.output!.startsWith("x".repeat(4000)) && full.output!.endsWith("output cut at 4000 characters"));
});

test("the post feed reads forward from its cursor, and a sweep that resumes across polls picks up a post the host withdrew later", async () => {
  const hosted: TeamEntryHead[] = [];
  const post = (count: number) => {
    for (let index = 0; index < count; index += 1) {
      const seq = hosted.length + 1;
      hosted.push({ entryId: `e${seq}`, seq, revision: 1, at: "2026-11-13T12:00:00.000Z", kind: "finding", author: "member", authority: "claim", summary: `post ${seq}`, bodyBytes: 10, state: "active" });
    }
  };
  const asked: number[] = [];
  const read = async (since: number): Promise<TeamEntryPage> => {
    asked.push(since);
    const rest = hosted.filter(entry => entry.seq > since), entries = rest.slice(0, POSTS_PAGE).map(entry => ({ ...entry }));
    return { entries, cursor: entries.at(-1)?.seq ?? since, more: rest.length > entries.length };
  };
  const reads = () => asked.splice(0);

  post(230);
  let feed = await readPosts(emptyPosts("team"), read, 1_000);
  assert.deepEqual([feed.entries.length, feed.cursor, reads()], [230, 230, [0, 100, 200]]);
  assert.deepEqual(feed.entries.map(entry => entry.seq), hosted.map(entry => entry.seq));

  post(3);
  hosted[4]!.state = "withdrawn";
  feed = await readPosts(feed, read, 6_000);
  assert.deepEqual([feed.entries.length, feed.entries[4]!.state, reads()], [233, "active", [230]]);
  feed = await readPosts(feed, read, 1_000 + POSTS_SWEEP_MS);
  assert.deepEqual([feed.entries.length, feed.entries[4]!.state, reads()], [233, "withdrawn", [233, 0, 100, 200]]);
  feed = await readPosts(feed, read, 2_000 + POSTS_SWEEP_MS);
  assert.deepEqual(reads(), [233]);

  post(467);
  feed = await readPosts(feed, read, 3_000 + POSTS_SWEEP_MS);
  assert.deepEqual([feed.entries.length, feed.cursor, reads()], [700, 700, [233, 333, 433, 533, 633]]);
  hosted[649]!.state = "superseded";
  feed = await readPosts(feed, read, 1_000 + 2 * POSTS_SWEEP_MS);
  assert.deepEqual([feed.revalidateCursor, feed.entries[649]!.state, reads()], [500, "active", [700, 0, 100, 200, 300, 400]]);
  feed = await readPosts(feed, read, 1_500 + 2 * POSTS_SWEEP_MS);
  assert.deepEqual([feed.revalidateCursor, feed.entries[649]!.state, reads()], [0, "superseded", [700, 500, 600]]);

  hosted[0]!.state = "withdrawn";
  feed = await readPosts(feed, read, 2_000 + 2 * POSTS_SWEEP_MS, true);
  assert.equal(feed.entries[0]!.state, "withdrawn");
});

test("a feed is fresh while its read succeeds, reading inside the grace period, stale when it holds earlier data and failed when it holds none", () => {
  assert.equal(feedState({ online: true, stale: false, held: true }), "fresh");
  assert.equal(feedState({ online: true, stale: false, held: false }), "fresh");
  assert.equal(feedState({ online: false, stale: false, held: true }), "reading");
  assert.equal(feedState({ online: false, stale: false, held: false }), "reading");
  assert.equal(feedState({ online: false, stale: true, held: true }), "stale");
  assert.equal(feedState({ online: false, stale: true, held: false }), "failed");
});

test("the header is live only when every shown feed is fresh, offline when the agents feed is behind, and partly offline when only another feed is behind", () => {
  const states: FeedState[] = ["fresh", "reading", "stale", "failed"];
  const keys: FeedKey[] = ["teams", "missions", "goals", "routines"];
  const behind = (state: FeedState) => state === "stale" || state === "failed";
  let live = 0;
  for (let code = 0; code < states.length ** (keys.length + 1); code += 1) {
    const pick = (place: number) => states[Math.floor(code / states.length ** place) % states.length]!;
    const primary: Feed = { key: "agents", state: pick(0) };
    const others: Feed[] = keys.map((key, index) => ({ key, state: pick(index + 1) }));
    const result = freshness(primary, others);
    const all = [primary, ...others].map(feed => feed.state);
    assert.equal(result.status === "live", all.every(state => state === "fresh"), all.join(","));
    assert.equal(result.status === "offline", behind(primary.state), all.join(","));
    assert.equal(result.status === "partial", !behind(primary.state) && others.some(feed => behind(feed.state)), all.join(","));
    assert.deepEqual(result.behind, behind(primary.state) ? [] : others.filter(feed => behind(feed.state)), all.join(","));
    live += Number(result.status === "live");
  }
  assert.equal(live, 1);
  assert.equal(freshness({ key: "agents", state: "reading" }, [{ key: "goals", state: "fresh" }]).status, "pending");
  assert.equal(freshness({ key: "team", state: "fresh" }, [{ key: "agents", state: "fresh" }, { key: "posts", state: "stale" }]).status, "partial");
  assert.equal(freshness({ key: "team", state: "fresh" }, [{ key: "agents", state: "failed" }, { key: "posts", state: "fresh" }]).status, "partial");
});

test("a feed the host does not serve stays out of the header, and each feed that is behind gets its own note", () => {
  const down = { online: false, stale: true };
  const hidden = shownFeeds([
    { key: "teams", shown: true, online: true, stale: false, held: true },
    { key: "missions", shown: false, ...down, held: false },
    { key: "goals", shown: false, ...down, held: true },
  ]);
  assert.deepEqual(hidden, [{ key: "teams", state: "fresh" }]);
  assert.equal(freshness({ key: "agents", state: "fresh" }, hidden).status, "live");

  const shown = shownFeeds([
    { key: "teams", shown: true, ...down, held: true },
    { key: "missions", shown: true, ...down, held: true },
    { key: "goals", shown: true, ...down, held: false },
    { key: "routines", shown: true, online: false, stale: false, held: true },
  ]);
  const result = freshness({ key: "agents", state: "fresh" }, shown);
  assert.equal(result.status, "partial");
  assert.deepEqual(feedNotes(result.behind), {
    teams: "Teams unavailable. Showing the last known teams.",
    missions: "Missions unavailable. Showing the last known grouping.",
    goals: "Goals unavailable.",
  });
  assert.equal(partialLabel(result.behind), "Partly offline. Unavailable: teams, missions, goals.");
  assert.deepEqual(feedNotes(freshness({ key: "agents", state: "stale" }, shown).behind), {});

  const board = freshness({ key: "team", state: "fresh" }, shownFeeds([
    { key: "agents", shown: true, ...down, held: true },
    sharedFeed("posts", down, undefined),
  ]));
  assert.deepEqual(feedNotes(board.behind), { agents: "Agent states unavailable. Showing the last known states.", posts: "Posts unavailable." });
});

test("a host that does not share routines or posts is not a failed read, and a failed read keeps the last list with a note", () => {
  const down = { online: false, stale: true }, up = { online: true, stale: false };
  const header = (source: ReturnType<typeof sharedFeed>) => freshness({ key: "agents", state: "fresh" }, shownFeeds([source]));
  for (const read of [up, down]) {
    const unshared = header(sharedFeed("routines", read, null));
    assert.deepEqual([unshared.status, feedNotes(unshared.behind)], ["live", {}]);
    assert.deepEqual(header(sharedFeed("posts", read, null)).behind, []);
  }
  const failed = header(sharedFeed("routines", down, undefined));
  assert.deepEqual([failed.status, feedNotes(failed.behind)], ["partial", { routines: "Routines unavailable." }]);
  const kept = header(sharedFeed("routines", down, []));
  assert.deepEqual([kept.status, feedNotes(kept.behind)], ["partial", { routines: "Routines unavailable. Showing the last known routines." }]);
  const posts = header(sharedFeed("posts", down, [{}]));
  assert.deepEqual(feedNotes(posts.behind), { posts: "Posts unavailable. Showing the last known posts." });
  assert.equal(header(sharedFeed("routines", up, [])).status, "live");
  assert.equal(header(sharedFeed("routines", { online: false, stale: false }, undefined)).status, "pending");
});

test("a failed missions read keeps mission teams under their mission, without mission details and without counting their decisions as waiting on the owner", () => {
  const missionId = fixture.missions[0]!.id;
  const teams: SwarmTeamRow[] = fixture.teams.map(team => team.title === "payments" ? { ...team, decisions: [{ id: "open", revision: team.revision }] } : team);
  const owned = teams.filter(team => team.missionId === missionId).map(team => team.id).sort();
  const build = (missions: typeof fixture.missions, list = teams) => buildSwarm({ sessions: fixture.sessions, teams: list, missions, now: fixture.now });
  const standalone = (source: SwarmModel) => source.live.filter(swarm => swarm.kind === "team" && owned.includes(swarm.id)).length;
  const read = build(fixture.missions), regrouped = build([]);
  assert.deepEqual([standalone(read), standalone(regrouped)], [0, 3]);
  assert.equal(regrouped.totals.waitingOnPerson, read.totals.waitingOnPerson + 1);

  const input = missionInput([], teams, false);
  assert.deepEqual([...input.unread], [missionId]);
  const kept = build(input.missions);
  const swarm = kept.live.find(entry => entry.kind === "mission");
  assert.ok(swarm && swarm.kind === "mission");
  assert.equal(standalone(kept), 0);
  assert.deepEqual(swarm.units.map(unit => unit.id).sort(), owned);
  assert.deepEqual([swarm.coordinator, swarm.ghosts], [undefined, []]);
  assert.equal(kept.totals.waitingOnPerson, read.totals.waitingOnPerson);
  assert.deepEqual(kept.live.filter(entry => entry.kind !== "mission").map(entry => entry.id), read.live.filter(entry => entry.kind !== "mission").map(entry => entry.id));

  const tree = buildTrees(kept, { ...context, teams, unread: input.unread }).find(entry => entry.kind === "mission");
  assert.ok(tree);
  assert.deepEqual([tree.id, tree.title, tree.boss, tree.cost], [missionId, "Mission", undefined, undefined]);
  assert.equal(tree.detail, `Details unavailable · 3 teams · ${allAgents(swarm).length} agents`);
  assert.deepEqual(tree.branches.map(branch => branch.title).sort(), ["api", "payments", "web"]);

  const ended = teams.map((team): SwarmTeamRow => team.missionId === missionId ? { ...team, status: "cancelled" } : team);
  const stopped = fixture.missions.map(mission => ({ ...mission, coordinator: undefined }));
  assert.deepEqual(heldRows(build(stopped, ended)).map(row => row.key), [missionId]);
  const unreadEnded = missionInput([], ended, false);
  assert.deepEqual([...unreadEnded.unread], [missionId]);
  assert.deepEqual(heldRows(build(unreadEnded.missions, ended)), []);
});

test("a stale missions read keeps the last mission grouping, a team of a mission it never read still stays under that mission, and a fresh read is passed through", () => {
  const last = missionInput(fixture.missions, fixture.teams, false);
  assert.equal(last.missions, fixture.missions);
  assert.equal(last.unread.size, 0);

  const template = fixture.teams.find(team => team.missionId !== undefined)!;
  const newer: SwarmTeamRow = { ...template, id: "team-newer", title: "emails", missionId: "mission-newer", members: [], createdAt: "2026-11-13T10:00:00.000Z", updatedAt: "2026-11-13T11:00:00.000Z" };
  const later: SwarmTeamRow = { ...newer, id: "team-later", title: "receipts", createdAt: "2026-11-13T10:30:00.000Z", updatedAt: "2026-11-13T11:30:00.000Z" };
  const teams = [...fixture.teams, newer, later];
  const mixed = missionInput(fixture.missions, teams, false);
  assert.deepEqual([...mixed.unread], ["mission-newer"]);
  assert.deepEqual(mixed.missions.slice(0, fixture.missions.length), fixture.missions);
  const added = mixed.missions.at(-1)!;
  assert.deepEqual([added.id, added.createdAt, added.updatedAt, added.subtasks, added.decisions, added.coordinator], ["mission-newer", newer.createdAt, later.updatedAt, [], [], undefined]);
  const trees = buildTrees(buildSwarm({ sessions: fixture.sessions, teams, missions: mixed.missions, now: fixture.now }), { ...context, teams, unread: mixed.unread });
  assert.deepEqual(trees.filter(tree => tree.kind === "mission").map(tree => [tree.title, tree.detail.split(" · ")[0]]).sort(), [["Mission", "Details unavailable"], ["checkout-v2", "Mission"]]);
  assert.deepEqual(trees.find(tree => tree.id === "mission-newer")!.branches.map(branch => branch.title), ["emails", "receipts"]);
  assert.ok(!trees.some(tree => tree.kind === "team" && (tree.id === newer.id || tree.id === later.id)));

  const fresh = missionInput([], teams, true);
  assert.deepEqual([fresh.missions, fresh.unread.size], [[], 0]);
  assert.equal(missionInput(fixture.missions, teams.filter(team => team.missionId === undefined), false).missions, fixture.missions);
});

test("the team board keeps a mission-owned team under its mission, so a decision its mission answers is not shown as waiting on the owner", () => {
  const payments = fixture.teams.find(team => team.title === "payments")!, login = fixture.teams.find(team => team.title === "fix-login")!;
  const team: SwarmTeamRow = { ...payments, decisions: [{ id: "open", revision: payments.revision }] };
  const unitOf = (record: SwarmTeamRow, missions: typeof fixture.missions) => findUnit(buildSwarm({ sessions: fixture.sessions, teams: [record], missions, now: fixture.now }), record.id)!;
  assert.deepEqual([unitOf(team, []).waiting, unitOf(team, []).hold], [1, "input"]);
  const kept = unitOf(team, missionInput([], [team], false).missions);
  assert.deepEqual([kept.waiting, kept.hold, kept.agents.length], [0, undefined, unitOf(team, []).agents.length]);
  assert.deepEqual(missionInput([], [login], false).missions, []);
  assert.deepEqual([unitOf(login, []).waiting, unitOf(login, []).hold], [1, "input"]);
});

const R1 = "Check failed on the payments suite";
const R2 = "Waiting for the staging deploy";
const R3 = "Provider permission needs the owner";
const R4 = "Owner paused the run";

function stoppedRuns(options: { decision?: boolean; reasons?: boolean } = {}) {
  const { decision = true, reasons = true } = options;
  const data = swarmFixture();
  const team = (title: string) => data.teams.find(row => row.title === title)!;
  const legacy = team("legacy-cleanup");
  Object.assign(legacy, { status: "blocked", ...(reasons ? { reason: R1 } : {}), decisions: decision ? [{ id: "held-decision", revision: legacy.revision }] : [] });
  Object.assign(team("docs-refresh"), { status: "blocked", ...(reasons ? { reason: R2 } : {}) });
  Object.assign(team("rate-limits"), { status: "paused", ...(reasons ? { reason: R4 } : {}) });
  const payments = team("payments");
  Object.assign(payments, { status: "blocked", ...(reasons ? { reason: R3 } : {}) });
  for (const member of payments.members) member.status = "stopped";
  for (const name of ["api", "web"]) Object.assign(team(name), { status: "merged" });
  const mission = data.missions[0]!;
  Object.assign(mission, { status: "blocked", coordinator: { ...mission.coordinator!, status: "stopped" } });
  const rows: SwarmTeamRow[] = data.teams.map(row => ({ ...row }));
  const built = buildSwarm({ sessions: data.sessions, teams: data.teams, missions: data.missions, now: data.now });
  return { data, built, rows, ids: { legacy: legacy.id, docs: team("docs-refresh").id, limits: team("rate-limits").id, payments: payments.id }, context: { teams: rows, projectName: (id: string) => id, now: data.now } };
}

test("a blocked team run that waits on the owner is hot, sorted first and shows the host's reason with its stopped member", () => {
  const { built, context: scene, ids } = stoppedRuns();
  const trees = buildTrees(built, scene);
  const tree = trees.find(entry => entry.id === ids.legacy)!;
  assert.deepEqual([tree.rank, tree.waiting], [0, 1]);
  assert.equal(tree.branches.length, 1);
  const [branch] = tree.branches;
  assert.ok(branch!.track?.length);
  assert.deepEqual(branch!.note, { text: `Blocked · ${R1}`, hot: true });
  assert.deepEqual(branch!.monkeys.map(monkey => [monkey.agent.role, monkey.agent.state]), [["PM", "stopped"]]);
  const ranks = trees.map(entry => entry.rank);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  const unit = buildLanes(built, scene).sections.flatMap(section => section.units).find(entry => entry.teamId === ids.legacy)!;
  assert.deepEqual([unit.rank, unit.note], [0, { text: `Blocked · ${R1}`, hot: true }]);
});

test("a blocked or paused team run whose members have stopped stays a live card with the hold word and the host's reason, and is not quiet", () => {
  const { built, context: scene, ids, data } = stoppedRuns();
  const trees = buildTrees(built, scene);
  const noteOf = (id: string) => trees.flatMap(entry => entry.branches).find(branch => branch.teamId === id)?.note;
  assert.deepEqual(trees.find(entry => entry.id === ids.docs)?.rank, 2);
  assert.deepEqual(noteOf(ids.docs), { text: `Blocked · ${R2}`, hot: false });
  assert.deepEqual(noteOf(ids.limits), { text: `Paused · ${R4}`, hot: false });
  const quiet = quietRows(built, data.now).map(row => row.key);
  for (const id of [ids.legacy, ids.docs, ids.limits, ids.payments]) assert.ok(!quiet.includes(id), id);
});

test("a held mission keeps its row, and its stopped blocked team shows in the mission tree with the host's reason", () => {
  const { built, context: scene, ids } = stoppedRuns();
  assert.deepEqual(heldRows(built).map(row => row.key), [fixture.missions[0]!.id]);
  const mission = buildTrees(built, scene).find(tree => tree.kind === "mission")!;
  assert.equal(mission.id, fixture.missions[0]!.id);
  const branch = mission.branches.find(entry => entry.teamId === ids.payments)!;
  assert.ok(branch.track?.length);
  assert.deepEqual(branch.note, { text: `Blocked · ${R3}`, hot: false });
});

test("an open decision on a stopped blocked run adds one to the summary's waiting count", () => {
  const withDecision = stoppedRuns().built, without = stoppedRuns({ decision: false }).built;
  assert.equal(withDecision.totals.waitingOnPerson, without.totals.waitingOnPerson + 1);
  assert.ok(swarmSummary(withDecision).includes(`${withDecision.totals.waitingOnPerson} waiting on you`));
});

test("a blocked run with no reason from the host shows only the hold word", () => {
  const { built, context: scene, ids } = stoppedRuns({ decision: false, reasons: false });
  const note = buildTrees(built, scene).flatMap(entry => entry.branches).find(branch => branch.teamId === ids.docs)?.note;
  assert.deepEqual(note, { text: "Blocked", hot: false });
});

const READS = {
  fresh: { online: true, stale: false, held: true }, grace: { online: false, stale: false, held: true }, stale: { online: false, stale: true, held: true },
  connecting: { online: true, stale: false, held: false }, first: { online: false, stale: false, held: false }, never: { online: false, stale: true, held: false },
} satisfies Record<string, FeedRead>;
const NO_AGENTS = "No agents are running on this machine.";

test("the swarm shows totals and says that no agents are running only when the agents, teams and missions feeds have all been read", () => {
  const source = (key: FeedKey, read: FeedRead, shown = true): FeedSource => ({ key, shown, ...read });
  const view = (agents: FeedRead, teams: FeedRead, missions: FeedRead) => swarmView([source("agents", agents), source("teams", teams), source("missions", missions)]);
  assert.equal(view(READS.fresh, READS.fresh, READS.fresh), "current");
  assert.equal(view(READS.fresh, READS.grace, READS.fresh), "current");
  assert.equal(view(READS.fresh, READS.fresh, READS.stale), "last-known");
  assert.equal(view(READS.stale, READS.fresh, READS.fresh), "last-known");
  assert.equal(view(READS.fresh, READS.fresh, READS.first), "reading");
  assert.equal(view(READS.connecting, READS.fresh, READS.fresh), "reading");
  assert.equal(view(READS.fresh, READS.fresh, READS.never), "missing");
  assert.equal(view(READS.fresh, READS.first, READS.never), "missing");
  assert.equal(swarmView([source("agents", READS.fresh), source("teams", READS.never, false), source("missions", READS.never, false)]), "current");

  const reads = Object.values(READS);
  for (const agents of reads) for (const teams of reads) for (const missions of reads) {
    const all = [agents, teams, missions], result = view(agents, teams, missions), label = JSON.stringify(all);
    const read = all.every(item => item.held), behind = all.some(item => !item.online && item.stale);
    assert.equal(showsTotals(result), read, label);
    assert.equal(emptyLine(result) === NO_AGENTS, read && !behind, label);
    assert.equal(heroLine(result, model) === swarmSummary(model), read && !behind, label);
    assert.equal(result === "missing", all.some(item => !item.held && !item.online && item.stale), label);
  }
  assert.deepEqual(
    (["reading", "missing", "last-known", "current"] as const).map(item => [heroLine(item, empty), emptyLine(item)]),
    [["Reading the swarm…", undefined], ["Some data is unavailable.", "Agents may be running on this machine."],
      ["0 agents · last known", "No agents in the last known data."], ["0 agents", NO_AGENTS]],
  );
});

test("when the first missions read fails while only a mission coordinator runs, the swarm does not say that no agents are running", () => {
  const coordinator = fixture.sessions.filter(session => session.title === "checkout-v2 coordinator");
  assert.equal(coordinator.length, 1);
  const read = buildSwarm({ sessions: coordinator, teams: [], missions: fixture.missions, now: fixture.now });
  assert.deepEqual([read.totals.agents, buildTrees(read, { ...context, teams: [] }).length], [1, 1]);

  const input = missionInput([], [], false);
  const unread = buildSwarm({ sessions: coordinator, teams: [], missions: input.missions, now: fixture.now });
  assert.deepEqual([unread.totals.agents, buildTrees(unread, { ...context, teams: [], unread: input.unread }), heldRows(unread)], [0, [], []]);
  const view = swarmView([{ key: "agents", shown: true, ...READS.fresh }, { key: "teams", shown: true, ...READS.fresh }, { key: "missions", shown: true, ...READS.never }]);
  assert.deepEqual([view, showsTotals(view), heroLine(view, unread), emptyLine(view)], ["missing", false, "Some data is unavailable.", "Agents may be running on this machine."]);
  const waiting = swarmView([{ key: "agents", shown: true, ...READS.fresh }, { key: "teams", shown: true, ...READS.fresh }, { key: "missions", shown: true, ...READS.first }]);
  assert.deepEqual([waiting, showsTotals(waiting), heroLine(waiting, unread), emptyLine(waiting)], ["reading", false, "Reading the swarm…", undefined]);
});

test("a refetch that fails while the stream stays connected marks the feed stale until the next payload arrives", () => {
  const connected = { online: true, stale: false };
  let track = payloadRead(NEW_TRACK);
  const state = (held = true) => feedState({ ...liveRead(connected, track.failed), held });
  const header = () => freshness({ key: "agents", state: "fresh" }, shownFeeds([{ key: "teams", shown: true, ...liveRead(connected, track.failed), held: true }]));
  assert.deepEqual([state(), header().status], ["fresh", "live"]);

  track = readFailed(track, track);
  assert.deepEqual([track.failed, state(), state(false), header().status], [true, "stale", "failed", "partial"]);
  assert.deepEqual(feedNotes(header().behind), { teams: "Teams unavailable. Showing the last known teams." });
  assert.equal(swarmView([{ key: "agents", shown: true, ...liveRead(connected, true), held: true }]), "last-known");
  assert.equal(readFailed(track, track), track);

  track = payloadRead(track);
  assert.deepEqual([track.failed, state(), header().status], [false, "fresh", "live"]);

  const started = track;
  track = payloadRead(track);
  track = readFailed(track, started);
  assert.deepEqual([track.failed, state()], [false, "fresh"]);

  assert.deepEqual(liveRead({ online: false, stale: false }, true), { online: false, stale: false });
  assert.deepEqual(liveRead({ online: false, stale: true }, true), { online: false, stale: true });
  assert.deepEqual(liveRead({ online: false, stale: true }, false), { online: false, stale: true });
});

test("a read from an earlier lifecycle neither marks nor clears a failed refetch", () => {
  const connected = { online: true, stale: false };
  const blurred = payloadRead(NEW_TRACK);
  let track = nextLifecycle(blurred);
  const state = () => feedState({ ...liveRead(connected, track.failed), held: true });
  assert.equal(readFailed(track, blurred), track);
  assert.deepEqual([track.failed, state()], [false, "fresh"]);

  track = readFailed(track, track);
  assert.equal(readSucceeded(track, blurred), track);
  assert.deepEqual([track.failed, state()], [true, "stale"]);

  track = readSucceeded(track, track);
  assert.deepEqual([track.failed, track.mark, state()], [false, blurred.mark + 1, "fresh"]);
});
