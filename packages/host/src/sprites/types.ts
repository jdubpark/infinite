
export type SpriteOwner =
  | { kind: "team-member"; runId: string; memberId: string }
  | { kind: "check"; checkId: string; runId?: string }
  | { kind: "golden"; key: string };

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

export interface SpriteSummary {
  name: string;
  status: string;
  labels: string[];
  createdAt?: string;
}

export interface SpriteCreateInput {
  name: string;
  labels?: string[];
  imageUrl?: string;
  autoIdle?: false;
}

export interface SpriteForkInput {
  name: string;
  labels?: string[];
}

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
  partial: boolean;
  buckets: SpriteUsageBucket[];
}

export interface SpritesApi {
  listSprites(prefix: string): Promise<SpriteSummary[]>;
  getSprite(name: string): Promise<SpriteSummary | undefined>;
  createSprite(input: SpriteCreateInput): Promise<SpriteSummary>;
  forkSprite(source: string, checkpointId: string, input: SpriteForkInput): Promise<SpriteSummary>;
  checkpoint(name: string, id: string, comment?: string): Promise<void>;
  deleteSprite(name: string): Promise<void>;
  setConnectorToken(connectorId: string, accessToken: string): Promise<void>;
  usage(input: { start: string; end?: string; groupBySprite?: boolean }): Promise<SpriteUsageReport>;
}

export type SpriteHoldCause = "count" | "budget" | "unmeasured";

export type SpriteAdmission =
  | { admitted: true }
  | { admitted: false; cause: SpriteHoldCause; detail: string };

export interface SpriteGate {
  admit(owner: SpriteOwner): SpriteAdmission;
}

export interface SpriteHoldAlert {
  cause: SpriteHoldCause;
  detail: string;
  since: string;
}
