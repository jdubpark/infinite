import test from "node:test";
import assert from "node:assert/strict";
import type { Counts } from "./outcome-sim-script.js";
import { simulate, type Variant, Violation } from "./fixtures/check-correction-sim.js";

const ONLY = process.env.CHECK_CORRECTION_SIM_SEED;
const SEEDS = ONLY === undefined ? Array.from({ length: Number(process.env.CHECK_CORRECTION_SIM_SEEDS ?? 120) }, (_, index) => index + 1) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "CHECK_CORRECTION_SIM_SEED and CHECK_CORRECTION_SIM_SEEDS take integers");

async function sweep(counts: Counts, variant: Variant = {}): Promise<Violation | undefined> {
  for (const seed of SEEDS) {
    try { await simulate(seed, counts, variant); }
    catch (error) { if (error instanceof Violation) return error; throw error; }
  }
  return undefined;
}

const FLOORS: readonly string[] = ["start-after-check-1", "start-after-check-2", "restart", "restart:folder", "refused:folder", "saved:idle", "saved:with-runs", "corrected:live", "corrected:pinned",
  "corrected:paused", "corrected:blocked", "corrected:failed-setup", "refused:run", "refused:goal", "refused:starting", "refused:other-field", "refused:no-change"];

test("an owner's correction of the checks keeps its invariants under existing runs", async t => {
  const counts: Counts = {};
  const violation = await sweep(counts);
  if (violation) throw violation;
  t.diagnostic(`check correction sim: seeds ${SEEDS[0]} to ${SEEDS.at(-1)}, ${JSON.stringify(counts)}`);
  if (ONLY === undefined) for (const name of FLOORS) assert.ok((counts[name] ?? 0) >= 5, `${name} ran ${counts[name] ?? 0} times: the generator stopped producing it`);
});

const MUTATIONS: readonly { name: string; invariant: string; variant: Variant }[] = [
  { name: "the host does not look again directly before the write", invariant: "running-list", variant: { hooks: () => ({ finalBlocker: () => undefined }) } },
  { name: "a correction under a blocked run may carry another setting", invariant: "only-the-list", variant: { hooks: real => ({ running: id => real.running(id, true) }) } },
  { name: "a blocked run refuses the correction as before", invariant: "accepts", variant: { hooks: real => ({ running: id => real.running(id, false) }) } },
  { name: "the refusal does not name the run", invariant: "names-the-run", variant: { hooks: real => ({ blocker: id => real.blocker(id) && "A run is active." }) } },
  { name: "the runs do not record the change", invariant: "one-event", variant: { hooks: () => ({ corrected: () => undefined }) } },
  { name: "a live run keeps its passed checks", invariant: "check-head", variant: { hooks: (real, world) => ({ corrected: (id, changed) => {
    const heads = [...world.records.values()].map(stored => [stored, stored.checkHead] as const);
    real.corrected(id, changed);
    for (const [stored, head] of heads) stored.checkHead = head;
  } }) } },
  { name: "the correction reaches a pinned list", invariant: "pinned-list", variant: { hooks: (real, world) => ({ corrected: (id, changed) => {
    real.corrected(id, changed);
    for (const { run } of world.records.values()) if (run.handoff) run.handoff.project = { ...run.handoff.project, checks: [{ command: "node", args: ["corrected.mjs"] }] };
  } }) } },
  { name: "a refused request still reaches the project", invariant: "refused-unchanged", variant: { afterRefusal: world => { world.config.projects[0]!.team!.checks = [{ command: "node", args: ["refused.mjs"] }]; } } },
  { name: "the record of the change is not saved", invariant: "one-event", variant: { hooks: (real, world) => ({ corrected: (id, changed) => {
    const service = world.teams as unknown as { save(): void };
    service.save = () => undefined;
    real.corrected(id, changed);
    Reflect.deleteProperty(service, "save");
  } }) } },
];

for (const { name, invariant, variant } of MUTATIONS) {
  test(`the simulator catches a mutant: ${name} (${invariant})`, { skip: ONLY !== undefined && "CHECK_CORRECTION_SIM_SEED reruns one seed" }, async () => {
    const violation = await sweep({}, variant);
    assert.ok(violation, "no seed caught the mutant");
    assert.match(violation.message, new RegExp(`: ${invariant}: `), `caught by another invariant first: ${violation.message}`);
  });
}
