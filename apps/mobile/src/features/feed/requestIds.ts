import type { FeedAnswerDecisionRequest, FeedCreatePostRequest } from "@infinite/attention/feed";
import type { OperationReconciler, PreparedOperation } from "@infinite/remote";

export function composeRequestKey(input: Omit<FeedCreatePostRequest, "requestId">) {
  const { dispatchMode, replyToId, quotePostId, projectId, expectedTarget, body } = input;
  return JSON.stringify(["create", dispatchMode ?? "broadcast", replyToId, quotePostId, projectId,
    expectedTarget?.kind, expectedTarget?.id, body, input.opportunityId]);
}

export function decisionRequestKey(postId: string, input: Omit<FeedAnswerDecisionRequest, "requestId">) {
  return JSON.stringify(["decision", postId, input.revision, input.optionId, input.text]);
}

export interface PendingFeedOperation {
  readonly prepared: PreparedOperation;
  readonly reconciler: OperationReconciler<unknown>;
}

const pendingRequestIds = new Map<string, Map<string, string>>();
const pendingOperations = new Map<string, Map<string, PendingFeedOperation>>();

export function clearFeedRequestIds(machineKey: string) {
  pendingRequestIds.delete(machineKey);
  pendingOperations.delete(machineKey);
}

export function feedRequestIds(machineKey: string, newId: () => string) {
  function acquire(key: string) {
    const pending = pendingRequestIds.get(machineKey) ?? new Map<string, string>();
    const prior = pending.get(key);
    if (prior) return prior;
    const id = newId();
    pending.set(key, id);
    pendingRequestIds.set(machineKey, pending);
    return id;
  }

  function release(key: string, id: string) {
    const pending = pendingRequestIds.get(machineKey);
    if (pending?.get(key) === id) {
      pending.delete(key);
      if (!pending.size) pendingRequestIds.delete(machineKey);
    }
    const ops = pendingOperations.get(machineKey);
    if (ops?.get(key)?.prepared.operationId === id.toLowerCase()) {
      ops.delete(key);
      if (!ops.size) pendingOperations.delete(machineKey);
    }
  }

  function getOperation(key: string): PendingFeedOperation | undefined {
    return pendingOperations.get(machineKey)?.get(key);
  }

  function setOperation(key: string, op: PendingFeedOperation): void {
    let ops = pendingOperations.get(machineKey);
    if (!ops) pendingOperations.set(machineKey, ops = new Map());
    ops.set(key, op);
  }

  function clearOperation(key: string): void {
    const ops = pendingOperations.get(machineKey);
    if (!ops) return;
    ops.delete(key);
    if (!ops.size) pendingOperations.delete(machineKey);
  }

  return { acquire, release, getOperation, setOperation, clearOperation };
}
