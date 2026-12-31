import type { EvidenceTx } from "./types.js";

export const DELIVERY_KINDS = ["intent", "receipt", "refusal", "uncertain", "stale"] as const;

export type PermissionDelivery = {
  seq: number;
  decisionId: string;
  at: string;
  kind: typeof DELIVERY_KINDS[number];
  detail?: string;
  requestId?: string;
  attempt?: number;
};

export type AppendPermissionDeliveryInput = Omit<PermissionDelivery, "seq">;

export type DeliveryRow = {
  seq: number;
  decision_id: string;
  at: string;
  kind: PermissionDelivery["kind"];
  detail: string | null;
  request_id: string | null;
  attempt: number | null;
};

const INPUT_KEYS = new Set(["decisionId", "at", "kind", "detail", "requestId", "attempt"]);
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function migrateDeliveryAttempts(tx: EvidenceTx, table: string): void {
  tx.exec(`ALTER TABLE ${table} ADD COLUMN request_id TEXT`);
  tx.exec(`ALTER TABLE ${table} ADD COLUMN attempt INTEGER`);
  tx.exec(`CREATE INDEX IF NOT EXISTS permission_deliveries_request ON ${table}(request_id, seq)`);
}

export function deliveryInput(input: AppendPermissionDeliveryInput): AppendPermissionDeliveryInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)
    || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) {
    throw new TypeError("A delivery event is required.");
  }
  if (Object.keys(input).some(key => !INPUT_KEYS.has(key))) throw new TypeError("An input contains an unknown field.");
  if (typeof input.decisionId !== "string" || input.decisionId.length === 0) throw new TypeError("decisionId must be non-empty text.");
  if (typeof input.at !== "string" || !TIMESTAMP.test(input.at) || !Number.isFinite(Date.parse(input.at))) {
    throw new TypeError("at must be an ISO timestamp with a timezone.");
  }
  if (!(DELIVERY_KINDS as readonly string[]).includes(input.kind)) throw new TypeError("A delivery event kind is invalid.");
  if (input.detail !== undefined && typeof input.detail !== "string") throw new TypeError("A delivery detail must be text.");
  if (input.requestId !== undefined && (typeof input.requestId !== "string" || input.requestId.length === 0)) {
    throw new TypeError("requestId must be non-empty text.");
  }
  if (input.attempt !== undefined && (!Number.isSafeInteger(input.attempt) || input.attempt < 1)) {
    throw new TypeError("A delivery attempt must be a positive integer.");
  }
  return input;
}

export function deliveryOf(row: DeliveryRow): PermissionDelivery {
  return {
    seq: row.seq,
    decisionId: row.decision_id,
    at: row.at,
    kind: row.kind,
    ...(row.detail === null ? {} : { detail: row.detail }),
    ...(row.request_id === null ? {} : { requestId: row.request_id }),
    ...(row.attempt === null ? {} : { attempt: row.attempt }),
  };
}
