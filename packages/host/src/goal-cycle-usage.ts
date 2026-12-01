import type { GoalCycle, ProductGoal } from "./goal-types.js";
import { emptyRollup, type StoredRollup, type UsageRollup } from "./team-usage.js";

export const ceilingOf = (goal: ProductGoal) => goal.ceilingAt ?? new Date(Date.parse(goal.createdAt) + (goal.maxTotalMinutes ?? goal.maxMinutes) * 60000).toISOString();
export const cycleUsageSnapshot = (usage: UsageRollup) => ({ ...usage.total, ...usage });
export function snapshotRollup(cycle: GoalCycle): StoredRollup {
  const snapshot = cycle.usage;
  if (snapshot?.total && snapshot.byProfile && snapshot.byProvider && Number.isInteger(snapshot.unmeasuredMembers))
    return { total: snapshot.total, byProfile: snapshot.byProfile, byProvider: snapshot.byProvider, unmeasuredMembers: snapshot.unmeasuredMembers };
  const rollup = emptyRollup(cycle.memberCount);
  if (snapshot) rollup.total = { cost: snapshot.cost, tokens: snapshot.tokens, messages: snapshot.messages, pricing: { ...snapshot.pricing, catalog: snapshot.pricing.catalog ?? 0 } };
  return rollup;
}
