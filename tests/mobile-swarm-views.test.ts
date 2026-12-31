import test from "node:test";
import assert from "node:assert/strict";
import { allAgents, areaOf, areaOfOwned, buildSwarm, STAGES, STAGE_LABEL, type Agent, type SwarmModel } from "@infinite/attention/swarm";
import {
  areaFocus, areaId, areasLine, areaStatus, codeAreas, contextPlan, nextBatch, rowDetail, rowKinds, teamTouches, touchWords,
  type CodeAreas, type CodeMap, type SessionTouches,
} from "../apps/mobile/src/features/swarm/areas.ts";
import { buildLanes, checksWords, laneAgents, laneStage, sectionLine, stopLabel } from "../apps/mobile/src/features/swarm/lanes.ts";
import { createContextFeed, NOT_SHARED } from "../apps/mobile/src/features/swarm/context-feed.ts";
import type { SwarmTeamRow } from "../apps/mobile/src/features/swarm/model.ts";
import { memoryPercent, RESOURCE_HIGH, resourceLine } from "../apps/mobile/src/features/swarm/resources.ts";
import { swarmFixture } from "./fixtures/swarm-data.ts";

const fixture = swarmFixture();
const model = buildSwarm({ sessions: fixture.sessions, teams: fixture.teams, missions: fixture.missions, now: fixture.now });
const teams: SwarmTeamRow[] = fixture.teams;
const context = { teams, projectName: (id: string) => `project ${id}`, now: fixture.now };
const allTouches = (): Record<string, SessionTouches> => ({ ...fixture.sessionTouches, ...teamTouches(Object.values(fixture.touches)) });
const liveAgents = (swarmModel: SwarmModel): Agent[] => swarmModel.live.flatMap(swarm => allAgents(swarm));

function areas(input: Partial<Parameters<typeof codeAreas>[0]> = {}): CodeAreas {
  return codeAreas({ model, teams, maps: fixture.maps, touches: allTouches(), projectName: id => id, now: fixture.now, ...input });
}

test("lanes put each live team once under its current stage, in stage order, with teams that wait on the owner first", () => {
  const lanes = buildLanes(model, context);
  const units = model.live.flatMap(swarm => swarm.kind === "solo" ? [] : swarm.units.filter(unit => unit.live));
  assert.deepEqual(lanes.sections.flatMap(section => section.units.map(unit => unit.teamId)).sort(), units.map(unit => unit.id).sort());
  for (const section of lanes.sections) {
    assert.ok(section.units.length > 0);
    for (const unit of section.units) assert.equal(unit.stage, laneStage(units.find(item => item.id === unit.teamId)!), unit.title);
    assert.ok(section.units.every((unit, index) => index === 0 || section.units[index - 1]!.rank <= unit.rank), section.stage);
    assert.equal(section.agents, section.units.reduce((sum, unit) => sum + unit.monkeys.length, 0));
  }
  assert.deepEqual(lanes.sections.map(section => STAGES.indexOf(section.stage)), [...lanes.sections.map(section => STAGES.indexOf(section.stage))].sort((a, b) => a - b));
  assert.deepEqual(lanes.stops.map(stop => stop.stage), [...STAGES]);
  for (const stop of lanes.stops) assert.equal(stop.units, lanes.sections.find(section => section.stage === stop.stage)?.units.length ?? 0, stop.stage);
  const waiting = lanes.sections.flatMap(section => section.units).filter(unit => unit.waiting > 0);
  assert.ok(waiting.length > 0 && waiting.every(unit => unit.rank === 0));
  for (const unit of lanes.sections.flatMap(section => section.units)) {
    const live = units.find(item => item.id === unit.teamId)!;
    assert.equal(unit.waiting, live.waiting + [...live.agents, ...live.side].filter(agent => agent.state === "needs-you").length, unit.title);
  }
  const teamSwarms = model.live.filter(swarm => swarm.kind === "team");
  for (const swarm of teamSwarms) assert.equal(lanes.sections.flatMap(section => section.units).filter(unit => swarm.units.some(item => item.id === unit.teamId)).reduce((sum, unit) => sum + unit.waiting, 0), swarm.waiting, swarm.title);
  const api = lanes.sections.flatMap(section => section.units).find(unit => unit.title === "api")!;
  assert.match(api.context, /^mission checkout-v2 · project shop-api · r\d+$/);
  assert.deepEqual(new Set(laneAgents(lanes).map(monkey => monkey.key)), new Set(liveAgents(model).map(agent => agent.id)));
  assert.ok(lanes.loose.some(monkey => monkey.agent.role === "MC") && lanes.loose.some(monkey => monkey.agent.role === "SO"));
  assert.deepEqual(lanes.ghosts.map(ghost => ghost.title), ["emails"]);
  assert.match(lanes.ghosts[0]!.detail, /^mission checkout-v2 · (queued|blocked) · after api/);
});

test("queued subtasks keep distinct keys when missions reuse the same subtask ID", () => {
  const mission = model.live.find(swarm => swarm.kind === "mission")!;
  const other = { ...mission, id: "second", title: "second" };
  const ghosts = buildLanes({ ...model, live: [mission, other] }, context).ghosts;
  assert.deepEqual(ghosts.map(ghost => ghost.title), ["emails", "emails"]);
  assert.notEqual(ghosts[0]!.key, ghosts[1]!.key);
  assert.equal(buildLanes({ ...model, live: [other] }, context).ghosts[0]!.key, ghosts[1]!.key);
});

test("lane words count teams, agents and checks, and an empty stage cannot be jumped to", () => {
  assert.equal(checksWords({ passed: 2, failed: 0, running: 1 }), "checks 2 passed, 1 running");
  assert.equal(checksWords({ passed: 0, failed: 0, running: 0 }), "");
  for (const person of ["you", "the owner"] as const) {
    assert.equal(sectionLine({ units: [{}, {}] as never[], agents: 5, waiting: 1 }, person), `2 teams · 5 agents · 1 waiting on ${person}`);
    assert.equal(sectionLine({ units: [{}] as never[], agents: 1, waiting: 0 }, person), "1 team · 1 agent");
    assert.equal(stopLabel({ stage: "integrate", label: "integ", units: 0, waiting: 0 }, person), "Integrate, no teams");
    assert.equal(stopLabel({ stage: "build", label: "build", units: 2, waiting: 1 }, person), `Jump to Build, 2 teams, 1 waiting on ${person}`);
  }
  assert.deepEqual(buildLanes(buildSwarm({ sessions: [], teams: [], missions: [], now: fixture.now }), context), {
    stops: STAGES.map(stage => ({ stage, label: STAGE_LABEL[stage], units: 0, waiting: 0 })),
    sections: [], loose: [], ghosts: [],
  });
});

const MAPPED_AREAS = {
  "shop-api:src/search/indexer": 2, "shop-api:src/routes/search": 1, "shop-api:src/search/ranking": 1, "shop-api:src/domain/cart": 5,
  "shop-api:src/payments": 3, "shop-api:tests": 3, "shop-api:src/lib": 3, "shop-api:src/routes/orders": 2, "shop-api:src/payments/refunds": 1,
  "shop-api:src/domain/tax": 1, "shop-api:db/migrations": 1, "shop-api:scripts": 1, "shop-web:app/checkout": 3, "shop-web:lib/api": 2,
  "shop-web:components/cart": 2, "shop-web:lib/auth": 1, "shop-web:app/login": 1,
};
const UNMAPPED_AREAS = {
  "shop-api:src/routes": 3, "shop-api:src/search": 3, "shop-api:src/domain": 5, "shop-api:src/payments": 3, "shop-api:tests": 3,
  "shop-api:src/lib": 3, "shop-api:db/migrations": 1, "shop-api:scripts": 1, "shop-web:app/checkout": 3, "shop-web:lib/api": 2,
  "shop-web:components/cart": 2, "shop-web:lib/auth": 1, "shop-web:app/login": 1,
};

test("code areas list every touched area with its agent count, and count the agents without a signal", () => {
  for (const [maps, expected] of [[fixture.maps, MAPPED_AREAS], [{}, UNMAPPED_AREAS]] as const) {
    const phone = areas({ maps, limit: 1000 });
    const byId = (a: readonly [string, number], b: readonly [string, number]) => a[0].localeCompare(b[0]);
    const counts = phone.projects.flatMap(project => project.rows.map(row => [row.id, row.agents.length] as const)).sort(byId);
    assert.deepEqual(counts, Object.entries(expected).sort(byId), Object.keys(maps).length ? "with code maps" : "without code maps");
    assert.equal(phone.unobserved, 2);
  }
});

test("code areas rank hot and busy areas first, cap each project, and say which touches were planned or observed", () => {
  const all = areas({ limit: 1000 });
  for (const project of all.projects) {
    assert.ok(project.rows.every((row, index) => index === 0 || Number(project.rows[index - 1]!.hot) >= Number(row.hot)), project.id);
    const cool = project.rows.filter(row => !row.hot);
    assert.ok(cool.every((row, index) => index === 0 || cool[index - 1]!.agents.length >= row.agents.length), project.id);
    assert.equal(project.map, "ready");
  }
  const flat = all.projects.flatMap(project => project.rows);
  for (const row of flat) assert.equal(row.hot, row.agents.some(agent => agent.monkey.agent.state === "needs-you" || agent.monkey.agent.state === "fault"), row.path);
  assert.ok(flat.some(row => row.hot), "an agent that needs the owner or has a fault makes its area hot");
  const tax = flat.find(row => row.path === "src/domain/tax")!;
  assert.ok(tax.agents.some(agent => agent.monkey.agent.role === "IM" && agent.touches.planned === 1));
  const capped = areas({ limit: 2 });
  for (const project of capped.projects) {
    const full = all.projects.find(item => item.id === project.id)!;
    assert.deepEqual(project.rows.map(row => row.id), full.rows.slice(0, 2).map(row => row.id));
    assert.equal(project.more, Math.max(0, full.rows.length - 2));
  }
  const row = all.projects[0]!.rows[0]!;
  assert.match(rowDetail(row), /^\d+ agents? · /);
  assert.deepEqual(rowKinds({ agents: [{ monkey: row.agents[0]!.monkey, touches: { read: 2, planned: 1 } }] }), ["read", "planned"]);
  assert.equal(touchWords({ edit: 3, read: 1, integrated: 2 }), "edited 3 · read 1 · integrated 2");
  assert.equal(areasLine({ projects: [], touching: 0, unobserved: 0 }), "No planned or observed file activity yet.");
  assert.match(areasLine(all), /^\d+ code areas touched by \d+ agents$/);
  const off = areas({ maps: { "shop-api": { state: "disabled" }, "shop-web": { state: "unavailable", reason: "too-large" } } });
  assert.deepEqual(off.projects.map(project => project.map).sort(), ["off", "too-large"]);
  assert.deepEqual(areas({ maps: {} }).projects.map(project => project.map), ["unread", "unread"]);
});

test("an area focus lists the agents there and the linked areas of the code map, and a linked area can be focused in turn", () => {
  const all = areas();
  const cart = areaId("shop-api", "src/domain/cart");
  const focus = areaFocus(all, fixture.maps, cart)!;
  assert.equal(focus.path, "src/domain/cart");
  assert.deepEqual([focus.files, focus.symbols], [7, 88]);
  assert.deepEqual(new Set(focus.links.map(link => link.path)), new Set(["src/routes/orders", "src/domain/tax", "src/domain/inventory", "tests"]));
  assert.ok(focus.links.every((link, index) => index === 0 || focus.links[index - 1]!.agents >= link.agents));
  const inventory = focus.links.find(link => link.path === "src/domain/inventory")!;
  const next = areaFocus(all, fixture.maps, inventory.id)!;
  assert.deepEqual([next.path, next.agents.length, next.symbols], ["src/domain/inventory", 0, 54]);
  assert.ok(next.links.some(link => link.id === cart));
  assert.equal(areaFocus(all, fixture.maps, areaId("shop-api", "nowhere")), undefined);
  assert.equal(areaFocus(all, fixture.maps, areaId("elsewhere", "src")), undefined);
  const plain = areas({ maps: {} });
  const unmapped = plain.projects.flatMap(project => project.rows)[0]!;
  assert.deepEqual(areaFocus(plain, {}, unmapped.id)!.links, []);
});

test("the inspector counts and opens a touched area beyond the 30 visible rows", () => {
  const solo = fixture.sessions.find(session => session.title === "explore flaky test")!;
  const paths = Array.from({ length: 31 }, (_, index) => `area${index}`);
  const map = fixture.maps["shop-api"]!;
  assert.ok(map.state === "ready");
  const maps = { "shop-api": { ...map, areas: paths.map(id => ({ id, files: 1, symbols: 2 })),
    links: [{ source: "area0", target: "area30", weight: 1 }] } };
  const touches = { [solo.id]: { ...fixture.sessionTouches[solo.id]!,
    files: paths.map((path, index) => ({ path: `${path}/file.ts`, reads: 31 - index, edits: 0, lastAt: map.builtAt })) } };
  const graph = areas({ model: buildSwarm({ sessions: [solo], teams: [], missions: [], now: fixture.now }), maps, touches });
  const project = graph.projects[0]!;
  assert.deepEqual([project.rows.length, project.more], [30, 1]);
  assert.ok(!project.rows.some(row => row.path === "area30"));
  const link = areaFocus(graph, maps, areaId("shop-api", "area0"))!.links[0]!;
  assert.deepEqual([link.path, link.agents], ["area30", 1]);
  assert.deepEqual(areaFocus(graph, maps, link.id)!.agents.map(agent => agent.touches), [{ read: 1 }]);
});

test("area paths fall back to two folders without a code map and to the deepest mapped folder with one", () => {
  const known = new Set(["src", "src/domain", "src/domain/cart"]);
  assert.equal(areaOf("src/domain/cart/totals.ts", known), "src/domain/cart");
  assert.equal(areaOf("src/domain/tax/rules.ts", known), "src/domain");
  assert.equal(areaOf("README.md", known), ".");
  assert.equal(areaOf("src/domain/cart/totals.ts", undefined), "src/domain");
  assert.equal(areaOfOwned("src/domain/cart", known), "src/domain/cart");
  assert.equal(areaOfOwned("src/domain/cart/", undefined), "src/domain");
  assert.equal(areaOfOwned("app/page.tsx", undefined), "app");
});

test("context reads rotate through every team and session in bounded batches", () => {
  const plan = contextPlan(model);
  assert.deepEqual(plan.projects, ["shop-api", "shop-web"]);
  assert.ok(plan.teams.length > 0 && plan.sessions.length > 0);
  for (const size of [1, 3, 4]) for (const items of [plan.teams, plan.sessions, ["a", "b", "c", "d", "e"]]) {
    let offset = 0;
    const seen = new Set<string>();
    for (let round = 0; round < items.length; round++) {
      const next = nextBatch(items, offset, size);
      assert.ok(next.batch.length <= size && next.batch.length === Math.min(size, items.length));
      for (const item of next.batch) seen.add(item);
      offset = next.offset;
    }
    assert.deepEqual([...seen].sort(), [...items].sort(), `size ${size}`);
  }
  assert.deepEqual(nextBatch([], 3, 4), { batch: [], offset: 0 });
  const merged = teamTouches([fixture.touches[fixture.teams[0]!.id], undefined]);
  assert.deepEqual(Object.keys(merged).sort(), fixture.teams[0]!.members.map(member => member.sessionId).sort());
});

test("project maps rotate in batches of three and membership churn starts no extra reads", async () => {
  const reads: string[] = [];
  const feed = createContextFeed("map", async id => { reads.push(id); return { id }; });
  feed.setActive(true);
  const projects = ["a", "b", "c", "d", "e", "f"];
  feed.setWanted(projects);
  const first = feed.refresh();
  for (let i = 0; i < 100; i++) feed.setWanted([...projects, String(i)]);
  feed.setWanted(projects);
  assert.deepEqual(reads, ["a"]);
  await first;
  assert.deepEqual(reads, ["a", "b", "c"]);
  await feed.refresh();
  assert.deepEqual(reads, projects);
  assert.deepEqual(Object.keys(feed.snapshot().values).sort(), projects);
});

test("Graph waits for a new session even after an empty poll and reports empty areas only after a sample", async () => {
  const solo = fixture.sessions.find(session => session.title === "explore flaky test")!;
  const live = buildSwarm({ sessions: [solo], teams: [], missions: [], now: fixture.now });
  const { sessions } = contextPlan(live);
  const feed = createContextFeed("session", async id => ({ ...fixture.sessionTouches[id]!, files: [] }));
  feed.setActive(true);
  await feed.refresh();
  const status = () => areaStatus(areas({ model: live, touches: feed.snapshot().values }), feed.snapshot().pending(sessions));
  assert.equal(status().emptyProject, undefined);
  feed.setWanted(sessions);
  assert.equal(status().heading, "Reading code context…");
  assert.equal(status().emptyFocus, "Reading code context…");
  const first = feed.refresh();
  assert.equal(status().emptyProject, undefined);
  await first;
  assert.equal(status().heading, "No planned or observed file activity yet.");
  assert.equal(status().emptyProject, "No touched areas in this project yet.");
  assert.equal(feed.snapshot().pending(["replacement"]), true);
  const partial = areaStatus(areas(), feed.snapshot().pending([...sessions, "new"]));
  assert.equal(partial.heading, "Reading code context…");
  assert.equal(partial.emptyProject, undefined);
});

test("new entries take the first slots of the next bounded batch before routine refreshes", async () => {
  for (const kind of ["map", "session", "team"] as const) {
    const reads: string[] = [];
    const feed = createContextFeed(kind, async id => { reads.push(id); return { id }; });
    const size = kind === "team" ? 4 : 3;
    const ids = ["a", "b", "c", "d"].slice(0, size);
    feed.setWanted(ids);
    feed.setActive(true);
    await feed.refresh();
    const expanded = [...ids, "x", "y"];
    feed.setWanted(expanded);
    assert.equal(feed.snapshot().pending(expanded), true);
    assert.deepEqual(reads, ids);
    await feed.refresh();
    assert.deepEqual(reads.slice(size), ["x", "y", ...ids.slice(0, size - 2)]);
    assert.equal(feed.snapshot().pending(expanded), false);
  }
});

test("a failed first read stays unresolved without displacing unsampled sessions or retrying refusals", async () => {
  const reads: string[] = [];
  const feed = createContextFeed("session", async id => {
    reads.push(id);
    if (reads.length === 1) throw new Error("offline");
    return id === "b" ? NOT_SHARED : { id };
  });
  const ids = ["a", "b", "c", "d"];
  feed.setWanted(ids);
  feed.setActive(true);
  await feed.refresh();
  assert.equal(feed.snapshot().pending(["a"]), true);
  assert.equal(feed.snapshot().pending(["b", "c"]), false);
  assert.equal(feed.snapshot().pending(["d"]), true);
  await feed.refresh();
  assert.deepEqual(reads, ["a", "b", "c", "d", "a", "c"]);
  assert.equal(feed.snapshot().pending(ids), false);
  assert.equal(feed.snapshot().failed, false);
});

test("leaving the screen invalidates outstanding context and stops the rest of every batch", async () => {
  for (const kind of ["map", "session", "team"] as const) {
    const reads: string[] = [];
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    const feed = createContextFeed(kind, async id => {
      reads.push(id);
      if (reads.length === 1) { await delayed; return NOT_SHARED; }
      return { id };
    });
    feed.setWanted(["a", "b", "c"]);
    feed.setActive(true);
    const old = feed.refresh();
    feed.setActive(false);
    await feed.refresh();
    finish();
    await old;
    assert.deepEqual(reads, ["a"]);
    assert.equal(feed.snapshot().refused, 0);
    assert.equal(feed.snapshot().pending(["a"]), true);
    feed.setActive(true);
    await feed.refresh();
    assert.deepEqual(reads, ["a", "a", "b", "c"]);
    assert.deepEqual(feed.snapshot().values.a, { id: "a" });
  }
});

test("rapid refocus coalesces into one refresh of the latest membership after the outstanding read settles", async () => {
  const reads: string[] = [];
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  const feed = createContextFeed("team", async id => {
    reads.push(id);
    if (reads.length === 1) { await delayed; throw new Error("obsolete"); }
    return { id };
  });
  feed.setWanted(["a", "b"]);
  feed.setActive(true);
  const first = feed.refresh();
  for (let i = 0; i < 10; i++) {
    feed.setActive(false);
    feed.setWanted(["a", String(i)]);
    feed.setActive(true);
    void feed.refresh();
  }
  assert.deepEqual(reads, ["a"]);
  finish();
  await first;
  assert.deepEqual(reads, ["a", "a", "9"]);
  assert.equal(feed.snapshot().failed, false);
  assert.deepEqual(feed.snapshot().values, { a: { id: "a" }, "9": { id: "9" } });
});

test("a removed and rejoined session cannot inherit a late result from its previous membership", async () => {
  const reads: string[] = [];
  const feed = createContextFeed("session", async id => { reads.push(id); return { id }; });
  feed.setActive(true);
  feed.setWanted(["a", "b", "c"]);
  const old = feed.refresh();
  feed.setWanted(["c"]);
  feed.setWanted(["a", "b"]);
  await old;
  assert.deepEqual(reads, ["a"]);
  assert.deepEqual(feed.snapshot().values, {});
  assert.equal(feed.snapshot().pending(["a", "b"]), true);
  await feed.refresh();
  assert.deepEqual(reads, ["a", "a", "b"]);
});

test("a failed session retains its last value and warning through unrelated successes until recovery or removal", async () => {
  let revision = 1;
  const feed = createContextFeed("session", async id => {
    if (id === "a" && revision === 2) throw new Error("offline");
    return { revision };
  });
  const sessions = ["a", "b", "c", "d", "e", "f"];
  feed.setActive(true);
  feed.setWanted(sessions);
  await feed.refresh();
  await feed.refresh();
  revision = 2;
  await feed.refresh();
  await feed.refresh();
  assert.deepEqual(feed.snapshot().values.a, { revision: 1 });
  assert.deepEqual(feed.snapshot().values.f, { revision: 2 });
  assert.ok(feed.snapshot().failed);
  revision = 3;
  await feed.refresh();
  assert.deepEqual(feed.snapshot().values.a, { revision: 3 });
  assert.equal(feed.snapshot().failed, false);
  revision = 2;
  await feed.refresh();
  await feed.refresh();
  assert.ok(feed.snapshot().failed);
  feed.setWanted(sessions.slice(1));
  assert.equal(feed.snapshot().failed, false);
  assert.equal(feed.snapshot().values.a, undefined);
});

test("the machine line shows CPU, memory and total sessions, marks use at ninety percent, and says when a value is unavailable", () => {
  const line = resourceLine({ cpu: { usagePercent: 34.4 }, memory: { totalBytes: 1000, availableBytes: 390 }, sessions: [{ sessionId: "a" }, { sessionId: "b" }] });
  assert.deepEqual(line.parts.map(part => part.text), ["CPU 34%", "Memory 61%", "2 sessions"]);
  assert.deepEqual(line.parts.map(part => part.high), [false, false, false]);
  assert.equal(line.spoken, "Machine: CPU 34 percent used, memory 61 percent used, 2 sessions");
  const busy = resourceLine({ cpu: { usagePercent: RESOURCE_HIGH }, memory: { totalBytes: 100, availableBytes: 5 }, sessions: [{ sessionId: "a" }] });
  assert.deepEqual(busy.parts.map(part => [part.text, part.high]), [["CPU 90%", true], ["Memory 95%", true], ["1 session", false]]);
  const blind = resourceLine({ cpu: { usagePercent: null }, memory: { totalBytes: 0, availableBytes: 0 } });
  assert.deepEqual(blind.parts.map(part => part.text), ["CPU unavailable", "Memory unavailable"]);
  assert.equal(blind.spoken, "Machine: CPU use unavailable, memory use unavailable");
  assert.equal(memoryPercent({ totalBytes: 100, availableBytes: null }), null);
  assert.equal(memoryPercent(undefined), null);
  assert.deepEqual(resourceLine({ cpu: { usagePercent: 140 } }).parts[0], { key: "cpu", text: "CPU 100%", high: true });
});

test("code areas without any context still list planned and integrated paths from team tasks", () => {
  const plain = areas({ maps: {}, touches: {} });
  const kinds = new Set(plain.projects.flatMap(project => project.rows.flatMap(row => rowKinds(row))));
  assert.deepEqual([...kinds].sort(), ["integrated", "planned"]);
  assert.ok(plain.unobserved > 0);
  const payments = plain.projects.flatMap(project => project.rows).find(row => row.path === "src/payments")!;
  assert.ok(payments.agents.some(agent => agent.touches.integrated === 2 && agent.touches.planned === 1));
  const maps: Record<string, CodeMap> = {};
  assert.deepEqual(codeAreas({ model: buildSwarm({ sessions: [], teams: [], missions: [], now: 0 }), teams: [], maps, touches: {}, projectName: id => id, now: 0 }), { projects: [], touching: 0, unobserved: 0 });
});
