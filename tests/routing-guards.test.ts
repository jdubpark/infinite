import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Choice } from "../packages/host/src/routing-choice.js";
import { ROUTING_DEFAULTS } from "../packages/host/src/routing-policy.js";
import { guardExploration, shareAllows } from "../packages/host/src/routing-guards.js";
import type { ExploreGuards, RoutingKnobs } from "../packages/host/src/routing-types.js";

const knobs = (over: Partial<RoutingKnobs> = {}): RoutingKnobs => ({ ...ROUTING_DEFAULTS, ...over });
const OPEN: ExploreGuards = { pausedAt: null, spareAttempts: 10, share: { exploratory: 0, of: 40 } };
const EXPLORE_KNOBS = knobs({ minSpareAttempts: 4, maxExploreShare: 0.2 });

function unit(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0) / 2 ** 32;
}

test("a choice that does not explore is returned unchanged, and the guards do not read it", () => {
  const greedy: Choice = { basis: "sampled", chosen: "p1", greedy: "p1", explore: false, candidates: [] };
  assert.equal(guardExploration(greedy, { ...OPEN, pausedAt: "2026-11-15T00:00:00.000Z" }, EXPLORE_KNOBS), greedy);
  const single: Choice = { basis: "single-candidate", chosen: "p1", greedy: "p1", explore: false, candidates: [] };
  assert.equal(guardExploration(single, OPEN, EXPLORE_KNOBS), single);
});

test("guardExploration checks pause, then budget, then headroom, then share", () => {
  const explore: Choice = { basis: "sampled", chosen: "p2", greedy: "p1", explore: true, candidates: [] };
  const share = { exploratory: 9, of: 40 };
  const all = guardExploration(explore, { pausedAt: "x", spareAttempts: 0, nearLimit: true, share }, EXPLORE_KNOBS);
  const budget = guardExploration(explore, { pausedAt: null, spareAttempts: 3, nearLimit: true, share }, EXPLORE_KNOBS);
  for (const [guarded, basis] of [[all, "greedy-paused"], [budget, "greedy-budget"]] as const)
    assert.deepEqual([guarded.basis, guarded.chosen, guarded.explore], [basis, "p1", false]);
  const near = guardExploration(explore, { pausedAt: null, spareAttempts: 4, nearLimit: true, share }, EXPLORE_KNOBS);
  assert.equal(near.basis, "greedy-headroom");
  assert.equal(near.chosen, "p1");
  assert.equal(near.explore, false);
  assert.equal(guardExploration(explore, { pausedAt: null, spareAttempts: 4, nearLimit: false, share }, EXPLORE_KNOBS).basis, "greedy-share");
  const allowed = guardExploration(explore, { pausedAt: null, spareAttempts: 4, nearLimit: false, share: { exploratory: 0, of: 4 } }, EXPLORE_KNOBS);
  assert.equal(allowed, explore);
});

test("the share holds at every exploratory start for any interleaving, and a released row frees its place", () => {
  assert.equal(shareAllows({ exploratory: 0, of: 4 }, 0.2), true);
  assert.equal(shareAllows({ exploratory: 0, of: 3 }, 0.2), false);
  assert.equal(shareAllows({ exploratory: 9, of: 49 }, 0.2), true);
  assert.equal(shareAllows({ exploratory: 10, of: 49 }, 0.2), false);
  assert.equal(shareAllows({ exploratory: 0, of: 0 }, 0), false);
  assert.equal(shareAllows({ exploratory: 0, of: 1000 }, 0), false);

  const twelve = Array.from({ length: 12 }, (_, index) => index < 2);
  assert.equal(shareAllows({ exploratory: twelve.slice(0, 9).filter(Boolean).length, of: 9 }, 0.2), false);
  assert.equal(shareAllows({ exploratory: twelve.slice(1, 10).filter(Boolean).length, of: 9 }, 0.2), true);

  const WINDOW = 20;
  for (let seed = 0; seed < 1000; seed += 1) {
    type Row = { explore: boolean; state: "pending" | "applied" | "released" };
    const rows: Row[] = [];
    const counted = (): Row[] => rows.filter(row => row.state !== "released");
    for (let step = 0; step < 300; step += 1) {
      const action = unit(`action-${seed}-${step}`);
      const live = counted();
      if (action < 0.6 || live.length === 0) {
        const before = live.slice(-(WINDOW - 1));
        const share = { exploratory: before.filter(row => row.explore).length, of: before.length };
        const proposed: Choice = { basis: "sampled", chosen: "p2", greedy: "p1", explore: unit(`propose-${seed}-${step}`) < 0.5, candidates: [] };
        const guarded = guardExploration(proposed, { pausedAt: null, spareAttempts: 10, share }, EXPLORE_KNOBS);
        rows.push({ explore: guarded.explore, state: "pending" });
        if (guarded.explore) {
          const window = counted().slice(-WINDOW);
          const explorations = window.filter(row => row.explore).length;
          assert.ok(explorations <= 0.2 * window.length + 1e-9, `seed ${seed} step ${step}: ${explorations} of ${window.length}`);
        }
      } else if (action < 0.8) {
        const pending = rows.find(row => row.state === "pending");
        if (pending) pending.state = "applied";
      } else {
        const victim = live[Math.floor(unit(`victim-${seed}-${step}`) * live.length)];
        victim!.state = "released";
      }
    }
  }
});
