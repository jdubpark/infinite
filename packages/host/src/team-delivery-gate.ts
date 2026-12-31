import { armSeam, NOOP_TRACER, type ConformanceTracer } from "./conformance/trace.js";
import { automaticMergeReviewReason } from "./delivery-review.js";
import { deliveryAttempt } from "./relay-delivery.js";
import { digest } from "./team-kernel.js";
import type { LauncherHost } from "./team-launcher.js";
import type { TeamMember } from "./team-types.js";
import { assertMemberReadOnly, TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";

function policyDigestOf(stored: Stored): string {
  return stored.run.delivery ? digest(stored.run.delivery) : "none";
}

function gateFailureResult(error: unknown): "policy-changed" | "not-reviewed" | "branch-unknown" | undefined {
  if (!(error instanceof TeamError)) return undefined;
  if (error.code === "delivery-policy-changed") return "policy-changed";
  if (error.code === "delivery-not-reviewed") return "not-reviewed";
  if (error.code === "delivery-branch-unknown") return "branch-unknown";
  return undefined;
}

export function pullRequestNumber(urlText: string | undefined): number | null {
  if (!urlText) return null;
  try {
    const parsed = new URL(urlText);
    const match = /\/pull\/([1-9][0-9]*)$/.exec(parsed.pathname);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

export function holdAutomaticMergeGate(
  host: Pick<LauncherHost, "options" | "event" | "save">,
  stored: Stored,
  queued?: TeamMember,
  activeTracer?: ConformanceTracer,
): boolean {
  const { run } = stored;
  if (run.delivery?.mode !== "merge") return false;
  const reason = automaticMergeReviewReason({
    run: { headCommit: run.headCommit, revision: run.revision, round: run.round, review: run.review, checkHead: stored.checkHead },
    lineage: stored.deliveryReviewLineage,
    approval: stored.deliveryReviewApproval,
    members: run.members,
  });
  if (!reason) return false;
  const tracer = activeTracer ?? host.options?.tracer ?? NOOP_TRACER;
  if (stored.deliveryAttempt) {
    if (tracer.enabled) tracer.record("git-delivery", run.id, "git.gate", {
      head: run.headCommit ?? "none",
      revision: run.revision,
      round: run.round,
      policyDigest: policyDigestOf(stored),
      result: "reconciliation-required",
    });
    throw new TeamError(409, "delivery-reconciliation-required", "An earlier delivery attempt requires reconciliation before any new merge attempt.");
  }
  if (queued) {
    queued.status = "stopped";
    queued.stoppedReason = reason;
  }
  run.status = "ready-for-review";
  run.reason = reason;
  if (run.recovery) run.recovery.status = "complete";
  host.event(stored, "Ready for human review. Automatic merge requires an exact-head approval from a known model family independent of every contributing family.");
  host.save(stored);
  if (tracer.enabled) tracer.record("git-delivery", run.id, "git.gate", {
    head: run.headCommit ?? "none",
    revision: run.revision,
    round: run.round,
    policyDigest: policyDigestOf(stored),
    result: "reviewer-family-required",
  });
  if (tracer.enabled) tracer.record("git-delivery", run.id, "git.hold", {
    head: run.headCommit ?? "none",
    reason: "reviewer-family-required",
  });
  return true;
}

export async function launchDeliveryGate(host: LauncherHost, stored: Stored, member: TeamMember): Promise<boolean> {
  const { run } = stored;
  const seam = armSeam(host.options?.tracer ?? NOOP_TRACER, "git-delivery", run.id, "git.delivery-launch");
  const tracer = seam.tracer;
  try {
    try {
      host.assertDelivery(stored);
    } catch (error) {
      const result = gateFailureResult(error);
      if (result) {
        if (tracer.enabled) tracer.record("git-delivery", run.id, "git.gate", {
          head: run.headCommit ?? "none",
          revision: run.revision,
          round: run.round,
          policyDigest: policyDigestOf(stored),
          result,
        });
      }
      throw error;
    }
    if (!host.hasLaunch(member) && holdAutomaticMergeGate(host, stored, member, tracer)) return true;
    const existing = stored.deliveryAttempt;
    const sameAttempt = Boolean(
      existing
      && existing.memberId === member.memberId
      && existing.revision === member.revision
      && existing.headCommit === member.baseCommit,
    );
    if (existing && !sameAttempt) {
      if (tracer.enabled) tracer.record("git-delivery", run.id, "git.gate", {
        head: run.headCommit ?? "none",
        revision: run.revision,
        round: run.round,
        policyDigest: policyDigestOf(stored),
        result: "reconciliation-required",
      });
    } else if (!sameAttempt) {
      if (tracer.enabled) tracer.record("git-delivery", run.id, "git.gate", {
        head: run.headCommit ?? "none",
        revision: run.revision,
        round: run.round,
        policyDigest: policyDigestOf(stored),
        result: "pass",
      });
    }
    await assertMemberReadOnly(stored.run.workspace, member.baseCommit, host.prefixFor(run), undefined, "integration");
    stored.deliveryAttempt = deliveryAttempt(run, member, stored.deliveryAttempt);
    if (stored.run.deliveryRecovery && ["planning", "replanning"].includes(stored.run.deliveryRecovery.status)) {
      stored.run.deliveryRecovery.revision = member.revision;
      stored.run.deliveryRecovery.headCommit = member.baseCommit;
      stored.run.deliveryRecovery.policyHash = digest(stored.run.delivery!);
      stored.run.deliveryRecovery.sourceMemberId = member.memberId;
      stored.run.deliveryRecovery.status = "planning";
    }
    host.save(stored);
    if (tracer.enabled) tracer.record("git-delivery", run.id, "git.dispatch", {
      memberId: member.memberId,
      revision: member.revision,
      head: member.baseCommit,
      policyDigest: policyDigestOf(stored),
      mode: run.delivery?.mode === "pr" ? "pr" : "merge",
    });
    return false;
  } finally {
    seam.close();
  }
}
