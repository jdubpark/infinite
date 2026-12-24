import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import headless from "@xterm/headless";
import { memberEntryId, memberEntryPostSchema } from "../packages/host/src/evidence/member-entry.js";
import { runnerDirectory } from "../packages/host/src/sprites/launch-guest.js";
import { SPRITE_WORK } from "../packages/host/src/sprites/launch-spec.js";
import { SPRITE_SCRATCH } from "../packages/host/src/sprites/member-types.js";
import { restoreSprite } from "../packages/host/src/sprites/worker-recording.js";
import { watchSpriteResume } from "../packages/host/src/sprites/worker-link-watch.js";
import { SpriteWorkerStarts, workerGone } from "../packages/host/src/sprites/worker-resume-state.js";
import { createEntryRoute, MAX_ATTEMPT_POSTS, MAX_ATTEMPT_READ_CALLS } from "../packages/host/src/team-entry-route.js";
import { teamReportEnvelopeSchema } from "../packages/host/src/team-types.js";
import { TerminalSnapshots } from "../packages/host/src/terminal-snapshot.js";
import type { Bootstrap, Session, WorkerState } from "../packages/host/src/types.js";
import { Journal, unseal } from "../packages/host/src/vault.js";
import { createTeamReportRoute } from "../packages/host/src/worker-team-report.js";
import { fixture } from "./sprite-launch-fake.js";

async function interrupted(t: TestContext, role: "implementer" | "project-manager" = "implementer") {
  const { dir, key, apiUrl, config } = await fixture(t);
  const id = randomUUID(), name = "member";
  const team = { memberId: randomUUID(), runId: randomUUID(), revision: 1, role, entryTools: true } as const;
  const session: Session = {
    id, team, provider: "claude", title: "Member", projectId: "fixture", cwd: dir, status: "starting",
    createdAt: new Date().toISOString(), contextVersion: 1, context: "", initialPrompt: "Work",
    runtime: { id: randomUUID(), location: "cloud", transport: "sprite", sprite: { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH } },
  };
  const plan = { profile: { command: "claude", args: [] }, hooks: { claude: true, codex: false } };
  const starts = new SpriteWorkerStarts(dir, key, id);
  await assert.rejects(starts.launch({ session, ...plan }, async () => {
    const state = unseal<WorkerState>(key, id + ":status", readFileSync(join(dir, "status.sealed"), "utf8"));
    assert.equal(state.seq, 0);
    assert.deepEqual(state.runtime, session.runtime);
    throw new Error("Interrupted before bootstrap");
  }), /Interrupted before bootstrap/);
  const reopened = new SpriteWorkerStarts(dir, key, id);
  assert.equal(await workerGone(reopened.read(), undefined), true);
  reopened.reserve(reopened.read(), 1, plan);
  const bootstrap: Bootstrap = {
    session, stateDir: dir, runDir: dir, key: "", executionIdentity: "production", codeMode: false, prompt: "", profile: plan.profile,
    attention: { hooks: plan.hooks, idleAfterMs: 20000, limitConfirmMs: 30000 },
    sprite: { name, apiUrl, apiVersion: config.apiVersion, token: randomUUID(), dir: runnerDirectory(team.memberId),
      resume: true, epoch: 1, outFrom: 0 },
  };
  await reopened.starting(process.pid, bootstrap);
  assert.equal(await workerGone(reopened.read(), undefined), false);
  const terminal = new headless.Terminal({ allowProposedApi: true });
  t.after(() => terminal.dispose());
  const journal = new Journal(join(dir, "events"), key, id);
  const restore = () => restoreSprite(bootstrap, dir, journal, terminal, new TerminalSnapshots(terminal), () => "");
  return { team, journal, restore, bootstrap };
}

test("a published Sprite session can resume before the first worker writes its status or journal", async t => {
  const { restore, journal } = await interrupted(t);
  const recovered = await restore();
  assert.ok(recovered);
  assert.equal(recovered.state.spriteOutSeq, 0);
  assert.equal(recovered.state.spriteEpoch, 1);
  assert.equal(recovered.recordedRunning, false);
  assert.equal(journal.seq, 0);
});

for (const kind of ["screened", "unscreened"] as const) {
  test(`a replacement Sprite worker preserves the original receipt for ${kind} plans`, async t => {
    const { team, journal, restore, bootstrap } = await interrupted(t, "project-manager");
    const { runId, memberId, revision } = team;
    const summary = kind === "screened" ? ["sk", "q".repeat(24)].join("-") : "Update the file.";
    const envelope = teamReportEnvelopeSchema.parse({
      requestId: randomUUID(), runId, memberId, revision,
      report: { kind: "plan", summary, tasks: [
        { id: "write", title: "Write a file", instructions: "Write a.txt", paths: ["a.txt"], dependsOn: [] },
      ] },
    });
    const expected = { requestId: envelope.requestId, digest: createHash("sha256").update(JSON.stringify(envelope)).digest("hex") };
    let liveReceipt: typeof expected | undefined;
    const live = createTeamReportRoute(bootstrap, journal.key, {
      running: () => true, receipt: () => liveReceipt, readRefusal: () => undefined,
      record(value, receipt) {
        assert.equal(value.report.kind, kind === "screened" ? "plan-credential-refusal" : "plan");
        journal.append("team-report", value);
        liveReceipt = receipt;
      },
    });
    const accepted = await live(envelope);
    assert.deepEqual(liveReceipt, expected);
    const recovered = await restore();
    assert.ok(recovered);
    assert.deepEqual(recovered.report, expected);
    const retry = createTeamReportRoute(bootstrap, journal.key, {
      running: () => false, receipt: () => recovered.report, readRefusal: () => undefined,
      record: () => assert.fail("A retry wrote a second report"),
    });
    assert.deepEqual(await retry(envelope), accepted);
    await assert.rejects(retry({ ...envelope, report: { ...envelope.report, summary: "Changed plan." } }), { status: 409 });
    assert.equal(journal.seq, 1);
  });
}

test("a replacement worker keeps entry receipts and per-attempt post and read limits", async t => {
  const { team, journal, restore } = await interrupted(t);
  const { runId, memberId, revision } = team;
  const binding = { runId, memberId, revision };
  function post(index: number) {
    const entry = memberEntryPostSchema.parse({ kind: "contract", summary: "Change " + index, body: { interface: "Route", change: "Return a result" } });
    return { op: "post", ...binding, requestId: memberEntryId(binding, entry), entry };
  }
  for (let i = 0; i < MAX_ATTEMPT_POSTS; i++) journal.append("team-entry", post(i));
  journal.appendAll("team-entry-read", Array.from({ length: MAX_ATTEMPT_READ_CALLS }, () => ({ op: "list", servedBytes: 12 })));
  const recovered = await restore();
  assert.ok(recovered);
  const route = createEntryRoute({
    team, history: recovered.entries, running: () => true, reported: () => false, own: () => ({ token: "", url: "" }),
    reader: () => assert.fail("Unexpected read"), readRun: () => assert.fail("Unexpected run read"), append: () => assert.fail("Unexpected post"),
  });
  assert.deepEqual(route.handle(post(0)), { entry: { entryId: post(0).requestId, state: "pending" } });
  assert.throws(() => route.handle(post(MAX_ATTEMPT_POSTS)), /entry-post-limit/);
  assert.throws(() => route.handle({ op: "list", ...binding }), /entry-read-limit/);
});

test("an outstanding deferred permission cannot become an implicit answer on worker recovery", async t => {
  const { journal, restore } = await interrupted(t);
  journal.append("lifecycle", { permissionChannel: { event: "deferred", callId: randomUUID() } });
  await assert.rejects(restore(), /outstanding deferred permission/);
  assert.equal(journal.seq, 1);
});

test("the resume watch records the reason and stops the worker at the 20 second link deadline", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log: string[] = [];
  const watch = watchSpriteResume({
    attached: () => assert.fail(), stable: () => assert.fail(),
    failed: (epoch, reason) => log.push(epoch + " " + reason),
  }, 3, () => log.push("stop"));
  t.mock.timers.tick(19_999);
  watch.connected(false);
  assert.deepEqual(log, []);
  t.mock.timers.tick(1);
  watch.connected(true);
  watch.failed("mismatch");
  assert.deepEqual(log, ["3 deadline", "stop"]);
});

test("a resumed worker needs one continuous minute on the link before its budget resets", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const log: string[] = [];
  const watch = watchSpriteResume({
    attached: epoch => log.push("attached " + epoch), stable: epoch => log.push("stable " + epoch),
    failed: () => assert.fail(),
  }, 4, () => assert.fail());
  t.mock.timers.tick(19_999);
  watch.connected(true);
  t.mock.timers.tick(59_999);
  watch.connected(false);
  t.mock.timers.tick(10_000);
  watch.connected(true);
  t.mock.timers.tick(59_999);
  assert.deepEqual(log, ["attached 4"]);
  t.mock.timers.tick(1);
  assert.deepEqual(log, ["attached 4", "stable 4"]);
});
