import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { hostEgressEnvironment } from "./egress.js";
import {
  runNanocodeScout,
  type NanocodeScoutOptions,
  type NanocodeScoutResult,
  type NanocodeThinkingLevel,
} from "./nanocode-scout.js";

const VALID_THINKING = new Set<NanocodeThinkingLevel>(["none", "low", "medium", "high", "xhigh"]);

export interface NanocodeScoutCliDeps {
  run?: (options: NanocodeScoutOptions) => Promise<NanocodeScoutResult>;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  setExitCode?: (code: number) => void;
}

const USAGE = [
  "Usage: infinite nanocode-scout [options] -- <prompt>",
  "",
  "Run an opt-in metered read-only scout via infinite-nanocode-worker.",
  "Requires OPENAI_API_KEY in the environment (subscriptions are disabled).",
  "",
  "Options:",
  "  --cd <dir>            Workspace directory to inspect (default: cwd)",
  "  --model <model>       Model id (default: gpt-6.3-astra)",
  "  --thinking <level>    Thinking level: none|low|medium|high|xhigh (default: low)",
  "  --timeout-secs <n>    Timeout in seconds (default: 120)",
  "  --binary <path>       Path to infinite-nanocode-worker binary (or INFINITE_NANOCODE_WORKER)",
  "  --base-url <url>      Optional OpenAI-compatible base URL",
  "  --prompt <text>       Scout prompt (alternative to positional prompt)",
  "  --json                Emit full JSON result including usage and gate counts",
  "  --help, -h            Show this help text",
].join("\n");

export async function handleNanocodeScoutCommand(
  argv: string[],
  deps: NanocodeScoutCliDeps = {},
): Promise<boolean> {
  if (argv[0] !== "nanocode-scout") return false;

  const stdout = deps.stdout ?? (text => process.stdout.write(`${text}\n`));
  const stderr = deps.stderr ?? (text => process.stderr.write(`${text}\n`));
  const setExitCode = deps.setExitCode ?? (code => { process.exitCode = code; });
  const env = deps.env ?? process.env;
  const run = deps.run ?? runNanocodeScout;
  const baseCwd = deps.cwd ?? process.cwd();

  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options: {
      cd: { type: "string" },
      model: { type: "string" },
      thinking: { type: "string" },
      "timeout-secs": { type: "string" },
      binary: { type: "string" },
      "base-url": { type: "string" },
      prompt: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });

  if (values.help) {
    stdout(USAGE);
    return true;
  }

  const prompt = (values.prompt ?? positionals.join(" ")).trim();
  if (!prompt) {
    stderr("infinite nanocode-scout: missing prompt. Pass --prompt <text> or -- <prompt>.");
    setExitCode(2);
    return true;
  }

  const thinkingRaw = (values.thinking ?? "low").trim().toLowerCase();
  if (!VALID_THINKING.has(thinkingRaw as NanocodeThinkingLevel)) {
    stderr(`infinite nanocode-scout: invalid --thinking '${thinkingRaw}'. Expected none|low|medium|high|xhigh.`);
    setExitCode(2);
    return true;
  }

  let timeoutMs = 120_000;
  if (values["timeout-secs"] !== undefined) {
    const secs = Number(values["timeout-secs"]);
    if (!Number.isFinite(secs) || secs <= 0) {
      stderr(`infinite nanocode-scout: invalid --timeout-secs '${values["timeout-secs"]}'.`);
      setExitCode(2);
      return true;
    }
    timeoutMs = Math.trunc(secs * 1000);
  }

  const apiKey = (env.OPENAI_API_KEY ?? "").trim();
  if (!apiKey) {
    stderr("infinite nanocode-scout: OPENAI_API_KEY is required (metered API key only; subscriptions are disabled).");
    setExitCode(2);
    return true;
  }

  const binaryPath = resolve(
    baseCwd,
    values.binary ?? env.INFINITE_NANOCODE_WORKER ?? "packages/nanocode-worker/target/release/infinite-nanocode-worker",
  );
  const cwd = resolve(baseCwd, values.cd ?? ".");

  const result = await run({
    binaryPath,
    cwd,
    prompt,
    apiKey,
    ...(values.model ? { model: values.model } : {}),
    thinking: thinkingRaw as NanocodeThinkingLevel,
    ...(values["base-url"] ? { baseUrl: values["base-url"] } : {}),
    timeoutMs,
    egress: hostEgressEnvironment(),
  });

  if (values.json) {
    stdout(JSON.stringify(result));
  } else if (result.ok) {
    stdout(result.text);
  } else {
    stderr(`infinite nanocode-scout: ${result.error ?? "scout failed"}`);
  }

  if (!result.ok) {
    setExitCode(result.timedOut ? 124 : (result.exitCode ?? 1));
  }
  return true;
}
