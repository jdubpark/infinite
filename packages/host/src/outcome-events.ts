import { projectorDefinition } from "./evidence/outbox.js";
import type { EvidenceTx } from "./evidence/types.js";

const PREVIOUS_KINDS: readonly string[] = [
  "run.created", "run.prepared", "member.started", "member.configured", "member.reported", "member.stopped",
  "task.integrated", "scout.completed", "task.escalated", "review.recorded", "review.tree", "repair.started",
  "repair.integrated", "repair.paths", "delivery.recorded", "rating.recorded", "run.blocked",
  "run.revision-advanced", "run.settled", "run.deleted", "ledger.gap",
];

export const OUTCOME_KINDS: readonly string[] = [
  ...PREVIOUS_KINDS, "relay.applied", "search.admitted", "search.started", "search.widened",
  "search.captured", "search.gated", "search.resolved", "search.abandoned", "search.measured",
];

export function upgradeOutcomeProjector(tx: EvidenceTx): void {
  if (!tx.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projector_cursors'")) return;
  tx.run("UPDATE projector_cursors SET definition=? WHERE name='outcomes' AND definition=?",
    projectorDefinition("outcomes", OUTCOME_KINDS), projectorDefinition("outcomes", PREVIOUS_KINDS));
}
