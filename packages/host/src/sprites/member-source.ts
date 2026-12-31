import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { appendRunEvent } from "../run-events.js";
import { captureSpriteSeed, teamCommand, teamGitArgs, teamGitEnvironment, teamHead } from "../team-workspace.js";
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

async function* git(cwd: string, args: string[], prefix?: TeamCommand, input?: string): AsyncGenerator<Buffer> {
  const command = teamGitArgs(cwd, args);
  const child = spawn(prefix?.command ?? "git", prefix ? [...prefix.args, "git", ...command] : command, {
    cwd, env: teamGitEnvironment(), stdio: ["pipe", "pipe", "ignore"], timeout: 600_000,
  });
  const closed = once(child, "close").catch(() => [1]);
  child.stdin.on("error", () => child.kill());
  child.stdin.end(input);
  try {
    yield* child.stdout;
    if ((await closed)[0] !== 0) throw new Error("Sprite repository input unavailable");
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

export async function* commitBundle(cwd: string, commit: string, prefix?: TeamCommand, ancestor?: string) {
  const base = commitId.parse(commit);
  const prior = ancestor && commitId.parse(ancestor);
  const prerequisite = prior ? `-${prior} golden\n` : "";
  yield Buffer.from(`# v2 git bundle\n${prerequisite}${base} HEAD\n\n`);
  yield* git(cwd, ["pack-objects", "--stdout", "--revs"], prefix, base + "\n" + (prior ? `^${prior}\n` : ""));
}

async function isAncestor(cwd: string, ancestor: string, commit: string, prefix?: TeamCommand) {
  const args = teamGitArgs(cwd, ["merge-base", "--is-ancestor", commitId.parse(ancestor), commitId.parse(commit)]);
  const result = await teamCommand({ command: "git", args }, cwd, undefined, 30_000, prefix);
  if (!result.interrupted && !result.leftover && [0, 1, 128].includes(result.exitCode ?? -1)) return result.exitCode === 0;
  throw new Error("Cannot verify Sprite image ancestry");
}

const defaultInputs = [
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "requirements.txt",
  "poetry.lock", "uv.lock", "go.sum", "Cargo.lock",
];

async function setupDigest(cwd: string, commit: string, prefix: TeamCommand | undefined, inputs = defaultInputs) {
  const paths = new Set(inputs);
  const entries: string[][] = [];
  if (paths.size) {
    const chunks = [];
    for await (const bytes of git(cwd, ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commitId.parse(commit), "--", ...paths], prefix))
      chunks.push(bytes);
    for (const entry of Buffer.concat(chunks).toString().split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      const [mode, type, id] = entry.slice(0, tab).split(" ");
      const path = entry.slice(tab + 1);
      if (!paths.has(path) || type !== "blob" || !["100644", "100755"].includes(mode))
        throw new Error("Sprite setup inputs must be tracked regular files");
      const hash = createHash("sha256");
      for await (const bytes of git(cwd, ["cat-file", "blob", commitId.parse(id)], prefix)) hash.update(bytes);
      entries.push([path, mode, hash.digest("hex")]);
    }
  }
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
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

export function memberSources(host: Pick<LauncherHost, "records" | "save" | "assertRunPath" | "prefixFor">): Required<Pick<LaunchOptions, "onReserved" | "openSeed" | "onLockdownFailure">> {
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
    onLockdownFailure(owner, name) {
      const stored = host.records.get(owner.runId);
      if (!stored?.run.members.some(item => item.memberId === owner.memberId && item.sprite?.name === name)) return;
      const text = `The host retired the Sprite for member ${owner.memberId} because lockdown failed during launch.`;
      if (!stored.run.events.some(event => event.text === text)) appendRunEvent(stored.run, text);
      host.save(stored);
    },
    async onReserved(owner, name) {
      const { stored, sprite } = resolve(owner);
      if (sprite.name && sprite.name !== name) throw new Error("Conflicting Sprite reservation");
      sprite.name = name;
      host.save(stored);
    },
    async openSeed({ owner, goldenCommit, baseCommit, snapshot }) {
      const { stored, member, sprite } = resolve(owner);
      if ((sprite.seed?.head ?? member.baseCommit) !== baseCommit || snapshot !== undefined && snapshot !== sprite.seed?.tree)
        throw new Error("Sprite seed mismatch");
      const prefix = host.prefixFor(stored.run);
      if (snapshot === undefined && await teamHead(member.cwd, prefix) !== baseCommit)
        throw new Error("The Sprite bundle source changed");
      if (snapshot !== undefined) return Readable.from(snapshotBundle(member.cwd, baseCommit, snapshot, prefix));
      const thin = await isAncestor(member.cwd, goldenCommit, baseCommit, prefix);
      return Readable.from(commitBundle(member.cwd, baseCommit, prefix, thin ? goldenCommit : undefined));
    },
  };
}

type ImageHost = Pick<SpritesService, "config" | "ledger" | "golden">;
type CheckPath = (cwd: string) => void;

export async function goldenImage(
  sprites: ImageHost, projectId: string, source: Pick<TeamMember, "baseCommit" | "cwd">, check: CheckPath,
  prefix?: TeamCommand, setup?: TeamCommand, signal?: AbortSignal,
) {
  if (!sprites.config.golden) throw new Error("Configure the Sprite golden toolchain before launching members");
  const { baseCommit: commit, cwd } = source;
  const digest = setup && await setupDigest(cwd, commit, prefix, sprites.config.members?.setupInputs);
  return sprites.golden.ensure({ projectId, commit, setup, setupDigest: digest }, {
    isAncestor(ancestor: string) {
      check(cwd);
      return isAncestor(cwd, ancestor, commit, prefix);
    },
    openBundle() {
      check(cwd);
      return Readable.from(commitBundle(cwd, commit, prefix));
    },
  }, signal);
}

interface Build {
  waiting: Map<string, WeakRef<TeamMember>>;
  result?: GoldenResult;
  error?: Error;
}

export class MemberImages {
  private readonly builds = new Map<string, Build>();

  constructor(private readonly build = goldenImage) {}

  private queued(build: Build) {
    for (const [id, ref] of build.waiting) {
      const member = ref.deref();
      if (member?.status !== "queued" || member.sessionId !== id || !member.sprite || member.sprite.name) build.waiting.delete(id);
    }
    return build.waiting.size > 0;
  }

  held(name: string) {
    for (const build of this.builds.values()) {
      if (build.result?.status === "ready" && build.result.name === name && this.queued(build)) return true;
    }
    return false;
  }

  image(sprites: ImageHost, run: TeamRun, member: TeamMember, check: CheckPath, prefix?: TeamCommand, setup?: TeamCommand): GoldenResult | undefined {
    check(member.cwd);
    const key = JSON.stringify([run.projectId, member.baseCommit, setup?.command, setup?.args,
      setup && sprites.config.members?.setupInputs, sprites.config.golden]);
    const cached = this.builds.get(key);
    if (cached) {
      if (cached.error) {
        this.builds.delete(key);
        throw cached.error;
      }
      if (!cached.result) {
        cached.waiting.set(member.sessionId, new WeakRef(member));
        return;
      }
      if (cached.result.status === "held") {
        this.builds.delete(key);
        return cached.result;
      }
      const record = sprites.ledger.get(cached.result.name);
      if (record?.state === "live" && (this.queued(cached) || !record.golden?.superseded)) {
        cached.waiting.set(member.sessionId, new WeakRef(member));
        return cached.result;
      }
      this.builds.delete(key);
    }
    for (const [id, entry] of this.builds) {
      if (this.builds.size < 128) break;
      if (entry.error || entry.result && !this.queued(entry)) this.builds.delete(id);
    }
    const build: Build = { waiting: new Map([[member.sessionId, new WeakRef(member)]]) };
    this.builds.set(key, build);
    void this.build(sprites, run.projectId, member, check, prefix, setup).then(result => { build.result = result; }, error => {
      build.error = error instanceof GoldenBuildError || (error instanceof Error && error.message.startsWith("Configure the Sprite"))
        ? error : new Error("Cannot prepare the Sprite golden from the installed runtime and project");
    });
  }
}

export type SpriteWorkerPlan = Pick<SpritePlan, "profile" | "provider" | "codeMode" | "hooks" | "headless" | "context" | "prompt" | "authorityStamp" | "provenance">;

export class MemberPlans {
  constructor(private readonly stateDir: string, private readonly key: Buffer) {}

  private file(owner: LaunchOwner) {
    return join(this.stateDir, "sprite-launches", launchId(owner) + ".plan");
  }

  save(owner: LaunchOwner, sessionId: string, plan: SpriteWorkerPlan) {
    const { profile, provider, codeMode, hooks, headless, context, prompt, authorityStamp, provenance } = plan;
    writeSealed(this.file(owner), this.key, "sprite-plan:" + launchId(owner) + ":" + sessionId,
      {
        version: 1,
        profile,
        provider,
        codeMode,
        hooks,
        headless,
        context,
        prompt,
        ...(authorityStamp ? { authorityStamp } : {}),
        ...(provenance ? { provenance } : {}),
      });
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
