import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Crypto from "expo-crypto";
import type { FeedControlTarget, FeedPostView, FeedProfile, FeedProfileActionKind } from "@infinite/attention/feed";
import { api, connectionKey, type Connection, type Me } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { runFeedProfileAction } from "./api";
import { canSteerTarget, isUncertainError } from "./parts";
import { feedRequestIds } from "./requestIds";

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

export function useFeedRequestIds(connection: Connection) {
  const machineKey = connectionKey(connection);
  const { acquire, release } = useMemo(() => feedRequestIds(machineKey, Crypto.randomUUID), [machineKey]);
  const settleError = useCallback(
    (key: string, requestId: string, error: unknown) => {
      if (!isUncertainError(error)) release(key, requestId);
    },
    [release],
  );
  const updateProfile = useCallback(async (profile: FeedProfile, action: FeedProfileActionKind) => {
    const target = action === "pause" || action === "resume" ? profile.controlTarget : undefined;
    const expectedTarget = target && { kind: target.kind, id: target.id };
    const key = JSON.stringify(["profile", profile.id, action, expectedTarget]);
    const requestId = acquire(key);
    try {
      const response = await runFeedProfileAction(connection, profile.id, { requestId, action, expectedTarget });
      release(key, requestId);
      return response;
    } catch (error) {
      settleError(key, requestId, error);
      throw error;
    }
  }, [acquire, connection, release, settleError]);
  return useMemo(() => ({ acquire, release, settleError, updateProfile }), [acquire, release, settleError, updateProfile]);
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
