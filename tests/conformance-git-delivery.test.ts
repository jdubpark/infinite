import assert from "node:assert/strict";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { checkTrace, type Scenario } from "../packages/host/src/conformance/check.js";
import { GIT_DELIVERY_VOCABULARY } from "../packages/host/src/conformance/git-delivery-machine.js";
import { relayEvidence } from "../packages/host/src/goal-relay-evidence.js";
import { renumber } from "./fixtures/conformance-builders.js";
import {
  assertFail,
  assertPass,
  createGitHarness,
  internals,
  mulberry32,
  type Family,
} from "./fixtures/conformance-git-harness.js";
import { relayFixture } from "./helpers/relay-fixture.js";

let sharedRelay: Promise<Awaited<ReturnType<typeof relayFixture>>> | undefined;
const relayCleanups: Array<() => unknown> = [];
function getSharedRelay() {
  if (!sharedRelay) {
    sharedRelay = relayFixture({ after: (fn: () => unknown) => { relayCleanups.push(fn); } } as unknown as TestContext, { mixed: true });
  }
  return sharedRelay;
}
after(async () => {
  for (const fn of relayCleanups.splice(0).reverse()) await fn();
});

const DEFAULT_SEEDS = 12;
const ONLY = process.env.CONFORMANCE_GIT_SEED;
const COUNT = Number(process.env.CONFORMANCE_GIT_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.CONFORMANCE_GIT_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "CONFORMANCE_GIT_* take integers");
const DEFAULT_CORPUS = ONLY === undefined && COUNT === DEFAULT_SEEDS && BASE_SEED === 1;

test("GS1, GS2, GS3, GS4: merge, family hold, policy change, and PR mode on real TeamService", async () => {
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.deliverMerge(del, 42);
      assertPass(h.sink.steps(), {
        name: "GS1",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.policy-set", where: { mode: "merge" } },
          { kind: "git.authored" },
          { kind: "git.lineage" },
          { kind: "git.check", where: { passed: true } },
          { kind: "git.review", where: { verdict: "approved" } },
          { kind: "git.gate", where: { result: "pass" } },
          { kind: "git.dispatch" },
          { kind: "git.report", where: { kind: "delivery" } },
          { kind: "git.recorded", where: { method: "merge", claim: "agent-report" } },
          { kind: "git.attempt-cleared", where: { cause: "merge-recorded" } },
        ],
      }, "GS1");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("claude");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assertPass(h.sink.steps(), {
        name: "GS2",
        machine: "git-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "git.gate", where: { result: "reviewer-family-required" } },
          { kind: "git.hold" },
        ],
        forbidden: [{ kind: "git.dispatch" }],
      }, "GS2");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      h.setPolicy({ mode: "pr", repository: "example/app", baseBranch: "main" });
      const del = await h.queueDeliveryMember();
      await assert.rejects(h.launchDelivery(del), /policy changed/i);
      assertPass(h.sink.steps(), {
        name: "GS3",
        machine: "git-delivery",
        outcome: "early-refusal",
        required: [
          { kind: "git.policy-set", exactCount: 2 },
          { kind: "git.gate", where: { result: "policy-changed" } },
        ],
        forbidden: [{ kind: "git.dispatch" }],
      }, "GS3");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "pr" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("claude");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.deliverPr(del, 88);
      assertPass(h.sink.steps(), {
        name: "GS4",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.policy-set", where: { mode: "pr" } },
          { kind: "git.dispatch" },
          { kind: "git.report", where: { kind: "pull-request" } },
          { kind: "git.recorded", where: { method: "pull-request" } },
        ],
        forbidden: [{ kind: "git.recorded", where: { method: "merge" } }],
      }, "GS4");
    } finally { await h.close(); }
  }
});

test("GS5, GS6, GS7, GS8, GS9, GS10, post-save guard, and recovery retries on real TeamService", async () => {
  {
    const h = createGitHarness({ mode: "pr" });
    try {
      const head = await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.crashAndRestart("after-dispatch-save");
      h.sink.harness("git-delivery", h.stored.run.id, "git.remote-observed", { branchHead: head, pr: 77, merged: false, mergeCommit: null });
      const loadedDel = h.stored.run.members.find(m => m.memberId === del.memberId)!;
      await h.reconcile(loadedDel, {
        kind: "delivery-reconciliation",
        repository: "example/app",
        branch: h.stored.run.branch,
        headCommit: head,
        baseHeadCommit: h.stored.run.baseCommit,
        disposition: "pull-request",
        remoteHeadCommit: head,
        pullRequestUrl: "https://github.com/example/app/pull/77",
        summary: "PR open.",
      });
      assertPass(h.sink.steps(), {
        name: "GS5",
        machine: "git-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "git.dispatch" },
          { kind: "host.crash", where: { point: "after-dispatch-save" } },
          { kind: "host.restart" },
          { kind: "git.attempt-observed", where: { present: true } },
          { kind: "git.report", where: { kind: "delivery-reconciliation" } },
        ],
        forbidden: [{ kind: "git.dispatch", maxCount: 1 }],
      }, "GS5");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await internals(h.service).switchLimitedMember(h.stored, del, {
        provider: "codex", limit: "usage", confidence: "corroborated", message: "limit", at: new Date().toISOString(), seq: 1,
      });
      assertPass(h.sink.steps(), {
        name: "GS6",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.dispatch" },
          { kind: "git.blocked", where: { code: "delivery-reconciliation-required" } },
        ],
        forbidden: [{ kind: "git.dispatch", maxCount: 1 }],
      }, "GS6");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge", withRemote: true });
    try {
      await h.authorAndIntegrate("claude", "a.txt");
      await h.publishNow();
      await h.authorAndIntegrate("gpt", "b.txt");
      const goodRemote = h.remoteDir!;
      h.f.config.source = { remoteOverrides: { fixture: join(goodRemote, "nonexistent.git") } };
      await h.publishNow();
      h.f.config.source = { remoteOverrides: { fixture: goodRemote } };
      h.advance(120_000);
      await h.publishNow();
      const gs7Steps = h.sink.steps();
      assertPass(gs7Steps, {
        name: "GS7",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.publish", where: { result: "failed" } },
          { kind: "git.publication" },
          { kind: "git.publish", where: { result: "published" } },
        ],
      }, "GS7");
      const firstPubIdx = gs7Steps.findIndex(st => st.kind === "git.publication");
      const dropFirstPub = renumber(gs7Steps.filter((_, i) => i !== firstPubIdx));
      assertFail(dropFirstPub, {
        name: "M-GD7-drop-first-pub",
        machine: "git-delivery",
        outcome: "terminal",
        required: [{ kind: "git.publish" }],
      }, "MissingObservation", "GD7", "M-GD7-drop-first-pub");
      const lastPubIdx = gs7Steps.findLastIndex(st => st.kind === "git.publication");
      const dropLastPub = renumber(gs7Steps.filter((_, i) => i !== lastPubIdx));
      assertFail(dropLastPub, {
        name: "M-GD7-drop-last-pub",
        machine: "git-delivery",
        outcome: "terminal",
        required: [{ kind: "git.publish" }],
      }, "MissingObservation", "outcome", "M-GD7-drop-last-pub");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge", withMovedBaseSource: true });
    try {
      const head1 = await h.authorAndIntegrate("claude", "work.txt");
      await h.runCheck();
      await h.review("gpt");
      const del1 = await h.queueDeliveryMember();
      await h.launchDelivery(del1);
      const movedBase = h.moveUpstreamMain("upstream.txt");
      await h.reconcile(del1, {
        kind: "delivery-reconciliation",
        repository: "example/app",
        branch: h.stored.run.branch,
        headCommit: head1,
        baseHeadCommit: movedBase,
        disposition: "no-publication",
        summary: "Base moved.",
      });
      await h.runCheck();
      await h.review("gpt");
      const del2 = await h.queueDeliveryMember();
      await h.launchDelivery(del2);
      await h.deliverMerge(del2, 55);
      assertPass(h.sink.steps(), {
        name: "GS8",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.report", where: { kind: "delivery-reconciliation", disposition: "no-publication" } },
          { kind: "git.revision", where: { cause: "moved-base" } },
          { kind: "git.attempt-cleared", where: { cause: "revision-advanced" } },
          { kind: "git.gate", where: { revision: 2, result: "pass" } },
        ],
      }, "GS8");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.deliverMerge(del, 61);
      const rf = await getSharedRelay();
      const ev = relayEvidence({ ...rf.input, tracer: h.sink });
      assert.equal(ev.reason, "eligible");
      assertPass(h.sink.steps(), {
        name: "GS9",
        machine: "git-delivery",
        outcome: "terminal",
        required: [
          { kind: "git.recorded", where: { method: "merge" } },
          { kind: "git.goal-evidence", where: { accepted: true, source: "host-receipt" } },
        ],
        forbidden: [{ kind: "git.goal-evidence", where: { source: "agent-report", accepted: true } }],
      }, "GS9");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.deliverMerge(del, 62);
      await h.crashAndRestart("after-recorded-save");
      assertPass(h.sink.steps(), {
        name: "GS10",
        machine: "git-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "git.recorded" },
          { kind: "host.crash", where: { point: "after-recorded-save" } },
          { kind: "host.restart" },
          { kind: "git.attempt-observed", where: { present: false } },
        ],
        forbidden: [{ kind: "git.dispatch", maxCount: 1 }],
      }, "GS10");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      const head = await h.authorAndIntegrate("claude", "retry.txt");
      await h.runCheck();
      await h.review("gpt");
      const del1 = await h.queueDeliveryMember();
      await h.launchDelivery(del1);
      await h.reconcile(del1, {
        kind: "delivery-reconciliation",
        repository: "example/app",
        branch: h.stored.run.branch,
        headCommit: head,
        baseHeadCommit: h.stored.run.baseCommit,
        disposition: "no-publication",
        summary: "No remote publication yet.",
      });
      const del2 = h.stored.run.members.find(m => m.role === "delivery" && m.memberId !== del1.memberId && m.status === "queued");
      assert.ok(del2);
      assert.equal(h.readDisk().deliveryAttempt?.memberId, del2.memberId);
      await h.crashAndRestart("after-dispatch-save");
      const loadedDel2 = h.stored.run.members.find(m => m.memberId === del2.memberId)!;
      await h.launchDelivery(loadedDel2);
      await h.deliverMerge(loadedDel2, 91);
      assertPass(h.sink.steps(), {
        name: "bounded-delivery-retry",
        machine: "git-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "git.attempt-cleared", where: { cause: "reconciled" } },
          { kind: "git.gate", where: { result: "pass" }, exactCount: 2 },
          { kind: "git.attempt-observed", where: { present: true, memberId: del2.memberId } },
          { kind: "git.recorded", where: { method: "merge" } },
        ],
      }, "bounded-delivery-retry");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      const head = await h.authorAndIntegrate("claude", "retry-mid-prep.txt");
      await h.runCheck();
      await h.review("gpt");
      const del1 = await h.queueDeliveryMember();
      await h.launchDelivery(del1);
      del1.status = "stopped";
      del1.report = {
        kind: "delivery-reconciliation",
        repository: "example/app",
        branch: h.stored.run.branch,
        headCommit: head,
        baseHeadCommit: h.stored.run.baseCommit,
        disposition: "no-publication",
        summary: "No remote publication yet.",
      };
      const restore = h.blockSaves(target => target.deliveryAttempt?.memberId !== del1.memberId);
      try {
        internals(h.service).consume(h.stored, del1);
        const until = Date.now() + 10_000;
        while (h.stored.pending && Date.now() < until) await delay(10);
        await h.service.idle();
      } finally { restore(); }
      assert.equal(h.readDisk().deliveryAttempt?.memberId, del1.memberId);
      assert.equal(h.sink.steps().some(st => st.kind === "git.attempt-cleared"), false);
      await h.crashAndRestart("after-report-before-save");
      assert.equal(h.stored.deliveryAttempt?.memberId, del1.memberId);
      assert.equal(h.stored.run.status, "blocked");
      const otherDel = await h.queueDeliveryMember();
      await assert.rejects(() => h.launchDelivery(otherDel), /different delivery attempt is unresolved/i);
      assertPass(h.sink.steps(), {
        name: "retry-crash-before-replacement-save",
        machine: "git-delivery",
        outcome: "crash-cut",
        required: [
          { kind: "git.report", where: { kind: "delivery-reconciliation", memberId: del1.memberId } },
          { kind: "host.crash", where: { point: "after-report-before-save" } },
          { kind: "git.attempt-observed", where: { present: true, memberId: del1.memberId } },
          { kind: "git.gate", where: { result: "reconciliation-required" } },
        ],
        forbidden: [{ kind: "git.attempt-cleared", where: { cause: "reconciled" } }],
      }, "retry-crash-before-replacement-save");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      const head1 = await h.authorAndIntegrate("claude", "ok.txt");
      const beforeInt = h.sink.steps().filter(st => st.kind === "git.integrate").length;
      const beforeLin = h.sink.steps().filter(st => st.kind === "git.lineage").length;
      const secondMember = await h.prepareAuthorMember("gpt", "fail-save.txt");
      const restore = h.blockSaves(target => target.pending === undefined);
      try {
        internals(h.service).consume(h.stored, secondMember);
        const until = Date.now() + 10_000;
        while (h.stored.pending && Date.now() < until) await delay(10);
        await h.service.idle();
      } finally { restore(); }
      assert.equal(h.readDisk().run.headCommit, head1);
      assert.equal(h.sink.steps().filter(st => st.kind === "git.integrate").length, beforeInt);
      assert.equal(h.sink.steps().filter(st => st.kind === "git.lineage").length, beforeLin);
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "pr" });
    try {
      const head = await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assert.throws(() => {
        del.status = "stopped";
        del.report = {
          kind: "delivery-reconciliation",
          repository: "example/app",
          branch: h.stored.run.branch,
          headCommit: head,
          baseHeadCommit: h.stored.run.baseCommit,
          disposition: "no-publication",
          remoteHeadCommit: head,
          summary: "Mismatched.",
        };
        internals(h.service).consume(h.stored, del);
      }, /does not identify the exact reviewed head/i);
      assertPass(h.sink.steps(), {
        name: "green-control-report-refused",
        machine: "git-delivery",
        outcome: "terminal",
        required: [{ kind: "git.report-refused", where: { kind: "delivery-reconciliation" } }],
        forbidden: [{ kind: "git.report" }],
      }, "green-control-report-refused");
    } finally { await h.close(); }
  }
});

for (const restarted of [false, true]) test(`an inspection that waits for the audit gate ${restarted ? "and is read again after a restart gives one report in each host process" : "gives one report, however often the host reads it"}`, async () => {
  const h = createGitHarness({ mode: "merge" });
  try {
    const head = await h.authorAndIntegrate("claude", "waiting.txt");
    await h.runCheck();
    await h.review("gpt");
    const first = await h.queueDeliveryMember();
    await h.launchDelivery(first);
    const audit = (closed: boolean) => { (h.service as unknown as { options: { audit?: unknown } }).options.audit = closed ? { gate: { allows: () => false } } : undefined; };
    const read = () => {
      const member = h.stored.run.members.find(item => item.memberId === first.memberId)!;
      return h.reconcile(member, member.report as Parameters<typeof h.reconcile>[1]);
    };
    first.report = { kind: "delivery-reconciliation", repository: "example/app", branch: h.stored.run.branch, headCommit: head, baseHeadCommit: h.stored.run.baseCommit!,
      disposition: "no-publication", summary: "No remote publication yet." };
    audit(true);
    await read();
    if (restarted) { await h.crashAndRestart("while-waiting"); audit(true); }
    await read();
    assert.equal(h.stored.deliveryAttempt?.memberId, first.memberId);
    audit(false);
    await read();
    const next = h.stored.run.members.find(member => member.memberId === h.stored.deliveryAttempt?.memberId)!;
    assert.notEqual(next.memberId, first.memberId);
    await h.launchDelivery(next);
    await h.deliverMerge(next, 92);
    assertPass(h.sink.steps(), {
      name: "waiting-inspection", machine: "git-delivery", outcome: restarted ? "crash-cut" : "terminal",
      required: [
        { kind: "git.report", where: { memberId: first.memberId }, exactCount: restarted ? 2 : 1 },
        { kind: "git.attempt-cleared", where: { cause: "reconciled" }, exactCount: 1 },
        { kind: "git.recorded", where: { method: "merge" } },
      ],
      forbidden: [{ kind: "git.report-refused" }],
    }, "waiting-inspection");
  } finally { await h.close(); }
});

test("Red mutants M-GD1 through M-GD10 and stale mode/policy re-dispatch checks fail with exact class and rule", async () => {
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("claude");
      h.stored.deliveryReviewLineage = { headCommit: h.stored.run.headCommit!, families: ["unrelated"], unknown: false };
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assertFail(h.sink.steps(), { name: "M-GD1", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.gate" }] }, "StateMismatch", "GD1", "M-GD1");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude", "a.txt");
      await h.crashAndRestart("after-integrate", saved => {
        if (saved.deliveryReviewLineage) saved.deliveryReviewLineage.families = [];
      });
      await h.authorAndIntegrate("gpt", "b.txt");
      assertFail(h.sink.steps(), { name: "M-GD1a", machine: "git-delivery", outcome: "crash-cut", required: [{ kind: "git.lineage" }] }, "StateMismatch", "GD1a", "M-GD1a");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "pr" });
    try {
      await h.authorAndIntegrate("claude", "first.txt");
      await h.runCheck();
      await h.review("gpt");
      await h.authorAndIntegrate("claude", "second.txt");
      internals(h.service).assertDelivery = () => {};
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assertFail(h.sink.steps(), { name: "M-GD2", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.dispatch" }] }, "AuthorityStale", "GD2", "M-GD2");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "pr" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      h.setPolicy({ mode: "pr", repository: "example/other", baseBranch: "main" });
      internals(h.service).assertDelivery = () => {};
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assertFail(h.sink.steps(), { name: "M-GD3", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.dispatch" }] }, "AuthorityStale", "GD3", "M-GD3");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "pr" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.crashAndRestart("after-dispatch-save", saved => { delete saved.deliveryAttempt; });
      assertFail(h.sink.steps(), { name: "M-GD5a", machine: "git-delivery", outcome: "crash-cut", required: [{ kind: "git.attempt-observed" }] }, "StateMismatch", "GD5", "M-GD5a");
    } finally { await h.close(); }
  }
  {
    const h = createGitHarness({ mode: "merge" });
    try {
      await h.authorAndIntegrate("claude");
      await h.runCheck();
      await h.review("gpt");
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.deliverMerge(del, 71);
      const base = h.sink.steps();
      const dispIdx = base.findIndex(st => st.kind === "git.dispatch");
      const dispStep = base[dispIdx]!;

      const wrongMode = renumber(base.map((st, idx) => idx === dispIdx
        ? { ...st, payload: { ...st.payload, mode: "pr" } }
        : st));
      assertFail(wrongMode, { name: "M-GD3-mode", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.dispatch" }] }, "AuthorityStale", "GD3", "M-GD3-mode");

      const staleSameAttempt = renumber([
        ...base.slice(0, dispIdx + 1),
        { schemaVersion: 1, seq: 98, machine: "git-delivery", entity: h.stored.run.id, kind: "git.policy-set", source: "harness", payload: { policyDigest: "changed-digest", mode: "merge" } },
        { ...dispStep },
        ...base.slice(dispIdx + 1),
      ]);
      assertFail(staleSameAttempt, { name: "M-GD3-same-attempt", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.dispatch" }] }, "AuthorityStale", "GD3", "M-GD3-same-attempt");

      const noPolicyModeFlip = renumber([
        ...base.slice(0, dispIdx + 1).filter(st => st.kind !== "git.policy-set"),
        { ...dispStep, payload: { ...dispStep.payload, mode: "pr" } },
        ...base.slice(dispIdx + 1),
      ]);
      assertFail(noPolicyModeFlip, { name: "M-GD3-no-policy-mode-flip", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.dispatch" }] }, "AuthorityStale", "GD3", "M-GD3-no-policy-mode-flip");

      const dupDisp = renumber([
        ...base.slice(0, dispIdx + 1),
        { ...dispStep, payload: { ...dispStep.payload, memberId: "other-del" } },
        ...base.slice(dispIdx + 1),
      ]);
      assertFail(dupDisp, { name: "M-GD4", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.dispatch" }] }, "DuplicateDispatch", "GD4", "M-GD4");

      const wrongReport = renumber(base.map(st => st.kind === "git.report" ? { ...st, payload: { ...st.payload, kind: "pull-request", mergeCommit: null } } : st));
      assertFail(wrongReport, { name: "M-GD6a", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.recorded" }] }, "IllegalTransition", "GD6", "M-GD6a");

      const fakeGoal = renumber([
        ...base,
        { schemaVersion: 1, seq: 99, machine: "git-delivery", entity: h.stored.run.id, kind: "git.goal-evidence", source: "product", payload: { accepted: true, source: "agent-report", receiptCount: 0 } },
      ]);
      assertFail(fakeGoal, { name: "M-GD6b", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.goal-evidence" }] }, "ForbiddenTransition", "GD6", "M-GD6b");

      const reDispatchMerged = renumber([
        ...base,
        { schemaVersion: 1, seq: 99, machine: "git-delivery", entity: h.stored.run.id, kind: "git.dispatch", source: "product", payload: { ...dispStep.payload, memberId: "del-again" } },
      ]);
      assertFail(reDispatchMerged, { name: "M-GD6c", machine: "git-delivery", outcome: "terminal", required: [{ kind: "git.recorded" }] }, "ForbiddenTransition", "GD6", "M-GD6c");
    } finally { await h.close(); }
  }
});

type GitSeedMode =
  | "merge-complete"
  | "pr-complete"
  | "moved-base-complete"
  | "hold-family"
  | "policy-changed"
  | "not-reviewed-refusal"
  | "crash-before-dispatch-save"
  | "crash-after-dispatch-save"
  | "crash-after-remote-merge"
  | "crash-after-report-before-save"
  | "crash-after-recorded-save"
  | "crash-during-publish";

const GIT_SEED_MODES: readonly GitSeedMode[] = [
  "merge-complete",
  "pr-complete",
  "moved-base-complete",
  "hold-family",
  "policy-changed",
  "not-reviewed-refusal",
  "crash-before-dispatch-save",
  "crash-after-dispatch-save",
  "crash-after-remote-merge",
  "crash-after-report-before-save",
  "crash-after-recorded-save",
  "crash-during-publish",
];

async function runGitSeed(
  seed: number,
  counts: { kinds: Set<string>; outcomes: Record<string, number>; cuts: Set<string>; modes: Set<string> },
  relayInput: Awaited<ReturnType<typeof relayFixture>>,
) {
  const rng = mulberry32(seed);
  const modeName = GIT_SEED_MODES[(seed - 1) % GIT_SEED_MODES.length]!;
  const deliveryMode: "merge" | "pr" = modeName === "pr-complete" || modeName === "crash-after-dispatch-save" ? "pr" : "merge";
  counts.modes.add(deliveryMode);

  const h = createGitHarness({
    mode: deliveryMode,
    withRemote: modeName === "crash-during-publish" || modeName === "merge-complete",
    withMovedBaseSource: modeName === "moved-base-complete",
  });

  try {
    const writer: Family = rng() < 0.5 ? "claude" : "gpt";
    const reviewer: Family = writer === "claude" ? "gpt" : "claude";
    let outcome: Scenario["outcome"] = "terminal";
    let required: Scenario["required"] = [{ kind: "git.lineage" }];

    if (modeName === "merge-complete") {
      await h.authorAndIntegrate(writer);
      await h.publishNow();
      await h.runCheck();
      await h.review(reviewer);
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.deliverMerge(del, 100 + seed);
      const ev = relayEvidence({ ...relayInput.input, tracer: h.sink });
      assert.equal(ev.reason, "eligible");
      outcome = "terminal";
      required = [{ kind: "git.recorded", where: { method: "merge" } }, { kind: "git.goal-evidence", where: { accepted: true, source: "host-receipt" } }];
    } else if (modeName === "pr-complete") {
      await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(writer);
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assert.throws(() => {
        del.status = "stopped";
        del.report = {
          kind: "delivery-reconciliation",
          repository: "example/app",
          branch: h.stored.run.branch,
          headCommit: del.baseCommit,
          baseHeadCommit: h.stored.run.baseCommit,
          disposition: "no-publication",
          remoteHeadCommit: del.baseCommit,
          summary: "bad",
        };
        internals(h.service).consume(h.stored, del);
      });
      await h.deliverPr(del, 200 + seed);
      outcome = "terminal";
      required = [{ kind: "git.recorded", where: { method: "pull-request" } }, { kind: "git.report-refused" }];
    } else if (modeName === "moved-base-complete") {
      const head1 = await h.authorAndIntegrate(writer, "w.txt");
      await h.runCheck();
      await h.review(reviewer);
      const del1 = await h.queueDeliveryMember();
      await h.launchDelivery(del1);
      const movedBase = h.moveUpstreamMain(`u-${seed}.txt`);
      await h.reconcile(del1, {
        kind: "delivery-reconciliation",
        repository: "example/app",
        branch: h.stored.run.branch,
        headCommit: head1,
        baseHeadCommit: movedBase,
        disposition: "no-publication",
        summary: "moved",
      });
      await h.runCheck();
      await h.review(reviewer);
      const del2 = await h.queueDeliveryMember();
      await h.launchDelivery(del2);
      await h.deliverMerge(del2, 300 + seed);
      outcome = "terminal";
      required = [{ kind: "git.rebase" }, { kind: "git.revision" }, { kind: "git.recorded" }];
    } else if (modeName === "hold-family") {
      await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(writer);
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      outcome = "early-refusal";
      required = [{ kind: "git.hold" }];
    } else if (modeName === "policy-changed") {
      await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(reviewer);
      h.setPolicy({ mode: "pr", repository: "example/app", baseBranch: "main" });
      const del = await h.queueDeliveryMember();
      await assert.rejects(h.launchDelivery(del));
      outcome = "early-refusal";
      required = [{ kind: "git.gate", where: { result: "policy-changed" } }];
    } else if (modeName === "not-reviewed-refusal") {
      await h.authorAndIntegrate(writer);
      const del = await h.queueDeliveryMember();
      await assert.rejects(h.launchDelivery(del));
      outcome = "early-refusal";
      required = [{ kind: "git.gate", where: { result: "not-reviewed" } }];
    } else if (modeName === "crash-before-dispatch-save") {
      counts.cuts.add("before-dispatch-save");
      await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(reviewer);
      const del1 = await h.queueDeliveryMember();
      const restore = h.blockSaves();
      try {
        await assert.rejects(h.launchDelivery(del1), /simulated save failure/);
      } finally { restore(); }
      assert.equal(h.readDisk().deliveryAttempt, undefined);
      await h.crashAndRestart("before-dispatch-save");
      const del2 = await h.queueDeliveryMember();
      await h.launchDelivery(del2);
      await h.deliverMerge(del2, 400 + seed);
      outcome = "crash-cut";
      required = [
        { kind: "git.gate", where: { result: "pass" }, exactCount: 2 },
        { kind: "host.crash", where: { point: "before-dispatch-save" } },
        { kind: "git.attempt-observed", where: { present: false } },
        { kind: "git.recorded" },
      ];
    } else if (modeName === "crash-after-dispatch-save") {
      counts.cuts.add("after-dispatch-save");
      const head = await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(reviewer);
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assert.equal(h.readDisk().deliveryAttempt?.memberId, del.memberId);
      await h.crashAndRestart("after-dispatch-save");
      const loadedDel = h.stored.run.members.find(m => m.memberId === del.memberId)!;
      await h.reconcile(loadedDel, {
        kind: "delivery-reconciliation",
        repository: "example/app",
        branch: h.stored.run.branch,
        headCommit: head,
        baseHeadCommit: h.stored.run.baseCommit,
        disposition: "pull-request",
        remoteHeadCommit: head,
        pullRequestUrl: `https://github.com/example/app/pull/${500 + seed}`,
        summary: "reconciled",
      });
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-dispatch-save" } }, { kind: "git.attempt-observed", where: { present: true } }];
    } else if (modeName === "crash-after-remote-merge") {
      counts.cuts.add("after-remote-merge");
      const head = await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(reviewer);
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      assert.equal(h.readDisk().deliveryAttempt?.memberId, del.memberId);
      await h.crashAndRestart("after-remote-merge");
      h.sink.harness("git-delivery", h.stored.run.id, "git.remote-observed", { branchHead: head, pr: 600 + seed, merged: true, mergeCommit: "c0ffee0000000000000000000000000000000600" });
      const loadedDel = h.stored.run.members.find(m => m.memberId === del.memberId)!;
      await internals(h.service).switchLimitedMember(h.stored, loadedDel, {
        provider: "codex", limit: "usage", confidence: "corroborated", message: "limit", at: new Date().toISOString(), seq: 1,
      });
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-remote-merge" } }, { kind: "git.blocked", where: { code: "delivery-reconciliation-required" } }];
    } else if (modeName === "crash-after-report-before-save") {
      counts.cuts.add("after-report-before-save");
      await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(reviewer);
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      del.status = "stopped";
      del.report = h.makeMergeReport(del, 700 + seed);
      const restore = h.blockSaves();
      try {
        assert.throws(() => internals(h.service).consume(h.stored, del), /simulated save failure/);
      } finally { restore(); }
      const onDisk = h.readDisk();
      assert.equal(onDisk.run.deliveryReceipt, undefined);
      assert.equal(onDisk.deliveryAttempt?.memberId, del.memberId);
      await h.crashAndRestart("after-report-before-save");
      const loadedDel = h.stored.run.members.find(m => m.memberId === del.memberId)!;
      await h.deliverMerge(loadedDel, 700 + seed);
      outcome = "crash-cut";
      required = [
        { kind: "git.report", where: { kind: "delivery" }, exactCount: 2 },
        { kind: "host.crash", where: { point: "after-report-before-save" } },
        { kind: "git.attempt-observed", where: { present: true } },
        { kind: "git.recorded" },
      ];
    } else if (modeName === "crash-after-recorded-save") {
      counts.cuts.add("after-recorded-save");
      await h.authorAndIntegrate(writer);
      await h.runCheck();
      await h.review(reviewer);
      const del = await h.queueDeliveryMember();
      await h.launchDelivery(del);
      await h.deliverMerge(del, 800 + seed);
      assert.ok(h.readDisk().run.deliveryReceipt);
      assert.equal(h.readDisk().deliveryAttempt, undefined);
      await h.crashAndRestart("after-recorded-save");
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "after-recorded-save" } }, { kind: "git.attempt-observed", where: { present: false } }];
    } else {
      counts.cuts.add("during-publish");
      const head1 = await h.authorAndIntegrate(writer, "p1.txt");
      await h.publishNow();
      assert.equal(h.readDisk().run.publication?.commit, head1);
      await h.authorAndIntegrate(reviewer, "p2.txt");
      const goodRemote = h.remoteDir!;
      const restore = h.blockSaves();
      try { await h.publishNow(); }
      finally { restore(); }
      const beforeCrash = h.readDisk().run.publication;
      assert.equal(beforeCrash?.commit, head1);
      assert.equal(beforeCrash?.failure, undefined);
      await h.crashAndRestart("during-publish");
      h.f.config.source = { remoteOverrides: { fixture: join(goodRemote, "bad.git") } };
      await h.publishNow();
      h.f.config.source = { remoteOverrides: { fixture: goodRemote } };
      h.advance(120_000);
      await h.publishNow();
      outcome = "crash-cut";
      required = [{ kind: "host.crash", where: { point: "during-publish" } }, { kind: "git.publish", where: { result: "failed" } }, { kind: "git.publish", where: { result: "published" } }];
    }

    const steps = h.sink.steps();
    const res = checkTrace(steps, { name: `git-seed-${seed}`, machine: "git-delivery", outcome, required });
    assert.equal(res.ok, true, `seed=${seed} mode=${modeName} failed: ${JSON.stringify(res)}\n${h.sink.jsonl()}`);
    counts.outcomes[outcome] = (counts.outcomes[outcome] ?? 0) + 1;
    for (const step of steps) {
      if (step.source === "product") counts.kinds.add(step.kind);
    }
  } finally {
    await h.close();
  }
}

test("seeded git delivery conformance corpus passes with all coverage floors", { timeout: 120_000 }, async t => {
  const started = performance.now();
  const rf = await getSharedRelay();
  const counts = {
    kinds: new Set<string>(),
    outcomes: {} as Record<string, number>,
    cuts: new Set<string>(),
    modes: new Set<string>(),
  };
  for (let i = 0; i < SEEDS.length; i += 4) {
    await Promise.all(SEEDS.slice(i, i + 4).map(seed => runGitSeed(seed, counts, rf)));
  }
  t.diagnostic(`git conformance corpus: ${SEEDS.length} seeds in ${((performance.now() - started) / 1000).toFixed(2)}s, kinds=${counts.kinds.size}, outcomes=${JSON.stringify(counts.outcomes)}, cuts=${counts.cuts.size}`);
  if (!DEFAULT_CORPUS) return;

  const productKinds = Object.entries(GIT_DELIVERY_VOCABULARY)
    .filter(([, spec]) => spec.source === "product")
    .map(([kind]) => kind);
  for (const kind of productKinds) {
    assert.ok(counts.kinds.has(kind), `CoverageBreach: git product kind ${kind} never appeared`);
  }
  for (const outcome of ["terminal", "early-refusal", "crash-cut"]) {
    assert.ok((counts.outcomes[outcome] ?? 0) >= 3, `CoverageBreach: outcome ${outcome} ran ${counts.outcomes[outcome] ?? 0} times (< 3)`);
  }
  for (const cut of ["before-dispatch-save", "after-dispatch-save", "after-remote-merge", "after-report-before-save", "after-recorded-save", "during-publish"]) {
    assert.ok(counts.cuts.has(cut), `CoverageBreach: crash cut ${cut} never appeared`);
  }
  assert.ok(counts.modes.has("merge") && counts.modes.has("pr"), "CoverageBreach: both merge and pr modes must appear");
});
