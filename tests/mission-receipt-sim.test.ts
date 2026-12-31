import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { waitFor } from "./helpers.js";
import { loadMutatedModule } from "./helpers/red-mutant.js";
import { scriptedMissionHarness } from "./mission-harness.js";
import { MissionService } from "../packages/host/src/missions.js";
import type { Mission } from "../packages/host/src/mission-types.js";

const SEED = Number(process.env.SIM_SEED ?? 744);
const STEPS = Number(process.env.SIM_STEPS ?? 160);
assert.ok(Number.isSafeInteger(SEED) && Number.isSafeInteger(STEPS), "SIM_SEED and SIM_STEPS must be integers");
const MISSIONS = 4;
const I1 = "I1: a request answered 200 or applied survives a restart, with its effect, once";
const I2 = "I2: a refused request changes nothing, before and after a restart";
const actions = ["steer", "extend", "pause", "resume", "answer", "cancel"] as const;
const faults = [[], [], [], [], ["write"], ["sync"], ["sync", "sync"]] as const;
type Request = { action: (typeof actions)[number]; missionId: string; body: { requestId: string; revision: number }; minutes: number };
type World = { id: string; deadlineAt: string; revision: number; decisionId: string; confirmed: Map<string, Request>; sent: Request[] };

const fsModule = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const originalOpen = fsModule.openSync;

function prng(seed: number) {
  let counter = 0;
  const hash = (label: string) => createHash("sha256").update(`${seed}:${counter++}:${label}`).digest("hex");
  const int = (max: number) => Number.parseInt(hash("int").slice(0, 12), 16) % max;
  const uuid = () => hash("uuid").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
  return { int, uuid, pick: <T>(items: readonly T[]) => items[int(items.length)]! };
}

async function simulate(seed: number, service: typeof MissionService = MissionService) {
  const random = prng(seed), h = scriptedMissionHarness(), directory = join(h.config.stateDir, "missions");
  const counts: Record<string, number> = {}, count = (name: string) => { counts[name] = (counts[name] ?? 0) + 1; };
  let pending: string[] = [];
  fsModule.openSync = ((...args: Parameters<typeof originalOpen>) => {
    const path = String(args[0]), kind = path === directory && args[1] === "r" ? "sync" : path.startsWith(directory) && args[1] === "wx" ? "write" : undefined;
    if (kind && kind === pending[0]) {
      pending.shift();
      count(`failed ${kind}`);
      throw Object.assign(new Error(`EIO: injected ${kind} failure`), { code: "EIO" });
    }
    return originalOpen(...args);
  }) as typeof originalOpen;
  syncBuiltinESMExports();
  const worlds: World[] = [];
  const send = ({ action, missionId, body, minutes }: Request): Promise<Mission> => {
    if (action === "steer") return h.missions.steer(missionId, { ...body, text: `Direction ${body.requestId}` });
    if (action === "extend") return h.missions.extend(missionId, { ...body, minutes });
    if (action === "answer") return h.missions.answer(missionId, worlds.find(world => world.id === missionId)!.decisionId, { ...body, text: "Short" });
    return h.missions[action](missionId, body);
  };
  const applied = (world: World, requestId: string) => {
    const lookup = h.missions.lookupOperation(world.id, requestId);
    return lookup.found && lookup.state === "applied";
  };
  const checkApplied = (world: World, at: string) => {
    for (const { action, body } of world.confirmed.values()) assert.ok(applied(world, body.requestId), `${I1} (${at}: ${action} ${body.requestId} is gone)`);
  };
  const check = (world: World, at: string) => {
    checkApplied(world, at);
    const mission = h.missions.get(world.id), confirmed = [...world.confirmed.values()], of = (action: Request["action"]) => confirmed.filter(item => item.action === action);
    assert.equal(mission.revision, world.revision + confirmed.length, `${I1} (${at}: revision)`);
    assert.deepEqual(mission.steering.map(item => item.text), of("steer").map(item => `Direction ${item.body.requestId}`), `${I1} (${at}: directions)`);
    assert.equal(Date.parse(mission.deadlineAt) - Date.parse(world.deadlineAt), of("extend").reduce((sum, item) => sum + item.minutes, 0) * 60000, `${I1} (${at}: deadline)`);
    assert.equal(mission.decisions.filter(item => item.answer).length, of("answer").length, `${I1} (${at}: answer)`);
    const control = confirmed.filter(item => ["pause", "resume", "cancel"].includes(item.action)).at(-1)?.action;
    const status = control === "cancel" ? "cancelled" : control === "pause" ? "paused" : of("answer").length ? "planning" : "needs-input";
    assert.equal(mission.status, status, `${I1} (${at}: status)`);
  };
  const restart = async () => {
    const views = () => worlds.map(world => JSON.parse(JSON.stringify(h.missions.get(world.id))) as Mission), before = views();
    await h.restart({ start: false, service });
    count("restart");
    for (const world of worlds) checkApplied(world, "after a restart");
    assert.deepEqual(views(), before, `${I2} (after a restart)`);
    for (const world of worlds) check(world, "after a restart");
  };
  try {
    for (let n = 1; n <= MISSIONS; n++) {
      const { id, deadlineAt } = await h.create(`Mission ${n}`);
      await h.report(n, { kind: "question", question: "Which format?", options: ["Short", "Long"] });
      const asked = await waitFor(async () => h.missions.get(id), mission => mission.status === "needs-input", 20000);
      worlds.push({ id, deadlineAt, revision: asked.revision, decisionId: asked.decisions[0]!.id, confirmed: new Map(), sent: [] });
    }
    await restart();
    for (let step = 0; step < STEPS; step++) {
      if (random.int(6) === 0) { await restart(); continue; }
      const world = random.pick(worlds), repeat = world.sent.length > 0 && random.int(3) === 0, before = h.missions.get(world.id);
      const action = random.int(20) === 0 ? "cancel" : random.pick(before.status === "paused" ? ["extend", "resume"] as const : ["steer", "extend", "pause", "answer"] as const);
      const request: Request = repeat ? random.pick(world.sent) : { action, missionId: world.id, body: { requestId: random.uuid(), revision: before.revision }, minutes: 5 + random.int(20) };
      const { requestId } = request.body;
      if (!repeat) world.sent.push(request);
      pending = [...random.pick(faults)];
      const known = world.confirmed.has(requestId), error = await send(request).then(() => undefined, reason => reason as Error);
      pending = [];
      if (error) {
        count("refused");
        assert.ok(!known, `${I1} (step ${step}: the retry of a confirmed ${request.action} was refused: ${error.message})`);
      } else count(repeat ? known ? "repeated" : "retried" : request.action);
      if (!error || applied(world, requestId)) world.confirmed.set(requestId, request);
      else assert.deepEqual({ ...h.missions.get(world.id), updatedAt: before.updatedAt }, before, `${I2} (step ${step}: ${request.action})`);
      check(world, `step ${step}`);
    }
    await restart();
    return counts;
  } finally {
    pending = [];
    fsModule.openSync = originalOpen;
    syncBuiltinESMExports();
    h.close();
  }
}

test(`mission controls survive generated failures and restarts (SIM_SEED=${SEED})`, { timeout: 120000 }, async () => {
  console.log(`[mission-receipt-sim] SIM_SEED=${SEED} SIM_STEPS=${STEPS}`);
  const counts = await simulate(SEED);
  console.log(`[mission-receipt-sim] ${JSON.stringify(counts)}`);
  if (process.env.SIM_SEED === undefined && process.env.SIM_STEPS === undefined)
    for (const name of [...actions, "retried", "repeated", "refused", "restart", "failed write", "failed sync"]) assert.ok(counts[name], `the default seed never reached: ${name}`);
});

const mutations = [
  { name: "the change is adopted before it is saved", invariant: /^I1/, target: "saveThenAdopt(stored, change,", replacement: "saveThenAdopt(stored, draft => { change(draft); Object.assign(stored, draft); }," },
  { name: "a record whose directory sync failed stays on disk", invariant: /^I2/, target: "() => this.saved.delete(stored.mission.id));", replacement: "() => undefined);" },
];
for (const { name, invariant, target, replacement } of mutations) {
  test(`the simulator catches a fault: ${name}`, { timeout: 120000 }, async () => {
    const { mod, cleanup } = await loadMutatedModule<typeof import("../packages/host/src/missions.js")>("packages/host/src/missions.ts", [{ target, replacement }]);
    try { await assert.rejects(simulate(SEED, mod.MissionService), (error: Error) => invariant.test(error.message)); }
    finally { cleanup(); }
  });
}
