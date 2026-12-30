import { useEffect, useSyncExternalStore } from "react";
import * as Crypto from "expo-crypto";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import {
  evaluateWitnessCheckpoint,
  type AuditProofPage,
  type MeAudit,
  type RestoreCurrentSummary,
  type SignedCheckpoint,
  type WitnessAlarm,
  type WitnessRecord,
  type WitnessRequest,
} from "@infinite/remote";
import { api, connectionKey, registerMeAuditObserver, type Connection, type Me } from "./client";
import { inForeground, onForegroundChange } from "./foreground";

const MAX_PHONE_PROOF_ROWS = 20_000;
const REFRESH_INTERVAL_MS = 300_000;

export type MobileWitnessState = {
  record?: WitnessRecord;
  alarm?: WitnessAlarm;
  storageError?: string;
  verificationFailed?: boolean;
  restorePrompt?: { summary: RestoreCurrentSummary; lostRows: number; observed: SignedCheckpoint };
  restoreNotice?: { summary: RestoreCurrentSummary; lostRows: number };
};

const states = new Map<string, MobileWitnessState>();
const inFlight = new Map<string, Promise<void>>();
const auditPromises = new WeakMap<MeAudit, Promise<void>>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

function notify() {
  snapshotVersion += 1;
  for (const listener of listeners) listener();
}

function storeKeyFor(connKey: string): string {
  const safe = connKey.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  let hash = 2166136261;
  for (let i = 0; i < connKey.length; i++) {
    hash ^= connKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = (hash >>> 0).toString(16).padStart(8, "0");
  return `infinite.witness.v1.${safe}.${suffix}`;
}

async function loadRecord(connKey: string): Promise<{ status: "ok"; record: WitnessRecord | undefined } | { status: "unreadable"; error: string }> {
  const existingState = states.get(connKey);
  if (existingState?.record && !existingState.storageError) {
    return { status: "ok", record: existingState.record };
  }
  let raw: string | null;
  try {
    raw = await SecureStore.getItemAsync(storeKeyFor(connKey));
  } catch (error) {
    return { status: "unreadable", error: error instanceof Error ? error.message : "SecureStore read failed" };
  }
  if (raw === null) return { status: "ok", record: undefined };
  try {
    const parsed = JSON.parse(raw) as Partial<WitnessRecord>;
    if (parsed && parsed.version === 1 && parsed.signed && typeof parsed.publicKey === "string") {
      return { status: "ok", record: parsed as WitnessRecord };
    }
    return { status: "unreadable", error: "Stored witness record is corrupt." };
  } catch {
    return { status: "unreadable", error: "Stored witness record is not valid JSON." };
  }
}

async function saveRecord(connKey: string, record: WitnessRecord): Promise<void> {
  await SecureStore.setItemAsync(storeKeyFor(connKey), JSON.stringify(record), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

async function notifyAlarm(connection: Connection, alarm: WitnessAlarm): Promise<void> {
  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: "Host audit alarm",
        body: `${connection.label ?? connection.url} reported ${alarm.code}. Inspect before trusting automated actions.`,
        data: { alarm: alarm.code, connection: connectionKey(connection) },
      },
      trigger: null,
    });
  } catch {
  }
}

export function getWitnessState(connection: Connection | null | undefined): MobileWitnessState | undefined {
  if (!connection) return undefined;
  return states.get(connectionKey(connection));
}

export function isConnectionAlarmed(connection: Connection | null | undefined): boolean {
  const current = getWitnessState(connection);
  return Boolean(current?.alarm || current?.record?.alarm || current?.storageError || current?.verificationFailed);
}

export function dismissRestoreNotice(connection: Connection): void {
  const key = connectionKey(connection);
  const prev = states.get(key);
  if (prev?.restoreNotice) {
    const { restoreNotice: _ignored, ...rest } = prev;
    states.set(key, rest);
    notify();
  }
  const previous = inFlight.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    const loaded = await loadRecord(key);
    if (loaded.status !== "ok" || !loaded.record) return;
    if (!loaded.record.restoreNotice && !states.get(key)?.restoreNotice) return;
    const { restoreNotice: _removed, ...cleaned } = loaded.record;
    await saveRecord(key, cleaned);
    const cur = states.get(key);
    const { restoreNotice: _curNotice, ...curRest } = cur ?? {};
    states.set(key, { ...curRest, record: cleaned });
    notify();
  }).catch(() => {});
  const tracked = run.finally(() => {
    if (inFlight.get(key) === tracked) inFlight.delete(key);
  });
  inFlight.set(key, tracked);
}

function hydrateWitness(connection: Connection): Promise<void> {
  const key = connectionKey(connection);
  if (states.has(key)) return Promise.resolve();
  const previous = inFlight.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    if (states.has(key)) return;
    const loaded = await loadRecord(key);
    if (loaded.status === "unreadable") {
      states.set(key, { storageError: loaded.error });
      notify();
      return;
    }
    if (loaded.record) {
      states.set(key, {
        record: loaded.record,
        ...(loaded.record.alarm ? { alarm: loaded.record.alarm } : {}),
        ...(loaded.record.restoreNotice ? { restoreNotice: loaded.record.restoreNotice } : {}),
      });
      notify();
    }
  }).catch(() => {});
  const tracked = run.finally(() => {
    if (inFlight.get(key) === tracked) inFlight.delete(key);
  });
  inFlight.set(key, tracked);
  return tracked;
}

export function observeMeAudit(
  connection: Connection,
  role: "owner" | "controller" | "viewer",
  audit: MeAudit | undefined,
): Promise<void> {
  if (audit) {
    const shared = auditPromises.get(audit);
    if (shared) return shared;
  }
  const key = connectionKey(connection);
  const previous = inFlight.get(key) ?? Promise.resolve();
  let writeFailedMessage: string | undefined;
  const run = previous.catch(() => {}).then(async () => {
    const loaded = await loadRecord(key);
    if (loaded.status === "unreadable") {
      states.set(key, { storageError: loaded.error });
      notify();
      return;
    }
    const stored = loaded.record;
    const expectedPublicKey = connection.auth?.checkpointPublicKey;
    if (!audit?.signed) {
      if (stored || expectedPublicKey !== undefined) {
        states.set(key, {
          ...(stored ? { record: stored } : {}),
          ...(stored?.alarm ? { alarm: stored.alarm } : {}),
          ...(stored?.restoreNotice ? { restoreNotice: stored.restoreNotice } : {}),
          verificationFailed: true,
        });
        notify();
      } else {
        const prev = states.get(key);
        if (prev?.verificationFailed) {
          const { verificationFailed: _cleared, ...rest } = prev;
          states.set(key, rest);
          notify();
        }
      }
      return;
    }
    const prevNotice = states.get(key)?.restoreNotice ?? stored?.restoreNotice;
    const hadAlarm = Boolean(states.get(key)?.alarm || stored?.alarm);
    let latestPersisted: WitnessRecord | undefined = stored;
    const persistSafe = async (record: WitnessRecord) => {
      try {
        await saveRecord(key, record);
      } catch (error) {
        writeFailedMessage = error instanceof Error ? error.message : "SecureStore write failed";
        throw error;
      }
    };
    const result = await evaluateWitnessCheckpoint({
      connection: key,
      stored,
      incoming: audit.signed,
      role,
      holdReasons: audit.holdReasons,
      ...(expectedPublicKey !== undefined ? { expectedPublicKey } : {}),
      maxProofRowsPerRefresh: MAX_PHONE_PROOF_ROWS,
      persistRecord: async record => {
        await persistSafe(record);
        latestPersisted = record;
        const { verificationFailed: _cleared, ...prev } = states.get(key) ?? {};
        const notice = record.restoreNotice ?? prev.restoreNotice ?? prevNotice;
        states.set(key, {
          ...prev,
          record,
          ...(record.alarm ? { alarm: record.alarm } : {}),
          ...(notice && !record.alarm ? { restoreNotice: notice } : {}),
        });
        notify();
      },
      transport: {
        fetchProof: (afterSeq, limit) => api<AuditProofPage>(connection, `/audit/proof?after=${afterSeq}&limit=${limit}`),
        fetchRestoreCurrent: async () => {
          const res = await api<{ restore: RestoreCurrentSummary | null }>(connection, "/audit/restore/current");
          return res.restore ?? undefined;
        },
        postWitness: async (request: WitnessRequest) => {
          await api(connection, "/audit/witness", { method: "POST", body: request });
        },
        requestId: () => Crypto.randomUUID(),
      },
    });
    const durableRecord = result.record ?? latestPersisted;
    const nextNotice = result.restoreNotice ?? (result.alarm || result.restorePrompt ? undefined : prevNotice);
    let syncedRecord = durableRecord;
    if (durableRecord) {
      if (nextNotice && durableRecord.restoreNotice !== nextNotice) {
        syncedRecord = { ...durableRecord, restoreNotice: nextNotice };
        await persistSafe(syncedRecord);
      } else if (!nextNotice && durableRecord.restoreNotice !== undefined) {
        const { restoreNotice: _removed, ...cleaned } = durableRecord;
        syncedRecord = cleaned;
        await persistSafe(syncedRecord);
      }
    }
    const nextState: MobileWitnessState = {
      ...(syncedRecord ? { record: syncedRecord } : {}),
      ...(result.alarm ? { alarm: result.alarm } : syncedRecord?.alarm ? { alarm: syncedRecord.alarm } : {}),
      ...(result.restorePrompt ? { restorePrompt: result.restorePrompt } : {}),
      ...(nextNotice ? { restoreNotice: nextNotice } : {}),
    };
    states.set(key, nextState);
    notify();
    if (result.alarm && !hadAlarm) {
      await notifyAlarm(connection, result.alarm);
    }
  }).catch(() => {
    const prev = states.get(key);
    states.set(key, {
      ...(prev?.record ? { record: prev.record } : {}),
      ...(prev?.alarm ? { alarm: prev.alarm } : {}),
      ...(prev?.restoreNotice ? { restoreNotice: prev.restoreNotice } : {}),
      ...(writeFailedMessage !== undefined ? { storageError: writeFailedMessage } : { verificationFailed: true }),
    });
    notify();
  });
  const tracked = run.finally(() => {
    if (inFlight.get(key) === tracked) inFlight.delete(key);
  });
  inFlight.set(key, tracked);
  if (audit) auditPromises.set(audit, tracked);
  return tracked;
}

registerMeAuditObserver((connection, role, audit) => {
  void observeMeAudit(connection, role, audit);
});

export async function refreshWitness(connection: Connection): Promise<void> {
  try {
    const me = await api<Me>(connection, "/me");
    await observeMeAudit(connection, me.role, me.audit);
  } catch {
  }
}

export async function declareHostRestore(connection: Connection, reason: string): Promise<void> {
  const key = connectionKey(connection);
  const loaded = await loadRecord(key);
  const stored = loaded.status === "ok" ? loaded.record : undefined;
  await api(connection, "/audit/restore/declare", {
    method: "POST",
    body: {
      requestId: Crypto.randomUUID(),
      reason: reason.trim() || "Restored from backup",
      ...(stored ? { seen: stored.signed } : {}),
    },
  });
  await refreshWitness(connection);
}

export async function acknowledgeHostRestore(connection: Connection, restoreId: string): Promise<void> {
  const key = connectionKey(connection);
  const loaded = await loadRecord(key);
  const stored = loaded.status === "ok" ? loaded.record : undefined;
  await api(connection, "/audit/restore/ack", {
    method: "POST",
    body: {
      requestId: Crypto.randomUUID(),
      restoreId,
      confirm: "restored-from-backup",
      ...(stored ? { seen: stored.signed } : {}),
    },
  });
  await refreshWitness(connection);
}

export function useWitnessState(connection: Connection | null | undefined): MobileWitnessState | undefined {
  useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => snapshotVersion,
  );
  return getWitnessState(connection);
}

export function useWitnessPolling(connection: Connection | null | undefined): void {
  useEffect(() => {
    if (!connection) return;
    void hydrateWitness(connection);
    if (inForeground()) void refreshWitness(connection);
    const unsubscribe = onForegroundChange(foreground => {
      if (foreground) void refreshWitness(connection);
    });
    const timer = setInterval(() => {
      if (inForeground()) void refreshWitness(connection);
    }, REFRESH_INTERVAL_MS);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [connection]);
}
