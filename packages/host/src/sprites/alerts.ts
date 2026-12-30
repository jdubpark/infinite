import type { AgyTokenAlert, AgyTokenRefresher } from "./provider-tokens.js";
import type { SpriteBudget } from "./budget.js";
import type { SpriteIdleBreaker } from "./idle-breaker.js";
import type { SpriteLaunchStore } from "./launch-store.js";
import type { SpriteHoldAlert } from "./types.js";

export type SpriteAlert = ({ kind: "hold" } & SpriteHoldAlert) | ({ kind: "agy" } & AgyTokenAlert) | { kind: "quarantine" };

export class SpriteAlertFeed {
  private readonly gate: Pick<SpriteBudget, "alerts" | "status">;
  private readonly agy?: Pick<AgyTokenRefresher, "alerts" | "failing">;
  private readonly launches?: Pick<SpriteLaunchStore, "takeQuarantineAlert">;
  private readonly idleBreaker?: Pick<SpriteIdleBreaker, "isTripped" | "state">;
  private announcedBreakerAt?: string;

  constructor(
    gate: Pick<SpriteBudget, "alerts" | "status">,
    agy?: Pick<AgyTokenRefresher, "alerts" | "failing">,
    launches?: Pick<SpriteLaunchStore, "takeQuarantineAlert">,
    idleBreaker?: Pick<SpriteIdleBreaker, "isTripped" | "state">,
  ) {
    this.gate = gate;
    this.agy = agy;
    this.launches = launches;
    this.idleBreaker = idleBreaker;
  }

  alerts(): SpriteAlert[] {
    const holds = this.gate.alerts().map(alert => ({ kind: "hold" as const, ...alert }));
    const hasIdleHold = holds.some(alert => alert.cause === "idle-policy");
    const extra: SpriteAlert[] = [];
    if (this.idleBreaker) {
      const state = this.idleBreaker.state();
      if (!state.tripped) {
        this.announcedBreakerAt = undefined;
      } else if (!hasIdleHold && this.gate.status().hold?.cause !== "idle-policy" && this.announcedBreakerAt !== state.trippedAt) {
        this.announcedBreakerAt = state.trippedAt ?? "tripped";
        extra.push({
          kind: "hold",
          cause: "idle-policy",
          detail: "An unexpected Sprite suspend tripped the substrate idle circuit breaker.",
          since: state.trippedAt ?? new Date().toISOString(),
        });
      }
    }
    return [
      ...holds,
      ...extra,
      ...(this.agy?.alerts() ?? []).map(alert => ({ kind: "agy" as const, ...alert })),
      ...(this.launches?.takeQuarantineAlert() ? [{ kind: "quarantine" as const }] : []),
    ];
  }

  active(alert: SpriteAlert): boolean {
    if (alert.kind === "quarantine") return true;
    if (alert.kind === "hold") {
      if (this.gate.status().hold?.cause === alert.cause) return true;
      return alert.cause === "idle-policy" && this.idleBreaker?.isTripped() === true;
    }
    return this.agy?.failing() === true;
  }
}
