import { budgetHandoff } from "./handoff-budget.js";
import type { ConversationPlan } from "./provider-conversations.js";
import { ContentError } from "./session-content.js";
import type { ContextHandoffPacket, HandoffDeliveryStatus, Thread, ThreadSelection } from "./wave-p1-types.js";

export type HandoffDelivery = Exclude<HandoffDeliveryStatus, "pending">;

export function handoffDelivery(plan: ConversationPlan): HandoffDelivery {
  return plan.resumeNativeSession ? "inline" : "injected";
}

export function prepareContextHandoff(
  thread: Thread, target: ThreadSelection, plan: ConversationPlan, id: string, createdAt: string,
  maxCharacters?: number,
): ContextHandoffPacket | undefined {
  if (plan.resumedMode === "native") return;
  const mode = plan.resumedMode === "delta-handoff" ? "delta-since-native" : "full-budgeted";
  const existing = thread.handoffs.find(packet => packet.id === id);
  if (existing) {
    if (existing.fromSessionId !== thread.activeSessionId || existing.toProvider !== target.provider || existing.mode !== mode) {
      throw new ContentError("This handoff ID belongs to another switch.");
    }
    return existing;
  }
  const packet: ContextHandoffPacket = {
    id, threadId: thread.id, fromSessionId: thread.activeSessionId,
    fromProvider: thread.currentSelection.provider, toProvider: target.provider, mode,
    objectiveHeader: structuredClone(thread.objectiveHeader),
    ...budgetHandoff({
      threadId: thread.id, objectiveHeader: thread.objectiveHeader, turns: thread.turns, mode,
      toProvider: target.provider, continuationId: target.continuationId, lastTurnIndex: plan.binding?.lastTurnIndex, maxCharacters,
    }),
    deliveryStatus: "pending", createdAt,
  };
  thread.handoffs.push(packet);
  return packet;
}

export function markHandoffDelivered(
  thread: Thread, packetId: string, sessionId: string, status: HandoffDelivery, at: string,
): ContextHandoffPacket {
  const packet = thread.handoffs.find(item => item.id === packetId);
  if (!packet || packet.threadId !== thread.id || packet.toSessionId !== sessionId) {
    throw new ContentError("This handoff does not belong to the target session.");
  }
  if (packet.deliveryStatus !== "pending") return packet;
  if (thread.activeSessionId !== sessionId || (status !== "inline" && status !== "injected")) {
    throw new ContentError("Invalid handoff delivery.");
  }
  packet.deliveryStatus = status;
  packet.deliveredAt = at;
  return packet;
}
