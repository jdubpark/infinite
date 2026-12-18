import { nextBatch } from "./areas";

export const NOT_SHARED = "not-shared" as const;
export type Shared<T> = T | typeof NOT_SHARED;

const BATCH = { map: 3, team: 4, session: 3 };
export type ContextKind = keyof typeof BATCH;

type Entry<T> = { id: string; value?: Shared<T>; failed: boolean };
type Snapshot<T> = { values: Record<string, T>; failed: boolean; refused: number; wanted: number };

export function createContextFeed<T extends object>(kind: ContextKind, read: (id: string) => Promise<Shared<T>>) {
  let entries = new Map<string, Entry<T>>();
  let offset = 0;
  let active = false;
  let generation = 0;
  let running: Promise<void> | undefined;
  let pending = false;
  let snapshot: Snapshot<T> = { values: {}, failed: false, refused: 0, wanted: 0 };
  const listeners = new Set<() => void>();

  function publish() {
    const values: Record<string, T> = {};
    let failed = false, refused = 0;
    for (const entry of entries.values()) {
      failed ||= entry.failed;
      if (entry.value === NOT_SHARED) refused++;
      else if (entry.value !== undefined) values[entry.id] = entry.value;
    }
    snapshot = { values, failed, refused, wanted: entries.size };
    for (const listener of listeners) listener();
  }

  function setWanted(ids: readonly string[]) {
    if (entries.size === ids.length && ids.every(id => entries.has(id))) return;
    entries = new Map(ids.map(id => [id, entries.get(id) ?? { id, failed: false }]));
    if (!entries.size) {
      generation++;
      pending = false;
      offset = 0;
    }
    publish();
  }

  function setActive(next: boolean) {
    if (next === active) return;
    active = next;
    generation++;
    pending = false;
  }

  async function round() {
    const started = generation;
    const next = nextBatch([...entries.values()], offset, BATCH[kind]);
    for (const entry of next.batch) {
      if (started !== generation) return;
      if (entries.get(entry.id) !== entry || entry.value === NOT_SHARED) continue;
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
        pending = false;
        await round();
      } while (pending);
    } finally {
      running = undefined;
    }
  }

  function refresh(): Promise<void> {
    if (!active || !entries.size) return Promise.resolve();
    if (running) {
      pending = true;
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
