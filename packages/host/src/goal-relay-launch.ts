import { isDeepStrictEqual } from "node:util";
import { autonomyOf, type AutonomyMode } from "./autonomy.js";
import { permissionHistory, type RelayPermissions } from "./goal-relay-authority.js";
import { relayPlacement } from "./goal-relay-placement.js";
import { calibrationPreview, relayEvidence, type RelayEvidence, type RelayEvidenceInput } from "./goal-relay-evidence.js";
import { goalRelayIsolation } from "./goal-relay-isolation.js";
import { relayProfileDigest, type OptimizationRelay } from "./goal-relay-policy.js";
import { keptCycles } from "./goal-standing.js";
import { objectivePromptsOn, objectiveRegisterOn, registerDigestFor, relayAssumptions } from "./objective-digest.js";
import { goalRecordDigest, type GoalHolder } from "./objective-goals.js";
import { readStoredRecord } from "./objective-record.js";
import type { ProjectContexts } from "./project-context.js";
import type { RegisterDigest, TeamGoalContext, TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored, TeamService, TeamServiceOptions } from "./teams.js";
import type { Config } from "./types.js";

export { relayReadiness } from "./goal-relay-placement.js";

type RelayMode = "auto" | "shadow";
type Identity = { goalId: string; revision: number; cycle: number; requestId: string; parentRunId?: string; baseCommit?: string; reviewedHead?: string };
type Receipt = RelayDecision & { started: true; use?: "applied" | "simulated" };
export type RelayDecision = Identity & Omit<RelayEvidence, "reason"> & {
  version: 1; mode: RelayMode;
  reason: RelayEvidence["reason"] | "revoked" | "eligibility-changed";
  proposed: "ordinary" | "clean"; effective: "ordinary" | "clean";
};
export type RelayJournal = {
  version: 1; mode: RelayMode; profileDigest?: string; usedRevision?: number;
  eligibleBoundaries: number; applied: number; simulatedUses: number; recent: Receipt[];
};
export type RelayGate = (head?: string, startCommit?: string) => { clean: boolean; profileDigest?: string; isolationDigest?: string; register?: RegisterDigest };
type Holder = GoalHolder & { relay?: RelayJournal };
type Launch = { autonomy?: AutonomyMode; request: { requestId: string }; context: TeamGoalContext; wake?: unknown; relay?: RelayDecision };

export function beginRelay(policy: OptimizationRelay | undefined): RelayJournal | undefined {
  if (!policy || policy.mode === "off") return;
  return { version: 1, mode: policy.mode, ...(policy.profile && { profileDigest: relayProfileDigest(policy.profile) }),
    eligibleBoundaries: 0, applied: 0, simulatedUses: 0, recent: [] };
}

export function planRelay(journal: RelayJournal, identity: Identity, current: OptimizationRelay | undefined,
  assess: (policy: OptimizationRelay) => RelayEvidence): RelayDecision {
  const mode = journal.mode === "auto" && current?.mode === "auto" ? "auto" : "shadow";
  const decision: RelayDecision = { ...identity, version: 1, mode, proposed: "ordinary", effective: "ordinary", reason: "revoked" };
  if (journal.version !== 1 || !current || current.mode === "off") return decision;
  if (!journal.profileDigest || !current.profile) return { ...decision, reason: "profile-unavailable" };
  if (relayProfileDigest(current.profile) !== journal.profileDigest) return { ...decision, reason: "measurement-changed" };
  const evidence = assess({ mode, profile: current.profile });
  const reason = evidence.reason === "eligible" && journal.usedRevision === identity.revision ? "already-used" : evidence.reason;
  const propose = reason === "eligible";
  return { ...decision, ...evidence, profileDigest: journal.profileDigest, reason,
    proposed: propose ? "clean" : "ordinary", effective: propose && mode === "auto" ? "clean" : "ordinary" };
}

export function recheckRelay(planned: RelayDecision, current: RelayDecision): RelayDecision {
  if (isDeepStrictEqual(planned, current)) return planned;
  const reason = current.reason === "eligible" ? "eligibility-changed" : current.reason;
  return { ...planned, effective: "ordinary", reason };
}

export function confirmRelay(journal: RelayJournal, pending: RelayDecision, team: Pick<TeamRun, "id" | "relayApplied">) {
  if (team.id !== pending.requestId || (journal.recent.at(-1)?.cycle ?? 0) >= pending.cycle) return;
  const receipt: Receipt = { ...pending, started: true };
  if (pending.reason === "eligible" || pending.reason === "already-used") journal.eligibleBoundaries++;
  if (pending.reason === "eligible" && journal.usedRevision !== pending.revision) {
    if (pending.mode === "shadow") {
      receipt.use = "simulated";
      journal.simulatedUses++;
    } else if (pending.effective === "clean" && team.relayApplied) {
      receipt.use = "applied";
      journal.applied++;
    } else {
      receipt.effective = "ordinary";
      receipt.reason = "eligibility-changed";
    }
    if (receipt.use) journal.usedRevision = pending.revision;
  }
  journal.recent = [...journal.recent.slice(1 - keptCycles), receipt];
}

export function relayStatus({ relay, launch }: Holder & { launch?: Launch }) {
  return relay ? structuredClone({ ...relay, ...(launch?.relay && { pending: launch.relay }) }) : { mode: "off" as const };
}

type Assessment = { owner: GoalHolder; calibrationOwner: (id: string) => GoalHolder | undefined; pending: Launch; policy: OptimizationRelay; baseCommit?: string };
type Runtime = {
  config: Config; sprites?: TeamServiceOptions["sprites"]; projectContexts: Pick<ProjectContexts, "snapshot">;
  relayPermissions: RelayPermissions; records: ReadonlyMap<string, Stored>; exploratory: RelayEvidenceInput["exploratory"];
};

export type CalibrationRequest = { owner: GoalHolder; evaluator: string };

export function relayCalibration({ owner, evaluator }: CalibrationRequest, config: Config,
  records: Runtime["records"], search: Pick<TeamService["searchRuntime"], "exploratory">, permissions: RelayPermissions) {
  const { goal, objectiveRecord } = owner;
  const project = config.projects.find(item => item.id === goal.projectId);
  if (!project?.team || !objectivePromptsOn(project) || !objectiveRegisterOn(project)) return { reason: "context" };
  try {
    return calibrationPreview({ goal, objective: objectiveRecord, configured: project.team.checks, setup: project.team.setup,
      delivery: project.team.delivery, permissionHistory: prior => permissionHistory(config, goal.projectId, permissions, prior),
      lookup: id => records.get(id), exploratory: (run, task) => search.exploratory(run, task) }, evaluator);
  } catch {
    return { reason: "evidence-unavailable" };
  }
}

export function assessRelay({ owner, pending, policy, baseCommit, calibrationOwner }: Assessment, runtime: Runtime): RelayEvidence {
  const { goal } = owner, { context, request } = pending;
  const { projectId, lineup } = goal;
  const project = runtime.config.projects.find(p => p.id === projectId);
  if (!project?.team || !objectivePromptsOn(project) || !objectiveRegisterOn(project) || !context.record?.register ||
      pending.wake || context.sourceIssue || goal.linearTracking) return { reason: "context" };
  if (goal.id !== context.id || goal.revision !== context.revision || goal.status !== "running" || autonomyOf(pending) !== autonomyOf(goal)) return { reason: "authority" };
  const lookup = (id: string) => runtime.records.get(id);
  const history = goal.cycles.map(cycle => lookup(cycle.teamId)).filter((s): s is Stored => Boolean(s));
  if (history.length !== goal.cycles.length) return { reason: "history" };
  const pinned = goalRecordDigest(owner, project.team.checks, true);
  if (!("digest" in pinned) || !isDeepStrictEqual(context.record, pinned.digest)) return { reason: "objective-changed" };
  const input = { ...runtime, history, projectId, lineup, autonomy: autonomyOf(goal) };
  const placement = relayPlacement(input);
  const caps = goalRelayIsolation(input, placement);
  const evidence = relayEvidence({ goal, policy, objective: owner.objectiveRecord, requestId: request.requestId, cycle: context.cycle,
    baseCommit, parentRunId: context.parentRunId, used: false, configured: project.team.checks, setup: project.team.setup,
    delivery: project.team.delivery, calibrationOwner, features: project.team.features, lookup, exploratory: runtime.exploratory,
    permissionHistory: prior => permissionHistory(runtime.config, projectId, runtime.relayPermissions, prior),
    capabilities: { ...caps, pendingPermission: false, repair: false, experiment: false } });
  return evidence.reason === "eligible" ? { ...evidence, isolationDigest: placement.isolationDigest } : evidence;
}

export function prepareRelay(owner: Holder, pending: Launch, config: Config, teams: Pick<TeamService, "assessRelay" | "get">,
  save: () => void, calibrationOwner: Assessment["calibrationOwner"]): RelayGate | undefined {
  const { relay: journal, goal } = owner;
  if (!journal) return;
  const decide = () => {
    const parent = goal.cycles.find(cycle => cycle.teamId === pending.context.parentRunId);
    const merged = parent?.status === "merged";
    const baseCommit = merged ? teams.get(parent.teamId).deliveryReceipt?.mergeCommit : parent?.headCommit;
    const identity = { goalId: goal.id, revision: goal.revision, cycle: pending.context.cycle, requestId: pending.request.requestId,
      ...(parent && { parentRunId: parent.teamId, baseCommit, ...(merged && { reviewedHead: parent.headCommit }) }) };
    const current = config.projects.find(project => project.id === goal.projectId)?.team?.optimizationRelay;
    return planRelay(journal, identity, current, policy => {
      try { return teams.assessRelay({ owner, pending, policy, calibrationOwner, baseCommit }); }
      catch { return { reason: "evidence-unavailable" }; }
    });
  };
  pending.relay ??= decide();
  save();
  return (head, startCommit) => {
    const planned = pending.relay!;
    if (planned.proposed === "clean" && ((planned.reviewedHead ?? planned.baseCommit) !== head ||
        planned.baseCommit !== (startCommit ?? head) || planned.parentRunId !== pending.context.parentRunId))
      throw new TeamError(409, "parent-workspace-changed", "The reviewed goal base changed before the scheduled handoff.");
    const current = decide();
    const checked = recheckRelay(planned, current);
    if (checked !== planned) {
      pending.relay = checked;
      save();
    }
    const ordinary = { clean: false, profileDigest: current.profileDigest };
    if (checked.effective !== "clean") return ordinary;
    const state = readStoredRecord(owner.objectiveRecord, { kind: "goal", goalId: goal.id });
    if (state.kind !== "ready") return ordinary;
    const register = registerDigestFor({ ...state.record, assumptions: relayAssumptions(state.record) });
    if (register.omitted) return ordinary;
    return { clean: true, profileDigest: current.profileDigest, isolationDigest: checked.isolationDigest, register };
  };
}
