import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, limitLineup } from "./team-fixture.js";
import { waitFor } from "./helpers.js";
import { TeamError } from "../packages/host/src/teams.js";
import { recoveriesUsed } from "../packages/host/src/team-kernel.js";
import { teamDeliveryBranch, teamPrompt } from "../packages/host/src/team-prompts.js";
import type { TeamMember, TeamReport } from "../packages/host/src/team-types.js";
import { deliveryInternals, movedBaseRecord } from "./fixtures/team-delivery-record.js";

type Moved = Awaited<ReturnType<typeof movedBaseRecord>>;
const PULL_7 = "https://github.com/example/app/pull/7";
const PULL_8 = "https://github.com/example/app/pull/8";

function reconciliation(h: Moved, baseHeadCommit: string, existing: boolean): TeamReport {
  const common = { kind: "delivery-reconciliation" as const, headCommit: h.headCommit, repository: "example/app", branch: h.run.branch, baseHeadCommit };
  return existing
    ? { ...common, disposition: "pull-request", remoteHeadCommit: h.headCommit, pullRequestUrl: PULL_7, summary: "The pull request is open at the reviewed head and the base moved." }
    : { ...common, disposition: "no-publication", summary: "Nothing was opened and the base moved." };
}

function parents(h: Moved, commit: string) {
  return git(h.run.workspace, "rev-list", "--parents", "-n", "1", commit).split(" ");
}

function deliver(h: Moved, member: TeamMember, report: TeamReport) {
  member.report = report;
  deliveryInternals(h.teams).consume(h.stored, member);
}

function squash(h: Moved, member: TeamMember) {
  const tree = git(member.cwd, "rev-parse", `${h.run.headCommit}^{tree}`);
  const mergeCommit = git(member.cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit-tree", tree, "-p", h.run.headCommit!, "-m", "Synthetic squash merge");
  git(member.cwd, "update-ref", "refs/heads/synthetic-merge", mergeCommit);
  return mergeCommit;
}

function mergeReport(h: Moved, pullRequestUrl: string, mergeCommit: string): TeamReport {
  return { kind: "delivery", headCommit: h.run.headCommit!, pullRequestUrl, mergeCommit, summary: "Squash merged the reviewed head." };
}

function finished(h: Moved) {
  return waitFor(() => Promise.resolve(h.teams.get(h.id)), run => ["merged", "blocked"].includes(run.status), 20000);
}

test("main moving after the pull request opened is merged into the reviewed head, rechecked, rereviewed and merged through the same pull request", { timeout: 180000 }, async () => {
  const h = await movedBaseRecord();
  try {
    const { run, stored, headCommit: oldHead } = h;
    const moved = h.moveMain({ "upstream-note.txt": "Main moved after review.\n" });
    h.setMirrorHead(moved);
    const recoveries = recoveriesUsed(run);
    h.consume(reconciliation(h, moved, true));
    await h.settle();

    const head = run.headCommit!;
    assert.equal(run.revision, 2);
    assert.equal(run.baseCommit, moved);
    assert.deepEqual(parents(h, head), [head, oldHead, moved]);
    assert.equal(run.members.filter(member => member.revision === 2 && ["integrator", "project-manager"].includes(member.role)).length, 0);
    assert.equal(run.deliveryRecovery?.status, "replanning");
    assert.equal(run.deliveryRecovery?.integratedHeadCommit, head);
    assert.equal(run.deliveryRecovery?.carriedFromHeadCommit, oldHead);
    assert.equal(recoveriesUsed(run), recoveries);
    assert.equal(run.observedPullRequest?.pullRequestUrl, PULL_7);
    assert.equal(run.observedPullRequest?.branch, run.branch);
    assert.equal(run.observedPullRequest?.headCommit, oldHead);
    assert.equal(run.observedPullRequest?.revision, 1);
    assert.equal(stored.checkHead, undefined);
    assert.equal(run.review, undefined);

    await h.publish();
    const checkpoint = `${run.branch}-${head.slice(0, 8)}`;
    assert.equal(run.publication?.branch, checkpoint);
    assert.equal(h.remoteRef(checkpoint), head);
    assert.equal(h.remoteRef(run.branch), oldHead);

    await h.check();
    assert.equal(stored.checkHead, head);
    const checks = run.checks.filter(check => check.revision === 2);
    assert.ok(checks.length > 0 && checks.every(check => check.status === "passed"), JSON.stringify(checks));

    await h.approve(limitLineup.reviewer);
    assert.equal(teamDeliveryBranch(run), run.branch);
    const prompt = teamPrompt(run, "delivery");
    assert.ok(prompt.includes(`Use deterministic head branch ${run.branch}, base branch`));
    assert.ok(prompt.includes(`This run continues its pull request ${PULL_7}`));

    const delivery = await h.deliveryMember();
    git(run.workspace, "push", h.remote, `${head}:refs/heads/${run.branch}`);
    assert.equal(h.remoteRef(run.branch), head);
    const mergeCommit = squash(h, delivery);
    assert.throws(() => deliver(h, delivery, mergeReport(h, PULL_8, mergeCommit)),
      error => error instanceof TeamError && error.status === 409 && error.code === "delivery-target-mismatch");
    deliver(h, delivery, mergeReport(h, PULL_7, mergeCommit));
    const merged = await finished(h);
    assert.equal(merged.status, "merged", JSON.stringify(merged));
    assert.equal(run.deliveryReceipt?.pullRequestUrl, PULL_7);
  } finally { await h.f.close(); }
});

test("an owned branch carried with publication off fast-forwards from the previous reviewed head", { timeout: 180000 }, async () => {
  const h = await movedBaseRecord();
  try {
    const { run, headCommit: oldHead } = h;
    (h.f.host.config.teams as { publishHeads?: boolean }).publishHeads = false;
    run.publication = undefined;
    const moved = h.moveMain({ "upstream-note.txt": "Main moved after review.\n" });
    h.setMirrorHead(moved);
    const recoveries = recoveriesUsed(run);
    h.consume({ kind: "delivery-reconciliation", headCommit: oldHead, repository: "example/app", branch: run.branch, baseHeadCommit: moved, disposition: "owned-branch", remoteHeadCommit: oldHead,
      summary: "The branch is at the reviewed head with no pull request and the base moved." });
    await h.settle();

    const head = run.headCommit!;
    assert.deepEqual(parents(h, head), [head, oldHead, moved]);
    assert.equal(run.observedPullRequest, undefined);
    assert.equal(run.members.filter(member => member.revision === 2 && ["integrator", "project-manager"].includes(member.role)).length, 0);
    assert.equal(recoveriesUsed(run), recoveries);

    await h.publish();
    assert.equal(h.remoteRef(run.branch), oldHead);
    assert.equal(run.publication, undefined);

    await h.check();
    await h.approve(limitLineup.reviewer);
    const prompt = teamPrompt(run, "delivery");
    assert.ok(prompt.includes(`Use deterministic head branch ${run.branch}`));
    assert.ok(prompt.includes(`a head this run recorded in an earlier revision: ${JSON.stringify([oldHead])}`), prompt);

    const delivery = await h.deliveryMember();
    git(run.workspace, "push", h.remote, `${head}:refs/heads/${run.branch}`);
    assert.equal(h.remoteRef(run.branch), head);
    deliver(h, delivery, mergeReport(h, PULL_8, squash(h, delivery)));
    const merged = await finished(h);
    assert.equal(merged.status, "merged", JSON.stringify(merged));
    assert.equal(run.deliveryReceipt?.pullRequestUrl, PULL_8);
  } finally { await h.f.close(); }
});

test("main moving twice before any pull request fast-forwards the published branch without a force push", { timeout: 180000 }, async () => {
  const h = await movedBaseRecord();
  try {
    const { run, stored, headCommit: oldHead } = h;
    const first = h.moveMain({ "upstream-one.txt": "First upstream change.\n" });
    const second = h.moveMain({ "upstream-two.txt": "Second upstream change.\n" });
    h.setMirrorHead(second);
    h.consume(reconciliation(h, first, false));
    await h.settle();

    const head = run.headCommit!;
    assert.equal(run.baseCommit, second);
    assert.deepEqual(parents(h, head), [head, oldHead, second]);
    assert.equal(run.observedPullRequest, undefined);

    await h.publish();
    assert.equal(run.publication?.branch, run.branch);
    assert.equal(run.publication?.commit, head);
    assert.equal(h.remoteRef(run.branch), head);
    git(h.remote, "merge-base", "--is-ancestor", oldHead, head);
    assert.equal(h.remoteRef(`${run.branch}-${head.slice(0, 8)}`), "");

    await h.check();
    await h.approve(limitLineup.reviewer);
    const delivery = await h.deliveryMember();
    assert.equal(stored.deliveryAttempt?.memberId, delivery.memberId);
    deliver(h, delivery, mergeReport(h, PULL_8, squash(h, delivery)));
    const merged = await finished(h);
    assert.equal(merged.status, "merged", JSON.stringify(merged));
    assert.equal(run.deliveryReceipt?.pullRequestUrl, PULL_8);
  } finally { await h.f.close(); }
});

test("a conflicting base routes the open pull request through the integrator and records its result as a merge", { timeout: 180000 }, async () => {
  const h = await movedBaseRecord();
  try {
    const { run, stored, headCommit: oldHead } = h;
    const moved = h.moveMain({ "delivery-fixture.txt": "Main wrote this file with other content.\n" });
    h.setMirrorHead(moved);
    const recoveries = recoveriesUsed(run);
    h.consume(reconciliation(h, moved, true));
    await h.settle();

    const integrators = run.members.filter(member => member.role === "integrator" && member.revision === 2);
    assert.equal(integrators.length, 1);
    const integrator = integrators[0]!;
    assert.equal(integrator.status, "queued");
    assert.equal(run.baseCommit, moved);
    assert.equal(run.headCommit, moved);
    assert.equal(recoveriesUsed(run), recoveries + 1);
    assert.equal(run.observedPullRequest?.pullRequestUrl, PULL_7);
    assert.ok(integrator.contextFeedback?.includes(PULL_7));
    assert.ok(integrator.contextFeedback?.includes("Git reported conflicting changes"));
    assert.ok(!integrator.contextFeedback?.includes("nothing was published"));

    writeFileSync(join(integrator.cwd, "delivery-fixture.txt"), "Resolved content that keeps both sides.\n");
    integrator.status = "stopped";
    integrator.report = { kind: "result", summary: "Resolved the conflicting file." };
    deliveryInternals(h.teams).consume(stored, integrator);
    await h.settle();

    const head = run.headCommit!;
    assert.deepEqual(parents(h, head), [head, oldHead, moved]);
    assert.equal(readFileSync(join(run.workspace, "delivery-fixture.txt"), "utf8"), "Resolved content that keeps both sides.\n");
    assert.equal(git(run.workspace, "show", `${head}:delivery-fixture.txt`), "Resolved content that keeps both sides.");
    assert.equal(run.deliveryRecovery?.integratedHeadCommit, head);
    assert.ok(stored.deliveryReviewLineage?.families.includes("gpt"), JSON.stringify(stored.deliveryReviewLineage));

    await h.publish();
    assert.equal(h.remoteRef(`${run.branch}-${head.slice(0, 8)}`), head);
    assert.equal(h.remoteRef(run.branch), oldHead);
  } finally { await h.f.close(); }
});
