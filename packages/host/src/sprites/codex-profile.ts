import { createHash } from "node:crypto";
import type { TeamAssignment, TeamMember, TeamRun } from "../team-types.js";
import { commitId } from "./seed.js";

export const reviewModel = "gpt-6.3-astra";
export const reviewEffort = "xhigh";

export function codexMember(run: Pick<TeamRun, "relayApplied" | "replay">, role: TeamAssignment["role"]) {
  return run.relayApplied === true && !run.replay && (role === "reviewer" || role === "intent-checker");
}

export function requireReviewModel(model?: TeamMember["modelProfile"]) {
  if (model?.provider !== "codex" || model.tier !== "strong" || model.model !== reviewModel ||
      model.effort !== reviewEffort || (model.dataUse ?? "standard") !== "standard" || model.limitFallback)
    throw new Error("Unsupported isolated Codex model");
}

export function codexViewerArgs(base: string | undefined, head: string | undefined, context: unknown) {
  return [commitId.parse(base), commitId.parse(head), createHash("sha256").update(JSON.stringify(context) + "\n").digest("hex")];
}
