import { randomUUID } from "node:crypto";
import { metricObserver } from "./check-observations.js";
import { SpriteCheckUnavailable, type SpriteCheckReceipt, type SpriteCheckResult, type SpriteCheckSession } from "./sprites/check-run.js";
import type { SpritesService } from "./sprites/service.js";
import { CheckOutputScanner } from "./team-check-output.js";
import type { ConsumerHost } from "./team-consumer.js";
import { timestamp } from "./team-kernel.js";
import type { TeamCommand, TeamRun } from "./team-types.js";
import { assertMemberReadOnly } from "./team-workspace.js";
import type { Stored } from "./teams.js";

type TeamCheckEntry = TeamRun["checks"][number];
export type SpriteCheckCommand = { command: TeamCommand; phase?: "setup"; context: "setup" | "verification" };

export function spriteImageSetup(sprites: SpritesService, run: TeamRun, configured: { setup?: TeamCommand } | undefined): TeamCommand | undefined {
  const overrides = sprites.config.members?.setup;
  if (overrides && Object.hasOwn(overrides, run.projectId)) return overrides[run.projectId];
  return configured?.setup;
}

function upsertReceipt(run: TeamRun, receipt: SpriteCheckReceipt, revision: number, round: number) {
  const receipts = run.checkReceipts ??= [];
  const index = receipts.findIndex(item => item.id === receipt.id);
  if (index >= 0) receipts[index] = { ...receipt, revision, round };
  else receipts.push({ ...receipt, revision, round });
}

export async function runSpriteChecks(input: {
  host: ConsumerHost;
  stored: Stored;
  sprites: SpritesService;
  commands: SpriteCheckCommand[];
  imageSetup: TeamCommand | undefined;
  signal: AbortSignal;
  failure: { sprite: boolean };
}): Promise<TeamRun["checks"]> {
  const { host, stored, sprites, commands, imageSetup, signal, failure } = input;
  const run = stored.run, revision = run.revision, head = run.headCommit!, round = run.round;
  const prefix = host.config.teams?.commandPrefix;
  const results: TeamRun["checks"] = [];
  host.assertRunPath(stored, run.workspace);
  await assertMemberReadOnly(run.workspace, head, prefix, signal, "integration");
  let session: SpriteCheckSession;
  try {
    session = await sprites.checks.open({
      checkId: randomUUID(), runId: run.id, projectId: run.projectId, cwd: run.workspace, commit: head,
      commands: commands.map(entry => entry.command), imageSetup, prefix: host.prefixFor(run),
      assertPath: cwd => host.assertRunPath(stored, cwd), signal,
    });
  } catch (error) {
    if (!(error instanceof SpriteCheckUnavailable)) throw error;
    const first = commands[0]!;
    const at = timestamp();
    const unavailable: TeamCheckEntry = {
      command: first.command, ...first.phase && { phase: first.phase }, startedAt: at, revision, round, headCommit: head,
      status: "interrupted", finishedAt: at, exitCode: null, output: "The check did not start: " + error.message, receiptId: error.receipt.id,
    };
    await host.enqueue(run.id, () => {
      if (host.closed) return;
      upsertReceipt(run, error.receipt, revision, round);
      run.checks.push(unavailable);
      host.save(stored);
    });
    failure.sprite = true;
    return [unavailable];
  }
  try {
    const open = session.receipt;
    await host.enqueue(run.id, () => {
      if (host.closed || stored.pending?.kind !== "check" || stored.pending.revision !== revision) return;
      host.event(stored, `Configured checks are running in a fresh Sprite forked from the golden image at checkpoint ${open.golden?.checkpoint ?? "unknown"}.`);
      upsertReceipt(run, open, revision, round);
      host.save(stored);
    });
    for (const { context, ...entry } of commands) {
      const baseCheck = { ...entry, startedAt: timestamp(), revision, round, headCommit: head, receiptId: open.id };
      const runningCheck: TeamCheckEntry = { ...baseCheck, status: "running", output: "" };
      await host.enqueue(run.id, () => {
        if (host.closed) return;
        upsertReceipt(run, session.receipt, revision, round);
        run.checks.push(runningCheck);
        host.save(stored);
      });
      const scanner = new CheckOutputScanner(), metrics = metricObserver();
      const result: SpriteCheckResult = await session.run(entry, (host.config.teams?.checkMinutes ?? 60) * 60000, (chunk, stream) => {
        metrics.push(chunk, stream);
        scanner.push(chunk, stream);
      });
      const finishedAt = timestamp();
      const finishedCheck: TeamCheckEntry = result.status === "passed"
        ? { ...baseCheck, status: "passed", finishedAt, exitCode: 0, output: result.output }
        : result.status === "failed"
          ? { ...baseCheck, status: "failed", finishedAt, exitCode: result.exitCode, output: result.output, scan: scanner.finish() }
          : { ...baseCheck, status: "interrupted", finishedAt, exitCode: null, output: result.output, scan: scanner.finish() };
      results.push(finishedCheck);
      await host.replaceCheck(stored, runningCheck, finishedCheck, () => metrics.record(stored, finishedCheck));
      await host.enqueue(run.id, () => {
        if (host.closed) return;
        upsertReceipt(run, session.receipt, revision, round);
        host.save(stored);
      });
      if (result.outcome === "lost") failure.sprite = true;
      if (!result.outcome && !signal.aborted) await session.assertUnchanged(context, signal);
      if (finishedCheck.status !== "passed") break;
    }
    if (!host.closed && !signal.aborted) await assertMemberReadOnly(run.workspace, head, prefix, signal, "integration");
    return results;
  } finally {
    const receipt = await session.close();
    if (!host.closed) {
      await host.enqueue(run.id, () => {
        if (host.closed) return;
        upsertReceipt(run, receipt, revision, round);
        host.save(stored);
      });
    }
  }
}
