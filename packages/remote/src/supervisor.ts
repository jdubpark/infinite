import {
  createRemoteClient,
  RemoteError,
  type CipherAead,
  type RemoteAccessToken,
  type RemoteClient,
  type RemoteConnection,
  type RemoteEvents,
  type RemoteEventsOptions,
  type RemoteRequestOptions,
  type RemoteTerminal,
  type RemoteTerminalOptions,
} from "./index.js";
import {
  acceptServerHello,
  createClientHello,
  HANDSHAKE_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  remoteSocketUrl,
  systemRandomBytes,
  tokenKey,
  UUID,
  type ClientHello,
  type RandomBytes,
  type ServerHello,
} from "./protocol.js";

export type RouteKind = "lan" | "tailscale" | "relay" | "https";

export interface MachineRouteCandidate {
  id: string;
  kind: RouteKind;
  origin: string;
  relayOrigin?: string;
  priority?: number;
}

export interface MachineEndpointDescriptor {
  machineId: string;
  label?: string;
  alwaysOn?: boolean;
  routes: MachineRouteCandidate[];
}

export interface MultiRouteState {
  machineId: string;
  activeRoute: MachineRouteCandidate | null;
  verifiedRoutes: string[];
  failedRoutes: Record<string, string>;
  lastConnectedAt?: number;
}

export interface MultiRouteSupervisorOptions {
  machine: MachineEndpointDescriptor;
  token: string;
  access?: RemoteAccessToken;
  requestTimeoutMs?: number;
  probeTimeoutMs?: number;
  promoteIntervalMs?: number;
  wakeStaggerMs?: number;
  randomBytes?: RandomBytes;
  aead?: CipherAead;
  verifyRouteIdentity?: (route: MachineRouteCandidate, expectedMachineId: string) => Promise<boolean> | boolean;
  createClient?: (connection: RemoteConnection, route: MachineRouteCandidate) => RemoteClient;
  requestViaRoute?: <T>(route: MachineRouteCandidate, path: string, options?: RemoteRequestOptions) => Promise<T>;
  onRouteChange?: (state: MultiRouteState) => void;
}

export interface MultiRouteSupervisor extends RemoteClient {
  state(): MultiRouteState;
  connect(): Promise<MachineRouteCandidate>;
  probeAndPromote(): Promise<MachineRouteCandidate | null>;
  onWake(): Promise<MachineRouteCandidate | null>;
  updateMachine(machine: MachineEndpointDescriptor): void;
}

const ROUTE_GROUP_RANK: Record<RouteKind, number> = {
  lan: 0,
  tailscale: 1,
  https: 2,
  relay: 2,
};

const ROUTE_TIE_RANK: Record<RouteKind, number> = {
  lan: 0,
  tailscale: 1,
  https: 2,
  relay: 3,
};

function startupGroup(alwaysOn: boolean | undefined): number {
  if (alwaysOn === true) return 0;
  if (alwaysOn === undefined) return 1;
  return 2;
}

export function sortMachinesForStartup<T extends { alwaysOn?: boolean; lastConnectedAt?: number }>(
  machines: readonly T[],
): T[] {
  return machines
    .map((machine, index) => ({ machine, index }))
    .sort((left, right) => {
      const groupDiff = startupGroup(left.machine.alwaysOn) - startupGroup(right.machine.alwaysOn);
      if (groupDiff !== 0) return groupDiff;
      const seenDiff = (right.machine.lastConnectedAt ?? 0) - (left.machine.lastConnectedAt ?? 0);
      if (seenDiff !== 0) return seenDiff;
      return left.index - right.index;
    })
    .map(entry => entry.machine);
}

export function sortRouteCandidates(routes: readonly MachineRouteCandidate[]): MachineRouteCandidate[] {
  return routes
    .map((route, index) => ({ route, index }))
    .sort((left, right) => {
      const groupDiff = ROUTE_GROUP_RANK[left.route.kind] - ROUTE_GROUP_RANK[right.route.kind];
      if (groupDiff !== 0) return groupDiff;
      const leftPriority = left.route.priority ?? Number.MAX_SAFE_INTEGER;
      const rightPriority = right.route.priority ?? Number.MAX_SAFE_INTEGER;
      if (leftPriority !== rightPriority) return leftPriority - rightPriority;
      const tieDiff = ROUTE_TIE_RANK[left.route.kind] - ROUTE_TIE_RANK[right.route.kind];
      if (tieDiff !== 0) return tieDiff;
      return left.index - right.index;
    })
    .map(entry => entry.route);
}

export function verifyServerHello(
  key: Uint8Array,
  client: ClientHello,
  value: unknown,
  expectedMachineId: string,
): ServerHello {
  const welcome = acceptServerHello(key, client, value);
  if (welcome.machineId !== expectedMachineId) {
    throw new RemoteError("Machine identity mismatch", 0, undefined, "identity-mismatch");
  }
  return welcome;
}

export function matchesServerHello(
  key: Uint8Array,
  client: ClientHello,
  value: unknown,
  expectedMachineId?: string,
): boolean {
  try {
    const welcome = acceptServerHello(key, client, value);
    return !expectedMachineId || welcome.machineId === expectedMachineId;
  } catch {
    return false;
  }
}

async function verifyDirectWebSocketIdentity(params: {
  route: MachineRouteCandidate;
  expectedMachineId: string;
  token: string;
  access?: RemoteAccessToken;
  timeoutMs: number;
  randomBytes: RandomBytes;
  signal?: AbortSignal;
}): Promise<boolean> {
  if (params.signal?.aborted) return false;
  let key: Uint8Array;
  try {
    key = tokenKey(params.token);
  } catch {
    return false;
  }
  const hello = createClientHello(
    key,
    UUID.test(params.expectedMachineId) ? params.expectedMachineId : "",
    params.randomBytes,
  );
  const endpoint = remoteSocketUrl(params.route.origin, "/api/remote");
  const headers = params.access
    ? { "CF-Access-Client-Id": params.access.clientId, "CF-Access-Client-Secret": params.access.clientSecret }
    : undefined;

  return new Promise<boolean>(resolve => {
    let settled = false;
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
      key.fill(0);
      try { socket?.close(); } catch {}
      resolve(ok);
    };
    const onAbort = () => finish(false);
    params.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(false), params.timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      socket = headers
        ? new (WebSocket as unknown as new (url: string, init: object, options: object) => WebSocket)(endpoint, { headers }, { headers })
        : new WebSocket(endpoint);
    } catch {
      finish(false);
      return;
    }
    socket.onopen = () => {
      if (!settled) socket?.send(JSON.stringify(hello));
    };
    socket.onerror = () => finish(false);
    socket.onclose = () => finish(false);
    socket.onmessage = event => {
      if (settled) return;
      try {
        if (typeof event.data !== "string" || event.data.length > MAX_FRAME_BYTES) {
          finish(false);
          return;
        }
        const frame: unknown = JSON.parse(event.data);
        verifyServerHello(key, hello, frame, params.expectedMachineId);
        finish(true);
      } catch {
        finish(false);
      }
    };
  });
}

function isFailoverCode(code: string | undefined, status: number | undefined): boolean {
  if (status === 502 && code === "upstream-unavailable") return true;
  if (!code) return status === 0;
  return code === "offline"
    || code === "disconnected"
    || code === "handshake-timeout"
    || code === "timeout"
    || code === "connection-failed"
    || code === "integrity-failed"
    || code === "identity-mismatch";
}

function isRouteFailoverError(error: unknown, canFailoverDeliveryUnknown: boolean): boolean {
  if (error instanceof RemoteError) {
    if (error.code === "delivery-unknown") return canFailoverDeliveryUnknown;
    return isFailoverCode(error.code, error.status);
  }
  return error instanceof Error && error.name !== "AbortError";
}

function isProbeReachableError(error: unknown): boolean {
  if (error instanceof RemoteError) {
    if (error.status >= 200 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      return true;
    }
    return false;
  }
  return false;
}

function errorLabel(error: unknown): string {
  if (error instanceof RemoteError) return error.code || error.message;
  if (error instanceof Error) return error.message || "connection-failed";
  return "connection-failed";
}

interface RouteEntry {
  route: MachineRouteCandidate;
  index: number;
  client?: RemoteClient;
  inFlight: number;
  openStreams: number;
  retired: boolean;
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RemoteError("Aborted", 0, undefined, "aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RemoteError("Aborted", 0, undefined, "aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createMultiRouteSupervisor(options: MultiRouteSupervisorOptions): MultiRouteSupervisor {
  let currentMachine = options.machine;
  let orderedRoutes = sortRouteCandidates(currentMachine.routes);
  const requestTimeoutMs = options.requestTimeoutMs ?? 12_000;
  const probeTimeoutMs = options.probeTimeoutMs ?? Math.min(requestTimeoutMs, HANDSHAKE_TIMEOUT_MS, 5_000);
  const promoteIntervalMs = options.promoteIntervalMs ?? 30_000;
  const wakeStaggerMs = options.wakeStaggerMs ?? 25;
  const randomBytes = options.randomBytes ?? systemRandomBytes;

  let closed = false;
  let epoch = 0;
  let activeEntry: RouteEntry | null = null;
  let lastConnectedAt: number | undefined;
  const drainingEntries = new Set<RouteEntry>();
  const verifiedRoutes = new Set<string>();
  const failedRoutes = new Map<string, string>();
  const wakeListeners = new Set<(entry: RouteEntry) => void>();
  let inFlightConnect: { epoch: number; controller: AbortController; promise: Promise<RouteEntry> } | null = null;
  let inFlightPromote: Promise<MachineRouteCandidate | null> | null = null;
  let inFlightWake: Promise<RouteEntry | null> | null = null;

  const clientFactory = options.createClient ?? ((connection: RemoteConnection) =>
    createRemoteClient(connection, {
      randomBytes,
      requestTimeoutMs,
      ...(options.aead ? { aead: options.aead } : {}),
    }));

  const snapshotState = (): MultiRouteState => ({
    machineId: currentMachine.machineId,
    activeRoute: activeEntry ? { ...activeEntry.route } : null,
    verifiedRoutes: [...verifiedRoutes],
    failedRoutes: Object.fromEntries(failedRoutes),
    ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
  });

  const emitChange = () => {
    try { options.onRouteChange?.(snapshotState()); } catch {}
  };

  const maybeCloseRetired = (entry: RouteEntry) => {
    if (!entry.retired || entry.inFlight > 0 || entry.openStreams > 0) return;
    drainingEntries.delete(entry);
    try { entry.client?.close(); } catch {}
  };

  const retireEntry = (entry: RouteEntry | null, force = false) => {
    if (!entry) return;
    entry.retired = true;
    if (activeEntry === entry) activeEntry = null;
    if (force || (entry.inFlight === 0 && entry.openStreams === 0)) {
      drainingEntries.delete(entry);
      try { entry.client?.close(); } catch {}
    } else {
      drainingEntries.add(entry);
    }
  };

  const buildConnection = (route: MachineRouteCandidate): RemoteConnection => {
    if (route.kind === "relay") {
      return {
        url: route.relayOrigin ?? route.origin,
        token: options.token,
        relay: { machineId: currentMachine.machineId },
        ...(options.access ? { access: options.access } : {}),
      };
    }
    return {
      url: route.origin,
      token: options.token,
      ...(UUID.test(currentMachine.machineId) ? { machineId: currentMachine.machineId } : {}),
      ...(options.access ? { access: options.access } : {}),
    };
  };

  const verifyIdentity = async (route: MachineRouteCandidate, signal?: AbortSignal): Promise<void> => {
    if (route.kind === "relay") return;
    if (options.verifyRouteIdentity) {
      const ok = await options.verifyRouteIdentity(route, currentMachine.machineId);
      if (!ok) throw new RemoteError("Machine identity verification failed", 0, undefined, "identity-mismatch");
      return;
    }
    if (options.requestViaRoute) {
      const ok = await verifyDirectWebSocketIdentity({
        route,
        expectedMachineId: currentMachine.machineId,
        token: options.token,
        access: options.access,
        timeoutMs: probeTimeoutMs,
        randomBytes,
        signal,
      });
      if (!ok) throw new RemoteError("Machine identity verification failed", 0, undefined, "identity-mismatch");
    }
  };

  const probeCandidate = async (
    route: MachineRouteCandidate,
    index: number,
    signal?: AbortSignal,
  ): Promise<RouteEntry> => {
    if (closed) throw new RemoteError("Machine connection is closed", 0, undefined, "closed");
    if (signal?.aborted) throw new RemoteError("Probe aborted", 0, undefined, "aborted");
    await verifyIdentity(route, signal);
    if (closed) throw new RemoteError("Machine connection is closed", 0, undefined, "closed");
    if (signal?.aborted) throw new RemoteError("Probe aborted", 0, undefined, "aborted");

    if (options.requestViaRoute) {
      const probeAbort = new AbortController();
      const onSignalAbort = () => probeAbort.abort();
      signal?.addEventListener("abort", onSignalAbort, { once: true });
      const timer = setTimeout(() => probeAbort.abort(), probeTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        await options.requestViaRoute(route, "/me", { method: "GET", signal: probeAbort.signal });
      } catch (error) {
        if (!isProbeReachableError(error)) throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onSignalAbort);
      }
      return { route, index, inFlight: 0, openStreams: 0, retired: false };
    }

    const client = clientFactory(buildConnection(route), route);
    const probeAbort = new AbortController();
    const onSignalAbort = () => probeAbort.abort();
    signal?.addEventListener("abort", onSignalAbort, { once: true });
    const timer = setTimeout(() => probeAbort.abort(), probeTimeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      await client.request("/me", { method: "GET", signal: probeAbort.signal });
      return { route, index, client, inFlight: 0, openStreams: 0, retired: false };
    } catch (error) {
      if (isProbeReachableError(error)) {
        return { route, index, client, inFlight: 0, openStreams: 0, retired: false };
      }
      try { client.close(); } catch {}
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onSignalAbort);
    }
  };

  const installEntry = (next: RouteEntry, expectedEpoch: number): RouteEntry | null => {
    if (closed || expectedEpoch !== epoch) {
      try { next.client?.close(); } catch {}
      return null;
    }
    const previous = activeEntry;
    if (previous && previous !== next) retireEntry(previous, false);
    activeEntry = next;
    verifiedRoutes.add(next.route.id);
    failedRoutes.delete(next.route.id);
    lastConnectedAt = Date.now();
    emitChange();
    return next;
  };

  const connectOrdered = async (
    startIndex = 0,
    externalSignal?: AbortSignal,
    skipIds?: ReadonlySet<string>,
  ): Promise<RouteEntry> => {
    if (closed) throw new RemoteError("Machine connection is closed", 0, undefined, "closed");
    if (!orderedRoutes.length) throw new RemoteError("No routes configured for machine", 0, undefined, "offline");
    const targetEpoch = epoch;
    let lastError: unknown;
    const indices = [
      ...orderedRoutes.map((_, idx) => idx).slice(startIndex),
      ...orderedRoutes.map((_, idx) => idx).slice(0, startIndex),
    ];
    for (const index of indices) {
      if (closed || externalSignal?.aborted || targetEpoch !== epoch) {
        throw new RemoteError("Connection superseded", 0, undefined, "aborted");
      }
      const route = orderedRoutes[index]!;
      if (skipIds?.has(route.id)) continue;
      try {
        const entry = await probeCandidate(route, index, externalSignal);
        const installed = installEntry(entry, targetEpoch);
        if (installed) return installed;
        if (activeEntry && targetEpoch !== epoch) return activeEntry;
        throw new RemoteError("Connection superseded", 0, undefined, "aborted");
      } catch (error) {
        failedRoutes.set(route.id, errorLabel(error));
        lastError = error;
      }
    }
    emitChange();
    if (lastError instanceof Error) throw lastError;
    throw new RemoteError("All routes failed", 0, undefined, "offline");
  };

  const ensureEntry = async (signal?: AbortSignal): Promise<RouteEntry> => {
    if (closed) throw new RemoteError("Machine connection is closed", 0, undefined, "closed");
    if (signal?.aborted) throw new RemoteError("Request canceled before delivery", 0, undefined, "aborted");
    if (activeEntry && !activeEntry.retired) return activeEntry;

    if (!inFlightConnect || inFlightConnect.epoch !== epoch) {
      const connectEpoch = epoch;
      const controller = new AbortController();
      const rawPromise = connectOrdered(0, controller.signal);
      const clearInFlight = () => {
        if (inFlightConnect?.promise === rawPromise) inFlightConnect = null;
      };
      rawPromise.then(clearInFlight, clearInFlight);
      inFlightConnect = { epoch: connectEpoch, controller, promise: rawPromise };
    }

    const currentConnect = inFlightConnect;
    return new Promise<RouteEntry>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        wakeListeners.delete(onWakeEntry);
        signal?.removeEventListener("abort", onAbort);
      };
      const onWakeEntry = (entry: RouteEntry) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(entry);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new RemoteError("Request canceled before delivery", 0, undefined, "aborted"));
      };
      wakeListeners.add(onWakeEntry);
      signal?.addEventListener("abort", onAbort, { once: true });
      void currentConnect.promise.then(
        entry => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(entry);
        },
        error => {
          if (settled) return;
          if (activeEntry && !activeEntry.retired) {
            settled = true;
            cleanup();
            resolve(activeEntry);
            return;
          }
          if (inFlightWake) {
            void inFlightWake.then(wokeEntry => {
              if (settled) return;
              const resolved = wokeEntry ?? (activeEntry && !activeEntry.retired ? activeEntry : null);
              settled = true;
              cleanup();
              if (resolved) resolve(resolved);
              else reject(error);
            });
            return;
          }
          if (currentConnect.epoch !== epoch && inFlightConnect && inFlightConnect.epoch === epoch) {
            void inFlightConnect.promise.then(
              resumed => {
                if (!settled) { settled = true; cleanup(); resolve(resumed); }
              },
              nextError => {
                if (!settled) { settled = true; cleanup(); reject(nextError); }
              },
            );
            return;
          }
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  };

  const invokeEntry = async <T>(
    entry: RouteEntry,
    path: string,
    requestOptions: RemoteRequestOptions,
  ): Promise<T> => {
    entry.inFlight += 1;
    try {
      if (options.requestViaRoute) {
        return await options.requestViaRoute<T>(entry.route, path, requestOptions);
      }
      return await entry.client!.request<T>(path, requestOptions);
    } finally {
      entry.inFlight -= 1;
      maybeCloseRetired(entry);
    }
  };

  const probeAndPromote = async (): Promise<MachineRouteCandidate | null> => {
    if (closed || !orderedRoutes.length) return null;
    if (inFlightPromote) return inFlightPromote;
    const run = (async () => {
      if (!activeEntry || activeEntry.retired) {
        try {
          const entry = await ensureEntry();
          return entry.route;
        } catch {
          return null;
        }
      }
      if (activeEntry.index === 0) return activeEntry.route;
      const targetEpoch = epoch;
      const ceiling = activeEntry.index;
      for (let index = 0; index < ceiling; index++) {
        if (closed || targetEpoch !== epoch) return activeEntry?.route ?? null;
        const candidate = orderedRoutes[index]!;
        try {
          const promoted = await probeCandidate(candidate, index);
          const installed = installEntry(promoted, targetEpoch);
          if (installed) return installed.route;
        } catch (error) {
          failedRoutes.set(candidate.id, errorLabel(error));
        }
      }
      return activeEntry?.route ?? null;
    })().finally(() => {
      if (inFlightPromote === run) inFlightPromote = null;
    });
    inFlightPromote = run;
    return run;
  };

  const onWake = async (): Promise<MachineRouteCandidate | null> => {
    if (closed || !orderedRoutes.length) return null;
    epoch += 1;
    const wakeEpoch = epoch;
    const previousConnect = inFlightConnect;
    inFlightConnect = null;
    const raceController = new AbortController();

    const wakeRun = (async (): Promise<RouteEntry | null> => {
      const attempts = orderedRoutes.map((route, index) => {
        const controller = new AbortController();
        const onRaceAbort = () => controller.abort();
        raceController.signal.addEventListener("abort", onRaceAbort, { once: true });
        return (async (): Promise<RouteEntry> => {
          try {
            if (index > 0 && wakeStaggerMs > 0) {
              await delayWithSignal(index * wakeStaggerMs, controller.signal);
            }
            return await probeCandidate(route, index, controller.signal);
          } catch (error) {
            failedRoutes.set(route.id, errorLabel(error));
            throw error;
          } finally {
            raceController.signal.removeEventListener("abort", onRaceAbort);
          }
        })();
      });

      try {
        const winner = await Promise.any(attempts);
        raceController.abort();
        const installed = installEntry(winner, wakeEpoch);
        if (installed) {
          for (const listener of [...wakeListeners]) listener(installed);
          return installed;
        }
        return activeEntry;
      } catch {
        raceController.abort();
        emitChange();
        return null;
      }
    })();

    inFlightWake = wakeRun;
    wakeRun.then(
      () => { if (inFlightWake === wakeRun) inFlightWake = null; },
      () => { if (inFlightWake === wakeRun) inFlightWake = null; },
    );
    previousConnect?.controller.abort();
    const settledEntry = await wakeRun;
    return settledEntry?.route ?? null;
  };

  const promoteTimer = promoteIntervalMs > 0 && orderedRoutes.length > 1
    ? setInterval(() => {
        if (!closed && activeEntry && activeEntry.index > 0) void probeAndPromote();
      }, promoteIntervalMs)
    : undefined;
  (promoteTimer as unknown as { unref?: () => void } | undefined)?.unref?.();

  return {
    state: snapshotState,
    async connect() {
      const entry = await ensureEntry();
      return entry.route;
    },
    probeAndPromote,
    onWake,
    updateMachine(nextMachine: MachineEndpointDescriptor) {
      if (closed) return;
      currentMachine = nextMachine;
      orderedRoutes = sortRouteCandidates(nextMachine.routes);
      epoch += 1;
      const previous = activeEntry;
      retireEntry(previous, false);
      inFlightConnect?.controller.abort();
      inFlightConnect = null;
      emitChange();
    },
    async request<T = unknown>(path: string, requestOptions: RemoteRequestOptions = {}): Promise<T> {
      const method = requestOptions.method ?? (requestOptions.body === undefined ? "GET" : "POST");
      const canFailoverMethod = method === "GET";
      const tried = new Set<string>();
      for (;;) {
        const entry = await ensureEntry(requestOptions.signal);
        tried.add(entry.route.id);
        try {
          const result = await invokeEntry<T>(entry, path, requestOptions);
          lastConnectedAt = Date.now();
          return result;
        } catch (error) {
          const failover = isRouteFailoverError(error, canFailoverMethod);
          if (!failover) throw error;
          failedRoutes.set(entry.route.id, errorLabel(error));
          retireEntry(entry, false);
          if (!canFailoverMethod) {
            emitChange();
            throw error;
          }
          const nextIndex = orderedRoutes.findIndex((route, idx) => idx > entry.index && !tried.has(route.id));
          const fallbackIndex = nextIndex !== -1
            ? nextIndex
            : orderedRoutes.findIndex(route => !tried.has(route.id));
          if (fallbackIndex === -1) {
            emitChange();
            throw error;
          }
          await connectOrdered(fallbackIndex, requestOptions.signal, tried);
        }
      }
    },
    async openTerminal(sessionId: string, terminalOptions: RemoteTerminalOptions): Promise<RemoteTerminal> {
      const entry = await ensureEntry();
      if (!entry.client) throw new RemoteError("Terminal streaming requires a remote client", 400, undefined, "unsupported");
      entry.openStreams += 1;
      try {
        const terminal = await entry.client.openTerminal(sessionId, {
          ...terminalOptions,
          onClose(event) {
            entry.openStreams = Math.max(0, entry.openStreams - 1);
            maybeCloseRetired(entry);
            terminalOptions.onClose(event);
          },
        });
        return {
          send: terminal.send,
          close() {
            entry.openStreams = Math.max(0, entry.openStreams - 1);
            terminal.close();
            maybeCloseRetired(entry);
          },
        };
      } catch (error) {
        entry.openStreams = Math.max(0, entry.openStreams - 1);
        maybeCloseRetired(entry);
        throw error;
      }
    },
    async openEvents(eventsOptions: RemoteEventsOptions): Promise<RemoteEvents> {
      const entry = await ensureEntry();
      if (!entry.client) throw new RemoteError("Event streaming requires a remote client", 400, undefined, "unsupported");
      entry.openStreams += 1;
      try {
        const events = await entry.client.openEvents({
          ...eventsOptions,
          onClose(event) {
            entry.openStreams = Math.max(0, entry.openStreams - 1);
            maybeCloseRetired(entry);
            eventsOptions.onClose(event);
          },
        });
        return {
          close() {
            entry.openStreams = Math.max(0, entry.openStreams - 1);
            events.close();
            maybeCloseRetired(entry);
          },
        };
      } catch (error) {
        entry.openStreams = Math.max(0, entry.openStreams - 1);
        maybeCloseRetired(entry);
        throw error;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      epoch += 1;
      if (promoteTimer !== undefined) clearInterval(promoteTimer);
      inFlightConnect?.controller.abort();
      inFlightConnect = null;
      retireEntry(activeEntry, true);
      for (const entry of [...drainingEntries]) retireEntry(entry, true);
      drainingEntries.clear();
      wakeListeners.clear();
    },
  };
}
