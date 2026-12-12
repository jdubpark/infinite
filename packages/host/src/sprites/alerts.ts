import type { AgyTokenAlert, AgyTokenRefresher } from "./provider-tokens.js";
import type { SpriteBudget } from "./budget.js";
import type { SpriteHoldAlert } from "./types.js";

export type SpriteAlert = ({ kind: "hold" } & SpriteHoldAlert) | ({ kind: "agy" } & AgyTokenAlert);

export class SpriteAlertFeed {
  constructor(
    private readonly gate: Pick<SpriteBudget, "alerts" | "status">,
    private readonly agy?: Pick<AgyTokenRefresher, "alerts" | "failing">,
  ) {}

  alerts(): SpriteAlert[] {
    return [
      ...this.gate.alerts().map(alert => ({ kind: "hold" as const, ...alert })),
      ...(this.agy?.alerts() ?? []).map(alert => ({ kind: "agy" as const, ...alert })),
    ];
  }

  active(alert: SpriteAlert): boolean {
    return alert.kind === "hold" ? this.gate.status().hold?.cause === alert.cause : this.agy?.failing() === true;
  }
}
