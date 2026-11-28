import { PINS_RESOLVED_OP, SCHEMA_PROMOTED_OP } from "../packages/host/src/objective-types.js";
import type { Criterion, LogEntry, ObjectiveRecord } from "../packages/host/src/objective-types.js";
import { nextSeq, sealRecord } from "../packages/host/src/objective-write.js";

const PINNED_AT = "c".repeat(40);

export function promotionEntry(record: ObjectiveRecord): LogEntry {
  return {
    seq: nextSeq(record), at: record.log[record.log.length - 1]!.at, version: record.version, actor: "owner", authority: "direction",
    op: SCHEMA_PROMOTED_OP, target: "schema", before: { inline: { schemaVersion: 1 } }, after: { inline: { schemaVersion: 2 } },
  };
}

export function pinsEntry(record: ObjectiveRecord, seq: number, criterion: Criterion): LogEntry {
  return {
    seq, at: record.log[record.log.length - 1]!.at, version: record.version, actor: "owner", authority: "direction",
    op: PINS_RESOLVED_OP, target: criterion.id, after: { inline: { commit: PINNED_AT, paths: (criterion.pinned ?? []).map(pin => pin.path) } },
  };
}

export function promotedSeal(record: ObjectiveRecord, changes: Partial<ObjectiveRecord>): ObjectiveRecord {
  const promotion = promotionEntry(record);
  const pinned = (changes.criteria ?? []).filter(item => (item.pinned?.length ?? 0) > 0);
  const entries = pinned.map((item, index) => pinsEntry(record, promotion.seq + 1 + index, item));
  return sealRecord(record, { ...changes, schemaVersion: 2 }, [promotion, ...entries]);
}

export function repinnedSeal(record: ObjectiveRecord, criteria: Criterion[]): ObjectiveRecord {
  const current = (item: Criterion) => record.log.filter(entry => entry.op === PINS_RESOLVED_OP && entry.target === item.id).at(-1);
  const stale = (item: Criterion) => {
    const after = current(item)?.after;
    const paths = after !== undefined && "inline" in after ? (after.inline as { paths?: string[] }).paths : undefined;
    return JSON.stringify(paths) !== JSON.stringify((item.pinned ?? []).map(pin => pin.path));
  };
  const entries = criteria.filter(item => (item.pinned?.length ?? 0) > 0 && stale(item)).map((item, index) => pinsEntry(record, nextSeq(record) + index, item));
  return sealRecord(record, { criteria }, entries);
}
