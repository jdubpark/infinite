import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { waitFor } from "./helpers.js";
import { loadMutatedModule } from "./helpers/red-mutant.js";
import { scriptedMissionHarness } from "./mission-harness.js";
import { MissionService } from "../packages/host/src/missions.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { TeamError } from "../packages/host/src/teams.js";
import { SealedDirectorySyncError, unseal } from "../packages/host/src/vault.js";

const SEED = Number(process.env.SIM_SEED ?? 744);
const STEPS = Number(process.env.SIM_STEPS ?? 320);
assert.ok(Number.isSafeInteger(SEED) && Number.isSafeInteger(STEPS), "SIM_SEED and SIM_STEPS must be integers");
const MISSIONS = 4;
const I1 = "I1: a request answered 200 or applied survives a restart, with its effect, once";
const I2 = "I2: a refused request changes nothing in the stored record";
const I3 = "I3: a change whose directory sync failed is applied and on disk";
const actions = ["steer", "extend", "pause", "resume", "answer", "cancel"] as const;
const faults = [undefined, undefined, undefined, "write", "sync"] as const;
type Request = { action: (typeof actions)[number]; missionId: string; body: { requestId: string; revision: number }; minutes: number };
type World = { id: string; deadlineAt: string; revision: number; decisionId: string; confirmed: Map<string, Request>; sent: Request[]; unsynced: boolean };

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
  let pending: (typeof faults)[number];
  fsModule.openSync = ((...args: Parameters<typeof originalOpen>) => {
    const path = String(args[0]), kind = path === directory && args[1] === "r" ? "sync" : path.startsWith(directory) && args[1] === "wx" ? "write" : undefined;
    if (kind && kind === pending) {
      pending = undefined;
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
  const inMemory = ({ id }: World): unknown => JSON.parse(JSON.stringify((h.missions as unknown as { records: Map<string, unknown> }).records.get(id)));
  const onDisk = ({ id }: World) => unseal<unknown>(h.key, `mission:${id}`, readFileSync(join(directory, `${id}.sealed`), "utf8"));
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
    const before = worlds.map(inMemory);
    await h.restart({ start: false, service });
    count("restart");
    for (const world of worlds) { check(world, "after a restart"); world.unsynced = false; }
    assert.deepEqual(worlds.map(inMemory), before, `${I1} (after a restart)`);
  };
  try {
    for (let n = 1; n <= MISSIONS; n++) {
      const { id, deadlineAt } = await h.create(`Mission ${n}`);
      await h.report(n, { kind: "question", question: "Which format?", options: ["Short", "Long"] });
      const asked = await waitFor(async () => h.missions.get(id), mission => mission.status === "needs-input", 20000);
      worlds.push({ id, deadlineAt, revision: asked.revision, decisionId: asked.decisions[0]!.id, confirmed: new Map(), sent: [], unsynced: false });
    }
    await restart();
    for (let step = 0; step < STEPS; step++) {
      if (random.int(6) === 0) { await restart(); continue; }
      const world = random.pick(worlds), repeat = world.sent.length > 0 && random.int(world.unsynced ? 2 : 3) === 0, before = h.missions.get(world.id);
      const action = random.int(40) === 0 ? "cancel" : random.pick(before.status === "paused" ? ["extend", "resume"] as const : ["steer", "extend", "pause", "answer"] as const);
      const request: Request = repeat ? world.unsynced ? [...world.confirmed.values()].at(-1)! : random.pick(world.sent) : { action, missionId: world.id, body: { requestId: random.uuid(), revision: before.revision }, minutes: 5 + random.int(20) };
      const { requestId } = request.body;
      if (!repeat) world.sent.push(request);
      const fault = random.pick(faults), known = world.confirmed.has(requestId), at = `step ${step}: ${request.action}`, stored = inMemory(world);
      pending = fault;
      const error = await send(request).then(() => undefined, reason => reason as Error), hit = pending ? undefined : fault;
      pending = undefined;
      if (known) {
        count(!world.unsynced ? "repeated" : fault ? "retried before the sync, refused" : "retried before the sync");
        assert.equal(hit, world.unsynced ? fault : undefined, `${I1} (${at}: a retry saves the record again only while its directory sync is missing)`);
      }
      if (hit === "sync") {
        assert.ok(error instanceof SealedDirectorySyncError, `${I3} (${at}: the owner gets the unconfirmed answer)`);
        assert.ok(applied(world, requestId), `${I3} (${at}: the lookup)`);
        assert.deepEqual(onDisk(world), inMemory(world), `${I3} (${at})`);
      } else if (error) {
        assert.ok(hit === "write" || (!known && error instanceof TeamError && error.status === 409), `${I1} (${at}: ${error.message})`);
        count("refused");
        assert.deepEqual(inMemory(world), stored, `${I2} (${at}: in memory)`);
        assert.deepEqual(onDisk(world), stored, `${I2} (${at}: on disk)`);
      } else {
        assert.notEqual(hit, "write", `${I1} (${at}: confirmed after a failed write)`);
        assert.deepEqual(onDisk(world), inMemory(world), `${I1} (${at}: the confirmed record is on disk)`);
        if (!known) count(repeat ? "retried" : request.action);
      }
      if (!error || hit === "sync") { world.confirmed.set(requestId, request); world.unsynced = hit === "sync"; }
      check(world, at);
    }
    await restart();
    return counts;
  } finally {
    pending = undefined;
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
    for (const name of [...actions, "retried", "repeated", "retried before the sync", "retried before the sync, refused", "refused", "restart", "failed write", "failed sync"]) assert.ok(counts[name], `the default seed never reached: ${name}`);
});

const save = "draft => this.save(draft)", call = `saveThenAdopt(stored, known ? () => undefined : change, ${save});`;
const mutations = [
  { name: "an action is confirmed without a save", invariant: /^I1/, target: save, replacement: "() => undefined" },
  { name: "the change is adopted before it is saved", invariant: /^I2/, target: save, replacement: "draft => { Object.assign(stored, draft); this.save(draft); }" },
  { name: "a change whose directory sync failed is not adopted", invariant: /^I3/, target: call, replacement: `const prior = structuredClone(stored); try { ${call} } catch (error) { Object.assign(stored, prior); throw error; }` },
];
for (const { name, invariant, target, replacement } of mutations) {
  test(`the simulator catches a fault: ${name}`, { timeout: 120000 }, async () => {
    const { mod, cleanup } = await loadMutatedModule<typeof import("../packages/host/src/missions.js")>("packages/host/src/missions.ts", [{ target, replacement }]);
    try { await assert.rejects(simulate(SEED, mod.MissionService), (error: Error) => invariant.test(error.message)); }
    finally { cleanup(); }
  });
}
