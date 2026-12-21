import { blobReader } from "./git-stream.js";
import type { Criterion } from "./objective-types.js";
import { pinPlans, pinReason, pinResultOf, splitPinPaths, type PinOutcome, type PinResult } from "./pin-result.js";
import type { TeamCommand } from "./team-types.js";

export type SearchCriterion = {
  criterion: Criterion;
  recordDigest: string;
  owned: boolean;
  shared: boolean;
};

export type SearchPins = { recordDigest: string; result: PinResult };

export async function readSearchPins(
  target: SearchCriterion, cwd: string, commit: string, prefix: TeamCommand | undefined, signal: AbortSignal,
): Promise<SearchPins | undefined> {
  if (target.owned || target.shared) return;
  const plans = pinPlans([target.criterion]);
  const { read, capped } = splitPinPaths(plans);
  if (capped.length || !read.length) return;
  const reader = blobReader(() => prefix);
  const outcomes = new Map<string, PinOutcome>();
  for (const path of read) {
    if (signal.aborted) return;
    const found = await reader.pin(cwd, commit, path, signal);
    if (found.state !== "regular" || found.commit !== commit || found.path !== path) return;
    outcomes.set(path, found);
  }
  if (signal.aborted) return;
  const digests = new Map(plans.map(plan => [plan.id, plan.pinDigest]));
  return { recordDigest: target.recordDigest, result: pinResultOf(commit, plans, outcomes, digests) };
}

export function searchPinsHold(target: SearchCriterion | undefined, commit: string, pins: SearchPins | undefined): boolean {
  if (!target || target.owned || target.shared || !pins || pins.recordDigest !== target.recordDigest) return false;
  return pinReason(target.criterion, commit, pins.result) === undefined;
}
