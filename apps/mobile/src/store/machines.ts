import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as SecureStore from "expo-secure-store";
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import {
  closeConnection,
  connectionKey,
  sortMachinesForStartup,
  subscribeMachineMe,
  type Connection,
  type MachineRouteCandidate,
  type Me,
} from "../api/client";
import { clearDrafts } from "./drafts";
import { clearConnection, loadConnections, selectConnection, useConnections } from "./connection";
import { creations, goalCreations, lifecycles, missionCreations, runRequests, teamCreations } from "./requests";

export { sortMachinesForStartup };

export type MachineMetadata = {
  machineId?: string;
  alwaysOn?: boolean;
  lastConnectedAt?: number;
  environment?: "local" | "cloud";
  routes?: MachineRouteCandidate[];
};

type MachineMetadataMap = Record<string, MachineMetadata>;

const MACHINE_META_KEY = "infinite.machine.meta.v1";
const EMPTY_META: MachineMetadataMap = {};
let metaSnapshot: MachineMetadataMap | undefined;
let metaLoading: Promise<MachineMetadataMap> | undefined;
let metaWrites: Promise<void> = Promise.resolve();
let startupResolved = false;
const sessionRecordedKeys = new Set<string>();
const metaListeners = new Set<() => void>();

function publishMeta(next: MachineMetadataMap) {
  metaSnapshot = next;
  metaListeners.forEach(listener => listener());
}

function sameRoutes(left?: readonly MachineRouteCandidate[], right?: readonly MachineRouteCandidate[]): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index]!;
    return item.id === other.id && item.kind === other.kind && item.origin === other.origin
      && item.relayOrigin === other.relayOrigin && item.priority === other.priority;
  });
}

function sameMetadata(left: MachineMetadata | undefined, right: MachineMetadata | undefined): boolean {
  return left?.machineId === right?.machineId
    && left?.alwaysOn === right?.alwaysOn
    && left?.lastConnectedAt === right?.lastConnectedAt
    && left?.environment === right?.environment
    && sameRoutes(left?.routes, right?.routes);
}

async function readMetadataStore(): Promise<MachineMetadataMap> {
  try {
    const raw = await SecureStore.getItemAsync(MACHINE_META_KEY);
    if (!raw) return EMPTY_META;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return EMPTY_META;
    return parsed as MachineMetadataMap;
  } catch {
    return EMPTY_META;
  }
}

export async function loadMachineMetadata(): Promise<MachineMetadataMap> {
  if (metaSnapshot) return metaSnapshot;
  metaLoading ??= readMetadataStore()
    .then(data => {
      publishMeta(data);
      return data;
    })
    .finally(() => {
      metaLoading = undefined;
    });
  return metaLoading;
}

function mutateMetadata(
  change: (current: MachineMetadataMap) => MachineMetadataMap | null,
  notify = true,
): Promise<void> {
  const next = metaWrites.then(async () => {
    const current = await loadMachineMetadata();
    const updated = change(current);
    if (!updated) return;
    if (notify) publishMeta(updated);
    else metaSnapshot = updated;
    await SecureStore.setItemAsync(MACHINE_META_KEY, JSON.stringify(updated), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    }).catch(() => {});
  });
  metaWrites = next.catch(() => {});
  return next;
}

function lookupMetadata(connection: Connection, metadata: MachineMetadataMap): MachineMetadata | undefined {
  const directKey = connectionKey(connection);
  if (metadata[directKey]) return metadata[directKey];
  if (connection.machineId && metadata[connection.machineId]) return metadata[connection.machineId];
  const fallbackKey = `${connection.url}/${connection.relay?.machineId ?? "direct"}`;
  return metadata[fallbackKey];
}

export function applyMachineMetadata(profiles: readonly Connection[], metadata: MachineMetadataMap): Connection[] {
  const enriched = profiles.map(profile => {
    const meta = lookupMetadata(profile, metadata);
    if (!meta) return profile;
    const machineId = meta.machineId ?? profile.machineId;
    const alwaysOn = meta.alwaysOn !== undefined ? meta.alwaysOn : profile.alwaysOn;
    const environment = meta.environment ?? profile.environment;
    const routes = meta.routes ?? profile.routes;
    const lastConnectedAt =
      meta.lastConnectedAt !== undefined && profile.lastConnectedAt !== undefined
        ? Math.max(meta.lastConnectedAt, profile.lastConnectedAt)
        : (meta.lastConnectedAt ?? profile.lastConnectedAt);
    if (
      machineId === profile.machineId
      && alwaysOn === profile.alwaysOn
      && environment === profile.environment
      && lastConnectedAt === profile.lastConnectedAt
      && sameRoutes(routes, profile.routes)
    ) {
      return profile;
    }
    return {
      ...profile,
      ...(machineId !== undefined ? { machineId } : {}),
      ...(alwaysOn !== undefined ? { alwaysOn } : {}),
      ...(environment !== undefined ? { environment } : {}),
      ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
      ...(routes !== undefined ? { routes } : {}),
    };
  });
  return sortMachinesForStartup(enriched);
}

export function selectStartupMachine<T extends Connection>(
  profiles: readonly T[],
  explicitMachineKey?: string,
): T | null {
  if (!profiles.length) return null;
  if (explicitMachineKey) {
    const matched = profiles.find(profile => connectionKey(profile) === explicitMachineKey);
    if (matched) return matched;
  }
  return sortMachinesForStartup(profiles)[0] ?? null;
}

export async function recordMachineMe(connection: Connection, me: Me): Promise<void> {
  const storageKey = connection.id ?? me.machine?.id ?? connectionKey(connection);
  const nextMachineId = me.machine?.id;
  const nextAlwaysOn = me.machine?.alwaysOn;
  const nextEnvironment =
    me.machine?.environment === "local" || me.machine?.environment === "cloud"
      ? me.machine.environment
      : me.environment === "local" || me.environment === "cloud"
        ? me.environment
        : undefined;
  const currentMap = await loadMachineMetadata();
  const existing = currentMap[storageKey] ?? lookupMetadata(connection, currentMap);
  const knownMachineId = existing?.machineId ?? connection.machineId;
  const knownAlwaysOn = existing?.alwaysOn !== undefined ? existing.alwaysOn : connection.alwaysOn;
  const knownEnvironment = existing?.environment ?? connection.environment;
  const coreChanged =
    (nextMachineId !== undefined && nextMachineId !== knownMachineId)
    || (nextAlwaysOn !== undefined && nextAlwaysOn !== knownAlwaysOn)
    || (nextEnvironment !== undefined && nextEnvironment !== knownEnvironment)
    || existing === undefined;
  if (!coreChanged && sessionRecordedKeys.has(storageKey)) return;
  sessionRecordedKeys.add(storageKey);
  const now = Date.now();
  await mutateMetadata(current => {
    const prev = current[storageKey] ?? lookupMetadata(connection, current);
    const merged: MachineMetadata = {
      ...(prev ?? {}),
      ...(nextMachineId !== undefined ? { machineId: nextMachineId } : {}),
      ...(nextAlwaysOn !== undefined ? { alwaysOn: nextAlwaysOn } : {}),
      ...(nextEnvironment !== undefined ? { environment: nextEnvironment } : {}),
      lastConnectedAt: now,
    };
    if (sameMetadata(prev, merged)) return null;
    return { ...current, [storageKey]: merged };
  }, coreChanged);
}

subscribeMachineMe((connection, me) => {
  void recordMachineMe(connection, me);
});

export function useMachineProfiles(): Connection[] {
  const saved = useConnections();
  const metadata = useSyncExternalStore(
    listener => {
      metaListeners.add(listener);
      return () => metaListeners.delete(listener);
    },
    () => metaSnapshot ?? EMPTY_META,
  );
  useEffect(() => {
    void loadMachineMetadata();
  }, []);
  return useMemo(() => applyMachineMetadata(saved.profiles, metadata), [saved.profiles, metadata]);
}

export function forgetMachine(connection: Connection) {
  const key = connectionKey(connection);
  closeConnection(connection);
  clearDrafts(key);
  creations.clear(key);
  lifecycles.clearMachine(key);
  teamCreations.clearMachine(key);
  goalCreations.clearMachine(key);
  missionCreations.clearMachine(key);
  runRequests.clearMachine(key);
  sessionRecordedKeys.delete(key);
  void mutateMetadata(current => {
    if (!Object.hasOwn(current, key)) return null;
    const next = { ...current };
    delete next[key];
    return next;
  });
  return clearConnection(key);
}

export function useSharedMachine() {
  const router = useRouter();
  const navigation = useNavigation<{ setParams(params: { machine?: string }): void }>();
  const { machine } = useLocalSearchParams<{ machine?: string }>();
  const saved = useConnections();
  const orderedProfiles = useMachineProfiles();
  const [loaded, setLoaded] = useState(false);
  const [promoted, setPromoted] = useState<string>();
  const generation = useRef(0);
  useEffect(() => {
    let live = true;
    Promise.all([loadConnections(), loadMachineMetadata()]).then(async ([current, metadata]) => {
      if (!live) return;
      if (!current.profiles.length) {
        router.replace("/pair");
        return;
      }
      if (!startupResolved && !machine) {
        startupResolved = true;
        const sorted = applyMachineMetadata(current.profiles, metadata);
        const preferred = selectStartupMachine(sorted);
        const preferredKey = preferred ? connectionKey(preferred) : undefined;
        if (preferredKey && preferredKey !== current.active) {
          await selectConnection(preferredKey).catch(() => {});
        }
      }
    }).finally(() => { if (live) setLoaded(true); });
    return () => { live = false; };
  }, [machine, router]);
  useEffect(() => {
    if (!machine) return;
    startupResolved = true;
    const run = ++generation.current;
    loadConnections()
      .then(current => current.active !== machine && current.profiles.some(profile => connectionKey(profile) === machine) ? selectConnection(machine) : undefined)
      .catch(() => {})
      .finally(() => {
        if (generation.current !== run) return;
        setPromoted(machine);
        navigation.setParams({ machine: undefined });
      });
    return () => { generation.current += 1; };
  }, [machine, navigation]);
  const requested = machine && machine !== promoted && orderedProfiles.some(profile => connectionKey(profile) === machine) ? machine : undefined;
  const fallbackActive = orderedProfiles.some(profile => connectionKey(profile) === saved.active)
    ? saved.active
    : orderedProfiles[0]
      ? connectionKey(orderedProfiles[0])
      : "";
  const active = requested ?? fallbackActive;
  const connection = orderedProfiles.find(profile => connectionKey(profile) === active) ?? null;
  const select = (id: string) => {
    startupResolved = true;
    setPromoted(undefined);
    return selectConnection(id);
  };
  return { loaded, active, connection, profiles: orderedProfiles, select };
}
