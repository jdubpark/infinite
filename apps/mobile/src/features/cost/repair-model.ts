import { classifyRepairLoopError, type RepairLoopLoadError, type RepairLoopReport, type RepairLoopSampleView, type RepairMetricsViewModel } from "@infinite/attention/repair-metrics";

export type RepairLoad = { kind: "report"; report: RepairLoopReport } | { kind: "refused"; error: RepairLoopLoadError };

export function refusedRepairLoad(failure: unknown): RepairLoad | null {
  const error = classifyRepairLoopError(failure);
  return error.kind === "failed" ? null : { kind: "refused", error };
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function repairHeading(report: RepairLoopReport | null, days: number, projectId?: string): string {
  if (!report) return `last ${days} days${projectId ? " · project" : ""}`;
  return `last ${report.windowDays} days · ${plural(report.totals.runsExamined, "run", "runs")} examined`;
}

export function unmeasuredNotice(vm: Pick<RepairMetricsViewModel, "coverage" | "loopsTotal">): string | null {
  const { unmeasuredLoops, unmeasuredMembers } = vm.coverage;
  if (unmeasuredLoops > 0) {
    return `Token and USD medians exclude ${unmeasuredLoops} of ${vm.loopsTotal} loops with incomplete pricing (${plural(unmeasuredMembers, "unmeasured member", "unmeasured members")}).`;
  }
  if (unmeasuredMembers > 0) {
    return `${plural(unmeasuredMembers, "unmeasured member", "unmeasured members")} across these runs ${unmeasuredMembers === 1 ? "lacks" : "lack"} complete pricing and ${unmeasuredMembers === 1 ? "is" : "are"} never counted as $0.`;
  }
  return null;
}

export function repairCostSub(vm: Pick<RepairMetricsViewModel, "cost" | "coverage" | "unfinishedLoops">): string {
  return [
    vm.cost.medianTokensText === "Unmeasured" ? "Unmeasured tokens" : `${vm.cost.medianTokensText} median tokens`,
    vm.coverage.unmeasuredLoops > 0 ? `${vm.coverage.unmeasuredLoops} unmeasured` : "",
    vm.unfinishedLoops > 0 ? `${vm.unfinishedLoops} unfinished` : "",
  ].filter(Boolean).join(" · ");
}

export function repairOverhead(vm: Pick<RepairMetricsViewModel, "overhead">): string {
  return `${vm.overhead.coldReplacements} cold · ${plural(vm.overhead.failedResumes, "failed resume", "failed resumes")}`;
}

export function repairFoot(vm: Pick<RepairMetricsViewModel, "coverage" | "unfinishedLoops">): string {
  return `${vm.coverage.measuredLoops} measured · ${vm.coverage.unmeasuredLoops} unmeasured${vm.unfinishedLoops > 0 ? ` · ${vm.unfinishedLoops} unfinished` : ""}. Unmeasured work never counts as $0.`;
}

export function sampleLines(sample: RepairLoopSampleView, showProject: boolean): { title: string; work: string; place: string } {
  const commits = sample.failedCommitShort ? `${sample.failedCommitShort}${sample.passingCommitShort ? ` -> ${sample.passingCommitShort}` : ""}` : sample.startedDate;
  const overhead = sample.coldReplacements > 0 || sample.failedResumes > 0
    ? ` · ${sample.coldReplacements} cold · ${sample.failedResumes} failed ${sample.failedResumes === 1 ? "resume" : "resumes"}`
    : "";
  return {
    title: `${sample.shortRunId} · r${sample.revision}`,
    work: `${sample.causeLabel} · ${plural(sample.rounds, "round", "rounds")} · ${plural(sample.attempts, "attempt", "attempts")}${overhead} · ${sample.durationText}`,
    place: `${showProject ? `${sample.projectId} · ` : ""}${commits}`,
  };
}
