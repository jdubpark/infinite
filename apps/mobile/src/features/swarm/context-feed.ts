import { nextBatch } from "./areas";

export const NOT_SHARED = "not-shared" as const;
export type Shared<T> = T | typeof NOT_SHARED;

const BATCH = { map: 3, team: 4, session: 3 };
export type ContextKind = keyof typeof BATCH;

type Entry<T> = { id: string; value?: Shared<T>; failed: boolean };

function contextSnapshot<T extends object>(entries: ReadonlyMap<string, Entry<T>>) {
  const values: Record<string, T> = {};
  const sampled = new Set<string>();
  let failed = false, refused = 0;
  for (const entry of entries.values()) {
    failed ||= entry.failed;
    if (entry.value === undefined) continue;
    sampled.add(entry.id);
    if (entry.value === NOT_SHARED) refused++;
    else values[entry.id] = entry.value;
  }
  return {
    values, failed, refused, wanted: entries.size,
    pending: (ids: readonly string[]) => ids.some(id => !sampled.has(id)),
  };
}

export function createContextFeed<T extends object>(kind: ContextKind, read: (id: string) => Promise<Shared<T>>) {
  let entries = new Map<string, Entry<T>>();
  let offset = 0;
  let active = false;
  let generation = 0;
  let running: Promise<void> | undefined;
  let rerunRequested = false;
  let snapshot = contextSnapshot(entries);
  const listeners = new Set<() => void>();

  function publish() {
    snapshot = contextSnapshot(entries);
    for (const listener of listeners) listener();
  }

  function setWanted(ids: readonly string[]) {
    if (entries.size === ids.length && ids.every(id => entries.has(id))) return;
    entries = new Map(ids.map(id => [id, entries.get(id) ?? { id, failed: false }]));
    if (!entries.size) {
      generation++;
      rerunRequested = false;
      offset = 0;
    }
    publish();
  }

  function setActive(next: boolean) {
    if (next === active) return;
    active = next;
    generation++;
    rerunRequested = false;
  }

  async function round() {
    const started = generation;
    const batch: Entry<T>[] = [];
    const repeat: Entry<T>[] = [];
    for (const entry of entries.values()) {
      if (entry.value === NOT_SHARED) continue;
      if (entry.value !== undefined || entry.failed) repeat.push(entry);
      else if (batch.length < BATCH[kind]) batch.push(entry);
    }
    const next = nextBatch(repeat, offset, BATCH[kind] - batch.length);
    for (const entry of [...batch, ...next.batch]) {
      if (started !== generation) return;
      if (entries.get(entry.id) !== entry) continue;
      let value: Shared<T> | undefined;
      try {
        value = await read(entry.id);
      } catch {
        value = undefined;
      }
      if (started !== generation) return;
      if (entries.get(entry.id) !== entry) continue;
      entry.failed = value === undefined;
      if (value !== undefined) entry.value = value;
    }
    if (started === generation) {
      offset = next.offset;
      publish();
    }
  }

  async function run() {
    try {
      do {
        rerunRequested = false;
        await round();
      } while (rerunRequested);
    } finally {
      running = undefined;
    }
  }

  function refresh(): Promise<void> {
    if (!active || !entries.size) return Promise.resolve();
    if (running) {
      rerunRequested = true;
      return running;
    }
    running = run();
    return running;
  }

  return {
    setWanted, setActive, refresh,
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
