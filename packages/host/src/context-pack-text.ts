import { createHash } from "node:crypto";
import { canonicalJson } from "./evidence/crypto.js";

export const CONTEXT_PACK_SCHEMA_VERSION = 2;

export type ContextPackRecord = { schemaVersion: number; packHash: string; bytes: number };
export type ContextPackDelivery = ContextPackRecord & { text?: string };

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function roundTrip(value: unknown): unknown {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("A context pack must be a JSON value");
  return JSON.parse(encoded);
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
  return value;
}

export function contextPackText(pack: unknown): string {
  return JSON.stringify(sorted(roundTrip(pack)), null, 2) + "\n";
}

export function contextPackHash(pack: unknown): string {
  const copy = roundTrip(pack);
  if (!isObject(copy)) throw new TypeError("A context pack must be a JSON object");
  delete copy.packHash;
  return createHash("sha256").update(canonicalJson(copy), "utf8").digest("hex");
}

export function sealContextPack(pack: unknown): { pack: JsonObject; text: string; record: ContextPackRecord } {
  const copy = roundTrip(pack);
  if (!isObject(copy)) throw new TypeError("A context pack must be a JSON object");
  delete copy.packHash;
  const packHash = contextPackHash(copy);
  const sealed = sorted({ ...copy, packHash }) as JsonObject;
  const text = contextPackText(sealed);
  const schemaVersion = typeof sealed.schemaVersion === "number" ? sealed.schemaVersion : CONTEXT_PACK_SCHEMA_VERSION;
  return { pack: sealed, text, record: { schemaVersion, packHash, bytes: Buffer.byteLength(text, "utf8") } };
}

export function deliveredContextPack(record: ContextPackRecord | undefined, value: unknown): ContextPackDelivery | undefined {
  if (!record) return undefined;
  try {
    if (isObject(value) && contextPackHash(value) === record.packHash) return { ...record, text: contextPackText(value) };
  } catch {}
  return { ...record };
}
