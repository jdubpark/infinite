import { HttpSpritesApi } from "./api.js";
import { SpriteBudget } from "./budget.js";
import type { SpritesConfig } from "./config.js";
import { SpriteLedger } from "./ledger.js";
import { SpriteSweep } from "./sweep.js";
import { readSpritesToken } from "./token.js";
import type { SpritesApi } from "./types.js";

export class SpritesService {
  readonly api: SpritesApi;
  readonly ledger: SpriteLedger;
  readonly gate: SpriteBudget;
  private readonly sweep: SpriteSweep;

  constructor(config: SpritesConfig, stateDir: string, key: Buffer) {
    this.api = new HttpSpritesApi(config, readSpritesToken(config.tokenPath));
    this.ledger = new SpriteLedger(stateDir, key, config.namePrefix);
    this.gate = new SpriteBudget(config, this.ledger, this.api);
    this.sweep = new SpriteSweep(config, this.ledger, this.api);
  }

  start() {
    this.gate.start();
    this.sweep.start();
  }

  close() {
    this.gate.close();
    this.sweep.close();
  }

  status() {
    return this.gate.status();
  }
}
