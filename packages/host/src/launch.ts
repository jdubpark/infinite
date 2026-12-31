import { createHash } from "node:crypto";
import { antigravityMissionLaunch } from "./antigravity-launch.js";
import { HANDOFF_INSTRUCTIONS } from "./handoff-types.js";
import { isBuiltInProvider, type AgentProfile, type Config, type ExecutionIdentity, type Provider, type SessionProvider } from "./types.js";
import { dirname, join } from "node:path";
import { teamModelProfileSchema, type TeamModelProfile, type TeamAssignment } from "./team-types.js";
import { parseMissionCoordinatorProvider, type MissionCoordinatorProvider } from "./mission-types.js";
export { parseMissionCoordinatorProvider };
import { TeamError } from "./team-workspace.js";
import { claudeConfigPath, recordClaudeTrustAsync, codexTrustArgs } from "./workspace-trust.js";
import { sudoShape } from "./sudo-profile.js";
import { EGRESS_ENVIRONMENT_NAMES, clearEgressEnvironment, workerEgressEnvironment } from "./egress.js";
import { CLAUDE_CODE_MODE_ENV, codeModeEnabled, memberLaunchPrompt, type CodeModeLevel } from "./code-mode.js";
import { openCodeModelArg, type OpenCodeMajor } from "./opencode-version.js";
import { addClaudeCodeModeToLaunchEnv, addProjectIdToLaunchEnv } from "./worker-env.js";
import { openCodeSecondArgs, type OpenCodeMemberBootstrap } from "./opencode-isolation.js";
import { defaultProviderRegistry } from "./provider-registry.js";

const HOST_LAUNCH_FIELDS = ["executionIdentity", "purpose", "configId", "team", "teamCwd", "swarm", "swarmCwd", "teamModelProfile", "recordedCodeMode"] as const;

export function hasHostLaunchFields(request: object): boolean {
  return HOST_LAUNCH_FIELDS.some(field => field in request);
}

export function stripHostLaunchFields<T extends object>(request: T): T {
  const cleaned = { ...request } as Record<string, unknown>;
  for (const field of HOST_LAUNCH_FIELDS) delete cleaned[field];
  return cleaned as T;
}

export function sessionRequestFingerprint(request: { requestId: string }, targetId: string): string {
  const canonical = targetId === request.requestId ? request : { ...request, requestId: targetId };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function sessionAgentProfile(config: Pick<Config, "agents" | "eval">, provider: SessionProvider, executionIdentity: ExecutionIdentity = "production"): AgentProfile | undefined {
  if (!isBuiltInProvider(provider)) return undefined;
  if (executionIdentity !== "eval") return config.agents[provider];
  const agents = config.eval?.member?.agents;
  const profile = agents && (provider === "claude" || provider === "codex" || provider === "opencode" || provider === "antigravity") ? agents[provider] : undefined;
  if (!profile) throw new TeamError(409, "eval-identity-missing", "The eval identity has no launch profile for this provider.");
  return profile;
}

export function composeLaunchPrompt(context: { text: string; version: number }, prompt: string, provider: SessionProvider, team: boolean, codeMode: boolean): string {
  const shared = context.text ? `Shared project context (version ${context.version}, provided by the owner):\n${context.text}` : "";
  return [shared, team && isBuiltInProvider(provider) ? memberLaunchPrompt(prompt, provider, codeMode) : prompt].filter(Boolean).join("\n\n");
}

export function scoutCodeModeEnabled(
  level: CodeModeLevel | undefined, provider: Provider, recorded?: boolean, executionIdentity: ExecutionIdentity = "production",
): boolean {
  return codeModeEnabled(level, provider, {
    headless: provider === "claude", served: false, excluded: false, scout: true, readOnlyPinned: provider === "claude",
  }, recorded, executionIdentity);
}

export function memberCodeModeExpected(config: Pick<Config, "agents" | "codeMode">): boolean {
  const profile = config.agents.claude;
  if (!profile) return false;
  const shape = headlessLaunch("claude", profile);
  return codeModeEnabled(config.codeMode?.claude, "claude", { headless: shape.headless, served: shape.headless && shape.unservable === undefined, excluded: false });
}

export function withoutSharedContext<T extends { text: string; sources: readonly unknown[] }>(context: T, executionIdentity: ExecutionIdentity = "production"): T {
  return executionIdentity === "eval" ? { ...context, text: "", sources: [] } : context;
}

export function teamModelLaunch(profile: AgentProfile, input: TeamModelProfile | undefined, openCodeMajor: OpenCodeMajor = 1): AgentProfile {
  if (!input && openCodeMajor !== 2) return profile;
  const selection = input && teamModelProfileSchema.parse(input);
  let providerArgs = profile.args;
  if (/(^|\/)sudo$/.test(profile.command)) {
    const shape = sudoShape(profile.args);
    if (!shape.ok) {
      throw shape.problem === "wrapper"
        ? new Error("Mixed-model sudo profiles require an explicit -- executable boundary, with only -n, -H, -u USER, or -g GROUP before it.")
        : new Error("The sudo provider profile must name an executable after --.");
    }
    providerArgs = shape.providerArgs;
  }
  const conflict = selection && providerArgs.some((arg, index, args) => {
    if (arg === "--" || /^--(?:model|effort|fallback-model)(?:=|$)/.test(arg)) return true;
    if (selection.provider === "opencode") return /^--variant(?:=|$)/.test(arg) || /^-m/.test(arg);
    if (selection.provider !== "codex") return false;
    if (/^-m/.test(arg)) return true;
    const override = arg === "-c" || arg === "--config" ? args[index + 1]
      : arg.startsWith("--config=") ? arg.slice(9) : arg.startsWith("-c") ? arg.slice(2) : undefined;
    return override !== undefined && /^\s*["']?(?:model|model_reasoning_effort)["']?\s*=/.test(override);
  });
  if (selection?.provider === "antigravity" && providerArgs.some(arg => /^-{1,2}(?:mode|model|effort)(?:=|$)/.test(arg)))
    throw new Error("Antigravity team profiles cannot configure model, effort, or mode; choose the model and effort in the team lineup.");
  if (conflict) throw new Error("Move model and effort settings from the provider profile into the team lineup. Remove fallback-model arguments before starting a mixed-model team.");
  if (!selection || selection.provider === "opencode") {
    const wrapper = profile.args.slice(0, profile.args.length - providerArgs.length);
    if (!selection && providerArgs[0] === "run") providerArgs = providerArgs.slice(1);
    const switches = new Set(["--pure", "--print-logs", "--thinking", "--auto", "--no-auto"]);
    const values = new Set(["--agent", "--format", "--title", "--log-level", ...(!selection ? ["--model", "-m"] : [])]);
    for (let index = 0; index < providerArgs.length; index++) {
      const arg = providerArgs[index], separator = arg.indexOf("=");
      const flag = separator < 0 ? arg : arg.slice(0, separator);
      if (!selection && arg === "--standalone") continue;
      if (switches.has(flag) && (separator < 0 || ["true", "false"].includes(arg.slice(separator + 1)))) continue;
      if (values.has(flag)) {
        const value = separator < 0 ? providerArgs[++index] : arg.slice(separator + 1);
        if (value && !value.startsWith("-")) continue;
      }
      throw new Error("OpenCode team profiles support only --agent, --pure, --print-logs, --log-level, --format, --title, --thinking, and explicitly configured --auto; remove positional arguments, alternate commands, and session or directory overrides.");
    }
    const second = openCodeMajor === 2;
    return { ...profile, args: [...wrapper, ...(second ? openCodeSecondArgs(["run"], providerArgs.filter(arg => arg !== "--pure" && !arg.startsWith("--pure="))) : ["run", ...providerArgs]),
      ...(providerArgs.some(arg => arg === "--format" || arg.startsWith("--format=")) ? [] : ["--format", "json"]),
      ...(selection ? ["--model", openCodeModelArg(selection.model, selection.variant, openCodeMajor)] : []),
      ...(selection?.variant && !second ? ["--variant", selection.variant] : []),
    ] };
  }
  return { ...profile, args: [...profile.args, "--model", selection.model,
    ...(selection.provider === "codex" ? ["-c", `model_reasoning_effort=${JSON.stringify(selection.effort)}`] : ["--effort", selection.effort]),
  ] };
}

export function permissionCoordinatorLaunch(provider: Provider, profile: AgentProfile): AgentProfile {
  if (provider !== "claude") throw new Error("Permission coordinator requires Claude Code.");
  const sudo = /(^|\/)sudo$/.test(profile.command);
  const args = [...profile.args];
  let providerStart = 0;
  const isClaude = (command: string) => /(^|\/)claude$/.test(command);
  if (sudo) {
    const boundary = args.indexOf("--");
    const executable = args[boundary + 1];
    if (boundary < 0 || !executable || !isClaude(executable))
      throw new Error("Permission coordinator sudo profile must name Claude Code after its executable boundary.");
    providerStart = boundary + 2;
  } else if (!isClaude(profile.command)) {
    throw new Error("Permission coordinator profile must launch Claude Code.");
  }

  const providerArgs = args.slice(providerStart);
  const preserved: string[] = [];
  const allowed: string[] = [];
  const denied: string[] = [];
  const valueFlags = new Set(["--output-format", "--permission-mode", "--tools"]);
  const preservedValueFlags = new Set(["--model", "--effort", "--max-turns", "--max-budget-usd"]);
  const booleanFlags = new Set(["--print", "-p", "--verbose", "--strict-mcp-config", "--disable-slash-commands"]);
  const permissionFlags = new Map([
    ["--allowedTools", allowed], ["--allowed-tools", allowed],
    ["--disallowedTools", denied], ["--disallowed-tools", denied],
  ]);
  const forbiddenFlags = new Set([
    "--mcp-config", "--plugin-dir", "--settings", "--setting-sources", "--agents",
    "--permission-prompt-tool", "--permission-prompts",
    "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions",
    "--resume", "-r", "--session-id", "--continue", "-c", "--bare", "--safe-mode",
  ]);

  for (let index = 0; index < providerArgs.length; index++) {
    const arg = providerArgs[index];
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    const attached = equals < 0 ? undefined : arg.slice(equals + 1);
    if (forbiddenFlags.has(flag))
      throw new Error(`Permission coordinator profile cannot configure ${flag}.`);
    const permissionValues = permissionFlags.get(flag);
    if (permissionValues) {
      if (attached !== undefined) {
        if (!attached) throw new Error(`${flag} requires at least one permission rule.`);
        permissionValues.push(attached);
      } else {
        let count = 0;
        while (index + 1 < providerArgs.length && !providerArgs[index + 1].startsWith("-")) {
          permissionValues.push(providerArgs[++index]);
          count++;
        }
        if (!count) throw new Error(`${flag} requires at least one permission rule.`);
      }
      continue;
    }
    if (valueFlags.has(flag)) {
      const value = attached ?? providerArgs[++index];
      const expected = flag === "--output-format" ? "stream-json" : flag === "--permission-mode" ? "dontAsk" : "";
      if (value !== expected) throw new Error(`Permission coordinator profile conflicts with required ${flag} ${JSON.stringify(expected)}.`);
      continue;
    }
    if (preservedValueFlags.has(flag)) {
      const value = attached ?? providerArgs[++index];
      if (!value || value.startsWith("-")) throw new Error(`Permission coordinator profile requires a value for ${flag}.`);
      preserved.push(attached === undefined ? flag : `${flag}=${value}`, ...(attached === undefined ? [value] : []));
      continue;
    }
    if (booleanFlags.has(flag)) {
      if (attached !== undefined && attached !== "true") throw new Error(`Permission coordinator profile has an invalid ${flag} value.`);
      continue;
    }
    throw new Error(`Permission coordinator profile cannot configure ${flag}.`);
  }

  const fixed = [
    "--print", "--verbose", "--output-format", "stream-json", "--tools", "",
    "--strict-mcp-config", "--permission-mode", "dontAsk",
    "--allowedTools", ...allowed, "mcp__infinite_team__report",
    ...(denied.length ? ["--disallowedTools", ...denied] : []),
    "--disable-slash-commands",
  ];
  const merged = [...args.slice(0, providerStart), ...preserved, ...fixed];
  return { ...profile, args: merged };
}

function restrictedClaudeArgs(providerArgs: string[], role: "Scout" | "Mission coordinator"): string[] {
  const args: string[] = [];
  const valueFlags = new Set(["--permission-mode", "--settings", "--agents", "--plugin-dir", "--permission-prompt-tool"]);
  const listFlags = new Set(["--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--tools", "--mcp-config"]);
  for (let index = 0; index < providerArgs.length; index++) {
    const arg = providerArgs[index], flag = /^-[cr]/.exec(arg)?.[0] ?? arg.split("=")[0];
    if (["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--session-id", "--resume", "-r", "--continue", "-c"].includes(flag))
      throw new Error(`${role} profile cannot configure ${flag}.`);
    if (role === "Scout" && ["--print", "-p", "--strict-mcp-config", "--disable-slash-commands"].includes(flag)) continue;
    if (valueFlags.has(flag)) {
      if (!arg.includes("=") && !providerArgs[index + 1]?.startsWith("-")) index++;
      continue;
    }
    if (listFlags.has(flag)) {
      if (!arg.includes("=")) while (index + 1 < providerArgs.length && !providerArgs[index + 1].startsWith("-")) index++;
      continue;
    }
    args.push(arg);
  }
  return args;
}

export function missionCoordinatorLaunch(provider: MissionCoordinatorProvider, profile: AgentProfile, readPaths: readonly string[] = [], missionCwd?: string): AgentProfile {
  if (provider === "antigravity") return antigravityMissionLaunch(profile, readPaths, missionCwd);
  if (provider !== "claude") throw new Error("Mission coordinators require Claude Code or Antigravity.");
  const args = restrictedClaudeArgs(profile.args, "Mission coordinator");
  args.push("--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep",
    "--allowedTools", "Read", "Glob", "Grep", "mcp__infinite_team__mission_report", "--strict-mcp-config", "--disable-slash-commands");
  return { ...profile, args };
}

export interface ScoutLaunchOptions {
  entryTools?: boolean;
  codeMode?: boolean;
}

function requireCodexScoutValue(flag: string, value: string | undefined) {
  const text = value?.trim().replace(/^(["'])(.*)\1$/s, "$2").trim();
  if (!text || text.startsWith("-")) throw new Error(`Scout profile requires a value for ${flag}.`);
}

function codexScoutArgs(providerArgs: string[]): string[] {
  const args: string[] = [];
  for (let index = 0; index < providerArgs.length; index++) {
    const arg = providerArgs[index];
    if (/^--(?:dangerously-bypass-approvals-and-sandbox|yolo|full-auto|approve-for-me|not-so-yolo)(?:=|$)/.test(arg))
      throw new Error(`Scout profile cannot configure ${arg.split("=")[0]}.`);
    const option = /^(--sandbox|--config|--ask-for-approval)(?:=|$)|^(-[sca])=?/.exec(arg);
    if (!option) {
      args.push(arg);
      continue;
    }
    const flag = option[1] ?? option[2];
    const separate = arg === flag;
    const value = separate ? providerArgs[++index] : arg.slice(option[0].length);
    requireCodexScoutValue(flag, value);
    if (flag === "-a" || flag === "--ask-for-approval") continue;
    if (flag === "-c" || flag === "--config") {
      const override = /^\s*["']?(sandbox_mode|default_permissions|approval_policy)["']?\s*=(.*)$/s.exec(value);
      if (!override) {
        args.push(arg);
        if (separate) args.push(value);
        continue;
      }
      if (override[1] === "default_permissions") throw new Error("Scout profile cannot configure default_permissions.");
      requireCodexScoutValue(override[1], override[2]);
      if (override[1] === "approval_policy") continue;
    }
    if (value.includes("danger-full-access")) throw new Error("Scout profile cannot configure danger-full-access.");
  }
  return [...args, "--sandbox", "read-only", "-c", 'approval_policy="never"'];
}

function antigravityScoutArgs(providerArgs: string[]): string[] {
  const args: string[] = [];
  for (let index = 0; index < providerArgs.length; index++) {
    const arg = providerArgs[index], flag = arg.split("=")[0].replace(/^-(?=[a-z]{2})/, "--");
    if (["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--yolo", "--sandbox", "--resume", "--continue", "-r", "-c"].includes(flag))
      throw new Error(`Scout profile cannot configure ${flag}.`);
    if (flag === "--disable-slash-commands") continue;
    if (flag === "--settings") {
      if (!arg.includes("=") && !providerArgs[index + 1]?.startsWith("-")) index++;
      continue;
    }
    args.push(arg);
  }
  return [...args, "--disable-slash-commands", "--settings", JSON.stringify({
    allowNonWorkspaceAccess: false,
    statusLine: { enabled: false }, title: { enabled: false },
    permissions: { deny: ["write_file(*)", "unsandboxed(*)", "read_url(*)", "execute_url(*)"] },
  })];
}

export function scoutLaunch(provider: Provider, profile: AgentProfile, options: ScoutLaunchOptions = {}): AgentProfile {
  if (provider !== "claude" && provider !== "codex" && provider !== "antigravity") return profile;
  let providerArgs = profile.args;
  if (/(^|\/)sudo$/.test(profile.command)) {
    const shape = sudoShape(profile.args);
    if (!shape.ok) throw new Error("Scout sudo profiles require valid sudo options and an explicit -- executable boundary.");
    providerArgs = shape.providerArgs;
  }
  if (providerArgs.includes("--")) throw new Error("Scout provider arguments cannot end option parsing with --.");
  const args = profile.args.slice(0, profile.args.length - providerArgs.length);
  if (provider === "claude") {
    const builtIn = options.codeMode ? ["Read", "Glob", "Grep", "REPL"] : ["Read", "Glob", "Grep"];
    const mcp = ["mcp__infinite_team__report"];
    if (options.entryTools) mcp.push("mcp__infinite_team__entry_post", "mcp__infinite_team__entry_list", "mcp__infinite_team__entry_get");
    args.push(...restrictedClaudeArgs(providerArgs, "Scout"), "--print", "--permission-mode", "dontAsk",
      "--tools", builtIn.join(","), "--allowedTools", ...builtIn, ...mcp, "--strict-mcp-config", "--disable-slash-commands");
  } else if (provider === "codex") args.push(...codexScoutArgs(providerArgs));
  else args.push(...antigravityScoutArgs(providerArgs));
  return { ...profile, args };
}

const CLAUDE_EVENTS = [
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
  "Notification",
  "Elicitation",
  "Stop",
  "StopFailure",
  "SessionEnd",
];
const tomlString = (value: string) => JSON.stringify(value).replace(/\x7f/g, "\\u007f");

const CODEX_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "Interrupt",
];

export const PERMISSION_CHECK_TIMEOUT_S = 30;
export const PERMISSION_REQUEST_TIMEOUT_S = 360;

const MEMBER_ATTRIBUTION = { attribution: { commit: "", pr: "", sessionUrl: false } };

export function headlessChannelArgs(relayPath: string, providerRun: number, signalHooks: boolean, codeMode = false, node = process.execPath, attribution?: typeof MEMBER_ATTRIBUTION): string[] {
  const development = relayPath.endsWith(".ts");
  const run = (script: string, ...words: string[]) =>
    [node, ...(development ? ["--import", import.meta.resolve("tsx")] : []), script, ...words].join(" ");
  const channel = join(dirname(relayPath), development ? "permission-hook.ts" : "permission-hook.js");
  const signal = { type: "command", command: run(relayPath, "claude"), timeout: 10 };
  const check = { type: "command", command: run(channel, "check", String(providerRun)), timeout: PERMISSION_CHECK_TIMEOUT_S };
  const decide = { type: "command", command: run(channel, "request", String(providerRun)), timeout: PERMISSION_REQUEST_TIMEOUT_S };
  const hooks: Record<string, { hooks: object[] }[]> = {};
  for (const event of CLAUDE_EVENTS) {
    const relayed = signalHooks && event !== "PermissionRequest";
    const handlers = [...(relayed ? [signal] : []), ...(event === "PreToolUse" ? [check] : event === "PermissionRequest" ? [decide] : [])];
    if (handlers.length) hooks[event] = [{ hooks: handlers }];
  }
  return ["--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: false, hooks,
    ...(codeMode ? { env: { [CLAUDE_CODE_MODE_ENV]: "1" } } : {}),
    ...attribution,
  })];
}

export interface HeadlessLaunch {
  headless: boolean;
  unservable?: string;
  allowlist: string[];
}

export function headlessLaunch(provider: SessionProvider, profile: AgentProfile, team = false): HeadlessLaunch {
  if (!isBuiltInProvider(provider)) return { headless: false, allowlist: [] };
  let args = profile.args;
  if (/(^|\/)sudo$/.test(profile.command)) {
    const shape = sudoShape(profile.args);
    if (!shape.ok) return { headless: false, allowlist: [] };
    args = shape.providerArgs;
  }
  if (!defaultProviderRegistry.canDelegatePermissions(provider)) {
    const headless = provider === "opencode" && args.includes("run") || provider === "codex" && args.includes("exec")
      || provider === "antigravity" && (team || args.some((arg, index) => /^-{1,2}(?:p|print|prompt)(?:=|$)/.test(arg) ||
        /^-{1,2}input-format=stream-json$/.test(arg) || (/^-{1,2}input-format$/.test(arg) && args[index + 1] === "stream-json")));
    if (!headless) return { headless, allowlist: [] };
    return { headless, allowlist: [], unservable: `${defaultProviderRegistry.require(provider).label} has no verified headless permission channel.` };
  }
  const allowlist: string[] = [];
  let headless = false, mode: string | undefined, conflict: string | undefined;
  const conflicts = new Set(["--settings", "--setting-sources", "--permission-prompt-tool", "--dangerously-skip-permissions",
    "--allow-dangerously-skip-permissions", "--fork-session", "--no-session-persistence", "--bare", "--safe-mode"]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index], equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag === "-p" || flag === "--print") headless ||= equals < 0 || arg.slice(equals + 1) === "true";
    else if (flag === "--permission-mode") mode = equals < 0 ? args[++index] : arg.slice(equals + 1);
    else if (flag === "--allowedTools" || flag === "--allowed-tools") {
      if (equals >= 0) allowlist.push(...(arg.slice(equals + 1).match(/(?:[^\s,(]+(?:\([^)]*\))?)+/g) ?? []));
      else while (index + 1 < args.length && !args[index + 1].startsWith("-")) { const entry = args[++index]; if (entry.length > 0) allowlist.push(entry); }
    } else if (conflicts.has(flag)) conflict ??= flag;
  }
  if (!headless) return { headless: false, allowlist };
  if (conflict) return { headless, allowlist, unservable: `The launch profile sets ${conflict}, which the permission channel cannot combine with its own settings.` };
  if (mode !== undefined && mode !== "default")
    return { headless, allowlist, unservable: mode === "dontAsk"
      ? "Permission mode dontAsk refuses an open call before the PermissionRequest hook fires."
      : `Permission mode ${mode} was not verified with the permission channel.` };
  return { headless, allowlist };
}

export function headlessResumeProfile(profile: AgentProfile, nativeSessionId: string): AgentProfile {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(nativeSessionId)) throw new Error("Invalid native conversation id");
  let prefix = 0;
  if (/(^|\/)sudo$/.test(profile.command)) {
    const shape = sudoShape(profile.args);
    if (!shape.ok) throw new Error("The sudo provider profile cannot be resumed in place");
    prefix = shape.options.length + 2;
  }
  const kept: string[] = [];
  const rest = profile.args.slice(prefix);
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index], equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag === "--continue" || flag === "-c") continue;
    if (flag === "--resume" || flag === "-r" || flag === "--session-id") {
      if (equals < 0 && index + 1 < rest.length && !rest[index + 1].startsWith("-")) index++;
      continue;
    }
    kept.push(arg);
  }
  return { ...profile, args: [...profile.args.slice(0, prefix), ...kept, "--resume", nativeSessionId] };
}

export function buildLaunch(
  provider: SessionProvider,
  profile: AgentProfile,
  prompt: string,
  hooks: { url: string; token: string } | "runner" | null,
  relayPath: string,
  enabled: { claude: boolean; codex: boolean },
  team = false,
  teamModelProfile?: TeamModelProfile,
  handoffSessionId?: string,
  trustedCwd?: string,
  entryTools?: boolean,
  channel: number | false = false,
  egressConfigured = false,
  codeMode = false,
  nativeArgCount = 0,
  node?: string,
  isolatedPublication = false,
): AgentProfile {
  if (!isBuiltInProvider(provider)) return { command: profile.command, args: prompt ? [...profile.args, prompt] : [...profile.args] };
  const args = [...profile.args];
  const hostEgressEnvVars = egressConfigured ? EGRESS_ENVIRONMENT_NAMES : [];
  const withEntryTools = Boolean(team && entryTools && !handoffSessionId);
  if (handoffSessionId) {
    if (!hooks || !["claude", "codex"].includes(provider)) throw new Error("Handoff requires an authenticated provider channel");
    const development = relayPath.endsWith(".ts");
    const serverArgs = [...(development ? ["--import", import.meta.resolve("tsx")] : []), join(dirname(relayPath), development ? "team-mcp.ts" : "team-mcp.js")];
    if (provider === "claude") args.push("--append-system-prompt", HANDOFF_INSTRUCTIONS, "--mcp-config", JSON.stringify({ mcpServers: { infinite_handoff: {
      type: "stdio", command: node ?? process.execPath, args: serverArgs,
      env: { INFINITE_HOOK_URL: "${INFINITE_HOOK_URL}", INFINITE_HOOK_TOKEN: "${INFINITE_HOOK_TOKEN}", INFINITE_HANDOFF_SESSION: handoffSessionId },
    } } }));
    else {
      const envVars = ["INFINITE_HOOK_URL", "INFINITE_HOOK_TOKEN", ...hostEgressEnvVars];
      for (const [key, value] of Object.entries({ command: node ?? process.execPath, args: serverArgs, env_vars: envVars, "env.INFINITE_HANDOFF_SESSION": handoffSessionId }))
        args.push("-c", `mcp_servers.infinite_handoff.${key}=${JSON.stringify(value)}`);
    }
  }
  if (team && provider === "claude") {
    if (!hooks) throw new Error("Claude team reporting requires its authenticated report channel");
    const development = relayPath.endsWith(".ts");
    if (isolatedPublication) args.push("--strict-mcp-config", "--disable-slash-commands", "--tools", "Read,Glob,Grep");
    args.push("--mcp-config", JSON.stringify({ mcpServers: { infinite_team: {
      type: "stdio",
      command: node ?? process.execPath,
      args: [...(development ? ["--import", import.meta.resolve("tsx")] : []), join(dirname(relayPath), development ? "team-mcp.ts" : "team-mcp.js")],
      env: {
        INFINITE_HOOK_URL: "${INFINITE_HOOK_URL}",
        INFINITE_HOOK_TOKEN: "${INFINITE_HOOK_TOKEN}",
        INFINITE_TEAM_ASSIGNMENT: "${INFINITE_TEAM_ASSIGNMENT}",
        INFINITE_MISSION_ASSIGNMENT: "${INFINITE_MISSION_ASSIGNMENT:-}",
        ...(isolatedPublication ? { INFINITE_RELAY_PUBLICATION: "1" } : {}),
        ...(withEntryTools ? { INFINITE_TEAM_ENTRY_TOOLS: "1" } : {}),
      },
    } } }));
    if (!headlessLaunch(provider, profile).allowlist.includes("mcp__infinite_team__report"))
      args.push("--allowedTools", "mcp__infinite_team__report");
  }
  if (team && provider === "codex") {
    if (!hooks) throw new Error("Codex team reporting requires its authenticated report channel");
    const development = relayPath.endsWith(".ts");
    const serverArgs = [...(development ? ["--import", import.meta.resolve("tsx")] : []), join(dirname(relayPath), development ? "team-mcp.ts" : "team-mcp.js")];
    for (const [key, value] of Object.entries({
      command: node ?? process.execPath,
      args: serverArgs,
      env_vars: ["INFINITE_HOOK_URL", "INFINITE_HOOK_TOKEN", "INFINITE_TEAM_ASSIGNMENT", "INFINITE_PROJECT_ID", ...hostEgressEnvVars],
      "tools.report.approval_mode": "approve",
      ...(withEntryTools ? {
        "env.INFINITE_TEAM_ENTRY_TOOLS": "1",
        "tools.entry_post.approval_mode": "approve",
        "tools.entry_list.approval_mode": "approve",
        "tools.entry_get.approval_mode": "approve",
      } : {}),
    })) args.push("-c", `mcp_servers.infinite_team.${key}=${JSON.stringify(value)}`);
  }
  const relay = relayPath.endsWith(".ts")
    ? ["node", "--import", import.meta.resolve("tsx"), relayPath]
    : [node ?? "node", relayPath];
  const attribution = team && provider === "claude" && !headlessLaunch(provider, profile).allowlist.includes("mcp__infinite_team__mission_report")
    ? MEMBER_ATTRIBUTION : undefined;
  const requested = provider === "claude" && channel === false && (codeMode || attribution)
    ? { ...(codeMode ? { env: { [CLAUDE_CODE_MODE_ENV]: "1" } } : {}), ...attribution } : undefined;
  if (hooks && provider === "claude" && enabled.claude && channel === false) {
    const handler = { type: "command", command: [...relay, "claude"].join(" "), timeout: 10 };
    const settings = {
      disableAllHooks: false,
      hooks: Object.fromEntries(
        CLAUDE_EVENTS.map((e) => [e, [{ hooks: [handler] }]]),
      ),
      ...requested,
    };
    args.push("--settings", JSON.stringify(settings));
  } else if (requested && nativeArgCount <= profile.args.length && !profile.args.some(arg => arg === "--settings" || arg.startsWith("--settings="))) {
    args.splice(profile.args.length - nativeArgCount, 0, "--settings", JSON.stringify(requested));
  }
  if (hooks && channel !== false && defaultProviderRegistry.canDelegatePermissions(provider))
    args.push(...headlessChannelArgs(relayPath, channel, enabled.claude, codeMode, node, attribution));
  if (team && provider === "claude" && channel === false) {
    if (profile.args.some(arg => arg === "--setting-sources" || arg.startsWith("--setting-sources=")))
      throw new Error("A Claude team launch chooses its own setting sources; remove --setting-sources from the profile.");
    args.push("--setting-sources", "user");
  }
  if (hooks && provider === "codex") {
    args.push("-c", `notify=[${[...relay, "codex-notify"].map(tomlString).join(",")}]`);
    if (enabled.codex) {
      const command = [...relay, "codex"].join(" ");
      for (const event of CODEX_EVENTS)
        args.push(
          "-c",
          `hooks.${event}=[{hooks=[{type="command",command=${tomlString(command)}}]}]`,
        );
      args.push("--dangerously-bypass-hook-trust");
      args.push(
        "-c",
        `tui.notifications=["agent-turn-complete","approval-requested","async-question","plan-mode-prompt"]`,
      );
      args.push("-c", `tui.notification_method="osc9"`);
      args.push("-c", `tui.notification_condition="always"`);
    } else if (team) {
      args.push("--disable", "hooks");
    }
  }
  if (trustedCwd && provider === "codex") args.push(...codexTrustArgs(trustedCwd));
  if (provider === "antigravity" && team) {
    if (!hooks) throw new Error("Antigravity team reporting requires its authenticated report channel");
    if (!prompt) throw new Error("An Antigravity team launch requires its assignment prompt");
    args.push("--output-format", "stream-json", "--print", prompt);
  } else if (provider === "antigravity" && prompt) {
    if (!/^-{1,2}(?:i|prompt-interactive|p|print|prompt)$/.test(args.at(-1) ?? "")) args.push("--prompt-interactive");
    args.push(prompt);
  } else if (prompt)
    args.push(...(provider === "opencode"
      ? [team && (teamModelProfile?.provider === "opencode" || profile.args.includes("--standalone")) ? "--" : "--prompt", prompt]
      : [prompt]));
  return { command: profile.command, args };
}

export function assignmentEnvironment(team: TeamAssignment, provider: Provider) {
  const { verificationRefused: _refused, entryTools, hostProfiles: _hostProfiles, ...binding } = team;
  return {
    INFINITE_TEAM_ASSIGNMENT: JSON.stringify(binding),
    ...(provider === "antigravity" && entryTools && team.role !== "mission-coordinator" ? { INFINITE_TEAM_ENTRY_TOOLS: "1" as const } : {}),
  };
}

export async function localWorkerEnvironment(
  config: OpenCodeMemberBootstrap, executionIdentity: ExecutionIdentity,
  hooks: { url: string; token: string } | null, lifecycle: (data: Record<string, unknown>) => void,
) {
  const { session, profile } = config, { provider } = session;
  const env: Record<string, string> = { ...config.openCodeMemberEnv };
  if (!config.openCodeMemberEnv) {
    for (const name of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
  }
  env.TERM = "xterm-256color";
  addProjectIdToLaunchEnv(env, session.projectId);
  if (isBuiltInProvider(provider)) {
    addClaudeCodeModeToLaunchEnv(env, config.codeMode && !session.headless?.channel);
    if (config.codexTraceRoot) env.CODEX_ROLLOUT_TRACE_ROOT = config.codexTraceRoot;
  }
  if (config.github) {
    env.INFINITE_GITHUB_GRANT = config.github.grant;
    env.INFINITE_GITHUB_PROXY = config.github.proxy;
  }
  if (session.team) {
    if (!hooks || !isBuiltInProvider(provider)) throw new Error("Team report channel could not start");
    Object.assign(env, assignmentEnvironment(session.team, provider));
    if (config.teamContextPath) env.INFINITE_TEAM_CONTEXT_PATH = config.teamContextPath;
    if (session.team.role === "mission-coordinator")
      env.INFINITE_MISSION_ASSIGNMENT = JSON.stringify({ missionId: session.team.runId, memberId: session.team.memberId, revision: session.team.revision });
    if (session.workspaceTrusted) {
      env.INFINITE_TRUSTED_WORKSPACE = session.cwd;
      if (provider === "claude" && env.HOME && !/(^|\/)sudo$/.test(profile.command))
        try { await recordClaudeTrustAsync(claudeConfigPath(env.HOME), session.cwd); }
        catch (error) { lifecycle({ workspaceTrust: "unrecorded", reason: error instanceof Error ? error.message : String(error) }); }
    }
  }
  if (config.permissionChannel && !hooks) throw new Error("The permission channel could not start");
  if (hooks && isBuiltInProvider(provider)) {
    env.INFINITE_HOOK_URL = hooks.url;
    env.INFINITE_HOOK_TOKEN = hooks.token;
  }
  const egress = workerEgressEnvironment(session.projectId, session.id, process.env, Date.now(), executionIdentity);
  if (egress.status === "invalid") throw new Error("The egress proxy address this worker inherited is unusable, so the session was not started");
  clearEgressEnvironment(env); Object.assign(env, egress.env);
  if (egress.status === "no-key") lifecycle({ egress: "no-credential" });
  return { env, egress };
}
