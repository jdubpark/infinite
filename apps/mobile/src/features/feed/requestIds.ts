import type { FeedAnswerDecisionRequest, FeedCreatePostRequest } from "@infinite/attention/feed";

export function composeRequestKey(input: Omit<FeedCreatePostRequest, "requestId">) {
  const { dispatchMode, replyToId, quotePostId, projectId, expectedTarget, body } = input;
  return JSON.stringify(["create", dispatchMode ?? "broadcast", replyToId, quotePostId, projectId,
    expectedTarget?.kind, expectedTarget?.id, body, input.opportunityId]);
}

export function decisionRequestKey(postId: string, input: Omit<FeedAnswerDecisionRequest, "requestId">) {
  return JSON.stringify(["decision", postId, input.revision, input.optionId, input.text]);
}

const pendingRequestIds = new Map<string, Map<string, string>>();

export function clearFeedRequestIds(machineKey: string) {
  pendingRequestIds.delete(machineKey);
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
    if (pending?.get(key) !== id) return;
    pending.delete(key);
    if (!pending.size) clearFeedRequestIds(machineKey);
  }

  return { acquire, release };
}
