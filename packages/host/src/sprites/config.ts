import { isAbsolute } from "node:path";
import { z } from "zod";
import { ownedPathSchema, teamCommandSchema } from "../schema-primitives.js";
import type { SPRITE_MEMBER_ROLES } from "./member-types.js";

const memberRoles = ["project-manager", "scout", "implementer", "integrator", "reviewer"] as const satisfies typeof SPRITE_MEMBER_ROLES;

export const connectorId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, "sprites connector IDs are the IDs the Sprites API returned");
const rate = z.number().finite().nonnegative();
const version = z.string().regex(/^\d+\.\d+\.\d+$/);
export const goldenToolchainSchema = z.strictObject({
  nodeVersion: version.default("22.23.1"),
  claudeVersion: version,
  agy: z.strictObject({
    version,
    installer: z.array(z.string().min(1)).min(1).refine(argv => argv.some(arg => arg.includes("{version}"))),
  }).optional(),
});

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
  golden: goldenToolchainSchema.optional(),
  codexReviewer: z.strictObject({
    binarySha256: z.string().regex(/^[a-f0-9]{64}$/),
    accountSha256: z.string().regex(/^[a-f0-9]{64}$/),
    wrapper: z.literal("standalone").optional(),
  }).optional(),
  members: z.strictObject({
    projects: z.array(z.string().min(1)),
    roles: z.array(z.enum([...memberRoles, "intent-checker", "delivery"])).default(() => [...memberRoles]),
    setup: z.record(z.string().regex(/^[a-z0-9-]+$/), teamCommandSchema).optional(),
    setupInputs: z.array(ownedPathSchema).optional(),
  }).optional(),
  connectors: z.object({
    claude: connectorId.optional(),
    agyCloudCode: connectorId.optional(),
    agyUserInfo: connectorId.optional(),
  }).strict().default({}),
  agyTokenCommand: z.array(z.string().min(1)).min(1).refine(command => isAbsolute(command[0]), "sprites.agyTokenCommand must start with an absolute path").optional(),
}).strict().refine(
  config => config.agyTokenCommand === undefined || (config.connectors.agyCloudCode !== undefined && config.connectors.agyUserInfo !== undefined),
  { message: "sprites.agyTokenCommand needs both sprites.connectors.agyCloudCode and sprites.connectors.agyUserInfo", path: ["agyTokenCommand"] },
).refine(config => {
  const ids = Object.values(config.connectors).filter(id => id !== undefined);
  return new Set(ids).size === ids.length;
}, { message: "sprites.connectors must name a different connector for each provider", path: ["connectors"] });

export type SpritesConfig = z.infer<typeof spritesConfigSchema>;
