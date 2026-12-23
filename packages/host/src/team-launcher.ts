import { runnerDirectory, SpriteConnectorHeld } from "./sprites/launch-guest.js";
import { SPRITE_WORK } from "./sprites/launch-spec.js";
import { SPRITE_MEMBER_PROVIDERS, SPRITE_SCRATCH } from "./sprites/member-types.js";
import { memberSeed, memberSources, type SpriteWorkerPlan } from "./sprites/member-source.js";
import { migrateSpriteScratch } from "./sprites/member-work.js";
import { memberSpec, spritePlacement, spritePlan, type SpritePlan } from "./sprites/member-spec.js";
import type { GoldenResult } from "./sprites/golden.js";
import type { LaunchResult } from "./sprites/launch-operation.js";
import type { LaunchOwner } from "./sprites/launch-store.js";
import { admissionSessions } from "./sprites/member-liveness.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { TeamLaunchScope, WorkerState } from "./types.js";
import { TeamStopRefused, type Manager } from "./manager.js";
import type { WorkerError } from "./ipc.js";
import { PROVIDER_NAMES, recoveryTurnEnd, type AttentionState, type SignalData } from "@infinite/attention";
import { activeStageForRole, clearStopRefusedReason, STOP_REFUSED_REASON, type LivePromptRef, type StallRecoveryDecision, type StopRefusalBackoff } from "./stall-recovery.js";
import { SESSION_SLOT_REASON } from "./team-wait-reasons.js";
import { autoPinned, decisionAnswerLabel, memberLimit, hostProfilesFor, recordedTeamReportEnvelopeSchema, resolveLimitFallback, selectLineupRoleProfile, switchFallback, type TeamCommand, type TeamMember, type TeamModelProfile, type TeamPermissionRecoveryView, type TeamRun, type TeamScout, type TeamTask } from "./team-types.js";
import { memberConfiguration, type MemberConfiguration } from "./config-identity.js";
import { appendBuiltPrompt, appendStoredMemberPrompt, assertPromptWithinLimit, attachMemberScratchPrompt, builtPromptForMember, commitMemberPromptStore, deliveryPromptStale, getMemberPromptSections, pullRequestBranch, refreshBuiltPrompt, refreshMemberPromptForLaunch, setMemberPromptSections, setStoredMemberPrompt, takeMemberPromptStore, TEAM_CONTEXT_PATH, TEAM_PROMPT_LIMIT_BYTES, teamContext, teamDeliveryBranch, teamPromptSpec, type BuiltPrompt, type MemberPromptSectionStore, type TeamPromptSection } from "./team-prompts.js";
import { memberCodeModeExpected } from "./launch.js";
import { workLaunch } from "./fuse/rules.js";
import type { FuseAdmission, FuseCheck, FuseGate } from "./fuse/types.js";
import { canonicalJson } from "./evidence/crypto.js";
import { memberEntryEnvelopeSchema, memberEntryId, postAllowed } from "./evidence/member-entry.js";
import { entryToolsFor } from "./entry-roles.js";
import type { RoutingRecorder } from "./routing-recorder.js";
import { assertTaskProfiles, fallbackProfile, routingComponent } from "./routing-rules.js";
import type { EntryIngestQueue } from "./team-entry-ingest.js";
import { appendRunEvent as runEvent, eventsAppendedBy, profileIdentity, removeRunEvents, type MemberStopDetail, type MemberStopReason, type ReplacementCause, type RunEvent } from "./run-events.js";
import { switchesMember, type LimitObservation, type ProviderLimits } from "./provider-limits.js";
import type { LinearService } from "./linear.js";
import { projectGithubRepository, sessionGithubScope } from "./github-grants.js";
import type { RepositoryGraphResult } from "./repository-graphs.js";
import { CommandStopUnconfirmed, TeamError, assertMemberReadOnly, assertMemberScope, memberContextPath, prepareMemberScratch, prepareMemberWorkspace, removeMemberWorkspace, teamOperationCommand, writeTeamContext, type CommandResult } from "./team-workspace.js";
import { hostProcesses, type ProcessIdentity, type ProcessWitness } from "./process-census.js";
import { isReadOnlyPinnedScoutProvider, isSharedReadWorkspace, prepareSharedReadWorkspace, sharedReadStagingPath } from "./scout-workspace.js";
import { LaunchHeldError } from "./host-load.js";
import { assignment, canReuseMemberPrompt, digest, permissionCoordinatorDecision, teamRunDirectory, timestamp, type TeamKernel } from "./team-kernel.js";
import { applyLaunchHoldReason, commitProviderLimitSwitch, evaluateLaunchAdmission, evaluateLaunchAdmissionAsync, isDeferredWorkerMember, limitFallbackEligibility, resolveLaunchHoldReason, resolveProviderLimitLaunch, retargetForFallback, roleRoutingOptions } from "./team-diagnostics.js";
import type { TeamReviewFeedback } from "./team-review-feedback.js";
import type { TeamIntent } from "./team-intent.js";
import { objectivePromptOf } from "./team-register.js";
import type { TeamReplay } from "./team-replay.js";
import { capacityCeiling } from "./team-planning.js";
import { automaticMergeReviewReason } from "./delivery-review.js";
import type { TeamVerdicts } from "./team-verdicts.js";
import { READ_POOL_LIMITS, type TeamReadPool } from "./team-read-pool.js";
import type { SearchPins } from "./team-search-pins.js";
import { cancelledSearchLaunch, challengerSlots, eligibleChallenger, primaryPlacementReady, searchPlacement, withdrawSearchLaunch } from "./team-search-placement.js";
import type { TeamSearchRuntime } from "./team-search-runtime.js";
import { assertTeamExecutionIdentity } from "./team-creator.js";
import type { StartInProject, Stored, TeamServiceOptions } from "./teams.js";
import { plannerMemoryForRun } from "./memory/planner-context.js";
import { assertRelayLaunch, relayStartGuard } from "./goal-relay-isolation.js";
import { relayPermissionPlan, type RelayPermissionHost } from "./goal-relay-authority.js";
import { relayImageSetupMatches, relayWorkspaceSetup, separableProjectContext } from "./goal-relay-placement.js";

export type LimitSwitch = LimitObservation & { at: string; seq: number };
const stopRefused = (error: unknown) => error instanceof TeamStopRefused ||
  (error instanceof Error && ["control-busy", "control-lost"].includes((error as WorkerError).code ?? ""));

async function checkReadWorkspace(member: TeamMember, prefix: TeamCommand | undefined, signal: AbortSignal, poolRead: boolean) {
  try { await assertMemberReadOnly(member.cwd, member.baseCommit, prefix, signal); }
  catch (error) {
    if (poolRead && error instanceof TeamError && error.code === "read-only-role-changed-files") return "The scout changed its read-only workspace.";
    throw error;
  }
}
const occupiesSlot = (member: TeamMember) =>
  (!isDeferredWorkerMember(member) && ["queued", "running", "unavailable"].includes(member.status)) ||
  (member.status === "reported" && !member.exitConfirmedAt);
export const holdsWorkerSlot = (member: TeamMember, revision: number) =>
  member.revision === revision && member.role === "implementer" && occupiesSlot(member);
export const holdsReadSlot = (member: TeamMember, revision: number) =>
  member.revision === revision && member.role === "scout" && occupiesSlot(member);
export const clock = (iso: string) => `${iso.slice(11, 16)} UTC`;
const configuredData = (data: MemberConfiguration) => ({
  configId: data.configId, provider: data.provider,
  ...(data.model == null ? {} : { model: data.model }), ...(data.effort == null ? {} : { effort: data.effort }),
  promptVersion: data.promptVersion, guidance: data.guidance, knowledge: data.knowledge, routing: data.routing, shape: data.shape,
});

export type LauncherHost = RelayPermissionHost & Pick<TeamKernel, "records" | "manager" | "config" | "save" | "event" | "operation" | "assertRunPath" | "assertBudget" | "block"> & {
  readonly options: TeamServiceOptions | undefined;
  readonly limits: Pick<ProviderLimits, "active" | "limited" | "history" | "observe">;
  readonly linear: Pick<LinearService, "updateTeam"> | undefined;
  readonly fuse: Pick<FuseGate, "check" | "admit" | "release"> | undefined;
  readonly router: Pick<RoutingRecorder, "applyStart" | "previewStart" | "routeScout" | "recordStart"> | undefined;
  readonly replays: Pick<TeamReplay, "end" | "setupFor" | "launchBlocked" | "judgeContext" | "trusted" | "header">;
  readonly intentChecks: Pick<TeamIntent, "screen" | "failed" | "context">;
  readonly verdicts: Pick<TeamVerdicts, "screen" | "failed" | "context">;
  readonly readPool: TeamReadPool;
  readonly searchRuntime: Pick<TeamSearchRuntime, "prepareSearchPins" | "admitTaskSearch" | "refuseChallengerLaunch" | "findOpenMemberSearch" | "dispatchEvent">;
  readonly reviewFeedback: Pick<TeamReviewFeedback, "ensureLegacyPullRequestBranch">;
  readonly entryQueue: Pick<EntryIngestQueue, "add">;
  readonly startInProject: StartInProject;
  readonly stopBackoff: Pick<StopRefusalBackoff, "clear" | "record" | "isActive">;
  assertDelivery(stored: Stored): void;
  currentDate(): Date;
  emitWith(stored: Stored, kind: string, keyParts: readonly (string | number)[], ids: { memberId?: string; taskId?: string; revision?: number }, build: () => Record<string, unknown>): void;
  enrich(stored: Stored, read: (signal: AbortSignal) => Promise<(() => void) | undefined>): void;
  evalStall(stored: Stored, member: TeamMember, attentionState: AttentionState, journalDrained: boolean, phase: "detect" | "replace", activePrompt?: LivePromptRef | null, controlHeld?: boolean, stopBackoffActive?: boolean): StallRecoveryDecision;
  fuseWait(stored: Stored, result: FuseCheck | FuseAdmission): boolean;
  hasLaunch(member: TeamMember): boolean;
  linkReplacement(stored: Stored, next: TeamMember, previous: TeamMember, cause: ReplacementCause): void;
  memberStopped(stored: Stored, member: TeamMember, reason: MemberStopReason, detail?: MemberStopDetail): boolean;
  noteLeftover(stored: Stored, result: CommandResult): Promise<void>;
  permissionRecoveryHistory(run: TeamRun): TeamPermissionRecoveryView[];
  prefixFor(run: TeamRun): TeamCommand | undefined;
  publicationGate(stored: Stored, role: TeamMember["role"]): boolean;
  publishHeadsEnabled(): boolean;
  stallWindowFor(member: TeamMember): number;
  stopped(member: TeamMember): Promise<WorkerState | undefined>;
};

type PreparedWorkspace = { cwd: string; pins?: SearchPins };
type PreparedChallenger = { member: TeamMember; promptDraft: MemberPromptSectionStore; workspace: PreparedWorkspace };
export type ChallengerLaunch = {
  task: TeamTask;
  baseCommit: string;
  signal: AbortSignal;
  eligible(): TeamModelProfile[];
  complete(members: TeamMember[]): void;
};
type LaunchMember = TeamMember & { spriteHold?: string };
type Route = { start?: Parameters<RoutingRecorder["recordStart"]>[0]; profile?: TeamModelProfile };
type Image = Extract<GoldenResult, { status: "ready" }>;

function spriteOwner(member: TeamMember): LaunchOwner {
  return { kind: "team-member", runId: member.runId, memberId: member.memberId };
}

function predecessor(run: TeamRun, member: TeamMember) {
  const index = run.members.indexOf(member);
  if (index < 1) return;
  return run.members.slice(0, index).reverse().find(other => other.cwd === member.cwd && other.revision === member.revision &&
    other.role === member.role && other.taskId === member.taskId && other.baseCommit === member.baseCommit);
}

function spriteLaunchFailure(error: unknown): never {
  if (error instanceof TeamError || error instanceof LaunchHeldError) throw error;
  const detail = error instanceof Error ? error.message.slice(0, 300) : "unknown error";
  throw new TeamError(409, "sprite-launch-failed", `The member's Sprite could not launch: ${detail}`);
}
export class TeamLauncher {
  private readonly startingReaders = new Set<string>();
  private readonly startingWorkers = new Set<string>();
  private readonly launchStarts = new Map<string, () => void>();
  constructor(private readonly host: LauncherHost) {
    queueMicrotask(() => this.host.options?.sprites?.bindMembers({ ...memberSources(this.host), beforeStart: relayStartGuard(this.host) }));
  }
  private permissionHistory(run: TeamRun) {
    return run.relayApplied ? [] : this.host.permissionRecoveryHistory(run);
  }
  private roleMemory(run: TeamRun, role: TeamMember["role"]) {
    return !run.relayApplied && role === "project-manager" ? plannerMemoryForRun(this.host.options?.memory, run) : undefined;
  }
  holdAutomaticMerge(stored: Stored, queued?: TeamMember): boolean {
    const { run } = stored;
    if (run.delivery?.mode !== "merge") return false;
    const reason = automaticMergeReviewReason({ run: { headCommit: run.headCommit, revision: run.revision, round: run.round, review: run.review, checkHead: stored.checkHead },
      lineage: stored.deliveryReviewLineage, approval: stored.deliveryReviewApproval, members: run.members });
    if (!reason) return false;
    if (stored.deliveryAttempt) throw new TeamError(409, "delivery-reconciliation-required", "An earlier delivery attempt requires reconciliation before any new merge attempt.");
    if (queued) { queued.status = "stopped"; queued.stoppedReason = reason; }
    run.status = "ready-for-review"; run.reason = reason;
    if (run.recovery) run.recovery.status = "complete";
    this.host.event(stored, "Ready for human review. Automatic merge requires an exact-head approval from a known model family independent of every contributing family.");
    this.host.save(stored); return true;
  }
  memberProfile(run: TeamRun, role: TeamMember["role"], task?: TeamTask | TeamScout): TeamModelProfile | undefined {
    if (!run.lineup) return undefined;
    if (role === "permission-coordinator") return this.reviewerProfile(run);
    if (role === "delivery") return run.lineup.coordinator;
    if (role === "integrator") return run.lineup.integrator;
    if (role === "project-manager" || role === "reviewer") {
      const { track, allowed, families, requireStrong } = roleRoutingOptions(run, role, this.host.records.get(run.id)?.deliveryReviewLineage);
      const profile = selectLineupRoleProfile(run.lineup, role === "project-manager" ? "coordinator" : "reviewer", track, families, requireStrong, allowed);
      if (!profile) throw new TeamError(409, "routing-no-eligible-profile", `No eligible ${role} profile in the configured lineup.`);
      return profile;
    }
    if (!task) throw new TeamError(409, "invalid-agent-profile", "An implementer requires an assigned task and allowed model profile.");
    assertTaskProfiles(run, [task], role === "scout" ? "scouts" : "plan");
    return role === "implementer" && autoPinned(run) ? fallbackProfile(run, task) : run.lineup.implementers.find(profile => profile.id === task.agentProfileId) ?? fallbackProfile(run, task);
  }
  reviewerProfile(run: TeamRun): TeamModelProfile | undefined {
    return run.lineup?.permissionReviewer ?? run.lineup?.coordinator;
  }
  newMember(run: TeamRun, role: TeamMember["role"], cwd: string, baseCommit: string, taskId?: string, promptInput?: string | BuiltPrompt, pinnedProfile?: TeamModelProfile, planMemberId?: string, assignedTask?: TeamScout | TeamTask): TeamMember {
    const memberId = randomUUID();
    const task = assignedTask ?? (role === "scout"
      ? (taskId ? this.host.readPool.findScoutTask(this.host.records.get(run.id) ?? run, taskId) : undefined) ?? run.discovery?.tasks.find(task => task.id === taskId)
      : run.tasks.find(task => task.id === taskId));
    this.host.assertBudget(run, !(role === "scout" && task && "readOutput" in task));
    let carried: BuiltPrompt | undefined = typeof promptInput === "string" ? { prompt: promptInput } : promptInput;
    const { taskTrack, selected, limit, fallback, retargeted, switched, profile } = this.profileChoice(run, role, task, pinnedProfile, planMemberId, carried);
    if (switched) {
      runEvent(run, `${selected!.label} launched on ${fallback!.label}: ${PROVIDER_NAMES[limit!.provider]} is limited until ${clock(limit!.expiresAt)}`);
      carried = retargeted;
    }
    const modelProfile = profile ? structuredClone(profile) : undefined;
    const provider = modelProfile?.provider ?? run.provider;
    const configuredProject = this.host.config.projects.find(project => project.id === run.projectId)?.team;
    const permissionRecoveryHistory = this.permissionHistory(run), advisoryMemory = this.roleMemory(run, role);
    let built = carried === undefined ? teamPromptSpec(run, role, task, undefined, provider, modelProfile, configuredProject, permissionRecoveryHistory, this.host.publishHeadsEnabled(), advisoryMemory) : refreshBuiltPrompt(carried, { provider, profile: modelProfile, role, entryTools: entryToolsFor(run, role) });
    if (role !== "permission-coordinator" && Buffer.byteLength(built.prompt) > 80 * 1024)
      built = teamPromptSpec(run, role, task, carried?.prompt, provider, modelProfile, configuredProject, permissionRecoveryHistory, this.host.publishHeadsEnabled(), advisoryMemory);
    if (Buffer.byteLength(built.prompt) > 80 * 1024) throw new TeamError(409, "team-prompt-too-large", "The accumulated team requirements exceed the prompt limit. Start a new team with consolidated requirements.");
    setMemberPromptSections(this.host.records.get(run.id), memberId, built.promptSections, built.prompt);
    return { runId: run.id, memberId, revision: run.revision, role, ...(role === "project-manager" && !run.establishChecks && !run.verification ? { verificationRefused: true as const } : {}), ...(entryToolsFor(run, role) ? { entryTools: true as const } : {}), ...(hostProfilesFor(run, role, modelProfile?.id, taskTrack) ? { hostProfiles: true as const } : {}), provider, ...(modelProfile ? { modelProfile } : {}), ...(taskId ? { taskId } : {}), ...(limit && !switched ? { pendingLimit: true } : {}), sessionId: randomUUID(), title: `${role}: ${taskId ?? run.title}`.slice(0, 100), status: "queued", cwd, baseCommit, prompt: built.prompt, ...(carried?.prompt ? { contextFeedback: carried.prompt } : {}), cursor: 0, stopRequestId: randomUUID() };
  }
  private profileChoice(run: TeamRun, role: TeamMember["role"], task: TeamTask | TeamScout | undefined, pinnedProfile?: TeamModelProfile, planMemberId?: string, carried?: BuiltPrompt) {
    const taskTrack = role === "implementer" && task && "track" in task ? task.track : undefined;
    const selected = pinnedProfile ?? this.memberProfile(run, role, task);
    const now = this.host.currentDate(), limit = this.host.limits.active(now).find(item => item.provider === (selected?.provider ?? run.provider));
    const fallback = !run.replay && selected && limit && run.lineup ? resolveLimitFallback(run.lineup, selected.id, this.host.limits.limited(now), limitFallbackEligibility(run, role, planMemberId, taskTrack, this.host.records.get(run.id)?.deliveryReviewLineage)) : undefined;
    const retargetedRaw = fallback && carried !== undefined ? retargetForFallback(run, role, carried, selected?.id, fallback, undefined, taskTrack) : undefined;
    const retargeted = retargetedRaw !== undefined && Buffer.byteLength(retargetedRaw.prompt, "utf8") <= TEAM_PROMPT_LIMIT_BYTES ? retargetedRaw : undefined;
    const switched = Boolean(selected && limit && fallback && (carried === undefined || retargeted !== undefined));
    return { taskTrack, selected, limit, fallback, retargeted, switched, profile: switched ? fallback : selected };
  }
  readMemberJournal(stored: Stored, member: TeamMember, exited = false, singlePage = false) {
    const run = stored.run;
    const caps = member.role === "scout" ? this.host.readPool.memberCaps(stored, member.memberId) : undefined;
    const eventTypes = new Set(caps ? ["team-report", "signal", "team-entry"] : ["team-report", "signal"]);
    const deadline = caps && member.startedAt ? Date.parse(member.startedAt) + (caps.minutes + 2) * 60000 : Infinity;
    let page: ReturnType<Manager["events"]>, limit: LimitSwitch | undefined;
    do {
      page = this.host.manager.events(member.sessionId, member.cursor, 200, eventTypes);
      member.cursor = page.cursor;
      for (const event of page.events) {
        if (caps) {
          const progress = member.readProgress ??= { turns: 0, evidence: [] };
          if (Date.parse(event.at) > deadline || progress.turns >= caps.turns) continue;
          if (event.type === "team-entry") {
            const parsed = memberEntryEnvelopeSchema.safeParse(event.data);
            if (member.entryTools && parsed.success && parsed.data.op === "post" && parsed.data.entry.kind === "finding" &&
                parsed.data.runId === run.id && parsed.data.memberId === member.memberId && parsed.data.revision === member.revision &&
                postAllowed(member, parsed.data.entry) === "ok" && parsed.data.requestId === memberEntryId(member, parsed.data.entry)) {
              progress.entryId ??= parsed.data.requestId;
              progress.evidence.push(...parsed.data.entry.body.items.slice(0, 12 - progress.evidence.length));
            }
            continue;
          }
          if (event.type === "signal" && event.data.kind === "turn-end" &&
              (event.data.source === "protocol" || event.data.source === "hook" && event.data.provider === "claude") && !event.data.agent) progress.turns++;
        }
        if (event.type === "signal") {
          const data = event.data;
          if (switchesMember(data)) { if (!limit || (limit.confidence !== "corroborated" && data.confidence === "corroborated")) limit = { ...data, at: event.at, seq: event.seq }; }
          else if (recoveryTurnEnd(data as unknown as SignalData) || (data.kind === "notice" && data.type === "quota_auto_resume_fired")) limit = undefined;
          continue;
        }
        const parsed = recordedTeamReportEnvelopeSchema.safeParse(event.data);
        if (!parsed.success) continue;
        const envelope = parsed.data;
        if (envelope.runId !== run.id || envelope.memberId !== member.memberId || envelope.revision !== member.revision) continue;
        member.report = member.role === "intent-checker" ? this.host.intentChecks.screen(stored, member, envelope.report) : member.role === "evaluator" ? this.host.verdicts.screen(stored, member, envelope.report) : envelope.report; member.status = "reported"; member.reportedAt = timestamp(); member.stalledAt = undefined; member.spinnerOnlySince = undefined;
        if (member.stoppedReason?.startsWith("No activity for ")) member.stoppedReason = undefined;
        if (member.role !== "permission-coordinator") this.host.emitWith(stored, "member.reported", [member.memberId],
          { memberId: member.memberId, taskId: member.taskId, revision: member.revision }, () => ({ role: member.role, reportKind: envelope.report.kind }));
        break;
      }
    } while (!singlePage && !member.report && (exited || limit) && page.more);
    return { page, limit };
  }
  async stopCappedRead(stored: Stored, member: TeamMember): Promise<boolean> {
    const pool = this.host.readPool, caps = pool.memberCaps(stored, member.memberId);
    if (!caps || !member.startedAt || member.report) return false;
    const deadline = Date.parse(member.startedAt) + (caps.minutes + 2) * 60000;
    const now = this.host.currentDate().getTime();
    if (now < deadline && (member.readProgress?.turns ?? 0) < caps.turns) return false;
    const match = pool.findMemberStep(stored.run, member.memberId);
    if (!match) return false;
    if (this.host.stopBackoff.isActive(member.memberId, now)) return true;
    try { if (!await this.host.stopped(member)) return true; }
    catch (error) {
      if (stopRefused(error)) {
        this.host.stopBackoff.record(member.memberId, this.host.currentDate().getTime());
        stored.run.reason = STOP_REFUSED_REASON;
      }
      member.status = "unavailable"; this.host.save(stored); return true;
    }
    this.host.stopBackoff.clear(member.memberId);
    clearStopRefusedReason(stored.run, member);
    this.readMemberJournal(stored, member, true);
    if (member.report) { this.host.save(stored); return true; }
    const { evidence, entryId } = member.readProgress ?? { evidence: [] };
    const reason = "The scout reached its static effort cap.";
    member.stoppedReason = reason;
    assertTeamExecutionIdentity(this.host.config, stored.run, member.provider);
    this.host.operation(stored, "result", signal => checkReadWorkspace(member, this.host.prefixFor(stored.run), signal, true), violation => {
      if (!violation && entryId && evidence.length) {
        const settled = pool.settleStep(stored, match.request.id, match.step.id, "partial", entryId, match.step.list ? 0 : undefined, { summary: reason, evidence });
        if (!settled.ok) throw new TeamError(409, "invalid-discovery", settled.message);
      } else pool.failMemberStep(stored, member.memberId, violation ?? reason);
      this.host.event(stored, reason);
    }, member);
    return true;
  }
  private bindReadReplacement(stored: Stored, match: NonNullable<ReturnType<TeamReadPool["findMemberStep"]>>, prior: TeamMember, next: TeamMember) {
    const started = this.host.readPool.markStarted(stored, match.request.id, match.step.id, next.memberId);
    if (started.ok) return true;
    setMemberPromptSections(stored, next.memberId, undefined);
    this.host.readPool.failMemberStep(stored, prior.memberId, started.message);
    this.host.event(stored, `The replacement for ${prior.title} could not start. ${started.message}`);
    return false;
  }
  async replaceStalledMember(stored: Stored, member: TeamMember, attentionState: AttentionState = "working", activePrompt?: LivePromptRef | null) {
    if (stored.run.replay) return void this.host.replays.end(stored, "stalled");
    const run = stored.run, minutes = this.host.stallWindowFor(member) / 60000;
    const pre = this.host.evalStall(stored, member, attentionState, true, "detect", activePrompt);
    if (pre.action === "suppress-duplicate") { member.status = "stopped"; this.host.save(stored); return; }
    if (pre.action !== "initiate-stop") return;
    const earlierStop = Boolean(member.stalledAt);
    member.stalledAt ??= timestamp();
    member.stoppedReason ??= `No activity for ${minutes} minutes`;
    this.host.save(stored);
    let exited;
    try { exited = await this.host.stopped(member); if (!exited) { this.host.save(stored); return; } this.host.stopBackoff.clear(member.memberId); clearStopRefusedReason(run, member); }
    catch (error) {
      if (stopRefused(error) && !earlierStop) { member.stalledAt = undefined; if (member.stoppedReason?.startsWith("No activity for ")) member.stoppedReason = undefined; this.host.stopBackoff.record(member.memberId, this.host.currentDate().getTime()); }
      member.status = "unavailable"; run.reason = STOP_REFUSED_REASON; this.host.save(stored); return;
    }
    const { page, limit } = this.readMemberJournal(stored, member, true);
    if (member.report) { this.host.save(stored); return; }
    if (page.more || member.cursor < exited.seq) { member.status = "unavailable"; this.host.save(stored); return; }
    if (limit) { member.stalledAt = undefined; if (member.stoppedReason?.startsWith("No activity for ")) member.stoppedReason = undefined; await this.switchLimitedMember(stored, member, limit); return; }
    if (this.host.memberStopped(stored, member, "stall")) { this.host.save(stored); return; }
    if (this.host.intentChecks.failed(stored, member) || this.host.verdicts.failed(stored, member)) return;
    const poolMatch = member.role === "scout" ? this.host.readPool.findMemberStep(run, member.memberId) : undefined;
    let decision = this.host.evalStall(stored, member, attentionState, true, "replace", activePrompt);
    if (poolMatch && !run.stopReason && (decision.action === "replace" || (decision.action === "block" &&
        (decision.code === "team-attempt-limit" || decision.code === "member-stalled")))) {
      this.host.assertBudget(run);
      if ((decision.action === "block" && decision.code === "member-stalled") || !this.host.readPool.canRetry(stored, member.memberId)) {
        this.host.readPool.failMemberStep(stored, member.memberId, "The scout stalled and has no read attempt left.");
        this.host.save(stored); return;
      }
      decision = { action: "replace", editing: false };
    }
    if (decision.action === "block") { if (decision.code === "goal-deadline" && (run.goal || run.handoff)) run.stopReason = "deadline"; if (decision.code === "team-attempt-limit" && (run.goal || run.handoff)) run.stopReason = "member-limit"; return this.host.block(stored, new TeamError(409, decision.code, decision.message)); }
    if (decision.action !== "replace") { if (decision.action !== "wait") this.host.save(stored); return; }
    const task = member.role === "implementer" ? run.tasks.find(item => item.id === member.taskId && item.memberId === member.memberId) : undefined;
    const scout = member.role === "scout" ? (run.discovery?.tasks.find(item => item.id === member.taskId && item.memberId === member.memberId) ?? (member.taskId ? this.host.readPool.findScoutTask(stored, member.taskId) : undefined)) : undefined;
    const prefix = this.host.config.teams?.commandPrefix, editing = decision.editing, note = `The previous ${member.role} stalled with no activity for ${minutes} minutes before reporting. Its workspace was preserved. ${editing ? "Its partial edits are present in this working copy and have passed the host's path-scope check. Inspect them before continuing." : "Its working copy was checked unchanged; complete the same assignment."}`;
    assertTeamExecutionIdentity(this.host.config, run, member.provider);
    this.host.operation(stored, "result", async signal => editing ? assertMemberScope(member.cwd, member.baseCommit, task ? task.paths : run.goal?.allowedPaths, prefix, signal)
      : checkReadWorkspace(member, prefix, signal, Boolean(poolMatch)), violation => {
      if (violation) { this.host.readPool.failMemberStep(stored, member.memberId, violation); return; }
      if (run.members.some(item => item !== member && item.stalledSourceMemberId === member.memberId)) return;
      const reuse = canReuseMemberPrompt(run, member);
      const prompt = reuse ? appendBuiltPrompt(builtPromptForMember(stored, member), note) : undefined;
      const next = this.newMember(run, member.role, member.cwd, member.baseCommit, member.taskId, prompt, member.modelProfile);
      if (poolMatch && !this.bindReadReplacement(stored, poolMatch, member, next)) return;
      next.stalledSourceMemberId = member.memberId;
      next.contextFeedback = reuse ? [member.contextFeedback ?? member.prompt, note].filter(Boolean).join("\n\n") : "Inspect any existing changes in the working copy before continuing.";
      if (task) { task.memberId = next.memberId; task.status = "running"; }
      if (scout) scout.memberId = next.memberId;
      run.members.push(next); this.host.linkReplacement(stored, next, member, "stall");
      this.host.event(stored, `${member.title} stalled with no activity for ${minutes} minutes; its workspace was preserved and a replacement continues the assignment.`);
    }, poolMatch ? member : undefined);
  }
  async switchLimitedMember(stored: Stored, member: TeamMember, limit: LimitSwitch) {
    if (stored.run.replay) return void this.host.replays.end(stored, "void-limit", limit.resetsAt);
    const run = stored.run, provider = member.provider ?? run.provider, name = PROVIDER_NAMES[provider];
    const kind = limit.limit === "credits" ? "credit limit" : "usage limit", resets = limit.resetsAt ? clock(limit.resetsAt) : undefined;
    if (limit.confidence === "corroborated") this.host.limits.observe({ provider, limit: limit.limit, detectedAt: limit.at, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}), sessionId: member.sessionId, runId: run.id, confidence: "corroborated" });
    try { if (!await this.host.stopped(member)) { member.cursor = limit.seq - 1; this.host.save(stored); return; } this.host.stopBackoff.clear(member.memberId); clearStopRefusedReason(run, member); }
    catch { member.cursor = limit.seq - 1; member.status = "unavailable"; run.reason = STOP_REFUSED_REASON; this.host.save(stored); return; }
    member.stoppedReason = `${name} ${kind}${resets ? `, resets ${resets}` : ""}`;
    if (member.role === "permission-coordinator") {
      const decision = permissionCoordinatorDecision(run, member);
      if (decision && ["pending", "reviewing"].includes(decision.status)) {
        decision.status = "escalated";
        decision.reason = "The permission reviewer reached a provider limit; the request remains with the user.";
      }
      member.status = "waiting";
      member.report = undefined;
      this.host.event(stored, "The permission reviewer reached a provider limit; the request remains with the user.");
      this.host.save(stored);
      return;
    }
    if (this.host.memberStopped(stored, member, "limit")) { this.host.save(stored); return; }
    if (this.host.intentChecks.failed(stored, member) || this.host.verdicts.failed(stored, member)) return;
    if (member.role === "delivery" && stored.deliveryAttempt) {
      this.host.block(stored, new TeamError(409, "delivery-reconciliation-required", "The delivery provider stopped at a limit. Inspect the remote branch and PR before replacing a possibly completed publication.")); return;
    }
    const poolMatch = member.role === "scout" ? this.host.readPool.findMemberStep(run, member.memberId) : undefined;
    const task = member.role === "implementer" ? run.tasks.find(item => item.id === member.taskId && item.memberId === member.memberId) : undefined;
    const from = member.modelProfile, selected = from && run.lineup ? switchFallback(run.lineup, from.id, provider, this.host.limits.limited(this.host.currentDate()), limitFallbackEligibility(run, member.role, stored.intentCheck?.planMemberId, task?.track, stored.deliveryReviewLineage)) : undefined;
    const fallback = selected;
    if (poolMatch && (!fallback || !this.host.readPool.canRetry(stored, member.memberId))) {
      this.host.readPool.failMemberStep(stored, member.memberId, member.stoppedReason);
      this.host.save(stored); return;
    }
    if (!from || !fallback) {
      this.host.block(stored, new TeamError(409, "provider-limit", `${name} ${kind} reached at ${clock(limit.at)}${resets ? `, resets ${resets}` : ""}; no fallback profile is configured for ${from?.id ?? provider}.`));
      return;
    }
    if (member.role === "implementer" && !task) throw new TeamError(409, "invalid-task", "The implementer has no current task assignment.");
    const scout = member.role === "scout" ? (run.discovery?.tasks.find(item => item.id === member.taskId && item.memberId === member.memberId) ?? (member.taskId ? this.host.readPool.findScoutTask(stored, member.taskId) : undefined)) : undefined;
    const prefix = this.host.config.teams?.commandPrefix, editing = member.role === "implementer" || member.role === "integrator";
    const consumedCursor = member.cursor;
    if (poolMatch) member.cursor = limit.seq - 1;
    const note = editing ? `The previous ${member.role} stopped at a ${name} ${kind}. Its partial edits are present in this working copy and have passed the host's path-scope check. Inspect them before continuing.`
      : `The previous ${member.role} stopped at a ${name} ${kind} before reporting. Its working copy was checked unchanged; complete the same assignment.`;
    assertTeamExecutionIdentity(this.host.config, run, fallback.provider);
    this.host.operation(stored, "result", async signal => editing ? assertMemberScope(member.cwd, member.baseCommit, task ? task.paths : run.goal?.allowedPaths, prefix, signal)
      : checkReadWorkspace(member, prefix, signal, Boolean(poolMatch)), violation => {
      if (poolMatch) member.cursor = consumedCursor;
      if (violation) { this.host.readPool.failMemberStep(stored, member.memberId, violation); return; }
      const configuredProject = this.host.config.projects.find(project => project.id === run.projectId)?.team;
      const carried = canReuseMemberPrompt(run, member)
        ? retargetForFallback(run, member.role, builtPromptForMember(stored, member), from.id, fallback, member.hostProfiles === true, task?.track) ?? appendBuiltPrompt(teamPromptSpec(run, member.role, task ?? scout, undefined, fallback.provider, fallback, configuredProject, this.permissionHistory(run), this.host.publishHeadsEnabled()), run.decisions.filter(decision => decision.answer && run.members.some(prior => prior.memberId === decision.memberId && prior.role === member.role && prior.taskId === member.taskId && prior.revision === member.revision)).map(decision => `${decisionAnswerLabel(decision)} answered: ${decision.answer}`))
        : undefined;
      const next = this.newMember(run, member.role, member.cwd, member.baseCommit, member.taskId, carried && appendBuiltPrompt(carried, note), fallback);
      if (poolMatch && !this.bindReadReplacement(stored, poolMatch, member, next)) return;
      next.contextFeedback = carried ? [member.contextFeedback ?? member.prompt, note].filter(Boolean).join("\n\n") : "Inspect any existing changes in the working copy before continuing.";
      if (task) {
        (task.limitSwitches ??= []).push({ fromProfileId: from.id, toProfileId: fallback.id, reason: limit.message, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}), memberId: member.memberId, at: timestamp() });
        task.memberId = next.memberId; task.status = "running";
      }
      if (scout) scout.memberId = next.memberId;
      if (member.role === "permission-coordinator") {
        const decision = run.permissionDecisions?.find(item => item.coordinatorMemberId === member.memberId);
        if (decision && decision.status === "reviewing") decision.coordinatorMemberId = next.memberId;
      }
      run.members.push(next);
      this.host.linkReplacement(stored, next, member, "limit");
      this.host.emitWith(stored, "task.limit-switched", [member.memberId], { memberId: member.memberId, taskId: member.taskId, revision: member.revision }, () => ({
        role: member.role, fromProfileId: from.id, toProfileId: fallback.id,
      }));
      this.host.event(stored, `${from.label} hit a ${name} ${kind}${resets ? ` (resets ${resets})` : ""}; ${task?.title ?? member.title} continues on ${fallback.label}${editing ? " with partial work preserved" : ""}.`);
    }, poolMatch ? member : undefined);
  }
  private preparesOnSpriteForRole(stored: Stored, role: TeamMember["role"], member: Pick<TeamMember, "provider" | "modelProfile">): boolean {
    const sprites = this.host.options?.sprites;
    return Boolean(sprites && !stored.run.replay && spritePlacement(sprites.config, sprites.agy?.ready() === true, stored.run, { role, provider: member.provider ?? stored.run.provider }));
  }
  prepareMember(stored: Stored, role: TeamMember["role"], task?: TeamTask | TeamScout, feedback?: string, onPrepared?: (member: TeamMember) => void, prebuilt?: { prompt: string; promptSections?: TeamPromptSection[]; profile: TeamModelProfile }, onFailed?: () => void, pinnedProfile?: TeamModelProfile) {
    assertTeamExecutionIdentity(this.host.config, stored.run, prebuilt?.profile.provider ?? pinnedProfile?.provider);
    if (this.host.publicationGate(stored, role)) return;
    const run = stored.run, { member, promptDraft } = this.draftMember(stored, role, task, this.routing(stored, role, task, prebuilt?.profile ?? pinnedProfile), prebuilt);
    const continuationHead = role === "project-manager" && stored.continuationHead?.revision === run.revision
      ? structuredClone(stored.continuationHead) : undefined;
    if (feedback) {
      member.contextFeedback = feedback;
      setStoredMemberPrompt(promptDraft, member, teamPromptSpec(run, role, task, feedback, member.provider ?? run.provider, member.modelProfile,
        this.host.config.projects.find(project => project.id === run.projectId)?.team, this.permissionHistory(run), this.host.publishHeadsEnabled(), this.roleMemory(run, role)));
    }
    if (role !== "permission-coordinator" && !(role === "scout" && run.decisions.some(decision => decision.revision === run.revision && !decision.answer))) run.status = activeStageForRole(role);
    const shareReadBase = role === "scout" && !run.replay && isReadOnlyPinnedScoutProvider(member.provider ?? run.provider) && !this.preparesOnSpriteForRole(stored, role, member);
    const isolatedCwd = join(run.workspace, "..", "members", member.memberId);
    const plannedCwd = shareReadBase ? sharedReadStagingPath(run.workspace, member.memberId) : isolatedCwd;
    const preparingRead = role === "scout" && task && "readOutput" in task && task.readOutput;
    const readSource = preparingRead ? run.members.filter(prior => prior.role === "scout" && prior.revision === run.revision && prior.taskId === task?.id).at(-1)
      ?? { ...member, cwd: plannedCwd } : undefined;
    let failure: string | undefined;
    this.host.operation(stored, "member", async signal => {
      if (readSource && task && stored.pending) {
        stored.pending.readClone = { memberId: member.memberId, taskId: task.id, directory: plannedCwd };
        this.host.save(stored);
      }
      this.host.assertRunPath(stored, run.workspace);
      if (continuationHead) await assertMemberReadOnly(run.workspace, continuationHead.headCommit, this.host.config.teams?.commandPrefix, signal, "integration");
      const prefix = this.host.config.teams?.commandPrefix;
      let cwd: string;
      try {
        if (shareReadBase) {
          const shared = await prepareSharedReadWorkspace(run.workspace, member.baseCommit, prefix, signal, member.memberId);
          if (!shared && stored.pending?.readClone) {
            stored.pending.readClone.directory = isolatedCwd;
            this.host.save(stored);
          }
          cwd = shared ?? await prepareMemberWorkspace(run.workspace, member.memberId, member.baseCommit, prefix, signal, { readOnly: true });
        } else {
          cwd = run.replay ? run.workspace : await prepareMemberWorkspace(run.workspace, member.memberId, member.baseCommit, prefix, signal, { readOnly: !["implementer", "integrator", "delivery"].includes(role) });
        }
      }
      catch (error) { if (!onFailed || signal.aborted || (error instanceof TeamError && error.code === "team-root-unsafe")) throw error; failure = error instanceof TeamError ? error.code : "workspace-operation-failed"; return undefined; }
      this.host.assertRunPath(stored, cwd);
      if (continuationHead) await assertMemberReadOnly(run.workspace, continuationHead.headCommit, this.host.config.teams?.commandPrefix, signal, "integration");
      return this.finishMemberWorkspace(stored, member, role, cwd, signal, promptDraft, task);
    }, prepared => {
      if (prepared === undefined) { this.host.event(stored, `${member.title}'s working copy could not be prepared (${failure}). The run goes on without it.`); onFailed?.(); return; }
      if (continuationHead && stored.continuationHead?.revision === continuationHead.revision && stored.continuationHead.headCommit === continuationHead.headCommit)
        delete stored.continuationHead;
      this.commitMember(stored, member, promptDraft, prepared, task, onPrepared);
    }, readSource);
  }
  private routing(stored: Stored, role: TeamMember["role"], task?: TeamTask | TeamScout, pinnedProfile?: TeamModelProfile): Route {
    const run = stored.run, routed = task && run.routing && this.host.router && (role === "implementer" || role === "scout") ? this.routerInput(run) : undefined;
    const start = routed && role === "implementer" ? { ...routed, run, task: task as TeamTask } : undefined, scout = routed && role === "scout" ? { run, scout: task as TeamScout, limited: routed.limited, featureMap: routed.featureMap } : undefined;
    return { start, profile: pinnedProfile ?? (start && autoPinned(run) ? this.host.router!.applyStart(start) : scout ? this.host.router!.routeScout(scout) : undefined) };
  }
  private draftMember(stored: Stored, role: TeamMember["role"], task: TeamTask | TeamScout | undefined, route: Route, prebuilt?: BuiltPrompt, baseCommit = stored.run.headCommit!) {
    const run = stored.run, member = this.newMember(run, role, "", baseCommit, task?.id, prebuilt, route.profile, stored.intentCheck?.planMemberId, task), promptDraft = takeMemberPromptStore(stored, member);
    assertTeamExecutionIdentity(this.host.config, run, member.provider);
    if (role === "project-manager" && run.goal?.record) member.goalCriteriaPlan = { objectiveVersion: run.goal.record.version };
    if (route.start) this.host.router!.recordStart(route.start);
    return { member, promptDraft };
  }
  private queuePreparedMember(stored: Stored, member: TeamMember, promptDraft: MemberPromptSectionStore, cwd: string) {
    member.cwd = cwd; stored.run.members.push(member); commitMemberPromptStore(stored, promptDraft, member);
  }
  private commitMember(stored: Stored, member: TeamMember, promptDraft: MemberPromptSectionStore, { cwd, pins }: PreparedWorkspace, task?: TeamTask | TeamScout, onPrepared?: (member: TeamMember) => void) {
    this.queuePreparedMember(stored, member, promptDraft, cwd);
    if (task) { task.status = "running"; task.memberId = member.memberId; }
    onPrepared?.(member);
    if (member.role === "implementer" && task && primaryPlacementReady(this.host, stored.run, member))
      this.host.searchRuntime.admitTaskSearch(stored, member, task as TeamTask, { pins });
    this.host.event(stored, isSharedReadWorkspace(stored.run.workspace, cwd) ? `${member.title} queued in a shared read-only checkout.` : `${member.title} queued in an isolated working copy.`);
  }
  private async finishMemberWorkspace(stored: Stored, member: TeamMember, role: TeamMember["role"], cwd: string, signal: AbortSignal, promptDraft: MemberPromptSectionStore, task?: TeamTask | TeamScout, challengerOperation?: AbortSignal): Promise<PreparedWorkspace> {
    const run = stored.run;
    const pins = role === "implementer" && task && run.goal?.record
      ? await this.host.searchRuntime.prepareSearchPins(stored, member, task as TeamTask, this.host.config.teams?.commandPrefix, signal) : undefined;
    const setup = role === "permission-coordinator" || role === "scout" || role === "intent-checker" || role === "evaluator" || role === "judge" ? undefined : run.establishChecks
      ? role === "reviewer" ? run.verification?.setup : undefined
      : this.host.config.projects.find(project => project.id === run.projectId)!.team!.setup;
    if (setup && run.relayApplied) await relayWorkspaceSetup(this.host, stored, cwd, member.baseCommit, setup, signal);
    else if (setup) {
      if (challengerOperation && signal.aborted) return { cwd, pins };
      const setupCommand = this.host.replays.setupFor(run, this.host.config.teams?.commandPrefix);
      const setupSignal = setupCommand.prefix && challengerOperation ? challengerOperation : signal;
      const result = await teamOperationCommand(setup, cwd, setupSignal, 600000, setupCommand.prefix, setupCommand.input);
      await this.host.noteLeftover(stored, result);
      if (result.exitCode !== 0 || result.interrupted) throw new TeamError(409, "team-setup-failed", "A member's configured setup command failed. Its isolated workspace was preserved.");
      await assertMemberReadOnly(cwd, member.baseCommit, this.host.prefixFor(run), setupSignal, "setup");
    }
    if (challengerOperation && signal.aborted) return { cwd, pins };
    if (role !== "permission-coordinator" && this.host.options?.graphs && !run.replay && !run.relayApplied) {
      let graph: RepositoryGraphResult;
      try {
        graph = await this.host.options.graphs.refresh(run.projectId, cwd, member.baseCommit, `run-${run.id}`, signal);
      } catch (error) {
        graph = { status: "failed", requestedHead: member.baseCommit, reason: error instanceof Error ? error.message.slice(0, 300) : "Graph refresh unavailable." };
      }
      const ready = ["ready", "unchanged"].includes(graph.status) && graph.head === member.baseCommit && graph.graphPath;
      appendStoredMemberPrompt(promptDraft, member, ready
        ? `Repository graph checkpoint: available at ${graph.graphPath} for exact checkout head ${member.baseCommit}. This code-only Graphify artifact is advisory; verify relevant claims against source files. Do not treat it as approval or permission.`
        : `Repository graph checkpoint: unavailable for exact checkout head ${member.baseCommit}${graph.reason ? ` (${graph.reason})` : graph.head ? `; last successful artifact is for a different head and must be treated as stale` : ""}. Search the checkout source directly. Graph refresh status is advisory and does not affect permissions or approval.`);
    }
    return { cwd, pins };
  }
  private async prepareImplementerWorkspace(stored: Stored, member: TeamMember, promptDraft: MemberPromptSectionStore, signal: AbortSignal, task?: TeamTask, challengerOperation?: AbortSignal) {
    const cwd = await prepareMemberWorkspace(stored.run.workspace, member.memberId, member.baseCommit, this.host.config.teams?.commandPrefix, signal, { readOnly: false });
    this.host.assertRunPath(stored, cwd);
    return this.finishMemberWorkspace(stored, member, "implementer", cwd, signal, promptDraft, task, challengerOperation);
  }
  private discardChallengerDrafts(stored: Stored, unused: PreparedChallenger[], workspace: string, prefix: TeamCommand | undefined,
    witness?: ProcessWitness, earlier?: ProcessIdentity[]) {
    const { run } = stored;
    const current = () => this.host.records.get(run.id) === stored && stored.run === run && run.workspace === workspace &&
      !stored.halt && !stored.leftover && isDeepStrictEqual(prefix, this.host.prefixFor(run));
    if (!unused.length || !witness || stored.pending || !current()) return;
    const processes = this.host.options?.processes ?? hostProcesses;
    this.host.operation(stored, "member", async signal => {
      for (const { member, workspace: { cwd } } of unused) {
        if (signal.aborted || !current() || cwd !== join(workspace, "..", "members", member.memberId)) return false;
        try {
          this.host.assertRunPath(stored, cwd);
          const census = await processes.census(witness, cwd, prefix, earlier);
          if (!census.ok || census.findings.length || signal.aborted || !current() || run.members.some(item => item.cwd === cwd)) return false;
          this.host.assertRunPath(stored, cwd);
          await removeMemberWorkspace(teamRunDirectory(workspace), cwd, prefix, signal, stored.root ?? this.host.config.teams?.workspaceDir);
        } catch (error) {
          if (error instanceof CommandStopUnconfirmed || error instanceof TeamError && error.code === "team-root-unsafe") throw error;
          return false;
        }
      }
      return true;
    }, removed => {
      if (!removed) this.host.event(stored, "The host could not safely remove an unused challenger workspace.");
    });
  }
  prepareChallengers(stored: Stored, launch: ChallengerLaunch) {
    const { run } = stored;
    const eligible = () => {
      if (launch.signal.aborted || this.host.records.get(run.id) !== stored || stored.halt || stored.leftover || run.replay || this.host.manager.hostLoad.held() ||
          this.host.publicationGate(stored, "implementer") ||
          this.host.fuse && this.host.fuse.check({ projectId: run.projectId, role: "implementer" }).state !== "closed") return [];
      return launch.eligible().filter(profile => eligibleChallenger(this.host, run, profile));
    };
    const profiles = eligible();
    if (!profiles.length) return launch.complete([]);
    assertTeamExecutionIdentity(this.host.config, run);
    const workspace = run.workspace, prefix = structuredClone(this.host.prefixFor(run));
    const drafts = profiles.map(profile => this.draftMember(stored, "implementer", launch.task, { profile }, undefined, launch.baseCommit));
    let failed = false;
    this.host.operation(stored, "member", async operationSignal => {
      const signal = AbortSignal.any([operationSignal, launch.signal]);
      const prepared: PreparedChallenger[] = [];
      this.host.assertRunPath(stored, run.workspace);
      const processes = this.host.options?.processes ?? hostProcesses;
      const earlier = await processes.table().then(table => table.rows.map(({ pid, start }) => ({ pid, start }))).catch(() => undefined);
      for (const { member, promptDraft } of drafts) {
        if (signal.aborted) break;
        if (member.pendingLimit || !eligible().some(profile => isDeepStrictEqual(profile, member.modelProfile))) continue;
        try {
          const workspace = await this.prepareImplementerWorkspace(stored, member, promptDraft, signal, undefined, operationSignal);
          prepared.push({ member, promptDraft, workspace });
        } catch (error) {
          if (error instanceof CommandStopUnconfirmed || error instanceof TeamError && error.code === "team-root-unsafe") throw error;
          if (!signal.aborted) failed = true;
        }
      }
      const rows = signal.aborted || !prepared.length ? undefined : await this.host.manager.list({ admission: true }).catch(() => undefined);
      const slots = rows ? challengerSlots(this.host, run, rows) : 0;
      return { prepared, slots, operationSignal, witness: stored.pending?.witness, earlier };
    }, ({ prepared, slots, operationSignal, witness, earlier }) => {
      if (failed) this.host.event(stored, "The host could not prepare an additional working copy.");
      const allowed = operationSignal.aborted ? [] : eligible();
      const ready = prepared.slice(0, slots).filter(({ member }) => allowed.some(profile => isDeepStrictEqual(profile, member.modelProfile)));
      for (const { workspace } of ready) this.host.assertRunPath(stored, workspace.cwd);
      for (const { member, promptDraft, workspace } of ready) this.queuePreparedMember(stored, member, promptDraft, workspace.cwd);
      launch.complete(ready.map(({ member }) => member));
      if (!operationSignal.aborted) this.discardChallengerDrafts(stored, prepared.filter(item => !ready.includes(item)), workspace, prefix, witness, earlier);
    });
  }
  private preparesOnSprite(stored: Stored, sprites: NonNullable<TeamServiceOptions["sprites"]>, task: TeamTask): boolean {
    const { run } = stored;
    try {
      const preview = autoPinned(run) ? this.host.router?.previewStart({ ...this.routerInput(run), run, task }) : undefined;
      return spritePlacement(sprites.config, sprites.agy?.ready() === true, run, { role: "implementer", provider: this.profileChoice(run, "implementer", task, preview, stored.intentCheck?.planMemberId).profile?.provider ?? run.provider });
    } catch (error) {
      if (error instanceof TeamError) return false;
      throw error;
    }
  }
  prepareImplementers(stored: Stored, ready: TeamTask[], slots: number): void {
    const run = stored.run, sprites = this.host.options?.sprites, room = Math.min(slots, memberLimit(run) - run.members.length), batch: TeamTask[] = [];
    if (sprites && !run.replay && room > 1 && ready.length > 1 && SPRITE_MEMBER_PROVIDERS.some(provider => spritePlacement(sprites.config, sprites.agy?.ready() === true, run, { role: "implementer", provider })))
      for (const task of ready) if (this.preparesOnSprite(stored, sprites, task) && batch.push(task) === room) break;
    if (batch.length < 2) { this.prepareMember(stored, "implementer", ready[0]); return; }
    assertTeamExecutionIdentity(this.host.config, run);
    if (this.host.publicationGate(stored, "implementer")) return;
    const drafts = batch.map(task => ({ task, ...this.draftMember(stored, "implementer", task, this.routing(stored, "implementer", task)) }));
    run.status = activeStageForRole("implementer");
    this.host.operation(stored, "member", async signal => {
      this.host.assertRunPath(stored, run.workspace);
      const children = new AbortController(), relay = () => children.abort(), failures: unknown[] = [], prepared: PreparedWorkspace[] = [];
      if (signal.aborted) relay(); else signal.addEventListener("abort", relay, { once: true });
      try {
        await Promise.all(drafts.map(async ({ task, member, promptDraft }, index) => {
          try {
            prepared[index] = await this.prepareImplementerWorkspace(stored, member, promptDraft, children.signal, task);
          } catch (error) { failures.push(error); children.abort(); }
        }));
        if (failures.length) throw failures[0];
        return prepared;
      } finally { signal.removeEventListener("abort", relay); }
    }, prepared => drafts.forEach(({ task, member, promptDraft }, index) => this.commitMember(stored, member, promptDraft, prepared[index]!, task)));
  }
  routerInput(run: TeamRun, now = this.host.currentDate()) {
    return { publishHeads: this.host.publishHeadsEnabled(), entryTools: entryToolsFor(run, "implementer"), objectiveDigest: objectivePromptOf(run), codeMode: memberCodeModeExpected(this.host.config),
      limited: this.host.limits.limited(now), limitHistory: this.host.limits.history(now), prices: this.host.config.usage?.prices, featureMap: (run.handoff?.project ?? this.host.config.projects.find(project => project.id === run.projectId)?.team)?.features };
  }
  rebuildDeliveryPrompts(stored: Stored, target?: TeamMember): () => void {
    const run = stored.run, members = target ? [target] : run.members.filter(m => m.role === "delivery" && m.revision === run.revision && m.status === "queued");
    const saved = members.filter(m => !this.host.hasLaunch(m) && deliveryPromptStale(run, m)).map(m => ({ m, prompt: m.prompt, promptSections: getMemberPromptSections(stored, m), scratch: m.scratchDirectory }));
    for (const { m } of saved) { setStoredMemberPrompt(stored, m, teamPromptSpec(run, "delivery", undefined, m.contextFeedback, m.provider ?? run.provider, m.modelProfile, this.host.config.projects.find(p => p.id === run.projectId)?.team, this.permissionHistory(run), this.host.publishHeadsEnabled())); delete m.scratchDirectory; }
    return () => { for (const { m, prompt, promptSections, scratch } of saved) { setStoredMemberPrompt(stored, m, { prompt, ...(promptSections ? { promptSections } : {}) }); if (scratch === undefined) delete m.scratchDirectory; else m.scratchDirectory = scratch; } };
  }
  launchesOnSprite(stored: Stored, member: TeamMember): boolean {
    const { run } = stored, sprites = this.host.options?.sprites;
    if (!sprites || run.replay || member.runId !== run.id || member.role === "permission-coordinator") return false;
    if (member.sprite) return true;
    if (member.scratchDirectory || member.startedAt || this.host.hasLaunch(member)) return false;
    const { activeLimits, limited, planMemberId, promptSections, lineage } = this.limitState(stored, member);
    const decision = resolveProviderLimitLaunch(run, member, activeLimits, limited, planMemberId, promptSections, lineage);
    return spritePlacement(sprites.config, sprites.agy?.ready() === true, run, { role: member.role, provider: decision.kind === "switch" ? decision.fallback.provider : member.provider }, Boolean(predecessor(run, member)?.sprite));
  }
  private limitState(stored: Stored, member: TeamMember, now = this.host.currentDate()) {
    return { activeLimits: this.host.limits.active(now), limited: this.host.limits.limited(now), planMemberId: stored.intentCheck?.planMemberId, lineage: stored.deliveryReviewLineage, promptSections: getMemberPromptSections(stored, member) };
  }
  async launchTogether(stored: Stored, members: TeamMember[]): Promise<void> {
    const launches: Promise<void>[] = [];
    let failed = false;
    for (const member of members) {
      if (failed) break;
      let reached!: () => void;
      const started = new Promise<void>(resolve => { reached = resolve; });
      this.launchStarts.set(member.memberId, reached);
      const launch = this.launch(stored, member).finally(() => this.launchStarts.delete(member.memberId));
      const settled = launch.then(() => undefined, () => { failed = true; });
      launches.push(launch);
      await Promise.race([started, settled]);
    }
    const results = await Promise.allSettled(launches);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (rejected) throw rejected.reason;
  }
  async launch(stored: Stored, member: TeamMember) {
    if (member.role !== "scout" || this.host.hasLaunch(member)) {
      try { return await this.launchMember(stored, member); }
      finally { this.startingWorkers.delete(member.memberId); }
    }
    let hostReaders = this.startingReaders.size, runReaders = 0;
    for (const { run } of this.host.records.values()) {
      for (const other of run.members) {
        if (other.role !== "scout" || other.status === "queued" || !occupiesSlot(other) || this.startingReaders.has(other.memberId)) continue;
        hostReaders++;
        if (run.id === stored.run.id) runReaders++;
      }
    }
    if (hostReaders >= Math.min(READ_POOL_LIMITS.hostConcurrency, this.host.config.maxSessions) || runReaders >= READ_POOL_LIMITS.runConcurrency) return;
    this.startingReaders.add(member.memberId);
    try { return await this.launchMember(stored, member); }
    finally { this.startingReaders.delete(member.memberId); }
  }
  private spriteHold(stored: Stored, member: LaunchMember, reason: string) {
    if (applyLaunchHoldReason(stored.run, reason, member.spriteHold ?? SESSION_SLOT_REASON)) {
      member.spriteHold = reason;
      this.host.save(stored);
    }
  }
  private planSprite(stored: Stored, member: TeamMember, context: object, firstLaunch: boolean, note: (text: string) => void) {
    const { run } = stored, { manager, config } = this.host;
    const sprites = this.host.options?.sprites, agyReady = sprites?.agy?.ready() === true;
    const placement = searchPlacement(this.host, run, member);
    if (placement === "waiting" || run.relayApplied && (member.provider ?? run.provider) === "antigravity" && !agyReady) throw new SpriteConnectorHeld();
    const required = placement === "sprite";
    if (required && !firstLaunch && !member.sprite)
      throw new TeamError(409, "sprite-launch-failed", "The search member lost its Sprite placement.");
    if (!firstLaunch && (!member.sprite || member.sprite.name)) return;
    const inherited = Boolean(predecessor(run, member)?.sprite);
    if ((firstLaunch || inherited) && !spritePlacement(sprites?.config, agyReady, run, member, inherited)) {
      if (required) throw new TeamError(409, "sprite-launch-failed", "The search member's Sprite connector is unavailable.");
      if (inherited) {
        delete member.sprite;
        note(`The replacement ${member.role} runs on the host because Sprites are unavailable for ${member.provider ?? run.provider}.`);
      }
      return;
    }
    if (!sprites) return;
    if (run.replay || member.runId !== run.id) throw new Error("Invalid Sprite assignment");
    const projectContext = manager.projectContexts.snapshot(run.projectId);
    if (run.relayApplied && !separableProjectContext(projectContext, run.projectId, config.projects.find(p => p.id === run.projectId)!.path))
      throw new TeamError(409, "relay-isolation-required", "The isolated assignment cannot accept shared project context.");
    const plan = spritePlan(config, run, member, assignment(member), projectContext, context, manager.headlessChannel);
    if (run.relayApplied && (!plan || !relayPermissionPlan(run, member.role, plan) || !relayImageSetupMatches(config, run.projectId, member.role, plan.setup)))
      throw new TeamError(409, "relay-isolation-required", "The assignment cannot run in an isolated Sprite.");
    if (!plan) {
      if (required) throw new TeamError(409, "sprite-launch-failed", "The search member's Sprite cannot use a private host path.");
      delete member.sprite;
      note(`The ${member.role} runs on the host because its instructions or team context refer to a private host path.`);
      return;
    }
    member.sprite ??= { cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
    return plan;
  }

  private async spriteLaunch(stored: Stored, member: TeamMember, prepared?: { launch: SpritePlan; image: Image }): Promise<TeamLaunchScope> {
    const { run } = stored;
    const sprites = this.host.options?.sprites;
    if (!member.sprite || !sprites || run.replay || member.runId !== run.id) throw new Error("The assigned Sprite runtime is unavailable");
    const owner = spriteOwner(member), existing = sprites.operations.store.get(owner);
    if (member.sprite.name && member.sprite.name !== existing?.name) throw new Error("Missing or conflicting Sprite operation");
    if (existing?.phase === "failed") {
      sprites.plans.remove(owner);
      throw new Error(existing.reason);
    }
    let plan: SpriteWorkerPlan | undefined;
    if (existing && !this.host.hasLaunch(member)) plan = sprites.plans.load(owner, member.sessionId);
    let result: LaunchResult;
    if (existing?.phase === "started") {
      result = { status: "started", name: existing.name, record: existing.record };
    } else if (existing) {
      const { source, seed, spec, context } = existing;
      if (run.relayApplied && existing.phase === "written" && spec.provider === "antigravity" && !sprites.agy?.ready()) throw new SpriteConnectorHeld();
      result = await sprites.operations.launch({ owner, source, seed, spec, context });
    } else {
      if (this.host.hasLaunch(member)) throw new Error("Missing Sprite operation for an existing session");
      if (!prepared) throw new Error("The Sprite launch has no plan or golden image");
      const { launch, image } = prepared;
      if (launch.provider === "antigravity" && !sprites.agy?.ready()) throw new SpriteConnectorHeld();
      const spec = memberSpec(launch, image.user, sprites.config.connectors);
      const prior = predecessor(run, member);
      const seed = prior ? await memberSeed(member, this.host.prefixFor(run), prior.sprite) : { baseCommit: member.baseCommit };
      if (member.sprite.seed) this.host.save(stored);
      sprites.plans.save(owner, member.sessionId, launch);
      plan = launch;
      result = await sprites.operations.launch({ owner, source: image.name, seed, ...spec });
    }
    if (result.status === "failed" || result.status === "held" && result.cause !== "connector") sprites.plans.remove(owner);
    if (result.status === "held") throw new LaunchHeldError(result.reason);
    if (result.status === "failed") throw new Error(result.reason);
    if (member.sprite.name !== result.name) throw new Error("The Sprite reservation was not saved");
    return { sprite: { name: result.name, dir: runnerDirectory(member.memberId), cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH }, spritePlan: plan };
  }

  private async launchMember(stored: Stored, member: LaunchMember) {
    assertTeamExecutionIdentity(this.host.config, stored.run, member.provider);
    if (member.entryTools === true) this.host.entryQueue.add(stored.run.id, member.memberId);
    if (this.host.publicationGate(stored, member.role)) return;
    const run = stored.run, sprites = this.host.options?.sprites;
    const operation = member.sprite ? sprites?.operations.store.get(spriteOwner(member)) : undefined;
    const attaching = operation?.phase === "started";
    if (member.role === "delivery" && run.pullRequest && !pullRequestBranch(run) && !this.host.reviewFeedback.ensureLegacyPullRequestBranch(stored)) return;
    if (member.role === "delivery" && !this.host.hasLaunch(member) && deliveryPromptStale(run, member)) { this.rebuildDeliveryPrompts(stored, member); this.host.save(stored); }
    this.host.assertBudget(stored.run);
    this.host.assertRunPath(stored, member.cwd);
    if (migrateSpriteScratch(run, member)) this.host.save(stored);
    if (!this.host.hasLaunch(member)) {
      const tracking = this.host.linear?.updateTeam(stored.run, stored.run.linearTracking === true) ?? stored.run.linear;
      if (JSON.stringify(stored.run.linear) !== JSON.stringify(tracking)) { stored.run.linear = tracking; this.host.save(stored); }
      if (tracking?.status === "blocked") throw new TeamError(409, "linear-issue-changed", tracking.reason ?? "The Linear issue no longer permits this work.");
      if (tracking && tracking.status !== "synced") return;
    }
    if (this.host.fuse && !this.host.hasLaunch(member) && this.host.fuseWait(stored, this.host.fuse.check({ projectId: stored.run.projectId, role: member.role }))) return;
    let pendingSwitch: Extract<ReturnType<typeof evaluateLaunchAdmission>, { proceed: true }>["pendingSwitch"];
    if (!attaching && !this.host.hasLaunch(member)) {
      if (this.host.searchRuntime.refuseChallengerLaunch(stored, member)) return;
      const now = this.host.currentDate(), { activeLimits, limited, ...limitOptions } = this.limitState(stored, member, now), hostLoadReason = this.host.manager.hostLoad.held();
      if (run.replay && this.host.replays.launchBlocked(stored, member, activeLimits, this.host.options?.replayLaunchGate)) return;
      const workerCapacityFull = member.role === "implementer" && run.members.filter(other => other !== member && (this.startingWorkers.has(other.memberId) || (holdsWorkerSlot(other, run.revision) && (isDeferredWorkerMember(member) || other.status !== "queued")))).length >= run.parallelism;
      const checkSessionSlotFull = async () => admissionSessions(await this.host.manager.list({ admission: true }), this.host.options?.sprites, false).length >= (member.role === "permission-coordinator" && this.host.config.maxSessions > 0 ? this.host.config.maxSessions + 1 : this.host.config.maxSessions);
      const gate = await evaluateLaunchAdmissionAsync(run, member, activeLimits, limited, SESSION_SLOT_REASON, text => this.host.event(stored, text), { ...limitOptions, workerCapacityFull, hostLoadReason, checkSessionSlotFull });
      if (gate.changed) this.host.save(stored);
      if (!gate.proceed) return;
      if (gate.pendingSwitch && withdrawSearchLaunch(this.host, stored, member)) return;
      if (gate.pendingSwitch && member.sprite) {
        const reason = resolveLaunchHoldReason(run, activeLimits, SESSION_SLOT_REASON, { extraLimit: gate.pendingSwitch.limit });
        if (applyLaunchHoldReason(run, reason, member.spriteHold ?? SESSION_SLOT_REASON)) this.host.save(stored);
        return;
      }
      pendingSwitch = gate.pendingSwitch;
      const provider = pendingSwitch?.fallback.provider ?? member.provider ?? run.provider;
      if (member.role === "scout" && !run.replay && !isReadOnlyPinnedScoutProvider(provider) && isSharedReadWorkspace(run.workspace, member.cwd)) {
        assertTeamExecutionIdentity(this.host.config, run, provider);
        this.host.assertRunPath(stored, run.workspace);
        const isolated = await prepareMemberWorkspace(run.workspace, member.memberId, member.baseCommit, this.host.prefixFor(run), undefined, { readOnly: true });
        this.host.assertRunPath(stored, isolated);
        member.cwd = isolated;
        this.host.save(stored);
      }
    }
    if (member.role === "delivery") {
      this.host.assertDelivery(stored);
      if (!this.host.hasLaunch(member) && this.holdAutomaticMerge(stored, member)) return;
      const attempt = stored.deliveryAttempt;
      if (attempt && (attempt.memberId !== member.memberId || attempt.revision !== member.revision || attempt.headCommit !== member.baseCommit))
        throw new TeamError(409, "delivery-reconciliation-required", "A different delivery attempt is unresolved; inspect the remote pull request before continuing.");
      await assertMemberReadOnly(stored.run.workspace, member.baseCommit, this.host.prefixFor(run), undefined, "integration");
      stored.deliveryAttempt = { memberId: member.memberId, revision: member.revision, headCommit: member.baseCommit };
      if (stored.run.deliveryRecovery && ["planning", "replanning"].includes(stored.run.deliveryRecovery.status)) {
        stored.run.deliveryRecovery.revision = member.revision;
        stored.run.deliveryRecovery.headCommit = member.baseCommit;
        stored.run.deliveryRecovery.policyHash = digest(stored.run.delivery!);
        stored.run.deliveryRecovery.sourceMemberId = member.memberId;
        stored.run.deliveryRecovery.status = "planning";
      }
      this.host.save(stored);
    }
    const firstLaunch = !member.sprite && !member.scratchDirectory && !member.startedAt && !this.host.hasLaunch(member);
    const proposed = run.relayApplied && pendingSwitch ? { ...member, provider: pendingSwitch.fallback.provider, modelProfile: pendingSwitch.fallback } : member;
    assertRelayLaunch(stored, proposed, this.host.config, sprites, this.host.relayPermissions);
    const rollback = pendingSwitch ? commitProviderLimitSwitch(run, member, pendingSwitch, text => this.host.event(stored, text), stored) : () => false;
    const notes: RunEvent[] = [], note = (text: string) => { notes.push(...eventsAppendedBy(run, () => this.host.event(stored, text))); };
    const undoSwitch = () => {
      if (member.sprite || !rollback()) return false;
      removeRunEvents(run, notes);
      return true;
    };
    let prepared: { launch: SpritePlan; image: Image } | undefined;
    if (!run.relayApplied) assertTeamExecutionIdentity(this.host.config, run, member.provider);
    if (!operation && !this.host.hasLaunch(member) && !pendingSwitch) {
      const taskTrack = member.role === "implementer" ? run.tasks.find(task => task.id === member.taskId)?.track : undefined;
      if (refreshMemberPromptForLaunch(stored, member, run.provider, taskTrack ?? run.brief?.track)) this.host.save(stored);
    }
    const sharedRead = !member.sprite && isSharedReadWorkspace(run.workspace, member.cwd);
    let contextPath = sharedRead ? memberContextPath(member.memberId) : undefined;
    const promptForLaunch = () => contextPath ? member.prompt.replaceAll(TEAM_CONTEXT_PATH, contextPath) : member.prompt;
    if (!operation && !this.host.hasLaunch(member) && member.role !== "permission-coordinator") {
      const configuredProject = stored.run.handoff?.project ?? this.host.config.projects.find(project => project.id === stored.run.projectId)?.team;
      const intentContext = member.role === "intent-checker" ? this.host.intentChecks.context(stored, member) : member.role === "evaluator" ? this.host.verdicts.context(stored, member) : member.role === "judge" ? this.host.replays.judgeContext(stored, member) : undefined; if (intentContext === null) { if (undoSwitch()) this.host.save(stored); return; }
      const launchSeq = this.host.options?.entries?.launchMark(stored.run.id);
      const digest = intentContext || run.relayApplied ? undefined : this.host.options?.entries?.memberDigest(stored.run, member, launchSeq);
      const readContext = !run.replay && (member.role === "project-manager" || member.role === "scout")
        ? { readGrant: this.host.readPool.grantFor(stored, member.memberId), readOutput: this.host.readPool.expectedOutput(stored, member.memberId) }
        : undefined;
      const original = !member.scratchDirectory && !run.replay ? builtPromptForMember(stored, member) : undefined;
      if (original) {
        try { attachMemberScratchPrompt(stored, member, () => prepareMemberScratch(run.workspace, member.memberId)); }
        catch (error) { if (undoSwitch()) this.host.save(stored); throw error; }
      }
      const context = { ...(intentContext ?? teamContext(stored.run, member.contextFeedback, configuredProject, member.role, this.permissionHistory(stored.run), this.roleMemory(run, member.role))), ...readContext, ...(digest ? { entries: digest } : {}), ...(member.role === "judge" ? {} : { assignment: assignment(member, true) }), memberBaseCommit: member.baseCommit, scratchDirectory: member.scratchDirectory };
      const previous = member.sprite;
      let launch: SpritePlan | undefined;
      try {
        launch = this.planSprite(stored, member, context, firstLaunch, note);
        if (run.relayApplied && !member.sprite) throw new TeamError(409, "relay-isolation-required", "The worker lost its isolated placement.");
      } catch (error) {
        if (original) { delete member.scratchDirectory; setStoredMemberPrompt(stored, member, original); }
        if (undoSwitch()) this.host.save(stored);
        if (error instanceof LaunchHeldError) return this.spriteHold(stored, member, error.reason);
        if (error instanceof TeamError && error.code === "sprite-launch-failed" && firstLaunch && withdrawSearchLaunch(this.host, stored, member)) return;
        spriteLaunchFailure(error);
      }
      if (original || member.sprite !== previous) this.host.save(stored);
      if (launch && sprites) {
        const ready = sprites.images.image(sprites, run, member, cwd => this.host.assertRunPath(stored, cwd), this.host.prefixFor(run), launch.setup);
        if (!ready) return this.spriteHold(stored, member, "Preparing the project's Sprite golden image.");
        if (ready.status === "held") return this.spriteHold(stored, member, ready.reason);
        prepared = { launch, image: ready };
      }
      if (member.sprite) contextPath = undefined;
      const contextBytes = member.sprite ? Buffer.byteLength(JSON.stringify(context)) : await writeTeamContext(member.cwd, context, this.host.prefixFor(run), undefined, sharedRead ? member.memberId : undefined);
      if (this.host.searchRuntime.refuseChallengerLaunch(stored, member)) return;
      this.host.options?.entries?.recordLaunch(stored.run, member, { launchSeq, promptBytes: Buffer.byteLength(promptForLaunch(), "utf8"), contextBytes, digestBytes: digest ? Buffer.byteLength(canonicalJson(digest), "utf8") : 0 });
    } else if (run.relayApplied && !member.sprite) throw new TeamError(409, "relay-isolation-required", "The previous session has no isolated placement.");
    const launchPrompt = promptForLaunch();
    if (contextPath) assertPromptWithinLimit(launchPrompt);
    if (this.host.fuse && !this.host.hasLaunch(member) && this.host.fuseWait(stored, this.host.fuse.admit(workLaunch({ launchId: member.sessionId, projectId: stored.run.projectId,
      provider: member.provider ?? stored.run.provider, team: assignment(member), profile: member.modelProfile })))) { if (undoSwitch()) this.host.save(stored); return; }
    if (run.replay && !this.host.hasLaunch(member) && this.host.replays.launchBlocked(stored, member, this.host.limits.active(this.host.currentDate()), this.host.options?.replayLaunchGate)) { this.host.fuse?.release(member.sessionId); if (undoSwitch()) this.host.save(stored); return; } let result;
    if (applyLaunchHoldReason(run, resolveLaunchHoldReason(run, this.host.limits.active(this.host.currentDate()), SESSION_SLOT_REASON), member.spriteHold ?? SESSION_SLOT_REASON)) this.host.save(stored);
    if (member.role === "implementer") this.startingWorkers.add(member.memberId);
    this.launchStarts.get(member.memberId)?.();
    const request = { requestId: member.sessionId, provider: member.provider ?? stored.run.provider,
      projectId: stored.run.projectId, title: member.title, prompt: launchPrompt,
      ...(member.role === "permission-coordinator" ? { continuation: member.continuation } : {}) };
    const delivery = stored.run.delivery;
    const github = stored.run.replay || member.sprite ? undefined : sessionGithubScope({ kind: "team", role: member.role,
      repository: delivery?.repository ?? projectGithubRepository(this.host.config.projects.find(project => project.id === stored.run.projectId)),
      ...(delivery && teamDeliveryBranch(stored.run) ? { delivery: { mode: delivery.mode, repository: delivery.repository, headBranch: teamDeliveryBranch(stored.run)! } } : {}) });
    try {
      const start = async () => {
        if (!operation && cancelledSearchLaunch(run, member) && !this.host.hasLaunch(member)) return;
        const header = member.sprite ? await this.spriteLaunch(stored, member, prepared).catch(spriteLaunchFailure) : this.host.replays.header(run);
        return this.host.manager.createTeamSession(request, assignment(member), member.cwd, member.modelProfile, stored.root, this.host.replays.trusted(run), { ...header, ...(contextPath ? { teamContextPath: contextPath } : {}) }, github);
      };
      result = await this.host.startInProject(run.projectId, () => member.sprite && !this.host.hasLaunch(member)
        ? this.host.manager.withSpriteSlot(member.sessionId, start, spriteOwner(member)) : start());
      if (!result) { this.host.fuse?.release(member.sessionId); return; }
    } catch (error) {
      this.host.fuse?.release(member.sessionId);
      if (error instanceof LaunchHeldError) {
        if (member.sprite) return this.spriteHold(stored, member, error.reason);
        const rolled = undoSwitch();
        if (applyLaunchHoldReason(run, error.reason, SESSION_SLOT_REASON) || rolled) this.host.save(stored);
        return;
      }
      if (error instanceof Error && /configured session limit/.test(error.message)) { const rolled = undoSwitch(); if (applyLaunchHoldReason(stored.run, resolveLaunchHoldReason(stored.run, this.host.limits.active(this.host.currentDate()), SESSION_SLOT_REASON, { sessionSlotFull: true }), member.spriteHold ?? SESSION_SLOT_REASON) || rolled) this.host.save(stored); return; }
      if (error instanceof TeamError && (error.code === "fuse-open" || error.code === "halted")) { const rolled = undoSwitch(); if (stored.run.reason !== error.message) { stored.run.reason = error.message; this.host.save(stored); } else if (rolled) this.host.save(stored); return; }
      throw error;
    }
    delete member.spriteHold;
    const cancelled = cancelledSearchLaunch(run, member);
    member.status = cancelled || result.status === "unavailable" ? "unavailable" : "running";
    member.startedAt ??= timestamp();
    const turn = member.turns?.at(-1);
    if (turn?.sessionId === member.sessionId) turn.startedAt = member.startedAt;
    const replaces = stored.ledgerReplaces?.[member.memberId];
    if (member.role !== "permission-coordinator") this.host.emitWith(stored, "member.started", [member.memberId],
      { memberId: member.memberId, taskId: member.taskId, revision: member.revision }, () => ({
        role: member.role, purpose: run.replay?.purpose ?? "work", sessionId: member.sessionId, startedAt: member.startedAt, baseCommit: member.baseCommit,
        ...profileIdentity(member.modelProfile, member.provider ?? run.provider),
        ...(result.status === "unavailable" ? { unavailable: true } : {}), ...(replaces ? { replaces } : {}),
      }));
    if (member.role !== "permission-coordinator") {
      const captured = { memberId: member.memberId, taskId: member.taskId, revision: member.revision, workspace: stored.run.workspace,
        baseCommit: member.baseCommit, role: member.role, provider: member.provider ?? run.provider, profile: member.modelProfile,
        publishHeads: this.host.publishHeadsEnabled(), prefix: this.host.prefixFor(run), entryTools: Boolean(member.entryTools), objectiveDigest: objectivePromptOf(stored.run), routing: routingComponent(stored.run), shape: run.replay ? "trial" as const : "team" as const, codeMode: result.codeMode === true };
      this.host.enrich(stored, async signal => {
        const data = await memberConfiguration(captured, signal);
        if (!data) return undefined;
        return () => this.host.emitWith(stored, "member.configured", [captured.memberId],
          { memberId: captured.memberId, taskId: captured.taskId, revision: captured.revision }, () => configuredData(data));
      });
    }
    if (stored.ledgerReplaces) {
      delete stored.ledgerReplaces[member.memberId];
      if (!Object.keys(stored.ledgerReplaces).length) delete stored.ledgerReplaces;
    }
    this.host.save(stored);
    if (member.sprite) sprites?.plans.remove(spriteOwner(member));
    if (cancelled) {
      try { if (!await this.host.stopped(member)) run.reason = STOP_REFUSED_REASON; }
      catch { run.reason = STOP_REFUSED_REASON; }
      this.host.save(stored);
    }
  }
  holdForHostLoad(stored: Stored, reason: string) {
    if (applyLaunchHoldReason(stored.run, reason, SESSION_SLOT_REASON)) this.host.save(stored);
  }
  applyProjectManagerCapacity(stored: Stored, requested?: number) {
    const run = stored.run, ceiling = capacityCeiling(run), limit = requested ?? ceiling;
    if (limit > ceiling)
      throw new TeamError(409, "team-parallelism-limit", `The project manager selected ${limit} workers, above this run's capacity ceiling of ${ceiling}.`);
    const previous = run.parallelism;
    run.parallelism = limit;
    this.host.event(stored, `The project manager set the worker limit from ${previous} to ${limit} (capacity ceiling ${ceiling}).`);
  }
}
