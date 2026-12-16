import test from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { AGENT_STATES, allAgents, buildSwarm, type SwarmModel } from "@infinite/attention/swarm";
import {
  BEE_INK, CELL_H, CELL_W, ROLE_COLOR, STATE_COLOR, beeFlaps, combLayout, swarmPalette, wingBeat, type Scheme,
} from "../apps/mobile/src/features/swarm/look.ts";
import {
  anyFlapping, beeLabel, beeTarget, buildHives, costLabel, goalRows, quietRows, routineRows, stateCounts, type SwarmRoutine,
} from "../apps/mobile/src/features/swarm/model.ts";
import type { ProductGoal } from "../apps/mobile/src/features/teams/model.ts";
import { swarmFixture } from "./fixtures/web-swarm-data.ts";

const fixture = swarmFixture();
const model = buildSwarm({ sessions: fixture.sessions, teams: fixture.teams, missions: fixture.missions, now: fixture.now });
const empty = buildSwarm({ sessions: [], teams: [], missions: [], now: fixture.now });
const projectName = (id: string) => id;

function appTokens() {
  if (typeof nodeModule.registerHooks !== "function") return undefined;
  const native = new URL("./fixtures/mobile-push-native.ts", import.meta.url).href;
  nodeModule.registerHooks({
    resolve: (specifier, context, next) => specifier === "react-native" ? { url: native, shortCircuit: true } : next(specifier, context),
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

test("hives that wait on the owner come first, then hives with a fault, and the model order holds inside each rank", () => {
  for (const source of [model, { ...model, live: [...model.live].reverse() } satisfies SwarmModel]) {
    const hives = buildHives(source, projectName);
    const ranks = hives.map(hive => hive.rank);
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
    for (const rank of [0, 1, 2]) {
      const expected = source.live.filter(swarm => {
        const fault = allAgents(swarm).some(agent => agent.state === "fault");
        return (swarm.waiting > 0 ? 0 : fault ? 1 : 2) === rank;
      }).map(swarm => swarm.id);
      assert.deepEqual(hives.filter(hive => hive.rank === rank).map(hive => hive.id), expected);
    }
  }
  const pinned = buildHives(model, projectName).filter(hive => hive.rank === 0).map(hive => hive.title);
  assert.ok(pinned.includes("fix-login") && pinned.includes("search-index"), pinned.join(", "));
});

test("a mission hive shows its coordinator as the queen, one section per team, and a row for each queued subtask", () => {
  const mission = buildHives(model, projectName).find(hive => hive.kind === "mission");
  assert.ok(mission);
  assert.equal(mission.title, "checkout-v2");
  assert.equal(mission.queen?.role, "MC");
  assert.deepEqual(mission.sections.map(section => section.title).sort(), ["api", "emails", "payments", "web"]);
  const queued = mission.sections.at(-1)!;
  assert.deepEqual({ title: queued.title, status: queued.status, bees: queued.bees, track: queued.track }, { title: "emails", status: "Queued after api, payments", bees: [], track: undefined });
  for (const section of mission.sections.slice(0, -1)) {
    assert.equal(section.track?.length, 7);
    assert.ok(section.track.filter(step => step.phase === "active").length <= 1);
    assert.ok(section.bees.length > 0);
  }
  const swarm = model.live.find(entry => entry.kind === "mission")!;
  assert.equal(mission.detail, `Mission · 3 teams · ${allAgents(swarm).length} agents`);
});

test("only a bee that is working or needs the owner flaps, and a stalled or limited bee holds still", () => {
  for (const state of AGENT_STATES) {
    assert.equal(beeFlaps({ state, stalled: false, limited: false }), state === "working" || state === "needs-you", state);
  }
  assert.equal(beeFlaps({ state: "working", stalled: true, limited: false }), false);
  assert.equal(beeFlaps({ state: "needs-you", stalled: false, limited: true }), false);
  assert.equal(anyFlapping(model), true);
  assert.equal(anyFlapping(empty), false);
});

test("a comb keeps every bee inside the given width and no two cells overlap", () => {
  for (const width of [CELL_W, 120, 259, 317, 700]) {
    for (const count of [0, 1, 2, 5, 6, 7, 13, 40]) {
      const comb = combLayout(count, width);
      assert.equal(comb.cells.length, count);
      assert.ok(comb.width <= width, `width ${comb.width} of ${width}`);
      for (const [index, cell] of comb.cells.entries()) {
        assert.ok(cell.x >= 0 && cell.x + CELL_W <= comb.width && cell.y >= 0 && cell.y + CELL_H <= comb.height, `cell ${index} of ${count} at width ${width}`);
        for (const other of comb.cells.slice(index + 1)) {
          const dx = Math.abs(cell.x - other.x), dy = Math.abs(cell.y - other.y);
          assert.ok(dx >= CELL_W || dy >= CELL_H || (dx >= CELL_W / 2 && dy >= CELL_H * 0.75), `cells overlap at width ${width}, count ${count}`);
        }
      }
    }
  }
});

test("the wing beat is a valid interpolation that rests at both ends, and the two phases fold at different times", () => {
  const folds = ([0, 1] as const).map(phase => {
    const { inputRange, outputRange } = wingBeat(phase);
    assert.equal(inputRange.length, outputRange.length);
    assert.equal(inputRange[0], 0);
    assert.equal(inputRange.at(-1), 1);
    assert.ok(inputRange.every((value, index) => index === 0 || value > inputRange[index - 1]!), inputRange.join(" "));
    assert.equal(outputRange[0], 1);
    assert.equal(outputRange.at(-1), 1);
    assert.ok(outputRange.every(value => value > 0 && value <= 1));
    return inputRange.filter((_, index) => outputRange[index]! < 1);
  });
  assert.ok(folds[0]!.length > 0 && folds[1]!.length > 0);
  assert.ok(Math.max(...folds[0]!) < Math.min(...folds[1]!));
});

test("text, bee faces, bee bodies and role chips keep their contrast in the light and the dark scheme", { skip: typeof nodeModule.registerHooks !== "function" && "module.registerHooks requires Node 22.15+" }, () => {
  const tokens = appTokens()!;
  for (const scheme of ["light", "dark"] satisfies Scheme[]) {
    const palette = swarmPalette(tokens, scheme);
    for (const [name, ink, surface] of [
      ["ink on canvas", palette.ink, palette.canvas], ["muted on canvas", palette.mutedInk, palette.canvas],
      ["ink on card", palette.ink, palette.card], ["muted on card", palette.mutedInk, palette.card], ["muted on hot card", palette.mutedInk, palette.cardHot],
      ["hot on card", palette.hot, palette.card], ["hot on hot card", palette.hot, palette.cardHot],
      ["reached on card", palette.reached, palette.card], ["reached on hot card", palette.reached, palette.cardHot],
    ] as const) {
      assert.ok(contrast(ink, surface) >= 4.5, `${scheme}: ${name} is ${contrast(ink, surface).toFixed(2)}`);
    }
    for (const state of AGENT_STATES) {
      const body = STATE_COLOR[state], cell = state === "needs-you" ? palette.cellHot : palette.cell;
      assert.ok(contrast(BEE_INK, body) >= 3, `${state} face is ${contrast(BEE_INK, body).toFixed(2)}`);
      const edge = Math.max(contrast(body, cell), contrast(BEE_INK, cell));
      assert.ok(edge >= 3, `${scheme}: ${state} body on its cell is ${edge.toFixed(2)}`);
    }
  }
  for (const [role, color] of Object.entries(ROLE_COLOR)) assert.ok(contrast(BEE_INK, color) >= 4.5, `${role} chip is ${contrast(BEE_INK, color).toFixed(2)}`);
});

test("a hive's cost says when it is a lower bound and when nothing was measured", () => {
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
  assert.ok(counts.every(item => item.count === model.totals.byState[item.state]));
  assert.ok(counts.every(item => item.count > 0));
  assert.equal(counts.reduce((sum, item) => sum + item.count, 0), model.totals.agents);
});

test("a needs-you bee opens the decision queue when the host serves one and its own session otherwise, and a team bee leaves the tap to its card", () => {
  assert.deepEqual(beeTarget({ state: "needs-you", role: "IM", sessionId: "s1" }, true), { kind: "decisions" });
  assert.deepEqual(beeTarget({ state: "needs-you", role: "IM", sessionId: "s1" }, false), { kind: "session", id: "s1" });
  assert.equal(beeTarget({ state: "needs-you", role: "IM" }, false), undefined);
  assert.deepEqual(beeTarget({ state: "working", role: "SO", sessionId: "s2" }, true), { kind: "session", id: "s2" });
  assert.equal(beeTarget({ state: "working", role: "IM", sessionId: "s3" }, true), undefined);
  assert.equal(beeTarget({ state: "reported", role: "RV", sessionId: "s4" }, true), undefined);
});

test("a reported bee is spoken as an agent report, and a quiet team with a reported merge is never called merged", () => {
  const reported = model.live.flatMap(allAgents).find(agent => agent.state === "reported");
  assert.ok(reported);
  assert.match(beeLabel(reported), /reported \(agent report\)/);
  const row = quietRows(model, fixture.now).find(entry => entry.title === "rate-limits");
  assert.ok(row);
  assert.equal(row.detail, "Merge reported · 5h");
  assert.equal(row.tone, "calm");
  assert.equal(row.open?.kind, "team");
});

test("goal rows leave closed goals out and put goals that need the owner first", () => {
  const goal = (id: string, status: ProductGoal["status"], updatedAt: string, extra: Partial<ProductGoal> = {}) =>
    ({ id, title: id, status, updatedAt, cycles: [], ...extra }) as ProductGoal;
  const rows = goalRows([
    goal("older", "running", "2026-11-01T00:00:00.000Z"),
    goal("done", "achieved", "2026-11-05T00:00:00.000Z"),
    goal("standing", "running", "2026-11-03T00:00:00.000Z", { standing: { shape: "objective", cadenceMinutes: 360 }, cycles: [{}, {}, {}] as ProductGoal["cycles"] }),
    goal("stuck", "blocked", "2026-10-20T00:00:00.000Z"),
    goal("dropped", "cancelled", "2026-11-06T00:00:00.000Z"),
  ]);
  assert.deepEqual(rows.map(row => [row.key, row.tone]), [["stuck", "hot"], ["standing", "live"], ["older", "live"]]);
  assert.equal(rows[1]!.detail, "Standing · every 6 h · Working · 3 cycles");
  assert.deepEqual(rows[0]!.open, { kind: "goal", id: "stuck" });
});

test("routine rows leave ended routines out, put a blocked routine first, and open the goal of the current or latest run", () => {
  const routine = (id: string, status: SwarmRoutine["status"], extra: Partial<SwarmRoutine> = {}): SwarmRoutine => ({
    id, status, goal: { title: id }, intervalMinutes: 1440, maxOccurrences: 3, nextRunAt: "2026-11-14T09:00:00.000Z", occurrences: [], ...extra,
  });
  const rows = routineRows([
    routine("nightly", "scheduled"),
    routine("finished", "completed", { occurrences: [{ goalId: "g0", startedAt: "2026-11-01T09:00:00.000Z", endedAt: "2026-11-01T10:00:00.000Z" }] }),
    routine("sweep", "running", { intervalMinutes: 360, maxOccurrences: 4, activeGoalId: "g2",
      occurrences: [{ goalId: "g1", startedAt: "2026-11-12T09:00:00.000Z", endedAt: "2026-11-12T10:00:00.000Z" }, { goalId: "g2", startedAt: "2026-11-13T09:00:00.000Z" }] }),
    routine("stuck", "blocked", { reason: "Project is halted", maxOccurrences: 5, occurrences: [{ goalId: "g3", startedAt: "2026-11-10T09:00:00.000Z", endedAt: "2026-11-10T09:30:00.000Z" }] }),
    routine("gone", "expired"),
    routine("dropped", "cancelled"),
  ], () => "Nov 14, 09:00");
  assert.deepEqual(rows.map(row => [row.key, row.tone, row.detail, row.open]), [
    ["stuck", "hot", "Blocked · Project is halted · 1 of 5 runs started", { kind: "goal", id: "g3" }],
    ["sweep", "live", "Running · every 6 h · 2 of 4 runs started", { kind: "goal", id: "g2" }],
    ["nightly", "calm", "Scheduled · every 1 d · next Nov 14, 09:00 · 0 of 3 runs started", undefined],
  ]);
});
