// Shared contract for the Sprites 2 integration. The API client, ledger, budget gate,
// orphan sweep and provider token refresher are written against these types.

// Who a Sprite belongs to. Every Sprite the host creates has exactly one owner.
export type SpriteOwner =
  | { kind: "team-member"; runId: string; memberId: string }
  | { kind: "check"; checkId: string; runId?: string }
  | { kind: "golden"; key: string };

// creating: the host asked Sprites to create or fork it and has not confirmed it exists.
// live: it exists and its owner still needs it.
// retiring: its owner finished; the host deletes it once retireAfter passes.
// deleted: the host confirmed deletion (or a 404). Kept for the month's accounting.
export type SpriteLedgerState = "creating" | "live" | "retiring" | "deleted";

export interface SpriteRecord {
  name: string;
  owner: SpriteOwner;
  state: SpriteLedgerState;
  createdAt: string;
  updatedAt: string;
  retireAfter?: string;
  deletedAt?: string;
}

// A Sprite as the Sprites API reports it, reduced to what the host uses.
export interface SpriteSummary {
  name: string;
  status: string;
  labels: string[];
  createdAt?: string;
}

export interface SpriteCreateInput {
  name: string;
  labels?: string[];
  // Custom image, e.g. "ubuntu:24.04" for check runners. Omit for the platform default.
  imageUrl?: string;
  // false keeps the Sprite running with no client connected. Member Sprites need it: a Sprite
  // otherwise warm-stops 30 s after its last connection and loses its processes.
  autoIdle?: false;
}

export interface SpriteForkInput {
  name: string;
  labels?: string[];
}

// One usage bucket from GET /v1/usage. Field names follow the API, camel-cased.
export interface SpriteUsageBucket {
  spriteRef?: string;
  cpuTimeSec: number;
  reservedMemoryByteSec: number;
  hotStorageByteSec: number;
  storageByteSec: number;
  imageStorageByteSec?: number;
}

export interface SpriteUsageReport {
  start: string;
  end: string;
  // True when the period runs past the last settled minute or a measurement is missing.
  partial: boolean;
  buckets: SpriteUsageBucket[];
}

export interface SpritesApi {
  listSprites(prefix: string): Promise<SpriteSummary[]>;
  getSprite(name: string): Promise<SpriteSummary | undefined>;
  createSprite(input: SpriteCreateInput): Promise<SpriteSummary>;
  forkSprite(source: string, checkpointId: string, input: SpriteForkInput): Promise<SpriteSummary>;
  checkpoint(name: string, id: string, comment?: string): Promise<void>;
  // Idempotent: a Sprite that is already gone counts as deleted.
  deleteSprite(name: string): Promise<void>;
  // Replaces the credential a custom API connector injects. The token never leaves the host
  // except in this request body.
  setConnectorToken(connectorId: string, accessToken: string): Promise<void>;
  usage(input: { start: string; end?: string; groupBySprite?: boolean }): Promise<SpriteUsageReport>;
}

export type SpriteHoldCause = "count" | "budget" | "unmeasured";

export type SpriteAdmission =
  | { admitted: true }
  | { admitted: false; cause: SpriteHoldCause; detail: string };

// Launch admission for new Sprites. A hold never stops a running Sprite.
export interface SpriteGate {
  admit(owner: SpriteOwner): SpriteAdmission;
}

// Raised to the owner once per hold until the gate opens again.
export interface SpriteHoldAlert {
  cause: SpriteHoldCause;
  detail: string;
  since: string;
}
