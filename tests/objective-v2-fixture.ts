import { SCHEMA_PROMOTED_OP } from "../packages/host/src/objective-types.js";
import type { LogEntry, ObjectiveRecord } from "../packages/host/src/objective-types.js";
import { nextSeq, sealRecord } from "../packages/host/src/objective-write.js";

export function promotionEntry(record: ObjectiveRecord): LogEntry {
  return {
    seq: nextSeq(record), at: record.log[record.log.length - 1]!.at, version: record.version, actor: "owner", authority: "direction",
    op: SCHEMA_PROMOTED_OP, target: "schema", before: { inline: { schemaVersion: 1 } }, after: { inline: { schemaVersion: 2 } },
  };
}

export function promotedSeal(record: ObjectiveRecord, changes: Partial<ObjectiveRecord>): ObjectiveRecord {
  return sealRecord(record, { ...changes, schemaVersion: 2 }, [promotionEntry(record)]);
}
