import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SpriteLaunches } from "../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../packages/host/src/sprites/launch-store.js";
import { MemberImages, memberSources } from "../packages/host/src/sprites/member-source.js";
import { SpriteSweep } from "../packages/host/src/sprites/sweep.js";
import type { TeamCommand, TeamMember } from "../packages/host/src/team-types.js";
import type { Stored } from "../packages/host/src/teams.js";
import { assertTeamPath } from "../packages/host/src/team-workspace.js";
import { commit, git, setup } from "./fixtures/sprite-collect.js";
import { fixture, request } from "./sprite-launch-fake.js";

const install = { command: "make", args: ["dependencies"] };

async function project(t: TestContext) {
  const { run, member, base, f } = setup(t);
  member.status = "queued";
  delete member.sprite!.name;
  const fake = await fixture(t);
  const { config, host, golden, dir } = fake;
  await host.gate.refresh();
  const service = { ...host, config, golden };
  const images = new MemberImages();
  const prefix = { command: "/bin/sh", args: ["-ec", 'echo "$@" >> "$0"; exec "$@"', join(dir, "queries")] };
  const check = (path: string) => assertTeamPath(join(run.workspace, ".."), path);
  const ready = async (target: TeamMember, command?: TeamCommand) => {
    for (let i = 0; i < 1000; i++) {
      const image = images.image(service, run, target, check, prefix, command);
      if (image) {
        assert.equal(image.status, "ready");
        return image;
      }
      await delay(10);
    }
    assert.fail("The image did not settle");
  };
  return { ...fake, run, member, base, f, service, images, prefix, check, ready };
}

for (const command of [undefined, install]) {
  test("a second integration wave reuses the golden and fetches only the missing history " + (command ? "with setup" : "without setup"), async t => {
    const { run, member, f, host, dir, key, commands, streams, calls, state, prefix, check, ready } = await project(t);
    const guest = join(dir, "guest");
    const script = join(member.cwd, "scripts/cloud-check/npm-shell.sh");
    const installed = join(dir, "tools/bin/sh");
    mkdirSync(dirname(script), { recursive: true });
    if (command) {
      writeFileSync(script, "original");
      member.baseCommit = run.headCommit = commit(member.cwd);
    }
    const base = member.baseCommit;
    mkdirSync(guest);
    git(guest, "init", "-q");
    state.execStdout = ({ argv: [file, ...args] }) => {
      if (args.at(-2) !== "npm-shell") return "";
      return execFileSync(file, [...args.slice(0, -1), installed], { cwd: guest, encoding: "utf8" });
    };
    state.streamExit = ({ argv: [file, ...args] }, bytes) => {
      if (file === "flock") execFileSync(file, args, { cwd: guest, input: bytes, stdio: "pipe" });
      return 0;
    };
    const first = await ready(member, command);
    assert.equal(git(guest, "rev-parse", "HEAD"), base);
    assert.equal(existsSync(installed), Boolean(command));
    const launch = async (target: TeamMember, source: string) => {
      f.writeTeam();
      const sources = memberSources({
        records: new Map([[run.id, f.readRecord<Stored>("team", run.id)]]),
        prefixFor: () => prefix, assertRunPath: (_, path) => check(path),
        save: stored => f.writeRecord("team", run.id, stored),
      });
      const input = request(source, target.memberId);
      input.owner.runId = run.id;
      input.seed.baseCommit = target.baseCommit;
      const result = await new SpriteLaunches(host, new SpriteLaunchStore(dir, key), sources).launch(input);
      assert.equal(result.status, "started");
      assert.equal(host.ledger.get(result.name)?.source, source);
    };
    await launch(member, first.name);
    writeFileSync(join(member.cwd, "tracked"), "integrated");
    if (command) unlinkSync(script);
    else {
      writeFileSync(script, "added");
      writeFileSync(join(member.cwd, "Cargo.lock"), "changed");
    }
    run.headCommit = commit(member.cwd);
    const next = { ...member, memberId: "next", sessionId: "second", baseCommit: run.headCommit };
    run.members.push(next);
    const second = await ready(next, command);
    assert.deepEqual(second, first);
    assert.equal(second.commit, base);
    await launch(next, second.name);
    assert.equal(existsSync(installed), !command);
    const bundles = streams.filter(({ command }) => command.argv[0] === "flock");
    assert.equal(bundles.length, 2);
    assert.ok(bundles[1].bytes.toString("ascii", 0, 160).startsWith(`# v2 git bundle\n-${base} golden\n${next.baseCommit} HEAD\n\nPACK`));
    assert.equal(git(guest, "rev-parse", "HEAD"), run.headCommit);
    assert.equal(readFileSync(join(guest, "tracked"), "utf8"), "integrated");
    assert.equal(calls.filter(call => call.url.endsWith("/checkpoint")).length, 1);
    assert.equal(commands.filter(cmd => cmd.argv[0] === "make").length, command ? 1 : 0);
    const queries = readFileSync(join(dir, "queries"), "utf8");
    assert.match(queries, /merge-base --is-ancestor/);
    assert.equal(queries.includes("ls-tree"), Boolean(command));
  });
}

test("tracked setup inputs at the assigned commit control reuse independently of checkout edits", async t => {
  const { member, config, ready, dir, host } = await project(t);
  const path = join(member.cwd, "package-lock.json");
  writeFileSync(path, "first");
  const first = commit(member.cwd);
  writeFileSync(path, "second");
  const second = commit(member.cwd);
  writeFileSync(path, "uncommitted");
  const image = await ready({ ...member, baseCommit: first }, install);
  const replacement = await ready({ ...member, baseCommit: second }, install);
  assert.notEqual(replacement.key, image.key);
  assert.equal(host.ledger.get(image.name)?.golden?.superseded, true);
  assert.match(readFileSync(join(dir, "queries"), "utf8"), /ls-tree .*package-lock.json .*npm-shrinkwrap.json .*pnpm-lock.yaml .*yarn.lock .*requirements.txt .*poetry.lock .*uv.lock .*go.sum .*Cargo.lock/);
  config.members = { projects: ["fixture"], roles: ["implementer"], setupInputs: ["deps/manifest", "missing"] };
  mkdirSync(join(member.cwd, "deps"));
  const manifest = join(member.cwd, "deps/manifest");
  writeFileSync(manifest, "v1");
  const custom = await ready({ ...member, baseCommit: commit(member.cwd) }, install);
  assert.notEqual(custom.key, replacement.key);
  config.members.setupInputs!.reverse();
  unlinkSync(path);
  assert.deepEqual(await ready({ ...member, baseCommit: commit(member.cwd) }, install), custom);
  writeFileSync(manifest, "v2");
  const changed = await ready({ ...member, baseCommit: commit(member.cwd) }, install);
  assert.notEqual(changed.key, custom.key);
  unlinkSync(manifest);
  assert.notEqual((await ready({ ...member, baseCommit: commit(member.cwd) }, install)).key, changed.key);
});

test("divergent lines reuse both images until the last queued member releases the superseded one", async t => {
  const { member, base, config, images, host, api, ready, sprites, calls } = await project(t);
  writeFileSync(join(member.cwd, "tracked"), "first branch");
  member.baseCommit = commit(member.cwd);
  const first = await ready(member);
  git(member.cwd, "checkout", "--detach", "-q", base);
  writeFileSync(join(member.cwd, "other"), "other branch");
  const next = { ...member, sessionId: "other", baseCommit: commit(member.cwd) };
  const second = await ready(next);
  assert.equal(second.key, first.key);
  assert.notEqual(second.name, first.name);
  assert.equal(second.commit, next.baseCommit);
  const sweep = new SpriteSweep(config, host.ledger, api, host.ownerLabel, Date.now, name => images.held(name));
  await sweep.sweep();
  assert.ok(sprites.has(first.name));
  assert.deepEqual(await ready(member), first);
  const advance = (target: TeamMember, id: string) => {
    git(target.cwd, "checkout", "--detach", "-q", target.baseCommit);
    writeFileSync(join(target.cwd, id), id);
    const successor = { ...target, memberId: id, sessionId: id, baseCommit: commit(target.cwd) };
    target.status = "stopped";
    return successor;
  };
  let left = member, right = next;
  for (const wave of [1, 2]) {
    left = advance(left, "left-" + wave);
    assert.deepEqual(await ready(left), first);
    assert.equal(host.ledger.get(first.name)?.golden?.superseded, true);
    assert.equal(host.ledger.get(second.name)?.golden?.superseded, false);
    right = advance(right, "right-" + wave);
    assert.deepEqual(await ready(right), second);
    await sweep.sweep();
    assert.ok(sprites.has(first.name));
  }
  git(right.cwd, "merge", "--no-edit", "-q", left.baseCommit);
  const merged = { ...right, memberId: "merged", sessionId: "merged", baseCommit: git(right.cwd, "rev-parse", "HEAD") };
  assert.deepEqual(await ready(merged), second);
  assert.equal(calls.filter(call => call.url.endsWith("/checkpoint")).length, 2);
  left.status = "stopped";
  await sweep.sweep();
  assert.ok(!sprites.has(first.name));
  assert.ok(sprites.has(second.name));
});

test("the golden refuses an unsafe run path before Git and rechecks it when opening the delayed bundle", async t => {
  const { images, service, run, member, prefix, dir, ready, streams, host } = await project(t);
  const refuse = () => { throw new Error("unsafe run path"); };
  assert.throws(() => images.image(service, run, member, refuse, prefix, install), /unsafe run path/);
  assert.equal(existsSync(join(dir, "queries")), false);
  let reads = 0;
  images.image(service, run, member, path => {
    assert.equal(path, member.cwd);
    if (++reads > 1) refuse();
  }, prefix);
  await assert.rejects(ready(member), /repository fetch/);
  assert.equal(reads, 2);
  assert.ok(streams.every(stream => stream.command.user === "root"));
  assert.equal(host.ledger.records().at(-1)?.state, "retiring");
});
