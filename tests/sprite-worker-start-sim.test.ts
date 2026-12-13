import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SpriteWorkerStarts, workerGone, type StartRecord } from "../packages/host/src/sprites/worker-resume-state.js";
import { SpriteWorkerRetry } from "../packages/host/src/sprites/worker-retry.js";

const seed = 594;
const mutations = ["budget", "ownership", "scope", "integrity", "admission", "backoff", "stable", "reset", "notice", "hourly"] as const;
const plan = { profile: { command: "claude", args: ["--print"] }, hooks: { claude: true, codex: false } };

async function simulate(mutation?: typeof mutations[number]) {
  const dir = mkdtempSync(join(tmpdir(), "sprite-starts-"));
  const key = randomBytes(32);
  const open = (id = "session") => new SpriteWorkerStarts(dir, key, id);
  const retries = (id = "session") => new SpriteWorkerRetry(dir, key, id);
  let state = seed, attempts = 0, epoch = 1, infrastructure = 0, reported = false;
  const resets: string[] = [];
  const starts: number[] = [];
  const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  function verifyFile(file: string, read: (id?: string) => unknown) {
    assert.throws(() => read(mutation === "scope" ? "session" : "other"), "scope");
    const raw = readFileSync(file);
    try {
      if (mutation !== "integrity") writeFileSync(file, raw.subarray(0, raw.length - 5));
      assert.throws(() => read(), "integrity");
    } finally { writeFileSync(file, raw); }
  }
  function check(phase: StartRecord["phase"]) {
    const saved = open().read(), budget = retries().read();
    assert.equal(saved?.epoch, epoch, "ownership");
    assert.equal(saved?.phase, phase, phase === "stable" ? "stable" : "admission");
    assert.deepEqual(saved?.profile, plan.profile);
    assert.deepEqual(saved?.hooks, plan.hooks);
    assert.equal(budget.attempts, attempts, "budget");
    assert.equal(budget.infrastructure, infrastructure, "backoff");
    assert.equal(Boolean(budget.exhaustion), attempts === 3, "budget");
    assert.equal(Boolean(budget.exhaustion?.reported), reported, "notice");
    assert.deepEqual(budget.resets, resets, "reset");
    assert.deepEqual(budget.starts, starts, "hourly");
    verifyFile(join(dir, "sprite-worker.sealed"), id => open(id).read());
    verifyFile(join(dir, "sprite-retry.sealed"), id => retries(id).read());
  }
  try {
    for (let cycle = 0; cycle < 6; cycle++) {
      const failures = cycle % 2 ? 3 : 1 + (next() >>> 8) % 2;
      for (let retry = 0; retry < Math.min(failures + 1, 3); retry++) {
        epoch++;
        open().reserve(open().read(), mutation === "ownership" ? epoch - 1 : epoch, plan);
        const outages = 1 + (next() >>> 8) % 4;
        for (let n = 0; n < outages; n++) {
          const error = next() % 2 ? "lookup" : "token";
          if (mutation !== "backoff") retries().preparationFailed(retries().read(), error);
          infrastructure++;
          check("reserved");
          assert.throws(() => open().attached(epoch));
        }
        const sprite = { name: "member", dir: "runner", apiUrl: "unused", apiVersion: "v1",
          epoch, token: randomBytes(24).toString("hex"), resume: true as const };
        await open().starting(process.pid, { sprite, profile: plan.profile, attention: { hooks: plan.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 } });
        const apiDiedAfterClaim = cycle % 2 === 1 && retry === 0;
        if (!apiDiedAfterClaim) {
          retries().started(retries().read());
          infrastructure = 0;
        }
        check("starting");
        const saved = open().read();
        assert.ok(saved?.worker && saved.attemptId && saved.startedAt !== undefined);
        assert.equal(await workerGone(saved, undefined), false);
        assert.equal(await workerGone({ ...saved, worker: { ...saved.worker, born: "previous process" } }, process.pid), true);
        if (saved.worker.boot !== "unsupported")
          assert.equal(await workerGone({ ...saved, worker: { ...saved.worker, boot: "previous boot" } }, process.pid), true);
        assert.throws(() => open().attached(epoch - 1));
        assert.throws(() => open().failed(epoch - 1, "link"));
        assert.throws(() => open().stable(epoch - 1));
        const stable = retry === failures;
        const attached = stable || !retry || next() % 2 === 0;
        if (attached) {
          if (mutation !== "admission") open().attached(epoch);
          check("attached");
          if (stable && mutation !== "stable") open().stable(epoch);
        } else open().failed(epoch, next() % 2 === 0 ? "deadline" : "mismatch");
        const phase = stable ? "stable" : attached ? "attached" : "starting";
        check(phase);
        attempts = stable ? 0 : attempts + 1;
        infrastructure = 0;
        starts.push(saved.startedAt);
        const prior = open().read();
        assert.ok(prior);
        if (mutation === "hourly") prior.startedAt = 0;
        if (mutation !== "budget") retries().workerGone(retries().read(), prior);
        check(phase);
        retries().workerGone(retries().read(), open().read());
        check(phase);
        if (attempts === 3) {
          if (mutation !== "notice") retries().reported(retries().read());
          reported = true;
          check(phase);
          const requestId = randomUUID();
          if (mutation !== "reset") retries().reset(retries().read(), requestId);
          resets.push(requestId);
          starts.length = 0;
          attempts = 0;
          reported = false;
          assert.deepEqual(retries().read().resets, resets, "reset");
          retries().workerGone(retries().read(), open().read());
          check(phase);
        }
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("Sprite worker starts retain the retry budget and reject stale or damaged claims across reopen", async t => {
  t.diagnostic("seed=" + seed);
  await simulate();
  for (const mutation of mutations) await assert.rejects(simulate(mutation), new RegExp(mutation));
});
