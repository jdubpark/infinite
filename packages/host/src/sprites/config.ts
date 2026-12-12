import { isAbsolute } from "node:path";
import { z } from "zod";

// Sprites 2 settings for running background team members and checks in Fly Sprites.
// The host is the control plane: it creates every Sprite it uses, records each one in its
// ledger, and enforces the owner's monthly budget and concurrency cap itself, because
// Sprites 2 has no hard spend cap. See docs/sprites.md.

const connectorId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "sprites connector IDs are the IDs the Sprites API returned");
const rate = z.number().finite().nonnegative();

export const spritesConfigSchema = z.object({
  apiUrl: z.url().refine((value) => new URL(value).protocol === "https:", "sprites.apiUrl must use https").default("https://api.sprites.dev"),
  // Value of the Sprites-Api-Beta header that selects the Sprites 2 API.
  apiVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default("2026-12-01"),
  // Root-owned file holding the organization's Sprites 2 token (fm2_...).
  tokenPath: z.string().refine(isAbsolute, "sprites.tokenPath must be absolute"),
  // Every Sprite the host creates is named with this prefix; the orphan sweep only ever
  // deletes Sprites that carry it.
  namePrefix: z.string().regex(/^[a-z][a-z0-9-]{0,19}-$/, "sprites.namePrefix must be lowercase letters, digits and hyphens ending in a hyphen").default("inf-"),
  maxSprites: z.number().int().min(1).max(256).default(32),
  monthlyBudgetUsd: z.number().positive().max(100_000).default(300),
  // A prefixed Sprite with no live ledger owner is deleted after this grace period.
  orphanGraceMinutes: z.number().int().min(5).max(7 * 24 * 60).default(60),
  // US dollar rates from `ssh ORG@sprites.dev pricing`. The API has no pricing endpoint.
  pricing: z.object({
    cpuPerHour: rate,
    ramPerGibHour: rate,
    hotStoragePerGibHour: rate,
    coldStoragePerGibHour: rate,
  }).strict(),
  // Gateway connectors that hold subscription credentials for Sprite members.
  connectors: z.object({
    claude: connectorId.optional(),
    agyCloudCode: connectorId.optional(),
    agyUserInfo: connectorId.optional(),
  }).strict().default({}),
}).strict();

export type SpritesConfig = z.infer<typeof spritesConfigSchema>;
