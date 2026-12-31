import { isAbsolute } from "node:path";
import { z } from "zod";
import { ownedPathSchema, teamCommandSchema } from "../schema-primitives.js";
import type { LaunchWatchdog } from "./link-protocol.js";
import type { SPRITE_MEMBER_ROLES } from "./member-types.js";
import type { SpriteIdlePolicy } from "./types.js";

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

export const DEFAULT_WATCHDOG_CONFIG = {
  enabled: true,
  disconnectMinutes: 15,
  inactivityMinutes: 60,
  codexDisconnectSeconds: 60,
  stopGraceSeconds: 15,
  drainGraceSeconds: 15,
} as const;

export const DEFAULT_SUBSTRATE_IDLE_CONFIG = {
  mode: "off" as const,
  projects: [] as string[],
  idleTimeoutMinutes: 30,
  onUnexpectedSuspend: "hold" as const,
};

export const spriteCostContainmentSchema = z.strictObject({
  watchdog: z.strictObject({
    enabled: z.boolean().default(DEFAULT_WATCHDOG_CONFIG.enabled),
    disconnectMinutes: z.int().min(1).max(24 * 60).default(DEFAULT_WATCHDOG_CONFIG.disconnectMinutes),
    inactivityMinutes: z.int().min(5).max(24 * 60).default(DEFAULT_WATCHDOG_CONFIG.inactivityMinutes),
    codexDisconnectSeconds: z.int().min(30).max(3600).default(DEFAULT_WATCHDOG_CONFIG.codexDisconnectSeconds),
    stopGraceSeconds: z.int().min(5).max(60).default(DEFAULT_WATCHDOG_CONFIG.stopGraceSeconds),
    drainGraceSeconds: z.int().min(5).max(30).default(DEFAULT_WATCHDOG_CONFIG.drainGraceSeconds),
  }).default({ ...DEFAULT_WATCHDOG_CONFIG }),
  substrateIdle: z.strictObject({
    mode: z.enum(["off", "opt-in", "default"]).default(DEFAULT_SUBSTRATE_IDLE_CONFIG.mode),
    projects: z.array(z.string().min(1)).default(() => []),
    idleTimeoutMinutes: z.int().min(5).max(24 * 60).default(DEFAULT_SUBSTRATE_IDLE_CONFIG.idleTimeoutMinutes),
    keepAwakeRefreshMinutes: z.int().min(1).max(60).optional(),
    onUnexpectedSuspend: z.enum(["hold", "fallback-watchdog-only"]).default(DEFAULT_SUBSTRATE_IDLE_CONFIG.onUnexpectedSuspend),
  }).default(() => ({ ...DEFAULT_SUBSTRATE_IDLE_CONFIG, projects: [] })),
}).superRefine((value, ctx) => {
  const { watchdog, substrateIdle } = value;
  if (substrateIdle.mode !== "off") {
    const standardMinIdleMs = (watchdog.enabled ? watchdog.disconnectMinutes * 60_000 : 0)
      + (watchdog.stopGraceSeconds + watchdog.drainGraceSeconds) * 1000
      + 60_000;
    const codexMinIdleMs = watchdog.enabled
      ? watchdog.codexDisconnectSeconds * 1000 + (10 + 5) * 1000 + 60_000
      : 0;
    const minIdleMs = Math.max(standardMinIdleMs, codexMinIdleMs);
    if (substrateIdle.idleTimeoutMinutes * 60_000 < minIdleMs) {
      ctx.addIssue({
        code: "custom",
        path: ["substrateIdle", "idleTimeoutMinutes"],
        message: "idleTimeoutMinutes must exceed disconnectMinutes and codexDisconnectSeconds plus stop grace, drain grace, and a 60 second margin",
      });
    }
  }
  if (substrateIdle.mode === "opt-in" && substrateIdle.projects.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["substrateIdle", "projects"],
      message: "substrateIdle.projects must list at least one project when mode is opt-in",
    });
  }
});

export type SpriteCostContainmentConfig = z.infer<typeof spriteCostContainmentSchema>;

export function resolveLaunchWatchdog(
  costContainment: SpriteCostContainmentConfig | undefined,
  provider: "claude" | "antigravity" | "codex",
): LaunchWatchdog {
  const watchdog = costContainment?.watchdog ?? DEFAULT_WATCHDOG_CONFIG;
  if (provider === "codex") {
    return {
      enabled: watchdog.enabled,
      disconnectBudgetMs: watchdog.codexDisconnectSeconds * 1000,
      inactivityBudgetMs: 600_000,
      stopGraceMs: 10_000,
      drainGraceMs: 5_000,
    };
  }
  return {
    enabled: watchdog.enabled,
    disconnectBudgetMs: watchdog.disconnectMinutes * 60_000,
    inactivityBudgetMs: watchdog.inactivityMinutes * 60_000,
    stopGraceMs: watchdog.stopGraceSeconds * 1000,
    drainGraceMs: watchdog.drainGraceSeconds * 1000,
  };
}

export function resolveSpriteIdlePolicy(
  costContainment: SpriteCostContainmentConfig | undefined,
  projectId: string,
  breakerTripped = false,
): SpriteIdlePolicy {
  const idle = costContainment?.substrateIdle;
  if (!idle || idle.mode === "off") return { mode: "off" };
  if (breakerTripped && idle.onUnexpectedSuspend === "fallback-watchdog-only") return { mode: "off" };
  if (idle.mode === "opt-in" && !idle.projects.includes(projectId)) return { mode: "off" };
  return { mode: "suspend", idleTimeoutMs: idle.idleTimeoutMinutes * 60_000 };
}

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
  costContainment: spriteCostContainmentSchema.optional(),
}).strict().refine(
  config => config.agyTokenCommand === undefined || (config.connectors.agyCloudCode !== undefined && config.connectors.agyUserInfo !== undefined),
  { message: "sprites.agyTokenCommand needs both sprites.connectors.agyCloudCode and sprites.connectors.agyUserInfo", path: ["agyTokenCommand"] },
).refine(config => {
  const ids = Object.values(config.connectors).filter(id => id !== undefined);
  return new Set(ids).size === ids.length;
}, { message: "sprites.connectors must name a different connector for each provider", path: ["connectors"] }).superRefine((config, ctx) => {
  const idleProjects = config.costContainment?.substrateIdle.projects ?? [];
  if (idleProjects.length === 0) return;
  const memberProjects = new Set(config.members?.projects ?? []);
  for (let i = 0; i < idleProjects.length; i += 1) {
    if (!memberProjects.has(idleProjects[i])) {
      ctx.addIssue({
        code: "custom",
        path: ["costContainment", "substrateIdle", "projects", i],
        message: "Every project in costContainment.substrateIdle.projects must appear in sprites.members.projects",
      });
    }
  }
});

export type SpritesConfig = z.infer<typeof spritesConfigSchema>;
