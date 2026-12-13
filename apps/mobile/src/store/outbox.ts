import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { useEffect, useMemo, useSyncExternalStore } from "react";

export type OfflineFollowUpMode = "queue" | "steer";

export interface OfflineFollowUpItem {
  id: string;
  machineId: string;
  sessionId: string;
  threadId?: string;
  requestId: string;
  revision: number;
  text: string;
  mode: OfflineFollowUpMode;
  createdAt: string;
  lastError?: string;
}

export interface EnqueueOfflineFollowUpInput {
  id?: string;
  machineId: string;
  sessionId: string;
  threadId?: string;
  requestId?: string;
  revision?: number;
  text: string;
  mode: OfflineFollowUpMode;
  createdAt?: string;
}

export interface UpdateOfflineFollowUpPatch {
  text?: string;
  mode?: OfflineFollowUpMode;
  revision?: number;
  lastError?: string;
}

export interface FlushOfflineOutboxOptions {
  machineId?: string;
  sessionId?: string;
  send: (
    path: string,
    body: { requestId: string; revision: number; text: string; mode: OfflineFollowUpMode },
  ) => Promise<unknown>;
  isOfflineError?: (error: unknown) => boolean;
  isPermanentError?: (error: unknown) => boolean;
}

export interface FlushOfflineOutboxResult {
  sent: OfflineFollowUpItem[];
  remaining: OfflineFollowUpItem[];
  failed: { item: OfflineFollowUpItem; error: string }[];
}

const OUTBOX_KEY = "infinite.followup.outbox.v1";
const EMPTY: OfflineFollowUpItem[] = [];

let snapshot: OfflineFollowUpItem[] | undefined;
let loading: Promise<OfflineFollowUpItem[]> | undefined;
let writes: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();
const activeFlushes = new Map<string, Promise<FlushOfflineOutboxResult>>();

function sameItems(left: readonly OfflineFollowUpItem[], right: readonly OfflineFollowUpItem[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id
      || a.machineId !== b.machineId
      || a.sessionId !== b.sessionId
      || a.threadId !== b.threadId
      || a.requestId !== b.requestId
      || a.revision !== b.revision
      || a.text !== b.text
      || a.mode !== b.mode
      || a.createdAt !== b.createdAt
      || a.lastError !== b.lastError
    ) {
      return false;
    }
  }
  return true;
}

function publish(items: OfflineFollowUpItem[]) {
  if (snapshot && sameItems(snapshot, items)) return;
  snapshot = items;
  listeners.forEach(listener => listener());
}

function isValidItem(value: unknown): value is OfflineFollowUpItem {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === "string"
    && typeof item.machineId === "string"
    && typeof item.sessionId === "string"
    && (item.threadId === undefined || typeof item.threadId === "string")
    && typeof item.requestId === "string"
    && typeof item.revision === "number"
    && Number.isSafeInteger(item.revision)
    && item.revision >= 1
    && typeof item.text === "string"
    && item.text.length > 0
    && (item.mode === "queue" || item.mode === "steer")
    && typeof item.createdAt === "string";
}

function sortItems(items: readonly OfflineFollowUpItem[]): OfflineFollowUpItem[] {
  return [...items].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
}

async function persist(items: OfflineFollowUpItem[]) {
  await SecureStore.setItemAsync(OUTBOX_KEY, JSON.stringify(items), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

async function readStoredOutbox(): Promise<OfflineFollowUpItem[]> {
  const raw = await SecureStore.getItemAsync(OUTBOX_KEY);
  if (!raw) return EMPTY;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY;
    return sortItems(parsed.filter(isValidItem));
  } catch {
    return EMPTY;
  }
}

async function loadOutbox(): Promise<OfflineFollowUpItem[]> {
  loading ??= writes
    .then(() => readStoredOutbox())
    .then(items => {
      publish(items);
      return items;
    })
    .finally(() => {
      loading = undefined;
    });
  return loading;
}

function mutate(change: (items: OfflineFollowUpItem[]) => OfflineFollowUpItem[]): Promise<OfflineFollowUpItem[]> {
  const next = writes.then(async () => {
    const current = await readStoredOutbox();
    const updated = sortItems(change(current));
    await persist(updated);
    publish(updated);
    return updated;
  });
  writes = next.then(() => {}, () => {});
  return next;
}

function filterItems(
  items: readonly OfflineFollowUpItem[],
  filter?: { machineId?: string; sessionId?: string; threadId?: string },
): OfflineFollowUpItem[] {
  if (!filter) return [...items];
  return items.filter(item =>
    (filter.machineId === undefined || item.machineId === filter.machineId)
    && (filter.sessionId === undefined || item.sessionId === filter.sessionId)
    && (filter.threadId === undefined || item.threadId === filter.threadId),
  );
}

export async function listOfflineFollowUps(
  filter?: { machineId?: string; sessionId?: string; threadId?: string },
): Promise<OfflineFollowUpItem[]> {
  const items = await loadOutbox();
  return filterItems(items, filter);
}

export async function enqueueOfflineFollowUp(input: EnqueueOfflineFollowUpInput): Promise<OfflineFollowUpItem> {
  const trimmed = input.text.trim();
  if (!trimmed) throw new Error("Follow-up message cannot be empty.");
  const entry: OfflineFollowUpItem = {
    id: input.id ?? Crypto.randomUUID(),
    machineId: input.machineId,
    sessionId: input.sessionId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    requestId: input.requestId ?? Crypto.randomUUID(),
    revision: input.revision ?? 1,
    text: trimmed,
    mode: input.mode,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
  let saved = entry;
  await mutate(items => {
    const existing = items.find(
      item => item.id === entry.id
        || (item.machineId === entry.machineId && item.sessionId === entry.sessionId && item.requestId === entry.requestId),
    );
    if (existing) {
      saved = existing;
      return items;
    }
    return [...items, entry];
  });
  return saved;
}

export async function updateOfflineFollowUp(
  id: string,
  patch: UpdateOfflineFollowUpPatch,
): Promise<OfflineFollowUpItem | null> {
  let updatedItem: OfflineFollowUpItem | null = null;
  await mutate(items =>
    items.map(item => {
      if (item.id !== id) return item;
      const nextText = patch.text !== undefined ? patch.text.trim() : item.text;
      if (!nextText) return item;
      const nextMode = patch.mode ?? item.mode;
      const changed = nextText !== item.text || nextMode !== item.mode;
      const nextRevision = changed
        ? Math.max(item.revision + 1, patch.revision ?? item.revision + 1)
        : Math.max(item.revision, patch.revision ?? item.revision);
      const next: OfflineFollowUpItem = {
        ...item,
        text: nextText,
        mode: nextMode,
        revision: nextRevision,
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      };
      if (changed && patch.lastError === undefined) delete next.lastError;
      updatedItem = next;
      return next;
    }),
  );
  return updatedItem;
}

async function removeOfflineFollowUpIfUnchanged(id: string, flushedRevision: number): Promise<boolean> {
  let removed = false;
  await mutate(items =>
    items.filter(item => {
      if (item.id !== id) return true;
      if (item.revision <= flushedRevision) {
        removed = true;
        return false;
      }
      return true;
    }),
  );
  return removed;
}

async function setOfflineFollowUpErrorIfUnchanged(id: string, flushedRevision: number, lastError: string): Promise<void> {
  await mutate(items =>
    items.map(item => (item.id === id && item.revision <= flushedRevision ? { ...item, lastError } : item)),
  );
}

export async function removeOfflineFollowUp(id: string): Promise<boolean> {
  let removed = false;
  await mutate(items => {
    const next = items.filter(item => {
      if (item.id === id) {
        removed = true;
        return false;
      }
      return true;
    });
    return next;
  });
  return removed;
}

function defaultOfflineError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; code?: unknown; name?: unknown };
  if (record.name === "AbortError") return true;
  if (record.status === 0 || record.status === 408 || record.status === 429) return true;
  if (typeof record.status === "number" && record.status >= 500) return true;
  return record.code === "offline"
    || record.code === "disconnected"
    || record.code === "timeout"
    || record.code === "handshake-timeout"
    || record.code === "connection-failed"
    || record.code === "upstream-unavailable";
}

function defaultPermanentError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 400 || status === 403 || status === 404;
}

export function flushOfflineOutbox(options: FlushOfflineOutboxOptions): Promise<FlushOfflineOutboxResult> {
  const scopeKey = `${options.machineId ?? "*"}:${options.sessionId ?? "*"}`;
  const existing = activeFlushes.get(scopeKey);
  if (existing) return existing;

  const isOffline = options.isOfflineError ?? defaultOfflineError;
  const isPermanent = options.isPermanentError ?? defaultPermanentError;

  const run = (async (): Promise<FlushOfflineOutboxResult> => {
    const candidates = await listOfflineFollowUps({
      machineId: options.machineId,
      sessionId: options.sessionId,
    });
    const sent: OfflineFollowUpItem[] = [];
    const failed: { item: OfflineFollowUpItem; error: string }[] = [];

    for (const candidate of candidates) {
      const latest = (await listOfflineFollowUps({
        machineId: options.machineId,
        sessionId: options.sessionId,
      })).find(entry => entry.id === candidate.id);
      if (!latest) continue;
      const flushedRevision = latest.revision;
      const path = latest.threadId
        ? `/threads/${encodeURIComponent(latest.threadId)}/followups`
        : `/sessions/${encodeURIComponent(latest.sessionId)}/followups`;
      try {
        const response = await options.send(path, {
          requestId: latest.requestId,
          revision: flushedRevision,
          text: latest.text,
          mode: latest.mode,
        });
        const matched = response && typeof response === "object" && Array.isArray((response as { items?: unknown }).items)
          ? ((response as { items: { requestId?: string; status?: string; revision?: number; text?: string; mode?: string }[] }).items)
              .find(entry => entry.requestId === latest.requestId)
          : undefined;
        const textOrModeMismatch = matched !== undefined
          && (matched.text !== latest.text
            || (matched.mode !== undefined && matched.mode !== latest.mode));
        const conflicted = matched !== undefined
          && (textOrModeMismatch
            || (matched.status !== "queued" && typeof matched.revision === "number" && flushedRevision > matched.revision));
        if (matched && conflicted) {
          const conflictMessage = matched.status === "queued"
            ? `Follow-up already modified on another device at revision ${matched.revision ?? "unknown"}`
            : `Follow-up already ${matched.status ?? "handled"} at revision ${matched.revision ?? "unknown"} before offline edit`;
          await setOfflineFollowUpErrorIfUnchanged(latest.id, flushedRevision, conflictMessage).catch(() => {});
          failed.push({ item: latest, error: conflictMessage });
          continue;
        }
        const removed = await removeOfflineFollowUpIfUnchanged(latest.id, flushedRevision);
        if (removed) sent.push(latest);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Failed to send queued follow-up";
        if (isOffline(error)) {
          break;
        }
        if (isPermanent(error)) {
          await removeOfflineFollowUpIfUnchanged(latest.id, flushedRevision).catch(() => {});
          failed.push({ item: latest, error: message });
          continue;
        }
        await setOfflineFollowUpErrorIfUnchanged(latest.id, flushedRevision, message).catch(() => {});
        failed.push({ item: latest, error: message });
      }
    }

    const remaining = await listOfflineFollowUps({
      machineId: options.machineId,
      sessionId: options.sessionId,
    });
    return { sent, remaining, failed };
  })().finally(() => {
    if (activeFlushes.get(scopeKey) === run) activeFlushes.delete(scopeKey);
  });

  activeFlushes.set(scopeKey, run);
  return run;
}

export function useOfflineFollowUps(machineId?: string, sessionId?: string): OfflineFollowUpItem[] {
  const all = useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot ?? EMPTY,
  );
  useEffect(() => {
    void loadOutbox().catch(() => {});
  }, []);
  return useMemo(
    () => filterItems(all, { machineId, sessionId }),
    [all, machineId, sessionId],
  );
}
