import { z } from "zod";

export const SPRITE_HOME = "/home/agent";
export const SPRITE_WORK = SPRITE_HOME + "/work";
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
const gateway = /^http:\/\/sprite\.internal\/v1\/gateway\/custom_api\/[A-Za-z0-9_-]{8,64}$/;
const environment = z.strictObject({
  PATH: z.literal(SPRITE_PATH).optional(),
  npm_config_script_shell: z.literal(SPRITE_SCRIPT_SHELL).optional(),
  LANG: text.optional(),
  LC_ALL: text.optional(),
  INFINITE_TEAM_ASSIGNMENT: text.optional(),
  INFINITE_TEAM_ENTRY_TOOLS: z.literal("1").optional(),
  INFINITE_PROJECT_ID: text.optional(),
  ANTHROPIC_BASE_URL: z.string().regex(gateway).optional(),
  CLAUDE_CODE_OAUTH_TOKEN: z.literal("placeholder").optional(),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: z.literal("1").optional(),
  CLOUD_CODE_URL: z.string().regex(gateway).optional(),
  USER_INFO_OVERRIDE_URL: z.string().regex(/^http:\/\/sprite\.internal\/v1\/gateway\/custom_api\/[A-Za-z0-9_-]{8,64}\/oauth2\/v2\/userinfo$/).optional(),
  HTTPS_PROXY: z.literal("http://127.0.0.1:9").optional(),
  NO_PROXY: z.literal("sprite.internal").optional(),
});

export const spriteLaunchSpecSchema = z.strictObject({
  argv: z.array(text).min(1).refine(args => Boolean(args[0])),
  cwd: folder, scratch: folder, provider: z.enum(["claude", "antigravity"]),
  env: environment, cols: size, rows: size, user: spriteUserSchema,
  hookToken: z.string().regex(/^[A-Za-z0-9._~-]{32,}$/),
  hookWaitMs: z.int().min(1).max(5000).optional(),
  silenceMs: z.int().positive().max(0x7fffffff).optional(),
});
export type SpriteLaunchSpec = z.infer<typeof spriteLaunchSpecSchema>;

export const spriteStartedSchema = z.object({
  k: z.literal("started"), n: z.int().positive(), t: z.int().nonnegative(), pid: z.int().positive(), cols: size, rows: size,
});
export type SpriteStarted = z.infer<typeof spriteStartedSchema>;
export type SpriteWorkerToken = (spriteName: string) => Promise<string>;
