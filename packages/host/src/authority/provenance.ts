import {
  AUTHORITY_TRACER_MACHINE,
  NOOP_TRACER,
  sha256Canonical,
  type AuthorityStamp,
  type ConformanceTracer,
  type ScopeKey,
  type ScopeRecord,
  type StampCheckResult,
  type VerifyStampOptions,
} from "./types.js";

export type ContextSourceKind =
  | "project-context"
  | "project-context-link"
  | "memory-lesson"
  | "blackboard-entry"
  | "intake-thread"
  | "session-continuation"
  | "unknown";

export interface ContextProvenanceEntry {
  sourceKind: ContextSourceKind;
  projectId: string;
  enrollmentGen: number;
  contextGen: number;
  contentDigest: string;
  linkId?: string;
  linkGen?: number;
  audienceGen?: number;
  sourceRef?: string;
  capturedAt: string;
}

export interface PersistedProvenanceState {
  version: 1;
  entries: ContextProvenanceEntry[];
  unresolvedInput: boolean;
  carriedRetiredLink: boolean;
  stateDigest: string;
}

export interface ProvenanceSnapshot {
  readonly stateDigest: string;
  readonly entryCount: number;
  readonly unresolvedInput: boolean;
  readonly carriedRetiredLink: boolean;
  readonly capturedStamp: AuthorityStamp;
}

export interface SinkDestination {
  kind:
    | "session-launch"
    | "session-continuation"
    | "team-member-launch"
    | "blackboard-cross-project"
    | "intake-slack-egress"
    | "intake-linear-egress"
    | "mcp-connector-egress"
    | "feed-projection";
  targetProjectId?: string;
  targetGroupId?: string;
  audienceScope?: "slack" | "connector" | "owner-only";
  connectorId?: string;
  automatic: boolean;
}

export type SinkCheckErrorCode =
  | "provenance-unknown"
  | "provenance-drifted"
  | "destination-widens-audience"
  | "link-revoked"
  | "enrollment-retired"
  | "audience-retired"
  | "halt-active"
  | "authority-unavailable";

export type SinkCheckResult =
  | { ok: true; verifiedAt: string; snapshotDigest: string }
  | {
      ok: false;
      code: SinkCheckErrorCode;
      retryable: boolean;
      reason: string;
    };

export interface ProvenanceAuthorityView {
  captureStamp(scopes: readonly ScopeKey[], options?: VerifyStampOptions): AuthorityStamp;
  verifyStamp(stamp: AuthorityStamp, options?: VerifyStampOptions): StampCheckResult;
  resolveScope(scope: ScopeKey):
    | { ok: true; record: ScopeRecord }
    | { ok: false; code: "authority-unavailable" | "authority-rollback-detected"; reason: string };
  slackAllowedProjectIds(): { ok: true; projectIds: ReadonlySet<string> } | { ok: false };
  connectorProjectIds(connectorId: string): { ok: true; projectIds: ReadonlySet<string> } | { ok: false };
  nowIso(): string;
}

const HEX64 = /^[a-f0-9]{64}$/;
const VALID_SOURCE_KINDS: ReadonlySet<string> = new Set<ContextSourceKind>([
  "project-context",
  "project-context-link",
  "memory-lesson",
  "blackboard-entry",
  "intake-thread",
  "session-continuation",
  "unknown",
]);

function normalizeEntry(entry: ContextProvenanceEntry): ContextProvenanceEntry {
  return {
    sourceKind: entry.sourceKind,
    projectId: entry.projectId,
    enrollmentGen: entry.enrollmentGen,
    contextGen: entry.contextGen,
    contentDigest: entry.contentDigest,
    ...(entry.linkId !== undefined ? { linkId: entry.linkId } : {}),
    ...(entry.linkGen !== undefined ? { linkGen: entry.linkGen } : {}),
    ...(entry.audienceGen !== undefined ? { audienceGen: entry.audienceGen } : {}),
    ...(entry.sourceRef !== undefined ? { sourceRef: entry.sourceRef } : {}),
    capturedAt: entry.capturedAt,
  };
}

function dedupeKey(entry: ContextProvenanceEntry): string {
  return JSON.stringify([
    entry.sourceKind,
    entry.projectId,
    entry.enrollmentGen,
    entry.contextGen,
    entry.linkId ?? null,
    entry.linkGen ?? null,
    entry.contentDigest,
  ]);
}

export function computeProvenanceStateDigest(
  entries: readonly ContextProvenanceEntry[],
  unresolvedInput: boolean,
  carriedRetiredLink: boolean,
): string {
  return sha256Canonical({
    version: 1,
    entries: entries.map(normalizeEntry),
    unresolvedInput,
    carriedRetiredLink,
  });
}

function validEntry(value: unknown): value is ContextProvenanceEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.sourceKind !== "string"
    || !VALID_SOURCE_KINDS.has(entry.sourceKind)
    || typeof entry.projectId !== "string"
    || entry.projectId.length === 0
    || typeof entry.enrollmentGen !== "number"
    || !Number.isSafeInteger(entry.enrollmentGen)
    || entry.enrollmentGen < 0
    || typeof entry.contextGen !== "number"
    || !Number.isSafeInteger(entry.contextGen)
    || entry.contextGen < 0
    || typeof entry.contentDigest !== "string"
    || !HEX64.test(entry.contentDigest)
    || typeof entry.capturedAt !== "string"
    || entry.capturedAt.length === 0
  ) {
    return false;
  }
  if (entry.linkId !== undefined && (typeof entry.linkId !== "string" || entry.linkId.length === 0)) return false;
  if (entry.linkGen !== undefined && (typeof entry.linkGen !== "number" || !Number.isSafeInteger(entry.linkGen) || entry.linkGen < 1)) return false;
  if (entry.audienceGen !== undefined && (typeof entry.audienceGen !== "number" || !Number.isSafeInteger(entry.audienceGen) || entry.audienceGen < 1)) return false;
  if (entry.sourceRef !== undefined && typeof entry.sourceRef !== "string") return false;
  return true;
}

export function isValidPersistedProvenance(value: unknown): value is PersistedProvenanceState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  if (
    raw.version !== 1
    || !Array.isArray(raw.entries)
    || typeof raw.unresolvedInput !== "boolean"
    || typeof raw.carriedRetiredLink !== "boolean"
    || typeof raw.stateDigest !== "string"
    || !HEX64.test(raw.stateDigest)
  ) {
    return false;
  }
  for (const item of raw.entries) {
    if (!validEntry(item)) return false;
  }
  const expected = computeProvenanceStateDigest(
    raw.entries as ContextProvenanceEntry[],
    raw.unresolvedInput,
    raw.carriedRetiredLink,
  );
  return raw.stateDigest === expected;
}

export class ProvenanceFlowState {
  private readonly items: ContextProvenanceEntry[] = [];
  private readonly seen = new Set<string>();
  private unresolved = false;
  private retiredLink = false;
  private digest: string;

  constructor(initial?: { unresolvedInput?: boolean; carriedRetiredLink?: boolean }) {
    this.unresolved = initial?.unresolvedInput === true;
    this.retiredLink = initial?.carriedRetiredLink === true;
    this.digest = computeProvenanceStateDigest(this.items, this.unresolved, this.retiredLink);
  }

  static fromPersisted(persisted: PersistedProvenanceState | undefined): ProvenanceFlowState {
    if (!persisted || !isValidPersistedProvenance(persisted)) {
      const unknown = new ProvenanceFlowState({ unresolvedInput: true });
      return unknown;
    }
    const flow = new ProvenanceFlowState({
      unresolvedInput: persisted.unresolvedInput,
      carriedRetiredLink: persisted.carriedRetiredLink,
    });
    for (const entry of persisted.entries) {
      flow.observe(entry);
    }
    return flow;
  }

  static forContinuation(
    parent: PersistedProvenanceState | undefined,
    authority: Pick<ProvenanceAuthorityView, "resolveScope">,
    capturedAt: string,
  ): ProvenanceFlowState {
    if (!parent || !isValidPersistedProvenance(parent)) {
      return new ProvenanceFlowState({ unresolvedInput: true });
    }
    const flow = new ProvenanceFlowState({
      unresolvedInput: parent.unresolvedInput,
      carriedRetiredLink: parent.carriedRetiredLink,
    });
    for (const entry of parent.entries) {
      const inherited: ContextProvenanceEntry = {
        ...normalizeEntry(entry),
        sourceKind: "session-continuation",
        capturedAt,
      };
      flow.observe(inherited);
      if (entry.linkId !== undefined && entry.linkGen !== undefined) {
        const live = authority.resolveScope({ kind: "context-link", scopeId: entry.linkId });
        if (!live.ok || !live.record.active || live.record.generation !== entry.linkGen) {
          flow.markCarriedRetiredLink();
        }
      }
      if (entry.enrollmentGen > 0) {
        const liveEnrollment = authority.resolveScope({ kind: "enrollment", scopeId: entry.projectId });
        if (!liveEnrollment.ok || !liveEnrollment.record.active || liveEnrollment.record.generation !== entry.enrollmentGen) {
          if (entry.linkId !== undefined) flow.markCarriedRetiredLink();
        }
      }
    }
    return flow;
  }

  get unresolvedInput(): boolean {
    return this.unresolved;
  }

  get carriedRetiredLink(): boolean {
    return this.retiredLink;
  }

  entries(): readonly ContextProvenanceEntry[] {
    return Object.freeze(this.items.map(entry => Object.freeze({ ...entry })));
  }

  currentDigest(): string {
    return this.digest;
  }

  observe(entry: ContextProvenanceEntry): void {
    if (!validEntry(entry)) {
      this.markUnknown();
      return;
    }
    if (entry.sourceKind === "unknown") {
      this.markUnknown();
    }
    const normalized = normalizeEntry(entry);
    const key = dedupeKey(normalized);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.items.push(normalized);
    this.digest = computeProvenanceStateDigest(this.items, this.unresolved, this.retiredLink);
  }

  markUnknown(): void {
    if (this.unresolved) return;
    this.unresolved = true;
    this.digest = computeProvenanceStateDigest(this.items, this.unresolved, this.retiredLink);
  }

  markCarriedRetiredLink(): void {
    if (this.retiredLink) return;
    this.retiredLink = true;
    this.digest = computeProvenanceStateDigest(this.items, this.unresolved, this.retiredLink);
  }

  toPersisted(): PersistedProvenanceState {
    return {
      version: 1,
      entries: this.items.map(normalizeEntry),
      unresolvedInput: this.unresolved,
      carriedRetiredLink: this.retiredLink,
      stateDigest: this.digest,
    };
  }

  snapshot(
    authority: Pick<ProvenanceAuthorityView, "captureStamp">,
    extraScopes: readonly ScopeKey[] = [],
    options?: VerifyStampOptions,
  ): ProvenanceSnapshot {
    const scopes: ScopeKey[] = [...extraScopes];
    for (const entry of this.items) {
      if (entry.sourceKind === "session-continuation" && entry.linkId !== undefined) continue;
      scopes.push({ kind: "enrollment", scopeId: entry.projectId });
      scopes.push({ kind: "project-halt", scopeId: entry.projectId });
      if (entry.contextGen > 0 && (entry.sourceKind === "project-context" || entry.sourceKind === "project-context-link")) {
        scopes.push({ kind: "context-self", scopeId: entry.projectId });
      }
      if (entry.linkId !== undefined && entry.sourceKind === "project-context-link") {
        scopes.push({ kind: "context-link", scopeId: entry.linkId });
        const arrow = entry.linkId.indexOf("->");
        if (arrow > 0) {
          const consumer = entry.linkId.slice(0, arrow);
          scopes.push({ kind: "enrollment", scopeId: consumer });
          scopes.push({ kind: "project-halt", scopeId: consumer });
        }
      }
      if (entry.audienceGen !== undefined) {
        scopes.push({ kind: "audience-slack", scopeId: "slack" });
      }
    }
    const capturedStamp = authority.captureStamp(scopes, options);
    return this.snapshotWithStamp(capturedStamp);
  }

  snapshotWithStamp(capturedStamp: AuthorityStamp): ProvenanceSnapshot {
    return Object.freeze({
      stateDigest: this.digest,
      entryCount: this.items.length,
      unresolvedInput: this.unresolved,
      carriedRetiredLink: this.retiredLink,
      capturedStamp,
    });
  }
}

function mapStampFailure(verdict: Extract<StampCheckResult, { ok: false }>): SinkCheckResult {
  if (verdict.code === "authority-unavailable") {
    return { ok: false, code: "authority-unavailable", retryable: true, reason: verdict.reason };
  }
  if (verdict.code === "halt-active") {
    return { ok: false, code: "halt-active", retryable: false, reason: verdict.reason };
  }
  const kind = verdict.scope?.kind;
  if (kind === "context-link" || kind === "context-graph") {
    return { ok: false, code: "link-revoked", retryable: false, reason: verdict.reason };
  }
  if (kind === "audience-slack" || kind === "connector") {
    return { ok: false, code: "audience-retired", retryable: false, reason: verdict.reason };
  }
  return { ok: false, code: "enrollment-retired", retryable: false, reason: verdict.reason };
}

function linkConsumerOf(linkId: string): string | undefined {
  const arrow = linkId.indexOf("->");
  if (arrow <= 0 || arrow + 2 >= linkId.length) return undefined;
  return linkId.slice(0, arrow);
}

export function compareBeforeSink(
  flow: ProvenanceFlowState,
  preCheckSnapshot: ProvenanceSnapshot,
  destination: SinkDestination,
  authority: ProvenanceAuthorityView,
  tracer: ConformanceTracer = NOOP_TRACER,
  options?: { allowHalted?: boolean },
): SinkCheckResult {
  const finish = (result: SinkCheckResult): SinkCheckResult => {
    if (tracer.enabled) {
      tracer.record(AUTHORITY_TRACER_MACHINE, destination.targetProjectId ?? destination.connectorId ?? destination.kind, "sink.checked", {
        destinationKind: destination.kind,
        automatic: destination.automatic,
        ok: result.ok,
        ...(result.ok ? {} : { code: result.code }),
      });
    }
    return result;
  };

  if (flow.currentDigest() !== preCheckSnapshot.stateDigest) {
    return finish({
      ok: false,
      code: "provenance-drifted",
      retryable: true,
      reason: "Context provenance changed after pre-check snapshot capture.",
    });
  }

  const stampVerdict = authority.verifyStamp(
    preCheckSnapshot.capturedStamp,
    options?.allowHalted ? { allowHalted: true } : undefined,
  );
  if (!stampVerdict.ok) {
    return finish(mapStampFailure(stampVerdict));
  }

  if (destination.automatic && flow.unresolvedInput) {
    return finish({
      ok: false,
      code: "provenance-unknown",
      retryable: false,
      reason: "Automatic sharing is blocked when context provenance is unknown.",
    });
  }

  if (destination.automatic && flow.carriedRetiredLink) {
    return finish({
      ok: false,
      code: "link-revoked",
      retryable: false,
      reason: "Automatic sharing or launch is blocked because a carried context link was revoked.",
    });
  }

  const slackAllowed = destination.audienceScope === "slack" ? authority.slackAllowedProjectIds() : undefined;
  const connectorAllowed = destination.audienceScope === "connector" && destination.connectorId
    ? authority.connectorProjectIds(destination.connectorId)
    : undefined;

  for (const entry of flow.entries()) {
    const isCarriedHistoricalLink = entry.sourceKind === "session-continuation"
      && entry.linkId !== undefined
      && destination.kind === "session-continuation"
      && !destination.automatic
      && destination.targetProjectId !== undefined
      && entry.projectId !== destination.targetProjectId;
    if (!isCarriedHistoricalLink) {
      const enrollment = authority.resolveScope({ kind: "enrollment", scopeId: entry.projectId });
      if (!enrollment.ok) {
        return finish({
          ok: false,
          code: enrollment.code === "authority-unavailable" ? "authority-unavailable" : "enrollment-retired",
          retryable: enrollment.code === "authority-unavailable",
          reason: enrollment.reason,
        });
      }
      if (!enrollment.record.active || (entry.enrollmentGen > 0 && enrollment.record.generation !== entry.enrollmentGen)) {
        return finish({
          ok: false,
          code: "enrollment-retired",
          retryable: false,
          reason: `Project enrollment for ${entry.projectId} changed since context capture.`,
        });
      }
    }

    if (entry.sourceKind === "project-context-link") {
      if (!entry.linkId || entry.linkGen === undefined) {
        return finish({
          ok: false,
          code: "link-revoked",
          retryable: false,
          reason: "Linked context provenance is missing its directional link generation.",
        });
      }
      const link = authority.resolveScope({ kind: "context-link", scopeId: entry.linkId });
      if (!link.ok) {
        return finish({
          ok: false,
          code: link.code === "authority-unavailable" ? "authority-unavailable" : "link-revoked",
          retryable: link.code === "authority-unavailable",
          reason: link.reason,
        });
      }
      if (!link.record.active || link.record.generation !== entry.linkGen) {
        return finish({
          ok: false,
          code: "link-revoked",
          retryable: false,
          reason: `Context link ${entry.linkId} was revoked or replaced.`,
        });
      }
      const consumer = linkConsumerOf(entry.linkId);
      if (destination.targetProjectId !== undefined && consumer !== destination.targetProjectId) {
        return finish({
          ok: false,
          code: "destination-widens-audience",
          retryable: false,
          reason: `Context link ${entry.linkId} cannot propagate to project ${destination.targetProjectId}.`,
        });
      }
    } else if (
      entry.sourceKind === "session-continuation"
      && entry.linkId !== undefined
      && entry.linkGen !== undefined
      && destination.automatic
    ) {
      const link = authority.resolveScope({ kind: "context-link", scopeId: entry.linkId });
      if (!link.ok || !link.record.active || link.record.generation !== entry.linkGen) {
        return finish({
          ok: false,
          code: "link-revoked",
          retryable: false,
          reason: `Carried context link ${entry.linkId} was revoked.`,
        });
      }
    }

    if (destination.audienceScope === "slack") {
      if (!slackAllowed || !slackAllowed.ok) {
        return finish({
          ok: false,
          code: "audience-retired",
          retryable: false,
          reason: "Slack organization scope could not be verified.",
        });
      }
      if (!slackAllowed.projectIds.has(entry.projectId)) {
        return finish({
          ok: false,
          code: "destination-widens-audience",
          retryable: false,
          reason: `Project ${entry.projectId} is outside the verified Slack organization scope.`,
        });
      }
      const liveSlack = authority.resolveScope({ kind: "audience-slack", scopeId: "slack" });
      if (!liveSlack.ok) {
        return finish({
          ok: false,
          code: liveSlack.code === "authority-unavailable" ? "authority-unavailable" : "audience-retired",
          retryable: liveSlack.code === "authority-unavailable",
          reason: liveSlack.reason,
        });
      }
      const stampedSlack = preCheckSnapshot.capturedStamp.scopes.find(
        ref => ref.kind === "audience-slack" && ref.scopeId === "slack",
      );
      if (
        !liveSlack.record.active
        || (entry.audienceGen !== undefined && liveSlack.record.generation !== entry.audienceGen)
        || (stampedSlack !== undefined && liveSlack.record.generation !== stampedSlack.generation)
      ) {
        return finish({
          ok: false,
          code: "audience-retired",
          retryable: false,
          reason: "Slack audience generation changed before sink execution.",
        });
      }
    }

    if (destination.audienceScope === "connector") {
      if (!destination.connectorId || !connectorAllowed || !connectorAllowed.ok) {
        return finish({
          ok: false,
          code: "audience-retired",
          retryable: false,
          reason: "Connector scope could not be verified.",
        });
      }
      if (!connectorAllowed.projectIds.has(entry.projectId)) {
        return finish({
          ok: false,
          code: "destination-widens-audience",
          retryable: false,
          reason: `Project ${entry.projectId} is outside connector ${destination.connectorId} scope.`,
        });
      }
      const liveConnector = authority.resolveScope({ kind: "connector", scopeId: destination.connectorId });
      const stampedConnector = preCheckSnapshot.capturedStamp.scopes.find(
        ref => ref.kind === "connector" && ref.scopeId === destination.connectorId,
      );
      if (
        !liveConnector.ok
        || !liveConnector.record.active
        || (stampedConnector !== undefined && liveConnector.record.generation !== stampedConnector.generation)
      ) {
        return finish({
          ok: false,
          code: !liveConnector.ok && liveConnector.code === "authority-unavailable" ? "authority-unavailable" : "audience-retired",
          retryable: !liveConnector.ok && liveConnector.code === "authority-unavailable",
          reason: `Connector ${destination.connectorId} authority changed before sink execution.`,
        });
      }
    }

    if (destination.kind === "blackboard-cross-project") {
      if (!destination.targetProjectId) {
        return finish({
          ok: false,
          code: "destination-widens-audience",
          retryable: false,
          reason: "Cross-project Blackboard sink requires an explicit target project.",
        });
      }
      if (entry.projectId !== destination.targetProjectId) {
        const directLink = authority.resolveScope({
          kind: "context-link",
          scopeId: `${entry.projectId}->${destination.targetProjectId}`,
        });
        if (!directLink.ok || !directLink.record.active) {
          return finish({
            ok: false,
            code: "destination-widens-audience",
            retryable: false,
            reason: `No active directional link authorizes sharing ${entry.projectId} entries to ${destination.targetProjectId}.`,
          });
        }
        const targetEnrollment = authority.resolveScope({ kind: "enrollment", scopeId: destination.targetProjectId });
        if (!targetEnrollment.ok || !targetEnrollment.record.active) {
          return finish({
            ok: false,
            code: "enrollment-retired",
            retryable: false,
            reason: `Target project ${destination.targetProjectId} enrollment is inactive.`,
          });
        }
      }
    }

    if (
      (destination.kind === "session-launch" || destination.kind === "team-member-launch")
      && destination.targetProjectId !== undefined
      && entry.sourceKind !== "project-context-link"
      && entry.sourceKind !== "session-continuation"
      && entry.projectId !== destination.targetProjectId
    ) {
      return finish({
        ok: false,
        code: "destination-widens-audience",
        retryable: false,
        reason: `Context from ${entry.projectId} cannot enter a launch for ${destination.targetProjectId}.`,
      });
    }
  }

  return finish({
    ok: true,
    verifiedAt: authority.nowIso(),
    snapshotDigest: preCheckSnapshot.stateDigest,
  });
}
