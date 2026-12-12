import { isAbsolute } from "node:path";
import { z } from "zod";

const connectorId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "sprites connector IDs are the IDs the Sprites API returned");
const rate = z.number().finite().nonnegative();

export const spritesConfigSchema = z.object({
  apiUrl: z.url().refine((value) => new URL(value).protocol === "https:", "sprites.apiUrl must use https").default("https://api.sprites.dev"),
  apiVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default("2026-12-01"),
  tokenPath: z.string().refine(isAbsolute, "sprites.tokenPath must be absolute"),
  namePrefix: z.string().regex(/^[a-z][a-z0-9-]{0,19}-$/, "sprites.namePrefix must be lowercase letters, digits and hyphens ending in a hyphen").refine(value => !value.includes("--"), "sprites.namePrefix cannot contain consecutive hyphens").default("inf-"),
  maxSprites: z.number().int().min(1).max(256).default(32),
  monthlyBudgetUsd: z.number().positive().max(100_000).default(300),
  orphanGraceMinutes: z.number().int().min(5).max(7 * 24 * 60).default(60),
  pricing: z.object({
    cpuPerHour: rate,
    ramPerGibHour: rate,
    hotStoragePerGibHour: rate,
    coldStoragePerGibHour: rate,
  }).strict(),
  connectors: z.object({
    claude: connectorId.optional(),
    agyCloudCode: connectorId.optional(),
    agyUserInfo: connectorId.optional(),
  }).strict().default({}),
}).strict();

export type SpritesConfig = z.infer<typeof spritesConfigSchema>;
