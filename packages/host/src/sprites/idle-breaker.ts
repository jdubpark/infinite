import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unsealWith, writeSealed } from "../vault.js";

const SCOPE = "sprites-idle-breaker";
const timestamp = z.iso.datetime({ offset: true });

const idleBreakerSchema = z.strictObject({
  version: z.literal(1),
  tripped: z.boolean(),
  trippedAt: timestamp.optional(),
  spriteName: z.string().min(1).max(64).optional(),
  observedStatus: z.string().min(1).max(64).optional(),
  idleTimeoutMs: z.int().nonnegative().optional(),
  clearedAt: timestamp.optional(),
});

export interface IdleBreakerState {
  tripped: boolean;
  trippedAt?: string;
  spriteName?: string;
  observedStatus?: string;
  idleTimeoutMs?: number;
  clearedAt?: string;
}

export interface IdleBreakerStore {
  load(): IdleBreakerState;
  save(state: IdleBreakerState): void;
}

const initialState = (): IdleBreakerState => ({ tripped: false });

export function sealedIdleBreaker(stateDir: string, key: Buffer): IdleBreakerStore {
  const file = join(stateDir, "sprites-idle-breaker.sealed");
  return {
    load() {
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return initialState();
        throw new Error("Sprite idle breaker record is unreadable", { cause: error });
      }
      try {
        const parsed = unsealWith(key, SCOPE, raw, value => idleBreakerSchema.parse(value));
        const { version: _version, ...state } = parsed;
        return state;
      } catch (error) {
        throw new Error("Sprite idle breaker record is unreadable", { cause: error });
      }
    },
    save(state) {
      const checked = idleBreakerSchema.parse({ version: 1, ...state });
      writeSealed(file, key, SCOPE, checked);
    },
  };
}

export function memoryIdleBreaker(initial: IdleBreakerState = initialState()): IdleBreakerStore {
  let current: IdleBreakerState = { ...initial };
  return {
    load: () => ({ ...current }),
    save: next => { current = { ...next }; },
  };
}

export class SpriteIdleBreaker {
  private readonly store: IdleBreakerStore;
  private readonly now: () => number;
  private current: IdleBreakerState;

  constructor(store: IdleBreakerStore = memoryIdleBreaker(), now: () => number = Date.now) {
    this.store = store;
    this.now = now;
    this.current = store.load();
  }

  isTripped(): boolean {
    return this.current.tripped;
  }

  state(): IdleBreakerState {
    return { ...this.current };
  }

  trip(info: { spriteName: string; observedStatus: string; idleTimeoutMs?: number; at?: string }): IdleBreakerState {
    const next: IdleBreakerState = {
      tripped: true,
      trippedAt: info.at ?? new Date(this.now()).toISOString(),
      spriteName: info.spriteName,
      observedStatus: info.observedStatus,
      ...(info.idleTimeoutMs !== undefined ? { idleTimeoutMs: info.idleTimeoutMs } : {}),
    };
    this.store.save(next);
    this.current = next;
    return this.state();
  }

  clear(at?: string): IdleBreakerState {
    const next: IdleBreakerState = {
      tripped: false,
      clearedAt: at ?? new Date(this.now()).toISOString(),
    };
    this.store.save(next);
    this.current = next;
    return this.state();
  }
}

export function isUnexpectedSuspend(
  observedStatus: string,
  idleTimeoutMs: number | undefined,
  lastConfirmedActivityMs: number,
  nowMs: number,
): boolean {
  if (!["suspended", "warm_stopped", "warm"].includes(observedStatus)) return false;
  if (idleTimeoutMs === undefined || idleTimeoutMs <= 0) return false;
  const elapsedMs = Math.max(0, nowMs - lastConfirmedActivityMs);
  return elapsedMs < idleTimeoutMs / 2;
}
