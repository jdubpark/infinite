import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SpriteWorkerStarts, workerGone } from "../packages/host/src/sprites/worker-resume-state.js";

const seed = 594;
type Mutation = "budget" | "ownership" | "scope" | "integrity";
const plan = { profile: { command: "claude", args: ["--print"] }, hooks: { claude: true, codex: false } };

async function simulate(mutation?: Mutation) {
  const dir = mkdtempSync(join(tmpdir(), "sprite-starts-"));
  const file = join(dir, "sprite-worker.sealed");
  const key = randomBytes(32);
  const open = (id = "session") => new SpriteWorkerStarts(dir, key, id);
  let state = seed, attempts = 0, epoch = 1;
  const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  function check() {
    const saved = open().read();
    assert.equal(saved?.attempts, attempts, "budget");
    assert.equal(saved?.epoch, epoch, "ownership");
    assert.deepEqual(saved?.profile, plan.profile);
    assert.deepEqual(saved?.hooks, plan.hooks);
    assert.throws(() => open(mutation === "scope" ? "session" : "other").read(), "scope");
    const raw = readFileSync(file);
    try {
      if (mutation !== "integrity") writeFileSync(file, raw.subarray(0, raw.length - 5));
      assert.throws(() => open().read(), "integrity");
    } finally { writeFileSync(file, raw); }
  }
  try {
    for (let i = 0; i < 12; i++) {
      const failures = (next() >>> 8) % 3;
      for (let retry = 0; retry <= failures; retry++) {
        epoch++;
        open().reserve(open().read(), mutation === "ownership" ? epoch - 1 : epoch, plan);
        attempts++;
        check();
        assert.throws(() => open().attached(epoch));
      }
      const sprite = { name: "member", dir: "runner", apiUrl: "unused", apiVersion: "v1",
        epoch, token: randomBytes(24).toString("hex"), resume: true as const };
      await open().starting(process.pid, { sprite, profile: plan.profile, attention: { hooks: plan.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 } });
      check();
      const saved = open().read();
      assert.ok(saved?.worker);
      assert.equal(await workerGone(saved, undefined), false);
      assert.equal(await workerGone({ ...saved, worker: { ...saved.worker, born: "previous process" } }, process.pid), true);
      if (saved.worker.boot !== "unsupported")
        assert.equal(await workerGone({ ...saved, worker: { ...saved.worker, boot: "previous boot" } }, process.pid), true);
      assert.throws(() => open().attached(epoch - 1));
      check();
      if (mutation !== "budget") open().attached(epoch);
      attempts = 0;
      check();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("Sprite worker starts retain the retry budget and reject stale or damaged claims across reopen", async t => {
  t.diagnostic("seed=" + seed);
  await simulate();
  for (const mutation of ["budget", "ownership", "scope", "integrity"] as const)
    await assert.rejects(simulate(mutation), new RegExp(mutation));
});
