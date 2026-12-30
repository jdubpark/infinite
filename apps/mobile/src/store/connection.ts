import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import { useSyncExternalStore } from "react";
import { connectionKey, type Connection } from "../api/client";

const PROFILES_KEY = "infinite.machines.v2";
const PENDING_ENROLLMENTS_KEY = "infinite.pending-enrollments.v1";

export type PendingEnrollment = {
  id: string;
  connection: Connection;
  expectedMachineId: string;
  expectedDeviceId: string;
  expectedRole: "owner" | "controller" | "viewer";
  expectedMachineLabel: string;
  createdAt: string;
};

type SavedConnections = { active: string; profiles: Connection[] };
const EMPTY: SavedConnections = { active: "", profiles: [] };
const EMPTY_PENDING: PendingEnrollment[] = [];
let snapshot: SavedConnections | undefined;
let loading: Promise<SavedConnections> | undefined;
let pendingSnapshot: PendingEnrollment[] | undefined;
let pendingLoading: Promise<PendingEnrollment[]> | undefined;
const listeners = new Set<() => void>();
const pendingListeners = new Set<() => void>();

function publish(saved: SavedConnections) {
  snapshot = saved;
  listeners.forEach(listener => listener());
}

function publishPending(pending: PendingEnrollment[]) {
  pendingSnapshot = pending;
  pendingListeners.forEach(listener => listener());
}

export function useConnections() {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => listeners.delete(listener); },
    () => snapshot ?? EMPTY,
  );
}

export function usePendingEnrollments() {
  return useSyncExternalStore(
    listener => { pendingListeners.add(listener); return () => pendingListeners.delete(listener); },
    () => pendingSnapshot ?? EMPTY_PENDING,
  );
}

export async function loadConnections(): Promise<SavedConnections> {
  if (snapshot) return snapshot;
  loading ??= (async () => {
    const value = await SecureStore.getItemAsync(PROFILES_KEY);
    return value ? JSON.parse(value) as SavedConnections : EMPTY;
  })().then(saved => { publish(saved); return saved; }).finally(() => { loading = undefined; });
  return loading;
}

export async function loadPendingEnrollments(): Promise<PendingEnrollment[]> {
  if (pendingSnapshot) return pendingSnapshot;
  pendingLoading ??= (async () => {
    const value = await SecureStore.getItemAsync(PENDING_ENROLLMENTS_KEY);
    return value ? JSON.parse(value) as PendingEnrollment[] : EMPTY_PENDING;
  })().then(entries => { publishPending(entries); return entries; }).finally(() => { pendingLoading = undefined; });
  return pendingLoading;
}

async function persist(saved: SavedConnections) {
  await SecureStore.setItemAsync(PROFILES_KEY, JSON.stringify(saved), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

async function persistPending(entries: PendingEnrollment[]) {
  await SecureStore.setItemAsync(PENDING_ENROLLMENTS_KEY, JSON.stringify(entries), {
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
  });
}

let writes: Promise<void> = Promise.resolve();
function update(change: (saved: SavedConnections) => SavedConnections) {
  const next = writes.then(async () => {
    await loadConnections();
    const saved = change(snapshot ?? EMPTY);
    await persist(saved);
    publish(saved);
  });
  writes = next.catch(() => {});
  return next;
}

let pendingWrites: Promise<void> = Promise.resolve();
function updatePending(change: (entries: PendingEnrollment[]) => PendingEnrollment[]) {
  const next = pendingWrites.then(async () => {
    await loadPendingEnrollments();
    const entries = change(pendingSnapshot ?? EMPTY_PENDING);
    await persistPending(entries);
    publishPending(entries);
  });
  pendingWrites = next.catch(() => {});
  return next;
}

export async function loadConnection(id?: string): Promise<Connection | null> {
  const saved = await loadConnections();
  return saved.profiles.find(profile => connectionKey(profile) === (id ?? saved.active)) ?? null;
}

export async function saveConnection(connection: Connection) {
  const next = { ...connection, id: connection.id ?? Crypto.randomUUID() };
  await update(saved => ({ active: next.id, profiles: [...saved.profiles.filter(profile => connectionKey(profile) !== next.id), next] }));
  return next;
}

export async function updateSavedConnection(connection: Connection) {
  const key = connectionKey(connection);
  await update(saved => {
    if (!saved.profiles.some(profile => connectionKey(profile) === key)) return saved;
    return {
      ...saved,
      profiles: saved.profiles.map(profile => connectionKey(profile) === key ? connection : profile),
    };
  });
  return connection;
}

export async function savePendingEnrollment(entry: PendingEnrollment): Promise<PendingEnrollment> {
  await updatePending(entries => [...entries.filter(item => item.id !== entry.id), entry]);
  return entry;
}

export async function clearPendingEnrollment(id: string): Promise<void> {
  await updatePending(entries => entries.filter(item => item.id !== id));
}

export async function promotePendingEnrollment(id: string, activeConnection: Connection): Promise<Connection> {
  const saved = await saveConnection(activeConnection);
  await clearPendingEnrollment(id);
  return saved;
}

export async function selectConnection(id: string) {
  await update(saved => {
    if (!saved.profiles.some(profile => connectionKey(profile) === id)) throw new Error("Machine is not paired.");
    return { ...saved, active: id };
  });
}

export function clearConnection(id?: string) {
  const target = id ?? snapshot?.active;
  const remove = (saved: SavedConnections, key: string) => {
    const profiles = saved.profiles.filter(profile => connectionKey(profile) !== key);
    return { active: profiles.some(profile => connectionKey(profile) === saved.active) ? saved.active : profiles[0] ? connectionKey(profiles[0]) : "", profiles };
  };
  const next = writes.then(async () => {
    await loadConnections();
    if (!snapshot) return;
    const key = target ?? snapshot.active;
    const saved = key && snapshot.profiles.some(profile => connectionKey(profile) === key) ? remove(snapshot, key) : snapshot;
    await persist(saved);
    publish(saved);
  });
  writes = next.catch(() => {});
  return next;
}

const CLIENT_KEY = "infinite.client.v1";
let clientId: Promise<string> | undefined;

export function loadClientId(): Promise<string> {
  clientId ??= (async () => {
    const saved = await SecureStore.getItemAsync(CLIENT_KEY).catch(() => null);
    if (saved) return saved;
    const created = Crypto.randomUUID();
    await SecureStore.setItemAsync(CLIENT_KEY, created, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }).catch(() => {});
    return created;
  })();
  return clientId;
}

export async function identifyConnection(connection: Connection, machineId: string) {
  if (connection.machineId === machineId) return;
  await update(saved => ({ ...saved, profiles: saved.profiles.map(profile => connectionKey(profile) === connectionKey(connection) ? { ...profile, machineId } : profile) }));
}
