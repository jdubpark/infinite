import { isDeepStrictEqual } from "node:util";
import { autonomyOf } from "./autonomy.js";
import { evaluatorProfiles } from "./evaluator-profiles.js";
import { recordDigestFor, registerDigestFor } from "./objective-digest.js";
import { applyIntentReport } from "./objective-intent.js";
import { INTENT_OPS, rebuildVersion } from "./objective-record.js";
import type { ObjectiveRecord } from "./objective-types.js";
import { limitFallbackEligibility } from "./team-diagnostics.js";
import type { TeamCommand } from "./team-types.js";
import type { Stored } from "./teams.js";

function replayAdvisoryIntent(record: ObjectiveRecord, latest: ObjectiveRecord, configured: readonly TeamCommand[],
  { run, intentCheck: state }: Stored) {
  if (run.intentCheck === "off" && !state) return record;
  if (run.intentCheck !== "on" || !run.lineup || state?.status !== "done" || state.reason ||
      state.revision !== run.revision || state.decisionId || state.correctedMemberId || !state.checkerMemberId) return;
  const plan = run.members.find(member => member.memberId === state.planMemberId);
  const checker = run.members.find(member => member.memberId === state.checkerMemberId);
  if (plan?.role !== "project-manager" || plan.status !== "stopped" || plan.report?.kind !== "plan" || plan.runId !== run.id ||
      plan.revision !== run.revision || !plan.modelProfile || plan.modelProfile.provider !== (plan.provider ?? run.provider) ||
      checker?.role !== "intent-checker" || checker.status !== "stopped" || checker.runId !== run.id || checker.revision !== run.revision ||
      !checker.modelProfile || checker.modelProfile.provider !== (checker.provider ?? run.provider) ||
      !evaluatorProfiles(run.lineup).some(profile => isDeepStrictEqual(profile, checker.modelProfile)) ||
      limitFallbackEligibility(run, checker.role, plan.memberId)?.(checker.modelProfile) !== true) return;
  const report = checker.report;
  if (report?.kind !== "intent-check" || report.criteria?.length || report.outOfScope?.length ||
      report.items.some(item => item.disposition !== "assume" || item.criticality === "outcome")) return;
  const entry = latest.log[record.log.length];
  if (entry?.op !== INTENT_OPS.applied || entry.target !== run.id || entry.handle !== checker.memberId ||
      entry.version !== record.version + 1 || !(Date.parse(run.createdAt) <= Date.parse(entry.at) &&
      Date.parse(entry.at) <= Date.parse(run.updatedAt))) return;
  const applied = applyIntentReport(record, report, {
    runId: run.id, revision: run.revision, mode: autonomyOf(run), checkerMemberId: checker.memberId,
    decisionId: "unused", goal: true, configured, at: entry.at, screened: state.screened,
  });
  if (applied.decision || Object.values(applied.dropped).some(Boolean) ||
      !isDeepStrictEqual(record.questions, applied.record.questions) || !isDeepStrictEqual(record.criteria, applied.record.criteria) ||
      !isDeepStrictEqual(entry, applied.record.log.at(-1))) return;
  return applied.record;
}

export function relayObjectiveVersion(latest: ObjectiveRecord, configured: readonly TeamCommand[], pair: readonly Stored[]) {
  const version = pair[0]?.run.goal?.record?.version;
  if (pair.length !== 2 || !version || latest.version < version || latest.version > version + pair.length) return;
  try {
    let record = version === latest.version ? latest : rebuildVersion(latest, version);
    for (const stored of pair) {
      const digest = { ...recordDigestFor(record, configured), register: registerDigestFor(record) };
      if (digest.register.omitted || !isDeepStrictEqual(stored.run.goal?.record, digest)) return;
      const next = replayAdvisoryIntent(record, latest, configured, stored);
      if (!next) return;
      record = next;
    }
    if (isDeepStrictEqual(record, latest)) return version;
  } catch {
    return;
  }
}
