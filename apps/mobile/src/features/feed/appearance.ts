import type { FeedScheme } from "./look";

export type FeedAppearance = "auto" | FeedScheme;

type Preference = { choice: FeedAppearance; saved: boolean };
type Storage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

const KEY = "feed.appearance";

function read(storage: Storage): Preference {
  try {
    const value = storage.getItem(KEY);
    return { choice: value === "light" || value === "dark" ? value : "auto", saved: true };
  } catch {
    return { choice: "auto", saved: false };
  }
}

export function createFeedAppearance(storage: Storage) {
  let current: Preference | undefined;
  const listeners = new Set<() => void>();

  function snapshot() {
    return current ??= read(storage);
  }

  function select(choice: FeedAppearance) {
    if (snapshot().choice === choice && current?.saved) return;
    try {
      storage.setItem(KEY, choice);
      current = { choice, saved: true };
    } catch {
      current = { choice, saved: false };
    }
    for (const listener of listeners) listener();
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { snapshot, select, subscribe };
}
