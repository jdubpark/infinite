import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Crypto from "expo-crypto";
import type {
  FeedActionReceipt,
  FeedAnswerDecisionResponse,
  FeedArenaConfigRequest,
  FeedArenaConfigResponse,
  FeedControlTarget,
  FeedCreatePostRequest,
  FeedCreatePostResponse,
  FeedEngageKind,
  FeedEngageResponse,
  FeedOpportunityActionRequest,
  FeedOpportunityActionResponse,
  FeedPostView,
  FeedProfile,
  FeedProfileActionKind,
  FeedProfileActionResponse,
  FeedReadNotificationsResponse,
} from "@infinite/attention/feed";
import { OperationReconciler, prepareOperation, type OperationTarget } from "@infinite/remote";
import {
  api,
  ApiError,
  connectionKey,
  dispatchPreparedOperation,
  reconcilePreparedOperation,
  type Connection,
  type Me,
} from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { getFeedPost } from "./api";
import { canSteerTarget, isUncertainError } from "./parts";
import { composeRequestKey, decisionRequestKey, feedRequestIds } from "./requestIds";

export const PAGE_LIMIT = 30;
export const STATUS_POLL_MS = 2500;
export const THREAD_POLL_MS = 2500;
export const PROFILE_POLL_MS = 6000;
export const NOTIF_POLL_MS = 5000;
export const ME_POLL_MS = 30_000;
const RECEIPT_TTL_MS = 5000;

export function useFeedSteering(role: Me["role"] | undefined, post?: FeedPostView | null) {
  const [selected, setSelected] = useState<{ postId: string; target: FeedControlTarget } | null>(null);
  const current = post?.steerTarget;
  const target = canSteerTarget(role, current) ? current : undefined;
  const changed = selected !== null && (selected.postId !== post?.id ||
    selected.target.kind !== target?.kind || selected.target.id !== target.id);
  return {
    target,
    enabled: selected !== null && !changed,
    changed,
    reset: () => setSelected(null),
    toggle: () => setSelected(!selected && target && post ? { postId: post.id, target } : null),
  };
}

export interface ExecuteFeedOperationInput<T> {
  readonly key: string;
  readonly action: string;
  readonly path: string;
  readonly target: OperationTarget | ((requestId: string) => OperationTarget);
  readonly buildBody: (requestId: string) => Record<string, unknown>;
  readonly expectedRevision?: number;
  readonly readLegacyEntity?: () => Promise<{ exists: boolean; revision?: number; settled?: boolean }>;
  readonly onReconciledSettled?: () => Promise<T>;
}

export function useFeedRequestIds(connection: Connection) {
  const machineKey = connectionKey(connection);
  const { acquire, release, getOperation, setOperation, clearOperation } = useMemo(
    () => feedRequestIds(machineKey, Crypto.randomUUID),
    [machineKey],
  );
  const settleError = useCallback(
    (key: string, requestId: string, error: unknown) => {
      if (!isUncertainError(error)) release(key, requestId);
    },
    [release],
  );
  const execute = useCallback(
    async <T,>(input: ExecuteFeedOperationInput<T>): Promise<T> => {
      let entry = getOperation(input.key);
      if (entry) {
        const reconciled = await reconcilePreparedOperation(connection, entry.reconciler, {
          readLegacyEntity: input.readLegacyEntity,
        });
        if (reconciled === "Settled") {
          release(input.key, entry.prepared.operationId);
          if (input.onReconciledSettled) return await input.onReconciledSettled();
          throw new ApiError("This action was already recorded on the host. Refresh to view it.", 409, "already-resolved");
        }
        if (reconciled === "Superseded") {
          release(input.key, entry.prepared.operationId);
          throw new ApiError("The item changed before your request could be retried. Refresh and try again.", 409, "stale-target");
        }
        if (reconciled !== "Replayable") {
          throw new ApiError("Delivery is still unconfirmed. Reconcile again when connected.", 0, "delivery-unknown");
        }
      } else {
        const requestId = acquire(input.key);
        const body = input.buildBody(requestId);
        const target = typeof input.target === "function" ? input.target(requestId) : input.target;
        const prepared = prepareOperation({
          operationId: requestId,
          action: input.action,
          method: "POST",
          path: input.path,
          target,
          body,
        });
        const reconciler = new OperationReconciler<unknown>(prepared, {
          ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
        });
        entry = { prepared, reconciler };
        setOperation(input.key, entry);
      }

      entry.reconciler.beginDispatch();
      const disposition = await dispatchPreparedOperation<T>(connection, entry.prepared);
      const nextState = entry.reconciler.recordResponse(disposition);
      if (nextState === "Settled" && disposition.status === "succeeded") {
        release(input.key, entry.prepared.operationId);
        return disposition.data;
      }
      if (nextState === "FailedNoEffect" && disposition.status === "failed") {
        release(input.key, entry.prepared.operationId);
        throw new ApiError(disposition.message, disposition.httpStatus, disposition.code);
      }
      const message = disposition.status === "indeterminate" ? disposition.message : "Delivery is unconfirmed.";
      const code = disposition.status === "indeterminate" ? disposition.code : "delivery-unknown";
      throw new ApiError(message, 0, code);
    },
    [acquire, connection, getOperation, release, setOperation],
  );
  const updateProfile = useCallback(async (profile: FeedProfile, action: FeedProfileActionKind) => {
    const target = action === "pause" || action === "resume" ? profile.controlTarget : undefined;
    const expectedTarget = target && { kind: target.kind, id: target.id };
    const key = JSON.stringify(["profile", profile.id, action, expectedTarget]);
    return await execute<FeedProfileActionResponse>({
      key,
      action: "profile-action",
      path: `/feed/profiles/${encodeURIComponent(profile.id)}/action`,
      target: { kind: "feed-post", id: profile.id },
      buildBody: requestId => ({ requestId, action, ...(expectedTarget ? { expectedTarget } : {}) }),
    });
  }, [execute]);
  const engage = useCallback(async (postId: string, kind: FeedEngageKind, active?: boolean) => {
    const key = `engage:${postId}:${kind}:${active === undefined ? "auto" : active ? "1" : "0"}`;
    return await execute<FeedEngageResponse>({
      key,
      action: "engage",
      path: `/feed/posts/${encodeURIComponent(postId)}/engage`,
      target: { kind: "feed-post", id: postId },
      buildBody: requestId => ({ requestId, kind, ...(active === undefined ? {} : { active }) }),
      onReconciledSettled: async () => {
        const latest = await getFeedPost(connection, postId);
        return { post: latest.focal, priorityBoosted: false };
      },
    });
  }, [connection, execute]);
  const answerDecision = useCallback(async (postId: string, input: { optionId?: string; text?: string; revision?: number }) => {
    const key = decisionRequestKey(postId, input);
    return await execute<FeedAnswerDecisionResponse>({
      key,
      action: "answer",
      path: `/feed/decisions/${encodeURIComponent(postId)}/answer`,
      target: { kind: "feed-post", id: postId },
      buildBody: requestId => ({ requestId, ...input }),
      ...(input.revision === undefined ? {} : { expectedRevision: input.revision }),
      readLegacyEntity: async () => {
        const latest = await getFeedPost(connection, postId);
        return {
          exists: true,
          ...(latest.focal.decision?.revision === undefined ? {} : { revision: latest.focal.decision.revision }),
          settled: latest.focal.decision?.resolved === true,
        };
      },
      onReconciledSettled: async () => {
        const latest = await getFeedPost(connection, postId);
        return { post: latest.focal, receipt: { kind: "recorded", detail: "Decision answer was already recorded." } };
      },
    });
  }, [connection, execute]);
  const createPost = useCallback(async (input: Omit<FeedCreatePostRequest, "requestId">) => {
    const mode = input.dispatchMode ?? "broadcast";
    const key = composeRequestKey(input);
    return await execute<FeedCreatePostResponse | { readonly reconciled: true; readonly receipt: FeedActionReceipt }>({
      key,
      action: "create-post",
      path: "/feed/posts",
      target: requestId => ({ kind: "feed-post", id: requestId }),
      buildBody: requestId => ({ requestId, ...input, dispatchMode: mode }),
      onReconciledSettled: async () => ({
        reconciled: true as const,
        receipt: { kind: "recorded" as const, detail: "Post was already recorded on the host." },
      }),
    });
  }, [execute]);
  const opportunityAction = useCallback(async (id: string, action: FeedOpportunityActionRequest["action"]) => {
    const key = JSON.stringify(["opportunity", id, action]);
    return await execute<FeedOpportunityActionResponse>({
      key,
      action: "opportunity-action",
      path: `/feed/opportunities/${encodeURIComponent(id)}/action`,
      target: { kind: "feed-opportunity", id },
      buildBody: requestId => ({ action, requestId }),
      onReconciledSettled: async () => ({ receipt: { kind: "recorded", detail: "Change was already recorded." } }),
    });
  }, [execute]);
  const updateArena = useCallback(async (input: Omit<FeedArenaConfigRequest, "requestId">) => {
    const key = `arena:${input.speed ?? ""}:${input.triggerBurst ? "burst" : ""}:${input.topic ?? ""}`;
    return await execute<FeedArenaConfigResponse>({
      key,
      action: "arena-config",
      path: "/feed/arena/config",
      target: { kind: "feed-space", id: "arena" },
      buildBody: requestId => ({ requestId, ...input }),
    });
  }, [execute]);
  const markNotificationsRead = useCallback(async (upToSeq: number) => {
    const key = `read:${upToSeq}`;
    return await execute<FeedReadNotificationsResponse>({
      key,
      action: "notifications-read",
      path: "/feed/notifications/read",
      target: { kind: "feed-space", id: "notifications" },
      buildBody: requestId => ({ requestId, upToSeq }),
      onReconciledSettled: async () => ({ unreadCount: 0 }),
    });
  }, [execute]);
  return useMemo(
    () => ({
      acquire,
      release,
      settleError,
      execute,
      clearOperation,
      updateProfile,
      engage,
      answerDecision,
      createPost,
      opportunityAction,
      updateArena,
      markNotificationsRead,
    }),
    [
      acquire,
      answerDecision,
      clearOperation,
      createPost,
      engage,
      execute,
      markNotificationsRead,
      opportunityAction,
      release,
      settleError,
      updateArena,
      updateProfile,
    ],
  );
}

export function useProfileActions() {
  const pending = useRef(new Set<string>());
  const [busyProfiles, setBusy] = useState<ReadonlySet<string>>(new Set());
  const runProfileAction = useCallback(async (id: string, action: () => Promise<void>) => {
    if (pending.current.has(id)) return;
    pending.current.add(id);
    setBusy(new Set(pending.current));
    try {
      await action();
    } finally {
      pending.current.delete(id);
      setBusy(new Set(pending.current));
    }
  }, []);
  return { busyProfiles, runProfileAction };
}

export function useFeedMe(connection: Connection) {
  return usePoll(() => api<Me>(connection, "/me"), ME_POLL_MS, [connection]);
}

export function isMeFeedUnsupported(me: Me | null): boolean {
  return me !== null && me.capabilities?.feed === undefined;
}

export function useReceiptNotice() {
  const [text, setText] = useState("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = useCallback((detail: string) => {
    clearTimeout(timerRef.current);
    setText(detail);
    if (!detail) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      setText("");
    }, RECEIPT_TTL_MS);
  }, []);

  const clear = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
    setText("");
  }, []);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  return { text, show, clear };
}

export function dedupePosts(posts: readonly FeedPostView[]): FeedPostView[] {
  const seen = new Set<string>();
  const out: FeedPostView[] = [];
  for (const post of posts) {
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    out.push(post);
  }
  return out;
}
