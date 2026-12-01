import { createHash } from "node:crypto";
import { canonicalJson } from "./evidence/crypto.js";
import type { PinLookup } from "./git-stream.js";
import type { Criterion } from "./objective-types.js";

export const PIN_LIMITS = { reads: 72 } as const;

export type PinState = "holds" | "changed" | "missing" | "not-regular" | "capped" | "unreadable" | "not-run" | "unverified";
export type PinEntry = { path: string; state: PinState };
export type PinResult = { head: string; criteria: Record<string, { pinDigest: string; entries: PinEntry[] }> };
export type PinOutcome = PinLookup | { state: "capped" } | { state: "not-run" };
export type PinPlan = { id: string; pinDigest: string; pinned: NonNullable<Criterion["pinned"]> };

export function pinDigest(pinned: NonNullable<Criterion["pinned"]>): string {
  return createHash("sha256").update(canonicalJson(pinned)).digest("hex");
}

export function pinPlans(criteria: readonly Criterion[]): PinPlan[] {
  const plans: PinPlan[] = [];
  for (const criterion of criteria) {
    if (criterion.state !== "active" || criterion.pinned === undefined || criterion.pinned.length === 0) continue;
    plans.push({ id: criterion.id, pinDigest: pinDigest(criterion.pinned), pinned: criterion.pinned });
  }
  return plans;
}

export function splitPinPaths(plans: readonly PinPlan[]): { read: string[]; capped: string[] } {
  const paths = [...new Set(plans.flatMap(plan => plan.pinned.map(item => item.path)))];
  return { read: paths.slice(0, PIN_LIMITS.reads), capped: paths.slice(PIN_LIMITS.reads) };
}

function stateOf(pin: NonNullable<Criterion["pinned"]>[number], outcome: PinOutcome | undefined): PinState {
  if (outcome === undefined || outcome.state === "not-run") return "not-run";
  if (outcome.state === "regular") return outcome.mode === pin.mode && outcome.blob === pin.blob ? "holds" : "changed";
  return outcome.state;
}

export function pinResultOf(
  head: string,
  plans: readonly PinPlan[],
  outcomes: ReadonlyMap<string, PinOutcome>,
  live: ReadonlyMap<string, string> | undefined,
): PinResult {
  const criteria: PinResult["criteria"] = {};
  for (const plan of plans) {
    const verified = live?.get(plan.id) === plan.pinDigest;
    criteria[plan.id] = {
      pinDigest: plan.pinDigest,
      entries: plan.pinned.map(pin => ({ path: pin.path, state: verified ? stateOf(pin, outcomes.get(pin.path)) : "unverified" })),
    };
  }
  return { head, criteria };
}

export function pinReason(criterion: Pick<Criterion, "id" | "pinned">, head: string, pins: PinResult | undefined): "pinned-changed" | "pin-unverified" | undefined {
  const pinned = criterion.pinned ?? [];
  if (pinned.length === 0) return undefined;
  const found = pins?.head === head ? pins.criteria[criterion.id] : undefined;
  if (found === undefined || found.pinDigest !== pinDigest(pinned)) return "pin-unverified";
  if (!pinned.every(pin => found.entries.filter(entry => entry.path === pin.path).length === 1)) return "pin-unverified";
  if (found.entries.some(entry => entry.state === "changed" || entry.state === "missing" || entry.state === "not-regular")) return "pinned-changed";
  return found.entries.every(entry => entry.state === "holds") ? undefined : "pin-unverified";
}
