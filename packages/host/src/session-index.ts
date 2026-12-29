import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { existingWorkerSocket, socketDirOf, trustedWorkerSocket, workerCallAt, workerSocketName, type SocketTarget } from "./ipc.js";
import {
  SealedFileCache, fileIdentity, listedSavedState, listedSession, parseStoredSession, publicAttention, unavailableState, withDefaultAttention,
  withPromptOwner, type ListedSession, type SavedStatus,
} from "./session-listing.js";
import type { SpriteWorkerRecovery } from "./sprites/worker-resume.js";
import type { WorkerState } from "./types.js";
import { unseal, unsealWith } from "./vault.js";

const RECONCILE_MS = 5_000;
const POLL_MS = 150;
const sessionName = /^[a-f0-9-]{36}$/i;

type Target = Exclude<SocketTarget, string> & { hostKey: string };
type Options = { includeFullMessage?: boolean; admission?: true };
type Directory = { stamp: string; at: number; names: Set<string>; aliases: Map<string, string> };
type RecordFiles = { id: string; meta: string; status: string; socket: string };
export type Row = ListedSession & Omit<WorkerState, "screen">;
type Terminal = { meta: ListedSession; saved: SavedStatus; state: WorkerState; full?: Row; summary?: Row };
type Poll = { rows: Row[]; at: number };
type Admission = {
  active: Map<string, Row>;
  skipped: string[];
  files: ReadonlyMap<string, RecordFiles>;
  sockets: SocketEntries;
};

function directory(path: string, suffix: string, now: number, previous?: Directory): Directory {
  const info = statSync(path, { bigint: true });
  const stamp = `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}:${info.nlink}`;
  if (previous?.stamp === stamp && now >= previous.at && now - previous.at < RECONCILE_MS) return previous;
  const names = new Set<string>(), aliases = new Map<string, string>();
  for (const name of readdirSync(path)) {
    if (!name.endsWith(suffix)) continue;
    const id = name.slice(0, name.length - suffix.length);
    const key = id.toLowerCase();
    if (!aliases.has(key)) aliases.set(key, id);
    if (sessionName.test(id)) names.add(id);
  }
  return { stamp, at: now, names, aliases };
}

class SocketEntries {
  readonly trusted = new Map<string, boolean>();
  private readonly names = new Map<string, Set<string> | null>();

  constructor(private readonly target: Target) {}

  private contains(dir: string, name: string) {
    let entries = this.names.get(dir);
    if (entries === undefined) {
      try { entries = new Set(readdirSync(dir).map(entry => entry.toLowerCase())); }
      catch { entries = null; }
      this.names.set(dir, entries);
    }
    return entries === null || entries.has(name);
  }

  possible(file: RecordFiles, recorded?: string) {
    const primary = socketDirOf(this.target), fallback = this.target.runDir;
    if (this.contains(primary, file.socket) || primary !== fallback && this.contains(fallback, file.socket)) return true;
    if (!recorded) return false;
    const dir = dirname(recorded);
    return dir === primary || dir === fallback ? this.contains(dir, basename(recorded).toLowerCase()) : existsSync(recorded);
  }

  added(files: ReadonlyMap<string, RecordFiles>, uncounted: (id: string) => boolean) {
    for (const [dir, names] of this.names) {
      if (!names) continue;
      try {
        const additions = new Set(readdirSync(dir).map(name => name.toLowerCase()).filter(name => !names.has(name)));
        if (additions.size) for (const file of files.values()) {
          if (additions.has(file.socket) && uncounted(file.id)) return true;
        }
      } catch { return true; }
    }
    return false;
  }
}

function project(meta: ListedSession, worker: WorkerState, full: boolean): Row | undefined {
  try {
    const { screen: _screen, ...state } = withPromptOwner(worker, meta.provider);
    return { ...meta, ...state, attention: full ? state.attention : publicAttention(state.attention) };
  } catch { return undefined; }
}

export class SessionIndex {
  private readonly sessionsDir: string;
  private readonly deletedDir: string;
  private sessions?: Directory;
  private deleted?: Directory;
  private files = new Map<string, RecordFiles>();
  private readonly meta: SealedFileCache<ListedSession>;
  private readonly status: SealedFileCache<SavedStatus>;
  private readonly terminal = new Map<string, Terminal>();
  private readonly polls = new Map<boolean, Poll>();
  private readonly queued = new Map<boolean, Promise<Row[]>>();
  private readonly reads = new Map<string, { path: string; stamp: string; at: number; result: Promise<WorkerState> }>();
  private readonly admissions = new WeakMap<Row[], Admission>();
  private lastNow = -Infinity;

  constructor(stateDir: string, key: Buffer, private readonly target: Target) {
    this.sessionsDir = join(stateDir, "sessions");
    this.deletedDir = join(stateDir, "deleted-sessions");
    this.meta = new SealedFileCache((id, raw) => listedSession(unsealWith(key, `${id}:meta`, raw, parseStoredSession(id)).session));
    this.status = new SealedFileCache((id, raw, mtimeMs) => {
      const state = unseal<WorkerState>(key, `${id}:status`, raw);
      return { state, savedAt: new Date(mtimeMs).toISOString(), socketPath: state.socketPath };
    });
  }

  changed(id: string, membership?: "created" | "removed") {
    const name = this.sessions?.aliases.get(id.toLowerCase()) ?? id;
    this.terminal.delete(name);
    this.meta.invalidate(name);
    this.status.invalidate(name);
    this.polls.clear();
    this.queued.clear();
    this.reads.delete(name);
    if (membership) this.sessions = undefined;
    if (membership === "removed") this.deleted = undefined;
  }

  private refresh(now: number) {
    const sessions = directory(this.sessionsDir, "", now, this.sessions);
    const deleted = directory(this.deletedDir, ".sealed", now, this.deleted);
    const rollback = now < this.lastNow;
    if (rollback) {
      this.terminal.clear();
      this.polls.clear();
      this.reads.clear();
      this.meta.retain(new Set<string>(), now);
      this.status.retain(new Set<string>(), now);
    }
    this.lastNow = now;
    if (rollback || sessions !== this.sessions || deleted !== this.deleted) {
      const files = new Map<string, RecordFiles>();
      for (const id of sessions.names) {
        if (deleted.names.has(id)) continue;
        files.set(id, this.files.get(id) ?? {
          id, meta: join(this.sessionsDir, id, "meta.sealed"), status: join(this.sessionsDir, id, "status.sealed"), socket: workerSocketName(id, this.target.hostKey),
        });
      }
      this.sessions = sessions;
      this.deleted = deleted;
      this.files = files;
      this.polls.clear();
      this.reads.clear();
      for (const id of this.terminal.keys()) if (!files.has(id)) this.terminal.delete(id);
      this.meta.retain(files, now);
      this.status.retain(files, now);
    }
    return this.files;
  }

  lookup(id: string) {
    this.refresh(Date.now());
    const key = id.toLowerCase();
    const existing = this.sessions?.aliases.get(key) ?? (existsSync(join(this.sessionsDir, id)) ? id : undefined);
    const deleted = this.deleted?.aliases.get(key) ?? (existsSync(join(this.deletedDir, `${id}.sealed`)) ? id : undefined);
    return { existing, deleted };
  }

  metaRevision(id: string) { return this.meta.revision(id); }

  private summary(file: RecordFiles, now: number) {
    try { return this.meta.readShared(file.id, file.meta, now); }
    catch { this.meta.invalidate(file.id); return undefined; }
  }

  private async workerState(file: RecordFiles, path: string, share: boolean) {
    const read = () => workerCallAt<WorkerState>(path, { op: "state", screen: false });
    if (!share) return read();
    let stamp: string;
    try {
      const status = statSync(file.status, { throwIfNoEntry: false });
      stamp = `${fileIdentity(statSync(path))}:${status ? fileIdentity(status) : ""}`;
    } catch { return read(); }
    const previous = this.reads.get(file.id), at = Date.now();
    if (previous?.path === path && previous.stamp === stamp && at - previous.at < POLL_MS) return previous.result;
    const result = read();
    this.reads.set(file.id, { path, stamp, at, result });
    try { return await result; }
    finally { if (this.reads.get(file.id)?.result === result) this.reads.delete(file.id); }
  }

  private async probe(file: RecordFiles, sockets: SocketEntries, meta?: ListedSession, recovery?: SpriteWorkerRecovery, share = false): Promise<WorkerState> {
    const { id } = file;
    const direct = sockets.possible(file) ? existingWorkerSocket(this.target, id, undefined, sockets.trusted) : undefined;
    if (direct) try { return withDefaultAttention(await this.workerState(file, direct, share)); } catch {}
    const saved = this.status.readShared(id, file.status, Date.now());
    const recorded = saved?.socketPath && (direct || sockets.possible(file, saved.socketPath))
      ? trustedWorkerSocket(saved.socketPath, sockets.trusted) : undefined;
    if (recorded) try { return withDefaultAttention(await this.workerState(file, recorded, share)); } catch {}
    const state = saved ? listedSavedState(saved) : unavailableState(meta?.createdAt ?? "");
    if (meta && saved && !direct && !recorded && state.status === "exited" &&
        meta.runtime?.transport !== "sprite" && state.runtime?.transport !== "sprite" &&
        this.meta.revision(id) && this.status.revision(id)) {
      this.terminal.set(id, { meta, saved, state });
    }
    void recovery?.detect(id, state);
    return state;
  }

  async unreadableActiveStates() {
    const now = Date.now();
    const unreadable: RecordFiles[] = [];
    for (const file of this.refresh(now).values()) {
      if (this.summary(file, now)) continue;
      this.terminal.delete(file.id);
      unreadable.push(file);
    }

    const sockets = new SocketEntries(this.target);
    return structuredClone(await Promise.all(unreadable.map(async file => ({
      id: file.id, state: await this.probe(file, sockets).catch(() => unavailableState("")),
    }))));
  }

  admission(rows: Row[], unreadable: readonly { id: string }[], pending: ReadonlyMap<string, unknown>) {
    const snapshot = this.admissions.get(rows);
    if (!snapshot) return rows;
    const files = this.refresh(Date.now());
    const uncounted = (id: string) => !pending.has(id.toLowerCase()) && !snapshot.active.has(id);
    if (files !== snapshot.files) for (const id of files.keys()) {
      if (!snapshot.files.has(id) && uncounted(id)) return;
    }
    if (snapshot.skipped.length) {
      const checked = new Set(unreadable.map(row => row.id));
      if (snapshot.skipped.some(id => files.has(id) && !checked.has(id) && uncounted(id))) return;
    }
    if (snapshot.sockets.added(files, uncounted)) return;
    return [...snapshot.active.values()];
  }

  private cached(file: RecordFiles, meta: ListedSession, sockets: SocketEntries) {
    const entry = this.terminal.get(file.id);
    if (!entry) return;
    if (meta === entry.meta && !sockets.possible(file, entry.saved.socketPath)) {
      try { if (this.status.matches(file.id, file.status, entry.saved)) return entry; }
      catch {}
    }
    this.terminal.delete(file.id);
    this.polls.clear();
  }

  private recent(full: boolean, sockets: SocketEntries, now: number) {
    const poll = this.polls.get(full);
    if (!poll || now - poll.at >= POLL_MS || poll.rows.length !== this.files.size) return;
    let i = 0;
    for (const file of this.files.values()) {
      const entry = this.terminal.get(file.id);
      if (!entry || poll.rows[i++] !== (full ? entry.full : entry.summary)) return;
      try {
        if (!this.meta.matches(file.id, file.meta, entry.meta) || !this.cached(file, entry.meta, sockets)) return;
      } catch { return; }
    }
    return poll.rows;
  }

  async list(options: Options, recovery?: SpriteWorkerRecovery): Promise<Row[]> {
    const full = options.includeFullMessage === true;
    if (options.admission) return this.scan(full, true);
    let pending = this.queued.get(full);
    if (!pending) {
      pending = Promise.resolve().then(() => {
        if (this.queued.get(full) === pending) this.queued.delete(full);
        return this.scan(full, false, recovery);
      });
      this.queued.set(full, pending);
    }
    return structuredClone(await pending);
  }

  private async scan(full: boolean, admission: boolean, recovery?: SpriteWorkerRecovery): Promise<Row[]> {
    const now = Date.now(), files = this.refresh(now);
    const sockets = new SocketEntries(this.target);
    const reusable = !admission && this.recent(full, sockets, now);
    if (reusable) return reusable;
    const rows: (Row | undefined)[] = [];
    const probes: Promise<void>[] = [];
    const active = new Map<string, Row>(), skipped: string[] = [];
    for (const file of files.values()) {
      const meta = this.summary(file, now);
      if (!meta) {
        if (admission) skipped.push(file.id);
        this.terminal.delete(file.id);
        this.polls.clear();
        continue;
      }
      const cached = this.cached(file, meta, sockets);
      if (cached) {
        const key = full ? "full" : "summary";
        rows.push(cached[key] ??= project(meta, cached.state, full));
        continue;
      }
      const index = rows.length;
      rows.push(undefined);
      probes.push(this.probe(file, sockets, meta, recovery, !admission).catch(() => {
        void recovery?.detect(file.id);
        return unavailableState(meta.createdAt);
      }).then(state => {
        const row = project(meta, state, full);
        rows[index] = row;
        if (admission && (state.status === "running" || state.status === "starting" ||
            (state.runtime ?? meta.runtime)?.transport === "sprite")) {
          active.set(file.id, row ?? { ...meta, ...state });
        }
      }));
    }
    if (probes.length) await Promise.all(probes);
    const result = rows.filter((row): row is Row => row !== undefined);
    if (!admission) {
      if (!probes.length && result.length === files.size) this.polls.set(full, { rows: result, at: now });
      return result;
    }
    const output = structuredClone(result);
    this.admissions.set(output, { active, skipped, files, sockets });
    return output;
  }
}
