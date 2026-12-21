import { EvidenceStore, evidenceDatabasePath } from "../../packages/host/src/evidence/store.js";
import type { RunEvent } from "../../packages/host/src/evidence/types.js";
import type { schedulerFixture } from "./team-scheduler.js";

export type Fixture = ReturnType<typeof schedulerFixture>;

export function openStore(f: Fixture, key: Buffer): EvidenceStore {
  return new EvidenceStore({ databasePath: evidenceDatabasePath(f.config.stateDir), vaultKey: key });
}

export function allEvents(store: EvidenceStore, runId: string): RunEvent[] {
  const events: RunEvent[] = [];
  let after = 0;
  for (;;) {
    const page = store.events({ runId, after, limit: 500 });
    events.push(...page.events);
    if (!page.more) return events;
    after = page.cursor;
  }
}

export function eventsOfKind(store: EvidenceStore, runId: string, kind: string): RunEvent[] {
  return allEvents(store, runId).filter(event => event.kind === kind);
}
