export type MetricBound = { atLeast?: number; atMost?: number; unit?: string };
export type MetricReadings = {
  series: readonly { command: string; label?: string; name: string; points: readonly { cycle: number; value: number; bounds?: readonly MetricBound[] }[] }[];
  omittedSeries: number; omittedValues: number; dropped: number;
};
export type GoalRecord = {
  title: string; objective: string; status: string; revision: number; reason?: string; maxRuns?: number; deadlineAt: string; activeTeamId?: string;
  standing?: { cadenceMinutes: number }; nextCycleAt?: string; nextBase?: { cycle: number; reason: string };
  steering: readonly { text: string }[]; outcomes: readonly { result: string; summary: string }[]; cycleTotals?: Readonly<Record<string, number>>;
  cycles: readonly { cycle: number; teamId: string; status: string; startedAt: string; startedFrom?: number; reason?: string; brief?: { title: string } }[];
};

export const foldedCycles = (goal: Pick<GoalRecord, "cycleTotals">) =>
  Object.values(goal.cycleTotals ?? {}).reduce((sum, count) => sum + count, 0);

export function cycleText(goal: GoalRecord): string {
  const count = goal.cycles.length + foldedCycles(goal);
  return goal.standing ? `${count} ${count === 1 ? "cycle" : "cycles"}, one every ${goal.standing.cadenceMinutes} minutes` : `${count} of ${goal.maxRuns} cycles`;
}

export function goalFacts(goal: GoalRecord, when = (iso: string) => iso): string[] {
  const outcome = goal.outcomes.at(-1), direction = goal.steering.at(-1);
  return [
    ...(direction ? [`Latest of ${goal.steering.length} ${goal.steering.length === 1 ? "direction" : "directions"}: ${direction.text}`] : []),
    ...(goal.reason ? [`Reason: ${goal.reason}`] : []),
    ...(goal.nextCycleAt ? [`Next cycle due ${when(goal.nextCycleAt)}`] : []),
    ...(goal.nextBase ? [`Next cycle starts from cycle ${goal.nextBase.cycle}. ${goal.nextBase.reason}`] : []),
    ...(goal.activeTeamId || !goal.standing ? [`Time limit ${when(goal.deadlineAt)}`] : []),
    ...(outcome ? [`Recorded outcome: ${outcome.result} · ${outcome.summary}`] : []),
  ];
}

export function boundText({ atLeast, atMost, unit }: MetricBound): string {
  const range = atLeast !== undefined && atMost !== undefined ? `${atLeast} to ${atMost}` : atLeast !== undefined ? `at least ${atLeast}` : `at most ${atMost}`;
  return unit === undefined ? range : `${range} ${unit}`;
}

export function metricLines(view: MetricReadings | undefined): string[] {
  if (!view) return ["The metric values could not be read."];
  const missing = [
    ...(view.omittedSeries ? [`  ${view.omittedSeries} more ${view.omittedSeries === 1 ? "metric is" : "metrics are"} not shown.`] : []),
    ...(view.omittedValues ? [`  ${view.omittedValues} more ${view.omittedValues === 1 ? "value was" : "values were"} not kept.`] : []),
    ...(view.dropped ? [`  The values of ${view.dropped} earlier ${view.dropped === 1 ? "cycle" : "cycles"} were discarded.`] : []),
  ];
  if (view.series.length === 0) return missing.length ? ["No metric values are kept.", ...missing] : ["No reviewed cycle reported a metric."];
  const lines = view.series.map(series => {
    const latest = series.points.at(-1)!;
    const bounds = (latest.bounds ?? []).map(bound => `bound ${boundText(bound)}`);
    return `  ${series.name} (${series.label ?? `command ${series.command.slice(0, 12)}`}): ${latest.value} in cycle ${latest.cycle} · ${bounds.join(" · ") || "no bound"}`;
  });
  return ["Latest metric values the project's checks reported:", ...lines, ...missing];
}
