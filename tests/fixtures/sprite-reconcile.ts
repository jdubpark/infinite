import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { KeyedQueue } from "../../packages/host/src/keyed-queue.js";
import { spritesConfigSchema } from "../../packages/host/src/sprites/config.js";
import { SPRITE_WORK } from "../../packages/host/src/sprites/launch-spec.js";
import { SpriteLedger } from "../../packages/host/src/sprites/ledger.js";
import { SPRITE_SCRATCH } from "../../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../../packages/host/src/sprites/member-work.js";
import { SpriteSweep } from "../../packages/host/src/sprites/sweep.js";
import type { SpriteSummary, SpritesApi } from "../../packages/host/src/sprites/types.js";
import type { TeamKernel } from "../../packages/host/src/team-kernel.js";
import type { TeamMember, TeamRun } from "../../packages/host/src/team-types.js";
import { schedulerFixture } from "./team-scheduler.js";

export const reconcileSeeds = [593, 594, 595, 596, 597, 598];
export const reconcileMutations = ["command", "deletion", "loss"] as const;
export type ReconcileMutation = typeof reconcileMutations[number];

type Stored = ReturnType<TeamKernel["record"]>;
type Kernel = ConstructorParameters<typeof SpriteMemberWork>[4];
type Kind = "missing" | "collected" | "running" | "blocked" | "vanished" | "retired";

const ownerLabel = "infinite-owner-test";
const LOST = "lost its uncollected work";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function random(initial: number) {
  let rng = initial;
  const pick = (count: number) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return Math.floor(rng / 2 ** 32 * count);
  };
  pick(1);
  return pick;
}

export function reconcileSeedList() {
  const chosen = process.env.SPRITE_RECONCILE_SIM_SEED;
  return chosen === undefined ? reconcileSeeds : [Number(chosen)];
}

export async function simulateReconcile(t: TestContext, seed: number, command: boolean, mutation?: ReconcileMutation) {
  const pick = random(seed);
  const counts = { missing: 1 + pick(3), collected: pick(3), running: pick(3), retired: 1 + pick(3) };
  t.diagnostic("Sprite reconcile seed " + seed + (command ? " with a command" : " without a command") + (mutation ? " and the " + mutation + " mutation" : "") +
    ": " + counts.missing + " missing, " + counts.collected + " collected, " + counts.running + " running, 1 blocked, 1 vanished, " + counts.retired + " retired");

  const f = schedulerFixture();
  t.after(() => f.close());
  mkdirSync(f.config.stateDir, { recursive: true });
  const run = f.run;
  const ledger = new SpriteLedger(f.config.stateDir, f.key, "test-");
  const stored = { run } as unknown as Stored;
  const config = spritesConfigSchema.parse({
    tokenPath: join(f.config.stateDir, "token"), namePrefix: "test-", maxSprites: 32, monthlyBudgetUsd: 12, orphanGraceMinutes: 5,
    pricing: { cpuPerHour: 2, ramPerGibHour: 3, hotStoragePerGibHour: 4, coldStoragePerGibHour: 1 },
  });

  let violation: string | undefined;
  const fail = (text: string) => { violation ??= text; };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;

  try {
    const kinds: Kind[] = [];
    const add = (kind: Kind, count: number) => { for (let index = 0; index < count; index++) kinds.push(kind); };
    add("missing", counts.missing);
    add("collected", counts.collected);
    add("running", counts.running);
    add("blocked", 1);
    add("vanished", 1);
    add("retired", counts.retired);
    for (let index = kinds.length - 1; index > 0; index--) {
      const other = pick(index + 1);
      [kinds[index], kinds[other]] = [kinds[other]!, kinds[index]!];
    }

    const entries = new Map<string, SpriteSummary>();
    const unreadable = new Set<string>();
    const named: Record<Kind, TeamMember[]> = { missing: [], collected: [], running: [], blocked: [], vanished: [], retired: [] };
    const names = new Map<TeamMember, string>();
    const retiredNames: string[] = [];
    const template = run.members[0]!;
    const listed = (name: string) => entries.set(name, { name, status: "running", labels: [ownerLabel], createdAt: new Date().toISOString() });

    for (const kind of kinds) {
      if (kind === "retired") {
        const record = ledger.begin({ kind: "team-member", runId: "other-" + randomUUID(), memberId: randomUUID() });
        ledger.markLive(record.name);
        ledger.retire(record.name, new Date(Date.now() - 60_000).toISOString());
        listed(record.name);
        retiredNames.push(record.name);
        continue;
      }
      const memberId = randomUUID();
      const record = ledger.begin({ kind: "team-member", runId: run.id, memberId });
      ledger.markLive(record.name);
      const member = structuredClone(template);
      member.memberId = memberId;
      member.sessionId = randomUUID();
      member.status = "running";
      member.sprite = { name: record.name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
      if (kind === "collected") {
        member.status = "stopped";
        member.sprite.collected = { head: run.baseCommit, tree: randomUUID().replaceAll("-", "").padEnd(40, "0") };
      }
      if (kind === "vanished") {
        const text = "Member " + memberId + " " + LOST + ". The host confirmed its Sprite is missing.";
        member.status = "stopped";
        member.stoppedReason = text;
        member.savedWork = { revision: member.revision, state: "lost", at: new Date().toISOString(), reason: "missing" };
        run.events.push({ at: new Date().toISOString(), text });
      }
      run.members.push(member);
      named[kind].push(member);
      names.set(member, record.name);
      if (kind === "missing" || kind === "vanished") unreadable.add(record.name);
      if (kind !== "missing") listed(record.name);
    }
    const blocked = named.blocked[0]!, blockedName = names.get(blocked)!;
    const guarded = [...named.missing, ...named.vanished];
    const lossy = new Map(guarded.map(member => [names.get(member)!, member.memberId]));

    const snapshots: TeamRun[] = [];
    const commands = new Map<string, AbortController>();
    if (mutation === "command") commands.has = () => false;
    const controller = new AbortController();
    const blocks: { inside: boolean; active: boolean }[] = [];
    const queue = new KeyedQueue();
    const scope = new AsyncLocalStorage<boolean>();
    let active = false;
    const host = {
      records: new Map([[run.id, stored]]),
      closed: false,
      commands,
      enqueue: <T>(runId: string, task: () => T | Promise<T>) => queue.enqueue(runId, () => scope.run(true, task)),
      save: (target: Stored) => { snapshots.push(structuredClone(target.run)); },
      block: (target: Stored) => {
        const inside = scope.getStore() === true;
        blocks.push({ inside, active });
        if (active) fail("command: the host blocked the run while a command was active");
        if (!inside) fail("command: the host blocked the run outside the run queue");
        commands.get(target.run.id)?.abort();
        target.run.status = "blocked";
        target.halt = "block";
        host.save(target);
      },
    };
    snapshots.push(structuredClone(run));

    const checkpoints = new Map<string, { id: string }[]>();
    const api = {
      listSprites: async () => [...entries.values()].map(entry => structuredClone(entry)),
      getSprite: async (name: string) => {
        if (name === blockedName) {
          entered = true;
          await gate;
          throw new Error("The lookup failed after the gate opened.");
        }
        return unreadable.has(name) ? undefined : entries.get(name);
      },
      deleteSprite: async (name: string) => {
        if (mutation === "deletion") await gate;
        entries.delete(name);
      },
      listCheckpoints: async (name: string) => checkpoints.get(name) ?? [],
      checkpoint: async (name: string, id: string) => { checkpoints.set(name, [...checkpoints.get(name) ?? [], { id }]); },
      stopSprite: async (name: string) => { const entry = entries.get(name); if (entry) entry.status = "cold"; },
      exec: async () => { throw new Error("The simulator does not run guest commands."); },
      openExec: async () => { throw new Error("The simulator does not run guest commands."); },
    } as unknown as SpritesApi;

    const markDeleted = ledger.markDeleted.bind(ledger);
    ledger.markDeleted = name => {
      const memberId = lossy.get(name);
      if (memberId && snapshots.at(-1)?.members.find(member => member.memberId === memberId)?.savedWork?.state !== "lost")
        fail("loss: the ledger deleted " + name + " before a snapshot held the loss of " + memberId);
      markDeleted(name);
    };

    const work = new SpriteMemberWork({ api, ledger, ownerLabel }, undefined, undefined, undefined, host as unknown as Kernel);
    const sweep = new SpriteSweep(config, ledger, api, ownerLabel, Date.now, () => false, (name, missing) => work.reconcile(name, missing));
    const savedWork = (snapshot: TeamRun, member: TeamMember) =>
      JSON.stringify(snapshot.members.find(item => item.memberId === member.memberId)?.savedWork ?? null);
    const check = () => assert.ok(!violation, violation);

    if (mutation === "loss") ledger.markDeleted(names.get(named.missing[0]!)!);
    if (command) {
      commands.set(run.id, controller);
      active = true;
    }
    const collecting = work.collect(stored, blocked).catch(() => undefined);
    const waitUntil = Date.now() + 5000;
    while (!entered && Date.now() < waitUntil) await sleep(10);
    assert.ok(entered, "setup: the blocked collect never reached its lookup");

    const first = sweep.sweep();
    try {
      const retired = () => retiredNames.every(name => !entries.has(name) && ledger.get(name)?.state === "deleted");
      const until = Date.now() + 3000;
      while (!retired() && Date.now() < until) await sleep(10);
      if (!retired()) fail("deletion: a due retired Sprite was still present while one collect blocked the sweep");
    } finally {
      release();
      await collecting;
      await first;
    }

    if (command) {
      if (controller.signal.aborted) fail("command: the active command was aborted");
      for (const member of guarded) {
        if (ledger.get(names.get(member)!)?.state !== "live") fail("command: " + member.memberId + " left the live state while a command was active");
        for (const snapshot of snapshots)
          if (savedWork(snapshot, member) !== savedWork(snapshots[0]!, member)) fail("command: a snapshot changed the saved work of " + member.memberId + " while a command was active");
      }
      check();
      await host.enqueue(run.id, () => { commands.delete(run.id); active = false; });
    }
    await sweep.sweep();

    for (const entry of blocks) {
      if (!entry.inside || entry.active) fail("command: a block call ran " + (entry.inside ? "while a command was active" : "outside the run queue"));
    }
    if (blocks.length === 0) fail("command: no block call followed the command");
    const last = snapshots.at(-1)!;
    for (const member of guarded) {
      const name = names.get(member)!;
      const saved = last.members.find(item => item.memberId === member.memberId);
      if (saved?.savedWork?.state !== "lost") fail("loss: " + member.memberId + " has no saved loss in the last snapshot");
      const events = last.events.filter(event => event.text.includes(LOST) && event.text.includes(member.memberId)).length;
      if (events !== 1) fail("loss: " + member.memberId + " has " + events + " loss events, expected 1");
      if (ledger.get(name)?.state !== "deleted") fail("loss: the ledger state of " + member.memberId + " is " + ledger.get(name)?.state + ", expected deleted");
    }
    for (const member of named.collected)
      if (ledger.get(names.get(member)!)?.state !== "retiring") fail("loss: collected member " + member.memberId + " is not retiring");
    for (const member of [...named.running, blocked])
      if (ledger.get(names.get(member)!)?.state !== "live") fail("loss: member " + member.memberId + " left the live state");
    check();
  } finally {
    release();
  }
}
