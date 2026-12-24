import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "./evidence/crypto.js";
import type { RelayPublication, RelayPublisherOperation, RelayPublisherScope } from "./relay-publisher.js";
import { commitHashSchema, type TeamMember, type TeamReport, type TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";

export type RelayTarget = {
  runId: string; memberId: string; revision: number; round: number; scope: Omit<RelayPublisherScope, "pullRequestUrl">;
};

const pullRequestUrl = z.string().max(500);
const stepSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("initial") }),
  z.strictObject({ phase: z.literal("absent") }),
  z.strictObject({ phase: z.literal("creating") }),
  z.strictObject({ phase: z.literal("open"), pullRequestUrl, checks: z.enum(["passing", "pending", "blocked"]) }),
  z.strictObject({ phase: z.literal("merging"), pullRequestUrl }),
  z.strictObject({ phase: z.literal("merged"), pullRequestUrl, mergeCommit: commitHashSchema }),
]);
type Step = z.infer<typeof stepSchema>;
const stateSchema = z.strictObject({ key: z.string().length(64), step: stepSchema });
export type RelayPublicationState = z.infer<typeof stateSchema>;

export function publicationRefused(): never {
  throw new TeamError(409, "relay-publication-refused", "The isolated publisher could not verify this delivery attempt. Inspect the remote state before continuing.");
}

export function relayTarget(run: TeamRun, member: TeamMember): RelayTarget {
  const { delivery, headCommit, baseCommit, branch, projectId } = run;
  if (!run.relayApplied || !delivery || !headCommit || headCommit === baseCommit || !branch || branch === delivery.baseBranch ||
      run.deliveryRecovery || run.observedPullRequest || run.pullRequest || run.deliveryReceipt || run.continuations?.length ||
      member.role !== "delivery" || member.runId !== run.id || member.revision !== run.revision || member.baseCommit !== headCommit ||
      !member.sessionId || run.publication?.repository !== delivery.repository || run.publication.commit !== headCommit ||
      run.publication.branch !== branch || run.publication.failure) publicationRefused();
  return { runId: run.id, memberId: member.memberId, revision: run.revision, round: run.round,
    scope: { projectId, sessionId: member.sessionId, delivery: { ...delivery }, branch, baseCommit, headCommit } };
}

function seal(target: RelayTarget, step: Step) {
  const key = createHash("sha256").update(canonicalJson({ target, step })).digest("hex");
  return { key, step };
}

export function initialPublication(target: RelayTarget): RelayPublicationState {
  return seal(target, { phase: "initial" });
}

function validUrl(scope: RelayTarget["scope"], url: string) {
  const prefix = `https://github.com/${scope.delivery.repository}/pull/`;
  return url.startsWith(prefix) && /^[1-9][0-9]*$/.test(url.slice(prefix.length));
}

function read(target: RelayTarget, state: unknown) {
  const checked = stateSchema.safeParse(state);
  if (!checked.success) publicationRefused();
  const { key, step } = checked.data;
  if (key !== seal(target, step).key || "pullRequestUrl" in step && !validUrl(target.scope, step.pullRequestUrl) ||
      (step.phase === "merging" || step.phase === "merged") && target.scope.delivery.mode !== "merge") publicationRefused();
  return step;
}

export function beginPublication(target: RelayTarget, state: RelayPublicationState | undefined, action: RelayPublisherOperation) {
  const step = read(target, state);
  const scope: RelayPublisherScope = { ...target.scope, ...("pullRequestUrl" in step && { pullRequestUrl: step.pullRequestUrl }) };
  if (action === "inspect") return { scope, intent: seal(target, step) };
  if (action === "create" && step.phase === "absent") return { scope, intent: seal(target, { phase: "creating" }) };
  if (action === "merge" && scope.delivery.mode === "merge" && step.phase === "open" && step.checks === "passing")
    return { scope, intent: seal(target, { phase: "merging", pullRequestUrl: step.pullRequestUrl }) };
  return publicationRefused();
}

export function finishPublication(target: RelayTarget, intent: RelayPublicationState, action: RelayPublisherOperation,
  result: RelayPublication): RelayPublicationState {
  const step = read(target, intent), { scope } = target;
  if (result.headCommit !== scope.headCommit || result.state !== "merged" && result.baseHeadCommit !== scope.baseCommit ||
      action === "create" && (step.phase !== "creating" || result.state !== "open") ||
      action === "merge" && (step.phase !== "merging" || result.state !== "merged")) publicationRefused();
  if (result.state === "absent") {
    if (step.phase !== "initial" && step.phase !== "absent") publicationRefused();
    return seal(target, { phase: "absent" });
  }
  const { pullRequestUrl } = result;
  if (!validUrl(scope, pullRequestUrl) || "pullRequestUrl" in step && step.pullRequestUrl !== pullRequestUrl) publicationRefused();
  if (result.state === "open") {
    if (step.phase === "merging") return intent;
    if (step.phase !== "open" && action !== "create") publicationRefused();
    return seal(target, { phase: "open", pullRequestUrl, checks: result.checks });
  }
  if (step.phase !== "merging" && (step.phase !== "merged" || step.mergeCommit !== result.mergeCommit)) publicationRefused();
  return seal(target, { phase: "merged", pullRequestUrl, mergeCommit: result.mergeCommit });
}

export function assertPublicationReport(target: RelayTarget, state: RelayPublicationState | undefined, report: TeamReport) {
  const step = read(target, state);
  if ((report.kind !== "pull-request" && report.kind !== "delivery") || report.headCommit !== target.scope.headCommit ||
      !("pullRequestUrl" in step) || report.pullRequestUrl !== step.pullRequestUrl) publicationRefused();
  if (report.kind === "pull-request" ? target.scope.delivery.mode !== "pr" || step.phase !== "open" || step.checks !== "passing"
    : step.phase !== "merged" || report.mergeCommit !== step.mergeCommit) publicationRefused();
}
