import { findSecret } from "./evidence/secret-scan.js";
import { commandDigest, CORRECTION_LIMITS } from "./objective-input.js";
import type { CheckInput, Correction, CorrectionOp, CriterionInput } from "./objective-input.js";
import { objectiveError, logValue, type ObjectiveErrorCode } from "./objective-record.js";
import { OBJECTIVE_LIMITS, PINS_RESOLVED_OP, SCHEMA_PROMOTED_OP, canonicalBytes, cappedBytes, objectiveRecordSchema, producerOf, recordDigest, thresholdFits } from "./objective-types.js";
import type { Check, Criterion, LogEntry, ObjectiveRecord, Assumption, Pin } from "./objective-types.js";
import { recordDigestFor } from "./objective-digest.js";
import { SHARED_INPUT_LIMITS, type TeamCommand } from "./schema-primitives.js";
import { RECORD_DIGEST_BYTES, recordDigestBytes } from "./team-types.js";

export const CORRECTION_LOG = { entries: OBJECTIVE_LIMITS.logEntries - SHARED_INPUT_LIMITS.steeringEntries, bytes: 210 * 1024 } as const;
export type PinResolution = { commit: string; entries: ReadonlyMap<string, Pin> };
export type OwnerOpContext = { configured: readonly TeamCommand[]; requestId: string; at: string;
  rating?: { commit: string; cycle: number }; pins?: PinResolution };
export const REGISTER_OP_NAMES: ReadonlySet<CorrectionOp["op"]> = new Set<CorrectionOp["op"]>(["assumption.set", "rating.record"]);
const CHANGES_PER_ENTRY = 8;

const L = OBJECTIVE_LIMITS;
type EditOp = Extract<CorrectionOp, { op: "criterion.edit" }>;

function fail(code: ObjectiveErrorCode): never {
  throw objectiveError(code);
}

export function applyOwnerOps(record: ObjectiveRecord, correction: Pick<Correction, "version" | "ops">, context: OwnerOpContext): ObjectiveRecord {
  if (correction.version !== record.version) fail("objective-version-stale");
  return applyOps(record, correction.ops, record.version + 1, context);
}

export function addCreationCriteria(record: ObjectiveRecord, inputs: readonly CriterionInput[], context: OwnerOpContext, promote?: true): ObjectiveRecord {
  const adds: CorrectionOp[] = inputs.map(criterion => ({ op: "criterion.add", criterion }));
  return applyOps(record, promote === true ? [{ op: "schema.promote", to: 2 }, ...adds] : adds, record.version, context);
}

export function criterionFromInput(input: CriterionInput, id: string, configured: readonly TeamCommand[], pinned?: Pin[]): Criterion {
  const check = checkOf(input.check, configured);
  if (input.producer !== undefined && input.producer !== producerOf(check)) fail("objective-criterion-misfit");
  return verified({ id, origin: "owner", statement: input.statement, check, producer: producerOf(check), threshold: input.threshold, ...(pinned === undefined ? {} : { pinned }), state: "active" });
}

export function withHandle(evidence: readonly string[], prefix: string, handle: string): { evidence: string[]; replaced?: { handle: string; at: number } } {
  const at = evidence.findIndex(item => item.startsWith(prefix));
  const kept = evidence.filter((_, index) => index !== at);
  if (at === -1) return { evidence: [...kept, handle] };
  return { evidence: [...kept, handle], replaced: { handle: evidence[at]!, at } };
}

export function nextCriterionId(record: ObjectiveRecord): string {
  return nextId(record.criteria);
}

function nextId(criteria: readonly Criterion[]): string {
  const highest = criteria.reduce((max, item) => {
    const match = /^c(\d+)$/.exec(item.id);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `c${highest + 1}`;
}

function checkOf(input: CheckInput, configured: readonly TeamCommand[]): Check {
  if (input.kind !== "command" && input.kind !== "metric") return input;
  const digest = commandDigest(input.run);
  if (!configured.some(command => commandDigest(command) === digest)) fail("objective-command-unknown");
  return input.kind === "metric" ? { kind: "metric", command: digest, name: input.name } : { kind: "command", command: digest };
}

function verified(criterion: Criterion): Criterion {
  if (!thresholdFits(criterion.check, criterion.threshold)) fail("objective-criterion-misfit");
  if (canonicalBytes({ ...criterion, state: "retired" }) > CORRECTION_LIMITS.criterionCanonicalBytes) fail("objective-criterion-too-large");
  return criterion;
}

function editOf(current: Criterion, op: EditOp, configured: readonly TeamCommand[], resolved: Pin[] | undefined): Criterion {
  const check = op.check !== undefined ? checkOf(op.check, configured) : current.check;
  if ((check.kind === "metric") !== (current.check.kind === "metric")) fail("objective-criterion-misfit");
  const pinned = resolved === undefined ? current.pinned : resolved.length === 0 ? undefined : resolved;
  if (check.kind === "metric" && pinned === undefined) fail("objective-pin-required");
  return verified({
    id: current.id,
    origin: "owner",
    statement: op.statement ?? current.statement,
    check,
    producer: producerOf(check),
    threshold: op.threshold ?? current.threshold,
    ...(pinned === undefined ? {} : { pinned }),
    state: "active",
  });
}

function applyOps(record: ObjectiveRecord, ops: readonly CorrectionOp[], version: number, context: OwnerOpContext): ObjectiveRecord {
  if (findSecret(ops, { token: "", url: "" })) fail("objective-secret");

  let criteria: Criterion[] = [...record.criteria];
  let assumptions: Assumption[] = [...record.assumptions];
  let schemaVersion = record.schemaVersion;
  let promoted = false;
  let metricAdded = false;
  let pinsSet = false;
  const entries: LogEntry[] = [];
  let seq = (record.log[record.log.length - 1]?.seq ?? 0) + 1;
  const log = (op: string, id: string, before: Criterion | undefined, after: Criterion): void => {
    const entry: LogEntry = {
      seq: seq++, at: context.at, version, actor: "owner", authority: "direction", op, target: id, handle: context.requestId,
      after: logValue(after, `record:criterion:${id}`),
    };
    if (before !== undefined) entry.before = logValue(before, `record:criterion:${id}`);
    entries.push(entry);
  };
  const register = (op: string, target: string, before: unknown, after: unknown, ref: string): void => {
    const entry: LogEntry = {
      seq: seq++, at: context.at, version, actor: "owner", authority: "direction", op, target, handle: context.requestId,
      after: logValue(after, ref),
    };
    if (before !== undefined) entry.before = logValue(before, ref);
    entries.push(entry);
  };

  const pinsOf = (paths: readonly string[]): Pin[] => paths.map(path => {
    const found = context.pins?.entries.get(path);
    if (found === undefined) fail("objective-pin-unresolved");
    return found;
  });
  const pinsResolved = (id: string, paths: readonly string[]): void => {
    pinsSet = true;
    register(PINS_RESOLVED_OP, id, undefined, { commit: context.pins!.commit, paths }, `record:pins:${id}`);
  };

  for (const op of ops) {
    if (op.op === "schema.promote") {
      if (schemaVersion !== 1) fail("objective-promotion-unneeded");
      schemaVersion = 2;
      promoted = true;
      register(SCHEMA_PROMOTED_OP, "schema", { schemaVersion: 1 }, { schemaVersion: 2 }, "record:schema");
      continue;
    }
    if (op.op === "assumption.set") {
      const target = record.assumptions.find(item => item.id === op.id);
      if (target?.test.kind !== "owner" || target.origin === "member") fail("objective-assumption-target");
      const index = assumptions.findIndex(item => item.id === op.id);
      const current = assumptions[index]!;
      const handle = withHandle(current.evidence, "owner:", `owner:${context.requestId}`);
      const before: Record<string, unknown> = { status: current.status };
      if (current.ownerPinned !== undefined) before.ownerPinned = current.ownerPinned;
      if (handle.replaced !== undefined) before.replaced = handle.replaced;
      assumptions = assumptions.map((item, position) => (position === index ? { ...current, status: op.status, ownerPinned: true, evidence: handle.evidence } : item));
      register("assumption.set", op.id, before, { status: op.status }, `record:assumption:${op.id}`);
      continue;
    }
    if (op.op === "rating.record") {
      const named = record.criteria.some(item => item.state === "active" && item.check.kind === "owner-rating" && item.check.subject === op.subject)
        || record.assumptions.some(item => item.origin !== "member" && item.test.kind === "owner" && item.test.rating?.subject === op.subject);
      if (!named) fail("objective-rating-subject");
      if (context.rating === undefined) fail("objective-rating-no-head");
      const affected: { index: number; below: number }[] = [];
      assumptions.forEach((item, index) => {
        if (item.ownerPinned !== true && item.origin !== "member" && item.test.kind === "owner" && item.test.rating?.subject === op.subject) {
          affected.push({ index, below: item.test.rating.below });
        }
      });
      const chunks: { index: number; below: number }[][] = [];
      for (let start = 0; start < affected.length; start += CHANGES_PER_ENTRY) chunks.push(affected.slice(start, start + CHANGES_PER_ENTRY));
      if (chunks.length === 0) chunks.push([]);
      for (const chunk of chunks) {
        const before: { id: string; status: Assumption["status"]; replaced?: { handle: string; at: number } }[] = [];
        const changed: { id: string; status: Assumption["status"] }[] = [];
        for (const { index, below } of chunk) {
          const current = assumptions[index]!;
          const status = op.score < below ? "refuted" : "verified";
          const handle = withHandle(current.evidence, "rating:", `rating:${context.requestId}`);
          before.push(handle.replaced === undefined ? { id: current.id, status: current.status } : { id: current.id, status: current.status, replaced: handle.replaced });
          changed.push({ id: current.id, status });
          assumptions = assumptions.map((item, position) => (position === index ? { ...current, status, evidence: handle.evidence } : item));
        }
        const score = op.score;
        register("rating.recorded", op.subject, { assumptions: before }, {
          subject: op.subject, score, commit: context.rating.commit, cycle: context.rating.cycle, changed,
        }, `record:rating:${op.subject}`);
      }
      continue;
    }
    if (op.op === "criterion.add") {
      const created = criterionFromInput(op.criterion, nextId(criteria), context.configured, op.criterion.pins === undefined ? undefined : pinsOf(op.criterion.pins));
      metricAdded ||= created.check.kind === "metric";
      criteria = [...criteria, created];
      log("criterion.added", created.id, undefined, created);
      if (op.criterion.pins !== undefined) pinsResolved(created.id, op.criterion.pins);
      continue;
    }
    const current = record.criteria.find(item => item.id === op.id);
    if (current === undefined || current.state !== "active") fail("objective-op-target");
    const index = criteria.findIndex(item => item.id === op.id);
    if (op.op === "criterion.confirm") {
      if (current.origin !== "derived") fail("objective-op-target");
      const confirmed: Criterion = { ...current, origin: "owner" };
      delete confirmed.derivedFrom;
      criteria[index] = confirmed;
      log("criterion.confirmed", current.id, current, confirmed);
      continue;
    }
    if (current.id === "c0") fail("objective-op-c0");
    if (op.op === "criterion.retire") {
      const retired: Criterion = { ...current, state: "retired" };
      criteria[index] = retired;
      log("criterion.retired", current.id, current, retired);
      continue;
    }
    const edited = editOf(current, op, context.configured, op.pins === undefined ? undefined : pinsOf(op.pins));
    criteria[index] = edited;
    log("criterion.edited", current.id, current, edited);
    if (op.pins !== undefined && op.pins.length > 0) pinsResolved(current.id, op.pins);
  }

  if ((metricAdded || pinsSet) && schemaVersion === 1) fail("objective-promotion-required");
  if (promoted && !metricAdded && !pinsSet) fail("objective-promotion-unneeded");
  if (criteria.filter(item => item.state === "active").length > L.activeCriteria || criteria.length > L.criteria) {
    fail("objective-criteria-limit");
  }
  const fullLog = [...record.log, ...entries];
  if (record.log.length + entries.length > CORRECTION_LOG.entries || canonicalBytes(fullLog) > CORRECTION_LOG.bytes) {
    fail("objective-log-full");
  }

  const body = { ...record, schemaVersion, version, criteria, assumptions, log: fullLog };
  const sealed: ObjectiveRecord = { ...body, digest: recordDigest(body) };
  if (cappedBytes(sealed) > L.cappedBytes) fail("objective-too-large");
  if (recordDigestBytes(recordDigestFor(sealed, context.configured)) > RECORD_DIGEST_BYTES) fail("objective-digest-too-large");
  if (!objectiveRecordSchema.safeParse(sealed).success) fail("objective-op-refused");
  return sealed;
}
