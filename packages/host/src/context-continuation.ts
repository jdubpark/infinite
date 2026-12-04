import { ContentError } from "./session-content.js";
import { sudoShape } from "./sudo-profile.js";
import type { AgentProfile, Provider } from "./types.js";

const historyError = () => new ContentError(
  "Native conversation selection can reuse history from another project. Use infinite resume SESSION_ID to continue a recorded session.",
  400,
);

const optionValues: Partial<Record<Provider, ReadonlySet<string>>> = {
  antigravity: new Set([
    "--conversation", "-r", "--resume", "--model", "--effort", "--mode", "--project", "--settings",
    "--output-format", "--input-format", "--json-schema", "--log-file", "--add-dir", "--agent", "--print-timeout",
  ]),
  claude: new Set([
    "--add-dir", "--agent", "--agents", "--allowedTools", "--allowed-tools", "--append-system-prompt",
    "--autocompact", "--betas", "--debug", "--debug-file", "--effort", "--environment", "--fallback-model",
    "--file", "--input-format", "--json-schema", "--max-budget-usd", "--mcp-config", "--model", "--name",
    "--output-format", "--permission-mode", "--permission-prompts", "--plugin-dir", "--plugin-url", "--prompt-suggestions",
    "--remote-control", "--remote-control-session-name-prefix", "--setting-sources", "--settings", "--system-prompt",
    "--system-prompt-file", "--system-prompt-snapshot", "--tools", "--worktree", "-d", "-n",
  ]),
  codex: new Set([
    "--add-dir", "--ask-for-approval", "--cd", "--color", "--config", "--cyber-access-program", "--disable", "--enable",
    "--image", "--local-provider", "--model", "--output-last-message", "--output-schema", "--profile", "--remote",
    "--remote-auth-token-env", "--sandbox", "--thread-source", "-C", "-a", "-c", "-i", "-m", "-o", "-p", "-s",
  ]),
  grok: new Set([
    "--agent", "--agents", "--allow", "--deny", "--disallowed-tools", "--debug-file", "--json-schema", "--max-turns",
    "--model", "--output-format", "--permission-mode", "--prompt-file", "--prompt-json", "--rules", "--sandbox",
    "--cwd", "--effort", "--leader-socket", "--reasoning-effort", "--session-id", "--single", "--system-prompt",
    "--system-prompt-override", "--tools", "--worktree", "--worktree-ref", "--ref", "--allowed-tools", "--allowedTools",
    "--disallowedTools", "-m", "-p", "-r", "-s", "-w",
  ]),
  opencode: new Set([
    "--agent", "--cors", "--hostname", "--log-level", "--mdns-domain", "--model", "--port", "--prompt",
    "--replay-limit", "-m",
  ]),
};

const shortValues: Partial<Record<Provider, ReadonlySet<string>>> = {
  claude: new Set(["d", "n"]),
  codex: new Set(["C", "a", "c", "i", "m", "o", "p", "s"]),
  grok: new Set(["m", "p", "s", "w"]),
  opencode: new Set(["m"]),
};

const historyFlags: Partial<Record<Provider, ReadonlySet<string>>> = {
  claude: new Set(["-c", "--continue", "-r", "--resume", "--fork-session", "--from-pr", "--teleport", "--cloud"]),
  antigravity: new Set(["-c", "--continue", "-r", "--resume", "--conversation"]),
  codex: new Set([]),
  grok: new Set(["-c", "--continue", "-r", "--resume", "--fork-session"]),
  opencode: new Set(["-c", "--continue", "-s", "--session", "--fork"]),
};

const historyCommands: Partial<Record<Provider, ReadonlySet<string>>> = {
  claude: new Set(["attach", "respawn"]),
  codex: new Set(["resume", "fork", "queue"]),
  grok: new Set(["sessions"]),
  opencode: new Set(["attach", "import"]),
};

export function assertFreshNativeContext(provider: Provider, args: string[]): void {
  const flags = historyFlags[provider];
  const values = optionValues[provider];
  const commands = historyCommands[provider];

  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === "--") return;

    const equals = argument.indexOf("=");
    let flag = equals > 0 ? argument.slice(0, equals) : argument;
    if (provider === "antigravity" && /^-[a-z][a-z-]+$/.test(flag)) flag = "-" + flag;
    if (flags?.has(flag)) throw historyError();
    if (provider === "antigravity" && /^-[cr]/.test(argument) && !["--remote-agent", "--remote-control"].includes(flag))
      throw historyError();
    if (provider !== "antigravity" && !argument.startsWith("--") && argument.startsWith("-")) {
      const valued = shortValues[provider];
      const history = flags;
      for (const shortFlag of argument.slice(1)) {
        if (history?.has(`-${shortFlag}`)) throw historyError();
        if (valued?.has(shortFlag)) break;
      }
    }

    if (argument.startsWith("-")) {
      if (values?.has(flag) && equals < 0 && args[i + 1] && !args[i + 1].startsWith("-")) i++;
      continue;
    }

    if (commands?.has(argument)) throw historyError();
  }
}

export function assertFreshAntigravityProfile(profile: AgentProfile): void {
  if (!/(^|\/)sudo$/.test(profile.command)) return assertFreshNativeContext("antigravity", profile.args);
  const shape = sudoShape(profile.args);
  if (!shape.ok) throw new ContentError("Antigravity sudo profiles require an explicit -- executable boundary.");
  assertFreshNativeContext("antigravity", shape.providerArgs);
}

export const isLaunchModel = (value: unknown): value is string =>
  typeof value === "string" && /^[\w][\w.:/@#-]{0,179}$/.test(value);

export function launchModel(session: { provider: Provider; nativeArgs?: string[] }, profile: AgentProfile | undefined): string | undefined {
  const { provider } = session;
  let configured = profile?.args ?? [];
  if (profile && /(^|\/)sudo$/.test(profile.command)) {
    const shape = sudoShape(configured);
    if (!shape.ok) return undefined;
    configured = shape.providerArgs;
  }
  const args = [...configured, ...(session.nativeArgs ?? [])];
  const shortModel = shortValues[provider]?.has("m");
  let model: string | undefined, configModel: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") break;
    const [rawFlag, inline] = arg.split(/=(.*)/s, 2);
    const flag = provider === "antigravity" && /^-[a-z][a-z-]+$/.test(rawFlag) ? "-" + rawFlag : rawFlag;
    if (flag === "--model" || (shortModel && flag === "-m")) {
      model = inline ?? args[++index];
    } else if (shortModel && flag.startsWith("-m")) {
      model = arg.slice(2);
    } else if (provider === "codex" && (flag === "--config" || flag.startsWith("-c"))) {
      const override = flag === "--config" || flag === "-c" ? inline ?? args[++index] : arg.slice(2);
      const value = /^\s*(?:"model"|'model'|model)\s*=\s*(.*?)\s*$/.exec(override ?? "")?.[1];
      if (value !== undefined) configModel = value.replace(/^(["'])(.*)\1$/, "$2");
    } else if (inline === undefined && optionValues[provider]?.has(flag)) {
      index++;
    }
  }
  const selected = model ?? configModel;
  return isLaunchModel(selected) ? selected : undefined;
}

export function nativeResumeArgs(provider: Provider, id: string): string[] | undefined {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) return undefined;
  switch (provider) {
    case "claude": return ["--resume", id];
    case "codex": return ["resume", id];
    case "opencode": return ["--session", id];
    case "antigravity": return ["--conversation", id];
  }
}
