import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { captureSpriteSeed, teamGitArgs, teamGitEnvironment, teamHead } from "../team-workspace.js";
import type { TeamCommand, TeamMember, TeamRun } from "../team-types.js";
import type { LauncherHost } from "../team-launcher.js";
import type { GoldenResult } from "./golden.js";
import { GoldenBuildError } from "./golden-recipe.js";
import type { LaunchOptions } from "./launch-operation.js";
import { launchId, type LaunchOwner } from "./launch-store.js";
import { unseal, writeSealed } from "../vault.js";
import type { SpritePlan } from "./member-spec.js";
import type { SpriteMemberPlacement } from "./member-types.js";
import { collectRef, commitId, type SpriteSeed } from "./seed.js";
import type { SpritesService } from "./service.js";

const hostRoot = fileURLToPath(new URL("../../../../", import.meta.url));

async function* git(cwd: string, args: string[], prefix?: TeamCommand): AsyncGenerator<Buffer> {
  const command = teamGitArgs(cwd, args);
  const child = spawn(prefix?.command ?? "git", prefix ? [...prefix.args, "git", ...command] : command, {
    cwd, env: teamGitEnvironment(), stdio: ["ignore", "pipe", "ignore"], timeout: 600_000,
  });
  const closed = once(child, "close").catch(() => [1]);
  try {
    yield* child.stdout;
    if ((await closed)[0] !== 0) throw new Error("Sprite repository input unavailable");
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

async function* bundle(cwd: string, commit: string, prefix?: TeamCommand) {
  if (await teamHead(cwd, prefix) !== commitId.parse(commit)) throw new Error("The Sprite bundle source changed");
  yield* git(cwd, ["bundle", "create", "-", "HEAD"], prefix);
}

async function* snapshotBundle(cwd: string, head: string, tree: string, prefix?: TeamCommand) {
  let source = "";
  for await (const bytes of git(cwd, ["show", "-s", "--format=%P %T", collectRef], prefix)) source += bytes.toString("ascii");
  if (source.trim() !== head + " " + tree) throw new Error("The Sprite snapshot source changed");
  yield* git(cwd, ["bundle", "create", "--version=2", "-", commitId.parse(head) + ".." + collectRef], prefix);
}

export async function memberSeed(member: TeamMember, prefix?: TeamCommand, previous?: SpriteMemberPlacement): Promise<SpriteSeed> {
  if (!member.sprite) throw new Error("No Sprite placement for the replacement");
  const { head, tree, treeChanged } = await captureSpriteSeed(member.cwd, member.baseCommit, prefix, previous);
  member.sprite.seed = { head, tree };
  const seed: SpriteSeed = { baseCommit: head };
  if (treeChanged) seed.changes = { ref: collectRef, snapshot: tree };
  return seed;
}

export function memberSources(host: Pick<LauncherHost, "records" | "save" | "assertRunPath" | "prefixFor">): Required<Pick<LaunchOptions, "onReserved" | "openSeed">> {
  function resolve(owner: LaunchOwner) {
    const stored = host.records.get(owner.runId);
    const member = stored?.run.members.find(item => item.memberId === owner.memberId);
    if (!stored || !member?.sprite || member.runId !== owner.runId || stored.run.replay ||
        member.status !== "queued" || member.revision !== stored.run.revision || stored.halt)
      throw new Error("No matching queued Sprite member");
    host.assertRunPath(stored, member.cwd);
    return { stored, member, sprite: member.sprite };
  }
  return {
    async onReserved(owner, name) {
      const { stored, sprite } = resolve(owner);
      if (sprite.name && sprite.name !== name) throw new Error("Conflicting Sprite reservation");
      sprite.name = name;
      host.save(stored);
    },
    openSeed({ owner, baseCommit, snapshot }) {
      const { stored, member, sprite } = resolve(owner);
      if ((sprite.seed?.head ?? member.baseCommit) !== baseCommit || snapshot !== undefined && snapshot !== sprite.seed?.tree)
        throw new Error("Sprite seed mismatch");
      const prefix = host.prefixFor(stored.run);
      return Readable.from(snapshot === undefined ? bundle(member.cwd, baseCommit, prefix) :
        snapshotBundle(member.cwd, baseCommit, snapshot, prefix));
    },
  };
}

async function lockHash(cwd: string, commit: string, prefix?: TeamCommand) {
  const hash = createHash("sha256");
  for await (const bytes of git(cwd, ["show", commitId.parse(commit) + ":package-lock.json"], prefix)) hash.update(bytes);
  return hash.digest("hex");
}

async function prepare(sprites: SpritesService, member: TeamMember, prefix?: TeamCommand) {
  if (!sprites.config.golden) throw new Error("Configure the Sprite golden toolchain before launching members");
  const commit = commitId.parse(await teamHead(hostRoot));
  const projectLock = await lockHash(member.cwd, member.baseCommit, prefix);
  if (await lockHash(hostRoot, commit) !== projectLock)
    throw new Error("The project lockfile does not match the Infinite golden build");
  return sprites.golden.ensure({ commit, lockHash: projectLock }, () => Readable.from(bundle(hostRoot, commit)));
}

interface Build {
  result?: GoldenResult;
  error?: Error;
}

export class MemberImages {
  private readonly builds = new Map<string, Build>();

  constructor(private readonly build = prepare) {}

  image(sprites: SpritesService, run: TeamRun, member: TeamMember, prefix?: TeamCommand): GoldenResult | undefined {
    const key = JSON.stringify([run.projectId, member.baseCommit]);
    const cached = this.builds.get(key);
    if (cached) {
      if (cached.error) {
        this.builds.delete(key);
        throw cached.error;
      }
      if (!cached.result) return;
      if (cached.result.status === "held") {
        this.builds.delete(key);
        return cached.result;
      }
      const record = sprites.ledger.get(cached.result.name);
      if (record?.state === "live" && !record.golden?.superseded) return cached.result;
      this.builds.delete(key);
    }
    for (const [id, entry] of this.builds) {
      if (this.builds.size < 128) break;
      if (entry.result || entry.error) this.builds.delete(id);
    }
    const build: Build = {};
    this.builds.set(key, build);
    void this.build(sprites, member, prefix).then(result => { build.result = result; }, error => {
      build.error = error instanceof GoldenBuildError || (error instanceof Error && /^(Configure the Sprite|The project lockfile)/.test(error.message))
        ? error : new Error("Cannot prepare the Sprite golden from the host build and project lockfile");
    });
  }
}

export type SpriteWorkerPlan = Pick<SpritePlan, "profile" | "provider" | "codeMode" | "hooks" | "headless" | "context" | "prompt">;

export class MemberPlans {
  constructor(private readonly stateDir: string, private readonly key: Buffer) {}

  private file(owner: LaunchOwner) {
    return join(this.stateDir, "sprite-launches", launchId(owner) + ".plan");
  }

  save(owner: LaunchOwner, sessionId: string, plan: SpriteWorkerPlan) {
    const { profile, provider, codeMode, hooks, headless, context, prompt } = plan;
    writeSealed(this.file(owner), this.key, "sprite-plan:" + launchId(owner) + ":" + sessionId,
      { version: 1, profile, provider, codeMode, hooks, headless, context, prompt });
  }

  load(owner: LaunchOwner, sessionId: string): SpriteWorkerPlan {
    const plan = unseal<SpriteWorkerPlan & { version: number }>(this.key, "sprite-plan:" + launchId(owner) + ":" + sessionId, readFileSync(this.file(owner), "utf8"));
    if (plan.version !== 1) throw new Error("Unsupported Sprite worker plan");
    return plan;
  }

  remove(owner: LaunchOwner) {
    try { unlinkSync(this.file(owner)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Could not remove a Sprite worker plan"); }
  }
}
