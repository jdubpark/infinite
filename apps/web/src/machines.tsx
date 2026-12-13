import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import { api, ApiContext, connectApi, sortMachinesForStartup, type Api, type Connection, type MachineRouteCandidate, type Me } from "./api";

export { sortMachinesForStartup };

export type Machine = {
  instance: string;
  id: string;
  machineId?: string;
  label: string;
  alwaysOn?: boolean;
  lastConnectedAt?: number;
  environment?: "local" | "cloud";
  routes?: MachineRouteCandidate[];
  unidentified?: boolean;
  api: Api;
  close?: () => void;
  connection?: Connection;
};
type Machines = { active: Machine; profiles: Machine[]; select: (id: string) => void; add: (machine: Machine) => void; remove: () => void };
const local: Machine = { instance: "direct", id: "direct", label: "This host", api };
const MachinesContext = createContext<Machines | null>(null);
export const useMachines = () => useContext(MachinesContext)!;
export const useMachineId = () => useContext(MachinesContext)?.active.id ?? "direct";
const explicitRouteMachine = () =>
  typeof window === "undefined" ? undefined : window.location.hash.match(/^#\/machines\/([^/]+)/)?.[1];
const parseMachineEnvironment = (value?: string): "local" | "cloud" | undefined =>
  value === "local" || value === "cloud" ? value : undefined;

export function selectStartupMachineId(
  profiles: readonly { id: string; alwaysOn?: boolean; lastConnectedAt?: number }[],
  explicitMachineId?: string,
): string {
  if (explicitMachineId) return explicitMachineId;
  return sortMachinesForStartup(profiles)[0]?.id ?? "direct";
}

export function MachineProvider({ children, initialProfiles }: { children: ReactNode; initialProfiles?: Machine[] }) {
  const [profiles, setProfiles] = useState<Machine[]>(() => sortMachinesForStartup(initialProfiles ?? [local]));
  const [activeId, setActiveId] = useState(() =>
    selectStartupMachineId(sortMachinesForStartup(initialProfiles ?? [local]), explicitRouteMachine()),
  );
  const profilesRef = useRef(profiles);
  profilesRef.current = profiles;
  const wrappedApisRef = useRef(new Map<string, { raw: Api; wrapped: Api }>());
  const observeMeRef = useRef<(instanceId: string, me: Me) => void>(() => {});
  observeMeRef.current = (instanceId: string, me: Me) => {
    const now = Date.now();
    const nextMachineId = me.machine?.id;
    const nextAlwaysOn = me.machine?.alwaysOn;
    const nextEnvironment = parseMachineEnvironment(me.machine?.environment ?? me.environment);
    setProfiles(previous => {
      let changed = false;
      const next = previous.map(profile => {
        if (profile.instance !== instanceId) return profile;
        const currentMachineId = profile.machineId ?? profile.connection?.machineId;
        const currentAlwaysOn = profile.alwaysOn !== undefined ? profile.alwaysOn : profile.connection?.alwaysOn;
        const currentEnvironment = profile.environment ?? profile.connection?.environment;
        const sameMachineId = nextMachineId === undefined || (currentMachineId === nextMachineId && !profile.unidentified);
        const sameAlwaysOn = nextAlwaysOn === undefined || currentAlwaysOn === nextAlwaysOn;
        const sameEnvironment = nextEnvironment === undefined || currentEnvironment === nextEnvironment;
        const hadLastConnectedAt = profile.lastConnectedAt !== undefined || profile.connection?.lastConnectedAt !== undefined;
        if (sameMachineId && sameAlwaysOn && sameEnvironment && hadLastConnectedAt) {
          return profile;
        }
        changed = true;
        const updatedConnection = profile.connection
          ? {
              ...profile.connection,
              ...(nextMachineId ? { machineId: nextMachineId } : {}),
              ...(nextAlwaysOn !== undefined ? { alwaysOn: nextAlwaysOn } : {}),
              ...(nextEnvironment ? { environment: nextEnvironment } : {}),
              lastConnectedAt: now,
            }
          : undefined;
        return {
          ...profile,
          ...(nextMachineId ? { machineId: nextMachineId, unidentified: false } : {}),
          ...(nextAlwaysOn !== undefined ? { alwaysOn: nextAlwaysOn } : {}),
          ...(nextEnvironment ? { environment: nextEnvironment } : {}),
          lastConnectedAt: now,
          ...(updatedConnection ? { connection: updatedConnection } : {}),
        };
      });
      return changed ? next : previous;
    });
  };

  function wrapMachineApi(machine: Machine): Api {
    const cached = wrappedApisRef.current.get(machine.instance);
    if (cached && cached.raw === machine.api) return cached.wrapped;
    const wrapped: Api = async <T,>(
      path: string,
      body?: unknown,
      method?: string,
      controlId?: string,
      timeoutMs?: number,
    ): Promise<T> => {
      const isMe = path === "/me" && body === undefined && (!method || method.toUpperCase() === "GET");
      const result = await machine.api<T>(path, body, method, controlId, timeoutMs);
      if (isMe && result && typeof result === "object") {
        observeMeRef.current(machine.instance, result as unknown as Me);
      }
      return result;
    };
    wrappedApisRef.current.set(machine.instance, { raw: machine.api, wrapped });
    return wrapped;
  }

  const wrappedProfiles = useMemo(
    () => profiles.map(profile => {
      const wrapped = wrapMachineApi(profile);
      return wrapped === profile.api ? profile : { ...profile, api: wrapped };
    }),
    [profiles],
  );
  const active = wrappedProfiles.find(profile => profile.id === activeId);
  useEffect(() => {
    const changed = () => {
      const explicit = explicitRouteMachine();
      if (explicit) setActiveId(explicit);
      else setActiveId(profilesRef.current.some(profile => profile.id === "direct") ? "direct" : selectStartupMachineId(profilesRef.current));
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  function select(id: string) { setActiveId(id); window.location.hash = id === "direct" ? "/" : `/machines/${id}`; }
  function add(machine: Machine) {
    const existing = profiles.find(profile => profile.id === machine.id);
    if (existing) {
      wrappedApisRef.current.delete(existing.instance);
      existing.close?.();
    }
    setProfiles(previous => sortMachinesForStartup([...previous.filter(profile => profile.id !== machine.id), machine]));
    select(machine.id);
  }
  function remove() {
    if (active) wrappedApisRef.current.delete(active.instance);
    active?.close?.();
    setProfiles(previous => previous.filter(profile => profile.id !== activeId || profile.id === "direct"));
    select("direct");
  }
  const value = { active: active ?? { ...local, id: activeId, label: "Unpaired machine" }, profiles: wrappedProfiles, select, add, remove };
  return <MachinesContext.Provider value={value}>
    {active ? <ApiContext.Provider value={active.api}><div className="machine-root" key={active.instance}>{children}</div></ApiContext.Provider> : <main className="login">
      <h1>Connect this machine</h1><p>This link belongs to a machine that is not paired in this browser tab.</p><MachinePicker expanded />
    </main>}
  </MachinesContext.Provider>;
}

export function MachinePicker({ expanded = false }: { expanded?: boolean }) {
  const machines = useMachines();
  const identity = useId();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [open, setOpen] = useState(expanded);
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [machineId, setMachineId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function pair(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    let connected: ReturnType<typeof connectApi> | undefined;
    try {
      const endpoint = new URL(url.trim());
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) && endpoint.protocol === "http:";
      if ((!local && endpoint.protocol !== "https:") || endpoint.username || endpoint.password || endpoint.pathname !== "/" || endpoint.search || endpoint.hash)
        throw new Error("Use a bare HTTPS host or relay address.");
      const connection: Connection = { id: crypto.randomUUID(), label: label.trim(), url: endpoint.origin, token: token.trim(), ...(machineId.trim() ? { relay: { machineId: machineId.trim() } } : {}) };
      connected = connectApi(connection);
      const me = await connected.api<Me>("/me");
      if (!mounted.current) { connected.close(); return; }
      const now = Date.now();
      const discoveredMachineId = me.machine?.id;
      const environment = parseMachineEnvironment(me.machine?.environment ?? me.environment);
      connection.id = discoveredMachineId ?? connection.id;
      if (discoveredMachineId) connection.machineId = discoveredMachineId;
      if (me.machine?.alwaysOn !== undefined) connection.alwaysOn = me.machine.alwaysOn;
      if (environment) connection.environment = environment;
      connection.lastConnectedAt = now;
      connection.label = label.trim() || me.machine?.label || endpoint.hostname;
      machines.add({
        instance: crypto.randomUUID(),
        id: connection.id,
        ...(discoveredMachineId ? { machineId: discoveredMachineId } : { unidentified: true }),
        label: connection.label,
        ...(me.machine?.alwaysOn !== undefined ? { alwaysOn: me.machine.alwaysOn } : {}),
        ...(environment ? { environment } : {}),
        lastConnectedAt: now,
        connection,
        ...connected,
      });
      setToken(""); setOpen(false);
    } catch (error) { connected?.close(); setError((error as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="machine-picker">
    <label htmlFor={`${identity}-active-machine`}>Machine</label>
    <div className="machine-select">
      <select id={`${identity}-active-machine`} aria-label="Selected machine" value={machines.active.id} onChange={event => machines.select(event.target.value)}>
        {!machines.profiles.some(profile => profile.id === machines.active.id) && <option value={machines.active.id}>Unpaired machine</option>}
        {machines.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}
      </select>
      <button className="icon-button" aria-label="Add machine" title="Add machine" disabled={busy} onClick={() => setOpen(!open)}>{open ? <X size={18} /> : <Plus size={18} />}</button>
    </div>
    {open && <form className="machine-pair" onSubmit={pair}>
      <label htmlFor={`${identity}-machine-label`}>Machine name (optional)</label><input id={`${identity}-machine-label`} value={label} onChange={event => setLabel(event.target.value)} placeholder="Laptop or cloud" maxLength={80} />
      <label htmlFor={`${identity}-machine-address`}>Host or relay address</label><input id={`${identity}-machine-address`} value={url} onChange={event => setUrl(event.target.value)} type="url" placeholder="https://host.example.com" required />
      <label htmlFor={`${identity}-relay-machine`}>Relay machine ID (optional)</label><input id={`${identity}-relay-machine`} value={machineId} onChange={event => setMachineId(event.target.value)} placeholder="For relay connections" autoComplete="off" />
      <label htmlFor={`${identity}-machine-key`}>Device key</label><input id={`${identity}-machine-key`} value={token} onChange={event => setToken(event.target.value)} type="password" autoComplete="off" required />
      <p className="quiet">Pairings stay in this tab’s memory. Reconnect after closing or reloading. Relay traffic is encrypted to the machine.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? "Connecting…" : "Connect machine"}</button>
    </form>}
  </div>;
}
