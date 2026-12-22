import { performance } from "node:perf_hooks";
import type { DecisionComparison } from "./permission-decision-review.js";

const RECENT_LIMIT = 20;
type Incident = { decisionId: string; at: string } & (
  | { failure: "comparison" }
  | {
    action: DecisionComparison["action"];
    differences: DecisionComparison["differences"];
    primaryFailure?: DecisionComparison["primary"]["failure"];
    shadowFailure?: DecisionComparison["shadow"]["failure"];
  }
);

export class DecisionMonitor {
  private readonly counts = {
    attempted: 0, pending: 0, allowed: 0,
    primaryUnavailable: 0, shadowUnavailable: 0, comparisonFailures: 0,
    disagreements: 0, routeDisagreements: 0, allowDisagreements: 0,
  };
  private primaryMs = 0;
  private shadowMs = 0;
  private readonly recent: Incident[] = [];

  observe(decisionId: string, pending: Promise<DecisionComparison>): void {
    this.counts.attempted++;
    this.counts.pending++;
    void this.collect(decisionId, pending);
  }

  private async collect(decisionId: string, pending: Promise<DecisionComparison>) {
    const counts = this.counts;
    try {
      const { action, primary, shadow, differences } = await pending;
      this.primaryMs += primary.elapsedMs;
      this.shadowMs += shadow.elapsedMs;
      if (action === "allow") counts.allowed++;
      if (primary.failure) counts.primaryUnavailable++;
      if (shadow.failure) counts.shadowUnavailable++;
      if (differences?.length) counts.disagreements++;
      if (differences?.includes("route")) counts.routeDisagreements++;
      if (differences?.includes("allow")) counts.allowDisagreements++;
      if (primary.failure || shadow.failure || differences?.length) {
        this.recent.unshift({
          decisionId, at: new Date().toISOString(), action, differences: differences && [...differences],
          ...(primary.failure && { primaryFailure: primary.failure }),
          ...(shadow.failure && { shadowFailure: shadow.failure }),
        });
      }
    } catch {
      counts.comparisonFailures++;
      this.recent.unshift({ decisionId, at: new Date().toISOString(), failure: "comparison" });
    } finally {
      counts.pending--;
      if (this.recent.length > RECENT_LIMIT) this.recent.pop();
    }
  }

  snapshot() {
    const completed = this.counts.attempted - this.counts.pending - this.counts.comparisonFailures;
    return {
      startedAt: new Date(performance.timeOrigin).toISOString(),
      ...this.counts,
      primaryMeanMs: completed ? Math.round(this.primaryMs / completed) : null,
      shadowMeanMs: completed ? Math.round(this.shadowMs / completed) : null,
      recent: structuredClone(this.recent),
    };
  }
}
