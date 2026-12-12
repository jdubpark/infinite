import { SpriteAlertFeed } from "./alerts.js";
import { HttpSpritesApi } from "./api.js";
import { SpriteBudget, sealedSpendFloor } from "./budget.js";
import type { SpritesConfig } from "./config.js";
import { GoldenSprites } from "./golden.js";
import { SpriteLaunches, type LaunchOptions } from "./launch-operation.js";
import { SpriteLaunchStore } from "./launch-store.js";
import { SpriteLedger, spriteOwnerLabel } from "./ledger.js";
import { AgyTokenRefresher } from "./provider-tokens.js";
import { SpriteSweep } from "./sweep.js";
import { readSpritesToken } from "./token.js";
import type { SpritesApi } from "./types.js";

export type SpriteHost = Pick<SpritesService, "api" | "ledger" | "gate" | "ownerLabel" | "launches">;

export class SpritesService {
  readonly api: SpritesApi;
  readonly ledger: SpriteLedger;
  readonly gate: SpriteBudget;
  readonly agy?: AgyTokenRefresher;
  readonly feed: SpriteAlertFeed;
  readonly ownerLabel: string;
  readonly launches = { recovered: false, active: new Set<string>() };
  readonly golden: GoldenSprites;
  readonly operations: SpriteLaunches;
  private readonly sweep: SpriteSweep;

  constructor(config: SpritesConfig, stateDir: string, key: Buffer, options?: LaunchOptions) {
    this.api = new HttpSpritesApi(config, readSpritesToken(config.tokenPath));
    this.ledger = new SpriteLedger(stateDir, key, config.namePrefix);
    this.ownerLabel = spriteOwnerLabel(key);
    this.gate = new SpriteBudget(config, this.ledger, this.api, Date.now, sealedSpendFloor(stateDir, key));
    this.golden = new GoldenSprites(this, config.golden);
    this.operations = new SpriteLaunches(this, new SpriteLaunchStore(stateDir, key), options);
    this.sweep = new SpriteSweep(config, this.ledger, this.api, this.ownerLabel, Date.now,
      name => !this.launches.recovered || this.launches.active.has(name));
    const { agyCloudCode, agyUserInfo } = config.connectors;
    if (config.agyTokenCommand && agyCloudCode && agyUserInfo) {
      this.agy = new AgyTokenRefresher({ command: config.agyTokenCommand, api: this.api, connectorIds: [agyCloudCode, agyUserInfo] });
    }
    this.feed = new SpriteAlertFeed(this.gate, this.agy);
  }

  start() {
    this.gate.start();
    void this.operations.recover().catch(() => console.warn("Sprite launch recovery incomplete. Pending reservations remain protected."));
    this.sweep.start();
    this.agy?.start();
  }

  async close(): Promise<void> {
    this.gate.close();
    this.sweep.close();
    await this.agy?.close();
  }

  status() {
    return { ...this.gate.status(), agyReady: this.agy ? this.agy.ready() : null };
  }
}
