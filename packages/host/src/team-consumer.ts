import { randomUUID } from "node:crypto";
import { dirname, relative } from "node:path";
import { escalationPool, READ_CORRECTIONS, type TeamCommand, type TeamMember, type TeamModelProfile, type TeamReport, type TeamRun, type TeamScout, type TeamTask } from "./team-types.js";
import { setStoredMemberPrompt, teamDeliveryBranch, teamPromptSpec, type BuiltPrompt } from "./team-prompts.js";
import { reviewEvidenceProblems } from "./team-acceptance.js";
import { checkFeedback } from "./team-check-output.js";
import { runCheckCommands, type CheckBatch, type CheckIdentity } from "./team-check-batch.js";
import type { RelayPermissionHost } from "./goal-relay-authority.js";
import { assertRelayPlacement } from "./goal-relay-placement.js";
import { spriteChecksEnabled } from "./sprites/check-run.js";
import { runSpriteChecks, spriteImageSetup } from "./team-sprite-checks.js";
import type { RouterStart, RoutingRecorder } from "./routing-recorder.js";
import { assertTaskProfiles } from "./routing-rules.js";
import { pathField, planDigest, profileIdentity, type ReplacementCause } from "./run-events.js";
import { taskFeatures } from "./task-features.js";
import { recordedTaskLimitations } from "./team-task-limitations.js";
import { TeamError, assertMemberReadOnly, assertMemberScope, captureDeliveryBaseline, captureMemberResult, integrateMemberResult, prepareRecoveryWorkspaceFromSource, prepareVerificationWorkspace, teamCommand, teamGitArgs, teamHead, teamOperationCommand, validateTeamPlan, type CommandResult } from "./team-workspace.js";
import { automaticRecoveryLimit, canReuseMemberPrompt, digest, recoveriesUsed, timestamp, type TeamKernel } from "./team-kernel.js";
import { ENRICH_LIMIT, isBenignEnrichError, type TeamDiagnostics } from "./team-diagnostics.js";
import { deliveryBranchMatches, deliveryInspectionHash, type DeliveryReconciliationReport } from "./team-recovery.js";
import { planRunObjective, runObjectiveNote } from "./objective-runs.js";
import { applyTeamBriefTitle, assertPlannerCapacity, correctablePlanCodes, memberScope, plannedTasks, promptProject, returnPlan } from "./team-planning.js";
import { credentialReason, planCredentialRefusal, readCredentialRefusal, refusedReadStop, refusedReportKind, requestPlanRewrite, type CredentialRefusal } from "./team-plan-credentials.js";
import { validateGoalTaskCriterionRefs } from "./team-goal-criteria.js";
import { advanceDeliveryReviewLineage, rebaseDeliveryReviewLineage, workspaceContributorFamilies } from "./delivery-review.js";
import { carryReviewedHead, isAncestorCommit, recordCarriedMerge } from "./team-carry.js";
import { changeIndex, changedPathList, diffStat } from "./team-changes.js";
import { recommendationLine } from "./question-recommendation.js";
import { autonomyOf } from "./autonomy.js";
import { evaluateAutonomousQuestion } from "./autonomous-questions.js";
import { integrationGauge } from "./outcome-gauges.js";
import { extractFindingCitations, resolveTaskFindingRefs, verifyFindingCitations } from "./outcome-findings.js";
import type { TeamReplay } from "./team-replay.js";
import { armSeam, NOOP_TRACER } from "./conformance/trace.js";
import { pullRequestNumber } from "./team-delivery-gate.js";
import { familyOf, sameModel } from "./permission-families.js";
import type { TeamIntent } from "./team-intent.js";
import type { TeamVerdicts } from "./team-verdicts.js";
import { deniedReadCredentials, readStepTaskId, type ReadPoolAdmitResult, type TeamReadPool } from "./team-read-pool.js";
import type { ReadRequest, ReadResult } from "./read-request.js";
import { hostEntryId } from "./evidence/host-entries.js";
import type { TeamSearchRuntime } from "./team-search-runtime.js";
import { selectWarmRepairTarget, warmRepairFeedback } from "./team-warm-repair.js";
import type { Provider } from "./types.js";
import type { RetentionState, Stored, TeamServiceOptions } from "./teams.js";

export const checkTimeoutReason = "A configured check ran past the team check time limit (teams.checkMinutes) and was stopped. No correction round was used; the integrated work was preserved.";
export const checkSpriteFailedReason = "The Sprite running the configured checks was lost or could not be prepared, and the checks stopped. No correction round was used; the integrated work was preserved.";
export const repeatedCheckFailureReason = "The same required verification command failed again against an unchanged integration commit. No further identical repair was attempted; inspect the check output and continue with owner direction.";
export const repairLimitReason = "The team exhausted its two correction rounds. Review the check and agent evidence before continuing manually.";
export const invalidNoChangeReason = "A no-change report is valid only before implementation tasks are planned and when the integration head is unchanged from the base.";
export const agentQuestionReason = (role: TeamMember["role"], report: Extract<TeamReport, { kind: "question" }>) =>
  `The ${role} requested an owner decision: ${report.question}${report.recommendation ? ` ${recommendationLine(report.recommendation)}` : ""}`;

export type ConsumerHost = RelayPermissionHost & Pick<TeamKernel, "records" | "config" | "closed" | "save" | "event" | "enqueue" | "operation" | "assertRunPath" | "assertBudget" | "block"> & {
  readonly options: TeamServiceOptions | undefined;
  readonly relayDelivery?: Pick<import("./relay-delivery.js").RelayDelivery, "confirm">;
  readonly diag: Pick<TeamDiagnostics, "warnUnexpected" | "warnEnrichSkip">;
  readonly router: Pick<RoutingRecorder, "routeEscalation"> | undefined;
  readonly replays: Pick<TeamReplay, "consume">;
  readonly intentChecks: Pick<TeamIntent, "consume" | "hold">;
  readonly verdicts: Pick<TeamVerdicts, "consume" | "holdNoChange">;
  readonly readPool?: TeamReadPool;
  readonly searchRuntime: TeamSearchRuntime;
  readonly startInProject: <T>(projectId: string, start: () => Promise<T>) => Promise<T>;
  consumePermissionCoordinator(stored: Stored, member: TeamMember): void;
  prefixFor(run: TeamRun): TeamCommand | undefined;
  applyProjectManagerCapacity(stored: Stored, requested?: number): void;
  emit(stored: Stored, kind: string, keyParts: readonly (string | number)[], ids: { memberId?: string; taskId?: string; revision?: number }, data: Record<string, unknown>): void;
  emitWith(stored: Stored, kind: string, keyParts: readonly (string | number)[], ids: { memberId?: string; taskId?: string; revision?: number }, build: () => Record<string, unknown>): void;
  routerInput(run: TeamRun): Omit<RouterStart, "run" | "task">;
  limitedProviders?(): ReadonlySet<Provider>;
  newMember(run: TeamRun, role: TeamMember["role"], cwd: string, baseCommit: string, taskId?: string, promptInput?: string | BuiltPrompt, pinnedProfile?: TeamModelProfile): TeamMember;
  linkReplacement(stored: Stored, next: TeamMember, previous: TeamMember, cause: ReplacementCause): void;
  prepareMember(stored: Stored, role: TeamMember["role"], task?: TeamTask | TeamScout, feedback?: string, onPrepared?: (member: TeamMember) => void, pinnedProfile?: TeamModelProfile): void;
  assertDelivery(stored: Stored): void;
  queueDeliveryRetryAfterEvidence(stored: Stored, member: TeamMember, report: DeliveryReconciliationReport): boolean;
  memberProfile(run: TeamRun, role: TeamMember["role"], task?: TeamTask | TeamScout): TeamModelProfile | undefined;
  captureApproved(stored: Stored, reviewedHead: string): void;
  captureIntegrated(stored: Stored, member: TeamMember, task: TeamTask, commit: string, head: string): void;
  retentionState(stored: Stored): RetentionState;
  retentionNow(): string;
  flushOutbox(stored: Stored, afterGap?: boolean): boolean;
  replaceCheck(stored: Stored, running: TeamRun["checks"][number], finished: TeamRun["checks"][number], observe?: () => void): Promise<void>;
  noteLeftover(stored: Stored, result: CommandResult): Promise<void>;
};

export async function collectIntegrationData(
  run: Pick<TeamRun, "workspace" | "baseCommit" | "headCommit">,
  member: Pick<TeamMember, "cwd" | "baseCommit">,
  commit: string | undefined,
  head: string,
  options: { hasTask: boolean; needTree?: boolean; prefix?: TeamCommand; signal?: AbortSignal; at: string },
) {
  const { hasTask, needTree, prefix, signal, at } = options;
  if (!commit) return { commit, head };
  const diff = await teamCommand({ command: "git", args: teamGitArgs(run.workspace, ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "--no-renames", "--ignore-submodules=none", "-z", member.baseCommit, commit, "--"]) }, run.workspace, signal, 30000, prefix).then(result => result.interrupted || result.truncated ? undefined : result, () => undefined);
  const gitRead = (args: string[]) => teamCommand({ command: "git", args: teamGitArgs(run.workspace, args) }, run.workspace, signal, 30000, prefix)
    .then(result => result.exitCode === 0 && !result.interrupted && !result.truncated ? result.stdout : undefined, () => undefined);
  const nameStatus = await gitRead(["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-M", "--ignore-submodules=none", "-z", run.baseCommit, head, "--"]);
  const numstat = await gitRead(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-M", "--ignore-submodules=none", "-z", run.baseCommit, head, "--"]);
  const taskPaths = hasTask ? await gitRead(["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", member.baseCommit, commit, "--"]) : undefined;
  const tree = needTree ? await gitRead(["rev-parse", "--verify", `${commit}^{tree}`]) : undefined;
  return {
    commit,
    head,
    diff: diff?.exitCode === 0 ? diff.stdout : undefined,
    changes: changeIndex(nameStatus, numstat, head, at),
    changedPaths: taskPaths !== undefined ? changedPathList(taskPaths) : undefined,
    tree: tree?.trim(),
  };
}

export class TeamConsumer {
  private enrichments = 0;
  constructor(private readonly host: ConsumerHost) {}
  private checkReadWorkspace(stored: Stored, member: TeamMember, signal: AbortSignal) {
    return assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(stored.run), signal).then(() => true, (error: unknown) => {
      if (member.role === "scout" && error instanceof TeamError && error.code === "read-only-role-changed-files") return false;
      throw error;
    });
  }
  private consumeReadRequest(stored: Stored, member: TeamMember, report: ReadRequest | CredentialRefusal, pool: TeamReadPool) {
    this.host.operation(stored, "result", signal => this.checkReadWorkspace(stored, member, signal), clean => {
      if (!clean) {
        pool.failMemberStep(stored, member.memberId, "The scout changed its read-only working copy.");
        this.host.event(stored, `${member.title} changed its read-only working copy. Its read step failed.`); return;
      }
      if (report.kind === "plan-credential-refusal") return this.correctReadRequest(stored, member, pool, deniedReadCredentials(report));
      const admission = pool.admit(stored, { requestId: member.memberId,
        requester: { role: member.role === "project-manager" ? "project-manager" : "scout-lead", memberId: member.memberId }, request: report });
      if (!admission.ok) {
        this.correctReadRequest(stored, member, pool, admission); return;
      }
      stored.run.status = "discovering";
      this.host.event(stored, `${member.title} requested ${report.phases.length} read phases.`);
      const map = (stored.run.handoff?.project ?? this.host.config.projects.find(project => project.id === stored.run.projectId)?.team)?.features;
      const scoutFeatures = taskFeatures({ role: "scout", paths: [] }, map);
      const admitted = stored.run.reads?.requests.find(request => request.id === member.memberId && request.revision === member.revision);
      const readTaskIds: string[] = [];
      for (const step of admitted?.phases.flatMap(phase => phase.steps) ?? []) {
        if (step.forEach) {
          for (let index = 0; index < step.forEach.maxItems; index++) {
            readTaskIds.push(readStepTaskId(member.memberId, `${step.id}.${index}`));
          }
        } else {
          readTaskIds.push(readStepTaskId(member.memberId, step.id));
        }
      }
      this.host.emitWith(stored, "discovery.accepted", [member.revision, member.memberId], { memberId: member.memberId, revision: member.revision }, () => ({
        parallelism: stored.run.parallelism,
        readRequestId: member.memberId,
        features: scoutFeatures,
        readTaskIds,
      }));
    }, member);
  }
  private correctReadRequest(stored: Stored, member: TeamMember, pool: TeamReadPool, refused: Extract<ReadPoolAdmitResult, { ok: false }>) {
    const { run } = stored;
    member.readRefused = true;
    const detail = refused.code === "invalid-request" && refused.errors?.length
      ? refused.errors.map(error => `${error.code} at ${error.path}: ${error.message} ${error.fix}`).join("\n").slice(0, 2000)
      : `${refused.code}: ${refused.message.slice(0, 1600)}`;
    this.host.event(stored, `Read request refused. ${detail}`);
    this.host.emit(stored, "read.refused", [member.memberId], { memberId: member.memberId, revision: member.revision }, { code: refused.code });
    if (member.role === "project-manager") {
      const attempts = run.members.filter(item => item.revision === member.revision && item.role === member.role && item.readRefused).length;
      if (attempts > READ_CORRECTIONS) {
        this.host.block(stored, new TeamError(409, "read-corrections-exhausted", `The project manager returned another read request after its final planning assignment. ${detail}`), member); return;
      }
      const feedback = attempts === READ_CORRECTIONS ? `Plan using the evidence already available. ${detail}` : `Correct your read request or plan with the available evidence. ${detail}`;
      this.host.prepareMember(stored, "project-manager", undefined, feedback);
      return;
    }
    this.retryRead(stored, member, pool, detail);
  }
  private retryRead(stored: Stored, member: TeamMember, pool: TeamReadPool, detail: string) {
    const match = pool.findMemberStep(stored.run, member.memberId);
    const task = member.taskId && pool.findScoutTask(stored, member.taskId);
    if (match && task && pool.canRetry(stored, member.memberId)) {
      this.host.prepareMember(stored, "scout", task, detail, next => {
        const started = pool.markStarted(stored, match.request.id, match.step.id, next.memberId);
        if (!started.ok) throw new TeamError(409, "read-step-not-startable", started.message);
      }, member.modelProfile);
    } else pool.failMemberStep(stored, member.memberId, detail);
  }
  private consumeReadResult(stored: Stored, member: TeamMember, result: ReadResult | CredentialRefusal, pool: TeamReadPool) {
    this.host.operation(stored, "result", async signal => {
      const clean = await this.checkReadWorkspace(stored, member, signal);
      if (!clean || result.kind === "plan-credential-refusal") return { clean, finding: undefined };
      const finding = await verifyFindingCitations({
        cwd: stored.run.workspace,
        baseCommit: member.baseCommit,
        sources: extractFindingCitations(result),
        ownerEvidence: stored.run.goal?.evidence ?? [],
        prefix: this.host.prefixFor(stored.run),
        signal,
      });
      return { clean: true as const, finding };
    }, ({ clean, finding }) => {
      const fail = (reason: string) => {
        pool.failMemberStep(stored, member.memberId, reason);
        this.host.event(stored, `${member.title}'s read step failed. ${reason}`);
      };
      if (!clean) return fail("The scout changed its read-only working copy.");
      if (result.kind === "plan-credential-refusal") {
        const detail = credentialReason(result);
        this.host.event(stored, `Read result refused. ${detail}`);
        return this.retryRead(stored, member, pool, detail);
      }
      const output = hostEntryId(stored.run.id, "report", `report:${member.memberId}`);
      const settled = pool.settleResult(stored, member.memberId, result, output);
      if (!settled.ok) return fail(settled.message);
      this.host.event(stored, `${member.title} returned ${result.partial ? "partial" : "complete"} ${result.output} for its read step.`);
      this.host.emitWith(stored, "scout.completed", [member.revision, member.memberId], { memberId: member.memberId, taskId: member.taskId, revision: member.revision }, () => (finding ? { finding } : {}));
    }, member);
  }
  consume(stored: Stored, member: TeamMember) {
    const run = stored.run, pool = this.host.readPool;
    const reader = member.role === "scout" && pool?.findMemberStep(run, member.memberId);
    if (reader) member.report = refusedReadStop(member.report!) ?? member.report;
    const report = member.report!;
    if (stored.run.replay && this.host.replays.consume(stored, member)) return;
    if (member.role === "permission-coordinator") { this.host.consumePermissionCoordinator(stored, member); return; }
    if (member.role === "intent-checker") { this.host.intentChecks.consume(stored, member); return; }
    if (member.role === "evaluator") { this.host.verdicts.consume(stored, member); return; }
    if (report.kind === "blocked") {
      if (member.role === "implementer" && this.host.searchRuntime.onMemberLeft(stored, member, "blocked")) {
        member.status = "stopped"; this.host.save(stored); return;
      }
      if (member.role === "scout" && this.host.readPool?.failMemberStep(stored, member.memberId, report.summary)) {
        member.status = "stopped";
        this.host.event(stored, `${member.title} reported blocked; its read step was marked failed.`);
        this.host.save(stored); return;
      }
      this.host.block(stored, new TeamError(409, "agent-blocked", report.summary), member); return;
    }
    if (report.kind === "question" && ["implementer", "scout", "integrator", "reviewer"].includes(member.role)) {
      if (member.role === "implementer" && this.host.searchRuntime.onMemberLeft(stored, member, "question")) {
        member.status = "stopped"; this.host.save(stored); return;
      }
      if (member.role === "scout" && this.host.readPool?.failMemberStep(stored, member.memberId, report.question)) {
        member.status = "stopped";
        this.host.event(stored, `${member.title} requested owner input; its read step was marked failed.`);
        this.host.save(stored); return;
      }
      this.host.block(stored, new TeamError(409, "agent-question", agentQuestionReason(member.role, report)), member); return;
    }
    if (report.kind === "question") {
      if (run.decisions.length >= 40) { this.host.block(stored, new TeamError(409, "team-decision-limit", "The team reached its limit of 40 decisions. Review its evidence before starting another team.")); return; }
      const evaluated = member.role === "project-manager"
        ? evaluateAutonomousQuestion({ autonomy: autonomyOf(run), answerMode: report.answerMode, interrupt: report.interrupt, recommendation: report.recommendation })
        : { action: "wait" as const };
      if (evaluated.action === "continue") {
        member.status = "stopped";
        run.decisions.push({ id: randomUUID(), memberId: member.memberId, revision: run.revision, question: report.question, options: report.options,
          ...(report.answerMode ? { answerMode: report.answerMode } : {}), recommendation: { ...report.recommendation!, outcome: "matched" },
          answer: evaluated.answer, answeredAt: timestamp(), answeredBy: "coordinator", defaultContinued: true, createdAt: timestamp() });
        this.host.event(stored, `Autonomous mode: recorded proposed default answer for ${member.title}'s question and continued; owner may override via steering.`);
        run.status = "planning";
        this.host.prepareMember(stored, "project-manager", undefined, `Autonomous mode recorded your proposed default answer (${evaluated.answer}; reason: ${evaluated.reason}) for question "${report.question}". Proceed with your plan under this recorded assumption; the owner can override it at any time.`);
        this.host.save(stored); return;
      }
      member.status = "waiting";
      run.decisions.push({ id: randomUUID(), memberId: member.memberId, revision: run.revision, question: report.question, options: report.options,
        ...(report.answerMode ? { answerMode: report.answerMode } : {}), ...(report.interrupt ? { interrupt: report.interrupt } : {}), ...(report.recommendation ? { recommendation: { ...report.recommendation } } : {}), createdAt: timestamp() });
      const task = member.role === "scout" ? run.discovery?.tasks.find(item => item.id === member.taskId) : run.tasks.find(item => item.id === member.taskId); if (task) task.status = "waiting";
      run.status = "needs-input"; this.host.event(stored, `${member.title} requested a user decision.`); this.host.save(stored); return;
    }
    if (pool && (member.role === "project-manager" || reader)) {
      const refused = readCredentialRefusal(report, !!reader);
      if (refused) {
        member.report = refused;
        if (refusedReportKind(refused) === "read-result") return this.consumeReadResult(stored, member, refused, pool);
        return this.consumeReadRequest(stored, member, refused, pool);
      }
      if (report.kind === "read") return this.consumeReadRequest(stored, member, report, pool);
    }
    if (pool && reader) {
      if (report.kind === "read-result" || report.kind === "findings" && pool.expectedOutput(stored, member.memberId) === "findings") {
        const result: ReadResult = report.kind === "findings" ? { ...report, kind: "read-result", output: "findings", partial: false } : report;
        this.consumeReadResult(stored, member, result, pool);
      } else {
        pool.failMemberStep(stored, member.memberId, "The scout returned a report outside its assigned read step.");
        this.host.save(stored);
      }
      return;
    }
    const expected = member.role === "project-manager" ? ["plan", "plan-credential-refusal", "explore", "no-change"] : member.role === "scout" ? ["findings"] : member.role === "reviewer" ? ["review"] : member.role === "delivery" ? ["delivery", "delivery-repair", "delivery-reconciliation", "pull-request"] : member.role === "implementer" ? ["result", "escalate"] : ["result"];
    if (!expected.includes(report.kind)) { this.host.block(stored, new TeamError(409, "wrong-agent-report", "An agent's report does not match its assigned role."), member); return; }
    if (report.kind === "no-change") {
      if (this.host.verdicts.holdNoChange(stored, member)) return;
      if (member.role !== "project-manager" || run.tasks.length || run.headCommit !== run.baseCommit) {
        this.host.block(stored, new TeamError(409, "invalid-no-change", invalidNoChangeReason), member); return;
      }
      this.host.operation(stored, "result", async signal => {
        await assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(run), signal);
        await assertMemberReadOnly(run.workspace, run.headCommit!, this.host.prefixFor(run), signal, "integration");
      }, () => {
        run.noChange = { summary: report.summary, evidence: report.evidence }; run.status = "no-change"; run.reason = undefined;
        if (run.recovery) run.recovery.status = "complete";
        this.host.event(stored, "The coordinator reported no justified change and recorded its evidence. No implementation was started.");
      }, member); return;
    }
    if (report.kind === "explore") {
      if (run.discovery || run.tasks.length || !run.lineup) throw new TeamError(409, "discovery-already-used", "A team may request one read-only discovery batch before implementation planning.");
      if (new Set(report.tasks.map(task => task.id)).size !== report.tasks.length) throw new TeamError(409, "invalid-discovery", "Discovery task IDs must be unique.");
      assertTaskProfiles(run, report.tasks, "scouts");
      assertPlannerCapacity(run, report.parallelism);
      this.host.operation(stored, "result", signal => assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(run), signal), () => {
        this.host.applyProjectManagerCapacity(stored, report.parallelism);
        run.discovery = { revision: run.revision, summary: report.summary, tasks: report.tasks.map(task => ({ ...task, status: "pending" })) };
        run.status = "discovering";
        this.host.event(stored, `The coordinator requested ${report.tasks.length} read-only discovery tasks.`);
        const map = (run.handoff?.project ?? this.host.config.projects.find(project => project.id === run.projectId)?.team)?.features;
        this.host.emitWith(stored, "discovery.accepted", [member.revision], { memberId: member.memberId, revision: member.revision }, () => ({
          parallelism: run.parallelism,
          scouts: (run.discovery?.tasks ?? []).map(scout => ({
            taskId: scout.id, ...(scout.agentProfileId === undefined ? {} : { profileId: scout.agentProfileId }), features: taskFeatures({ role: "scout", paths: [] }, map),
          })),
        }));
      }, member); return;
    }
    if (report.kind === "findings") {
      const scout = run.discovery?.tasks.find(task => task.id === member.taskId && task.memberId === member.memberId);
      if (!scout || run.discovery?.revision !== run.revision) throw new TeamError(409, "invalid-discovery", "The scout does not belong to the current discovery batch.");
      this.host.operation(stored, "result", async signal => {
        await assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(run), signal);
        return verifyFindingCitations({
          cwd: run.workspace,
          baseCommit: member.baseCommit,
          sources: extractFindingCitations(report),
          ownerEvidence: run.goal?.evidence ?? [],
          prefix: this.host.prefixFor(run),
          signal,
        });
      }, finding => {
        scout.status = "complete"; scout.summary = report.summary; scout.evidence = report.evidence;
        this.host.event(stored, `${member.title} returned evidence without changing its working copy.`);
        this.host.emitWith(stored, "scout.completed", [member.revision, scout.id], { memberId: member.memberId, taskId: scout.id, revision: member.revision }, () => (finding ? { finding } : {}));
      }, member); return;
    }
    if (report.kind === "escalate") {
      if (this.host.searchRuntime.onMemberLeft(stored, member, "escalate")) {
        member.status = "stopped"; this.host.save(stored); return;
      }
      const task = run.tasks.find(item => item.id === member.taskId && item.memberId === member.memberId);
      const named = escalationPool(run, task?.track).find(item => item.id === report.agentProfileId && item.id !== member.modelProfile?.id);
      const profile = !task || task.escalation || (report.agentProfileId !== undefined && !named) || !run.routing || !this.host.router ? named
        : this.host.router.routeEscalation({ ...this.host.routerInput(run), run, task, ownProfileId: member.modelProfile?.id, namedProfileId: named?.id }) ?? named;
      if (!task || task.escalation || !profile || profile.id === member.modelProfile?.id)
        throw new TeamError(409, "invalid-escalation", "An implementer may escalate once to a different profile in the approved escalation pool.");
      this.host.operation(stored, "result", async signal => assertMemberScope(member.cwd, member.baseCommit, memberScope(run, task, this.host), this.host.prefixFor(run), signal), () => {
        task.escalation = { ...(member.modelProfile ? { fromProfileId: member.modelProfile.id } : {}), toProfileId: profile.id, reason: report.reason, memberId: member.memberId, at: timestamp() };
        this.host.emitWith(stored, "task.escalated", [member.revision, task.id], { memberId: member.memberId, taskId: task.id, revision: member.revision }, () => ({
          fromProfileId: task.escalation?.fromProfileId, toProfileId: task.escalation?.toProfileId,
        }));
        const next = this.host.newMember(run, "implementer", member.cwd, member.baseCommit, task.id, undefined, profile);
        const reuse = canReuseMemberPrompt(run, member);
        const escalationNote = reuse
          ? `The previous implementer requested escalation: ${report.reason}. Its partial edits are present in this working copy and have passed the host's path-scope check. Inspect them before continuing.`
          : "Inspect any existing changes in the working copy before continuing.";
        next.contextFeedback = reuse ? [member.contextFeedback ?? member.prompt, escalationNote].filter(Boolean).join("\n\n") : escalationNote;
        setStoredMemberPrompt(stored, next, teamPromptSpec(run, "implementer", task, escalationNote, next.provider ?? run.provider, next.modelProfile, promptProject(run, this.host)));
        run.members.push(next); this.host.linkReplacement(stored, next, member, "escalation"); task.memberId = next.memberId; task.status = "running";
        run.status = "implementing";
        this.host.event(stored, `${task.title} escalated to ${profile.label}; the stopped member's partial work was preserved.`);
      }, member); return;
    }
    const refusal = planCredentialRefusal(report);
    if (refusal) return requestPlanRewrite(this.host, stored, member, refusal);
    if (report.kind === "plan") {
      try {
        validateTeamPlan(report.tasks);
        validateGoalTaskCriterionRefs(report.tasks, member.goalCriteriaPlan, run.goal?.record);
      } catch (error) { this.correctPlan(stored, member, error); return; }
      assertTaskProfiles(run, report.tasks, "plan");
      assertPlannerCapacity(run, report.parallelism);
      if (report.verification && !run.establishChecks && !run.verification) {
        if (run.verificationCorrections?.includes(run.revision)) {
          this.host.block(stored, new TeamError(409, "verification-not-authorized", "A plan cannot replace the project's configured checks."));
          return;
        }
        const message = "Plan rejected: this run uses the project's configured checks. Remove verification and submit a corrected plan. If the checks seem insufficient, explain that in the summary and assign tasks to run additional commands themselves and report results.";
        returnPlan(this.host, stored, member, "The project manager's plan included unauthorized verification; requesting a corrected plan.", message, () => {
          run.verificationCorrections = [...(run.verificationCorrections ?? []), run.revision];
        });
        return;
      }
      let tasks: TeamTask[];
      try { tasks = plannedTasks(run, report, member.revision); }
      catch (error) { this.correctPlan(stored, member, error); return; }
      this.host.operation(stored, "result", signal => assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(run), signal), () => {
        if (this.host.intentChecks.hold(stored, member)) return;
        this.host.applyProjectManagerCapacity(stored, report.parallelism);
        run.tasks = tasks;
        applyTeamBriefTitle(run, report.brief, member.revision);
        if (report.verification && !run.verification) {
          run.verification = structuredClone(report.verification);
          this.host.event(stored, "The coordinator established verification commands under the owner's project opt-in.");
        }
        run.status = "implementing";
        const objectiveNote = runObjectiveNote(stored, planRunObjective(stored, member.memberId, timestamp())); if (objectiveNote) this.host.event(stored, objectiveNote);
        this.host.event(stored, `Project manager planned ${run.tasks.length} tasks.`);
        const map = (run.handoff?.project ?? this.host.config.projects.find(project => project.id === run.projectId)?.team)?.features;
        this.host.emitWith(stored, "plan.accepted", [member.revision], { memberId: member.memberId, revision: member.revision }, () => ({
          taskCount: run.tasks.length, planDigest: planDigest(run.tasks), parallelism: run.parallelism,
        }));
        for (const task of run.tasks) {
          const uses = resolveTaskFindingRefs(run, task.uses);
          this.host.emitWith(stored, "task.planned", [member.revision, task.id], { taskId: task.id, revision: member.revision }, () => ({
            profileId: task.agentProfileId,
            ...(task.criterionRefs && { criterionRefs: task.criterionRefs }),
            ...(uses.length ? { uses } : {}),
            ...pathField(task.paths),
            features: taskFeatures({ role: "implementer", paths: task.paths, kind: task.kind, risk: task.risk, track: task.track }, map),
          }));
        }
      }, member); return;
    }
    if (report.kind === "delivery-reconciliation" || report.kind === "delivery" || report.kind === "delivery-repair" || report.kind === "pull-request") {
      const seam = armSeam(this.host.options?.tracer ?? NOOP_TRACER, "git-delivery", run.id, "git.delivery-report");
      const tracer = seam.tracer;
      try {
        if (run.relayApplied && (report.kind === "delivery-reconciliation" || report.kind === "delivery-repair"))
          throw new TeamError(409, "delivery-reconciliation-required", "Keep the isolated delivery attempt for owner inspection.");
        if (report.kind === "delivery-reconciliation") {
          const { run } = stored;
          const attempt = stored.deliveryAttempt;
          if (!run.delivery || report.repository !== run.delivery.repository || !deliveryBranchMatches(run, report.branch) ||
              report.headCommit !== run.headCommit || member.baseCommit !== run.headCommit || attempt?.memberId !== member.memberId ||
              attempt.revision !== run.revision || attempt.headCommit !== run.headCommit ||
              run.deliveryRecovery && (run.deliveryRecovery.status !== "planning" || run.deliveryRecovery.revision !== run.revision ||
                run.deliveryRecovery.headCommit !== run.headCommit || run.deliveryRecovery.policyHash !== digest(run.delivery)))
            throw new TeamError(409, "delivery-reconciliation-stale", "Structured delivery inspection must identify the current pinned repository, branch, and reviewed head for this attempt.");
          this.host.assertDelivery(stored);
          if (report.disposition === "no-publication" && (report.remoteHeadCommit !== undefined || report.pullRequestUrl !== undefined) ||
              report.disposition === "owned-branch" && (report.remoteHeadCommit !== report.headCommit || report.pullRequestUrl !== undefined) ||
              report.disposition === "pull-request" && (report.remoteHeadCommit !== report.headCommit || !report.pullRequestUrl))
            throw new TeamError(409, "delivery-remote-head-mismatch", "The inspected remote branch or pull request does not identify the exact reviewed head.");
          if (run.pullRequest && (report.disposition !== "pull-request" || report.pullRequestUrl?.toLowerCase() !== run.pullRequest.pullRequestUrl.toLowerCase()))
            throw new TeamError(409, "delivery-pull-request-recorded", "This run delivers only to its recorded pull request; report that pull request at the reviewed head, or report blocked.");
          if (run.delivery.mode === "merge" && run.observedPullRequest && (report.disposition !== "pull-request" || report.pullRequestUrl?.toLowerCase() !== run.observedPullRequest.pullRequestUrl.toLowerCase()))
            throw new TeamError(409, "delivery-pull-request-recorded", `This run carried pull request ${run.observedPullRequest.pullRequestUrl}; report that pull request at the reviewed head, or report blocked.`);
          if (report.disposition === "pull-request") {
            const reconciliationPullRequestUrl = report.pullRequestUrl;
            if (!reconciliationPullRequestUrl) throw new TeamError(409, "delivery-target-mismatch", "The inspected pull request URL is missing.");
            let url: URL;
            try { url = new URL(reconciliationPullRequestUrl); } catch { throw new TeamError(409, "delivery-target-mismatch", "The inspected pull request URL is invalid."); }
            const prefix = `/${run.delivery.repository}/pull/`.toLowerCase();
            if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash || !url.pathname.toLowerCase().startsWith(prefix) || !/^[1-9][0-9]*$/.test(url.pathname.slice(prefix.length)))
              throw new TeamError(409, "delivery-target-mismatch", "The inspected pull request must belong to the configured repository.");
          }
          if (tracer.enabled) tracer.record("git-delivery", run.id, "git.report", {
            kind: "delivery-reconciliation", memberId: member.memberId, revision: run.revision, head: report.headCommit,
            mergeCommit: null, pr: pullRequestNumber(report.pullRequestUrl), disposition: report.disposition, remoteHead: report.remoteHeadCommit ?? null,
          });
        } else {
          if ((report.kind === "delivery" && run.delivery?.mode !== "merge") || (report.kind === "pull-request" && run.delivery?.mode !== "pr"))
            throw new TeamError(409, "delivery-mode-mismatch", "The delivery report kind does not match the configured delivery mode.");
          this.host.assertDelivery(stored);
          if (report.headCommit !== run.headCommit || member.baseCommit !== run.headCommit || stored.deliveryAttempt?.memberId !== member.memberId)
            throw new TeamError(409, "stale-delivery", "Delivery evidence must name the checked and independently reviewed commit for this attempt.");
          if (run.deliveryRecovery && (run.deliveryRecovery.status !== "planning" || run.deliveryRecovery.revision !== run.revision ||
              run.deliveryRecovery.headCommit !== run.headCommit || run.deliveryRecovery.policyHash !== digest(run.delivery)))
            throw new TeamError(409, "delivery-recovery-stale", "The active automatic recovery no longer matches the delivery policy, revision, and reviewed head.");
          if (report.kind === "delivery" || report.kind === "pull-request") {
            let url: URL;
            try { url = new URL(report.pullRequestUrl); } catch { throw new TeamError(409, "delivery-target-mismatch", "The delivery report must name a valid pull request URL."); }
            const prefix = `/${run.delivery!.repository}/pull/`.toLowerCase();
            if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash || !url.pathname.toLowerCase().startsWith(prefix) || !/^[1-9][0-9]*$/.test(url.pathname.slice(prefix.length)))
              throw new TeamError(409, "delivery-target-mismatch", "The pull request must belong to the configured repository.");
            if (report.kind === "pull-request" && run.pullRequest && report.pullRequestUrl.toLowerCase() !== run.pullRequest.pullRequestUrl.toLowerCase())
              throw new TeamError(409, "delivery-target-mismatch", "A continued delivery updates the run's recorded pull request; it cannot open another.");
            if (report.kind === "delivery" && run.observedPullRequest && report.pullRequestUrl.toLowerCase() !== run.observedPullRequest.pullRequestUrl.toLowerCase())
              throw new TeamError(409, "delivery-target-mismatch", "A carried delivery merges the run's observed pull request; it cannot open another.");
          }
          if (tracer.enabled) tracer.record("git-delivery", run.id, "git.report", {
            kind: report.kind, memberId: member.memberId, revision: run.revision, head: report.headCommit,
            mergeCommit: report.kind === "delivery" ? report.mergeCommit : null,
            pr: report.kind === "delivery" || report.kind === "pull-request" ? pullRequestNumber(report.pullRequestUrl) : null,
            disposition: null, remoteHead: null,
          });
        }
      } catch (error) {
        if (error instanceof TeamError) {
          if (tracer.enabled) tracer.record("git-delivery", run.id, "git.report-refused", { kind: report.kind, code: error.code });
        }
        throw error;
      } finally {
        seam.close();
      }
    }
    if (report.kind === "delivery-reconciliation") {
      const { run } = stored;
      const runTracer = this.host.options?.tracer ?? NOOP_TRACER;
      this.host.operation(stored, "result", async signal => {
        await assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(run), signal);
        await assertMemberReadOnly(run.workspace, member.baseCommit, this.host.prefixFor(run), signal, "integration");
        if (report.baseHeadCommit === run.baseCommit || report.disposition !== "no-publication" && run.delivery?.mode !== "merge") return undefined;
        if (run.goal || run.missionId || run.handoff)
          throw new TeamError(409, "delivery-baseline-parent-owned", "A moved-base delivery recovery requires standalone ownership; preserve this parent branch for explicit reconciliation.");
        const source = this.host.options?.source;
        if (!source?.isGithub(run.projectId))
          throw new TeamError(409, "delivery-baseline-source-unavailable", "The host cannot confirm the moved delivery base from its configured GitHub source.");
        this.host.assertBudget(run, true);
        const attempts = recoveriesUsed(run);
        const recoveryBefore = structuredClone(run.recovery), deliveryRecoveryBefore = structuredClone(run.deliveryRecovery);
        run.deliveryRecovery = { ...run.deliveryRecovery, attempts: attempts + 1, status: "planning", revision: run.revision,
          headCommit: report.headCommit, policyHash: digest(run.delivery!), sourceMemberId: member.memberId,
          baseHeadCommit: report.baseHeadCommit, disposition: report.disposition };
        run.recovery = { attempts: attempts + 1, status: "planning", source: { code: "delivery-baseline-conflict", memberId: member.memberId,
          revision: run.revision, reportKind: report.kind, reason: report.summary, at: timestamp() } };
        this.host.save(stored);
        const refreshed = await this.host.startInProject(run.projectId, () => source.refresh(run.projectId, { maxAgeMs: 0, signal }));
        if (refreshed.mode !== "github" || refreshed.repository !== run.delivery!.repository || refreshed.baseBranch !== run.delivery!.baseBranch ||
            refreshed.pending?.reason === "fetch-failed" || refreshed.mirrorHead !== report.baseHeadCommit && (!refreshed.mirrorHead || refreshed.mirrorHead === run.baseCommit))
          throw new TeamError(409, "delivery-baseline-source-mismatch", "The host could not confirm the exact reported base head from the pinned source repository and branch.");
        const base = refreshed.mirrorHead ?? report.baseHeadCommit;
        const originalWorkspace = run.workspace;
        const recovered = await prepareRecoveryWorkspaceFromSource(originalWorkspace, source.mirrorPath(run.projectId), randomUUID(), base,
          this.host.prefixFor(run), signal, run.branch);
        this.host.assertRunPath(stored, recovered.workspace);
        await assertMemberReadOnly(recovered.workspace, base, this.host.prefixFor(run), signal, "integration");
        if (await isAncestorCommit(recovered.workspace, report.baseHeadCommit, base, this.host.prefixFor(run), signal) !== true)
          throw new TeamError(409, "delivery-baseline-source-mismatch", "The host could not confirm the exact reported base head from the pinned source repository and branch.");
        if (await teamHead(originalWorkspace, this.host.prefixFor(run), signal) !== report.headCommit)
          throw new TeamError(409, "delivery-recovery-head-changed", "The original integration head changed while its fresh-base recovery copy was prepared.");
        const carry = await carryReviewedHead({ workspace: recovered.workspace, sourceWorkspace: originalWorkspace, reviewedHead: report.headCommit, baseHead: base,
          branch: run.branch, prefix: this.host.prefixFor(run), signal });
        if (carry.status !== "merged" && attempts >= automaticRecoveryLimit) {
          run.recovery = recoveryBefore;
          if (deliveryRecoveryBefore) run.deliveryRecovery = deliveryRecoveryBefore; else delete run.deliveryRecovery;
          throw new TeamError(409, "delivery-recovery-exhausted", "The team exhausted its automatic delivery recovery allowance. Its reviewed work and remote evidence remain retained.");
        }
        const changes = carry.status === "merged"
          ? (await collectIntegrationData({ workspace: recovered.workspace, baseCommit: base, headCommit: carry.head }, { cwd: recovered.workspace, baseCommit: base },
            carry.head, carry.head, { hasTask: false, prefix: this.host.prefixFor(run), signal, at: timestamp() })).changes
          : undefined;
        return { workspace: recovered.workspace, originalWorkspace, baseHeadCommit: base, carry, attempts, recoveryBefore, changes };
      }, result => {
        if (report.disposition === "pull-request" && run.delivery?.mode === "pr") {
          stored.deliveryAttempt = undefined;
          run.pullRequest = { revision: run.revision, headCommit: report.headCommit, pullRequestUrl: report.pullRequestUrl!, summary: report.summary, reportedAt: timestamp(), ...(run.pullRequest && !run.pullRequest.branch ? {} : { branch: report.branch }) };
          this.host.emitWith(stored, "delivery.recorded", [member.revision, member.memberId], { memberId: member.memberId, revision: member.revision }, () => ({
            method: "pull-request", headCommit: report.headCommit }));
          run.status = "ready-for-review"; run.reason = undefined;
          if (run.recovery) run.recovery.status = "complete";
          if (run.deliveryRecovery) run.deliveryRecovery.status = "complete";
          this.host.event(stored, "The delivery coordinator reported an existing pull request for the exact reviewed head. Its repository state remains agent evidence; the owner can review it on GitHub.");
          if (!runTracer.enabled) return;
          return () => {
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.recorded", {
              method: "pull-request", head: report.headCommit, mergeCommit: null, pr: pullRequestNumber(report.pullRequestUrl), claim: "agent-report",
            });
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.attempt-cleared", { cause: "reconciled" });
          };
        }
        if (result) {
          const previousRevision = run.revision, oldBase = run.baseCommit, oldHead = run.headCommit!;
          const { carry } = result, base = result.baseHeadCommit;
          const merged = carry.status === "merged" ? carry : undefined;
          const newHead = merged?.head ?? base;
          const originalPath = relative(stored.root ?? this.host.config.teams?.workspaceDir ?? dirname(result.originalWorkspace), result.originalWorkspace).slice(0, 256);
          const observed = run.delivery?.mode === "merge" && report.disposition === "pull-request" ? report : undefined;
          const observedUrl = observed?.pullRequestUrl;
          delete run.changes;
          for (const task of run.tasks) delete task.changedPaths;
          for (const continuation of run.continuations ?? []) for (const task of continuation.tasks) delete task.changedPaths;
          const reportedState = report.disposition === "no-publication" ? "no publication" : report.disposition === "owned-branch" ? "an owned branch with no pull request" : "an existing pull request";
          run.continuations = [...(run.continuations ?? []), {
            revision: previousRevision, requestId: randomUUID(), at: timestamp(),
            reason: merged ? "The configured base moved after review; the host merged it into the reviewed head without conflicts. Implementation and review history are retained."
              : report.disposition === "no-publication" ? "The delivery coordinator reported no publication after the configured base moved; original implementation and review history are retained."
                : `The delivery coordinator reported ${reportedState} after the configured base moved; original implementation and review history are retained.`,
            baseCommit: oldBase, headCommit: oldHead, tasks: structuredClone(run.tasks), ...(run.review ? { review: structuredClone(run.review) } : {}),
            ...(run.brief ? { brief: structuredClone(run.brief) } : {}),
          }];
          run.workspace = result.workspace; run.baseCommit = base; run.headCommit = newHead;
          stored.deliveryReviewLineage = rebaseDeliveryReviewLineage(stored.deliveryReviewLineage, oldHead, newHead);
          run.revision++; run.tasks = []; run.review = undefined; run.round = 0; stored.checkHead = undefined;
          this.host.emit(stored, "run.revision-advanced", [run.revision], {}, { cause: "moved-base", fromRevision: previousRevision, baseChanged: true });
          run.noChange = undefined; stored.deliveryAttempt = undefined;
          const nextRevision = run.revision, lineage = stored.deliveryReviewLineage;
          const emitMovedBase = runTracer.enabled ? () => {
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.rebase", { revision: previousRevision, previousHead: oldHead, newBase: newHead });
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.lineage", {
              head: lineage.headCommit, families: lineage.families.join("+"), unknown: lineage.unknown,
            });
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.revision", { from: previousRevision, to: nextRevision, head: newHead, cause: "moved-base" });
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.attempt-cleared", { cause: "revision-advanced" });
          } : undefined;
          if (observed) run.observedPullRequest = { revision: previousRevision, headCommit: observed.remoteHeadCommit!, pullRequestUrl: observed.pullRequestUrl!, branch: observed.branch, summary: observed.summary, reportedAt: timestamp() };
          if (merged) {
            if (result.changes) run.changes = result.changes;
            run.deliveryRecovery = { attempts: result.attempts, status: "replanning", revision: run.revision, headCommit: merged.head,
              policyHash: digest(run.delivery!), sourceMemberId: member.memberId, baseHeadCommit: base, disposition: report.disposition,
              integratedHeadCommit: merged.head, carriedFromHeadCommit: oldHead };
            if (result.recoveryBefore) run.recovery = result.recoveryBefore; else delete run.recovery;
            run.status = "implementing"; run.reason = undefined; run.blockCode = undefined;
            this.host.event(stored, `The configured base moved to ${base}; the host merged it into reviewed head ${oldHead} without conflicts and produced ${merged.head}${observedUrl ? ` for ${observedUrl}` : ""}. Checks and review run again before delivery.`);
            return emitMovedBase;
          }
          const attempts = run.deliveryRecovery?.attempts ?? run.recovery?.attempts ?? 0;
          const carried = carry.status === "conflict" || carry.status === "unavailable";
          run.deliveryRecovery = { attempts, status: "replanning", revision: run.revision, headCommit: run.headCommit,
            policyHash: digest(run.delivery!), sourceMemberId: member.memberId, baseHeadCommit: base, disposition: report.disposition,
            ...(carried ? { carriedFromHeadCommit: oldHead } : {}) };
          run.recovery = { attempts, status: "planning", source: { code: "delivery-baseline-conflict", memberId: member.memberId, revision: previousRevision,
            reportKind: report.kind, reason: report.summary, at: timestamp() } };
          const reportedLead = report.disposition === "no-publication" ? "The delivery coordinator reported that nothing was published and the pinned base branch moved."
            : report.disposition === "owned-branch" ? `The delivery coordinator reported that branch ${report.branch} holds the reviewed head with no pull request, and the pinned base branch moved.`
              : `The delivery coordinator reported pull request ${report.pullRequestUrl} on branch ${report.branch} at the reviewed head, and the pinned base branch moved.`;
          const reasonSentence = carry.status === "conflict" ? "Git reported conflicting changes when the host merged the new base into the reviewed head."
            : carry.status === "unavailable" ? "The host could not run the automatic merge because a Git step failed or was refused; this is not evidence of a content conflict."
              : "The new base already contains the reviewed head or all of its changes, so the host created no merge.";
          const feedback = [
            `${reportedLead} The host refreshed the configured source and created this clean workspace at base head ${base}${base !== report.baseHeadCommit ? `, which is newer than the reported ${report.baseHeadCommit}` : ""}. ${reasonSentence}`,
            `The original integration copy is preserved at ${result.originalWorkspace} (workspace path ${originalPath}). Read its diff from ${oldBase} to ${oldHead} without changing it; the implementation and review were not carried into this new workspace automatically.`,
            `Reconcile only the original approved changes into this workspace. Preserve both sides of any conflicting documentation or code rather than dropping either. Keep the existing objective and goal scope. Report only work actually applied; the host will capture and integrate it, then rerun configured checks and independent review before another delivery attempt.${carried ? " The host records your result as a merge of the new base into the reviewed head, so the existing branch and any pull request update by fast-forward." : ""}`,
          ].join("\n\n");
          this.host.prepareMember(stored, "integrator", undefined, feedback);
          run.status = "planning"; run.reason = undefined; run.blockCode = undefined;
          this.host.event(stored, `The configured base moved to ${base}; the old implementation copy remains preserved at ${originalPath}. An integrator must carry the authorized delta into the new base before checks and review run again.`);
          return emitMovedBase;
        }
        this.host.queueDeliveryRetryAfterEvidence(stored, member, report);
      }, member); return;
    }
    if (report.kind === "delivery" || report.kind === "delivery-repair" || report.kind === "pull-request") {
      const runTracer = this.host.options?.tracer ?? NOOP_TRACER;
      this.host.operation(stored, "result", async signal => {
        await assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(run), signal);
        await assertMemberReadOnly(run.workspace, member.baseCommit, this.host.prefixFor(run), signal, "integration");
        if (run.relayApplied) {
          if (!this.host.relayDelivery) throw new TeamError(409, "relay-publication-refused", "The isolated publisher is unavailable.");
          await this.host.relayDelivery.confirm(stored, member, report, signal);
        }
        if (report.kind === "delivery") {
          await this.host.enqueue(stored.run.id, () => {
            if (this.host.closed) return;
            run.deliveryReceipt = { revision: run.revision, headCommit: report.headCommit, pullRequestUrl: report.pullRequestUrl, mergeCommit: report.mergeCommit, summary: report.summary, reportedAt: timestamp() };
            this.host.emitWith(stored, "delivery.recorded", [member.revision, member.memberId], { memberId: member.memberId, revision: member.revision }, () => ({
              method: "merge", headCommit: report.headCommit, mergeCommit: report.mergeCommit }));
            this.host.save(stored);
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.recorded", {
              method: "merge", head: report.headCommit, mergeCommit: report.mergeCommit, pr: pullRequestNumber(report.pullRequestUrl), claim: "agent-report",
            });
          });
          let sourcePath = member.cwd;
          if (run.relayApplied) {
            const source = this.host.options?.source;
            if (!source) throw new TeamError(409, "delivery-baseline-source-mismatch", "The project mirror is unavailable.");
            const refreshed = await this.host.startInProject(run.projectId, () => source.refresh(run.projectId, { maxAgeMs: 0, signal }));
            if (refreshed.mode !== "github" || refreshed.repository !== run.delivery!.repository || refreshed.baseBranch !== run.delivery!.baseBranch ||
                refreshed.pending?.reason === "fetch-failed" || !refreshed.mirrorHead)
              throw new TeamError(409, "delivery-baseline-source-mismatch", "The host could not verify the project mirror after the merge.");
            sourcePath = source.mirrorPath(run.projectId);
          }
          await captureDeliveryBaseline(run.workspace, sourcePath, member.baseCommit, report.mergeCommit, this.host.prefixFor(run), signal);
        }
      }, () => {
        if (report.kind === "delivery-repair") {
          const recovery = run.deliveryRecovery;
          const inspected = recovery?.lastEvidenceHash && run.members.some(prior => prior.role === "delivery" && prior.status === "stopped" &&
            prior.revision === run.revision && prior.report?.kind === "delivery-reconciliation" && prior.report.headCommit === report.headCommit &&
            prior.report.repository === run.delivery!.repository && deliveryBranchMatches(run, prior.report.branch) &&
            deliveryInspectionHash(prior.report) === recovery.lastEvidenceHash);
          if (recovery && recovery.attempts > 0 && recovery.status !== "complete" && !inspected)
            throw new TeamError(409, "delivery-reconciliation-required", "An automatic recovery requires structured remote evidence before a delivery repair can change the reviewed head.");
          stored.deliveryAttempt = undefined;
          this.repair(stored, `Delivery requires a scoped repair before checks and independent review run again. No merge was reported.\n${report.summary}`, "delivery");
          if (runTracer.enabled) return () => {
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.attempt-cleared", { cause: "repair" });
          };
        } else if (report.kind === "pull-request") {
          stored.deliveryAttempt = undefined;
          run.pullRequest = { revision: run.revision, headCommit: report.headCommit, pullRequestUrl: report.pullRequestUrl, summary: report.summary, reportedAt: timestamp(), ...(run.pullRequest && !run.pullRequest.branch ? {} : { branch: teamDeliveryBranch(run) }) };
          this.host.emitWith(stored, "delivery.recorded", [member.revision, member.memberId], { memberId: member.memberId, revision: member.revision }, () => ({
            method: "pull-request", headCommit: report.headCommit }));
          run.status = "ready-for-review"; run.reason = undefined;
          if (run.recovery) run.recovery.status = "complete";
          if (run.deliveryRecovery) run.deliveryRecovery.status = "complete";
          this.host.event(stored, "The delivery agent reported a pull request for the reviewed commit. The host did not read its state on GitHub. Review it there, and merge it if it is still open; the host refreshes the project after the merge.");
          if (runTracer.enabled) return () => {
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.recorded", {
              method: "pull-request", head: report.headCommit, mergeCommit: null, pr: pullRequestNumber(report.pullRequestUrl), claim: "agent-report",
            });
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.attempt-cleared", { cause: "pr-recorded" });
          };
        } else {
          stored.deliveryAttempt = undefined;
          run.status = "merged"; run.reason = undefined;
          if (run.recovery) run.recovery.status = "complete";
          if (run.deliveryRecovery) run.deliveryRecovery.status = "complete";
          this.host.event(stored, "The delivery agent reported a merged pull request for the reviewed commit. This is agent-reported delivery evidence, not proof of product impact.");
          try { this.host.options?.onMerged?.(run.projectId); } catch (error) { this.host.diag.warnUnexpected("on-merged", error); }
          if (runTracer.enabled) return () => {
            if (runTracer.enabled) runTracer.record("git-delivery", run.id, "git.attempt-cleared", { cause: "merge-recorded" });
          };
        }
      }, member); return;
    }
    if (report.kind === "review") {
      if (member.baseCommit !== run.headCommit || stored.checkHead !== run.headCommit) { this.host.block(stored, new TeamError(409, "stale-review", "The reviewer did not review the currently verified integration commit.")); return; }
      const evidenceProblems = reviewEvidenceProblems(run.brief, report);
      if (evidenceProblems.length) {
        const problem = evidenceProblems.map(item => item.message).join(" ");
        if (run.reviewCorrections?.includes(run.revision)) { this.host.block(stored, new TeamError(409, evidenceProblems[0]!.code, problem)); return; }
        run.reviewCorrections = [...(run.reviewCorrections ?? []), run.revision];
        this.host.event(stored, "The reviewer's evidence was missing or invalid; requesting a corrected review."); this.host.save(stored);
        this.host.prepareMember(stored, "reviewer", undefined, `Review rejected: ${problem}\n${evidenceProblems.map(item => item.rule).join("\n")}`); return;
      }
      this.host.operation(stored, "result", async signal => {
        await assertMemberReadOnly(member.cwd, member.baseCommit, this.host.prefixFor(run), signal);
      }, () => {
        run.review = { verdict: report.verdict, summary: report.summary, revision: run.revision, ...(report.uiEvidence ? { uiEvidence: report.uiEvidence } : {}), ...(report.acceptance ? { acceptance: report.acceptance } : {}) };
        stored.deliveryReviewApproval = report.verdict === "approved" ? { reviewerMemberId: member.memberId, revision: member.revision, round: run.round, headCommit: member.baseCommit } : undefined;
        const reviewTracer = this.host.options?.tracer ?? NOOP_TRACER, reviewRound = run.round;
        const rubricKept: { taskId: string; correctness: number; cleanliness: number; extensibility: number; docs: number }[] = [];
        if (report.verdict === "approved" && report.rubric?.length) {
          const reviewer = member.modelProfile ?? this.host.memberProfile(run, "reviewer");
          for (const entry of report.rubric) {
            const task = run.tasks.find(item => item.id === entry.taskId && item.status === "integrated");
            if (!task) continue;
            const implementer = run.members.find(candidate => candidate.memberId === task.memberId)?.modelProfile;
            if (reviewer && implementer && sameModel(reviewer, implementer)) {
              this.host.event(stored, `The rubric for task ${task.id} was dropped because reviewer and implementer use the same model.`);
              continue;
            }
            task.rubric = { version: 1, correctness: entry.correctness, cleanliness: entry.cleanliness, extensibility: entry.extensibility, docs: entry.docs, reviewerProfileId: reviewer?.id ?? "unknown" };
            rubricKept.push({ taskId: task.id, correctness: entry.correctness.score, cleanliness: entry.cleanliness.score, extensibility: entry.extensibility.score, docs: entry.docs.score });
          }
        }
        this.host.emitWith(stored, "review.recorded", [member.revision, member.memberId], { memberId: member.memberId, revision: member.revision }, () => {
          const reviewer = member.modelProfile ?? this.host.memberProfile(run, "reviewer");
          return { verdict: report.verdict, headCommit: member.baseCommit, baseCommit: run.baseCommit,
            reviewer: profileIdentity(reviewer, member.provider ?? run.provider), rubric: rubricKept.length ? rubricKept : undefined,
            acceptance: report.acceptance?.map(({ criterion, verdict }) => ({ criterion, verdict })) };
        });
        if (report.verdict === "approved") this.host.captureApproved(stored, member.baseCommit);
        if (report.verdict === "changes-requested") {
          for (const task of run.tasks) if (task.status === "integrated") task.reviewRounds = (task.reviewRounds ?? 0) + 1;
          this.repair(stored, report.summary, "review");
        }
        else run.status = "reviewing";
        const reviewed = { revision: member.revision, memberId: member.memberId, headCommit: member.baseCommit };
        this.enrich(stored, async signal => {
          const tree = await this.readTree(run, reviewed.headCommit, signal);
          return tree === undefined ? undefined : () => this.host.emitWith(stored, "review.tree", [reviewed.revision, reviewed.memberId],
            { memberId: reviewed.memberId, revision: reviewed.revision }, () => ({ headCommit: reviewed.headCommit, tree }));
        });
        if (reviewTracer.enabled) return () => {
          if (reviewTracer.enabled) reviewTracer.record("git-delivery", run.id, "git.review", {
            head: member.baseCommit, revision: member.revision, round: reviewRound, verdict: report.verdict, reviewerMemberId: member.memberId,
            reviewerFamily: (member.modelProfile ?? this.host.memberProfile(run, "reviewer")) ? (familyOf((member.modelProfile ?? this.host.memberProfile(run, "reviewer"))!) ?? "unknown") : "unknown",
          });
        };
      }, member); return;
    }
    if (report.kind !== "result") throw new TeamError(409, "wrong-agent-report", "The member did not submit an implementation result.");
    const task = run.tasks.find(item => item.id === member.taskId);
    if (member.role === "implementer" && !task) throw new TeamError(409, "invalid-task", "The implementer has no current task assignment.");
    if (member.role === "implementer" && this.host.searchRuntime.onMemberResult(stored, member)) return;
    const released = member.role === "implementer" && !run.replay ? this.host.searchRuntime.findMemberSearch(run, member.memberId, "live") : undefined;
    const capture = released && this.host.searchRuntime.selectedResult(run, released)?.contestant;
    run.status = "integrating";
    const recovery = run.deliveryRecovery;
    const carriedFrom = member.role === "integrator" && !run.replay && recovery?.status === "replanning" && recovery.revision === run.revision && !recovery.integratedHeadCommit &&
      recovery.baseHeadCommit === member.baseCommit && member.baseCommit === run.baseCommit ? recovery.carriedFromHeadCommit : undefined;
    const scope = () => memberScope(run, member.role === "implementer" ? task : undefined, this.host);
    this.host.operation(stored, "result", async signal => {
      const measureSearch = Boolean(member.role === "implementer" && task && !run.replay && this.host.searchRuntime.findOpenMemberSearch(run, member.memberId, "measure"));
      if (capture?.gate?.result === "fail-scope") {
        const { frozen } = scope();
        if (frozen) await assertMemberScope(member.cwd, member.baseCommit, { frozen }, this.host.prefixFor(run), signal);
        throw new TeamError(409, "task-scope-violation", "The primary result changed files outside its assigned paths. Its isolated workspace was preserved.");
      }
      if (capture?.captured && !capture.commit && capture.gate?.result !== "fail-empty")
        throw new TeamError(409, "invalid-search-result", "The captured primary result is missing its commit.");
      const commit = capture?.captured ? capture.commit : await captureMemberResult(member.cwd, member.baseCommit,
        scope(), this.host.prefixFor(run), signal, { retainForSearch: measureSearch });
      let head = commit ? (run.replay ? commit : await integrateMemberResult(run.workspace, member.cwd, commit, scope, this.host.prefixFor(run), signal)) : run.headCommit!;
      if (carriedFrom && commit) {
        const recorded = await recordCarriedMerge({ workspace: run.workspace, reviewedHead: carriedFrom, baseHead: run.baseCommit, integratedHead: head, branch: run.branch, prefix: this.host.prefixFor(run), signal });
        head = recorded.head;
        if (!recorded.merged) this.host.event(stored, "The integrated head could not be recorded as a merge of the new base into the reviewed head, so it publishes to a sibling branch and an open pull request cannot move to it by fast-forward.");
      }
      return collectIntegrationData(run, member, commit, head, {
        hasTask: Boolean(task),
        needTree: measureSearch,
        prefix: this.host.prefixFor(run),
        signal,
        at: timestamp(),
      });
    }, ({ commit, head, diff, changes, changedPaths, tree }) =>
      this.applyTaskIntegration(stored, member, task, { commit, head, diff, changes, changedPaths, reportSummary: report.summary, report, tree }),
    member, "integration");
  }
  applyTaskIntegration(
    stored: Stored,
    member: TeamMember,
    task: TeamTask | undefined,
    data: {
      commit: string | undefined;
      head: string;
      diff?: string;
      changes?: TeamRun["changes"];
      changedPaths?: { paths: string[]; truncated: boolean };
      reportSummary?: string;
      report?: Extract<TeamReport, { kind: "result" }>;
      tree?: string;
    },
  ): (() => void) | undefined {
    const { run } = stored, { commit, head, diff, changes, changedPaths, reportSummary, report, tree } = data;
    const headBefore = run.headCommit;
    stored.deliveryReviewLineage = advanceDeliveryReviewLineage(stored.deliveryReviewLineage, { headBefore: headBefore ?? "", headAfter: head,
      contributorFamilies: commit ? workspaceContributorFamilies(run, member) : [] });
    run.headCommit = head; stored.checkHead = undefined; run.review = undefined;
    const integrateTracer = this.host.options?.tracer ?? NOOP_TRACER, lineage = stored.deliveryReviewLineage, rev = run.revision;
    if (commit) { if (changes) run.changes = changes; else delete run.changes; }
    if (member.role === "integrator" && run.deliveryRecovery?.status === "replanning" && run.deliveryRecovery.revision === run.revision)
      run.deliveryRecovery.integratedHeadCommit = head;
    if (task) {
      task.memberId = member.memberId;
      task.status = "integrated"; task.commit = commit; task.summary = reportSummary ?? (member.report?.kind === "result" ? member.report.summary : "Integrated change.");
      task.limitations = report ? recordedTaskLimitations(report) : [];
      task.diffStat = diffStat(diff);
      if (changedPaths) task.changedPaths = changedPaths; else delete task.changedPaths;
      const uses = resolveTaskFindingRefs(run, task.uses);
      this.host.emitWith(stored, "task.integrated", [member.revision, task.id], { memberId: member.memberId, taskId: task.id, revision: member.revision }, () => ({
        commit, headCommit: head, baseCommit: run.baseCommit, memberBaseCommit: member.baseCommit, diff: task.diffStat,
        ...(uses.length ? { uses } : {}),
        integration: integrationGauge({ tasks: run.tasks, taskId: task.id, memberBase: member.baseCommit, headBefore, changedPaths: task.changedPaths ?? (commit ? undefined : { paths: [], truncated: false }) }),
      }));
      if (commit && member.role === "implementer" && !run.replay) this.host.captureIntegrated(stored, member, task, commit, head);
      if (member.role === "implementer" && !run.replay) this.host.searchRuntime.onTaskIntegrated(stored, member, task, commit ?? "", tree ?? "", !commit);
    }
    if (member.role === "integrator" && run.round > 0) {
      this.host.emitWith(stored, "repair.integrated", [member.revision, run.round], { memberId: member.memberId, revision: member.revision }, () => ({
        round: run.round, commit, headCommit: head, baseCommit: run.baseCommit,
      }));
      const repaired = { revision: member.revision, memberId: member.memberId, round: run.round, base: member.baseCommit, workspace: run.workspace };
      if (commit) this.enrich(stored, async signal => {
        const result = await teamCommand({ command: "git", args: teamGitArgs(repaired.workspace, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", repaired.base, commit, "--"]) },
          repaired.workspace, signal, 30000, this.host.prefixFor(run)).catch(() => undefined);
        const list = result && result.exitCode === 0 && !result.interrupted && !result.truncated ? changedPathList(result.stdout) : undefined;
        return () => this.host.emitWith(stored, "repair.paths", [repaired.revision, repaired.round], { memberId: repaired.memberId, revision: repaired.revision }, () => ({
          round: repaired.round, commit, ...(list && !list.truncated ? pathField(list.paths) : { pathsOmitted: true }),
        }));
      });
    }
    if (member.role === "implementer" || member.role === "integrator") this.host.retentionState(stored).integratedAt[member.memberId] = this.host.retentionNow();
    this.host.event(stored, `${member.title} reported a result; its validated changes were integrated.`);
    run.status = "implementing";
    if (!integrateTracer.enabled) return undefined;
    return () => {
      if (headBefore && head !== headBefore) {
        if (integrateTracer.enabled) integrateTracer.record("git-delivery", run.id, "git.integrate", { revision: rev, headBefore, headAfter: head });
      }
      if (integrateTracer.enabled) integrateTracer.record("git-delivery", run.id, "git.lineage", {
        head: lineage.headCommit, families: lineage.families.join("+"), unknown: lineage.unknown,
      });
    };
  }
  private correctPlan(stored: Stored, member: TeamMember, error: unknown) {
    const { run } = stored;
    if (!(error instanceof TeamError) || !correctablePlanCodes.has(error.code) || stored.goalPlanCorrectionRevision === run.revision ||
        error.code === "goal-task-criteria-invalid" && !run.goal?.record) throw error;
    returnPlan(this.host, stored, member, `The plan needs a correction. ${error.message}`, error.message, () => { stored.goalPlanCorrectionRevision = run.revision; });
  }
  repair(stored: Stored, feedback: string, cause: "check" | "review" | "delivery") {
    if (stored.halt || ["paused", "cancelled"].includes(stored.run.status)) return;
    if (stored.run.round >= 2) { this.host.block(stored, new TeamError(409, "repair-limit", repairLimitReason)); return; }
    stored.run.round++; stored.run.review = undefined; stored.checkHead = undefined;
    const round = stored.run.round;
    const warmTarget = selectWarmRepairTarget(stored.run, cause, this.host.config, this.host.limitedProviders?.());
    this.host.emitWith(stored, "repair.started", [stored.run.revision, round], {}, () => ({
      round, cause, headCommit: stored.run.headCommit, ...(warmTarget ? { warmFromMemberId: warmTarget.memberId } : {}),
    }));
    this.host.prepareMember(
      stored,
      "integrator",
      undefined,
      warmTarget ? warmRepairFeedback(warmTarget, feedback) : feedback,
      undefined,
      warmTarget?.modelProfile,
    );
  }
  requiredChecks(run: TeamRun) {
    return run.establishChecks ? run.verification?.checks : run.handoff?.project.checks ?? this.host.config.projects.find(project => project.id === run.projectId)?.team?.checks;
  }
  verificationCommands(run: TeamRun) {
    const required = this.requiredChecks(run);
    if (!required?.length) return [];
    const configuredProject = run.handoff?.project ?? this.host.config.projects.find(project => project.id === run.projectId)?.team;
    const setup = run.establishChecks ? run.verification?.setup : configuredProject?.setup;
    const commands: { command: { command: string; args: string[] }; phase?: "setup" }[] = [];
    if (setup) commands.push({ command: setup, phase: "setup" });
    commands.push(...required.map(command => ({ command })));
    return commands;
  }
  enrich(stored: Stored, read: (signal: AbortSignal) => Promise<(() => void) | undefined>): void {
    if (!this.host.options?.events) return;
    if (this.enrichments >= ENRICH_LIMIT) { this.host.diag.warnEnrichSkip(); return; }
    this.enrichments += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    timer.unref();
    void (async () => {
      try {
        const emit = await read(controller.signal);
        if (!emit || this.host.closed || this.host.records.get(stored.run.id) !== stored) return;
        emit();
        this.host.flushOutbox(stored);
      } catch (error) { if (!isBenignEnrichError(error, controller.signal.aborted, this.host.closed)) this.host.diag.warnUnexpected("enrich", error); }
      finally { clearTimeout(timer); this.enrichments -= 1; }
    })();
  }
  async readTree(run: TeamRun, commit: string, signal: AbortSignal): Promise<string | undefined> {
    try {
      const result = await teamCommand({ command: "git", args: teamGitArgs(run.workspace, ["rev-parse", "--verify", `${commit}^{tree}`]) }, run.workspace, signal, 30000, this.host.config.teams?.commandPrefix);
      const tree = result.exitCode === 0 && !result.interrupted ? result.stdout.trim() : "";
      return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree) ? tree : undefined;
    } catch (error) { if (!isBenignEnrichError(error, signal.aborted, this.host.closed)) this.host.diag.warnUnexpected("read-tree", error); return undefined; }
  }
  check(stored: Stored) {
    const run = stored.run, revision = run.revision, head = run.headCommit!, identity: CheckIdentity = { revision, round: run.round, head };
    const required = this.requiredChecks(run);
    if (!required?.length) throw new TeamError(409, "verification-required", "Required verification commands have not been established; the team cannot be ready for review.");
    const commands = this.verificationCommands(run).map((entry, index) => ({ ...entry, context: index === 0 && entry.phase === "setup" ? "setup" as const : "verification" as const }));
    run.status = "verifying";
    const sprites = this.host.options?.sprites;
    const onSprite = sprites && spriteChecksEnabled(sprites.config, run) ? sprites : undefined;
    assertRelayPlacement(stored, this.host.config, onSprite, this.host.relayPermissions);
    this.host.operation(stored, "check", async (signal): Promise<CheckBatch> => {
      if (onSprite) {
        const configured = run.handoff?.project ?? this.host.config.projects.find(project => project.id === run.projectId)?.team;
        return runSpriteChecks({ host: this.host, stored, identity, sprites: onSprite, commands, imageSetup: spriteImageSetup(onSprite, run, configured), signal });
      }
      const prefix = this.host.config.teams?.commandPrefix;
      this.host.assertRunPath(stored, run.workspace);
      await assertMemberReadOnly(run.workspace, head, prefix, signal, "integration");
      const verification = await prepareVerificationWorkspace(run.workspace, randomUUID(), head, prefix, signal);
      this.host.assertRunPath(stored, verification.workspace);
      if (verification.baseCommit !== head) throw new TeamError(409, "verification-head-mismatch", "The verification workspace did not start from the recorded integration commit.");
      await this.host.enqueue(stored.run.id, () => {
        if (this.host.closed || stored.pending?.kind !== "check" || stored.pending.revision !== revision) return;
        const root = stored.root ?? this.host.config.teams?.workspaceDir ?? dirname(run.workspace);
        const verificationPath = relative(root, verification.workspace).slice(0, 256);
        this.host.event(stored, `Configured checks are running in a disposable verification workspace: ${verificationPath}.`);
        this.host.save(stored);
      });
      const results = await runCheckCommands(this.host, stored, identity, signal, commands, {
        run: async (entry, timeoutMs, onOutput) => {
          const result = await teamOperationCommand(entry.command, verification.workspace, signal, timeoutMs, prefix, undefined, onOutput);
          return {
            status: result.interrupted ? "interrupted" : result.exitCode === 0 ? "passed" : "failed", exitCode: result.exitCode, output: result.output,
            settle: async () => {
              await this.host.noteLeftover(stored, result);
              if (!signal.aborted) await assertMemberReadOnly(verification.workspace, head, prefix, signal, entry.context);
            },
          };
        },
      });
      if (!this.host.closed && !signal.aborted) await assertMemberReadOnly(run.workspace, head, prefix, signal, "integration");
      return { results };
    }, ({ results, spriteFailed }) => {
      if (results.length) {
        const first = results[0]!;
        this.host.emitWith(stored, "check.finished", [revision, first.round ?? 0, first.startedAt ?? ""], { revision }, () => ({
          round: first.round, headCommit: head, expected: commands.length,
          passed: results.length === commands.length && results.every(result => result.status === "passed"),
          commands: results.map(result => ({ phase: result.phase ?? "verification", status: result.status, exitCode: result.exitCode ?? null })),
        }));
      }
      if (revision !== run.revision || stored.halt || run.status === "paused" || run.status === "cancelled") return;
      const checkTracer = this.host.options?.tracer ?? NOOP_TRACER, checkRound = run.round;
      if (results.length === commands.length && results.every(result => result.status === "passed")) {
        stored.checkHead = head; this.host.event(stored, "All configured verification commands passed against the integrated commit."); run.status = "reviewing";
        if (checkTracer.enabled) return () => { if (checkTracer.enabled) checkTracer.record("git-delivery", run.id, "git.check", { head, revision, round: checkRound, passed: true }); };
      } else if (spriteFailed) {
        this.host.block(stored, new TeamError(409, "check-sprite-failed", checkSpriteFailedReason));
        if (checkTracer.enabled) return () => { if (checkTracer.enabled) checkTracer.record("git-delivery", run.id, "git.check", { head, revision, round: checkRound, passed: false }); };
      } else if (results.some(result => result.status === "interrupted")) {
        this.host.block(stored, new TeamError(409, "check-timeout", checkTimeoutReason));
        if (checkTracer.enabled) return () => { if (checkTracer.enabled) checkTracer.record("git-delivery", run.id, "git.check", { head, revision, round: checkRound, passed: false }); };
      } else {
        const repeated = results.find(result => result.status === "failed" && result.phase !== "setup" && run.checks.some(prior => prior !== result &&
          prior.status === "failed" && prior.revision === revision && prior.round !== undefined && prior.round < run.round &&
          prior.headCommit === head && (prior.phase ?? "verification") === (result.phase ?? "verification") &&
          prior.command.command === result.command.command && JSON.stringify(prior.command.args) === JSON.stringify(result.command.args)));
        if (repeated) this.host.block(stored, new TeamError(409, "repeated-check-failure", repeatedCheckFailureReason));
        else this.repair(stored, run.relayApplied ? "Required verification failed. Inspect the command statuses and fix the implementation within the assigned scope. Preserve all required checks." : checkFeedback(results), "check");
        if (checkTracer.enabled) return () => { if (checkTracer.enabled) checkTracer.record("git-delivery", run.id, "git.check", { head, revision, round: checkRound, passed: false }); };
      }
    });
  }
}
