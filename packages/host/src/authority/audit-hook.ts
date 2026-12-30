import type { AuditService } from "../audit/service.js";
import type { AuditChain } from "../evidence/audit-chain.js";
import type { EvidenceStore } from "../evidence/store.js";
import type { AuthorityAuditHook } from "./types.js";

export function createAuthorityAuditHook(
  evidence: EvidenceStore,
  auditChain: AuditChain,
  audit: AuditService,
): AuthorityAuditHook {
  return (tx, entry) => {
    const state = audit.auditState();
    if (state !== "consistent" && state !== "held") return;
    if (evidence.status().modules["audit-chain"] !== "ready") return;
    const gateState = audit.gate.state();
    if (gateState.state === "held" && (gateState.reasons.includes("chain-corrupt") || gateState.reasons.includes("chain-unavailable"))) {
      return;
    }
    return auditChain.appendInTx(tx, {
      action: entry.action === "authority.rollback-detected" ? "authority.rollback-detected" : "authority.advanced",
      actor: { kind: entry.actor === "host" ? "host" : "operator", id: entry.actor },
      object: { kind: "authority-scope", id: entry.object },
      detail: { ...entry.detail, rawAction: entry.action },
    });
  };
}
