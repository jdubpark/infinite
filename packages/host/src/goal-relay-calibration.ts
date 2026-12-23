import { isDeepStrictEqual } from "node:util";
import {
  automaticMergeReviewReason, includeDeliveryReviewContributors, rebaseDeliveryReviewLineage, REVIEWER_FAMILY_REQUIRED,
} from "./delivery-review.js";
import { familyOf } from "./permission-families.js";
import { pullRequestTarget } from "./review-feedback.js";
import { commitId } from "./team-kernel.js";
import type { TeamDelivery, TeamRun } from "./team-types.js";
import type { Stored } from "./teams.js";

export type RelayHistory = Pick<Stored, "run" | "checkHead" | "deliveryReviewApproval" | "deliveryReviewLineage" |
  "unfencedAnswers" | "relayAuthorityDigest" | "source" | "pending" | "deliveryAttempt" | "halt" | "leftover"> & { prepared?: boolean };

export function writerFamilies(run: TeamRun) {
  const writers = run.members.filter(member => member.role === "implementer" || member.role === "integrator");
  if (!writers.length || !run.tasks.length || run.tasks.some(task => task.revision !== run.revision || task.status !== "integrated" ||
    task.limitations?.length || !writers.some(member => member.role === "implementer" && member.memberId === task.memberId &&
      member.taskId === task.id && member.report?.kind === "result"))) return;
  const families = new Set<string>();
  for (const member of writers) {
    const family = member.modelProfile && familyOf(member.modelProfile);
    if (!family || member.runId !== run.id || member.revision !== run.revision || member.modelProfile?.provider !== (member.provider ?? run.provider)) return;
    families.add(family);
  }
  return families;
}

function settled({ run, prepared, pending, deliveryAttempt, halt, leftover, deliveryReviewApproval }: RelayHistory, delivery: TeamDelivery) {
  const reviewer = run.members.find(member => member.memberId === deliveryReviewApproval?.reviewerMemberId);
  return prepared && !pending && !deliveryAttempt && !halt && !leftover && isDeepStrictEqual(run.delivery, delivery) &&
    run.revision === 1 && !run.recovery && !run.deliveryRecovery && !run.deliveryRecoveryAttempts &&
    !run.observedPullRequest && !run.pullRequest && !run.permissionsRevokedAt && !run.steering.length &&
    !run.continuations?.length && !run.blockCode && !run.noChange && !run.permissionRecovery &&
    Boolean(run.branch) && run.branch !== delivery.baseBranch &&
    run.members.every(member => member.runId === run.id && member.revision === run.revision && member.status === "stopped") &&
    reviewer?.modelProfile?.tier === "strong" && reviewer.modelProfile.provider === (reviewer.provider ?? run.provider);
}

export function settledRelayMerge(stored: RelayHistory, delivery: TeamDelivery): boolean {
  const { run, checkHead, deliveryReviewApproval: approval, deliveryReviewLineage: lineage } = stored;
  const { headCommit: head, deliveryReceipt: receipt, members } = run;
  if (delivery.mode !== "merge" || run.status !== "merged" || !settled(stored, delivery) || !head || !commitId.test(head) ||
    head === run.baseCommit || !receipt || receipt.headCommit !== head || receipt.revision !== run.revision ||
    !commitId.test(receipt.mergeCommit) || !pullRequestTarget({ delivery, pullRequest: receipt }) ||
    !lineage || lineage.unknown !== false || automaticMergeReviewReason({ run: { ...run, checkHead }, lineage, approval, members })) return false;
  const writers = writerFamilies(run);
  if (!writers || ![...writers].every(family => lineage.families.includes(family))) return false;
  const attempts = members.filter(member => member.role === "delivery");
  const [member] = attempts;
  const report = member?.report;
  return attempts.length === 1 && member.baseCommit === head && member.modelProfile?.tier === "strong" &&
    member.modelProfile.provider === (member.provider ?? run.provider) && report?.kind === "delivery" &&
    report.headCommit === head && report.mergeCommit === receipt.mergeCommit && report.pullRequestUrl === receipt.pullRequestUrl &&
    report.summary === receipt.summary && Date.parse(run.createdAt) <= Date.parse(receipt.reportedAt) &&
    Date.parse(receipt.reportedAt) <= Date.parse(run.updatedAt);
}

export function reviewedStart(stored: RelayHistory, delivery?: TeamDelivery) {
  const { run } = stored;
  if (delivery) return settledRelayMerge(stored, delivery) ? run.deliveryReceipt!.mergeCommit : undefined;
  if (run.status === "ready-for-review" && !run.delivery && !run.deliveryReceipt) return run.headCommit;
}

export function followsRelayParent(parent: TeamRun, { run, source }: Pick<Stored, "run" | "source">) {
  if (!parent.headCommit || parent.status === "merged" && !parent.deliveryReceipt) return false;
  const startCommit = parent.status === "merged" ? parent.deliveryReceipt?.mergeCommit : undefined;
  return run.goal?.parentRunId === parent.id && Boolean(parent.workspace) && source?.path === parent.workspace &&
    source.head === parent.headCommit && source.startCommit === startCommit && run.baseCommit === (startCommit ?? parent.headCommit);
}

export function mergedCalibrationLineage(anchor: Stored, pair: readonly Stored[], delivery: TeamDelivery) {
  if (!settledRelayMerge(anchor, delivery)) return;
  const baseline = anchor.run.deliveryReceipt!.mergeCommit;
  if (!followsRelayParent(anchor.run, pair[0])) return;
  const contributors = new Set<string>();
  const reviewers = new Set([anchor.deliveryReviewApproval!.reviewerMemberId]);
  for (const sample of pair) {
    const { run, deliveryReviewLineage: lineage, deliveryReviewApproval: approval } = sample;
    if (!settled(sample, delivery) || run.status !== "ready-for-review" || run.reason !== REVIEWER_FAMILY_REQUIRED ||
      run.baseCommit !== baseline || run.headCommit !== baseline || run.deliveryReceipt || run.changes || run.round !== 0 ||
      run.members.some(member => member.role === "delivery" || member.role === "integrator") ||
      run.tasks.some(task => task.commit || task.changedPaths || task.diffStat?.files) ||
      !lineage || lineage.headCommit !== baseline || lineage.unknown !== false || lineage.families.length !== 0 ||
      !approval || reviewers.has(approval.reviewerMemberId)) return;
    const writers = writerFamilies(run);
    if (!writers) return;
    reviewers.add(approval.reviewerMemberId);
    for (const family of writers) contributors.add(family);
  }
  const authors = rebaseDeliveryReviewLineage(anchor.deliveryReviewLineage, anchor.run.headCommit!, baseline);
  return includeDeliveryReviewContributors(authors, baseline, [...contributors]);
}
