import { isDeepStrictEqual } from "node:util";
import { stopFenced } from "./team-command-fence.js";
import type { TeamConsumer } from "./team-consumer.js";
import { heldStage, type TeamKernel } from "./team-kernel.js";
import type { Stored } from "./teams.js";

const acceptsCorrection = (stored: Stored) => (stored.run.status === "blocked" || stored.run.status === "paused" && !stored.run.relayApplied && !heldStage(stored)) &&
  !stored.halt && !stored.deliveryAttempt && !stored.run.deliveryReceipt &&
  (!stored.pending || Boolean(stored.pending.failure) && stored.pending.kind !== "gate" && !stopFenced(stored));

export function runInTheWay(active: readonly Stored[]): string | undefined {
  const run = active.find(stored => !acceptsCorrection(stored))?.run;
  const why = run?.status === "paused" && run.relayApplied ? " under a relay approval that names the current commands"
    : run?.status === "paused" || run?.status === "blocked" ? " and holds a question, an operation or a delivery that has not settled" : "";
  return run && `Team run ${run.id} is ${run.status}${why}. Its title is "${run.title}".`;
}

export function recordCheckCorrection(active: readonly Stored[], changed: string, host: Pick<TeamKernel, "event" | "save">): void {
  for (const stored of active) {
    const pinned = Boolean(stored.run.handoff || stored.run.establishChecks);
    if (!pinned) stored.checkHead = undefined;
    host.event(stored, `The owner changed the project's ${changed}. ${pinned ? "This run keeps the commands that it recorded when it started." : "This run uses the new commands when it continues."}`);
    try { host.save(stored); } catch (error) { console.warn("The host could not save a run's record of the changed checks.", error); }
  }
}

export function failedChecksReplaced({ run, checkHead }: Stored, commands: TeamConsumer["verificationCommands"]): boolean {
  if (run.status !== "blocked" || run.goal || run.missionId || checkHead === run.headCommit || run.blockCode !== "repair-limit" && run.blockCode !== "repeated-check-failure") return false;
  const since = run.verificationReconciliations?.filter(item => item.revision === run.revision && item.round === run.round).at(-1)?.at ?? "";
  const attempt = run.checks.filter(check => check.revision === run.revision && check.round === run.round && check.headCommit === run.headCommit && check.startedAt >= since);
  const listed = (entry: ReturnType<typeof commands>[number]) => [entry.phase, entry.command];
  return attempt.at(-1)?.status === "failed" && !isDeepStrictEqual(attempt.map(listed), commands(run).slice(0, attempt.length).map(listed));
}
