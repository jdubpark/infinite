import type { OperationReceiptStore } from "./evidence/operation-receipts.js";
import type { EvidenceTx } from "./evidence/types.js";
import type { GoalService } from "./goals.js";
import type { MissionService } from "./missions.js";
import type { StoredOperationIdentity } from "./operation-receipt-helpers.js";
import type { TeamService } from "./teams.js";

export type RequestTargets = {
  teams: Pick<TeamService, "lookupOperation">;
  goals: Pick<GoalService, "lookupOperation">;
  missions: Pick<MissionService, "lookupOperation">;
};

export type Preparation<T = unknown> = {
  fingerprint: string;
  prepared?: boolean;
  removed?: boolean;
  value?: T;
  op?: StoredOperationIdentity;
};

export function targetRecordedNothing(targets: RequestTargets | undefined, requestId: string, saved: Preparation): boolean {
  const { kind, id } = (saved.value ?? {}) as { kind?: unknown; id?: unknown };
  const target = kind === "team" ? targets?.teams : kind === "goal" ? targets?.goals : kind === "mission" ? targets?.missions : undefined;
  if (!target || typeof id !== "string") return false;
  const lookup = target.lookupOperation(id, requestId);
  return !lookup.found && lookup.entityExists && lookup.receiptsFull !== true;
}

export function closePreparation(tx: EvidenceTx, key: string, saved: Preparation, receipts?: OperationReceiptStore): void {
  if (saved.prepared && saved.op && !receipts?.available()) return;
  if (saved.op) receipts?.withdrawPendingInTx(tx, saved.op.operationId);
  tx.run("DELETE FROM feed_meta WHERE meta_key=?", key);
}

export function closeLeftPreparations(tx: EvidenceTx, targets: RequestTargets, receipts?: OperationReceiptStore): void {
  for (const row of tx.all<{ meta_key: string; sealed: string }>("SELECT meta_key, sealed FROM feed_meta WHERE length(meta_key)=64")) {
    const saved = tx.open<Preparation>("feed_meta", row.meta_key, row.sealed);
    if (saved.op && targetRecordedNothing(targets, saved.op.operationId, saved)) closePreparation(tx, row.meta_key, saved, receipts);
  }
}
