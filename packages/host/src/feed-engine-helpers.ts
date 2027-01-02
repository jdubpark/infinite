import type {
  FeedActionReceipt,
  FeedDecisionAttachment,
  FeedProfile,
  FeedStance,
} from "@infinite/attention/feed";
import { FeedError } from "./feed-store.js";
import type { Role } from "./types.js";

export const recorded = (detail: string): FeedActionReceipt => ({ kind: "recorded", detail });

export const opposing = (stance: FeedStance): boolean => stance === "challenge" || stance === "escalate";

export function authorize(role: Role, ownerOnly = false): void {
  if (role !== "owner" && (ownerOnly || role !== "controller"))
    throw new FeedError("forbidden", "This device cannot perform this action.", 403);
}

export function checkDecision(attachment: FeedDecisionAttachment, decision: FeedDecisionAttachment): void {
  if (attachment.revision !== decision.revision || attachment.question !== decision.question ||
      attachment.promptKind !== decision.promptKind || attachment.answerMode !== decision.answerMode ||
      attachment.options.map(o => o.id).join("\0") !== decision.options.map(o => o.id).join("\0") ||
      attachment.options.some((option, i) => option.key !== decision.options[i]?.key || option.label !== decision.options[i]?.label))
    throw new FeedError("stale-decision", "The host changed this decision.", 409);
}

export const debateWithheld = () =>
  new FeedError("invalid-state", "No debate started. The host cannot confirm where the content of this work came from.", 409);

export function rethrowDebateWithheld(error: unknown): undefined {
  if (error instanceof FeedError && error.code === "invalid-state") throw error;
  return undefined;
}

export function currentActor(profile: FeedProfile): boolean {
  return profile.origin === "swarm-persona" && !profile.paused && profile.status !== "stopped";
}

export function rotate<T>(values: T[], by: number): T[] {
  if (!values.length) return [];
  const index = by % values.length;
  return values.slice(index).concat(values.slice(0, index));
}
