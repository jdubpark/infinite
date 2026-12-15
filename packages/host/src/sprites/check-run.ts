import { createHash } from "node:crypto";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { StringDecoder } from "node:string_decoder";
import { Readable } from "node:stream";
import type { TeamCommand, TeamRun } from "../team-types.js";
import { TeamError } from "../team-workspace.js";
import { retrySprite, SpritesHttpError } from "./api.js";
import type { SpritesConfig } from "./config.js";
import { GoldenBuildError } from "./golden-recipe.js";
import { memberCommands, SpriteLockdownError, unlockFork } from "./guest-boot.js";
import { assertGuestPaths, checkCredentials } from "./guest-input.js";
import { forkMember, SpriteSetupError } from "./launch-guest.js";
import { SPRITE_HOME, SPRITE_PATH, SPRITE_SCRIPT_SHELL, SPRITE_WORK, type SpriteUser } from "./launch-spec.js";
import { commitBundle, goldenImage } from "./member-source.js";
import { fetchBundle, syncNpmShell } from "./seed.js";
import type { SpriteHost, SpritesService } from "./service.js";
import { assertSpriteOwner, SpriteOwnershipError } from "./sweep.js";
import { SpriteExecError, type SpriteExecSession } from "./types.js";

const TAIL_CHARACTERS = 65536;
const KILL_WAIT_MS = 10_000;
const INSPECT_TIMEOUT_MS = 60_000;

export function spriteChecksEnabled(
  config: Pick<SpritesConfig, "golden" | "members"> | undefined, run: Pick<TeamRun, "projectId" | "replay">,
): boolean {
  return Boolean(config?.golden) && !run.replay && Boolean(config?.members?.projects.includes(run.projectId));
}

export interface SpriteCheckCommandReceipt {
  command: TeamCommand;
  phase?: "setup";
  status: "passed" | "failed" | "interrupted";
  exitCode: number | null;
  outputDigest: string;
  outputBytes: number;
}

export interface SpriteCheckReceipt {
  id: string;
  runner: "sprite";
  sprite?: string;
  sourceCommit: string;
  golden?: { sprite: string; commit: string; checkpoint: string };
  toolchain: {
    nodeVersion: string; claudeVersion: string; agyVersion?: string; runtimeDigest?: string; recipeVersion?: number;
  };
  startedAt: string;
  finishedAt?: string;
  commands: SpriteCheckCommandReceipt[];
  outcome?: "passed" | "failed" | "timed-out" | "lost" | "unavailable" | "stopped";
  reason?: string;
  deleted?: boolean;
}

export interface SpriteCheckResult {
  status: "passed" | "failed" | "interrupted";
  exitCode: number | null;
  output: string;
  outcome?: "timed-out" | "lost" | "stopped";
  reason?: string;
}

export interface SpriteCheckOpen {
  checkId: string;
  runId: string;
  projectId: string;
  cwd: string;
  commit: string;
  commands: TeamCommand[];
  imageSetup?: TeamCommand;
  prefix?: TeamCommand;
  assertPath(cwd: string): void;
  signal: AbortSignal;
}

export interface SpriteCheckSession {
  readonly name: string;
  readonly receipt: SpriteCheckReceipt;
  run(
    entry: { command: TeamCommand; phase?: "setup" }, timeoutMs: number,
    onOutput?: (chunk: Buffer, stream: "stdout" | "stderr") => void,
  ): Promise<SpriteCheckResult>;
  assertUnchanged(context: "setup" | "verification", signal: AbortSignal): Promise<void>;
  close(): Promise<SpriteCheckReceipt>;
}

export class SpriteCheckUnavailable extends Error {
  constructor(message: string, readonly receipt: SpriteCheckReceipt) {
    super(message);
  }
}

class HoldExpired extends Error {}

type CheckHost = SpriteHost & Pick<SpritesService, "golden" | "config">;
type Interruption = Required<Pick<SpriteCheckResult, "outcome" | "reason">>;

const inspectPrefix = [
  "/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
  "GIT_OPTIONAL_LOCKS=0", "GIT_NO_REPLACE_OBJECTS=1", "GIT_PAGER=cat", "LC_ALL=C",
  "/usr/bin/git", "--no-pager", "--no-replace-objects",
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
  "-c", "core.sparseCheckout=false", "-c", "core.excludesFile=/dev/null",
];

function waited(ms: number) {
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.ceil(ms / 1000));
    return seconds + (seconds === 1 ? " second" : " seconds");
  }
  const minutes = Math.round(ms / 60_000);
  return minutes + (minutes === 1 ? " minute" : " minutes");
}

async function retireSprite(host: SpriteHost, name: string): Promise<boolean> {
  try {
    host.ledger.retire(name, new Date().toISOString());
    const sprite = await retrySprite(() => host.api.getSprite(name));
    if (sprite) {
      assertSpriteOwner(sprite, host.ownerLabel);
      await retrySprite(() => host.api.deleteSprite(name));
    }
    host.ledger.markDeleted(name);
    return true;
  } catch {
    return false;
  }
}

class CheckSession implements SpriteCheckSession {
  private readonly commands: ReturnType<typeof memberCommands>;
  private interruption?: SpriteCheckResult;
  private closing?: Promise<SpriteCheckReceipt>;

  constructor(
    private readonly host: CheckHost,
    readonly name: string,
    private readonly commit: string,
    user: SpriteUser,
    private readonly env: Record<string, string>,
    private readonly data: SpriteCheckReceipt,
    private readonly signal: AbortSignal,
  ) {
    this.commands = memberCommands(host.api, name, user);
  }

  get receipt(): SpriteCheckReceipt {
    return structuredClone(this.data);
  }

  async run(
    entry: { command: TeamCommand; phase?: "setup" }, timeoutMs: number,
    onOutput?: (chunk: Buffer, stream: "stdout" | "stderr") => void,
  ): Promise<SpriteCheckResult> {
    if (this.interruption) return { ...this.interruption };
    const { command, phase } = entry;
    const digest = createHash("sha256");
    let bytes = 0;
    let tail = "";
    const record = (status: SpriteCheckCommandReceipt["status"], exitCode: number | null) => {
      this.data.commands.push({
        command, ...phase && { phase }, status, exitCode, outputDigest: digest.digest("hex"), outputBytes: bytes,
      });
    };
    const interrupt = (outcome: Interruption["outcome"], reason: string): SpriteCheckResult => {
      record("interrupted", null);
      const result: SpriteCheckResult = { status: "interrupted", exitCode: null, output: `${tail}\n${reason}`, outcome, reason };
      this.interruption = result;
      this.data.outcome = outcome;
      this.data.reason = reason;
      return { ...result };
    };
    const lost = () => interrupt("lost", `The check Sprite ${this.name} was lost before the command finished.`);
    const { signal } = this;
    if (signal.aborted) return interrupt("stopped", `The checks were stopped before the command started in Sprite ${this.name}.`);
    let session: SpriteExecSession;
    try {
      session = await this.commands.openExec(this.name, {
        user: "agent", cwd: SPRITE_WORK, env: this.env, argv: [command.command, ...command.args], signal,
      });
    } catch {
      return signal.aborted ? interrupt("stopped", `The checks were stopped before the command started in Sprite ${this.name}.`) : lost();
    }
    session.end();
    for (const stream of ["stdout", "stderr"] as const) {
      const decoder = new StringDecoder("utf8");
      session[stream].on("data", (chunk: Buffer) => {
        digest.update(chunk);
        bytes += chunk.length;
        tail = (tail + decoder.write(chunk)).slice(-TAIL_CHARACTERS);
        onOutput?.(chunk, stream);
      });
    }
    let timer: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    const deadline = new Promise<"timed-out" | "stopped">(resolve => {
      timer = setTimeout(() => resolve("timed-out"), timeoutMs);
      abort = () => resolve("stopped");
      signal.addEventListener("abort", abort, { once: true });
    });
    const drained = (stream: Readable) => finished(stream).catch(() => {});
    const work = (async () => {
      const status = await session.exit;
      await Promise.all([drained(session.stdout), drained(session.stderr)]);
      return status;
    })();
    void work.catch(() => {});
    try {
      const outcome = await Promise.race([work.then(status => ({ status }), () => "lost" as const), deadline]);
      if (typeof outcome === "object") {
        record(outcome.status === 0 ? "passed" : "failed", outcome.status);
        return { status: outcome.status === 0 ? "passed" : "failed", exitCode: outcome.status, output: tail };
      }
      if (outcome === "lost") return lost();
      session.stdin.destroy();
      session.stdout.destroy();
      session.stderr.destroy();
      let stop: NodeJS.Timeout | undefined;
      await Promise.race([
        session.kill("KILL").catch(() => {}),
        new Promise<void>(resolve => { stop = setTimeout(resolve, KILL_WAIT_MS); }),
      ]);
      clearTimeout(stop);
      return outcome === "timed-out"
        ? interrupt("timed-out", `The command timed out after ${waited(timeoutMs)} in Sprite ${this.name}.`)
        : interrupt("stopped", `The checks were stopped while the command ran in Sprite ${this.name}.`);
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener("abort", abort);
    }
  }

  async assertUnchanged(context: "setup" | "verification", signal: AbortSignal): Promise<void> {
    const code = context + "-changed-files";
    const label = context === "setup" ? "setup" : "verification";
    const exec = async (argv: string[]) => {
      try {
        return await this.commands.exec(this.name, {
          user: "agent", cwd: SPRITE_WORK, argv: [...inspectPrefix, ...argv], timeoutMs: INSPECT_TIMEOUT_MS,
          maxOutputBytes: 65536, signal,
        });
      } catch {
        throw new TeamError(409, code, `The check Sprite could not be inspected after ${label}.`);
      }
    };
    const head = await exec(["rev-parse", "--verify", "HEAD^{commit}"]);
    if (head.exitStatus !== 0 || head.truncated || head.stdout.trim() !== this.commit)
      throw new TeamError(409, code, `The check Sprite's HEAD changed during ${label}.`);
    const status = await exec(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
    if (status.exitStatus !== 0 || status.truncated || status.stdout !== "")
      throw new TeamError(409, code, `${label[0].toUpperCase()}${label.slice(1)} changed files in the check Sprite's working copy.`);
  }

  close(): Promise<SpriteCheckReceipt> {
    this.closing ??= (async () => {
      const { host, name, data } = this;
      try {
        data.deleted = await retireSprite(host, name);
        data.finishedAt = new Date().toISOString();
        data.outcome ??= data.commands.every(item => item.status === "passed") ? "passed" : "failed";
      } finally {
        host.launches.active.delete(name);
      }
      return structuredClone(data);
    })();
    return this.closing;
  }
}

export class SpriteChecks {
  private readonly holdPollMs: number;
  private readonly holdTimeoutMs: number;

  constructor(private readonly host: CheckHost, options?: { holdPollMs?: number; holdTimeoutMs?: number }) {
    this.holdPollMs = options?.holdPollMs ?? 10_000;
    this.holdTimeoutMs = options?.holdTimeoutMs ?? 600_000;
  }

  recover(): void {
    const { ledger, launches } = this.host;
    for (const record of ledger.records()) {
      if (record.owner.kind === "check" && (record.state === "creating" || record.state === "live") && !launches.active.has(record.name))
        ledger.retire(record.name, new Date().toISOString());
    }
  }

  async open(input: SpriteCheckOpen): Promise<SpriteCheckSession> {
    const { host } = this;
    const { checkId, runId, projectId, cwd, commit, commands, imageSetup, prefix, assertPath, signal } = input;
    const tool = host.config.golden;
    const receipt: SpriteCheckReceipt = {
      id: checkId, runner: "sprite", sourceCommit: commit,
      toolchain: { nodeVersion: tool?.nodeVersion ?? "unknown", claudeVersion: tool?.claudeVersion ?? "unknown" },
      startedAt: new Date().toISOString(), commands: [],
    };
    if (tool?.agy) receipt.toolchain.agyVersion = tool.agy.version;
    const fail = (message: string, outcome: "unavailable" | "stopped", deleted?: boolean) => {
      receipt.outcome = outcome;
      receipt.reason = message;
      receipt.finishedAt = new Date().toISOString();
      if (deleted !== undefined) receipt.deleted = deleted;
      return new SpriteCheckUnavailable(message, structuredClone(receipt));
    };
    try {
      checkCredentials({ commands, imageSetup });
      for (const item of [...commands, ...imageSetup ? [imageSetup] : []]) {
        for (const field of [item.command, ...item.args]) assertGuestPaths(field);
      }
    } catch {
      throw fail("A configured check command names a host path outside the Sprite guest directories or contains a private credential, so the checks cannot run in a Sprite.", "unavailable");
    }

    const deadline = performance.now() + this.holdTimeoutMs;
    const hold = async (detail: string) => {
      const left = deadline - performance.now();
      if (left <= 0) throw new HoldExpired(`No Sprite was available for the checks within ${waited(this.holdTimeoutMs)}: ${detail}`);
      await delay(Math.min(this.holdPollMs, left), undefined, { signal });
    };
    let step = "image";
    let name: string | undefined;
    try {
      let image;
      for (;;) {
        signal.throwIfAborted();
        step = "image";
        const result = await goldenImage(host, projectId, { cwd, baseCommit: commit }, assertPath, prefix, imageSetup, signal);
        if (result.status === "held") {
          await hold(result.reason);
          continue;
        }
        step = "reservation";
        const reservation = host.gate.reserve({ kind: "check", checkId, runId });
        if (!reservation.admitted) {
          await hold(reservation.detail);
          continue;
        }
        name = reservation.record.name;
        host.launches.active.add(name);
        host.ledger.bindSource(name, result.name);
        image = result;
        break;
      }
      const sprite = name;
      receipt.sprite = sprite;
      receipt.golden = { sprite: image.name, commit: image.commit, checkpoint: image.checkpoint };
      const identity = host.ledger.get(image.name)?.golden?.identity;
      if (identity) {
        receipt.toolchain.runtimeDigest = identity.runtimeDigest;
        receipt.toolchain.recipeVersion = identity.recipeVersion;
      }
      step = "fork";
      await forkMember(host, { name: sprite, source: image.name, checkpoint: image.checkpoint }, "infinite-check");
      host.ledger.markLive(sprite);
      step = "unlock";
      await unlockFork(host.api, sprite, image.user);
      const guest = memberCommands(host.api, sprite, image.user);
      if (commit !== image.commit) {
        step = "source";
        assertPath(cwd);
        await fetchBundle(guest, sprite, commit, Readable.from(commitBundle(cwd, commit, prefix, image.commit)), signal);
      }
      step = "npm shell";
      const shell = await retrySprite(() => guest.exec(sprite, {
        user: "agent", cwd: SPRITE_WORK, argv: syncNpmShell(), timeoutMs: 60_000, signal,
      }));
      if (shell.exitStatus !== 0) throw new SpriteExecError("npm shell setup", shell.exitStatus);
      const env: Record<string, string> = { PATH: SPRITE_PATH, HOME: SPRITE_HOME };
      if (shell.stdout.trim() === "installed") env.npm_config_script_shell = SPRITE_SCRIPT_SHELL;
      return new CheckSession(host, sprite, commit, image.user, env, receipt, signal);
    } catch (error) {
      const safe = error instanceof HoldExpired || error instanceof SpritesHttpError || error instanceof SpriteOwnershipError ||
        error instanceof SpriteLockdownError || error instanceof SpriteSetupError || error instanceof SpriteExecError ||
        error instanceof GoldenBuildError;
      const reason = safe ? error.message : `The check Sprite could not be prepared during ${step}.`;
      let deleted: boolean | undefined;
      if (name) {
        deleted = await retireSprite(host, name);
        host.launches.active.delete(name);
      }
      throw fail(reason, signal.aborted ? "stopped" : "unavailable", deleted);
    }
  }
}
