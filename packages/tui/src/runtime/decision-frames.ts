import { activeQueueDecision, answerRevision, decisionTargetKey } from "../state/decision-queue.js";
import { currentDeepView, topOverlay } from "../state/store.js";
import type { MutationEntry, OverlayState, QueueDecision, WorkbenchState } from "../state/types.js";

export type DecisionFrame = {
  signature: string;
  targetKey: string;
  revision: ReturnType<typeof answerRevision>;
};

type InlineDecision = Extract<OverlayState, { kind: "decision-inline" }>;

export type DrawnDecision = DecisionFrame & { content: string };

export function decisionFrame(state: WorkbenchState, decision: QueueDecision, inline?: InlineDecision): DecisionFrame {
  const revision = answerRevision(decision);
  return {
    signature: JSON.stringify([state.activeWorkspace, currentDeepView(state)?.kind, decision.key, revision, inline?.revision]),
    targetKey: decisionTargetKey(decision.key),
    revision,
  };
}

export function presented(state: WorkbenchState, forKeys = false): DecisionFrame | undefined {
  const top = [...state.overlays].reverse().find(item => item.kind !== "slash" && item.kind !== "mention");
  const inline = top?.kind === "decision-inline" ? top : undefined;
  const deep = currentDeepView(state);
  if (!inline && (top || deep || state.activeWorkspace !== "decisions")) return undefined;
  const active = activeQueueDecision(state.decisions);
  const decision = inline ? state.decisions.decisions.find(item => item.key === inline.decisionKey) : active;
  if (!decision || (forKeys && decision.key !== active?.key)) return undefined;
  return decisionFrame(state, decision, inline);
}

export class DecisionFrames {
  private shown?: DrawnDecision;
  private pendingNotice?: DecisionFrame;
  private readonly drafts = new Map<string, { text: string; revision: DecisionFrame["revision"] }>();
  private awaitingPaint = false;

  get painted(): DrawnDecision | undefined {
    return this.shown;
  }

  readonly needsNotice = (frame: DrawnDecision): boolean => {
    const pending = this.pendingNotice;
    if (pending?.targetKey === frame.targetKey && pending.revision === frame.revision) return true;
    const previous = this.shown;
    return previous?.targetKey === frame.targetKey && previous.revision !== frame.revision && previous.content === frame.content;
  };

  paint(frame: DrawnDecision | undefined, state: WorkbenchState): void {
    const overlay = topOverlay(state);
    if (overlay?.kind === "slash" || overlay?.kind === "mention") {
      frame = this.unseen(state) ? undefined : this.shown;
    }
    if (frame) this.pendingNotice = this.needsNotice(frame) ? frame : undefined;
    if (frame?.signature !== this.shown?.signature) this.shown = frame;
    else if (frame && this.shown) this.shown.content = frame.content;
    this.awaitingPaint = false;
  }

  acknowledgeNotice(origin: DecisionFrame | undefined): boolean {
    if (!this.pendingNotice || origin !== this.shown) return false;
    this.pendingNotice = undefined;
    return !this.awaitingPaint;
  }

  holdEnter(scope: string): boolean {
    return this.awaitingPaint && scope.startsWith("decision:");
  }

  unseen(state: WorkbenchState, forKeys = false): boolean {
    const current = presented(state, forKeys);
    return !current || current.signature !== this.shown?.signature;
  }

  private matches(request: DecisionFrame, text: string): boolean {
    const draft = this.drafts.get(request.targetKey);
    return draft?.text === text && draft.revision === request.revision;
  }

  edit(scope: string, before: string, after: string, origin: DecisionFrame | undefined): void {
    if (before === after) return;
    if (!after || origin !== this.shown || origin?.targetKey !== scope || (before && !this.matches(origin, before))) {
      this.drafts.delete(scope);
    } else {
      this.drafts.set(scope, { text: after, revision: origin.revision });
    }
  }

  canSubmit(state: WorkbenchState, targetKey: string, text: string): boolean {
    if (!targetKey.startsWith("decision:")) return true;
    const request = this.painted;
    return request?.targetKey === targetKey && !this.unseen(state) && this.matches(request, text);
  }

  canRetry(state: WorkbenchState, entry: MutationEntry): boolean {
    if (!entry.targetKey.startsWith("decision:")) return true;
    const request = this.painted;
    return request?.targetKey === entry.targetKey && request.revision === entry.payload.revision && !this.unseen(state);
  }

  refuse(state: WorkbenchState, text?: string): void {
    this.awaitingPaint = true;
    const request = presented(state);
    if (request && text !== undefined) this.drafts.set(request.targetKey, { text, revision: request.revision });
  }

  retain(decisions: readonly QueueDecision[]): void {
    const live = new Set(decisions.map(decision => decisionTargetKey(decision.key)));
    for (const key of this.drafts.keys()) {
      if (!live.has(key)) this.drafts.delete(key);
    }
    if (this.painted && !live.has(this.painted.targetKey)) this.shown = undefined;
    if (this.pendingNotice && !live.has(this.pendingNotice.targetKey)) this.pendingNotice = undefined;
  }
}
