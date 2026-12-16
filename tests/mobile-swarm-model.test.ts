import test from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { AGENT_STATES, MONKEY_COLORS, MONKEY_FURS, allAgents, buildSwarm, findUnit, monkeyFur, monkeyPixels, type Agent, type MonkeyKind, type SwarmModel } from "@infinite/attention/swarm";
import type { TeamEntryHead, TeamEntryPage } from "../apps/mobile/src/api/client.ts";
import { boardMessage, boardPosts, boardTasks, emptyPosts, latestPosts, POSTS_PAGE, POSTS_SWEEP_MS, readPosts, rosterLine, taskProgress } from "../apps/mobile/src/features/swarm/board-model.ts";
import {
  ALERT, BANANA, PIXEL_INK, barkRuns, furInk, leafRuns, markColor, monkeySprite, nameRoom, perchRows, perchSpan, perchWidth, pixelPaths, pixelRuns, rgbHex, spriteBlinks, swarmPalette,
  type PixelRun, type Scheme,
} from "../apps/mobile/src/features/swarm/look.ts";
import {
  buildTrees, costLabel, furOrder, goalRows, monkeyFacts, monkeyTarget, perchName, quietRows, routineRows, seenWord, stateCounts, toMonkey, treeMonkeys, unitMonkeys,
  type SwarmRoutine, type SwarmTeamRow,
} from "../apps/mobile/src/features/swarm/model.ts";
import type { ProductGoal } from "../apps/mobile/src/features/teams/model.ts";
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

test("a bark branch fills two pixel rows in bark colors, and its leaves keep their places while their colors change", () => {
  const bark = new Set(MONKEY_COLORS.bark.map(rgbHex)), leaf = new Set(MONKEY_COLORS.leaf.map(rgbHex));
  for (const columns of [1, 12, 57, 110]) {
    const grid = redraw(barkRuns(columns), columns, 2);
    assert.ok(grid.every(row => row.every(cell => cell !== null)));
    assert.ok(grid[1]!.every(cell => bark.has(cell!)));
    const still = leafRuns(columns, 0), moved = leafRuns(columns, 1);
    assert.ok(still.every(run => run.y === 0 && run.width === 1 && run.height === 1 && run.x < columns && leaf.has(run.fill)));
    assert.ok(pixelPaths(barkRuns(columns)).length <= 2 * MONKEY_COLORS.bark.length);
    assert.deepEqual(moved.map(run => run.x), still.map(run => run.x));
    if (still.length) assert.notDeepEqual(moved.map(run => run.fill), still.map(run => run.fill));
  }
});

test("roster rows keep every monkey in order and never run wider than the card", () => {
  const items = Array.from({ length: 11 }, (_, index) => index);
  for (const pixel of [3, 4]) for (const width of [100, perchWidth(pixel), 332, 358, 720]) {
    const rosterRows = perchRows(items, width, pixel);
    assert.deepEqual(rosterRows.flat(), items);
    const span = perchSpan(width, pixel);
    assert.ok(span % pixel === 0 && rosterRows.every(row => row.length * span <= width), `pixel ${pixel} width ${width} span ${span}`);
    assert.ok(span >= perchWidth(pixel) - pixel || rosterRows.every(row => row.length === 1), `pixel ${pixel} width ${width} span ${span}`);
  }
  assert.deepEqual(perchRows([], 332, 3), []);
});

test("an orchestrator shows its short role when its name does not fit the perch, and every other name stays whole", () => {
  const mission = buildTrees(model, context).find(tree => tree.kind === "mission")!;
  const manager = mission.branches[0]!.monkeys.find(monkey => monkey.agent.role === "PM")!;
  const member = mission.branches[0]!.monkeys.find(monkey => monkey.kind === "member")!;
  const pair = nameRoom(perchSpan(332, 3), 3, true), alone = nameRoom(perchSpan(332, 4), 4, true), plain = nameRoom(perchSpan(332, 3), 3, false);
  assert.ok(plain > pair && pair > 0 && alone > pair);
  assert.deepEqual([manager.name, perchName(manager, pair), perchName(manager, alone)], ["project-manager 1", "PM", "project-manager 1"]);
  assert.deepEqual([perchName(mission.boss!, pair), perchName(mission.boss!, alone)], ["MC", mission.boss!.name]);
  assert.equal(perchName({ ...manager, name: "Coordinator" }, pair), "Coordinator");
  assert.equal(perchName({ ...member, name: "a member with a very long title" }, plain), "a member with a very long title");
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
    for (const surface of [palette.canvas, palette.card, palette.cardHot]) {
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
