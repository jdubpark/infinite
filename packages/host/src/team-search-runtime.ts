import { randomUUID } from "node:crypto";
import type { EvidenceStore } from "./evidence/store.js";
import { searchModule, SearchProjects } from "./search-projects.js";
import { searchAssignment, searchEvents, type SearchEvidenceEvent } from "./search-events.js";
import type { SpritesService } from "./sprites/service.js";
import { searchBackend, searchBackendKey, searchBackendMatches } from "./team-search-backend.js";
import { heldRecordState } from "./objective-holder.js";
import type { GoalRecordPort } from "./objective-intent.js";
import { commandDigest } from "./objective-input.js";
import { checkLabel } from "./objective-digest.js";
import { rebuildVersion } from "./objective-record.js";
import { readSearchPins, searchPinsHold, type SearchCriterion, type SearchPins } from "./team-search-pins.js";
import { familyOf } from "./permission-families.js";
import { spareAttempts } from "./routing-rules.js";
import {
  admit,
  isOpen,
  outcomeSource,
  pendingChallengers,
  searchPolicy,
  step,
  type Admission,
  type AdmissionFacts,
  type Decision,
  type GateOutcome,
  type LeaveReason,
  type RunView,
  type SearchClass,
  type SearchEvent,
  type SearchPolicy,
  type SearchState,
  type TeamSearch,
} from "./search-engine.js";
import { taskRisk } from "./task-features.js";
import { coversPoint, eligibleImplementers, profileSupportsTrack, type TeamCommand, type TeamMember, type TeamModelProfile, type TeamRun, type TeamTask } from "./team-types.js";
import { teamPathAllowed } from "./team-workspace.js";
import type { Config, Provider } from "./types.js";

const MAX_START_HISTORY = 100;
const MAX_WIDENED_HISTORY = 10;

export type SearchHolder = {
  run: TeamRun;
  objectiveRecord?: unknown;
  prepared?: boolean;
};

export interface SearchHost {
  readonly config: Config;
  readonly sprites?: SpritesService;
  now(): string;
  limited(): ReadonlySet<Provider>;
  startCandidateIds(run: TeamRun, task: TeamTask): readonly string[];
  requiredChecks(run: TeamRun): readonly TeamCommand[] | undefined;
  freeSessionSlots(): number;
  activeWorkerCount(run: TeamRun): number;
  save(holder: SearchHolder): void;
  event(holder: SearchHolder, text: string): void;
  runCheckCommand(holder: SearchHolder, search: SearchState, command: TeamCommand, commit: string, memberId?: string): void;
  captureCandidate(holder: SearchHolder, search: SearchState, member: TeamMember, task: TeamTask): void;
  startChallengers(holder: SearchHolder, search: SearchState, task: TeamTask, launch: number, profiles: TeamModelProfile[], baseCommit: string): void;
  cancelChallengerLaunch(holder: SearchHolder, search: SearchState, launch: number): void;
  stopMember(holder: SearchHolder, member: TeamMember, reason: string): void;
  stopOperations(holder: SearchHolder, search: SearchState): void;
  integrateWinner(holder: SearchHolder, search: SearchState, member: TeamMember, task: TeamTask): void;
  releaseChampion(holder: SearchHolder, search: SearchState, member: TeamMember, task: TeamTask, state: "exhausted" | "abandoned", reason: string): void;
  isExploratoryStart?(run: TeamRun, task: TeamTask): boolean;
  close?(): void;
}

export function projectSearchConfig(run: Pick<TeamRun, "projectId" | "handoff">, config: Pick<Config, "projects">): TeamSearch | undefined {
  return run.handoff?.project?.search ?? config.projects.find(item => item.id === run.projectId)?.team?.search;
}

export class TeamSearchRuntime {
  goals?: GoalRecordPort;
  private readonly projectStarts = new Map<string, boolean[]>();
  private readonly projectWidened = new Map<string, SearchClass[]>();
  private readonly pausedProjects = new Set<string>();
  private readonly resumedSearches = new Set<string>();
  private projects?: SearchProjects;
  get searchProjects() { return this.projects; }

  useEvidence(store: EvidenceStore, runs: Iterable<SearchHolder>) {
    const module = searchModule();
    if (!store.status().modules[module.name]) store.register(module);
    this.projects = new SearchProjects(store);
    for (const holder of runs) {
      for (const search of holder.run.searches ?? []) {
        if (!isOpen(search)) this.recordOutcome(holder, search);
      }
    }
  }

  exploratory(run: TeamRun, task: TeamTask) {
    return this.projects?.exploratory(run, task);
  }

  private recordOutcome(holder: SearchHolder, search: SearchState) {
    try { this.projects?.record(holder.run.projectId, search); }
    catch {
      this.host.event(holder, "The host paused new searches. Resume search to retry the missing records.");
    }
  }

  constructor(private readonly host: SearchHost, private readonly emit?: (holder: SearchHolder, event: SearchEvidenceEvent) => void) {}

  private recordSearch(holder: SearchHolder, search: SearchState, receipt?: Extract<SearchEvent, { kind: "started" }>) {
    if (!isOpen(search)) this.recordOutcome(holder, search);
    const assignment = searchAssignment(holder.run, search);
    if (assignment && this.emit) for (const event of searchEvents(search, assignment, receipt)) this.emit(holder, event);
  }

  backendFor(run: Pick<TeamRun, "projectId" | "replay">) {
    return searchBackend(this.host.config, this.host.sprites, run);
  }

  private backendChanged(run: TeamRun, search: SearchState) {
    return run.relayApplied || !searchBackendMatches(this.host.config, this.host.sprites, run, search);
  }

  policyFor(run: Pick<TeamRun, "projectId" | "handoff">): SearchPolicy {
    return searchPolicy(projectSearchConfig(run, this.host.config));
  }

  isEnabled(run: Pick<TeamRun, "projectId" | "handoff">): boolean {
    return this.policyFor(run).mode !== "off";
  }

  hasOpenSearch(run: TeamRun, memberId?: string): boolean {
    return Boolean(run.searches?.some(item => isOpen(item) && (memberId === undefined || item.contestants.some(c => c.memberId === memberId))));
  }

  isOpenMember(run: TeamRun, memberId: string): boolean {
    return this.findOpenMemberSearch(run, memberId) !== undefined;
  }

  findMemberSearch(run: TeamRun, memberId: string, mode?: SearchState["mode"]): SearchState | undefined {
    return run.searches?.find(
      item => (mode === undefined || item.mode === mode) && item.contestants.some(c => c.memberId === memberId),
    );
  }

  findOpenMemberSearch(run: TeamRun, memberId: string, mode?: SearchState["mode"]): SearchState | undefined {
    return run.searches?.find(
      item => isOpen(item) && (mode === undefined || item.mode === mode) && item.contestants.some(c => c.memberId === memberId),
    );
  }

  close(): void {
    this.host.close?.();
  }

  hasPausedBrake(projectId: string): boolean {
    try { return this.pausedProjects.has(projectId) || this.projects?.window(projectId).paused === true; }
    catch { return true; }
  }

  outcomeSourceForTask(run: TeamRun, task: TeamTask): "search" | "production" {
    const search = run.searches?.find(item => item.decisionKey === task.id && searchAssignment(run, item)?.revision === task.revision);
    return outcomeSource(search);
  }

  widenedHistory(projectId: string): readonly SearchClass[] {
    try { return this.projects?.window(projectId).widened ?? this.projectWidened.get(projectId) ?? []; }
    catch { return []; }
  }

  startHistory(projectId: string): readonly boolean[] {
    return this.projectStarts.get(projectId) ?? [];
  }

  resolveTaskCriterion(holder: SearchHolder, task: TeamTask): SearchCriterion | undefined {
    const { run } = holder;
    const goal = run.goal, digest = goal?.record, refs = task.criterionRefs;
    if (!goal || !digest || !refs || refs.objectiveVersion !== digest.version || refs.criteria.length !== 1 || task.revision !== run.revision) return;
    const state = heldRecordState(holder, this.goals);
    if (state.kind !== "ready" || state.record.owner.kind !== "goal" || state.record.owner.goalId !== goal.id) return;
    let record = state.record;
    if (record.version !== digest.version) {
      try { record = rebuildVersion(record, digest.version); }
      catch { return; }
    }
    const criterion = record.criteria.find(item => item.id === refs.criteria[0]);
    if (!criterion || criterion.origin !== "owner" || criterion.state !== "active" || criterion.producer !== "host" ||
        criterion.check.kind !== "command" || !criterion.pinned?.length) return;
    const { command } = criterion.check;
    const required = this.host.requiredChecks(run) ?? [];
    if (!required.some(check => commandDigest(check) === command)) return;
    const selected = digest.criteria.filter(item => item.id === criterion.id);
    const entry = selected[0];
    if (selected.length !== 1 || !entry || entry.derived || entry.producer !== "host" || entry.check !== checkLabel(criterion.check, required) ||
        entry.statement !== (criterion.id === "c0" ? "" : criterion.statement)) return;
    const shared = run.tasks.some(other => other.id !== task.id && other.criterionRefs?.criteria.includes(criterion.id));
    const owned = criterion.pinned.some(pin => teamPathAllowed(pin.path, task.paths) || task.paths.some(path => teamPathAllowed(path, [pin.path])));
    return { criterion, recordDigest: record.digest, shared, owned };
  }

  private risk(run: TeamRun, task: TeamTask) {
    const team = run.handoff?.project ?? this.host.config.projects.find(project => project.id === run.projectId)?.team;
    return taskRisk(task.paths, team?.features, task.risk);
  }

  async prepareSearchPins(holder: SearchHolder, member: TeamMember, task: TeamTask, prefix: TeamCommand | undefined, signal: AbortSignal) {
    if (!this.isEnabled(holder.run) || holder.run.relayApplied || this.backendFor(holder.run) === "unavailable") return;
    const target = this.resolveTaskCriterion(holder, task);
    if (target) return readSearchPins(target, holder.run.workspace, member.baseCommit, prefix, signal);
  }

  admitTaskSearch(holder: SearchHolder, member: TeamMember, task: TeamTask, options?: { pins?: SearchPins }): Admission | undefined {
    const run = holder.run;
    const policy = this.policyFor(run);
    if (policy.mode === "off" || run.relayApplied) return;
    const backend = searchBackendKey(this.host.config, this.host.sprites, run);
    if (!backend) return;

    const target = this.resolveTaskCriterion(holder, task);
    const criterion = target?.criterion;
    const required = (this.host.requiredChecks(run) ?? []).map(commandDigest);
    const existing = run.searches ?? [];
    const firstAttempt = !run.members.some(
      other => other.revision === run.revision && other.taskId === task.id && other.memberId !== member.memberId,
    );
    const atBase = searchPinsHold(target, member.baseCommit, options?.pins);

    const facts: AdmissionFacts = {
      id: randomUUID(),
      now: this.host.now(),
      policy,
      routing: {
        mode: run.routing?.mode ?? "off",
        coversStart: coversPoint(run, "start", undefined, task.track),
        revoked: Boolean(run.routingRevokedAt),
      },
      run: {
        goalCycle: Boolean(run.goal),
        recordDigest: Boolean(run.goal?.record),
        requiredChecks: required,
        searches: existing.length,
        wideSearch: existing.some(item => item.state === "wide"),
        ...(run.goal?.deadlineAt ? { deadline: run.goal.deadlineAt } : {}),
      },
      task: {
        role: member.role,
        risk: this.risk(run, task),
        firstAttempt,
        ...(criterion ? { criterionId: criterion.id } : {}),
        criterionShared: target?.shared ?? false,
        duel: Boolean(run.replay),
        exploratoryStart: this.host.isExploratoryStart?.(run, task) ?? false,
        baseCommit: member.baseCommit,
        decisionKey: task.id,
      },
      champion: {
        memberId: member.memberId,
        profileId: member.modelProfile?.id ?? "",
      },
      ...(criterion ? { criterion } : {}),
      pins: { atBase, owned: target?.owned ?? false },
      project: {
        paused: this.pausedProjects.has(run.projectId),
        starts: this.startHistory(run.projectId),
      },
    };

    let result: Admission;
    if (this.projects) {
      if (facts.project.paused || task.routing?.by !== "router") return { admitted: false, condition: 6 };
      try { result = this.projects.admit(run, facts); }
      catch {
        this.host.event(holder, "The host skipped search because the project start history could not be confirmed.");
        return { admitted: false, condition: 6 };
      }
    } else {
      if (this.emit) return { admitted: false, condition: 6 };
      result = admit(facts);
    }
    if (!this.projects && policy.mode === "live" && (result.admitted || result.condition === 7)) {
      this.recordStart(run.projectId, result.admitted);
    }
    if (!result.admitted) return result;

    result.search.revision = task.revision;
    if (backend !== "local") result.search.spriteBackend = backend;
    (run.searches ??= []).push(result.search);
    this.recordSearch(holder, result.search);
    this.resumedSearches.add(result.search.id);
    this.host.event(holder, `Admitted ${result.search.mode} search ${result.search.id} for task ${task.title}.`);
    this.applyDecisions(holder, result.search, task, result.decisions);
    this.host.save(holder);
    return result;
  }

  private isReleasedChampion(search: SearchState, memberId: string): boolean {
    return (search.state === "exhausted" || search.state === "abandoned") && search.contestants[0]?.memberId === memberId;
  }

  selectedResult(run: TeamRun, search: SearchState) {
    const current = run.searches?.find(item => item.id === search.id);
    if (!current || current.mode !== "live" || current.state !== search.state || current.baseCommit !== search.baseCommit ||
        current.decisionKey !== search.decisionKey || current.winner !== search.winner) return;
    const task = this.currentTask(run, current);
    if (!task || task.status !== "running") return;
    const primary = current.contestants[0]!;
    const contestant = current.state === "resolved" ? current.contestants.find(item => item.memberId === current.winner)
      : this.isReleasedChampion(current, primary.memberId) ? primary : undefined;
    if (!contestant?.resultAt || contestant.left || (task.memberId !== primary.memberId && task.memberId !== contestant.memberId)) return;
    const member = run.members.find(item => item.memberId === contestant.memberId);
    if (!member || member.runId !== run.id || member.revision !== run.revision || member.role !== "implementer" ||
        member.baseCommit !== current.baseCommit || member.taskId !== task.id || member.status !== "stopped" ||
        member.report?.kind !== "result" || member.workspaceRemovedAt) return;
    if (current.state === "resolved" && (!contestant.commit || contestant.gate?.result !== "pass")) return;
    return { task, member, contestant };
  }

  resumeSelection(holder: SearchHolder) {
    const { run } = holder;
    const next = run.tasks.find(task => task.status !== "integrated");
    for (const search of run.searches ?? []) {
      if (search.mode !== "live" || isOpen(search)) continue;
      const task = this.currentTask(run, search);
      if (!task || task.status !== "running") continue;
      const primary = search.contestants[0]!;
      if (task.memberId && this.isReleasedChampion(search, task.memberId) && (primary.left === "stall" || primary.left === "no-report")) {
        const member = run.members.find(item => item.memberId === primary.memberId);
        if (member?.status === "stopped" && !member.report) return { member, reason: primary.left };
      }
      if (task !== next) continue;
      const selected = this.selectedResult(run, search);
      if (!selected) continue;
      if (search.state === "resolved") this.host.integrateWinner(holder, search, selected.member, task);
      else if (search.state === "exhausted" || search.state === "abandoned")
        this.host.releaseChampion(holder, search, selected.member, task, search.state, search.endReason ?? search.state);
      return;
    }
  }

  onMemberResult(holder: SearchHolder, member: TeamMember): boolean {
    const search = this.findMemberSearch(holder.run, member.memberId, "live");
    if (!search) return false;
    if (isOpen(search)) {
      if (search.contestants.some(item => item.memberId === member.memberId && (item.resultAt || item.left))) return true;
      const updated = this.dispatchEvent(holder, search.id, { kind: "result", memberId: member.memberId });
      return !updated || !this.isReleasedChampion(updated, member.memberId) || Boolean(updated.contestants[0]?.resultAt);
    }
    if (this.isReleasedChampion(search, member.memberId) && !search.contestants[0]?.left) {
      const task = this.currentTask(holder.run, search);
      if (task && task.status === "running" && task.memberId === member.memberId) return false;
    }
    member.status = "stopped";
    this.host.event(holder, `Ignored late result from search contestant ${member.title}; search ${search.id} is already ${search.state}.`);
    this.host.save(holder);
    return true;
  }

  onMemberCaptured(holder: SearchHolder, searchId: string, input: { memberId: string; commit: string; tree: string; scope: "ok" | "violation"; empty: boolean }): void {
    this.dispatchEvent(holder, searchId, { kind: "captured", ...input });
  }

  onGateCompleted(holder: SearchHolder, searchId: string, input: { outcome: GateOutcome; ms: number; failures?: number; memberId?: string; receiptId?: string }): void {
    const { memberId, ...gate } = input;
    if (memberId === undefined) {
      this.dispatchEvent(holder, searchId, { kind: "base", ...gate });
    } else {
      this.dispatchEvent(holder, searchId, { kind: "gated", memberId, ...gate });
    }
  }

  onTaskIntegrated(holder: SearchHolder, member: TeamMember, _task: TeamTask, commit: string, tree: string, empty: boolean): void {
    const search = this.findOpenMemberSearch(holder.run, member.memberId, "measure");
    if (!search) return;
    this.dispatchEvent(holder, search.id, { kind: "integrated", memberId: member.memberId, commit, tree, empty });
  }

  beforeFinalChecks(holder: SearchHolder): boolean {
    const { run } = holder;
    const searches = run.searches ?? [];
    const waiting = searches.flatMap((search, index) => {
      if (search.mode !== "measure" || !isOpen(search)) return [];
      const task = this.currentTask(run, search);
      const primary = search.contestants[0]!;
      if (task?.status === "integrated" && task.memberId === primary.memberId && primary.captured &&
          task.commit === primary.commit && !run.checks.some(check => check.revision === run.revision))
        return [{ task, search, index }];
      this.dispatchEvent(holder, search.id, { kind: "halt", reason: "block" });
      return [];
    });
    const opening = waiting.filter(({ search }) => !search.holdUntil);
    if (!opening.length) return waiting.length > 0;
    const at = this.host.now();
    const batch = opening.map(({ task, search, index }) => ({
      index, task, ...step(search, { kind: "boundary", searches: waiting.length, at }, this.buildRunView(run, search, task)),
    }));
    for (const { index, search } of batch) searches[index] = search;
    for (const { search } of batch) this.recordSearch(holder, search);
    this.host.save(holder);
    for (const { task, search, decisions } of batch) this.applyDecisions(holder, search, task, decisions);
    return searches.some(search => search.mode === "measure" && isOpen(search));
  }

  onMemberLeft(holder: SearchHolder, member: TeamMember, reason: LeaveReason): boolean {
    const search = this.findMemberSearch(holder.run, member.memberId);
    if (!search) return false;
    if (isOpen(search)) {
      const isChampion = search.contestants[0]?.memberId === member.memberId;
      const updated = this.dispatchEvent(holder, search.id, { kind: "left", memberId: member.memberId, reason });
      if (search.mode !== "live") return false;
      if (!isChampion) return true;
      return Boolean(updated && isOpen(updated));
    }
    if (search.mode !== "live") return false;
    if (this.isReleasedChampion(search, member.memberId)) return false;
    member.status = "stopped";
    this.host.save(holder);
    return true;
  }

  onHalt(holder: SearchHolder, reason: Extract<SearchEvent, { kind: "halt" }>["reason"]): void {
    for (const search of holder.run.searches ?? []) {
      if (isOpen(search)) this.dispatchEvent(holder, search.id, { kind: "halt", reason });
    }
  }

  onTick(holder: SearchHolder): void {
    for (const search of holder.run.searches ?? []) {
      if (!isOpen(search)) continue;
      if (!this.resumedSearches.has(search.id)) {
        this.resumedSearches.add(search.id);
        this.dispatchEvent(holder, search.id, { kind: "resume" });
      } else {
        this.dispatchEvent(holder, search.id, { kind: "tick" });
      }
    }
  }

  dispatchEvent(holder: SearchHolder, searchId: string, event: SearchEvent): SearchState | undefined {
    const run = holder.run;
    const searches = run.searches;
    if (!searches) return undefined;
    const index = searches.findIndex(item => item.id === searchId);
    if (index < 0) return undefined;

    const current = searches[index]!;
    if (this.projects && isOpen(current) && event.kind !== "halt") {
      const reason = run.routingRevokedAt ? "routing-revoked"
        : this.policyFor(run).mode !== current.mode || this.backendChanged(run, current) || this.hasPausedBrake(run.projectId) ? "pause" : undefined;
      if (reason) {
        const halted = this.dispatchEvent(holder, searchId, { kind: "halt", reason });
        return event.kind === "started" ? this.dispatchEvent(holder, searchId, event) : halted;
      }
    }
    const task = this.currentTask(run, current);
    if (isOpen(current) && event.kind !== "halt") {
      if (!task) {
        const halted = this.dispatchEvent(holder, searchId, { kind: "halt", reason: "revision" });
        return event.kind === "started" ? this.dispatchEvent(holder, searchId, event) : halted;
      }
      if (event.kind === "resume" && !this.requiredCommand(run, current))
        return this.dispatchEvent(holder, searchId, { kind: "halt", reason: "block" });
    }
    const view = this.buildRunView(run, current, task);
    const result = step(current, event, view);
    searches[index] = result.search;
    if (event.kind !== "tick" || result.decisions.length)
      this.recordSearch(holder, result.search, event.kind === "started" && !current.widened && result.search.widened ? event : undefined);
    this.applyDecisions(holder, result.search, task, result.decisions);
    this.host.save(holder);
    return searches[index];
  }

  private currentTask(run: TeamRun, search: SearchState) {
    const champion = run.members.find(member => member.memberId === search.contestants[0]?.memberId);
    if (!champion || champion.revision !== run.revision || champion.taskId !== search.decisionKey) return;
    return run.tasks.find(task => task.id === search.decisionKey && task.revision === run.revision);
  }

  private requiredCommand(run: TeamRun, search: SearchState) {
    return this.host.requiredChecks(run)?.find(check => commandDigest(check) === search.command);
  }

  challengerProfiles(run: TeamRun, task: TeamTask): TeamModelProfile[] {
    if (run.routingRevokedAt !== undefined || !coversPoint(run, "start", undefined, task.track) || this.risk(run, task) !== "normal") return [];
    const limited = this.host.limited();
    const eligible = eligibleImplementers(run).filter(profile => profileSupportsTrack(profile, task.track) && !limited.has(profile.provider));
    return this.host.startCandidateIds(run, task).flatMap(id => eligible.filter(profile => profile.id === id));
  }

  pendingChallengerProfiles(holder: SearchHolder, search: SearchState, task: TeamTask): TeamModelProfile[] {
    const { run } = holder;
    const primary = run.members.find(member => member.memberId === task.memberId);
    if (this.backendChanged(run, search) || run.stopReason || this.hasPausedBrake(run.projectId) || this.currentTask(run, search) !== task ||
        task.status !== "running" || this.risk(run, task) !== "normal" || !primary || primary.role !== "implementer" || primary.runId !== run.id ||
        primary.memberId !== search.contestants[0]?.memberId || primary.modelProfile?.id !== search.contestants[0]?.profileId ||
        primary.baseCommit !== search.baseCommit || search.contestants.length !== 1 || search.base?.result !== "fail-check") return [];
    const target = this.resolveTaskCriterion(holder, task);
    if (!target || target.shared || target.owned || target.criterion.id !== search.criterionId ||
        target.criterion.check.kind !== "command" || target.criterion.check.command !== search.command) return [];
    const profiles = this.challengerProfiles(run, task);
    const selected = pendingChallengers(search, this.buildRunView(run, search, task, profiles));
    return selected.map(id => profiles.find(profile => profile.id === id)!);
  }

  refuseChallengerLaunch(holder: SearchHolder, member: TeamMember): boolean {
    const { run } = holder;
    const search = this.findMemberSearch(run, member.memberId, "live");
    const contestant = search?.contestants.slice(1).find(item => item.memberId === member.memberId);
    if (!search || !contestant) return false;
    const task = this.currentTask(run, search);
    if (isOpen(search) && !contestant.left && !contestant.resultAt) {
      if (task && member.modelProfile?.id === contestant.profileId &&
          this.challengerProfiles(run, task).some(profile => profile.id === contestant.profileId)) return false;
      this.dispatchEvent(holder, search.id, { kind: "left", memberId: member.memberId, reason: "blocked" });
    } else {
      this.host.stopMember(holder, member, "Search challenger is no longer active.");
    }
    return true;
  }

  private buildRunView(run: TeamRun, current: SearchState, task: TeamTask | undefined, profiles?: TeamModelProfile[]): RunView {
    const policy = this.policyFor(run);
    const championId = current.contestants[0]?.memberId;
    const champion = run.members.find(item => item.memberId === championId);
    const championFamily = champion?.modelProfile ? familyOf(champion.modelProfile) : undefined;
    const candidates = () => task ? (profiles ?? this.challengerProfiles(run, task)).map(profile => ({
      profileId: profile.id, family: familyOf(profile), limited: false,
    })) : [];
    const activeWorkers = this.host.activeWorkerCount(run);
    const ready = run.tasks.filter(item => item.status === "pending" &&
      item.dependsOn.every(id => run.tasks.some(other => other.id === id && other.status === "integrated")));
    const spareWorkerSlots = Math.max(0, run.parallelism - activeWorkers - ready.length);

    return {
      now: this.host.now(),
      policy,
      checkMinutes: this.host.config.teams?.checkMinutes ?? 60,
      ...(run.goal?.deadlineAt ? { deadline: run.goal.deadlineAt } : {}),
      otherSearchWide: (run.searches ?? []).some(other => other.id !== current.id && itemIsOpenWide(other)),
      ...(championFamily ? { championFamily } : {}),
      get candidates() { return candidates(); },
      spareWorkerSlots,
      freeSessionSlots: Math.max(0, this.host.freeSessionSlots()),
      spareAttempts: spareAttempts(run),
      widened: this.widenedHistory(run.projectId),
    };
  }

  private applyDecisions(holder: SearchHolder, search: SearchState, task: TeamTask | undefined, decisions: readonly Decision[]): void {
    const run = holder.run;
    for (const decision of decisions) {
      if (task && (decision.kind === "base-run" || decision.kind === "gate")) {
        const command = this.requiredCommand(run, search);
        if (!command) {
          this.dispatchEvent(holder, search.id, { kind: "halt", reason: "block" });
          return;
        }
        this.host.runCheckCommand(holder, search, command, decision.commit, decision.kind === "gate" ? decision.memberId : undefined);
      } else if (task && decision.kind === "capture") {
        const member = run.members.find(item => item.memberId === decision.memberId);
        if (member) this.host.captureCandidate(holder, search, member, task);
      } else if (task && decision.kind === "start-challengers") {
        const profiles = this.challengerProfiles(run, task).filter(profile => decision.profileIds.includes(profile.id));
        this.host.startChallengers(holder, search, task, decision.launch, profiles, decision.baseCommit);
      } else if (decision.kind === "stop") {
        for (const memberId of decision.memberIds) {
          const member = run.members.find(item => item.memberId === memberId);
          if (member) this.host.stopMember(holder, member, decision.reason);
        }
      } else if (decision.kind === "stop-operations") {
        this.host.stopOperations(holder, search);
      } else if (task && decision.kind === "integrate") {
        const member = run.members.find(item => item.memberId === decision.memberId);
        if (member) this.host.integrateWinner(holder, search, member, task);
      } else if (task && decision.kind === "release") {
        const member = run.members.find(item => item.memberId === decision.memberId);
        if (member) this.host.releaseChampion(holder, search, member, task, decision.state, decision.reason);
      } else if (decision.kind === "cancel-launch") {
        this.host.cancelChallengerLaunch(holder, search, decision.launch);
      } else if (decision.kind === "widened" && !this.projects) {
        this.recordWidened(run.projectId, decision.class);
      } else if (decision.kind === "pause") {
        if (!this.projects) this.pausedProjects.add(run.projectId);
        this.host.event(holder, "The host paused new searches for this project after fewer than two rescues in ten widened searches.");
      }
    }
  }

  private recordStart(projectId: string, admitted: boolean): void {
    const history = [...(this.projectStarts.get(projectId) ?? []), admitted];
    if (history.length > MAX_START_HISTORY) history.splice(0, history.length - MAX_START_HISTORY);
    this.projectStarts.set(projectId, history);
  }

  private recordWidened(projectId: string, result: SearchClass): void {
    const history = [...(this.projectWidened.get(projectId) ?? []), result];
    if (history.length > MAX_WIDENED_HISTORY) history.splice(0, history.length - MAX_WIDENED_HISTORY);
    this.projectWidened.set(projectId, history);
  }
}

function itemIsOpenWide(search: SearchState): boolean {
  return isOpen(search) && search.state === "wide";
}
