import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unseal, writeSealed } from "./vault.js";

export const CONTEXT_PACK_FILE = "context-pack.sealed";

export const contextPackDeliverySchema = z.strictObject({
  schemaVersion: z.number().int().min(1),
  packHash: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(0),
  text: z.string().optional(),
});

export type ContextPackDelivery = z.infer<typeof contextPackDeliverySchema>;

export function writeSessionContextPack(dir: string, key: Buffer, sessionId: string, delivery: ContextPackDelivery) {
  const parsed = contextPackDeliverySchema.parse(delivery);
  writeSealed(join(dir, CONTEXT_PACK_FILE), key, `${sessionId}:context-pack`, parsed);
}

export function readSessionContextPack(dir: string, key: Buffer, sessionId: string): ContextPackDelivery | undefined {
  const file = join(dir, CONTEXT_PACK_FILE);
  if (!existsSync(file)) return undefined;
  return contextPackDeliverySchema.parse(unseal<unknown>(key, `${sessionId}:context-pack`, readFileSync(file, "utf8")));
}
