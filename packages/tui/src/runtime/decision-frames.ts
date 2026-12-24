import { activeQueueDecision, answerRevision, decisionTargetKey } from "../state/decision-queue.js";
import { currentDeepView } from "../state/store.js";
import type { MutationEntry, QueueDecision, WorkbenchState } from "../state/types.js";

export type DecisionFrame = {
  signature: string;
  targetKey: string;
  revision: ReturnType<typeof answerRevision>;
};

export function presented(state: WorkbenchState, forKeys = false): DecisionFrame | undefined {
  const top = [...state.overlays].reverse().find(item => item.kind !== "slash" && item.kind !== "mention");
  const inline = top?.kind === "decision-inline" ? top : undefined;
  const deep = currentDeepView(state);
  if (!inline && (top || deep || state.activeWorkspace !== "decisions")) return undefined;
  const active = activeQueueDecision(state.decisions);
  const decision = inline ? state.decisions.decisions.find(item => item.key === inline.decisionKey) : active;
  if (!decision || (forKeys && decision.key !== active?.key)) return undefined;
  const revision = answerRevision(decision);
  return {
    signature: JSON.stringify([state.activeWorkspace, deep?.kind, decision.key, revision, inline?.revision]),
    targetKey: decisionTargetKey(decision.key),
    revision,
  };
}

export class DecisionFrames {
  private shown?: DecisionFrame;
  private readonly drafts = new Map<string, { text: string; revision: DecisionFrame["revision"] }>();
  private awaitingPaint = false;

  get painted(): DecisionFrame | undefined {
    return this.shown;
  }

  paint(frame: DecisionFrame | undefined): void {
    if (frame?.signature !== this.shown?.signature) this.shown = frame;
    this.awaitingPaint = false;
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
  }
}
