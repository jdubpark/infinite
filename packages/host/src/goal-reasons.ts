import type { LinearTrackingView } from "./linear-types.js";

export const terminal = new Set(["blocked", "ready-for-review", "no-opportunity", "limit-reached", "cancelled", "achieved"]);
export const timeLimitReason = "The approved time limit has expired.";
export const stoppingReason = "The goal is stopping its active team. Existing work will remain available.";
export const ownerStopReason = { pause: "The owner paused this goal. No new work starts until it resumes.", cancel: "The owner cancelled this goal. Existing work remains available." };
export const trackingHoldPrefix = "New work waits for Linear tracking: ";
export const trackingHoldReason = (view: LinearTrackingView | undefined) => `${trackingHoldPrefix}${view?.reason ?? "Linear has not confirmed this goal's issue."}`;
export const repeatedFailuresReason = "Three cycles in a row failed, so this standing goal paused. Review the failed cycles, then resume it to reset the count.";
export const stoppedRunReason = "The active team stopped before producing a reviewed result.";
export const runStoppingReason = "The failed run is still stopping. The next feature starts after it has stopped.";
export const failedRunEvent = (cycle: number, reason: string) => `Feature ${cycle} failed: ${reason} The goal starts its next feature once this run has stopped and nothing of it is unresolved.`;
export const maxExtensionFailures = 3;
export const correctionEvent = (version: number) => `The owner corrected the objective record to version ${version}.`;
export const launchRetryMs = 60_000;
