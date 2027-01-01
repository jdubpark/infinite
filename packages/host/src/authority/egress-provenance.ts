import type { Mission } from "../mission-types.js";
import type { ProjectContexts } from "../project-context.js";
import type { AuthorityCoordinator } from "./coordinator.js";
import type { AuthorityLedger, ProvenanceEntityKind } from "./ledger.js";
import {
  ProvenanceFlowState,
  compareBeforeSink,
  type ContextProvenanceEntry,
  type PersistedProvenanceState,
  type ProvenanceAuthorityView,
  type ProvenanceSnapshot,
  type SinkCheckResult,
  type SinkDestination,
} from "./provenance.js";

export function accumulateProvenance(
  states: ReadonlyArray<PersistedProvenanceState | undefined>,
  options: { treatMissingAsUnknown?: boolean; extraEntries?: readonly ContextProvenanceEntry[] } = {},
): ProvenanceFlowState {
  const flow = new ProvenanceFlowState();
  for (const state of states) {
    if (!state) {
      if (options.treatMissingAsUnknown) flow.markUnknown();
      continue;
    }
    if (state.unresolvedInput) flow.markUnknown();
    if (state.carriedRetiredLink) flow.markCarriedRetiredLink();
    for (const entry of state.entries) {
      flow.observe(entry);
    }
  }
  for (const entry of options.extraEntries ?? []) {
    flow.observe(entry);
  }
  return flow;
}

export type ProvenanceMergeResult =
  | { ok: true; state: PersistedProvenanceState }
  | { ok: false };

export function mergePersistedProvenance(
  ledger: AuthorityLedger | undefined,
  entityKind: ProvenanceEntityKind,
  entityId: string,
  incoming: ReadonlyArray<PersistedProvenanceState | undefined>,
  extraEntries: readonly ContextProvenanceEntry[] = [],
  options: { allowCreate?: boolean; treatMissingIncomingAsUnknown?: boolean } = {},
): ProvenanceMergeResult {
  if (!ledger?.ready()) return { ok: false };
  const existing = ledger.readProvenanceState(entityKind, entityId);
  const flow = new ProvenanceFlowState();
  if (existing === undefined) {
    if (options.allowCreate !== true) {
      flow.markUnknown();
    }
  } else {
    if (existing.unresolvedInput) flow.markUnknown();
    if (existing.carriedRetiredLink) flow.markCarriedRetiredLink();
    for (const entry of existing.entries) flow.observe(entry);
  }
  for (const state of incoming) {
    if (!state) {
      if (options.treatMissingIncomingAsUnknown) flow.markUnknown();
      continue;
    }
    if (state.unresolvedInput) flow.markUnknown();
    if (state.carriedRetiredLink) flow.markCarriedRetiredLink();
    for (const entry of state.entries) flow.observe(entry);
  }
  for (const entry of extraEntries) {
    flow.observe(entry);
  }
  const persisted = flow.toPersisted();
  const saved = ledger.saveProvenance(entityKind, entityId, persisted);
  return saved ? { ok: true, state: persisted } : { ok: false };
}

function captureProjectsFlow(
  authority: { coordinator: AuthorityCoordinator; ledger?: AuthorityLedger },
  projectContexts: ProjectContexts,
  projectIds: readonly string[],
): PersistedProvenanceState {
  const flow = new ProvenanceFlowState();
  const uniqueIds = [...new Set(projectIds)];
  for (const projectId of uniqueIds) {
    try {
      const snap = projectContexts.snapshotWithProvenance(projectId, authority.coordinator);
      for (const entry of snap.provenanceEntries) flow.observe(entry);
    } catch {
      flow.markUnknown();
    }
  }
  return flow.toPersisted();
}

export function recordInitialEntityProvenance(
  authority: { coordinator: AuthorityCoordinator; ledger?: AuthorityLedger } | undefined,
  projectContexts: ProjectContexts | undefined,
  entityKind: ProvenanceEntityKind,
  entityId: string,
  projectIds: readonly string[],
): ProvenanceMergeResult {
  const ledger = authority?.ledger ?? authority?.coordinator.ledger;
  if (!authority || !ledger?.ready() || !projectContexts || projectIds.length === 0) return { ok: false };
  const initial = captureProjectsFlow(authority, projectContexts, projectIds);
  return mergePersistedProvenance(ledger, entityKind, entityId, [initial], [], { allowCreate: true });
}

export function mergeEntityProjectProvenance(
  authority: { coordinator: AuthorityCoordinator; ledger?: AuthorityLedger } | undefined,
  projectContexts: ProjectContexts | undefined,
  entityKind: ProvenanceEntityKind,
  entityId: string,
  projectIds: readonly string[],
): ProvenanceMergeResult {
  const ledger = authority?.ledger ?? authority?.coordinator.ledger;
  if (!authority || !ledger?.ready() || !projectContexts || projectIds.length === 0) return { ok: false };
  const incoming = captureProjectsFlow(authority, projectContexts, projectIds);
  return mergePersistedProvenance(ledger, entityKind, entityId, [incoming], [], { allowCreate: false });
}

export function mergeSessionIntoEntityProvenance(
  ledger: AuthorityLedger | undefined,
  entityKind: ProvenanceEntityKind,
  entityId: string,
  sessionId: string,
): ProvenanceMergeResult {
  if (!ledger?.ready()) return { ok: false };
  const sessionState = ledger.readProvenanceState("session", sessionId);
  return mergePersistedProvenance(
    ledger,
    entityKind,
    entityId,
    [sessionState],
    [],
    { allowCreate: false, treatMissingIncomingAsUnknown: true },
  );
}

export interface CoordinatorSessionLookup {
  latestCoordinatorSession?(missionId: string): string | undefined;
}

export function missionEgressSessions(lookup: CoordinatorSessionLookup, mission: Pick<Mission, "id" | "coordinator">): string[] {
  const sessionId = lookup.latestCoordinatorSession ? lookup.latestCoordinatorSession(mission.id) : mission.coordinator?.sessionId;
  return sessionId ? [sessionId] : [];
}

export function buildEntityEgressFlow(
  ledger: AuthorityLedger | undefined,
  input: {
    issueId?: string;
    goalId?: string;
    missionId?: string;
    teamIds?: readonly string[];
    sessionIds?: readonly string[];
    directStates?: ReadonlyArray<PersistedProvenanceState | undefined>;
    extraEntries?: readonly ContextProvenanceEntry[];
    requireRecordedProvenance?: boolean;
  },
): ProvenanceFlowState {
  const requireRecorded = input.requireRecordedProvenance !== false;
  const sources: Array<PersistedProvenanceState | undefined> = [...(input.directStates ?? [])];
  const hasUpstreamEntities = Boolean(
    input.goalId
    || input.missionId
    || (input.teamIds && input.teamIds.length > 0)
    || (input.sessionIds && input.sessionIds.length > 0),
  );
  const directProvided = (input.directStates ?? []).some(state => state !== undefined);

  if (hasUpstreamEntities && (!ledger || !ledger.ready())) {
    if (requireRecorded && !directProvided) {
      sources.push(undefined);
    }
  } else if (ledger?.ready()) {
    if (input.issueId) {
      const state = ledger.readProvenanceState("intake", input.issueId);
      if (state) sources.push(state);
    }
    if (input.goalId) {
      const state = ledger.readProvenanceState("goal", input.goalId);
      if (state) sources.push(state);
      else if (requireRecorded) sources.push(undefined);
    }
    if (input.missionId) {
      const state = ledger.readProvenanceState("mission", input.missionId);
      if (state) sources.push(state);
      else if (requireRecorded) sources.push(undefined);
    }
    for (const teamId of input.teamIds ?? []) {
      const state = ledger.readProvenanceState("team-run", teamId);
      if (state) sources.push(state);
      else if (requireRecorded) sources.push(undefined);
    }
    for (const sessionId of input.sessionIds ?? []) {
      const state = ledger.readProvenanceState("session", sessionId);
      if (state) sources.push(state);
      else if (requireRecorded && !directProvided) sources.push(undefined);
    }
  }

  return accumulateProvenance(sources, {
    treatMissingAsUnknown: requireRecorded,
    extraEntries: input.extraEntries,
  });
}

export function verifyAccumulatedEgress(
  authority: ProvenanceAuthorityView,
  flow: ProvenanceFlowState,
  preCheckSnapshot: ProvenanceSnapshot,
  destination: SinkDestination,
): SinkCheckResult {
  return compareBeforeSink(flow, preCheckSnapshot, destination, authority);
}
