import { metricObserver } from "./check-observations.js";
import { CheckOutputScanner } from "./team-check-output.js";
import type { ConsumerHost } from "./team-consumer.js";
import { timestamp } from "./team-kernel.js";
import type { TeamCommand, TeamRun } from "./team-types.js";
import { CommandStopUnconfirmed } from "./team-workspace.js";
import type { Stored } from "./teams.js";

export const DEFAULT_CHECK_MINUTES = 60;
type TeamCheckEntry = TeamRun["checks"][number];
type OutputSink = (chunk: Buffer, stream: "stdout" | "stderr") => void;

export type VerificationCommand = { command: TeamCommand; phase?: "setup"; context: "setup" | "verification" };
export type CheckIdentity = { readonly revision: number; readonly round: number; readonly head: string };
export type CheckBatch = { results: TeamCheckEntry[]; spriteFailed?: true };
export type CheckStep = {
  status: "passed" | "failed" | "interrupted";
  exitCode: number | null;
  output: string;
  settle?(): Promise<void> | void;
};
export interface CheckRunner {
  readonly receiptId?: string;
  record?(): void;
  run(entry: VerificationCommand, timeoutMs: number, onOutput: OutputSink): Promise<CheckStep>;
}

export function checkCurrent(host: Pick<ConsumerHost, "closed">, stored: Stored, identity: CheckIdentity, signal: AbortSignal): boolean {
  return !host.closed && !signal.aborted && stored.run.revision === identity.revision &&
    stored.pending?.kind === "check" && stored.pending.revision === identity.revision;
}

export async function runCheckCommands(
  host: Pick<ConsumerHost, "config" | "closed" | "enqueue" | "save" | "replaceCheck">,
  stored: Stored, identity: CheckIdentity, signal: AbortSignal, commands: VerificationCommand[], runner: CheckRunner,
): Promise<TeamCheckEntry[]> {
  const run = stored.run, { revision, round, head } = identity;
  const record = () => runner.record?.();
  const results: TeamCheckEntry[] = [];
  for (const entry of commands) {
    const { context: _context, ...check } = entry;
    const baseCheck = { ...check, startedAt: timestamp(), revision, round, headCommit: head, ...runner.receiptId && { receiptId: runner.receiptId } };
    const runningCheck: TeamCheckEntry = { ...baseCheck, status: "running", output: "" };
    const started = await host.enqueue(run.id, () => {
      if (!checkCurrent(host, stored, identity, signal)) return false;
      record();
      run.checks.push(runningCheck);
      host.save(stored);
      return true;
    });
    if (!started) break;
    const scanner = new CheckOutputScanner(), metrics = metricObserver();
    let step: CheckStep;
    try {
      step = await runner.run(entry, (host.config.teams?.checkMinutes ?? DEFAULT_CHECK_MINUTES) * 60000, (chunk, stream) => { metrics.push(chunk, stream); scanner.push(chunk, stream); });
    } catch (error) {
      if (error instanceof CommandStopUnconfirmed) await host.replaceCheck(stored, runningCheck, { ...baseCheck, status: "interrupted", finishedAt: timestamp(), ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }), output: error.output, scan: scanner.finish() }, record);
      throw error;
    }
    const finishedAt = timestamp();
    const finishedCheck: TeamCheckEntry = step.status === "passed" ? { ...baseCheck, status: "passed", finishedAt, exitCode: 0, output: step.output }
      : { ...baseCheck, status: step.status, finishedAt, exitCode: step.exitCode, output: step.output, scan: scanner.finish() };
    results.push(finishedCheck);
    await host.replaceCheck(stored, runningCheck, finishedCheck, () => { metrics.record(stored, finishedCheck); record(); });
    await step.settle?.();
    if (finishedCheck.status !== "passed") break;
  }
  return results;
}
