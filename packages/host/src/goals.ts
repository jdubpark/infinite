import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeSealed, unseal } from "./vault.js";
import { autonomyOf } from "./autonomy.js";
import { autonomyStartEvent, startMode } from "./evaluator-profiles.js";
import { TeamService, TeamError } from "./teams.js";
import { deliverControl, dropLateSteer, holdForStoppedCommand, supersedeWaiting } from "./goal-waiting-control.js";
import { goalActionSchema, goalExtendSchema, goalOutcomeSchema, goalSteerSchema, parseCreateGoal, type CreateGoal, type GoalCycle, type GoalOutcomeInput, type GoalReasonCode, type ProductGoal } from "./goal-types.js";
import { SHARED_INPUT_LIMITS } from "./schema-primitives.js";
import type { Config } from "./types.js";
import { DEFAULT_TEAM_RETENTION, hostClosedBlockedReason, readMemberAttempts, type TeamView } from "./team-types.js";
import { addRollups, type StoredRollup } from "./team-usage.js";
import { ceilingOf, cycleUsageSnapshot, snapshotRollup } from "./goal-cycle-usage.js";
import { formatPreviousWork, normalizeStoredGoalDigest, recordGoalDigest, withValidGoalDigest, type GoalDigestOrigin } from "./goal-cycle-digest.js";
import { terminal, timeLimitReason, stoppingReason, ownerStopReason, trackingHoldPrefix, trackingHoldReason, repeatedFailuresReason, stoppedRunReason, failedRunEvent, maxExtensionFailures, correctionEvent, launchRetryMs } from "./goal-reasons.js";
import type { LinearService } from "./linear.js";
import { applyFuseReason } from "./fuse/rules.js";
import type { FuseGate } from "./fuse/types.js";
import { KeyedQueue, PendingCreates, mapConcurrent, pauseWithPendingCreates } from "./keyed-queue.js";
import { readSignals } from "./signals/consume.js";
import { addToPendingWake, signalRunIds, type SignalReader } from "./signals/types.js";
import { afterFailedRun, cadenceDue, classifyCycle, cycleWakeOf, defaultWakeMinGapMinutes, foldedCycles, hasDrained, latestReviewed, maxFailedCycles, restoreWake, runObjectiveLimitBytes, unresolvedOperation, retryableCreationFailure } from "./goal-standing.js";
import { KEPT_PAUSED, LEFT_AS_IS, LEFT_PAUSED, STILL_HALTED, isHaltReason, pauseFailure, releaseRefusal, type HaltCovers, type HaltHeldBy, type HaltMark, type HaltOutcome } from "./halt/rules.js";
import { correctionGate, correctionPins, creationGate, creationPins, correctGoalObjective, createGoalObjective, goalObjectiveNote, goalObjectiveView, goalRecordPort, loadGoalObjective, ratingStamp, steerGoalObjective, type ObjectiveUnavailable } from "./objective-goals.js";
import { cycleMembers } from "@infinite/attention";
import { cycleLaunch, type PendingLaunch } from "./goal-cycle-launch.js";
import { beginRelay, confirmRelay, prepareRelay, relayStatus, type RelayJournal } from "./goal-relay-launch.js";
import { answerProvisional, applyLateVerdict, assertVerdictAnswer, continueGoal, deliveryHold, holdReasonChange, markProvisional, owedStop, provisionalStop, refreshCycleVerdict, verdictFailed, CONTINUE_EVENT, DELIVERY_HOLD_REASON, LATE_RECEIPT_EVENT, PROVISIONAL_EVENT } from "./goal-verdicts.js";
import { correctionPinPaths, correctionSchema, inputPinPaths, type CriterionInput } from "./objective-input.js";
import type { PinResolution } from "./objective-ops.js";
import type { PinReader } from "./pin-reader.js";
import { objectiveError, recordView, type ObjectiveRecordView } from "./objective-record.js";
import { fillBounds, goalMetricsRead, pruneMetrics, settleBestGaps, settleMetrics, type BestCycle } from "./goal-metrics.js";
import { foldCycles, parentCycle, settleBest } from "./goal-parent.js";
import { cancelReleasedGoalRun } from "./goal-released-run.js";
import { currentOperationContext } from "./operation-context.js";
import { assertGoalExtensionOwner, lookupPendingGoalExtension, lookupSealedEntityOperation, matchOrMigrateSealedReceipt, putSealedReceipt, type SealedReceiptEntry } from "./operation-receipt-helpers.js";
import { publishGoalPostCommit, wireGoalChangeBus, type WorkChangeBus } from "./work-change-wiring.js";

type Action = { requestId: string; revision: number };
type PendingControl = { action: "pause" | "resume" | "cancel" | "steer"; requestId: string; teamId: string; revision: number; text?: string; halt?: HaltRunMark; waiting?: true };
type HaltRunMark = { token: string; reason: string };
type GoalExtensionIntent = Action & { minutes: number; fingerprint: string; teamId?: string; targetDeadlineAt?: string; targetCeilingAt?: string; failures?: number; requestDigest?: string; subject?: string; role?: string };

type InboxState = "current" | "behind" | "unknown";
type Stored = {
  goal: ProductGoal;
  fingerprint: string;
  receipts: Record<string, SealedReceiptEntry>;
  launch?: PendingLaunch;
  relay?: RelayJournal;
  control?: PendingControl;
  extensionIntent?: GoalExtensionIntent;
  launchRetryAt?: string;
  endedAs?: { teamId: string; status: string; headCommit?: string };
  ownerHalt?: { haltId: string; revision: number; run?: { teamId: string; token: string } };
  objectiveRecord?: unknown;
  objectiveNotice?: ObjectiveUnavailable;
  metrics?: unknown; digestOrigin?: GoalDigestOrigin;
  bestGaps?: unknown; best?: BestCycle;
};
const now = () => new Date().toISOString();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const needsUsageSnapshot = (team: TeamView, cycle: GoalCycle) => team.usage.total.messages > 0 || team.usage.unmeasuredMembers === 0 || team.members.length !== cycle.memberCount;

export class GoalService {
  private readonly records = new Map<string, Stored>();
  private readonly saved = new Map<string, string>();
  private readonly directory: string;
  private readonly queues = new KeyedQueue();
  private readonly pendingCreates = new PendingCreates();
  private readonly activeTicks = new Set<Promise<unknown>>();
  private timer?: NodeJS.Timeout;
  private closed = false;
  private tickQueued = false;
  private fuse?: FuseGate;
  private signals?: SignalReader;
  private pinReader?: PinReader;
  private onCreated?: (goal: ProductGoal) => void;
  private changeBus?: WorkChangeBus;
  private unsubscribeBus?: () => void;

  constructor(private readonly config: Config, private readonly key: Buffer, private readonly teams: TeamService, private readonly linear?: LinearService) {
    this.directory = join(config.stateDir, "goals");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    let unsaved = 0;
    for (const file of readdirSync(this.directory).filter(name => /^[a-f0-9-]{36}\.sealed$/.test(name))) {
      const id = file.slice(0, -7);
      const stored = unseal<Stored>(key, `goal:${id}`, readFileSync(join(this.directory, file), "utf8"));
      if (stored.goal.id !== id) throw new TeamError(409, "invalid-goal-record", "A goal record cannot be authenticated.");
      if (!stored.goal.stopReason && stored.goal.status === "limit-reached") {
        if (stored.goal.reason === timeLimitReason) stored.goal.stopReason = "deadline";
        else {
          const lastTeamId = stored.goal.activeTeamId ?? stored.goal.cycles.at(-1)?.teamId;
          if (lastTeamId) try {
            const reason = this.teams.get(lastTeamId).stopReason;
            if (reason === "deadline" || reason === "member-limit") stored.goal.stopReason = reason;
          } catch (error) { if (!(error instanceof TeamError) || error.code !== "team-not-found") throw error; }
        }
      }
      const before = digest(stored), note = goalObjectiveNote(stored, loadGoalObjective(stored, now()));
      pruneMetrics(stored); normalizeStoredGoalDigest(stored);
      if (note) this.event(stored, note);
      this.records.set(id, stored);
      if (digest(stored) === before) { this.saved.set(id, before); continue; }
      try { writeSealed(join(this.directory, file), key, `goal:${id}`, stored); this.saved.set(id, digest(stored)); }
      catch { this.saved.set(id, digest(stored)); unsaved++; }
    }
    if (unsaved) console.warn(`Objective records of ${unsaved} goals could not be saved at startup. Each is saved with its goal's next change.`);
    this.teams.useGoalRecords?.(goalRecordPort(id => this.records.get(id), holder => this.save(holder as Stored)));
  }
  useFuse(fuse: FuseGate) { this.fuse = fuse; }
  useSignals(reader: SignalReader) { this.signals = reader; }
  usePinReader(reader: PinReader) { this.pinReader = reader; }
  useOnCreated(fn: (goal: ProductGoal) => void) { this.onCreated = fn; }
  useChangeBus(bus: WorkChangeBus) {
    this.changeBus = bus; this.unsubscribeBus?.();
    this.unsubscribeBus = wireGoalChangeBus(bus, () => [...this.records.values()].map(s => s.goal), id => {
      if (this.closed) return;
      const run = this.enqueue(id, async () => { const s = this.records.get(id); if (s && !this.closed) try { await this.step(s); } catch {} }).finally(() => { this.activeTicks.delete(run); });
      this.activeTicks.add(run);
    });
  }
  lookupOperation(id: string, operationId: string, expectedDigest?: string, callerSubject?: string, callerRole?: string, mode?: "lookup" | "mutation") { const s = this.records.get(id); return (s ? lookupPendingGoalExtension({ goalId: s.goal.id, revision: s.goal.revision, updatedAt: s.goal.updatedAt, intent: s.extensionIntent, operationId, expectedDigest, callerSubject, callerRole, mode }) : undefined) ?? lookupSealedEntityOperation({ targetKind: "goal", targetId: id, operationId, expectedDigest, callerSubject, callerRole, mode, record: s ? { id: s.goal.id, revision: s.goal.revision, createdAt: s.goal.createdAt, updatedAt: s.goal.updatedAt, fingerprint: s.fingerprint, receipts: s.receipts } : undefined }); }
  findOperationTarget(opId: string) { const k = opId.toLowerCase(); for (const [id, s] of this.records) if (id.toLowerCase() === k || s.extensionIntent?.requestId.toLowerCase() === k || Object.keys(s.receipts ?? {}).some(r => r.toLowerCase() === k)) return { kind: "goal" as const, id: id.toLowerCase() }; return undefined; }
  private wakeGapMinutes() { return this.config.autonomy?.continuity?.wakeMinGapMinutes ?? defaultWakeMinGapMinutes; }
  private signalHead() { try { const head = this.signals?.head(); return Number.isInteger(head) && head! >= 0 ? head : undefined; } catch { return undefined; } }
  enabled() { const lineup = this.config.teams?.lineup; return Boolean(lineup && lineup.coordinator.tier === "strong" && lineup.reviewer.tier === "strong"); }
  private enqueue<T>(id: string, task: () => T | Promise<T>): Promise<T> { return this.queues.enqueue(id, task); }
  private record(id: string) { const stored = this.records.get(id); if (!stored) throw new TeamError(404, "goal-not-found", "This goal does not exist."); return stored; }
  private commit(stored: Stored, mutate: (draft: Stored) => void) { const draft = structuredClone(stored); mutate(draft); this.save(draft); Object.assign(stored, draft); }
  private save(stored: Stored) {
    pruneMetrics(stored);
    if (this.saved.get(stored.goal.id) === digest(stored)) return;
    stored.goal.updatedAt = now();
    writeSealed(join(this.directory, `${stored.goal.id}.sealed`), this.key, `goal:${stored.goal.id}`, stored);
    this.saved.set(stored.goal.id, digest(stored));
    publishGoalPostCommit(this.changeBus, stored.goal);
  }
  private event(stored: Stored, text: string) { stored.goal.events.push({ at: now(), text }); if (stored.goal.events.length > 200) stored.goal.events.splice(0, stored.goal.events.length - 200); }
  private block(stored: Stored, reason: string) { if (stored.goal.status !== "blocked") stored.goal.blockedAt = now(); stored.goal.status = "blocked"; stored.goal.reason = reason; }
  private closeStaleBlocked(stored: Stored) {
    const goal = stored.goal;
    if (goal.status !== "blocked") return;
    const hours = this.config.teams?.retention?.blockedHours ?? DEFAULT_TEAM_RETENTION.blockedHours;
    goal.blockedAt ??= goal.updatedAt;
    const since = Date.parse(goal.blockedAt);
    if (!Number.isFinite(since) || Date.now() - since < hours * 3600000) return;
    const reason = hostClosedBlockedReason(hours, goal.reason);
    this.setControl(stored, "cancel");
    goal.status = "cancelled"; goal.reason = reason;
    if (!goal.events.some(event => event.text === reason)) this.event(stored, reason);
    this.save(stored);
  }
  statuses() { return [...this.records.values()].map(({ goal }) => ({ id: goal.id, title: goal.title, status: goal.status, reason: goal.reason, ...(goal.autonomy ? { autonomy: goal.autonomy } : {}) })); }
  ownsActiveTeam(teamId: string) { return [...this.records.values()].some(({ goal }) => !terminal.has(goal.status) && goal.activeTeamId === teamId); }
  retainsTeamRun(teamId: string) {
    return [...this.records.values()].some(({ goal, launch, best }) => !terminal.has(goal.status) && (goal.standing
      ? goal.activeTeamId === teamId || launch?.request.requestId === teamId || latestReviewed(goal.cycles)?.teamId === teamId || best?.run === teamId
      : goal.activeTeamId === teamId || goal.cycles.some(cycle => cycle.teamId === teamId)));
  }
  understandingRecords() { return [...this.records.values()].map(stored => withValidGoalDigest(stored.goal, stored.digestOrigin)); }
  list() { return [...this.records.values()].map(({ goal }) => this.read(goal.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  private read(id: string) {
    const stored = this.record(id), goal = withValidGoalDigest(stored.goal, stored.digestOrigin);
    const tracking = this.linear?.updateGoal(goal, goal.linearTracking === true);
    goal.linear = this.linear?.getGoal(id) ?? tracking ?? goal.linear;
    const tasks: { teamId: string; taskId: string; title: string; usage?: import("./usage-api.js").TaskUsage }[] = [];
    const rollups = goal.cycles.map(cycle => {
      try {
        const team = this.teams.get(cycle.teamId), { usage } = team;
        for (const task of team.tasks) tasks.push({ teamId: cycle.teamId, taskId: task.id, title: task.title, ...((task as typeof task & { usage?: import("./usage-api.js").TaskUsage }).usage ? { usage: (task as typeof task & { usage?: import("./usage-api.js").TaskUsage }).usage } : {}) });
        if (needsUsageSnapshot(team, cycle)) cycle.usage = cycleUsageSnapshot(usage);
        else delete cycle.usage;
        return usage;
      } catch (error) {
        if (error instanceof TeamError && error.code === "team-not-found") return snapshotRollup(cycle);
        throw error;
      }
    });
    goal.usage = addRollups(goal.foldedUsage ? [...rollups, goal.foldedUsage] : rollups);
    const last = goal.cycles.at(-1);
    if (goal.standing && last && !goal.activeTeamId && !terminal.has(goal.status) && goal.status !== "paused")
      goal.nextCycleAt = new Date(cadenceDue(last, goal.standing.cadenceMinutes, Date.now())).toISOString();
    return { ...goal, tasks };
  }
  get(id: string) {
    const goal = this.read(id), next = goal.nextCycleAt && goal.standing?.base === "best" ? parentCycle(this.record(id), this.config, this.teams) : undefined;
    return { ...goal, ...(next?.cycle ? { nextBase: { cycle: next.cycle.cycle, reason: next.reason } } : {}) };
  }
  private acceptsDecision(goal: ProductGoal, teamId: string, held: boolean) { return goal.activeTeamId === teamId && (["running", "needs-input"].includes(goal.status) || held && goal.status === "paused") && Date.now() < Date.parse(goal.deadlineAt); }
  decisionAnswerable(teamId: string, held: boolean) { const goalId = this.teams.goalIdOf(teamId), stored = goalId ? this.records.get(goalId) : undefined; return Boolean(stored && this.acceptsDecision(stored.goal, teamId, held)); }
  private answerForGoal(goalId: string, teamId: string, decisionId: string, body: Action & { text: string }) {
    return this.teams.answer(teamId, decisionId, body, held => {
      const { goal } = this.record(goalId);
      if (!this.acceptsDecision(goal, teamId, held))
        throw new TeamError(409, "goal-not-running", "Only the active team of a running goal can receive a decision.");
    });
  }
  answer(teamId: string, decisionId: string, body: Action & { text: string }) {
    const goalId = this.teams.goalIdOf(teamId);
    if (goalId) return this.enqueue(goalId, () => this.answerForGoal(goalId, teamId, decisionId, body));
    return Promise.resolve().then(() => {
      const team = this.teams.get(teamId);
      if (!team.goal) throw new TeamError(409, "not-a-goal-team", "This team does not belong to a goal.");
      return this.enqueue(team.goal.id, () => this.answerForGoal(team.goal!.id, teamId, decisionId, body));
    });
  }
  activeForProject(projectId: string) {
    return [...this.records.values()].some(({ goal, launch, control }) => goal.projectId === projectId && (Boolean(launch || control || goal.activeTeamId) || ["running", "needs-input", "paused"].includes(goal.status)));
  }
  correctionBlocker(projectId: string) {
    const goal = [...this.records.values()].find(({ goal, launch, control }) => goal.projectId === projectId && (launch || control || goal.status === "running" || goal.status === "needs-input"))?.goal;
    return goal && `Goal ${goal.id} is ${goal.status} and can start a run, so pause it first. Its title is "${goal.title}".`;
  }
  create(input: CreateGoal, admit?: () => void, criteria?: CriterionInput[], promote?: true) {
    const request = parseCreateGoal(input);
    const payload = criteria ? { ...request, criteria, ...(promote ? { promote } : {}) } : request;
    const paths = criteria ? inputPinPaths(criteria) : [];
    const resolving = paths.length === 0 || this.records.has(request.requestId) ? undefined
      : creationPins(this.config.projects.find(value => value.id === request.projectId), request.projectId, criteria!, promote, paths, this.pinReader);
    const queued = (pins?: PinResolution) => this.enqueue(request.requestId, () => {
      const fingerprint = digest(payload), prior = this.records.get(request.requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new TeamError(409, "request-conflict", "This request ID belongs to a different goal.");
        return withValidGoalDigest(prior.goal, prior.digestOrigin);
      }
      admit?.();
      if (!this.enabled()) throw new TeamError(409, "goals-not-configured", "Configure a team lineup with a strong coordinator and reviewer before starting a goal.");
      if (Buffer.byteLength(JSON.stringify(payload)) > SHARED_INPUT_LIMITS.goalPayloadBytes) throw new TeamError(409, "goal-too-large", "Keep the goal and evidence below 40 KiB. Link to longer source material.");
      const project = this.config.projects.find(value => value.id === request.projectId);
      if (!project?.team || (!project.team.checks.length && !project.team.establishChecks)) throw new TeamError(409, "goal-project-not-configured", "Configure required checks or authorize the team to establish them before a goal can start.");
      if (request.linearIssueId && !project.linear) throw new TeamError(409, "linear-not-configured", "Configure Linear for this project before linking an issue.");
      const start = startMode(project, this.config.teams?.lineup); if (request.standing && start.mode !== "autonomous")
        throw new TeamError(409, "standing-requires-autonomy", start.reason ? "A standing goal needs an evaluator: no lineup profile of a model family other than the coordinator's can evaluate it. Add one to the lineup's evaluators, or start a finite goal." : "A standing goal needs an autonomous project. Start a finite goal, or make the project autonomous first.");
      if (request.standing && Buffer.byteLength(request.objective) > runObjectiveLimitBytes)
        throw new TeamError(400, "standing-objective-too-large", `A standing goal's objective must fit in ${runObjectiveLimitBytes.toLocaleString("en-US")} bytes of UTF-8. Shorten it and start the goal again.`);
      if (request.standing?.base === "best" && project.team.delivery)
        throw new TeamError(409, "best-base-delivery", "This project has a delivery policy, so a goal here cannot start from its best cycle. Leave the base at latest, or set the project's delivery to review first.");
      if (criteria !== undefined) creationGate(project, criteria, promote);
      const { requestId, parallelism: _legacyParallelism, ...fields } = request;
      const createdAt = now();
      const cursor = request.standing?.wakeOn ? this.signalHead() : undefined;
      const stored: Stored = { fingerprint, receipts: {}, goal: {
        ...fields, parallelism: 4, maxTotalMinutes: request.maxTotalMinutes ?? request.maxMinutes, linearTracking: Boolean(project.linear), id: requestId, revision: 1, status: "running", createdAt, updatedAt: createdAt,
        deadlineAt: new Date(Date.parse(createdAt) + request.maxMinutes * 60000).toISOString(),
        ceilingAt: new Date(Date.parse(createdAt) + (request.maxTotalMinutes ?? request.maxMinutes) * 60000).toISOString(),
        lineup: structuredClone(this.config.teams!.lineup!), autonomy: start.mode, cycles: [], memberCount: 0, steering: [], events: [], outcomes: [],
        ...(cursor !== undefined ? { signalCursor: cursor } : {}),
      } };
      const relay = beginRelay(project.team.optimizationRelay);
      if (relay) stored.relay = relay;
      { const note = goalObjectiveNote(stored, createGoalObjective(stored, createdAt, criteria && { inputs: criteria, ...(promote ? { promote } : {}), context: { configured: project.team!.checks, requestId, at: createdAt, ...(pins ? { pins } : {}) } })); if (note) this.event(stored, note); }
      if (start.reason) this.event(stored, autonomyStartEvent("goal", start.reason));
      this.event(stored, request.standing
        ? `Standing goal approved. A cycle starts now and then every ${request.standing.cadenceMinutes} minutes, each within its own time and attempt limits.`
        : "Goal approved. The coordinator can select and build work within its scope and limits.");
      putSealedReceipt(stored.receipts, requestId, { digest: fingerprint, action: "create", revision: 1, at: createdAt, pinned: true }); this.save(stored); this.records.set(requestId, stored);
      stored.goal.linear = this.linear?.updateGoal(stored.goal, stored.goal.linearTracking === true); this.save(stored);
      this.onCreated?.(stored.goal);
      return withValidGoalDigest(stored.goal, stored.digestOrigin);
    });
    return this.pendingCreates.track(request.requestId, [request.projectId], resolving ? resolving.then(queued) : queued());
  }
  private replay(stored: Stored, action: string, body: { requestId: string }) {
    return matchOrMigrateSealedReceipt(stored.receipts, body.requestId, digest({ action, ...body }), action, stored.goal.revision, "This request ID belongs to a different goal action.", () => this.save(stored));
  }
  private validateAction(stored: Stored, body: Action) {
    if (body.revision !== stored.goal.revision) throw new TeamError(409, "stale-goal-revision", "The goal changed. Refresh it before sending this action.");
    if (stored.control) throw new TeamError(409, "goal-control-pending", "The previous goal action is still being applied.");
  }
  private admit(stored: Stored, action: string, body: Action & object) {
    this.validateAction(stored, body);
    stored.goal.revision++;
    putSealedReceipt(stored.receipts, body.requestId, { digest: digest({ action, ...body }), action, revision: stored.goal.revision, at: now() });
  }
  private setControl(stored: Stored, action: PendingControl["action"], options: { text?: string; halt?: HaltRunMark } = {}) {
    if (!stored.goal.activeTeamId) return;
    let team: TeamView;
    try { team = this.teams.get(stored.goal.activeTeamId); }
    catch (error) {
      if (error instanceof TeamError && error.code === "team-not-found") {
        if (stored.goal.cycles.some(cycle => cycle.teamId === stored.goal.activeTeamId && cycle.status === "cancelled"))
          stored.goal.activeTeamId = undefined;
        return;
      }
      throw error;
    }
    if (["ready-for-review", "merged", "no-change", "cancelled", "blocked"].includes(team.status)) return;
    stored.control = { action, requestId: randomUUID(), teamId: team.id, revision: team.revision, ...options };
  }
  pause(id: string, input: Action) { return this.action(id, "pause", goalActionSchema.parse(input)); }
  resume(id: string, input: Action) { return this.action(id, "resume", goalActionSchema.parse(input)); }
  cancel(id: string, input: Action) { return this.action(id, "cancel", goalActionSchema.parse(input)); }
  cancelReleasedRun(teamId: string, body: Action) { return cancelReleasedGoalRun({ records: this.records, terminal, teams: this.teams,
    enqueue: (id, task) => this.enqueue(id, task), refresh: (stored, team) => this.refresh(stored, team), event: (stored, text) => this.event(stored, text), save: stored => this.save(stored) }, teamId, body); }
  private action(id: string, action: "pause" | "resume" | "cancel", body: Action) {
    return this.enqueue(id, () => {
      const stored = this.record(id), goal = stored.goal;
      if (this.replay(stored, action, body)) return withValidGoalDigest(goal, stored.digestOrigin);
      if (action !== "cancel" && terminal.has(goal.status)) throw new TeamError(409, "goal-not-running", "This goal has stopped. Start a new goal to approve more work.");
      if (action === "resume" && goal.status !== "paused") throw new TeamError(409, "goal-not-paused", "Only a paused goal can resume.");
      if (action === "resume" && goal.standing && autonomyOf(this.config.projects.find(value => value.id === goal.projectId)) !== "autonomous")
        throw new TeamError(409, "standing-requires-autonomy", "This standing goal can resume only after its project is autonomous again.");
      if (action === "resume" && !goal.standing && Date.now() >= Date.parse(goal.deadlineAt)) throw new TeamError(409, "goal-deadline", "This goal's time limit has expired. Extend it or start a new goal to approve more time.");
      this.commit(stored, draft => {
        if (action !== "resume" && body.revision === draft.goal.revision) supersedeWaiting(draft, `The owner's ${action}`, { event: text => this.event(draft, text) });
        this.admit(draft, action, body);
        draft.goal.status = action === "pause" ? "paused" : action === "cancel" ? "cancelled" : "running";
        if (draft.goal.standing) { draft.goal.reasonCode = undefined; if (action === "resume") draft.goal.failedCycles = 0; }
        this.setControl(draft, action);
        draft.goal.reason = action === "resume" ? undefined : draft.control ? stoppingReason : ownerStopReason[action];
        this.event(draft, `Goal ${action === "pause" ? "paused" : action === "resume" ? "resumed" : "cancelled"}.`);
      });
      return withValidGoalDigest(stored.goal, stored.digestOrigin);
    });
  }
  haltPause(mark: HaltMark, covers: HaltCovers): Promise<HaltOutcome[]> {
    const pausable = (goal: ProductGoal) => goal.status === "running" || goal.status === "needs-input";
    const task: Promise<HaltOutcome[]> = pauseWithPendingCreates<HaltOutcome>(this.pendingCreates, this.records, covers, id => this.enqueue(id, async () => {
      const stored = this.records.get(id);
      if (!stored) return undefined;
      const goal = stored.goal;
      if (!pausable(goal) || !covers([goal.projectId], goal.id)) return undefined;
      try {
        if (stored.control?.action === "steer" && !await this.applyControl(stored) && !stored.control?.waiting) throw new TeamError(409, "goal-control-pending", "The previous goal action is still being applied.");
        if (!pausable(goal)) return undefined;
        supersedeWaiting(stored, "The halt", { event: text => this.event(stored, text) });
        goal.revision++; goal.status = "paused"; goal.reason = mark.reason;
        const token = randomUUID();
        this.setControl(stored, "pause", { halt: { token, reason: mark.reason } });
        const sent = stored.control?.halt?.token === token ? { run: { teamId: stored.control.teamId, token } } : {};
        stored.ownerHalt = { haltId: mark.haltId, revision: goal.revision, ...sent };
        this.event(stored, `Goal paused: ${mark.reason}`); this.save(stored);
        return { kind: "goal", id: goal.id, title: goal.title, result: "paused" } satisfies HaltOutcome;
      } catch (error) { return pauseFailure("goal", goal.id, goal.title, error); }
    })).finally(() => { this.activeTicks.delete(task); });
    this.activeTicks.add(task);
    return task;
  }
  async haltResume(haltId: string, heldBy: HaltHeldBy, keep: boolean): Promise<HaltOutcome[]> {
    const ids = [...this.records.keys()];
    const outcomes = await Promise.all(ids.map(id => this.enqueue<HaltOutcome | undefined>(id, async () => {
      const stored = this.records.get(id);
      if (!stored) return undefined;
      const goal = stored.goal, mark = stored.ownerHalt, base = { kind: "goal" as const, id: goal.id, title: goal.title };
      if (mark?.haltId !== haltId) return undefined;
      const refuse = async (reason: string): Promise<HaltOutcome> => {
        await this.settleHaltRun(stored, mark, releaseRefusal(reason));
        stored.ownerHalt = undefined; goal.reason = releaseRefusal(reason); this.save(stored);
        return { ...base, result: "refused", reason };
      };
      try {
        if (goal.status !== "paused" || goal.revision !== mark.revision) {
          if (goal.status === "paused" && isHaltReason(goal.reason)) goal.reason = LEFT_PAUSED;
          if (goal.status === "paused") await this.settleHaltRun(stored, mark, goal.reason ?? LEFT_PAUSED);
          stored.ownerHalt = undefined; this.save(stored);
          return { ...base, result: "left", reason: LEFT_AS_IS } satisfies HaltOutcome;
        }
        if (keep) {
          await this.settleHaltRun(stored, mark, KEPT_PAUSED);
          stored.ownerHalt = undefined; goal.reason = KEPT_PAUSED; this.save(stored);
          return { ...base, result: "kept", reason: KEPT_PAUSED } satisfies HaltOutcome;
        }
        if (stored.control && !await this.applyControl(stored)) return await refuse("The previous goal action is still being applied.");
        const other = heldBy([goal.projectId]);
        if (other) {
          stored.ownerHalt = { ...mark, haltId: other.haltId, revision: goal.revision }; goal.reason = other.reason; this.save(stored);
          return { ...base, result: "held", reason: STILL_HALTED } satisfies HaltOutcome;
        }
        if (goal.standing && autonomyOf(this.config.projects.find(value => value.id === goal.projectId)) !== "autonomous") return await refuse("This standing goal can resume only after its project is autonomous again.");
        if (!goal.standing && Date.now() >= Date.parse(goal.deadlineAt)) return await refuse("This goal's time limit has expired. Extend it or start a new goal to approve more time.");
        goal.revision++; goal.status = "running"; goal.reason = undefined;
        this.setControl(stored, "resume");
        stored.ownerHalt = undefined;
        this.event(stored, "Goal resumed: the owner released the halt."); this.save(stored);
        return { ...base, result: "resumed" } satisfies HaltOutcome;
      } catch (error) { return await refuse(error instanceof Error ? error.message : "The goal could not resume."); }
    })));
    return outcomes.filter((item): item is HaltOutcome => item !== undefined);
  }
  private async settleHaltRun(stored: Stored, mark: NonNullable<Stored["ownerHalt"]>, reason: string) {
    const run = mark.run;
    if (!run) return;
    if (stored.control?.halt?.token === run.token) stored.control = { ...stored.control, halt: { token: run.token, reason } };
    try { await this.teams.haltSettleChild(run.teamId, run.token, reason); }
    catch (error) {
      if (error instanceof TeamError && error.code === "team-not-found") return;
      this.event(stored, `The halt's reason on the goal's run could not be updated: ${error instanceof Error ? error.message : "the run could not be reached."}`);
    }
  }
  private async finishExtension(stored: Stored, intent: GoalExtensionIntent) {
    try {
      let effective = intent.teamId ? this.teams.goalExtension(intent.teamId, intent.requestId) : undefined;
      if (!effective) {
        this.validateExtension(stored, intent);
        if (intent.teamId !== stored.goal.activeTeamId) throw new TeamError(409, "goal-extension-stale", "The active team changed before the time extension could be applied.");
        const target = intent.targetDeadlineAt && intent.targetCeilingAt
          ? { deadlineAt: intent.targetDeadlineAt, ceilingAt: intent.targetCeilingAt } : undefined;
        if (intent.teamId) effective = await this.teams.extendGoalTime(intent.teamId, intent.requestId, intent.minutes, stored.goal.deadlineAt, ceilingOf(stored.goal), target);
        else {
          if (!target) throw new TeamError(409, "goal-extension-pending", "The pending time extension has no recorded target.");
          effective = { ...target, stopReason: undefined };
        }
      }
      const next = structuredClone(stored), goal = next.goal;
      const wasDeadlineStopped = goal.stopReason === "deadline" || effective.stopReason === "deadline";
      goal.deadlineAt = new Date(Math.max(Date.parse(goal.deadlineAt), Date.parse(effective.deadlineAt))).toISOString();
      goal.ceilingAt = new Date(Math.max(Date.parse(ceilingOf(goal)), Date.parse(effective.ceilingAt), Date.parse(goal.deadlineAt))).toISOString();
      if (goal.revision === intent.revision) {
        if (goal.status === "limit-reached" && wasDeadlineStopped) { goal.status = "running"; goal.reason = undefined; }
        if (wasDeadlineStopped && intent.teamId) goal.deadlineContinuation = true;
        else if (!intent.teamId) goal.deadlineContinuation = false;
        if (goal.stopReason === "deadline") goal.stopReason = undefined;
      }
      goal.revision++; putSealedReceipt(next.receipts, intent.requestId, { digest: intent.fingerprint, action: "extend", revision: goal.revision, at: now(), ...(intent.requestDigest ? { requestDigest: intent.requestDigest } : {}), ...(intent.subject ? { subject: intent.subject } : {}), ...(intent.role ? { role: intent.role } : {}) });
      if (intent.failures) this.event(next, "The pending time extension recovered successfully.");
      this.event(next, `The owner extended the time limit by ${intent.minutes} minutes.`);
      next.extensionIntent = undefined;
      this.save(next); Object.assign(stored, next);
      return withValidGoalDigest(goal, next.digestOrigin);
    } catch (error) {
      if (error instanceof TeamError) {
        stored.extensionIntent = undefined;
        this.event(stored, `The time extension was ${intent.failures ? "abandoned" : "rejected"}: ${error.message}`);
      } else {
        intent.failures = (intent.failures ?? 0) + 1;
        if (intent.failures === 1) this.event(stored, `The time extension could not be recorded. Recovery will retry, up to ${maxExtensionFailures} failed attempts; goal controls remain available.`);
        if (intent.failures >= maxExtensionFailures) {
          const applied = intent.teamId && this.teams.goalExtension(intent.teamId, intent.requestId);
          if (!applied) stored.extensionIntent = undefined;
          if (intent.failures === maxExtensionFailures) this.event(stored, applied
            ? `Automatic time extension recovery was abandoned after ${maxExtensionFailures} failed attempts. The team receipt is retained; retry the same request to reconcile it.`
            : `The time extension was abandoned after ${maxExtensionFailures} failed attempts. Submit a new extension request to try again.`);
        }
      }
      this.save(stored);
      throw error;
    }
  }
  private validateExtension(stored: Stored, body: Action) {
    const goal = stored.goal;
    this.validateAction(stored, body);
    const timeStopped = goal.status === "limit-reached" && goal.stopReason === "deadline";
    if (!timeStopped && !["running", "needs-input", "paused"].includes(goal.status)) throw new TeamError(409, "goal-not-extendable", "Only a goal that reached its time limit, or one still running, can be extended.");
    if (goal.standing && !goal.activeTeamId) throw new TeamError(409, "goal-not-extendable", "A standing goal has no time limit between cycles. An extension applies to the current cycle only.");
    if (stored.launch) throw new TeamError(409, "goal-launch-pending", "The next feature is being attached. Retry the extension after it appears.");
  }
  private async recoverExtension(stored: Stored) {
    if (!stored.extensionIntent || (stored.extensionIntent.failures ?? 0) >= maxExtensionFailures) return;
    try { await this.finishExtension(stored, stored.extensionIntent); }
    catch { }
  }
  extend(id: string, input: Action & { minutes: number }) {
    const body = goalExtendSchema.parse(input);
    return this.enqueue(id, async () => {
      const stored = this.record(id), goal = stored.goal;
      const fingerprint = digest({ action: "extend", ...body });
      if (stored.extensionIntent) {
        if (stored.extensionIntent.requestId.toLowerCase() !== body.requestId.toLowerCase() || stored.extensionIntent.fingerprint !== fingerprint)
          throw new TeamError(409, "goal-extension-pending", "The previous time extension is still being applied.");
        assertGoalExtensionOwner(stored.extensionIntent, body.requestId);
        return this.finishExtension(stored, stored.extensionIntent);
      }
      if (this.replay(stored, "extend", body)) return withValidGoalDigest(goal, stored.digestOrigin);
      this.validateExtension(stored, body);
      const ctx = currentOperationContext();
      const intent: GoalExtensionIntent = { ...body, fingerprint, ...(goal.activeTeamId ? { teamId: goal.activeTeamId } : {}), ...(ctx?.operationId === body.requestId.toLowerCase() ? { ...(ctx.requestDigest ? { requestDigest: ctx.requestDigest } : {}), ...(ctx.subject ? { subject: ctx.subject } : {}), ...(ctx.role ? { role: ctx.role } : {}) } : {}) };
      if (!intent.teamId) {
        intent.targetDeadlineAt = new Date(Math.max(Date.now(), Date.parse(goal.deadlineAt)) + body.minutes * 60000).toISOString();
        intent.targetCeilingAt = new Date(Math.max(Date.parse(ceilingOf(goal)), Date.parse(intent.targetDeadlineAt))).toISOString();
      }
      this.commit(stored, draft => { draft.extensionIntent = intent; });
      return this.finishExtension(stored, stored.extensionIntent!);
    });
  }
  steer(id: string, input: Action & { text: string }) {
    const body = goalSteerSchema.parse(input);
    return this.enqueue(id, () => {
      const stored = this.record(id), goal = stored.goal;
      if (this.replay(stored, "steer", body)) return withValidGoalDigest(goal, stored.digestOrigin);
      if (!["running", "needs-input"].includes(goal.status)) throw new TeamError(409, "goal-not-running", "Resume the goal before sending direction, or start a new goal if it has stopped.");
      if (stored.launch) throw new TeamError(409, "goal-launch-pending", "The next feature is being attached. Retry this direction after it appears.");
      if (goal.steering.length >= SHARED_INPUT_LIMITS.steeringEntries || Buffer.byteLength([goal.objective, ...goal.steering.map(item => `User direction: ${item.text}`), `User direction: ${body.text}`].join("\n\n")) > SHARED_INPUT_LIMITS.goalSteeringBytes)
        throw new TeamError(409, "goal-steering-limit", "Start a new goal with consolidated directions.");
      this.commit(stored, draft => {
        this.admit(draft, "steer", body);
        if (draft.goal.activeTeamId && this.teams.hasDeliveryAttempt(draft.goal.activeTeamId)) throw new TeamError(409, "delivery-reconciliation-required", "The goal's active run has started its delivery, so this direction cannot change it. If the goal still runs when the delivery has ended, send the direction again. Otherwise start a new goal for further changes.");
        draft.goal.steering.push({ text: body.text, revision: draft.goal.revision, at: now() });
        { const note = goalObjectiveNote(draft, steerGoalObjective(draft, body.requestId, now())); if (note) this.event(draft, note); }
        if (draft.goal.standing && !draft.goal.activeTeamId) draft.goal.pendingWake = { ...(draft.goal.pendingWake ?? { signals: [], dropped: 0, since: now() }), owner: true };
        this.setControl(draft, "steer", { text: body.text });
        this.event(draft, "Direction recorded. The approved scope and execution limits remain in force.");
      });
      return withValidGoalDigest(stored.goal, stored.digestOrigin);
    });
  }
  objectiveRecord(id: string, version?: number) { return goalObjectiveView(this.record(id), version); }
  relayStatus(id: string) { return relayStatus(this.record(id)); }
  relayCalibration(id: string, evaluator: string) { return this.teams.relayCalibration({ owner: this.record(id), evaluator }); }
  metrics(id: string) {
    const { goal, metrics } = this.record(id);
    return goalMetricsRead(metrics, goal.cycles, this.config.projects.find(value => value.id === goal.projectId)?.team?.checks ?? []);
  }
  async correctObjective(id: string, input: unknown): Promise<ObjectiveRecordView> {
    const parsed = correctionSchema.safeParse(input);
    if (!parsed.success) throw objectiveError("objective-op-invalid");
    const body = parsed.data, paths = correctionPinPaths(body.ops);
    const peek = paths.length === 0 ? undefined : this.record(id);
    const pins = peek && await correctionPins(peek, this.config.projects.find(value => value.id === peek.goal.projectId), body, paths, this.replay(peek, "record", body), this.pinReader);
    return this.enqueue(id, () => {
      const stored = this.record(id), goal = stored.goal;
      if (this.replay(stored, "record", body)) return goalObjectiveView(stored);
      const project = this.config.projects.find(value => value.id === goal.projectId);
      correctionGate(project, body);
      const next = correctGoalObjective(stored, body, { configured: project?.team?.checks ?? [], requestId: body.requestId, at: now(), rating: ratingStamp(goal), ...(pins ? { pins } : {}) });
      const draft: Stored = { ...stored, goal: { ...goal, events: [...goal.events] }, receipts: { ...stored.receipts }, objectiveRecord: next };
      putSealedReceipt(draft.receipts, body.requestId, { digest: digest({ action: "record", ...body }), action: "record", revision: draft.goal.revision, at: now() });
      this.event(draft, correctionEvent(next.version));
      this.save(draft);
      this.records.set(id, draft);
      return recordView(next);
    });
  }
  outcome(id: string, input: GoalOutcomeInput) {
    const body = goalOutcomeSchema.parse(input);
    return this.enqueue(id, () => {
      const stored = this.record(id), goal = stored.goal;
      if (this.replay(stored, "outcome", body)) return withValidGoalDigest(goal, stored.digestOrigin);
      if (!terminal.has(goal.status) || goal.activeTeamId || stored.control || stored.launch)
        throw new TeamError(409, "goal-still-active", "Stop the active work before recording a product outcome.");
      assertVerdictAnswer(goal, body, Date.now());
      this.commit(stored, draft => {
        this.admit(draft, "outcome", body);
        draft.goal.outcomes.push({ result: body.result, summary: body.summary, evidence: body.evidence, at: now(), revision: draft.goal.revision, ...(body.verdictId ? { verdictId: body.verdictId } : {}) });
        answerProvisional(draft.goal);
        if (body.result === "achieved") draft.goal.status = "achieved";
        else if (body.continue) { const note = continueGoal(draft, body, now()); if (note) this.event(draft, note); }
        else if (draft.goal.status === "achieved") draft.goal.status = draft.goal.cycles.some(cycle => ["ready-for-review", "merged"].includes(cycle.status)) ? "ready-for-review" : "no-opportunity";
        this.event(draft, body.continue ? CONTINUE_EVENT : "A user recorded a product outcome with supporting evidence.");
      });
      return withValidGoalDigest(stored.goal, stored.digestOrigin);
    });
  }
  start() {
    if (this.timer || this.closed) return;
    const tick = () => {
      if (this.tickQueued || this.closed) return;
      this.tickQueued = true;
      const ids = [...this.records.keys()];
      const run = mapConcurrent(ids, 8, id => this.enqueue(id, async () => {
        const stored = this.records.get(id);
        if (!stored || this.closed) return;
        try { await this.step(stored); }
        catch (error) {
          if (this.closed) return;
          const reason = error instanceof TeamError ? error.message : "The goal could not advance. Its work and evidence remain available.";
          if (stored.goal.status !== "blocked" || stored.goal.reason !== reason) this.event(stored, reason);
          if (!["paused", "cancelled", "limit-reached"].includes(stored.goal.status)) this.block(stored, reason);
          else stored.goal.reason = reason;
          try { this.save(stored); } catch {}
        }
      })).catch(() => {}).finally(() => { this.tickQueued = false; this.activeTicks.delete(run); });
      this.activeTicks.add(run);
    };
    this.timer = setInterval(tick, 500); this.timer.unref(); tick();
  }
  async close() {
    this.closed = true; this.unsubscribeBus?.(); this.unsubscribeBus = undefined;
    if (this.timer) clearInterval(this.timer);
    while (this.activeTicks.size > 0) await Promise.allSettled([...this.activeTicks]);
    await this.queues.drain();
  }
  async idle(): Promise<void> {
    while (this.activeTicks.size > 0 || this.queues.size > 0) {
      if (this.activeTicks.size > 0) await Promise.allSettled([...this.activeTicks]);
      if (this.queues.size > 0) await this.queues.settle();
    }
  }
  private refresh(stored: Stored, team: TeamView) {
    const cycle = stored.goal.cycles.find(value => value.teamId === team.id)!;
    const late = refreshCycleVerdict(stored.goal, cycle, team);
    Object.assign(cycle, { status: team.status, memberCount: team.members.length - readMemberAttempts(team), baseCommit: team.baseCommit, headCommit: team.headCommit, branch: team.branch, workspace: team.workspace, brief: team.brief, reason: team.reason });
    if (late) this.event(stored, LATE_RECEIPT_EVENT);
    if (needsUsageSnapshot(team, cycle)) cycle.usage = cycleUsageSnapshot(team.usage);
    else delete cycle.usage;
    if (["ready-for-review", "merged", "no-change", "blocked", "cancelled"].includes(team.status)) cycle.finishedAt ??= now();
    stored.goal.memberCount = stored.goal.cycles.reduce((sum, value) => sum + value.memberCount, 0) + (stored.goal.foldedMembers ?? 0);
  }
  private teamExtendable(stored: Stored) {
    if (!stored.goal.activeTeamId) return false;
    let team: TeamView;
    try { team = this.teams.get(stored.goal.activeTeamId); }
    catch (error) { if (error instanceof TeamError && error.code === "team-not-found") return false; throw error; }
    const context = team.goal;
    return Boolean(context?.extendMinutes && context.ceilingAt && Date.now() < Date.parse(context.ceilingAt));
  }
  private async applyControl(stored: Stored) {
    const control = stored.control;
    if (!control) return true;
    const body = { requestId: control.requestId, revision: control.revision };
    try {
      await deliverControl(this.teams, control, body);
    } catch (error) {
      if (this.closed) return false;
      if (!(error instanceof TeamError)) throw error;
      if (["members-stopping", "team-operation-running"].includes(error.code)) return false;
      if (dropLateSteer(stored, error, { event: text => this.event(stored, text), save: () => this.save(stored) })) return true;
      if (holdForStoppedCommand(stored, control, error, { event: text => this.event(stored, text), save: () => this.save(stored) })) return false;
      if (error.code === "stale-team-revision" && ["pause", "cancel"].includes(control.action)) {
        let team: TeamView;
        try { team = this.teams.get(control.teamId); }
        catch (missing) {
          if (missing instanceof TeamError && missing.code === "team-not-found") {
            stored.control = undefined;
            if (stored.goal.activeTeamId === control.teamId && stored.goal.cycles.some(cycle => cycle.teamId === control.teamId && cycle.status === "cancelled"))
              stored.goal.activeTeamId = undefined;
            this.save(stored); return true;
          }
          throw missing;
        }
        stored.control = { ...control, requestId: randomUUID(), revision: team.revision };
        this.save(stored); return false;
      }
      if (error.code === "team-not-found") {
        stored.control = undefined;
        if (stored.goal.activeTeamId === control.teamId && stored.goal.cycles.some(cycle => cycle.teamId === control.teamId && cycle.status === "cancelled"))
          stored.goal.activeTeamId = undefined;
        this.save(stored); return true;
      }
      stored.control = undefined;
      if (!["paused", "cancelled", "limit-reached"].includes(stored.goal.status)) this.block(stored, error.message);
      else stored.goal.reason = error.message;
      this.event(stored, `The goal action could not be applied: ${error.message}`); this.save(stored); return false;
    }
    if (this.closed) return false;
    stored.control = undefined; this.save(stored); return true;
  }
  private async launch(stored: Stored) {
    const pending = stored.launch!;
    const existing = this.runCreated(pending.request.requestId);
    if (!existing) { pending.context.previousWork = formatPreviousWork(stored.goal, stored.digestOrigin, pending.context.parentRunId); this.save(stored); }
    const gate = existing ? undefined : prepareRelay(stored, pending, this.config, this.teams, () => this.save(stored), id => this.records.get(id));
    let team: TeamView;
    try { team = await this.teams.createForGoal(pending.request, pending.context, stored.goal.lineup, stored.goal.linearTracking === true, autonomyOf(pending), gate); }
    catch (error) {
      if (this.closed || !stored.goal.standing || !retryableCreationFailure(error) || this.runCreated(pending.request.requestId)) throw error;
      const reason = `The next cycle's run could not be created: ${(error as Error).message} The goal retries in a minute.`;
      if (stored.goal.reason !== reason) this.event(stored, reason);
      stored.goal.reason = reason;
      stored.launchRetryAt = new Date(Date.now() + launchRetryMs).toISOString();
      this.withdrawLaunch(stored);
      return;
    }
    if (this.closed) return;
    if (stored.launchRetryAt) { stored.launchRetryAt = undefined; stored.goal.reason = undefined; }
    if (stored.relay && pending.relay) confirmRelay(stored.relay, pending.relay, team);
    if (!stored.goal.cycles.some(cycle => cycle.teamId === team.id)) {
      stored.goal.cycles.push(this.cycleEntry(stored.goal, team, pending));
      if (stored.goal.standing) foldCycles(stored, cycle => this.foldedRollup(cycle));
    }
    stored.goal.activeTeamId = team.id; stored.goal.stopReason = undefined; stored.goal.deadlineContinuation = false; stored.launch = undefined;
    this.event(stored, `Started feature ${pending.context.cycle}. The coordinator will inspect evidence before choosing work.`);
    this.refresh(stored, team); this.save(stored);
  }
  private async step(stored: Stored) {
    if (this.closed) return;
    await this.recoverExtension(stored);
    const goal = stored.goal;
    this.closeStaleBlocked(stored);
    goal.linear = this.linear?.updateGoal(goal, goal.linearTracking === true) ?? goal.linear;
    if (goal.linear?.status === "blocked" && !terminal.has(goal.status)) {
      const reason = goal.linear.reason ?? "The Linear issue no longer matches this approved goal. Review it before starting another goal.";
      this.block(stored, reason); this.setControl(stored, "cancel"); this.event(stored, reason);
    }
    this.save(stored);
    const filled = fillBounds(stored, (run, head) => this.teams.reviewedMetricBounds?.(run, head));
    if (filled) { settleBest(stored, this.teams, filled.run, filled.head); this.save(stored); }
    const inbox = goal.standing ? this.readWake(stored) : "current";
    const trackingReady = !goal.linear || goal.linear.status === "synced";
    if (trackingReady && goal.reason?.startsWith(trackingHoldPrefix)) { goal.reason = undefined; this.save(stored); }
    if (goal.activeTeamId) {
      let team: TeamView | undefined;
      try { team = this.teams.get(goal.activeTeamId); }
      catch (error) { if (!(error instanceof TeamError) || error.code !== "team-not-found") throw error; }
      if (team) {
        const deadlineApproved = Boolean(team.goal?.extendMinutes) || Boolean(team.goal?.ownerExtendedDeadlineAt);
        if (deadlineApproved && team.goal?.deadlineAt && Date.parse(team.goal.deadlineAt) > Date.parse(goal.deadlineAt)) {
          const minutes = Math.round((Date.parse(team.goal.deadlineAt) - Date.parse(goal.deadlineAt)) / 60000);
          goal.deadlineAt = team.goal.deadlineAt;
          if (team.goal.ceilingAt && (!goal.ceilingAt || Date.parse(team.goal.ceilingAt) > Date.parse(goal.ceilingAt))) goal.ceilingAt = team.goal.ceilingAt;
          this.event(stored, `The active team extended the time limit by ${minutes} minutes under the approved extension policy.`);
          this.save(stored);
        }
      }
    }
    const teamDecides = ["running", "needs-input"].includes(goal.status) && this.teamExtendable(stored);
    if (goal.standing) this.stopExpiredCycle(stored, teamDecides);
    else if (["running", "needs-input", "paused"].includes(goal.status) && Date.now() >= Date.parse(goal.deadlineAt) && !teamDecides) {
      goal.status = "limit-reached"; goal.stopReason = "deadline"; goal.deadlineContinuation = true; goal.reason = timeLimitReason;
      this.setControl(stored, "cancel"); this.event(stored, goal.reason); this.save(stored);
    }
    if (stored.launch) {
      if ((goal.standing || goal.cycles.at(-1)?.class === "failed") && !this.runCreated(stored.launch.request.requestId)) this.withdrawLaunch(stored);
      else if (goal.status === "paused" || terminal.has(goal.status)) {
        try {
          const team = this.teams.get(stored.launch.request.requestId);
          if (!goal.cycles.some(cycle => cycle.teamId === team.id)) goal.cycles.push(this.cycleEntry(goal, team, stored.launch));
          goal.activeTeamId = team.id; this.setControl(stored, goal.status === "paused" ? "pause" : "cancel");
        } catch (error) { if (!(error instanceof TeamError) || error.code !== "team-not-found") throw error; }
        stored.launch = undefined; this.save(stored);
      } else if (trackingReady) await this.launch(stored);
      else this.holdForTracking(stored);
    }
    if (!await this.applyControl(stored) || this.closed) return;
    if (goal.activeTeamId) {
      const team = this.teamOf(goal.activeTeamId);
      if (!team) {
        const cycle = goal.cycles.find(value => value.teamId === goal.activeTeamId);
        if (cycle?.status === "cancelled" || cycle?.class === "failed") {
          goal.activeTeamId = undefined;
          if (goal.standing) this.settleCycle(stored, cycle);
          else if (["running", "needs-input"].includes(goal.status)) {
            recordGoalDigest(stored, cycle);
            const deadlineStopped = goal.stopReason === "deadline" || goal.deadlineContinuation === true;
            const extendedDeadline = deadlineStopped && goal.deadlineContinuation === true && Date.now() < Date.parse(goal.deadlineAt);
            const reason = cycle.reason ?? stoppedRunReason;
            if (extendedDeadline) { goal.status = "running"; goal.reason = undefined; }
            else if (goal.stopReason) { goal.status = "limit-reached"; goal.reason = reason; }
            else this.block(stored, reason);
            if (extendedDeadline) this.event(stored, "The deadline-stopped team settled after an owner extension; the goal will continue in a new cycle.");
          }
          this.save(stored);
        }
      } else {
      this.refresh(stored, team);
      const ended = ["ready-for-review", "merged", "no-change", "blocked", "cancelled"].includes(team.status);
      if (!ended) delete stored.endedAs;
      const classified = ended && stored.endedAs?.teamId === team.id && stored.endedAs.status === team.status && stored.endedAs.headCommit === team.headCommit;
      if (ended) {
        settleMetrics(stored, team.id, this.teams.reviewedObservations?.(team.id), this.teams.reviewedMetricBounds?.(team.id));
        if (["running", "needs-input"].includes(goal.status) && ["ready-for-review", "merged", "no-change"].includes(team.status) && team.linear && team.linear.status !== "synced") {
          if (team.linear.status === "blocked") {
            const reason = team.linear.reason ?? "The feature's Linear issue no longer permits continuation.";
            this.block(stored, reason); this.event(stored, reason);
          } else { this.save(stored); return; }
        }
        if (hasDrained(team)) goal.activeTeamId = undefined;
        if (goal.standing) { if (!goal.activeTeamId) this.settleCycle(stored, goal.cycles.find(value => value.teamId === team.id)!, team); }
        else if (["running", "needs-input"].includes(goal.status) && !classified) {
          stored.endedAs = { teamId: team.id, status: team.status, headCommit: team.headCommit };
          const endedCycle = goal.cycles.find(value => value.teamId === team.id);
          if (endedCycle) recordGoalDigest(stored, endedCycle, team);
          if (team.status === "blocked" || team.status === "cancelled") {
            const deadlineStopped = team.stopReason === "deadline" || goal.stopReason === "deadline" || goal.deadlineContinuation === true;
            if (deadlineStopped) { goal.stopReason = "deadline"; goal.deadlineContinuation = true; }
            const extendedDeadline = deadlineStopped && goal.deadlineContinuation === true && Date.now() < Date.parse(goal.deadlineAt);
            const reason = team.reason ?? stoppedRunReason, after = this.afterFailure(stored, team);
            if (extendedDeadline) { goal.status = "running"; goal.reason = undefined; }
            else if (team.stopReason) { goal.status = "limit-reached"; goal.reason = reason; }
            else if (endedCycle && after.next !== "block") {
              endedCycle.class = "failed"; goal.status = "running"; goal.reason = undefined;
              this.event(stored, failedRunEvent(endedCycle.cycle, reason));
            } else this.block(stored, after.reason ?? reason);
            if (extendedDeadline) this.event(stored, "The deadline-stopped team settled after an owner extension; the goal will continue in a new cycle.");
          } else if (team.status === "no-change") {
            goal.status = goal.cycles.some(cycle => ["ready-for-review", "merged"].includes(cycle.status)) ? "ready-for-review" : "no-opportunity";
            goal.reason = team.reason ?? "The coordinator found no further work justified by the available evidence.";
          } else {
            if (provisionalStop(goal, team)) this.stopProvisional(stored);
            else {
              goal.status = "running"; goal.reason = undefined;
              this.event(stored, "A feature passed checks and independent review. The next feature will use its recorded commit.");
            }
          }
        }
      } else if (["running", "needs-input"].includes(goal.status)) {
        if (team.status === "paused") { goal.status = "paused"; goal.reason = "The active team was paused."; }
        else { goal.status = team.status === "needs-input" ? "needs-input" : "running"; goal.reason = team.reason; }
      } else if (goal.status === "paused" && goal.reason === stoppingReason && !stored.control && team.status === "paused"
        && (team.held || team.members.every(member => ["stopped", "waiting"].includes(member.status)))) {
        goal.reason = ownerStopReason.pause;
      }
      this.save(stored);
      }
    }
    for (const cycle of goal.cycles.filter(value => value.status === "cancelled")) {
      let team: TeamView;
      try { team = this.teams.get(cycle.teamId); }
      catch (error) {
        if (!(error instanceof TeamError) || error.code !== "team-not-found") throw error;
        const cleanupEvent = `The host removed cancelled goal cycle ${cycle.cycle}'s settled run record after its workspace was removed.`;
        if (!goal.events.some(event => event.text === cleanupEvent)) { this.event(stored, cleanupEvent); this.save(stored); }
        continue;
      }
      if (team.status !== "cancelled" || !team.workspaceRemovedAt) continue;
      this.refresh(stored, team);
      this.save(stored);
      try { await this.teams.removeRun(team.id); }
      catch (error) { if (!(error instanceof TeamError) || error.code !== "team-not-found") continue; }
      const cleanupEvent = `The host removed cancelled goal cycle ${cycle.cycle}'s settled run record after its workspace was removed.`;
      if (!goal.events.some(event => event.text === cleanupEvent)) { this.event(stored, cleanupEvent); this.save(stored); }
    }
    if ((goal.status === "cancelled" || goal.status === "paused") && goal.reason === stoppingReason && !goal.activeTeamId && !stored.control && !stored.launch) {
      goal.reason = ownerStopReason[goal.status === "paused" ? "pause" : "cancel"]; this.save(stored);
    }
    if (terminal.has(goal.status) || goal.status === "paused") return;
    if (goal.standing) { await this.startStandingCycle(stored, trackingReady, inbox); return; }
    const timeUp = Date.now() >= Date.parse(goal.deadlineAt) && !this.teamExtendable(stored);
    if (timeUp || (!goal.activeTeamId && goal.memberCount >= goal.maxMembers)) {
      goal.status = "limit-reached";
      goal.stopReason = timeUp ? "deadline" : "member-limit";
      goal.deadlineContinuation = timeUp;
      goal.reason = timeUp ? timeLimitReason : "The approved agent-attempt limit has been reached.";
      this.setControl(stored, "cancel"); this.event(stored, goal.reason); this.save(stored); await this.applyControl(stored); return;
    }
    const last = goal.cycles.at(-1);
    if (last?.class === "failed") {
      const { next, reason } = this.afterFailure(stored, this.teamOf(last.teamId));
      if (next === "block") { this.block(stored, reason ?? last.reason ?? stoppedRunReason); this.event(stored, goal.reason!); this.save(stored); }
      else if (next === "wait" && goal.reason !== reason) { goal.reason = reason; this.save(stored); }
      if (next !== "continue") return;
    }
    if (goal.activeTeamId) return;
    this.lateReceipt(stored, last);
    if (owedStop(goal, Boolean(stored.launch || stored.control))) { this.stopProvisional(stored); this.save(stored); return; }
    if (this.holdForDelivery(stored)) return;
    if (goal.cycles.length >= (goal.maxRuns ?? 0)) {
      goal.status = "ready-for-review"; goal.reason = "The approved feature-run limit has been reached. Review the accumulated changes; product impact has not been inferred.";
      this.event(stored, goal.reason); this.save(stored); return;
    }
    if (!trackingReady) { this.holdForTracking(stored); return; }
    const fuse = applyFuseReason(goal, this.fuse?.check({ projectId: goal.projectId }));
    if (fuse.changed) { if (fuse.wait) this.event(stored, goal.reason!); this.save(stored); }
    if (fuse.wait) return;
    goal.reason = undefined;
    await this.prepare(stored, goal.cycles.length + 1, cycleMembers(goal.maxMembers - goal.memberCount));
  }
  private teamOf(id: string): TeamView | undefined {
    try { return this.teams.get(id); }
    catch (error) { if (error instanceof TeamError && error.code === "team-not-found") return undefined; throw error; }
  }
  private afterFailure(stored: Stored, team: TeamView | undefined) {
    const project = this.config.projects.find(value => value.id === stored.goal.projectId);
    return afterFailedRun(stored.goal, project, team, Date.now());
  }
  private async prepare(stored: Stored, cycle: number, maxMembers: number, useWake = true) {
    stored.launch = cycleLaunch(stored, this.config, cycle, maxMembers, useWake, this.teams, text => this.event(stored, text));
    this.save(stored); await this.launch(stored);
  }
  private async startStandingCycle(stored: Stored, trackingReady: boolean, inbox: InboxState) {
    const goal = stored.goal, standing = goal.standing!;
    if (goal.activeTeamId || stored.launch) return;
    if (autonomyOf(this.config.projects.find(value => value.id === goal.projectId)) !== "autonomous")
      return this.hold(stored, "paused", "supervised-mode", "The project is supervised, so this standing goal paused at its cycle boundary. Resume it once the project is autonomous again.");
    if (!this.enabled()) {
      goal.status = "blocked"; goal.reason = "The host lineup no longer has a strong coordinator and reviewer. Configure one, then start a new goal.";
      this.event(stored, goal.reason); this.save(stored); return;
    }
    if ((goal.failedCycles ?? 0) >= maxFailedCycles) return this.hold(stored, "paused", "repeated-failures", repeatedFailuresReason);
    if (inbox === "behind") return;
    const last = goal.cycles.at(-1);
    let early = false;
    if (last) {
      const settled = Date.parse(last.settledAt ?? last.finishedAt ?? now());
      const woken = inbox === "current" && goal.pendingWake !== undefined && Date.now() >= settled + this.wakeGapMinutes() * 60000;
      early = Date.now() < cadenceDue(last, standing.cadenceMinutes, Date.now());
      if (early && !woken) return;
    }
    if (stored.launchRetryAt && Date.now() < Date.parse(stored.launchRetryAt)) return;
    if (!trackingReady) { this.holdForTracking(stored); return; }
    const fuse = applyFuseReason(goal, this.fuse?.check({ projectId: goal.projectId }));
    if (fuse.changed) { if (fuse.wait) this.event(stored, goal.reason!); this.save(stored); }
    if (fuse.wait) return;
    const latest = this.readWake(stored);
    if (latest === "behind" || (latest !== "current" && early)) return;
    const startedAt = Date.now();
    goal.deadlineAt = new Date(startedAt + goal.maxMinutes * 60000).toISOString();
    goal.ceilingAt = new Date(startedAt + (goal.maxTotalMinutes ?? goal.maxMinutes) * 60000).toISOString();
    goal.lineup = structuredClone(this.config.teams!.lineup!);
    await this.prepare(stored, foldedCycles(goal) + goal.cycles.length + 1, cycleMembers(goal.maxMembers), latest === "current");
  }
  private holdForTracking(stored: Stored) {
    const reason = trackingHoldReason(stored.goal.linear);
    if (stored.goal.reason === reason) return;
    stored.goal.reason = reason; this.save(stored);
  }
  private stopProvisional(stored: Stored) {
    markProvisional(stored.goal);
    this.event(stored, PROVISIONAL_EVENT);
  }
  private lateReceipt(stored: Stored, cycle: GoalCycle | undefined): void {
    const team = cycle === undefined ? undefined : this.teams.assessmentOf?.(cycle.teamId);
    if (cycle === undefined || team === undefined || !applyLateVerdict(stored.goal, cycle, team)) return;
    this.event(stored, LATE_RECEIPT_EVENT);
    this.save(stored);
  }
  async syncReceipts(): Promise<void> {
    if (this.closed) return;
    await mapConcurrent([...this.records.keys()], 8, id => this.enqueue(id, () => {
      const stored = this.records.get(id);
      if (!stored || this.closed) return;
      try { for (const cycle of stored.goal.cycles) if (cycle.assessment !== undefined) this.lateReceipt(stored, cycle); } catch {}
    }));
  }
  private holdForDelivery(stored: Stored): boolean {
    const goal = stored.goal, cycle = goal.cycles.at(-1);
    const scanned = this.config.projects.find(item => item.id === goal.projectId)?.source?.mode === "github";
    const detail = cycle?.assessment === undefined ? undefined : this.teams.verdicts?.detail(cycle.teamId);
    const holds = deliveryHold(goal, { nowMs: Date.now(), scanned, detail });
    const change = holdReasonChange(goal, holds);
    if (change === "hold") this.event(stored, DELIVERY_HOLD_REASON);
    if (change !== undefined) this.save(stored);
    return holds;
  }
  private runCreated(requestId: string) { return this.teams.goalIdOf?.(requestId) !== undefined; }
  private withdrawLaunch(stored: Stored) {
    stored.goal.pendingWake = restoreWake(stored.launch?.wake, stored.goal.pendingWake);
    stored.launch = undefined;
    this.save(stored);
  }
  private hold(stored: Stored, status: "paused" | "blocked", code: GoalReasonCode, reason: string) {
    const goal = stored.goal;
    goal.status = status; goal.reasonCode = code; goal.reason = reason;
    this.event(stored, reason); this.save(stored);
  }
  private stopExpiredCycle(stored: Stored, teamDecides: boolean) {
    const goal = stored.goal;
    if (!goal.activeTeamId || teamDecides || !["running", "needs-input", "paused"].includes(goal.status) || Date.now() < Date.parse(goal.deadlineAt)) return;
    const cycle = goal.cycles.find(value => value.teamId === goal.activeTeamId);
    if (!cycle || cycle.deadlineStop) return;
    this.setControl(stored, "cancel");
    if (stored.control?.action !== "cancel" || stored.control.teamId !== cycle.teamId) return;
    cycle.deadlineStop = { at: now(), ...(this.fuse?.check({ projectId: goal.projectId }).state === "open" ? { fuseOpen: true as const } : {}) };
    this.event(stored, `Cycle ${cycle.cycle} reached its time limit and is stopping. The goal continues with its next cycle.`);
    this.save(stored);
  }
  private settleCycle(stored: Stored, cycle: GoalCycle, team?: TeamView) {
    const goal = stored.goal;
    if (cycle.class) return;
    const ownerStop = goal.status === "paused" || goal.status === "cancelled";
    cycle.class = classifyCycle({ status: cycle.status, stopReason: team?.stopReason, blockCode: team?.blockCode, deadlineStop: cycle.deadlineStop, ownerStop,
      fuseOpen: !ownerStop && this.fuse?.check({ projectId: goal.projectId }).state === "open" });
    cycle.settledAt = now();
    recordGoalDigest(stored, cycle, team);
    this.event(stored, `Cycle ${cycle.cycle} settled as ${cycle.class}.`);
    const unresolved = team && unresolvedOperation(team, this.teams.hasDeliveryAttempt(team.id));
    if (unresolved) {
      if (terminal.has(goal.status)) this.event(stored, unresolved);
      else this.hold(stored, "blocked", "external-operation", unresolved);
      return;
    }
    const closer = cycle.class === "reviewed" && settleBestGaps(stored, this.teams, cycle.teamId, team?.headCommit);
    settleBest(stored, this.teams, cycle.teamId, team?.headCommit);
    if (cycle.class === "failed" || (cycle.class === "reviewed" && verdictFailed(cycle) && !closer)) goal.failedCycles = (goal.failedCycles ?? 0) + 1;
    else if (cycle.class !== "excluded") goal.failedCycles = 0;
    if (!["running", "needs-input"].includes(goal.status)) return;
    goal.status = "running"; goal.reason = undefined;
    if ((goal.failedCycles ?? 0) >= maxFailedCycles) this.hold(stored, "paused", "repeated-failures", repeatedFailuresReason);
  }
  private readWake(stored: Stored): InboxState {
    const goal = stored.goal, kinds = goal.standing?.wakeOn;
    if (!kinds?.length || !this.signals) return "current";
    if (goal.status === "paused" || terminal.has(goal.status)) return "unknown";
    let pending = goal.pendingWake, read: ReturnType<typeof readSignals>;
    try {
      read = readSignals(this.signals, goal.projectId, goal.signalCursor, kinds);
      if (!read) return "unknown";
      if (read.signals.length) {
        const own = new Set(goal.cycles.map(cycle => cycle.teamId));
        if (stored.launch) own.add(stored.launch.request.requestId);
        pending = addToPendingWake(pending, read.signals.filter(signal =>
          !signalRunIds(signal).some(id => own.has(id) || this.teams.goalIdOf(id) === goal.id)), now());
      }
    } catch {
      return "unknown";
    }
    const state = read.more ? "behind" : "current";
    if (read.cursor === goal.signalCursor && pending === goal.pendingWake) return state;
    goal.signalCursor = read.cursor;
    if (pending) goal.pendingWake = pending;
    this.save(stored);
    return state;
  }
  private cycleEntry(goal: ProductGoal, team: TeamView, pending: PendingLaunch): GoalCycle {
    const startedFrom = goal.standing?.base === "best" && !team.delivery ? goal.cycles.find(cycle => cycle.teamId === pending.context.parentRunId)?.cycle : undefined;
    return { teamId: team.id, cycle: pending.context.cycle, goalRevision: pending.context.revision, status: team.status, startedAt: team.createdAt, memberCount: team.members.length - readMemberAttempts(team), autonomy: autonomyOf(pending),
      ...(startedFrom ? { startedFrom } : {}), ...(goal.standing ? { lineup: structuredClone(goal.lineup) } : {}), ...(pending.wake ? { wake: cycleWakeOf(pending.wake) } : {}) };
  }
  private foldedRollup(cycle: GoalCycle): StoredRollup { try { const { usage } = this.teams.get(cycle.teamId); if (!usage.unavailable) return usage; } catch {} return snapshotRollup(cycle); }
}
