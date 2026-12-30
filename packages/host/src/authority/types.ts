import { createHash } from "node:crypto";
import { canonicalJson } from "../evidence/crypto.js";
import type { EvidenceTx } from "../evidence/types.js";

export type AuthorityScopeKind =
  | "host-halt"
  | "project-halt"
  | "enrollment"
  | "context-self"
  | "context-link"
  | "context-graph"
  | "delegation"
  | "audience-slack"
  | "connector"
  | "device-auth";

export const AUTHORITY_SCOPE_KINDS: readonly AuthorityScopeKind[] = [
  "host-halt",
  "project-halt",
  "enrollment",
  "context-self",
  "context-link",
  "context-graph",
  "delegation",
  "audience-slack",
  "connector",
  "device-auth",
];

export const SCOPE_LOCK_ORDER: Readonly<Record<AuthorityScopeKind, number>> = {
  "host-halt": 1,
  "audience-slack": 2,
  connector: 3,
  "device-auth": 4,
  "project-halt": 5,
  enrollment: 6,
  delegation: 7,
  "context-graph": 8,
  "context-self": 9,
  "context-link": 10,
};

export interface ScopeKey {
  kind: AuthorityScopeKind;
  scopeId: string;
}

export interface ScopeGenerationRef extends ScopeKey {
  generation: number;
  bindingDigest: string;
}

export interface AuthorityStamp {
  version: 1;
  capturedAt: string;
  hostHaltGen: number;
  hostHaltUuid: string;
  scopes: readonly ScopeGenerationRef[];
  stampDigest: string;
}

export type StampErrorCode =
  | "authority-retired"
  | "authority-unavailable"
  | "authority-draining"
  | "halt-active"
  | "authority-rollback-detected";

export type StampCheckResult =
  | { ok: true; verifiedAt: string }
  | {
      ok: false;
      code: StampErrorCode;
      scope?: ScopeKey;
      capturedGeneration?: number;
      currentGeneration?: number;
      active?: boolean;
      retryable: boolean;
      reason: string;
    };

export interface VerifyStampOptions {
  allowHalted?: boolean;
  ignoreHaltEpoch?: boolean;
}

export interface ScopeRecord extends ScopeKey {
  generation: number;
  retiredThrough: number;
  active: boolean;
  bindingDigest: string;
  updatedAt: string;
}

export type AuthorityTransitionAction =
  | "init"
  | "grant"
  | "update"
  | "revoke"
  | "retire"
  | "halt-engage"
  | "halt-release"
  | "config-drift"
  | "rollback-alarm";

export interface ConformanceTracer {
  readonly enabled: boolean;
  record(machine: string, entity: string, kind: string, payload: Record<string, unknown>): void;
}

export const NOOP_TRACER: ConformanceTracer = {
  enabled: false,
  record() {},
};

export const AUTHORITY_TRACER_MACHINE = "authority-fence";

export interface AuthorityAuditEntry {
  action: string;
  actor: string;
  object: string;
  detail: Record<string, unknown>;
}

export type AuthorityAuditHook = (tx: EvidenceTx, entry: AuthorityAuditEntry) => unknown;

export interface AuthorityChangeHint {
  scopes: readonly ScopeKey[];
  at: string;
}

export interface AuthorityHintBus {
  publish(event: "authority.changed", hint: AuthorityChangeHint): void;
  subscribe(event: "authority.changed", listener: (hint: AuthorityChangeHint) => void): () => void;
}

export type AuthorityFenceErrorCode =
  | StampErrorCode
  | "effect-expired"
  | "provenance-unknown"
  | "provenance-drifted"
  | "destination-widens-audience"
  | "link-revoked"
  | "enrollment-retired"
  | "audience-retired";

export function authorityStatusForCode(code: AuthorityFenceErrorCode): number {
  if (code === "authority-unavailable") return 503;
  if (code === "destination-widens-audience") return 403;
  return 409;
}

export class AuthorityFenceError extends Error {
  readonly status: number;
  readonly code: AuthorityFenceErrorCode;
  readonly retryable: boolean;

  constructor(code: AuthorityFenceErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "AuthorityFenceError";
    this.code = code;
    this.status = authorityStatusForCode(code);
    this.retryable = retryable;
  }
}

export function sha256Canonical(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

export function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function scopeKeyString(scope: ScopeKey): string {
  return `${scope.kind}:${scope.scopeId}`;
}

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function compareScopeLockOrder(left: ScopeKey, right: ScopeKey): number {
  const order = SCOPE_LOCK_ORDER[left.kind] - SCOPE_LOCK_ORDER[right.kind];
  return order !== 0 ? order : compareCodeUnits(left.scopeId, right.scopeId);
}

export function compareScopeLex(left: ScopeKey, right: ScopeKey): number {
  const kindCmp = compareCodeUnits(left.kind, right.kind);
  return kindCmp !== 0 ? kindCmp : compareCodeUnits(left.scopeId, right.scopeId);
}

export function computeStampDigest(input: {
  version: 1;
  hostHaltGen: number;
  hostHaltUuid: string;
  scopes: readonly ScopeGenerationRef[];
}): string {
  return sha256Canonical({
    version: input.version,
    hostHaltGen: input.hostHaltGen,
    hostHaltUuid: input.hostHaltUuid,
    scopes: input.scopes.map(ref => ({
      kind: ref.kind,
      scopeId: ref.scopeId,
      generation: ref.generation,
      bindingDigest: ref.bindingDigest,
    })),
  });
}

export function buildAuthorityStamp(input: {
  capturedAt: string;
  hostHaltGen: number;
  hostHaltUuid: string;
  scopes: readonly ScopeGenerationRef[];
}): AuthorityStamp {
  if (!Number.isSafeInteger(input.hostHaltGen) || input.hostHaltGen < 1 || input.hostHaltUuid.length === 0) {
    throw new AuthorityFenceError("authority-retired", "Invalid host halt generation for authority stamp.");
  }
  const sorted = [...input.scopes].sort(compareScopeLex);
  const seen = new Set<string>();
  const normalized: ScopeGenerationRef[] = [];
  for (const ref of sorted) {
    const key = scopeKeyString(ref);
    if (seen.has(key)) {
      throw new AuthorityFenceError("authority-retired", `Duplicate scope in authority stamp: ${key}`);
    }
    if (!Number.isSafeInteger(ref.generation) || ref.generation < 1 || !/^[a-f0-9]{64}$/.test(ref.bindingDigest)) {
      throw new AuthorityFenceError("authority-retired", `Invalid scope generation reference: ${key}`);
    }
    seen.add(key);
    normalized.push({
      kind: ref.kind,
      scopeId: ref.scopeId,
      generation: ref.generation,
      bindingDigest: ref.bindingDigest,
    });
  }
  const stampDigest = computeStampDigest({
    version: 1,
    hostHaltGen: input.hostHaltGen,
    hostHaltUuid: input.hostHaltUuid,
    scopes: normalized,
  });
  return {
    version: 1,
    capturedAt: input.capturedAt,
    hostHaltGen: input.hostHaltGen,
    hostHaltUuid: input.hostHaltUuid,
    scopes: normalized,
    stampDigest,
  };
}

const VALID_KINDS: ReadonlySet<string> = new Set(AUTHORITY_SCOPE_KINDS);
const HEX64 = /^[a-f0-9]{64}$/;

export function isValidAuthorityStamp(value: unknown): value is AuthorityStamp {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.version !== 1
    || typeof candidate.capturedAt !== "string"
    || candidate.capturedAt.length === 0
    || typeof candidate.hostHaltGen !== "number"
    || !Number.isSafeInteger(candidate.hostHaltGen)
    || candidate.hostHaltGen < 1
    || typeof candidate.hostHaltUuid !== "string"
    || candidate.hostHaltUuid.length === 0
    || !Array.isArray(candidate.scopes)
    || typeof candidate.stampDigest !== "string"
    || !HEX64.test(candidate.stampDigest)
  ) {
    return false;
  }
  const seen = new Set<string>();
  const refs: ScopeGenerationRef[] = [];
  let previous: ScopeGenerationRef | undefined;
  for (const item of candidate.scopes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const raw = item as Record<string, unknown>;
    if (
      typeof raw.kind !== "string"
      || !VALID_KINDS.has(raw.kind)
      || typeof raw.scopeId !== "string"
      || raw.scopeId.length === 0
      || typeof raw.generation !== "number"
      || !Number.isSafeInteger(raw.generation)
      || raw.generation < 1
      || typeof raw.bindingDigest !== "string"
      || !HEX64.test(raw.bindingDigest)
    ) {
      return false;
    }
    const ref: ScopeGenerationRef = {
      kind: raw.kind as AuthorityScopeKind,
      scopeId: raw.scopeId,
      generation: raw.generation,
      bindingDigest: raw.bindingDigest,
    };
    if (previous && compareScopeLex(previous, ref) >= 0) return false;
    const key = scopeKeyString(ref);
    if (seen.has(key)) return false;
    seen.add(key);
    previous = ref;
    refs.push(ref);
  }
  const expected = computeStampDigest({
    version: 1,
    hostHaltGen: candidate.hostHaltGen,
    hostHaltUuid: candidate.hostHaltUuid,
    scopes: refs,
  });
  return candidate.stampDigest === expected;
}

export function projectIdsOfScope(scope: ScopeKey): string[] {
  if (
    scope.kind === "enrollment"
    || scope.kind === "context-self"
    || scope.kind === "context-graph"
    || scope.kind === "delegation"
    || scope.kind === "project-halt"
  ) {
    return [scope.scopeId];
  }
  if (scope.kind === "context-link") {
    const arrow = scope.scopeId.indexOf("->");
    if (arrow <= 0 || arrow + 2 >= scope.scopeId.length) return [];
    const src = scope.scopeId.slice(0, arrow);
    const dst = scope.scopeId.slice(arrow + 2);
    return src === dst ? [src] : [src, dst];
  }
  return [];
}

export interface AuthorityRollbackHold {
  scope: ScopeKey;
  sealedGeneration: number;
  ledgerGeneration: number;
  detectedAt: string;
}

export function normalizeGenerationFloor(
  storedGen: number | undefined,
  fallbackFloor: number,
  active: boolean,
  retiredThrough?: number,
): { generation: number; retiredThrough: number } {
  const safeFallback = Number.isSafeInteger(fallbackFloor) && fallbackFloor >= 1 ? fallbackFloor : 1;
  const generation = storedGen !== undefined && Number.isSafeInteger(storedGen) && storedGen >= 1
    ? Math.max(storedGen, safeFallback)
    : safeFallback;
  const safeRetired = retiredThrough !== undefined && Number.isSafeInteger(retiredThrough) && retiredThrough >= 0
    ? retiredThrough
    : 0;
  return {
    generation,
    retiredThrough: active ? Math.min(safeRetired, Math.max(0, generation - 1)) : Math.max(safeRetired, generation),
  };
}
