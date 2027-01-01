import type { IntakeStore } from "../intake-store.js";
import type { IntakeRecord } from "../intake-types.js";
import type { Mission } from "../mission-types.js";
import type { Config } from "../types.js";
import type { AuthorityCoordinator } from "./coordinator.js";
import type { EffectGate, EffectPermit } from "./effect-gate.js";
import { buildEntityEgressFlow, missionEgressSessions, type CoordinatorSessionLookup } from "./egress-provenance.js";
import type { AuthorityLedger } from "./ledger.js";
import {
  ProvenanceFlowState,
  compareBeforeSink,
  type ProvenanceSnapshot,
  type SinkDestination,
} from "./provenance.js";
import {
  AuthorityFenceError,
  buildAuthorityStamp,
  projectIdsOfScope,
  scopeKeyString,
  sha256Utf8,
  type AuthorityStamp,
  type ScopeGenerationRef,
  type ScopeKey,
} from "./types.js";

export interface IntakeAuthorityDeps extends CoordinatorSessionLookup {
  coordinator: AuthorityCoordinator;
  effectGate: EffectGate;
  ledger?: AuthorityLedger;
}

export type CaptureStampOutcome =
  | { ok: true; stamp: AuthorityStamp }
  | { ok: false; code: string; retryable: boolean; reason: string };

export function captureIntakeSlackStamp(
  config: Pick<Config, "intake" | "projects">,
  coordinator: AuthorityCoordinator,
): CaptureStampOutcome {
  const scopes: ScopeKey[] = [];
  const slack = config.intake?.slack;
  if (slack) {
    scopes.push({ kind: "audience-slack", scopeId: "slack" });
    for (const pin of slack.organizationScope.workspaces) {
      scopes.push({ kind: "enrollment", scopeId: pin.projectId });
      scopes.push({ kind: "project-halt", scopeId: pin.projectId });
    }
  } else {
    for (const project of config.projects) {
      scopes.push({ kind: "enrollment", scopeId: project.id });
      scopes.push({ kind: "project-halt", scopeId: project.id });
    }
  }
  try {
    return { ok: true, stamp: coordinator.captureStamp(scopes) };
  } catch (error) {
    if (error instanceof AuthorityFenceError) {
      return { ok: false, code: error.code, retryable: error.retryable, reason: error.message };
    }
    return { ok: false, code: "authority-unavailable", retryable: true, reason: "Authority stamp capture failed." };
  }
}

export function captureConnectorStamp(
  coordinator: AuthorityCoordinator,
  connectorId: string,
  projectIds: readonly string[],
): CaptureStampOutcome {
  const scopes: ScopeKey[] = [{ kind: "connector", scopeId: connectorId }];
  for (const projectId of projectIds) {
    scopes.push({ kind: "enrollment", scopeId: projectId });
    scopes.push({ kind: "project-halt", scopeId: projectId });
  }
  try {
    return { ok: true, stamp: coordinator.captureStamp(scopes) };
  } catch (error) {
    if (error instanceof AuthorityFenceError) {
      return { ok: false, code: error.code, retryable: error.retryable, reason: error.message };
    }
    return { ok: false, code: "authority-unavailable", retryable: true, reason: "Connector stamp capture failed." };
  }
}

export function retireIntakeRecord(store: IntakeStore, issueId: string, reason: string): void {
  try {
    store.update(issueId, draft => {
      if (draft.retiredReason) return;
      draft.retiredReason = reason;
      if (draft.state === "queued") draft.holdReason = reason;
      draft.messages = draft.messages.map(message =>
        message.status === "pending"
          ? {
              key: message.key,
              kind: message.kind,
              text: message.text,
              createdAt: message.createdAt,
              attempts: message.attempts,
              ...(message.blocks ? { blocks: message.blocks } : {}),
              status: "failed" as const,
              error: reason,
            }
          : message,
      );
    });
  } catch {}
}

export function isRetirableIntakeFailure(code: string, retryable: boolean): boolean {
  return !retryable && code !== "halt-active" && code !== "authority-unavailable" && code !== "authority-draining";
}

export function ensureIntakeRecordStamp(
  store: IntakeStore,
  record: IntakeRecord,
  eligibleCapture?: () => CaptureStampOutcome,
): { ok: true; record: IntakeRecord } | { ok: false; retryable: boolean; code: string; reason: string } {
  if (record.retiredReason) {
    return { ok: false, retryable: false, code: record.retiredReason, reason: "The intake record authority was permanently retired." };
  }
  if (record.authorityStamp) return { ok: true, record };
  if (!eligibleCapture) {
    retireIntakeRecord(store, record.issueId, "authority-unverifiable");
    return { ok: false, retryable: false, code: "authority-unverifiable", reason: "Legacy intake record authority could not be verified." };
  }
  const captured = eligibleCapture();
  if (!captured.ok) {
    if (isRetirableIntakeFailure(captured.code, captured.retryable)) {
      retireIntakeRecord(store, record.issueId, captured.code);
    }
    return captured;
  }
  try {
    const updated = store.update(record.issueId, draft => {
      draft.authorityStamp ??= captured.stamp;
    });
    return { ok: true, record: updated };
  } catch {
    return { ok: false, retryable: true, code: "authority-unavailable", reason: "Legacy intake record stamp could not be persisted." };
  }
}

export function verifyIntakeRecordStamp(
  deps: IntakeAuthorityDeps | undefined,
  store: IntakeStore,
  record: IntakeRecord,
  eligibleCapture?: () => CaptureStampOutcome,
): { ok: true } | { ok: false; retryable: boolean; code: string; reason: string } {
  if (record.retiredReason) {
    return { ok: false, retryable: false, code: record.retiredReason, reason: "The intake record authority was permanently retired." };
  }
  if (!deps) return { ok: true };
  const ensured = ensureIntakeRecordStamp(store, record, eligibleCapture);
  if (!ensured.ok) return ensured;
  const stamp = ensured.record.authorityStamp!;
  const verdict = deps.coordinator.verifyStamp(stamp);
  if (verdict.ok) return { ok: true };
  if (isRetirableIntakeFailure(verdict.code, verdict.retryable)) {
    retireIntakeRecord(store, record.issueId, verdict.code);
  }
  return { ok: false, retryable: verdict.retryable, code: verdict.code, reason: verdict.reason };
}

export interface PreparedIntakeEgress {
  flow: ProvenanceFlowState;
  snapshot: ProvenanceSnapshot;
  destination: SinkDestination;
}

function buildIntakeFlow(
  deps: IntakeAuthorityDeps,
  record: IntakeRecord,
  input: { mission?: Mission; textForDigest?: string },
): ProvenanceFlowState {
  const missionId = record.missionId ?? input.mission?.id;
  const teamIds = input.mission?.subtasks.map(subtask => subtask.teamId).filter((v): v is string => Boolean(v)) ?? [];
  const sessionIds = input.mission ? missionEgressSessions(deps, input.mission) : [];
  const audienceRef = record.authorityStamp?.scopes.find(ref => ref.kind === "audience-slack");
  const enrollmentRefs = record.authorityStamp?.scopes.filter(ref => ref.kind === "enrollment") ?? [];
  const contentDigest = sha256Utf8(input.textForDigest ?? record.title);
  const extraEntries = enrollmentRefs.map(ref => ({
    sourceKind: "intake-thread" as const,
    projectId: ref.scopeId,
    enrollmentGen: ref.generation,
    contextGen: 0,
    contentDigest,
    ...(audienceRef ? { audienceGen: audienceRef.generation } : {}),
    sourceRef: record.issueId,
    capturedAt: record.authorityStamp?.capturedAt ?? deps.coordinator.nowIso(),
  }));
  return buildEntityEgressFlow(deps.ledger ?? deps.coordinator.ledger, {
    issueId: record.issueId,
    missionId,
    teamIds,
    sessionIds,
    extraEntries,
    requireRecordedProvenance: Boolean(missionId || teamIds.length > 0 || sessionIds.length > 0),
  });
}

function buildEgressPermitStamp(
  coordinator: AuthorityCoordinator,
  baseStamp: AuthorityStamp,
  flow: ProvenanceFlowState,
): { ok: true; stamp: AuthorityStamp } | { ok: false; retryable: boolean; code: string; reason: string } {
  const refs = new Map<string, ScopeGenerationRef>();
  for (const ref of baseStamp.scopes) {
    refs.set(scopeKeyString(ref), ref);
  }
  const extraScopes = new Map<string, ScopeKey>();
  const addScope = (scope: ScopeKey) => {
    const key = scopeKeyString(scope);
    if (!refs.has(key) && !extraScopes.has(key)) extraScopes.set(key, scope);
    for (const projectId of projectIdsOfScope(scope)) {
      const haltScope: ScopeKey = { kind: "project-halt", scopeId: projectId };
      const haltKey = scopeKeyString(haltScope);
      if (!refs.has(haltKey) && !extraScopes.has(haltKey)) extraScopes.set(haltKey, haltScope);
    }
  };
  for (const entry of flow.entries()) {
    addScope({ kind: "enrollment", scopeId: entry.projectId });
    if (entry.sourceKind === "project-context" || entry.sourceKind === "project-context-link") {
      addScope({ kind: "context-self", scopeId: entry.projectId });
    }
    if (entry.sourceKind === "project-context-link" && entry.linkId) {
      addScope({ kind: "context-link", scopeId: entry.linkId });
    }
  }
  if (extraScopes.size === 0) return { ok: true, stamp: baseStamp };

  for (const scope of extraScopes.values()) {
    const resolved = coordinator.resolveScope(scope);
    if (!resolved.ok) {
      return {
        ok: false,
        retryable: resolved.code === "authority-unavailable",
        code: resolved.code,
        reason: resolved.reason,
      };
    }
    if (!resolved.record.active) {
      return {
        ok: false,
        retryable: false,
        code: scope.kind === "context-link" ? "link-revoked" : "authority-retired",
        reason: `Accumulated egress scope ${scopeKeyString(scope)} is inactive.`,
      };
    }
    refs.set(scopeKeyString(scope), {
      kind: resolved.record.kind,
      scopeId: resolved.record.scopeId,
      generation: resolved.record.generation,
      bindingDigest: resolved.record.bindingDigest,
    });
  }

  return {
    ok: true,
    stamp: buildAuthorityStamp({
      capturedAt: baseStamp.capturedAt,
      hostHaltGen: baseStamp.hostHaltGen,
      hostHaltUuid: baseStamp.hostHaltUuid,
      scopes: [...refs.values()],
    }),
  };
}

export function prepareIntakeEgress(
  deps: IntakeAuthorityDeps,
  record: IntakeRecord,
  input: {
    destination: SinkDestination;
    mission?: Mission;
    textForDigest?: string;
  },
): PreparedIntakeEgress | undefined {
  if (!record.authorityStamp) return undefined;
  const flow = buildIntakeFlow(deps, record, input);
  const stampResult = buildEgressPermitStamp(deps.coordinator, record.authorityStamp, flow);
  const effectiveStamp = stampResult.ok ? stampResult.stamp : record.authorityStamp;
  return {
    flow,
    snapshot: flow.snapshotWithStamp(effectiveStamp),
    destination: input.destination,
  };
}

export async function acquireIntakeEffect(
  deps: IntakeAuthorityDeps | undefined,
  store: IntakeStore,
  record: IntakeRecord,
  options: {
    checkSlackSink?: boolean;
    textForDigest?: string;
    mission?: Mission;
    preparedEgress?: PreparedIntakeEgress;
    eligibleCapture?: () => CaptureStampOutcome;
  } = {},
): Promise<{ ok: true; permit?: EffectPermit; snapshot?: ProvenanceSnapshot } | { ok: false; retryable: boolean; code: string; reason: string }> {
  if (record.retiredReason) {
    return { ok: false, retryable: false, code: record.retiredReason, reason: "The intake record authority was permanently retired." };
  }
  if (!deps) return { ok: true };
  const ensured = ensureIntakeRecordStamp(store, record, options.eligibleCapture);
  if (!ensured.ok) return ensured;
  const activeRecord = ensured.record;
  const baseStamp = activeRecord.authorityStamp!;
  const destination: SinkDestination | undefined = options.preparedEgress?.destination
    ?? (options.checkSlackSink ? { kind: "intake-slack-egress", audienceScope: "slack", automatic: true } : undefined);

  let permitStamp = baseStamp;
  if (destination) {
    const preFlow = buildIntakeFlow(deps, activeRecord, {
      mission: options.mission,
      textForDigest: options.textForDigest,
    });
    if (preFlow.unresolvedInput && destination.automatic) {
      return { ok: false, retryable: false, code: "provenance-unknown", reason: "Upstream provenance is missing or unknown for automatic egress." };
    }
    if (preFlow.carriedRetiredLink && destination.automatic) {
      retireIntakeRecord(store, activeRecord.issueId, "link-revoked");
      return { ok: false, retryable: false, code: "link-revoked", reason: "Upstream provenance carries data from a revoked context link." };
    }
    const expanded = buildEgressPermitStamp(deps.coordinator, baseStamp, preFlow);
    if (!expanded.ok) {
      if (isRetirableIntakeFailure(expanded.code, expanded.retryable)) {
        retireIntakeRecord(store, activeRecord.issueId, expanded.code);
      }
      return expanded;
    }
    permitStamp = expanded.stamp;
  }

  const acquired = await deps.effectGate.acquireEffect(
    permitStamp,
    (candidate, opts) => deps.coordinator.verifyStamp(candidate, opts),
  );
  if (!acquired.ok) {
    if (isRetirableIntakeFailure(acquired.code, acquired.retryable)) {
      retireIntakeRecord(store, activeRecord.issueId, acquired.code);
    }
    return { ok: false, retryable: acquired.retryable, code: acquired.code, reason: acquired.reason };
  }

  let transferred = false;
  try {
    let verifiedSnapshot: ProvenanceSnapshot | undefined;
    if (destination) {
      const liveFlow = buildIntakeFlow(deps, activeRecord, {
        mission: options.mission,
        textForDigest: options.textForDigest,
      });
      const preCheckSnapshot = options.preparedEgress
        ? options.preparedEgress.snapshot
        : liveFlow.snapshotWithStamp(permitStamp);
      const sink = compareBeforeSink(
        liveFlow,
        preCheckSnapshot,
        destination,
        deps.coordinator,
      );
      if (!sink.ok) {
        if (isRetirableIntakeFailure(sink.code, sink.retryable) && sink.code !== "provenance-unknown") {
          retireIntakeRecord(store, activeRecord.issueId, sink.code);
        }
        return { ok: false, retryable: sink.retryable, code: sink.code, reason: sink.reason };
      }
      verifiedSnapshot = preCheckSnapshot;
    }
    transferred = true;
    return { ok: true, permit: acquired.permit, ...(verifiedSnapshot ? { snapshot: verifiedSnapshot } : {}) };
  } finally {
    if (!transferred) acquired.permit.release();
  }
}

export interface IntakeDispatchGuard {
  readonly initialSignal?: AbortSignal;
  assertLive(): void;
  beforeSend(): Promise<AbortSignal | undefined>;
  release(): void;
}

export function createIntakeDispatchGuard(options: {
  deps: IntakeAuthorityDeps | undefined;
  store: IntakeStore;
  issueId: string;
  destination: SinkDestination;
  initialPermit: EffectPermit | undefined;
  initialSnapshot: ProvenanceSnapshot | undefined;
  getMission: (missionId: string) => Mission | undefined;
  textForDigest?: string;
  eligibleCapture?: () => CaptureStampOutcome;
  formatError?: (failure: { code: string; retryable: boolean; reason: string }) => Error;
}): IntakeDispatchGuard {
  const { deps, store, issueId, destination, getMission, textForDigest, eligibleCapture } = options;
  const toError = options.formatError ?? (f =>
    new AuthorityFenceError(
      (f.code as ConstructorParameters<typeof AuthorityFenceError>[0]) || "authority-retired",
      f.reason,
      f.retryable,
    ));
  let currentPermit = options.initialPermit;
  let currentSnapshot = options.initialSnapshot;

  const release = () => {
    currentPermit?.release();
    currentPermit = undefined;
  };

  return {
    get initialSignal() {
      return currentPermit?.signal;
    },
    assertLive() {
      currentPermit?.assertLive();
    },
    async beforeSend(): Promise<AbortSignal | undefined> {
      if (!deps) return currentPermit?.signal;
      currentPermit?.assertLive();
      const record = store.get(issueId);
      if (!record || record.retiredReason) {
        release();
        throw toError({
          code: record?.retiredReason ?? "authority-retired",
          retryable: false,
          reason: "The intake record authority was retired before dispatch.",
        });
      }
      const mission = record.missionId ? getMission(record.missionId) : undefined;
      const liveFlow = buildIntakeFlow(deps, record, { mission, textForDigest });
      const snap = currentSnapshot ?? (record.authorityStamp ? liveFlow.snapshotWithStamp(record.authorityStamp) : undefined);
      if (!snap) {
        release();
        throw toError({ code: "authority-unverifiable", retryable: false, reason: "Missing authority snapshot for egress." });
      }
      const verdict = compareBeforeSink(liveFlow, snap, destination, deps.coordinator);
      if (verdict.ok) {
        currentPermit?.assertLive();
        return currentPermit?.signal;
      }
      if (verdict.code === "provenance-drifted") {
        release();
        const nextPrepared = prepareIntakeEgress(deps, record, { destination, mission, textForDigest });
        const reacquired = await acquireIntakeEffect(deps, store, record, {
          preparedEgress: nextPrepared,
          mission,
          textForDigest,
          eligibleCapture,
        });
        if (!reacquired.ok) {
          throw toError(reacquired);
        }
        currentPermit = reacquired.permit;
        currentSnapshot = reacquired.snapshot;
        const latestRecord = store.get(issueId);
        if (!latestRecord || latestRecord.retiredReason) {
          release();
          throw toError({
            code: latestRecord?.retiredReason ?? "authority-retired",
            retryable: false,
            reason: "The intake record was retired during dispatch reacquisition.",
          });
        }
        const latestMission = latestRecord.missionId ? getMission(latestRecord.missionId) : undefined;
        const latestFlow = buildIntakeFlow(deps, latestRecord, { mission: latestMission, textForDigest });
        if (currentSnapshot) {
          const recheck = compareBeforeSink(latestFlow, currentSnapshot, destination, deps.coordinator);
          if (!recheck.ok) {
            release();
            if (isRetirableIntakeFailure(recheck.code, recheck.retryable) && recheck.code !== "provenance-unknown" && recheck.code !== "provenance-drifted") {
              retireIntakeRecord(store, issueId, recheck.code);
            }
            throw toError(recheck);
          }
        }
        currentPermit?.assertLive();
        return currentPermit?.signal;
      }
      release();
      if (isRetirableIntakeFailure(verdict.code, verdict.retryable) && verdict.code !== "provenance-unknown") {
        retireIntakeRecord(store, issueId, verdict.code);
      }
      throw toError(verdict);
    },
    release,
  };
}

export function verifyMcpEgressProvenance(
  deps: IntakeAuthorityDeps | undefined,
  record: IntakeRecord,
  mission: Mission | undefined,
): boolean {
  if (!deps || !record.external || !mission) return true;
  if (!record.authorityStamp) return false;
  const destination: SinkDestination = {
    kind: "mcp-connector-egress",
    audienceScope: "connector",
    connectorId: record.external.connectorId,
    automatic: true,
  };
  const liveFlow = buildIntakeFlow(deps, record, {
    mission,
    textForDigest: mission.result?.summary ?? mission.title,
  });
  const expanded = buildEgressPermitStamp(deps.coordinator, record.authorityStamp, liveFlow);
  if (!expanded.ok) return false;
  const snap = liveFlow.snapshotWithStamp(expanded.stamp);
  return compareBeforeSink(liveFlow, snap, destination, deps.coordinator).ok;
}
