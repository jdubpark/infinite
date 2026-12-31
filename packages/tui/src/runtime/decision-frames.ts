import { getUncertainMutations } from "../state/actions.js";
import type { ComposerState } from "../state/composer.js";
import { activeQueueDecision, answerRevision, decisionTargetKey } from "../state/decision-queue.js";
import { canPerformMutation, currentDeepView, topOverlay } from "../state/store.js";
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

function matchesRequest(request: DecisionFrame | undefined, entry: MutationEntry): boolean {
  return request?.targetKey === entry.targetKey && request.revision === entry.payload.revision;
}

export const isSending = (state: WorkbenchState, { uncertainRequestId: id, heldDrafts }: ComposerState): boolean =>
  id !== undefined && heldDrafts?.has(id) === true && !getUncertainMutations(state.mutations).some(entry => entry.requestId === id);

export type UncertainReceipt =
  | { kind: "draft"; requestId?: string; elsewhere: boolean; composerFocused: boolean; retryHere: boolean }
  | { kind: "other"; entry: MutationEntry; releaseHere: boolean }
  | { kind: "elsewhere" | "open" | "return" | "enlarge"; entry: MutationEntry }
  | { kind: "orphan"; entry: MutationEntry; discardHere: boolean }
  | { kind: "shown"; entry: MutationEntry; retryAllowed: boolean; cancelHere: boolean };

export function resolveUncertainReceipt(
  state: WorkbenchState, composer: ComposerState, drawn: DecisionFrame | undefined,
): UncertainReceipt | undefined {
  const pending = getUncertainMutations(state.mutations);
  const shown = presented(state);
  if (composer.lock === "uncertain") {
    const requestId = composer.uncertainRequestId;
    const held = pending.find(item => item.requestId === requestId);
    const composerFocused = state.focus === "composer";
    if (!held) return { kind: "draft", requestId, elsewhere: false, composerFocused, retryHere: false };
    const decision = held.targetKey.startsWith("decision:");
    const elsewhere = !!shown && decision && !matchesRequest(shown, held);
    const top = topOverlay(state);
    const seen = !decision || (matchesRequest(drawn, held) && drawn?.signature === shown?.signature);
    const retryHere = composerFocused && (!top || top.kind === "decision-inline") && seen
      && canPerformMutation(state, held.kind, held.decisionKind).allowed;
    return { kind: "draft", requestId, elsewhere, composerFocused, retryHere };
  }
  const entry = pending.find(item => item.targetKey === shown?.targetKey)
    ?? pending.find(item => item.targetKey.startsWith("decision:"))
    ?? pending[0];
  if (!entry || entry.targetKey.startsWith("decision:")) return entry && resolveEntryReceipt(state, entry, drawn);
  return { kind: "other", entry, releaseHere: composer.isEmpty && !composer.heldDrafts?.has(entry.requestId) };
}

export function resolveEntryReceipt(state: WorkbenchState, entry: MutationEntry, drawn: DecisionFrame | undefined): UncertainReceipt {
  const shown = presented(state);
  const navigating = state.focus === "navigation" && state.decisions.destructiveConfirm === null;
  const onPage = navigating && state.activeWorkspace === "decisions" && state.overlays.length === 0 && currentDeepView(state) === null;
  if (!state.decisions.decisions.some(item => decisionTargetKey(item.key) === entry.targetKey)) {
    return { kind: "orphan", entry, discardHere: onPage };
  }
  if (!shown) return { kind: "open", entry };
  if (!matchesRequest(shown, entry)) return { kind: "elsewhere", entry };
  const inline = navigating && topOverlay(state)?.kind === "decision-inline";
  if (!onPage && !inline) return { kind: "return", entry };
  if (onPage && !drawn) return { kind: "enlarge", entry };
  if (!drawn || drawn.signature !== presented(state, true)?.signature) return { kind: "open", entry };
  const retryAllowed = canPerformMutation(state, entry.kind, entry.decisionKind).allowed;
  return { kind: "shown", entry, retryAllowed, cancelHere: onPage };
}

export class DecisionFrames {
  private shown?: DrawnDecision;
  private readonly lastDrawn = new Map<string, DrawnDecision>();
  private pendingNotice?: DecisionFrame;
  private readonly drafts = new Map<string, { text: string; revision: DecisionFrame["revision"] }>();
  private awaitingPaint = false;

  get painted(): DrawnDecision | undefined {
    return this.shown;
  }

  readonly needsNotice = (frame: DrawnDecision): boolean => {
    const pending = this.pendingNotice;
    if (pending?.targetKey === frame.targetKey && pending.revision === frame.revision) return true;
    const previous = this.lastDrawn.get(frame.targetKey);
    return previous !== undefined && previous.revision !== frame.revision && previous.content === frame.content;
  };

  paint(frame: DrawnDecision | undefined, state: WorkbenchState): void {
    const overlay = topOverlay(state);
    if (overlay?.kind === "slash" || overlay?.kind === "mention") {
      frame = this.unseen(state) ? undefined : this.shown;
    }
    if (frame) {
      this.pendingNotice = this.needsNotice(frame) ? frame : undefined;
      this.lastDrawn.set(frame.targetKey, frame);
    }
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
    return matchesRequest(this.painted, entry) && !this.unseen(state);
  }

  refuse(state: WorkbenchState, text?: string): void {
    this.awaitingPaint = true;
    const request = presented(state);
    if (request && text !== undefined) this.drafts.set(request.targetKey, { text, revision: request.revision });
  }

  retain(decisions: readonly QueueDecision[]): void {
    const live = new Set(decisions.map(decision => decisionTargetKey(decision.key)));
    for (const records of [this.drafts, this.lastDrawn]) {
      for (const key of records.keys()) {
        if (!live.has(key)) records.delete(key);
      }
    }
    if (this.painted && !live.has(this.painted.targetKey)) this.shown = undefined;
    if (this.pendingNotice && !live.has(this.pendingNotice.targetKey)) this.pendingNotice = undefined;
  }
}
