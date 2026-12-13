import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launchId, type LaunchOwner } from "../packages/host/src/sprites/launch-store.js";
import { MemberPlans, type SpriteWorkerPlan } from "../packages/host/src/sprites/member-source.js";

const seed = 573;
type Fault = "restore" | "scope" | "corruption" | "removal";
const owners: LaunchOwner[] = Array.from({ length: 4 }, (_, i) => ({
  kind: "team-member", runId: "run-" + (i % 2), memberId: "member-" + Math.floor(i / 2),
}));

function simulate(mutation?: Fault) {
  const dir = mkdtempSync(join(tmpdir(), "sprite-plan-"));
  const key = randomBytes(32);
  const expected = new Map<LaunchOwner, SpriteWorkerPlan>();
  let plans = new MemberPlans(dir, key), state = seed;
  const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  const path = (owner: LaunchOwner) => join(dir, "sprite-launches", launchId(owner) + ".plan");
  function save(owner: LaunchOwner, version: number) {
    const plan: SpriteWorkerPlan = {
      provider: "claude", profile: { command: "claude", args: ["--print"] }, codeMode: false,
      hooks: { claude: true, codex: false }, headless: { record: { channel: true } },
      context: { text: "private context " + version, version, sources: [], linksVersion: 0, root: "/fixture" },
      prompt: "private prompt " + version,
    };
    plans.save(owner, "session", plan);
    expected.set(owner, plan);
  }
  function check() {
    for (const owner of owners) {
      const plan = expected.get(owner);
      if (!plan) {
        assert.throws(() => plans.load(owner, "session"), /ENOENT/, "removal");
        continue;
      }
      const loaded = plans.load(owner, "session");
      if (mutation === "restore") loaded.context.version++;
      assert.deepEqual(loaded, { version: 1, ...plan }, "restore");
      assert.throws(() => plans.load(owner, mutation === "scope" ? "session" : "different"), "scope");
      assert.ok(!readFileSync(path(owner), "utf8").includes(plan.prompt));
    }
  }
  function corrupt(owner: LaunchOwner) {
    const saved = readFileSync(path(owner));
    writeFileSync(path(owner), saved.subarray(0, saved.length - 5));
    try {
      assert.throws(() => mutation === "corruption" ? expected.get(owner) : plans.load(owner, "session"), "corruption");
    } finally { writeFileSync(path(owner), saved); }
  }
  function remove(owner: LaunchOwner) {
    if (mutation !== "removal") plans.remove(owner);
    expected.delete(owner);
  }
  try {
    save(owners[0], 1);
    check();
    corrupt(owners[0]);
    check();
    remove(owners[0]);
    check();
    for (let step = 2; step <= 60; step++) {
      const owner = owners[(next() >>> 12) % owners.length];
      switch ((next() >>> 8) % 4) {
        case 0: remove(owner); break;
        case 1: plans = new MemberPlans(dir, key); break;
        case 2: if (expected.has(owner)) corrupt(owner); break;
        case 3: save(owner, step); break;
      }
      check();
    }
  } finally { rmSync(dir, { force: true, recursive: true }); }
}

test("Sprite worker plans preserve the launch snapshot through restarts and reject stale or damaged records", t => {
  t.diagnostic("seed=" + seed);
  simulate();
  for (const fault of ["restore", "scope", "corruption", "removal"] as const)
    assert.throws(() => simulate(fault), new RegExp(fault));
});
