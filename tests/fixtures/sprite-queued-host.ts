import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { KeyedQueue } from "../../packages/host/src/keyed-queue.js";
import type { SpriteMemberWork } from "../../packages/host/src/sprites/member-work.js";
import type { TeamRun } from "../../packages/host/src/team-types.js";
import type { Stored } from "../../packages/host/src/teams.js";

export type MemberWorkHost = NonNullable<ConstructorParameters<typeof SpriteMemberWork>[4]>;
export type HostSave = { queue?: string; block: boolean; run: TeamRun };

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function until(condition: () => boolean, what: string, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < deadline, what);
    await sleep(10);
  }
}

export const storedRun = (run: TeamRun): Stored => ({ run, fingerprint: "fixture", receipts: {}, prepared: true });

export function queuedHost(stored: Stored, options: { write?: (stored: Stored) => void; queueFor?: (key: string) => string } = {}) {
  const queue = new KeyedQueue();
  const current = new AsyncLocalStorage<string>();
  const commands = new Map<string, AbortController>();
  const requests: string[] = [];
  const saves: HostSave[] = [];
  const initial = structuredClone(stored.run);
  let blocking = false;
  const run = <T>(key: string, task: () => T | Promise<T>) => queue.enqueue(key, () => current.run(key, task));
  const host: MemberWorkHost = {
    records: new Map([[stored.run.id, stored]]),
    closed: false,
    commands,
    enqueue<T>(key: string, task: () => T | Promise<T>) {
      requests.push(key);
      return run(options.queueFor?.(key) ?? key, task);
    },
    save(value) {
      options.write?.(value);
      saves.push({ queue: current.getStore(), block: blocking, run: structuredClone(value.run) });
    },
    block(value) {
      commands.get(value.run.id)?.abort();
      value.run.status = "blocked";
      value.halt = "block";
      blocking = true;
      try { host.save(value); } finally { blocking = false; }
    },
  };
  const savedWork = (snapshot: TeamRun, memberId: string) =>
    JSON.stringify(snapshot.members.find(item => item.memberId === memberId)?.savedWork ?? null);
  return {
    host, commands, requests, saves, initial, run,
    hold(key: string) {
      let open!: (action?: () => void) => void;
      const opened = new Promise<(() => void) | undefined>(resolve => { open = resolve; });
      const done = run(key, async () => { (await opened)?.(); });
      return (action?: () => void) => { open(action); return done; };
    },
    changesSavedWork(index: number, memberId: string) {
      return savedWork(saves[index]!.run, memberId) !== savedWork(saves[index - 1]?.run ?? initial, memberId);
    },
  };
}
