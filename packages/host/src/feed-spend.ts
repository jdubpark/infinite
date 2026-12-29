import type { EvidenceStore } from "./evidence/store.js";
import type { EvidenceDb } from "./evidence/types.js";
import { feedModule } from "./feed-schema.js";
import { utcDay } from "./fuse/rules.js";
import type { FuseSpendReader } from "./fuse/types.js";

export type ModelTurn = { at: number; projectId?: string };
type TurnWindow = Omit<Parameters<FuseSpendReader>[0], "window">;
export const spendKey = (at: number) => `model-turns:${utcDay(at)}`;

export function countModelTurns(db: EvidenceDb, { sinceMs, now, scope, projectId }: TurnWindow): number {
  const buckets = db.all<{ meta_key: string; sealed: string }>(
    "SELECT meta_key, sealed FROM feed_meta WHERE meta_key BETWEEN ? AND ?", spendKey(sinceMs), spendKey(now));
  let total = 0;
  for (const bucket of buckets) {
    const rows = db.open<ModelTurn[]>("feed_meta", bucket.meta_key, bucket.sealed);
    for (const row of rows) {
      if (row.at >= sinceMs && row.at <= now && (scope === "host" || projectId && row.projectId === projectId)) total++;
    }
  }
  return total;
}

export function withFeedSpend(evidence: EvidenceStore, read: FuseSpendReader): FuseSpendReader {
  return input => {
    const sample = read(input);
    if (!sample.available) return sample;
    const status = evidence.status();
    if (status.state !== "ready") return { ...sample, available: false };
    const turns = evidence.read(db => {
      if (status.modules.feed !== "ready") {
        const schema = db.get<{ read_version: number }>("SELECT read_version FROM schema_modules WHERE name=?", feedModule.name);
        if (!schema) return 0;
        if (schema.read_version !== feedModule.readVersion) return undefined;
      }
      return countModelTurns(db, input);
    });
    if (turns === undefined) return { ...sample, available: false };
    return { ...sample, unmeasuredSessions: sample.unmeasuredSessions + turns };
  };
}
