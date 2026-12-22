import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { Manager } from "../../packages/host/src/manager.js";
import { SpriteChecks } from "../../packages/host/src/sprites/check-run.js";
import { SpriteLaunches, type LaunchOptions } from "../../packages/host/src/sprites/launch-operation.js";
import { SpriteLaunchStore } from "../../packages/host/src/sprites/launch-store.js";
import { MemberImages, MemberPlans } from "../../packages/host/src/sprites/member-source.js";
import { SPRITE_SCRATCH } from "../../packages/host/src/sprites/member-types.js";
import type { SpritesService } from "../../packages/host/src/sprites/service.js";
import type { TeamMember } from "../../packages/host/src/team-types.js";
import { fixture } from "../sprite-launch-fake.js";
import { git } from "../team-fixture.js";
import type { schedulerFixture } from "./team-scheduler.js";

export async function searchSprites(t: TestContext, f: ReturnType<typeof schedulerFixture>) {
  const fake = await fixture(t);
  await fake.host.gate.refresh();
  fake.config.members = { projects: [f.run.projectId], roles: ["implementer"] };
  fake.config.connectors.claude = "claude-test";
  f.config.sprites = fake.config;
  const host = { ...fake.host, golden: fake.golden, config: fake.config };
  const options: LaunchOptions = {};
  const sprites = {
    ...host, checks: new SpriteChecks(host), images: new MemberImages(), plans: new MemberPlans(fake.dir, fake.key),
    operations: new SpriteLaunches(host, new SpriteLaunchStore(fake.dir, fake.key), options),
    bindMembers(sources: LaunchOptions) { Object.assign(options, sources); },
  } as unknown as SpritesService;
  t.after(() => sprites.operations.close());
  const slots = new Manager(f.config, f.key);
  Object.assign(f.manager, { projectContexts: slots.projectContexts, withSpriteSlot: slots.withSpriteSlot.bind(slots) });

  const checkout = (name: string) => join(fake.dir, name);
  const forks: string[] = [];
  fake.state.onFork = name => {
    const record = host.ledger.get(name)!;
    cpSync(checkout(record.source!), checkout(name), { recursive: true });
    if (record.owner.kind === "check") forks.push(name);
  };

  // Run the production seed and collection commands against each simulated guest's repository.
  const exec = fake.api.exec.bind(fake.api), openExec = fake.api.openExec.bind(fake.api);
  fake.api.exec = async (name, request) => {
    const { argv, stdin } = request;
    const scratch = argv[0] === "/usr/bin/python3" && argv.includes(SPRITE_SCRATCH);
    if (argv[0] !== "flock" && argv[0] !== "/usr/bin/env" && !scratch) return exec(name, request);
    const cwd = checkout(name);
    if (!existsSync(cwd)) git(fake.dir, "init", "-q", cwd);
    const tmp = join(cwd, ".git", "scratch");
    if (scratch) mkdirSync(tmp, { recursive: true });
    const input = stdin instanceof Readable ? await buffer(stdin) : stdin;
    const args = argv.slice(1).map(arg => arg === SPRITE_SCRATCH ? tmp : arg);
    const result = spawnSync(argv[0], args, { cwd, input, encoding: "utf8", timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { exitStatus: result.status!, stdout: result.stdout, stderr: result.stderr, truncated: false };
  };
  fake.api.openExec = async (name, request) => {
    const [program, ...args] = request.argv;
    if (program !== "/usr/bin/env" || !args.includes("bundle")) return openExec(name, request);
    const child = spawn(program, args, { cwd: checkout(name), timeout: 15_000 });
    const exit = new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", status => resolve(status ?? -1));
    });
    return { sessionId: "collect", stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exit,
      end() { child.stdin.end(); }, async kill() { child.kill("SIGKILL"); } };
  };

  const output = randomUUID();
  fake.state.streamExit = ({ argv }) => {
    if (argv[1] !== "gate.cjs") return 0;
    assert.deepEqual(argv, ["node", "gate.cjs"]);
    const active = forks.filter(name => fake.sprites.has(name));
    assert.equal(active.length, 1);
    const cwd = checkout(active[0]!);
    const env = { ...process.env, GATE_LOG: join(cwd, ".git", "executions") };
    const result = spawnSync(process.execPath, ["gate.cjs"], { cwd, env, timeout: 15_000 });
    assert.ifError(result.error);
    assert.ok(result.status === 0 || result.status === 1, result.stderr.toString());
    return result.status;
  };
  fake.state.streamOutput = ({ argv }) => argv[1] === "gate.cjs" ? { stderr: output } : {};

  function workspace(member: TeamMember) {
    if (member.provider === "claude") {
      assert.ok(member.sprite?.name, "The Claude worker must edit the guest checkout.");
      return checkout(member.sprite.name);
    }
    assert.equal(member.sprite, undefined);
    return member.cwd;
  }
  function verify(commits: unknown[], receipts: (string | undefined)[]) {
    assert.equal(new Set(forks).size, 3);
    assert.deepEqual(forks.map(name => readFileSync(join(checkout(name), ".git", "executions"), "utf8").trim()), commits);
    assert.deepEqual(forks.map(name => {
      const { owner } = host.ledger.get(name)!;
      assert.equal(owner.kind, "check");
      return owner.checkId;
    }), receipts);
    for (const name of forks) {
      assert.deepEqual([host.ledger.get(name)?.state, fake.sprites.has(name)], ["deleted", false]);
    }
  }
  return { sprites, output, workspace, verify };
}
