import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { teamCommandSchema } from "./schema-primitives.js";
import type { GateOutcome } from "./search-engine.js";
import { SpriteCheckUnavailable, type SpriteCheckOpen, type SpriteCheckReceipt, type SpriteCheckSession } from "./sprites/check-run.js";
import { commitId } from "./sprites/seed.js";
import type { SpritesService } from "./sprites/service.js";
import type { VerificationCommand } from "./team-check-batch.js";
import type { TeamCommand, TeamRun } from "./team-types.js";

type GateInput = Pick<SpriteCheckOpen, "cwd" | "commit" | "prefix" | "imageSetup" | "assertPath" | "signal"> & {
  sprites: Pick<SpritesService, "checks">;
  run: Pick<TeamRun, "id" | "projectId">;
  baseCommit: string;
  verificationId: string;
  setup?: TeamCommand;
  check: TeamCommand;
  preparing: AbortSignal;
  expired(): boolean;
  endPreparation(): void;
  gateMs: number;
  setupMs: number;
  stillPinned(): boolean;
};

type GateResult = {
  stage: "pins" | "setup" | "command";
  outcome: GateOutcome;
  receipt?: SpriteCheckReceipt;
  cleanupUnconfirmed?: true;
};

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
const receiptSchema = z.strictObject({
  id: z.string().min(1), runner: z.literal("sprite"), sourceCommit: commitId, sprite: z.string().min(1).optional(),
  golden: z.strictObject({ sprite: z.string().min(1), commit: commitId, checkpoint: z.string().min(1) }).optional(),
  toolchain: z.strictObject({
    nodeVersion: version, claudeVersion: version, agyVersion: version.optional(),
    runtimeDigest: digest.optional(), recipeVersion: z.int().positive().optional(),
  }),
  startedAt: z.iso.datetime(), finishedAt: z.iso.datetime().optional(),
  commands: z.array(z.strictObject({
    command: teamCommandSchema, phase: z.literal("setup").optional(), status: z.enum(["passed", "failed", "interrupted"]),
    exitCode: z.int().nullable(), outputDigest: digest, outputBytes: z.int().nonnegative(),
  })).max(2),
  outcome: z.enum(["passed", "failed", "timed-out", "lost", "unavailable", "stopped"]).optional(),
  reason: z.string().optional(), deleted: z.boolean().optional(),
}) satisfies z.ZodType<SpriteCheckReceipt>;

export async function runSpriteSearchGate(input: GateInput): Promise<GateResult> {
  const { run, cwd, commit, verificationId, prefix, imageSetup, setup, check, assertPath, preparing } = input;
  const result: GateResult = { stage: "setup", outcome: "setup-failed" };
  const deadline = new AbortController();
  const expire = () => deadline.abort();
  const signal = AbortSignal.any([input.signal, deadline.signal]);
  const expired = () => signal.aborted || preparing.aborted || input.expired();
  const steps: VerificationCommand[] = [];
  if (setup) steps.push({ command: setup, context: "setup", phase: "setup" });
  steps.push({ command: check, context: "verification" });
  const observed: SpriteCheckReceipt["commands"] = [];
  let session: SpriteCheckSession | undefined;
  let opened: SpriteCheckReceipt | undefined;
  let closed: SpriteCheckReceipt | undefined;
  const matches = (receipt: SpriteCheckReceipt) => receipt.id === verificationId && receipt.sourceCommit === commit &&
    (!session || receipt.sprite === session.name);
  const pinned = () => {
    try { if (input.stillPinned()) return true; } catch {}
    result.stage = "pins";
    return false;
  };

  const execute = async (): Promise<GateOutcome> => {
    if (expired()) return "timeout";
    if (!pinned()) return "setup-failed";
    assertPath(cwd);
    session = await input.sprites.checks.open({
      runId: run.id, projectId: run.projectId, cwd, commit, searchBase: input.baseCommit, checkId: verificationId,
      commands: steps.map(step => step.command), prefix, imageSetup, assertPath, signal,
    });
    opened = receiptSchema.parse(session.receipt);
    if (!matches(opened) || !opened.sprite || !opened.golden || opened.sprite === opened.golden.sprite ||
        (commit !== input.baseCommit && opened.golden.commit === commit) ||
        !opened.toolchain.runtimeDigest || !opened.toolchain.recipeVersion || opened.commands.length ||
        opened.finishedAt || opened.outcome || opened.deleted !== undefined || opened.reason !== undefined) return "setup-failed";
    for (const step of steps) {
      if (expired()) return "timeout";
      if (!pinned()) return "setup-failed";
      const verification = step.context === "verification";
      if (verification) {
        preparing.removeEventListener("abort", expire);
        input.endPreparation();
        result.stage = "command";
      }
      const limit = verification ? input.gateMs : input.setupMs;
      if (signal.aborted || !Number.isFinite(limit) || limit <= 0) return "timeout";
      const hash = createHash("sha256");
      let outputBytes = 0;
      const until = performance.now() + limit;
      const timer = setTimeout(expire, limit).unref();
      try {
        const checked = await session.run(step, limit, chunk => { hash.update(chunk); outputBytes += chunk.length; });
        if (signal.aborted || performance.now() >= until || checked.outcome === "timed-out") return "timeout";
        const { status, exitCode } = checked;
        if (checked.changed !== undefined || checked.outcome !== undefined || checked.reason !== undefined ||
            typeof checked.output !== "string" || exitCode === null || !Number.isInteger(exitCode) || exitCode < 0 || exitCode >= 125 ||
            status !== (exitCode === 0 ? "passed" : "failed")) return "setup-failed";
        observed.push({ command: step.command, ...step.phase && { phase: step.phase }, status, exitCode,
          outputDigest: hash.digest("hex"), outputBytes });
        if (!isDeepStrictEqual(session.receipt, { ...opened, commands: observed })) return "setup-failed";
        if (verification) return status === "passed" ? "pass" : "fail";
        if (status !== "passed") return "setup-failed";
      } finally {
        clearTimeout(timer);
      }
    }
    return "setup-failed";
  };

  preparing.addEventListener("abort", expire, { once: true });
  try {
    result.outcome = await execute();
  } catch (error) {
    if (!session && error instanceof SpriteCheckUnavailable) closed = error.receipt;
    if (signal.aborted) result.outcome = "timeout";
  } finally {
    preparing.removeEventListener("abort", expire);
    if (session) {
      try { closed = await session.close(); }
      catch { result.cleanupUnconfirmed = true; }
    }
  }
  if ((session && (!closed || !matches(closed))) || ((session || closed?.sprite) && closed?.deleted !== true))
    result.cleanupUnconfirmed = true;
  const parsed = receiptSchema.safeParse(closed);
  if (parsed.success && matches(parsed.data) && parsed.data.finishedAt && Date.parse(parsed.data.startedAt) <= Date.parse(parsed.data.finishedAt))
    result.receipt = parsed.data;
  if (result.cleanupUnconfirmed) result.outcome = "setup-failed";
  else if (input.signal.aborted) result.outcome = "timeout";
  else if (!pinned()) result.outcome = "setup-failed";
  else if (result.outcome === "pass" || result.outcome === "fail") {
    if (!result.receipt || !isDeepStrictEqual(closed, { ...opened, commands: observed, deleted: true,
      finishedAt: result.receipt.finishedAt, outcome: result.outcome === "pass" ? "passed" : "failed" })) result.outcome = "setup-failed";
  }
  return result;
}
