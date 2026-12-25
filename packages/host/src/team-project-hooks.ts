import { isDeepStrictEqual } from "node:util";
import { autonomyOf } from "./autonomy.js";
import { automaticRecoveryLimit, commitId, recoveriesUsed } from "./team-kernel.js";
import type { TeamConsumer } from "./team-consumer.js";
import { workspaceRetentionMinutes, type TeamRetention, type TeamRun } from "./team-types.js";
import type { Stored } from "./teams.js";

export function projectStart(run: TeamRun) {
  const checks = run.establishChecks ? "team-defined" : "project-defined";
  const delivery = run.delivery?.mode === "merge" ? "automatic merge" : run.delivery?.mode === "pr" ? "a pull request" : "human review";
  return `Team created. The host will prepare an isolated copy for ${autonomyOf(run)} work with ${checks} checks. The delivery policy calls for ${delivery}.`;
}

function verification(stored: Stored, consumer: Pick<TeamConsumer, "verificationCommands">) {
  const { run, checkHead } = stored;
  if (run.status === "no-change") return "The team reported no change.";
  const rows = run.checks.filter(row => row.revision === run.revision && row.round === run.round);
  if (rows.some(row => row.status === "interrupted")) return "Verification was interrupted.";
  if (stored.pending?.kind === "check" || rows.some(row => row.status === "running")) return "Verification is unresolved.";
  if (!rows.length) return run.checks.length ? "Earlier checks do not cover this round." : "The host recorded no checks.";
  if (rows.some(row => row.status === "failed")) return "Verification failed.";
  if ((run.status === "ready-for-review" || run.status === "merged") && !stored.pending && !stored.halt &&
      checkHead && commitId.test(checkHead) && checkHead === run.headCommit) {
    const expected = consumer.verificationCommands(run);
    if (rows.length === expected.length && rows.every((row, i) => row.headCommit === checkHead && row.status === "passed" &&
        row.finishedAt && row.phase === expected[i]!.phase && isDeepStrictEqual(row.command, expected[i]!.command)))
      return `The host verified commit ${checkHead.slice(0, 12)}.`;
  }
  return "The recorded checks do not establish a verified result.";
}

function workspace(stored: Stored, policy?: TeamRetention) {
  if (stored.leftover || stored.pending) return "Cleanup awaits process checks.";
  if (stored.run.status === "paused") return "The host keeps the paused workspace.";
  const minutes = workspaceRetentionMinutes(stored.run.status, policy);
  if (!minutes) return "Cleanup requires a process census.";
  const duration = minutes % 60 ? `${minutes} min` : `${minutes / 60} h`;
  return `The workspace retention window is ${duration}.`;
}

export function projectCheckpoint(stored: Stored, consumer: Pick<TeamConsumer, "verificationCommands">, policy?: TeamRetention) {
  const { run } = stored;
  const tasks = run.tasks.filter(task => task.revision === run.revision);
  const integrated = tasks.filter(task => task.status === "integrated").length;
  const changes = run.changes?.headCommit === run.headCommit ? run.changes : undefined;
  const attempts = recoveriesUsed(run);
  return [
    `Project checkpoint for revision ${run.revision}, round ${run.round} (${run.status}).`,
    verification(stored, consumer),
    tasks.length && `The host integrated ${integrated} of ${tasks.length} tasks.`,
    run.blockCode === "task-scope-violation" && "The host rejected an edit outside its assigned paths.",
    changes && Array.isArray(changes.files) && `The diff covers ${changes.truncated ? "at least " : ""}${changes.files.length} files.`,
    attempts && `The team used ${attempts} of ${automaticRecoveryLimit} recovery attempts.`,
    workspace(stored, policy),
  ].filter(Boolean).join(" ");
}
