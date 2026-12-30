import type { Prompt } from "../types.js";
import type { SwarmTeam } from "./types.js";

type RunApprovals = Pick<SwarmTeam, "permissions" | "permissionsRevokedAt" | "permissionDecisions" | "lineup">;
export type AskedPrompt = Pick<Prompt, "id" | "owner" | "multiSelect" | "delegable"> & { kind: string; destructive?: unknown };

export const reviewed = (prompt?: Pick<Prompt, "owner">): boolean => prompt?.owner !== undefined && prompt.owner !== "user";

export function approvalOwner(team: RunApprovals, sessionId: string, prompt?: AskedPrompt): "coordinator" | "person" {
  if (prompt?.owner) return reviewed(prompt) ? "coordinator" : "person";
  const decision = [...(team.permissionDecisions ?? [])].reverse().find(item => item.targetSessionId === sessionId && item.promptId === prompt?.id);
  if (decision) return ["pending", "reviewing", "approved", "answering"].includes(decision.status) ? "coordinator" : "person";
  const delegated = Boolean(team.permissions) && !team.permissionsRevokedAt && (team.permissionDecisions?.length ?? 0) < (team.permissions?.maxDecisions ?? 0);
  return delegated && team.lineup?.coordinator.tier === "strong" && prompt?.delegable === true && prompt.kind === "permission" && !prompt.destructive && !prompt.multiSelect ? "coordinator" : "person";
}
