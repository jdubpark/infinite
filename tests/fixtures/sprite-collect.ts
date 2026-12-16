import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { SPRITE_WORK } from "../../packages/host/src/sprites/launch-spec.js";
import { SpriteLedger } from "../../packages/host/src/sprites/ledger.js";
import { SPRITE_SCRATCH } from "../../packages/host/src/sprites/member-types.js";
import { SpriteMemberWork } from "../../packages/host/src/sprites/member-work.js";
import type { SpriteCommand, SpritesApi } from "../../packages/host/src/sprites/types.js";
import { account } from "../sprite-launch-fake.js";
import { schedulerFixture } from "./team-scheduler.js";

export function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

export function commit(cwd: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "fixture");
  return git(cwd, "rev-parse", "HEAD");
}

export function setup(t: TestContext) {
  const f = schedulerFixture();
  t.after(() => f.close());
  const run = f.run, member = run.members[0]!;
  const root = dirname(run.workspace), guest = join(root, "guest"), scratch = join(root, "temporary");
  mkdirSync(scratch);
  mkdirSync(join(root, "members"));
  writeFileSync(join(run.workspace, ".gitignore"), "ignored\n");
  writeFileSync(join(run.workspace, "tracked"), "original");
  writeFileSync(join(run.workspace, "remove"), "old");
  const base = commit(run.workspace);
  run.headCommit = run.baseCommit = member.baseCommit = base;
  member.cwd = join(root, "members", member.memberId);
  for (const path of [guest, member.cwd]) {
    git(root, "clone", "-q", "--no-local", "--", run.workspace, path);
    git(path, "checkout", "--detach", "-q", base);
  }
  mkdirSync(f.config.stateDir, { recursive: true });
  const reopen = () => new SpriteLedger(f.config.stateDir, f.key, "test-");
  const ledger = reopen();
  const source = ledger.begin({ kind: "golden", key: "fixture" }).name;
  ledger.activateGolden(source, {
    commit: base, user: account, checkpoint: "golden-fixture",
    identity: { projectId: run.projectId, runtimeDigest: "a".repeat(64), setupHash: "b".repeat(64), recipeVersion: 5 },
  });
  const { name } = ledger.begin({ kind: "team-member", runId: run.id, memberId: member.memberId });
  ledger.bindSource(name, source);
  ledger.markLive(name);
  member.sprite = { name, cwd: SPRITE_WORK, scratch: SPRITE_SCRATCH };
  const counts = { manifests: 0, bundles: 0, checkpoints: 0, stops: 0 };
  const faults = { missing: false, offline: false, manifest: "", loseCheckpointReply: false, stopUnavailable: false, corruptScratch: "", failLockdownAt: 0 };
  const checkpoints = new Set<string>();
  const cold = new Set<string>();
  const commands: SpriteCommand[] = [];
  let lockdowns = 0;
  const ownerLabel = "owner";
  const argv = (id: string, input: SpriteCommand) => {
    assert.ok(run.members.some(candidate => candidate.sprite?.name === id));
    commands.push(input);
    assert.ok(!cold.has(id));
    assert.equal(input.user, "agent");
    assert.equal(input.cwd, SPRITE_WORK);
    return input.argv.map(arg => arg === SPRITE_SCRATCH ? scratch : arg);
  };
  const api: Pick<SpritesApi, "exec" | "openExec" | "getSprite" | "listCheckpoints" | "checkpoint" | "stopSprite"> = {
    async exec(id, input) {
      if (input.user === "root") {
        commands.push(input);
        cold.delete(id);
        assert.equal(input.cwd, "/");
        assert.deepEqual(input.argv, ["/usr/local/bin/node", "/opt/infinite/packages/host/dist/sprites/sandbox.js",
          String(account.uid), String(account.gid), "fork"]);
        return { exitStatus: ++lockdowns === faults.failLockdownAt ? 1 : 0, stdout: "", stderr: "", truncated: false };
      }
      const [program, ...args] = argv(id, input);
      if (faults.offline) throw new Error("unreachable");
      const files = args.includes(scratch);
      if (!files) counts.manifests++;
      const result = spawnSync(program, args, { cwd: guest, encoding: "utf8", timeout: 15000, maxBuffer: input.maxOutputBytes });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return { exitStatus: result.status!, stdout: (files ? faults.corruptScratch : faults.manifest) || result.stdout,
        stderr: result.stderr, truncated: false };
    },
    async openExec(id, input) {
      const [program, ...args] = argv(id, input);
      counts.bundles++;
      const child = spawn(program, args, { cwd: guest, timeout: 15000 });
      const exit = new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", status => resolve(status ?? -1));
      });
      return { sessionId: "collect", stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exit,
        end() { child.stdin.end(); }, async kill() { child.kill("SIGKILL"); } };
    },
    async getSprite(id) { return faults.missing ? undefined : { name: id, labels: [ownerLabel], status: cold.has(id) ? "cold" : "running" }; },
    async listCheckpoints() { return [...checkpoints].map(id => ({ id })); },
    async checkpoint(id, checkpoint) {
      assert.equal(id, name);
      counts.checkpoints++;
      assert.ok(!checkpoints.has(checkpoint));
      checkpoints.add(checkpoint);
      if (faults.loseCheckpointReply) throw new Error("reply lost");
    },
    async stopSprite(id, options) {
      assert.equal(id, name);
      assert.equal(options?.cold, true);
      if (faults.stopUnavailable) throw new Error("stop unavailable");
      cold.add(id);
      counts.stops++;
    },
  };
  const sprites = { api, ledger, ownerLabel, launches: { active: new Set<string>() }, bindMembers() {} };
  const work = new SpriteMemberWork(sprites);
  return { f, run, member, name, source, base, guest, scratch, api, sprites, work, ledger, reopen, counts, faults, commands };
}
