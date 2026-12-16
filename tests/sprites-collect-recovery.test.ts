import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { memberSeed } from "../packages/host/src/sprites/member-source.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import type { TeamCommand, TeamMember } from "../packages/host/src/team-types.js";
import { commandScope, TeamError } from "../packages/host/src/team-workspace.js";
import type { Stored } from "../packages/host/src/teams.js";
import { commit, git, setup } from "./fixtures/sprite-collect.js";
import { queuedHost, until } from "./fixtures/sprite-queued-host.js";

type Fixture = ReturnType<typeof setup>;

function reopen({ f, run, sprites, reopen }: Fixture, prefix?: TeamCommand) {
  const read = () => f.readRecord<Stored>("team", run.id);
  const stored = read(), member = stored.run.members[0]!;
  const host = {
    records: new Map([[run.id, stored]]), closed: false, commands: new Map<string, AbortController>(),
    save: (value: Stored) => f.writeRecord("team", run.id, value),
    async enqueue<T>(_id: string, task: () => T | Promise<T>) { return task(); },
    block: (_stored: Stored, error: unknown) => { throw error; },
  };
  const work = new SpriteMemberWork({ ...sprites, ledger: reopen() }, () => prefix, undefined, undefined, host);
  return { host, work, member, stored, read, collect: (signal?: AbortSignal) => work.collect(stored, member, signal) };
}

function changeGuest(s: Fixture, value: string) {
  writeFileSync(join(s.guest, "tracked"), value);
  const head = commit(s.guest);
  writeFileSync(join(s.guest, "pending"), value);
  git(s.guest, "add", "pending");
  return { head, tree: git(s.guest, "write-tree") };
}

function assertMirror(s: Fixture, expected: { head: string; tree: string }) {
  const { cwd } = s.member;
  assert.equal(git(cwd, "rev-parse", "HEAD"), expected.head);
  assert.equal(git(cwd, "write-tree"), expected.tree);
  assert.equal(git(cwd, "diff", "--name-only"), "");
  assert.equal(git(cwd, "ls-files", "--others", "--exclude-standard"), "");
}

for (const [index, step] of ["read-tree", "update-ref", "read-tree -u"].entries()) {
  test("cancelling the last reader during " + step + " leaves a complete, retryable Sprite apply", async t => {
    const s = setup(t);
    const target = changeGuest(s, "new work");
    s.f.writeTeam();
    const session = reopen(s);
    const reader = new AbortController();
    let commands = 0;
    const transfer = commandScope.run({
      starting: () => undefined,
      started: () => {
        if (!session.member.sprite?.applying || commands++ !== index) return;
        reader.abort();
      },
    }, () => session.collect(reader.signal));
    await assert.rejects(transfer, { name: "AbortError" });
    await session.work.drain();
    assert.equal(commands, index + 1);
    assertMirror(s, target);
    const saved = session.read().run.members[0]!.sprite!;
    assert.deepEqual(saved.applied, target);
    assert.equal(saved.applying, undefined);
    await reopen(s).collect();
    assert.equal(s.counts.bundles, 1);
  });
}

test("shutdown or failure to persist the apply marker prevents the first mutation", async t => {
  for (const fault of ["closed", "save"]) {
    const s = setup(t);
    const target = changeGuest(s, fault);
    s.f.writeTeam();
    const previous = { head: s.base, tree: git(s.member.cwd, "write-tree") };
    const session = reopen(s);
    const write = session.host.save;
    session.host.save = value => {
      if (fault === "save") throw new Error("could not save");
      write(value);
      session.host.closed = true;
    };
    await assert.rejects(session.collect(), { code: "sprite-unavailable" });
    assertMirror(s, previous);
    if (fault === "save") assert.equal(session.member.sprite?.applying, undefined);
    assert.deepEqual(session.read().run.members[0]!.sprite?.applying, fault === "closed" ? target : undefined);
    await reopen(s).collect();
    assertMirror(s, target);
  }
});

test("after an apply succeeds and its receipt fails to save, restart accepts both marked and legacy host copies", async t => {
  const s = setup(t);
  s.f.writeTeam();
  const session = reopen(s);
  const first = changeGuest(s, "first");
  await session.collect();
  const legacy = session.read();
  const next = changeGuest(s, "second");
  const write = session.host.save;
  session.host.save = value => {
    if (value.run.members[0]!.sprite?.applied?.tree === next.tree) throw new Error("save interrupted");
    write(value);
  };
  await assert.rejects(session.collect(), { code: "sprite-unavailable" });
  assertMirror(s, next);
  const interrupted = session.read().run.members[0]!.sprite!;
  assert.deepEqual(interrupted.applied, first);
  assert.deepEqual(interrupted.applying, next);
  for (const old of [false, true]) {
    if (old) s.f.writeRecord("team", s.run.id, legacy);
    const restart = reopen(s);
    await restart.collect();
    const saved = restart.read().run.members[0]!.sprite!;
    assert.deepEqual(saved.applied, next);
    assert.equal(saved.applying, undefined);
    assertMirror(s, next);
  }
});

test("seeded Sprite restart completes a moved HEAD only with a durable marker and the previous index", async t => {
  const seed = Number(process.env.SPRITE_APPLY_SEED ?? 573) >>> 0;
  t.diagnostic("SPRITE_APPLY_SEED=" + seed);
  const stopBeforeCheckout = { command: "/bin/sh", args: ["-eu", "-c",
    'case " $* " in *" read-tree --reset -u "*) exit 1;; esac; exec "$@"', "interrupt"] };
  const simulate = async (mutation?: "marker" | "drift") => {
    let rng = seed;
    const random = () => rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const s = setup(t);
    s.f.writeTeam();
    const order = random() % 2 ? [true, false] : [false, true];
    let previous = git(s.member.cwd, "write-tree");
    for (const advance of order) {
      const target = changeGuest(s, String(random()));
      const session = reopen(s, stopBeforeCheckout);
      await assert.rejects(session.collect(), { code: "workspace-operation-failed" });
      assertMirror(s, { head: target.head, tree: previous });
      const interrupted = session.read();
      assert.deepEqual(interrupted.run.members[0]!.sprite?.applying, target);
      if (mutation === "marker") {
        delete interrupted.run.members[0]!.sprite!.applying;
        s.f.writeRecord("team", s.run.id, interrupted);
      }
      const expected = advance ? changeGuest(s, String(random())) : target;
      const path = join(s.member.cwd, "tracked");
      writeFileSync(path, "unrelated");
      git(s.member.cwd, "add", "tracked");
      const drift = git(s.member.cwd, "write-tree");
      if (mutation === "drift") interrupted.run.members[0]!.sprite!.applying!.tree = drift;
      s.f.writeRecord("team", s.run.id, interrupted);
      await assert.rejects(reopen(s).collect(), { code: "sprite-workspace-changed" }, "drift must be preserved");
      assert.equal(readFileSync(path, "utf8"), "unrelated");
      git(s.member.cwd, "read-tree", "--reset", "-u", previous);
      const restored = reopen(s);
      await assert.doesNotReject(restored.collect(), "marker must explain moved HEAD");
      assertMirror(s, expected);
      const saved = restored.read().run.members[0]!.sprite!;
      assert.deepEqual(saved.applied, expected);
      assert.equal(saved.applying, undefined);
      previous = expected.tree;
    }
  };
  await simulate();
  for (const mutation of ["marker", "drift"] as const) await assert.rejects(simulate(mutation), new RegExp(mutation + " must"));
});

test("a shared transfer deadline rejects every reader with sprite-unavailable", async t => {
  const s = setup(t);
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 360_000 ? deadline.signal : timeout(ms));
  s.api.getSprite = async () => {
    deadline.abort(new DOMException("deadline", "TimeoutError"));
    return undefined;
  };
  const caller = new AbortController();
  await Promise.all([undefined, caller.signal].map(signal => assert.rejects(s.work.collect(s, s.member, signal),
    (error: unknown) => error instanceof TeamError && error.code === "sprite-unavailable")));
  assert.equal(caller.signal.aborted, false);
  assert.equal(s.ledger.get(s.name)?.state, "live");
});

async function collectAndReplace(s: Fixture) {
  const { work, member } = s;
  await work.collect(s, member);
  const snapshot = member.sprite!.applied!;
  assert.equal(snapshot.tree, git(s.guest, "rev-parse", "refs/infinite/collect^{tree}"));
  member.status = "stopped";
  await work.collect(s, member);
  assert.deepEqual(member.sprite!.collected, snapshot);
  assert.equal(s.counts.bundles, 1);
  const { cwd, scratch } = member.sprite!;
  const replacement: TeamMember = { ...member, sprite: { cwd, scratch } };
  const seed = await memberSeed(replacement, undefined, member.sprite);
  assert.deepEqual(seed, { baseCommit: snapshot.head, changes: { ref: "refs/infinite/collect", snapshot: snapshot.tree } });
  assert.equal(git(member.cwd, "rev-parse", "refs/infinite/collect^{tree}"), snapshot.tree);
}

test("a clean uncommitted embedded repository survives a second collect and replacement seed", async t => {
  const s = setup(t);
  const nested = join(s.guest, "dependency");
  mkdirSync(nested);
  git(nested, "init", "-q");
  writeFileSync(join(nested, "module"), "clean");
  const head = commit(nested);
  await collectAndReplace(s);
  assert.match(git(s.member.cwd, "ls-files", "--stage", "dependency"), new RegExp("^160000 " + head + " "));
});

test("host global excludes cannot hide guest work or later host drift", async t => {
  const s = setup(t);
  const original = process.env.XDG_CONFIG_HOME;
  const config = join(s.f.config.stateDir, "config");
  mkdirSync(join(config, "git"), { recursive: true });
  writeFileSync(join(config, "git", "ignore"), "*.local\n");
  process.env.XDG_CONFIG_HOME = config;
  t.after(() => {
    if (original === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = original;
  });
  writeFileSync(join(s.guest, "included.local"), "guest");
  assert.equal(git(s.guest, "check-ignore", "included.local"), "included.local");
  await collectAndReplace(s);
  assert.equal(readFileSync(join(s.member.cwd, "included.local"), "utf8"), "guest");
  writeFileSync(join(s.member.cwd, "owner.local"), "owner");
  await assert.rejects(s.work.collect(s, s.member), { code: "sprite-snapshot-changed" });
  s.member.status = "running";
  await assert.rejects(s.work.collect(s, s.member), { code: "sprite-workspace-changed" });
  assert.equal(readFileSync(join(s.member.cwd, "owner.local"), "utf8"), "owner");
  await memberSeed(s.member);
  assert.equal(git(s.member.cwd, "show", ":owner.local"), "owner");
});

function queuedWork(s: Fixture) {
  const stored = s.f.readRecord<Stored>("team", s.run.id);
  const q = queuedHost(stored, { write: value => s.f.writeRecord("team", s.run.id, value) });
  const work = new SpriteMemberWork({ ...s.sprites, ledger: s.reopen() }, undefined, undefined, undefined, q.host);
  return { ...q, work, stored, member: () => stored.run.members[0]! };
}

test("a missing Sprite reconcile queued behind a starting command saves no loss until an idle retry on the run queue", async t => {
  const s = setup(t);
  s.faults.missing = true;
  s.f.writeTeam();
  const q = queuedWork(s);
  const controller = new AbortController();
  const release = q.hold(s.run.id);
  const pending = q.work.reconcile(s.name, true);
  await until(() => q.requests.length > 0, "the reconcile never asked for a queue");
  await release(() => q.commands.set(s.run.id, controller));
  await pending;
  assert.equal(controller.signal.aborted, false);
  assert.equal(q.saves.length, 0);
  assert.equal(q.member().savedWork, undefined);
  assert.equal(s.reopen().get(s.name)?.state, "live");
  await q.run(s.run.id, () => q.commands.delete(s.run.id));
  await q.work.reconcile(s.name, true);
  assert.deepEqual(q.saves.map(save => [save.queue, save.block]), [[s.run.id, true]]);
  assert.equal(q.member().savedWork?.state, "lost");
  assert.equal(q.stored.run.events.filter(event => event.text.includes("lost its uncollected work")).length, 1);
  assert.equal(s.reopen().get(s.name)?.state, "deleted");
});

test("a lost member whose Sprite vanishes before retirement blocks the run only on an idle retry inside the run queue", async t => {
  const s = setup(t);
  s.member.status = "stopped";
  s.member.savedWork = { revision: s.member.revision, state: "lost", at: new Date().toISOString(), reason: "missing" };
  s.faults.missing = true;
  s.f.writeTeam();
  const q = queuedWork(s);
  const controller = new AbortController();
  const release = q.hold(s.run.id);
  const pending = q.work.reconcile(s.name, false);
  await until(() => q.requests.length > 0, "the reconcile never asked for a queue");
  await release(() => q.commands.set(s.run.id, controller));
  await pending;
  assert.equal(controller.signal.aborted, false);
  assert.equal(q.saves.length, 0);
  assert.equal(s.reopen().get(s.name)?.state, "live");
  await q.run(s.run.id, () => q.commands.delete(s.run.id));
  await q.work.reconcile(s.name, false);
  assert.deepEqual(q.saves.map(save => [save.queue, save.block]), [[s.run.id, true]]);
  assert.equal(q.stored.run.status, "blocked");
  assert.equal(s.reopen().get(s.name)?.state, "deleted");
});

test("retiring a member whose Sprite is gone deletes its ledger record and records only uncollected work as lost", async t => {
  for (const discard of [true, false]) {
    const s = setup(t);
    s.member.status = "stopped";
    if (!discard) await s.work.collect(s, s.member);
    s.faults.missing = true;
    s.f.writeTeam();
    const q = queuedWork(s);
    await q.run(s.run.id, () => q.work.retire(q.stored, q.member(), discard));
    assert.equal(q.member().savedWork?.state, discard ? "lost" : undefined);
    assert.deepEqual(q.saves.map(save => [save.queue, save.block]), [[s.run.id, discard]]);
    assert.equal(q.stored.run.events.filter(event => event.text.includes("lost its uncollected work")).length, discard ? 1 : 0);
    assert.equal(s.reopen().get(s.name)?.state, "deleted");
  }
});
