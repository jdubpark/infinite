import { emptyDigest, field, hostDigest, listOf, withClaims, type ClaimInput, type CrossingDigest } from "./crossing-digest.js";
import { fitGoalDigest, nextGoalDigest, type CriterionInput, type GoalDigest, type HistoryLineInput } from "./goal-digest.js";
import { leftBehind } from "./goal-parent.js";
import { foldedCycles, isReviewed, maxPreviousWork } from "./goal-standing.js";
import type { GoalCycle, ProductGoal } from "./goal-types.js";
import { decisionAuthorityQuestion, type TeamView } from "./team-types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEAD_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CODE_RE = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_PREVIOUS_WORK_CHARS = 2000;
const ENDED_CYCLE_STATUSES = new Set(["ready-for-review", "merged", "no-change", "blocked", "cancelled"]);

function safeCodePointTruncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > maxChars) break;
    out += ch;
  }
  const trimmed = out.replace(/\s+\S*$/, "").trimEnd();
  return trimmed.length > 0 ? trimmed : out;
}

function fitCarryForwardSections(header: string, groups: { prefix: string; items: string[]; separator: string }[]): string {
  const lines: string[] = [header];
  let currentLength = header.length;
  for (const group of groups) {
    if (!group.items.length) continue;
    const fullLine = `${group.prefix}${group.items.join(group.separator)}`;
    if (currentLength + 1 + fullLine.length <= MAX_PREVIOUS_WORK_CHARS) {
      lines.push(fullLine);
      currentLength += 1 + fullLine.length;
      continue;
    }
    let partial = group.prefix;
    let added = 0;
    for (const item of group.items) {
      const piece = added === 0 ? item : `${group.separator}${item}`;
      if (currentLength + 1 + partial.length + piece.length > MAX_PREVIOUS_WORK_CHARS) break;
      partial += piece;
      added++;
    }
    if (added > 0) lines.push(partial);
    break;
  }
  return lines.length > 1 ? lines.join("\n") : safeCodePointTruncate(header, MAX_PREVIOUS_WORK_CHARS);
}

export type GoalDigestOrigin = { cycle: number; status: string };

function rejectedGoalDigest(): GoalDigest {
  return {
    v: 0,
    cycle: 0,
    history: [],
    touched: [],
    failures: [],
    decisions: [],
    open: [],
    handles: { runId: "" },
    outsideContent: false,
    omitted: { cycles: 0, touched: 0, failures: 0, decisions: 0, open: 0, criteria: 0 },
  } as unknown as GoalDigest;
}

function isDigestEligibleCycle(goal: ProductGoal, cycle: GoalCycle): boolean {
  if (goal.standing) return cycle.class !== undefined && cycle.settledAt !== undefined;
  return cycle.finishedAt !== undefined || ENDED_CYCLE_STATUSES.has(cycle.status);
}

function persistedCycleStatus(raw: unknown, targetCycle: number): string | undefined {
  let bound = targetCycle;
  for (const row of listOf(field(raw, "history"))) {
    const cycle = field(row, "cycle");
    const status = field(row, "status");
    const line = field(row, "line");
    if (typeof cycle !== "number" || !Number.isSafeInteger(cycle) || cycle < 1 || cycle > bound) continue;
    if (typeof status !== "string" || !CODE_RE.test(status) || typeof line !== "string") continue;
    if (cycle === targetCycle) return status;
    bound = cycle - 1;
  }
  return undefined;
}

function digestMatchesGoal(goal: ProductGoal, digest: GoalDigest, rawDigest: unknown, origin?: GoalDigestOrigin): boolean {
  const endedCycles = goal.cycles.filter(item => isDigestEligibleCycle(goal, item));
  const maxCycle = Math.max(foldedCycles(goal), ...endedCycles.map(item => item.cycle));
  if (digest.cycle > maxCycle) return false;
  const validOrigin = origin && origin.cycle === digest.cycle && typeof origin.status === "string" && CODE_RE.test(origin.status) ? origin.status : undefined;
  if (origin && origin.cycle === digest.cycle && validOrigin === undefined) return false;
  const settledRowStatus = persistedCycleStatus(rawDigest, digest.cycle) ?? digest.history.find(row => row.cycle === digest.cycle)?.status;
  if (validOrigin !== undefined && settledRowStatus !== undefined && validOrigin !== settledRowStatus) return false;
  const settledStatus = validOrigin ?? settledRowStatus;
  const settledReviewed = settledStatus ? isReviewed({ status: settledStatus }) : undefined;
  if (digest.handles.reviewedHead !== undefined && settledReviewed === false) return false;
  const retained = goal.cycles.find(item => item.cycle === digest.cycle);
  if (retained) {
    if (!isDigestEligibleCycle(goal, retained) || retained.teamId !== digest.handles.runId) return false;
    const expectedHead = isReviewed(retained) && retained.headCommit && HEAD_RE.test(retained.headCommit) ? retained.headCommit : undefined;
    if (digest.handles.reviewedHead !== undefined) {
      if (expectedHead === undefined || digest.handles.reviewedHead !== expectedHead) return false;
    } else if (expectedHead !== undefined && (goal.standing || settledStatus !== "blocked")) {
      return false;
    }
  }
  return true;
}

export function readGoalDigest(goal: ProductGoal, origin?: GoalDigestOrigin): GoalDigest | undefined {
  if (goal.digest === undefined) return undefined;
  const fitted = fitGoalDigest(goal.digest);
  return fitted && digestMatchesGoal(goal, fitted, goal.digest, origin) ? fitted : undefined;
}

function inferLegacyOrigin(
  stored: { goal: ProductGoal; endedAs?: { teamId?: unknown; status?: unknown; headCommit?: unknown } },
  fitted: GoalDigest,
): GoalDigestOrigin | undefined {
  const rowStatus = persistedCycleStatus(stored.goal.digest, fitted.cycle) ?? fitted.history.find(item => item.cycle === fitted.cycle)?.status;
  if (rowStatus !== undefined) return { cycle: fitted.cycle, status: rowStatus };
  const retained = stored.goal.cycles.find(item => item.cycle === fitted.cycle);
  if (!retained || retained.teamId !== fitted.handles.runId) return undefined;
  const rawEndedAs = stored.endedAs?.teamId === retained.teamId && typeof stored.endedAs.status === "string" && ENDED_CYCLE_STATUSES.has(stored.endedAs.status)
    ? stored.endedAs.status
    : undefined;
  const rawRetained = typeof retained.status === "string" && ENDED_CYCLE_STATUSES.has(retained.status)
    ? retained.status
    : undefined;
  const compatible = (status: string | undefined): GoalDigestOrigin | undefined => {
    if (!status) return undefined;
    const reviewed = isReviewed({ status });
    if (fitted.handles.reviewedHead !== undefined && !reviewed) return undefined;
    if (fitted.handles.reviewedHead === undefined && reviewed) return undefined;
    const candidate = { cycle: fitted.cycle, status };
    return digestMatchesGoal(stored.goal, fitted, stored.goal.digest, candidate) ? candidate : undefined;
  };
  return compatible(rawEndedAs) ?? compatible(rawRetained);
}

export function normalizeStoredGoalDigest(stored: {
  goal: ProductGoal;
  digestOrigin?: GoalDigestOrigin;
  endedAs?: { teamId: string; status: string; headCommit?: string };
}): void {
  if (stored.goal.digest === undefined) return;
  const fitted = fitGoalDigest(stored.goal.digest);
  if (!fitted) return;
  const hasOrigin = stored.digestOrigin?.cycle === fitted.cycle;
  const candidate = hasOrigin ? stored.digestOrigin : inferLegacyOrigin(stored, fitted);
  if (digestMatchesGoal(stored.goal, fitted, stored.goal.digest, candidate)) {
    stored.goal.digest = fitted;
    if (!hasOrigin && candidate) stored.digestOrigin = candidate;
  } else {
    stored.goal.digest = rejectedGoalDigest();
  }
}

export function withValidGoalDigest(goal: ProductGoal, origin?: GoalDigestOrigin): ProductGoal {
  const copy = structuredClone(goal);
  if (copy.digest === undefined) return copy;
  const fitted = readGoalDigest(copy, origin);
  if (fitted) copy.digest = fitted;
  else delete copy.digest;
  return copy;
}

function normalizeCode(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleaned) return "";
  return (/^[a-z]/.test(cleaned) ? cleaned : `s-${cleaned}`).slice(0, 64);
}

function safeRepoReadPath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("://")) return false;
  return !value.split("/").includes("..");
}

function changeOp(status: "added" | "modified" | "removed" | "renamed"): "added" | "removed" | "changed" {
  if (status === "added") return "added";
  if (status === "removed") return "removed";
  return "changed";
}

function cycleOutcome(status: string): CrossingDigest["outcome"] {
  if (status === "ready-for-review" || status === "merged" || status === "no-change") return "complete";
  if (status === "blocked") return "failed";
  return "partial";
}

export function buildCrossingDigest(cycle: GoalCycle, team?: TeamView): CrossingDigest {
  const status = team?.status ?? cycle.status;
  const outcome = cycleOutcome(status);
  const changed = team?.changes?.files?.length
    ? team.changes.files.map(file => ({ path: file.path, op: changeOp(file.status) }))
    : [...new Set((team?.tasks ?? []).flatMap(task => task.changedPaths?.paths ?? []))].map(path => ({ path, op: "changed" as const }));
  const readSources = [
    ...(team?.discovery?.tasks ?? []).flatMap(task => (task.evidence ?? []).map(item => item.source)),
    ...(team?.noChange?.evidence ?? []).map(item => item.source),
  ].filter(safeRepoReadPath);
  const read = [...new Set(readSources)];
  const failures: NonNullable<Parameters<typeof hostDigest>[0]["failures"]> = [];
  for (const check of team?.checks ?? []) {
    if (check.status !== "failed" && check.status !== "interrupted") continue;
    const commandText = [check.command.command, ...check.command.args].join(" ");
    failures.push({
      signal: `${commandText} (${check.status})`,
      where: commandText,
      class: "check",
    });
  }
  if (team?.blockCode || team?.stopReason || cycle.deadlineStop || status === "blocked") {
    failures.push({
      signal: team?.reason ?? cycle.reason ?? team?.blockCode ?? team?.stopReason ?? "cycle stopped",
      where: `cycle-${cycle.cycle}`,
      class: team?.stopReason || cycle.deadlineStop ? "stop" : "refusal",
    });
  }
  const base = hostDigest({ outcome, changed, read, failures }) ?? emptyDigest("partial")!;
  const decisions = (team?.decisions ?? [])
    .filter(item => item.answer && item.revision === (team?.revision ?? item.revision))
    .map(item => ({ what: decisionAuthorityQuestion(item), why: item.answer! }));
  const open = [
    ...(team?.decisions ?? []).filter(item => !item.answer).map(item => `Open decision: ${decisionAuthorityQuestion(item)}`),
    ...(team?.review?.verdict === "changes-requested" ? [`Review changes requested: ${team.review.summary}`] : []),
  ];
  if (!decisions.length && !open.length) return base;
  const claims: ClaimInput = {
    ...(decisions.length ? { decisions } : {}),
    ...(open.length ? { open } : {}),
  };
  return withClaims(base, claims) ?? base;
}

export function advanceGoalDigest(goal: ProductGoal, cycle: GoalCycle, team?: TeamView, origin?: GoalDigestOrigin): GoalDigest | undefined {
  if (!UUID_RE.test(cycle.teamId)) return undefined;
  const run = buildCrossingDigest(cycle, team);
  const reviewed = isReviewed(cycle);
  const rawHead = team?.headCommit ?? cycle.headCommit;
  const reviewedHead = reviewed && rawHead && HEAD_RE.test(rawHead) ? rawHead : undefined;
  const status = normalizeCode(team?.status ?? cycle.status) || "settled";
  const blockCode = normalizeCode(team?.blockCode);
  const line: HistoryLineInput = cycle.brief
    ? { kind: "brief", title: cycle.brief.title, expectedOutcome: cycle.brief.expectedOutcome }
    : {
        kind: "stop",
        ...(blockCode ? { blockCode } : {}),
        stopClass: normalizeCode(team?.stopReason ?? cycle.class ?? cycle.status) || "settled",
      };
  const criteria: CriterionInput[] | undefined = cycle.assessment
    ? cycle.assessment.criteria.map(item => ({ criterion: item.id, status: item.state }))
    : undefined;
  let previous: GoalDigest | undefined;
  if (goal.digest !== undefined) {
    previous = readGoalDigest(goal, origin);
    if (!previous) return undefined;
  }
  return nextGoalDigest(previous, {
    cycle: cycle.cycle,
    status,
    line,
    run,
    ...(criteria ? { criteria } : {}),
    handles: {
      runId: cycle.teamId,
      ...(reviewedHead ? { reviewedHead } : {}),
    },
    outsideContent: false,
  });
}

export function recordGoalDigest(stored: { goal: ProductGoal; digestOrigin?: GoalDigestOrigin }, cycle: GoalCycle, team?: TeamView): GoalDigest | undefined {
  const prior = readGoalDigest(stored.goal, stored.digestOrigin);
  const next = advanceGoalDigest(stored.goal, cycle, team, stored.digestOrigin);
  if (!next) return undefined;
  stored.goal.digest = next;
  if (!prior || next.cycle > prior.cycle) {
    stored.digestOrigin = { cycle: next.cycle, status: normalizeCode(team?.status ?? cycle.status) || "settled" };
  } else if (stored.digestOrigin?.cycle !== next.cycle) {
    const row = next.history.find(item => item.cycle === next.cycle);
    if (row) stored.digestOrigin = { cycle: next.cycle, status: row.status };
  }
  return next;
}

export function formatPreviousWork(goal: ProductGoal, origin?: GoalDigestOrigin, parentRunId?: string): string[] {
  const reviewedCycles = goal.cycles.filter(isReviewed).slice(-maxPreviousWork);
  const absent = leftBehind(goal, parentRunId).filter(cycle => reviewedCycles.includes(cycle));
  const work = (...carryForward: string[]) => {
    const listed = reviewedCycles.slice(carryForward.length + (absent.length ? 1 : 0) - maxPreviousWork);
    const named = absent.filter(cycle => listed.includes(cycle)).map(cycle => cycle.cycle);
    const note = `This checkout starts from the commit of cycle ${goal.cycles.find(cycle => cycle.teamId === parentRunId)?.cycle}. It does not contain the changes of cycle${named.length === 1 ? "" : "s"} ${named.join(", ")}.`;
    return [...(named.length ? [note] : []), ...listed.map(value =>
      safeCodePointTruncate(`${value.brief?.title ?? `Feature ${value.cycle}`}: ${value.brief?.expectedOutcome ?? "Reviewed change"}`, MAX_PREVIOUS_WORK_CHARS),
    ), ...carryForward];
  };
  const digest = readGoalDigest(goal, origin);
  if (!digest) return work();

  const reviewedNums = new Set(reviewedCycles.map(cycle => cycle.cycle));
  const nonReviewedHistory = digest.history
    .filter(item => !reviewedNums.has(item.cycle))
    .slice(0, 4)
    .map(item => `Cycle ${item.cycle} (${item.status}): ${item.line}`);
  const touched = digest.touched.slice(0, 12).map(item => `${item.path} (${item.op})`);
  const failures = digest.failures.map(item => (item.where ? `[${item.class}] ${item.where}: ${item.signal}` : `[${item.class}] ${item.signal}`));
  const decisions = digest.decisions.map(item => `${item.what} -> ${item.why}`);

  const groups = [
    { prefix: "Recent non-reviewed cycles: ", items: nonReviewedHistory, separator: "; " },
    { prefix: "Touched files: ", items: touched, separator: ", " },
    { prefix: "Unresolved failures: ", items: failures, separator: "; " },
    { prefix: "Decisions: ", items: decisions, separator: "; " },
    { prefix: "Open items: ", items: digest.open, separator: "; " },
  ].filter(group => group.items.length > 0);

  if (!groups.length) return work();
  return work(fitCarryForwardSections(`Carry-forward digest (cycle ${digest.cycle}):`, groups));
}
