import { randomUUID } from "node:crypto";
import { chmodSync, constants, closeSync, fstatSync, linkSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { quoteWord } from "./permission-shell.js";
import { sudoShape } from "./sudo-profile.js";
import { ensureHostDirectory } from "./team-workspace.js";
import type { AgentProfile } from "./types.js";

function antigravityArgs(profile: AgentProfile): readonly string[] {
  const provider = /(^|\/)agy$/;
  if (!/(^|\/)sudo$/.test(profile.command)) {
    if (!provider.test(profile.command)) throw new Error("The mission coordinator profile must launch Antigravity (agy).");
    return profile.args;
  }
  const shape = sudoShape(profile.args);
  if (!shape.ok) throw new Error("Antigravity sudo profiles require an explicit -- executable boundary.");
  if (!provider.test(shape.executable)) throw new Error("The mission coordinator sudo profile must name Antigravity (agy) after --.");
  return shape.providerArgs;
}

export function antigravityMissionLaunch(profile: AgentProfile, readPaths: readonly string[], missionCwd?: string): AgentProfile {
  const args = antigravityArgs(profile);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const [flag, attached] = arg.split("=", 2);
    if (!["--model", "--effort"].includes(flag)) throw new Error(`Mission coordinator profile cannot configure ${flag}.`);
    const value = attached ?? args[++index];
    if (!value || value.startsWith("-")) throw new Error(`Mission coordinator requires a value for ${flag}.`);
  }
  for (const path of readPaths) {
    if (!isAbsolute(path) || normalize(path) !== path || parse(path).root === path || /[()*\x00-\x1f\x7f]/.test(path))
      throw new Error("The mission repository path cannot be represented as an Antigravity read permission.");
  }
  const settings = {
    toolPermission: "request-review",
    ...(missionCwd ? { trustedWorkspaces: [missionCwd] } : {}),
    allowNonWorkspaceAccess: false,
    statusLine: { enabled: false },
    title: { enabled: false },
    permissions: {
      allow: ["mcp(infinite-team_infinite_team/mission_report)", ...readPaths.map(path => `read_file(${path})`)],
      ask: [],
      deny: ["write_file(*)", "command(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)"],
    },
  };
  const boundary = profile.args.length - args.length;
  return { ...profile, args: [...profile.args.slice(0, boundary), ...(boundary ? ["--infinite-mission-home-check"] : []),
    ...args, "--disable-slash-commands", "--settings", JSON.stringify(settings)] };
}

function verifyMissionConfig(file: string, contents: string) {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid() && stat.uid !== 0) ||
      (stat.mode & 0o777) !== 0o640 || stat.size !== Buffer.byteLength(contents) || readFileSync(descriptor, "utf8") !== contents)
      throw new Error("The existing Antigravity mission configuration does not match the host configuration.");
  } finally { closeSync(descriptor); }
}

function installMissionConfig(file: string, config: object) {
  const contents = JSON.stringify(config) + "\n";
  const temp = join(dirname(file), randomUUID() + ".tmp");
  writeFileSync(temp, contents, { flag: "wx", mode: 0o640 });
  try {
    chmodSync(temp, 0o640);
    try { linkSync(temp, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      verifyMissionConfig(file, contents);
    }
  } finally { unlinkSync(temp); }
}

function removePreviousMissionConfig(file: string, config: object) {
  try {
    verifyMissionConfig(file, JSON.stringify(config) + "\n");
    unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function prepareAntigravityMissionMcp(cwd: string, readPaths: readonly string[] = []) {
  const agents = ensureHostDirectory(cwd, join(cwd, ".agents"), 0o750);
  const plugin = ensureHostDirectory(agents, join(agents, "plugins", "infinite-team"), 0o750);
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const nodeArgs = extension === "ts" ? ["--import", import.meta.resolve("tsx")] : [];
  const script = (name: string) => fileURLToPath(new URL(`./${name}.${extension}`, import.meta.url));
  const guard = [process.execPath, ...nodeArgs, script("antigravity-mission-hook"), ...readPaths]
    .map(quoteWord).join(" ");
  const hooks = {
    infinite_mission: { PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: guard }] }] },
  };
  const mcp = {
    mcpServers: { infinite_team: {
      command: process.execPath, args: [...nodeArgs, script("team-mcp")],
      enabledTools: ["mission_report"], tools: { mission_report: { eager: true } },
    } },
  };
  installMissionConfig(join(plugin, "hooks.json"), hooks);
  installMissionConfig(join(plugin, "mcp_config.json"), mcp);
  installMissionConfig(join(plugin, "plugin.json"), { name: "infinite-team" });
  removePreviousMissionConfig(join(agents, "hooks.json"), hooks);
  removePreviousMissionConfig(join(agents, "mcp_config.json"), mcp);
}
