import * as Notifications from "expo-notifications";
import * as Device from "expo-device";
import Constants from "expo-constants";
import { Platform } from "react-native";
import * as SecureStore from "expo-secure-store";
import { api, connectionKey, type Connection } from "../api/client";
import { onForegroundChange } from "../api/foreground";

const TOKEN_KEY = "infinite.push.v1";
const PROFILE_TOKENS_KEY = "infinite.push.profiles.v1";
export const PUSH_ROTATION_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const PUSH_REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1_000;
export type PushState = "registered" | "degraded" | "denied" | "unavailable";

let tokenListener: Notifications.EventSubscription | null = null;
let foregroundUnsubscribe: (() => void) | null = null;
let activeProjectId: string | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let rotationGeneration = 0;
let rotationInFlight = false;
let pendingDevicePushToken: Notifications.DevicePushToken | null = null;
let lastRotatedDevicePushToken: Notifications.DevicePushToken | null = null;
let pendingToken: string | null = null;
let lastRotatedToken: string | null = null;
let tokenStored = true;
let profileTokenWrites: Promise<void> = Promise.resolve();
const registered = new Map<string, Connection>();
const acceptedTokenByProfile = new Map<string, string>();
const acceptedCredentialByProfile = new Map<string, string>();
const acceptedAtByProfile = new Map<string, number>();
const dispatchedTokensByProfile = new Map<string, Set<string>>();
const profileQueue = new Map<string, Promise<void>>();
const activeRegisters = new Map<string, number>();
const refreshes = new Set<string>();
const profileGeneration = new Map<string, number>();
const pendingProfiles = new Set<string>();
let states: Record<string, PushState> = {};
const stateListeners = new Set<() => void>();

function platform() {
  return Platform.OS === "ios" ? "ios" : "android";
}

function bumpProfileGeneration(key: string): number {
  const next = (profileGeneration.get(key) ?? 0) + 1;
  profileGeneration.set(key, next);
  return next;
}

function isCurrentProfileGeneration(key: string, generation: number): boolean {
  return profileGeneration.get(key) === generation;
}

function credentialKey(connection: Connection): string {
  return `${connection.url}\0${connection.token}`;
}

function recordAccepted(key: string, token: string, connection: Connection) {
  acceptedTokenByProfile.set(key, token);
  acceptedCredentialByProfile.set(key, credentialKey(connection));
  acceptedAtByProfile.set(key, Date.now());
}

function rememberDispatchedToken(key: string, token: string) {
  let tokens = dispatchedTokensByProfile.get(key);
  if (!tokens) {
    tokens = new Set<string>();
    dispatchedTokensByProfile.set(key, tokens);
  }
  tokens.add(token);
}

function serializeProfile<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = profileQueue.get(key) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(() => undefined, () => undefined);
  profileQueue.set(key, tail);
  void tail.then(() => {
    if (profileQueue.get(key) === tail) profileQueue.delete(key);
  });
  return result;
}

async function readPersistedProfileTokens(): Promise<Record<string, string>> {
  const raw = await SecureStore.getItemAsync(PROFILE_TOKENS_KEY).catch(() => null);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const valid: Record<string, string> = {};
    for (const [entryKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value) valid[entryKey] = value;
    }
    return valid;
  } catch {
    return {};
  }
}

function writePersistedProfileTokens(mutate: (current: Record<string, string>) => boolean): Promise<void> {
  const next = profileTokenWrites.then(async () => {
    const current = await readPersistedProfileTokens();
    if (!mutate(current)) return;
    if (Object.keys(current).length === 0) {
      await SecureStore.deleteItemAsync(PROFILE_TOKENS_KEY);
    } else {
      await SecureStore.setItemAsync(PROFILE_TOKENS_KEY, JSON.stringify(current));
    }
  });
  profileTokenWrites = next.catch(() => {});
  return next;
}

function notifyStateListeners() {
  stateListeners.forEach(listener => listener());
}

function setPushState(key: string, next: PushState) {
  if (states[key] === next) return;
  states = { ...states, [key]: next };
  notifyStateListeners();
}

function deletePushState(key: string) {
  if (!Object.hasOwn(states, key)) return;
  const next = { ...states };
  delete next[key];
  states = next;
  notifyStateListeners();
}

function clearRetryTimer() {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function teardownListeners() {
  rotationGeneration += 1;
  rotationInFlight = false;
  clearRetryTimer();
  pendingDevicePushToken = null;
  lastRotatedDevicePushToken = null;
  pendingToken = null;
  lastRotatedToken = null;
  tokenStored = true;
  activeProjectId = null;
  tokenListener?.remove();
  tokenListener = null;
  foregroundUnsubscribe?.();
  foregroundUnsubscribe = null;
}

function flushPendingStoreIfReady() {
  if (registered.size > 0 && pendingProfiles.size === 0 && !tokenStored && pendingToken && !rotationInFlight && retryTimer === null) {
    rotationGeneration += 1;
    void syncRotation(rotationGeneration, 0);
  }
}

function removeProfileFromRotation(key: string) {
  registered.delete(key);
  pendingProfiles.delete(key);
  if (!registered.size) {
    teardownListeners();
  } else if (pendingProfiles.size === 0 && tokenStored) {
    clearRetryTimer();
  }
}

function restoreRegisteredStates() {
  let changed = false;
  let next = states;
  for (const key of registered.keys()) {
    if (next[key] !== "degraded") continue;
    if (!changed) {
      next = { ...states };
      changed = true;
    }
    next[key] = "registered";
  }
  if (changed) {
    states = next;
    notifyStateListeners();
  }
}

function markPendingDegraded() {
  const keys = pendingProfiles.size > 0 ? [...pendingProfiles] : [...registered.keys()];
  let changed = false;
  let next = states;
  for (const key of keys) {
    if (!registered.has(key) || next[key] === "degraded") continue;
    if (!changed) {
      next = { ...states };
      changed = true;
    }
    next[key] = "degraded";
  }
  if (changed) {
    states = next;
    notifyStateListeners();
  }
}

function scheduleRetryOrDegrade(generation: number, attempt: number) {
  if (generation !== rotationGeneration || !registered.size) return;
  if (attempt < PUSH_ROTATION_RETRY_DELAYS_MS.length) {
    const delay = PUSH_ROTATION_RETRY_DELAYS_MS[attempt]!;
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void syncRotation(generation, attempt + 1);
    }, delay);
    return;
  }
  markPendingDegraded();
}

async function persistRegisteredAcceptedTokens() {
  await writePersistedProfileTokens(current => {
    let changed = false;
    for (const [profileKey, accepted] of acceptedTokenByProfile) {
      if (registered.has(profileKey) && current[profileKey] !== accepted) {
        current[profileKey] = accepted;
        changed = true;
      }
    }
    return changed;
  });
}

async function syncRotation(generation: number, attempt: number) {
  if (generation !== rotationGeneration || !registered.size || !activeProjectId) return;
  rotationInFlight = true;
  try {
    let token = pendingToken;
    if (!token) {
      const options: Notifications.ExpoPushTokenOptions = pendingDevicePushToken
        ? { projectId: activeProjectId, devicePushToken: pendingDevicePushToken }
        : { projectId: activeProjectId };
      const fetched = (await Notifications.getExpoPushTokenAsync(options)).data;
      if (generation !== rotationGeneration || !registered.size) return;
      token = fetched;
      pendingToken = fetched;
      lastRotatedToken = fetched;
    }

    const targetKeys: string[] = [];
    for (const key of [...pendingProfiles]) {
      const profile = registered.get(key);
      if (!profile) pendingProfiles.delete(key);
      else targetKeys.push(key);
    }

    const acceptedKeys: string[] = [];
    if (targetKeys.length > 0) {
      const results = await Promise.allSettled(
        targetKeys.map(key =>
          serializeProfile<{ status: "posted"; credential: string } | { status: "skipped" }>(key, async () => {
            if (generation !== rotationGeneration || !pendingProfiles.has(key)) return { status: "skipped" };
            const profile = registered.get(key);
            if (!profile) {
              pendingProfiles.delete(key);
              return { status: "skipped" };
            }
            const credential = credentialKey(profile);
            rememberDispatchedToken(key, token);
            await api(profile, "/devices/push", {
              body: { token, platform: platform() },
            });
            return { status: "posted", credential };
          }),
        ),
      );
      if (generation !== rotationGeneration || !registered.size) return;
      for (let i = 0; i < targetKeys.length; i += 1) {
        const key = targetKeys[i]!;
        const outcome = results[i];
        if (outcome?.status === "fulfilled") {
          if (outcome.value.status === "posted") {
            const currentProfile = registered.get(key);
            if (currentProfile && credentialKey(currentProfile) === outcome.value.credential) {
              pendingProfiles.delete(key);
              recordAccepted(key, token, currentProfile);
              acceptedKeys.push(key);
              setPushState(key, "registered");
            } else if (!currentProfile) {
              pendingProfiles.delete(key);
            }
          } else if (!registered.has(key)) {
            pendingProfiles.delete(key);
          }
        } else if (!registered.has(key)) {
          pendingProfiles.delete(key);
        }
      }
    }

    if (acceptedKeys.length > 0 && (pendingProfiles.size > 0 || tokenStored)) {
      await writePersistedProfileTokens(current => {
        let changed = false;
        for (const key of acceptedKeys) {
          if (!registered.has(key)) continue;
          if (current[key] !== token) {
            current[key] = token;
            changed = true;
          }
        }
        return changed;
      });
      if (generation !== rotationGeneration || !registered.size) return;
    }

    if (pendingProfiles.size === 0 && !tokenStored) {
      await persistRegisteredAcceptedTokens();
      if (generation !== rotationGeneration || !registered.size) return;
      await SecureStore.setItemAsync(TOKEN_KEY, token);
      if (generation !== rotationGeneration || !registered.size) return;
      tokenStored = true;
      pendingToken = null;
      pendingDevicePushToken = null;
      restoreRegisteredStates();
    }

    if (pendingProfiles.size > 0 || !tokenStored) {
      scheduleRetryOrDegrade(generation, attempt);
    }
  } catch {
    if (generation !== rotationGeneration || !registered.size) return;
    scheduleRetryOrDegrade(generation, attempt);
  } finally {
    if (generation === rotationGeneration) rotationInFlight = false;
  }
}

function startTokenRotation(devicePushToken: Notifications.DevicePushToken) {
  if (!registered.size || !activeProjectId) return;
  rotationGeneration += 1;
  clearRetryTimer();
  pendingDevicePushToken = devicePushToken;
  lastRotatedDevicePushToken = devicePushToken;
  pendingToken = null;
  lastRotatedToken = null;
  tokenStored = false;
  pendingProfiles.clear();
  for (const key of registered.keys()) pendingProfiles.add(key);
  void syncRotation(rotationGeneration, 0);
}

function retryPendingOnForeground() {
  if (!registered.size || !activeProjectId || rotationInFlight) return;
  if (pendingProfiles.size === 0 && tokenStored) return;
  rotationGeneration += 1;
  clearRetryTimer();
  void syncRotation(rotationGeneration, 0);
}

function refreshStaleOnForeground() {
  const now = Date.now();
  for (const [key, profile] of registered) {
    const token = acceptedTokenByProfile.get(key);
    const acceptedAt = acceptedAtByProfile.get(key);
    if (
      !token ||
      acceptedAt === undefined ||
      now - acceptedAt < PUSH_REFRESH_AFTER_MS ||
      refreshes.has(key) ||
      pendingProfiles.has(key) ||
      (activeRegisters.get(key) ?? 0) > 0
    ) {
      continue;
    }
    const generation = profileGeneration.get(key);
    const rotGen = rotationGeneration;
    refreshes.add(key);
    void serializeProfile(key, async () => {
      const currentProfile = registered.get(key);
      const currentAcceptedAt = acceptedAtByProfile.get(key);
      if (
        currentProfile !== profile ||
        profileGeneration.get(key) !== generation ||
        rotationGeneration !== rotGen ||
        pendingProfiles.has(key) ||
        (activeRegisters.get(key) ?? 0) > 0 ||
        acceptedTokenByProfile.get(key) !== token ||
        acceptedCredentialByProfile.get(key) !== credentialKey(currentProfile) ||
        currentAcceptedAt === undefined ||
        Date.now() - currentAcceptedAt < PUSH_REFRESH_AFTER_MS
      ) {
        return;
      }
      rememberDispatchedToken(key, token);
      await api(currentProfile, "/devices/push", { body: { token, platform: platform() } });
      if (
        registered.get(key) === currentProfile &&
        profileGeneration.get(key) === generation &&
        acceptedTokenByProfile.get(key) === token &&
        acceptedCredentialByProfile.get(key) === credentialKey(currentProfile)
      ) {
        acceptedAtByProfile.set(key, Date.now());
      }
    })
      .catch(() => {})
      .finally(() => {
        refreshes.delete(key);
      });
  }
}

function attachListeners() {
  tokenListener ??= Notifications.addPushTokenListener(devicePushToken => {
    startTokenRotation(devicePushToken);
  });
  foregroundUnsubscribe ??= onForegroundChange(foreground => {
    if (!foreground) return;
    retryPendingOnForeground();
    refreshStaleOnForeground();
  });
}

export function getPushStates(): Record<string, PushState> {
  return states;
}

export function subscribePushStates(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

export function clearPushState(connection: Connection) {
  const key = connectionKey(connection);
  bumpProfileGeneration(key);
  acceptedCredentialByProfile.delete(key);
  acceptedAtByProfile.delete(key);
  removeProfileFromRotation(key);
  deletePushState(key);
  flushPendingStoreIfReady();
}

export async function registerForPush(
  connection: Connection,
): Promise<PushState> {
  const key = connectionKey(connection);
  const regGen = bumpProfileGeneration(key);
  activeRegisters.set(key, (activeRegisters.get(key) ?? 0) + 1);
  try {
    const projectId: string | undefined =
      Constants.expoConfig?.extra?.eas?.projectId ??
      Constants.easConfig?.projectId;
    if (!projectId || (!Device.isDevice && Platform.OS === "ios")) {
      removeProfileFromRotation(key);
      flushPendingStoreIfReady();
      setPushState(key, "unavailable");
      return "unavailable";
    }
    if (Platform.OS === "android") {
      await Notifications.setNotificationChannelAsync("attention", {
        name: "Needs your attention",
        importance: Notifications.AndroidImportance.MAX,
      });
      if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
    }
    const current = await Notifications.getPermissionsAsync();
    if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
    const status =
      current.status === "granted"
        ? current.status
        : (await Notifications.requestPermissionsAsync()).status;
    if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
    if (status !== "granted") {
      removeProfileFromRotation(key);
      flushPendingStoreIfReady();
      setPushState(key, "denied");
      return "denied";
    }
    const startGeneration = rotationGeneration;
    const token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
    if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
    let outcome: "posted" | "stale-profile" | "superseded";
    try {
      outcome = await serializeProfile<"posted" | "stale-profile" | "superseded">(key, async () => {
        if (!isCurrentProfileGeneration(key, regGen)) return "stale-profile";
        if (
          rotationGeneration !== startGeneration ||
          rotationInFlight ||
          (pendingToken !== null && pendingToken !== token)
        ) {
          return "superseded";
        }
        rememberDispatchedToken(key, token);
        await api(connection, "/devices/push", {
          body: { token, platform: platform() },
        });
        return "posted";
      });
    } catch (error) {
      if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
      throw error;
    }
    if (outcome === "stale-profile" || !isCurrentProfileGeneration(key, regGen)) {
      return states[key] ?? "unavailable";
    }
    activeProjectId = projectId;
    registered.set(key, connection);
    attachListeners();

    const supersededByRotation =
      outcome === "superseded" ||
      rotationGeneration !== startGeneration ||
      rotationInFlight ||
      (pendingToken !== null && pendingToken !== token);

    if (supersededByRotation) {
      if (outcome === "posted") {
        const shouldRecord = !acceptedTokenByProfile.has(key) || acceptedCredentialByProfile.get(key) !== credentialKey(connection);
        if (shouldRecord) recordAccepted(key, token, connection);
        if (!pendingProfiles.has(key)) {
          pendingProfiles.add(key);
          if (lastRotatedDevicePushToken && !pendingDevicePushToken) {
            pendingDevicePushToken = lastRotatedDevicePushToken;
          }
          if (lastRotatedToken && !pendingToken) {
            pendingToken = lastRotatedToken;
          }
          if (!rotationInFlight && retryTimer === null) {
            rotationGeneration += 1;
            void syncRotation(rotationGeneration, 0);
          }
        }
        if (!Object.hasOwn(states, key)) setPushState(key, "registered");
        if (shouldRecord) {
          await writePersistedProfileTokens(persisted => {
            if (!registered.has(key) || Object.hasOwn(persisted, key)) return false;
            persisted[key] = token;
            return true;
          }).catch(() => {});
        }
      } else {
        const rotatedToken = pendingToken ?? lastRotatedToken;
        const alreadyAcceptedRotated =
          rotatedToken !== null &&
          acceptedTokenByProfile.get(key) === rotatedToken &&
          acceptedCredentialByProfile.get(key) === credentialKey(connection);
        if (!alreadyAcceptedRotated && !pendingProfiles.has(key)) {
          pendingProfiles.add(key);
          if (lastRotatedDevicePushToken && !pendingDevicePushToken) {
            pendingDevicePushToken = lastRotatedDevicePushToken;
          }
          if (lastRotatedToken && !pendingToken) {
            pendingToken = lastRotatedToken;
          }
          if (!rotationInFlight && retryTimer === null) {
            rotationGeneration += 1;
            void syncRotation(rotationGeneration, 0);
          }
        }
        if (!Object.hasOwn(states, key)) setPushState(key, "registered");
      }
      return states[key] ?? "registered";
    }

    recordAccepted(key, token, connection);
    pendingProfiles.delete(key);
    await writePersistedProfileTokens(persisted => {
      if (!registered.has(key) || persisted[key] === token) return false;
      persisted[key] = token;
      return true;
    });
    if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
    if (pendingProfiles.size === 0) {
      await persistRegisteredAcceptedTokens();
      if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
      await SecureStore.setItemAsync(TOKEN_KEY, token);
      if (!isCurrentProfileGeneration(key, regGen)) return states[key] ?? "unavailable";
      if (rotationGeneration === startGeneration) {
        tokenStored = true;
        pendingToken = null;
        pendingDevicePushToken = null;
        clearRetryTimer();
        restoreRegisteredStates();
      }
    }
    if (rotationGeneration === startGeneration) {
      setPushState(key, "registered");
    } else if (!Object.hasOwn(states, key)) {
      setPushState(key, "registered");
    }
    return states[key] ?? "registered";
  } finally {
    const remaining = (activeRegisters.get(key) ?? 1) - 1;
    if (remaining > 0) activeRegisters.set(key, remaining);
    else activeRegisters.delete(key);
  }
}

export async function unregisterPush(connection: Connection) {
  const key = connectionKey(connection);
  const unregGen = bumpProfileGeneration(key);
  const acceptedToken = acceptedTokenByProfile.get(key) ?? null;
  const activeRotatedToken = pendingToken;
  acceptedTokenByProfile.delete(key);
  acceptedCredentialByProfile.delete(key);
  acceptedAtByProfile.delete(key);
  removeProfileFromRotation(key);
  deletePushState(key);
  await serializeProfile(key, async () => {
    await profileTokenWrites;
    const [storedToken, persistedTokens] = await Promise.all([
      SecureStore.getItemAsync(TOKEN_KEY).catch(() => null),
      readPersistedProfileTokens(),
    ]);
    const persistedProfileToken = persistedTokens[key] ?? null;
    flushPendingStoreIfReady();
    const tokens = new Set<string>(dispatchedTokensByProfile.get(key));
    if (acceptedToken) tokens.add(acceptedToken);
    if (persistedProfileToken) tokens.add(persistedProfileToken);
    if (storedToken) tokens.add(storedToken);
    if (activeRotatedToken) tokens.add(activeRotatedToken);
    if (isCurrentProfileGeneration(key, unregGen)) dispatchedTokensByProfile.delete(key);
    if (tokens.size > 0) {
      await Promise.allSettled(
        [...tokens].map(token =>
          api(connection, "/devices/push", {
            method: "DELETE",
            body: { token },
          }),
        ),
      );
    }
    await writePersistedProfileTokens(current => {
      if (registered.has(key) || !Object.hasOwn(current, key)) return false;
      delete current[key];
      return true;
    }).catch(() => {});
    if (!registered.size) await SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => {});
  });
}
