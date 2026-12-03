import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const empty = z.object({}).strict();
const noServers = z.object({ mcpServers: empty.optional() }).strict();
const noPlugins = z.object({ entries: z.array(z.never()).optional(), inherits: z.array(z.never()).optional(), exclude: z.array(z.string()).optional() }).strict();
const relay = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./hook-relay.ts" : "./hook-relay.js", import.meta.url));
const handler = z.object({
  type: z.literal("command"),
  command: z.string().refine(value => {
    const match = /^node ([\w./-]+) antigravity$/.exec(value);
    return Boolean(match && isAbsolute(match[1]) && realpathSync(match[1]) === realpathSync(relay));
  }),
}).strict();
const hooks = z.object({
  "infinite-transcript": z.object({
    SessionStart: z.array(handler).max(1).optional(), PreInvocation: z.array(handler).max(1).optional(), Stop: z.array(handler).max(1).optional(),
  }).strict().optional(),
}).strict();

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

function checkDirectory(path: string, mustBeEmpty = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || (mustBeEmpty && readdirSync(path).length > 0)))
    throw new Error("Unexpected provider directory");
}

function checkFile(path: string, schema: z.ZodType) {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if (missing(error)) return; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 256 * 1024 || !schema.safeParse(JSON.parse(readFileSync(fd, "utf8"))).success)
      throw new Error("Unexpected settings");
  } finally { closeSync(fd); }
}

export function assertAntigravityMissionHome(env: NodeJS.ProcessEnv) {
  if (!env.HOME || !isAbsolute(env.HOME)) throw new Error("An Antigravity mission requires a provider account home.");
  if (["ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_CONFIG_REL_DIR", "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_LOG_DIR", "GEMINI_CLI_HOME"].some(key => env[key]))
    throw new Error("An Antigravity mission cannot use provider directory overrides.");
  const gemini = join(env.HOME, ".gemini"), config = join(gemini, "config");
  const cli = join(gemini, "antigravity-cli"), agents = join(env.HOME, ".agents");
  try {
    for (const dir of [gemini, cli, config, agents]) checkDirectory(dir);
    checkFile(join(gemini, "settings.json"), z.object({ hooks: empty.optional(), mcpServers: empty.optional() }).strict());
    checkFile(join(cli, "settings.json"), empty);
    checkFile(join(cli, "hooks.json"), hooks);
    checkFile(join(config, "config.json"), empty);
    checkFile(join(config, "hooks.json"), hooks);
    checkFile(join(config, "mcp_config.json"), noServers);
    checkFile(join(config, "plugins.json"), noPlugins);
    for (const file of ["hooks.json", "mcp_config.json", "plugins.json", "settings.json"]) {
      if (lstatSync(join(agents, file), { throwIfNoEntry: false })) throw new Error("Unexpected global agents configuration");
    }
    for (const path of [join(config, "projects"), join(config, "plugins"), join(gemini, "extensions"), join(agents, "plugins")])
      checkDirectory(path, true);
  } catch {
    throw new Error("The Antigravity mission requires a provider account without global MCP servers, plugins, custom hooks, or settings overrides. The installed Infinite transcript relay is supported.");
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { assertAntigravityMissionHome(process.env); }
  catch (error) { process.stderr.write(String(error) + "\n"); process.exitCode = 1; }
}
