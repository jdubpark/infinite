import { z } from "zod";
import { viewerArgs, viewerScript } from "./codex-viewer-protocol.js";
import { connectorId } from "./config.js";
import { launchWatchdogSchema, PING_MS, startedSchema, type LaunchWatchdog } from "./link-protocol.js";

export { launchWatchdogSchema, type LaunchWatchdog };

export const SPRITE_HOME = "/home/agent";
export const SPRITE_WORK = SPRITE_HOME + "/work";
export const SPRITE_TMP = SPRITE_HOME + "/tmp";
export const SPRITE_SCRIPT_SHELL = SPRITE_HOME + "/.infinite/bin/sh";
export const SPRITE_PATH = SPRITE_HOME + "/.infinite/bin:" + SPRITE_HOME + "/.local/bin:/usr/local/bin:/usr/bin:/bin";

const accountId = z.int().positive().max(0x7fffffff);
export const spriteUserSchema = z.strictObject({
  uid: accountId, gid: accountId, name: z.literal("agent"), home: z.literal(SPRITE_HOME),
});
export type SpriteUser = z.infer<typeof spriteUserSchema>;

const text = z.string().refine(value => !value.includes("\0"));
const folder = text.refine(path => path.startsWith("/") && !path.split("/").includes(".."));
const size = z.int().min(1).max(65535);
export const gatewaysSchema = z.array(z.discriminatedUnion("env", [
  z.strictObject({ env: z.enum(["ANTHROPIC_BASE_URL", "CLOUD_CODE_URL"]), connector: connectorId }),
  z.strictObject({ env: z.literal("USER_INFO_OVERRIDE_URL"), connector: connectorId, suffix: z.literal("/oauth2/v2/userinfo") }),
])).max(3).refine(items => new Set(items.map(item => item.env)).size === items.length);
export type SpriteGateway = z.infer<typeof gatewaysSchema>[number];

const environment = z.strictObject({
  PATH: z.literal(SPRITE_PATH).optional(),
  npm_config_script_shell: z.literal(SPRITE_SCRIPT_SHELL).optional(),
  LANG: text.optional(),
  LC_ALL: text.optional(),
  INFINITE_TEAM_ASSIGNMENT: text.optional(),
  INFINITE_TEAM_ENTRY_TOOLS: z.literal("1").optional(),
  INFINITE_PROJECT_ID: text.optional(),
  CLAUDE_CODE_OAUTH_TOKEN: z.literal("placeholder").optional(),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: z.literal("1").optional(),
  HTTPS_PROXY: z.literal("http://127.0.0.1:9").optional(),
  NO_PROXY: z.literal("127.0.0.1,localhost").optional(),
});

export const spriteLaunchSpecSchema = z.strictObject({
  argv: z.array(text).min(1).refine(args => Boolean(args[0])),
  cwd: folder, scratch: folder, provider: z.enum(["claude", "antigravity", "codex"]),
  env: environment, cols: size, rows: size, user: spriteUserSchema,
  gateways: gatewaysSchema.optional(),
  hookToken: z.string().regex(/^[A-Za-z0-9._~-]{32,}$/),
  hookWaitMs: z.int().min(1).max(5000).optional(),
  silenceMs: z.int().min(2 * PING_MS).max(0x7fffffff).optional(),
  watchdog: launchWatchdogSchema.optional(),
}).refine(spec => spec.provider !== "codex" || (
  spec.argv[0] === "/usr/local/bin/node" && spec.argv[1] === viewerScript && viewerArgs.safeParse(spec.argv.slice(2)).success &&
  !spec.gateways?.length && spec.cwd === SPRITE_WORK && spec.scratch === SPRITE_TMP &&
  Object.keys(spec.env).every(key => ["INFINITE_TEAM_ASSIGNMENT", "INFINITE_PROJECT_ID", "PATH", "npm_config_script_shell"].includes(key))
), "Invalid Codex viewer");
export type SpriteLaunchSpec = z.infer<typeof spriteLaunchSpecSchema>;

export const spriteStartedSchema = startedSchema;
export type SpriteStarted = z.infer<typeof spriteStartedSchema>;
