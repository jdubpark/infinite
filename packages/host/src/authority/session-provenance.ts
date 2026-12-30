import type { ProjectContexts } from "../project-context.js";
import type { Session } from "../types.js";
import type { AuthorityCoordinator } from "./coordinator.js";
import type { EffectGate, EffectPermit } from "./effect-gate.js";
import type { AuthorityLedger } from "./ledger.js";
import { mergePersistedProvenance } from "./egress-provenance.js";
import {
  ProvenanceFlowState,
  compareBeforeSink,
  isValidPersistedProvenance,
  type PersistedProvenanceState,
  type ProvenanceSnapshot,
  type SinkDestination,
} from "./provenance.js";
import { AuthorityFenceError, isValidAuthorityStamp, sha256Canonical, sha256Utf8, type AuthorityStamp, type ScopeKey } from "./types.js";

export interface SessionAuthorityDeps {
  coordinator: AuthorityCoordinator;
  effectGate: EffectGate;
  ledger?: AuthorityLedger;
}

export interface PreparedSessionProvenance {
  flow: ProvenanceFlowState;
  snapshot: ProvenanceSnapshot;
  destination: SinkDestination;
  authorityStamp: AuthorityStamp;
  persisted: PersistedProvenanceState;
  launchDigest?: string;
}

export function assertResumeEnrollmentValid(
  authority: SessionAuthorityDeps,
  parent: Session,
): void {
  const enrollment = authority.coordinator.resolveScope({ kind: "enrollment", scopeId: parent.projectId });
  if (!enrollment.ok) {
    throw new AuthorityFenceError(enrollment.code, enrollment.reason, enrollment.code === "authority-unavailable");
  }
  if (!enrollment.record.active) {
    throw new AuthorityFenceError("enrollment-retired", "The project enrollment was retired and cannot be resumed.");
  }
  const stampedEnrollment = parent.authorityStamp?.scopes.find(
    ref => ref.kind === "enrollment" && ref.scopeId === parent.projectId,
  );
  if (
    stampedEnrollment
    && (stampedEnrollment.generation !== enrollment.record.generation || stampedEnrollment.bindingDigest !== enrollment.record.bindingDigest)
  ) {
    throw new AuthorityFenceError("enrollment-retired", "The project enrollment changed since the session started.");
  }
}

export function bindLaunchDigest(
  prepared: PreparedSessionProvenance,
  input: { projectId: string; contextText: string; prompt: string; sources?: readonly unknown[] },
): void {
  prepared.launchDigest = sha256Canonical({
    projectId: input.projectId,
    contextDigest: sha256Utf8(input.contextText),
    promptDigest: sha256Utf8(input.prompt),
    sources: input.sources ?? [],
    provenanceDigest: prepared.snapshot.stateDigest,
    stampDigest: prepared.authorityStamp.stampDigest,
  });
}

export function prepareSessionProvenance(input: {
  authority: SessionAuthorityDeps;
  projectContexts: ProjectContexts;
  projectId: string;
  automatic: boolean;
  kind: "session-launch" | "session-continuation" | "team-member-launch";
  parentProvenance?: PersistedProvenanceState;
  isContinuation?: boolean;
}): {
  context: ReturnType<ProjectContexts["snapshotWithProvenance"]>;
  prepared: PreparedSessionProvenance;
} {
  const { authority, projectContexts, projectId, automatic, kind, parentProvenance, isContinuation } = input;
  const context = projectContexts.snapshotWithProvenance(projectId, authority.coordinator);
  const flow = isContinuation
    ? ProvenanceFlowState.forContinuation(parentProvenance, authority.coordinator, authority.coordinator.nowIso())
    : new ProvenanceFlowState();
  for (const entry of context.provenanceEntries) {
    flow.observe(entry);
  }
  let snapshot: ProvenanceSnapshot;
  if (context.authorityStamp && !isContinuation) {
    snapshot = flow.snapshotWithStamp(context.authorityStamp);
  } else {
    const extraScopes: ScopeKey[] = [
      { kind: "project-halt", scopeId: projectId },
      { kind: "enrollment", scopeId: projectId },
      { kind: "context-self", scopeId: projectId },
      { kind: "context-graph", scopeId: projectId },
    ];
    for (const ref of context.authorityStamp?.scopes ?? []) {
      extraScopes.push({ kind: ref.kind, scopeId: ref.scopeId });
    }
    snapshot = flow.snapshot(authority.coordinator, extraScopes);
  }
  const destination: SinkDestination = {
    kind,
    targetProjectId: projectId,
    automatic,
  };
  return {
    context,
    prepared: {
      flow,
      snapshot,
      destination,
      authorityStamp: snapshot.capturedStamp,
      persisted: flow.toPersisted(),
    },
  };
}

export function prepareProvenanceFromPlan(
  authority: SessionAuthorityDeps,
  input: {
    projectId: string;
    automatic: boolean;
    kind: "session-launch" | "team-member-launch";
    authorityStamp?: AuthorityStamp;
    provenance?: PersistedProvenanceState;
  },
): PreparedSessionProvenance {
  const { projectId, automatic, kind, authorityStamp, provenance } = input;
  const destination: SinkDestination = { kind, targetProjectId: projectId, automatic };
  if (authorityStamp && isValidAuthorityStamp(authorityStamp) && provenance && isValidPersistedProvenance(provenance)) {
    const flow = ProvenanceFlowState.fromPersisted(provenance);
    const snapshot = flow.snapshotWithStamp(authorityStamp);
    return {
      flow,
      snapshot,
      destination,
      authorityStamp,
      persisted: flow.toPersisted(),
    };
  }
  const flow = new ProvenanceFlowState({ unresolvedInput: true });
  const fallbackStamp = authorityStamp && isValidAuthorityStamp(authorityStamp)
    ? authorityStamp
    : authority.coordinator.captureStamp([
        { kind: "project-halt", scopeId: projectId },
        { kind: "enrollment", scopeId: projectId },
      ]);
  const snapshot = flow.snapshotWithStamp(fallbackStamp);
  return {
    flow,
    snapshot,
    destination,
    authorityStamp: fallbackStamp,
    persisted: flow.toPersisted(),
  };
}

export async function acquireAndVerifyLaunchSink(
  authority: SessionAuthorityDeps,
  prepared: PreparedSessionProvenance,
): Promise<EffectPermit> {
  const acquired = await authority.effectGate.acquireEffect(
    prepared.authorityStamp,
    (stamp, opts) => authority.coordinator.verifyStamp(stamp, opts),
  );
  if (!acquired.ok) {
    throw new AuthorityFenceError(acquired.code, acquired.reason, acquired.retryable);
  }
  let transferred = false;
  try {
    const sink = compareBeforeSink(
      prepared.flow,
      prepared.snapshot,
      prepared.destination,
      authority.coordinator,
    );
    if (!sink.ok) {
      throw new AuthorityFenceError(sink.code, sink.reason, sink.retryable);
    }
    transferred = true;
    return acquired.permit;
  } finally {
    if (!transferred) acquired.permit.release();
  }
}

export function persistSessionProvenanceToLedger(
  authority: SessionAuthorityDeps | undefined,
  entityKind: "session" | "team-run" | "mission",
  entityId: string,
  state: PersistedProvenanceState | undefined,
  options: { allowCreate?: boolean } = {},
): void {
  const ledger = authority?.ledger ?? authority?.coordinator.ledger;
  if (!ledger || !state) return;
  if (entityKind === "session") {
    const saved = ledger.saveProvenance(entityKind, entityId, state);
    if (!saved) {
      throw new AuthorityFenceError(
        "authority-unavailable",
        "Session provenance could not be persisted to the authority ledger.",
        true,
      );
    }
    return;
  }
  const merged = mergePersistedProvenance(ledger, entityKind, entityId, [state], [], {
    allowCreate: options.allowCreate === true,
  });
  if (!merged.ok) {
    throw new AuthorityFenceError(
      "authority-unavailable",
      `Provenance for ${entityKind} ${entityId} could not be persisted to the authority ledger.`,
      true,
    );
  }
}

export function persistLaunchSessionProvenance(
  authority: SessionAuthorityDeps | undefined,
  sessionId: string,
  team: { runId?: string; role?: string } | undefined,
  state: PersistedProvenanceState | undefined,
): void {
  persistSessionProvenanceToLedger(authority, "session", sessionId, state, { allowCreate: true });
  if (team?.runId) {
    persistSessionProvenanceToLedger(
      authority,
      team.role === "mission-coordinator" ? "mission" : "team-run",
      team.runId,
      state,
      { allowCreate: false },
    );
  }
}
