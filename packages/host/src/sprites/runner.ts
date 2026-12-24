import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { spawn, type IPty } from "node-pty";
import { z } from "zod";
import { gatewaysSchema } from "./launch-spec.js";
import { argvSchema, PING_MS, SILENCE_MS, terminalSize, type ExitRecord } from "./link-protocol.js";
import {
  bootProvider, LaunchError, privateDirectory, providerAccount, providerCommand, providerEvents, readLaunch, remaining, watchSandbox,
} from "./runner-account.js";
import { serveHooks } from "./runner-hooks.js";
import { attach, claimRunner, serveLink } from "./runner-link.js";
import { replacePrivateFile, RunnerStore, type RunnerActions } from "./runner-store.js";
import { Sandbox } from "./sandbox.js";

const folder = z.string().refine(path => isAbsolute(path) && !path.includes("\0"));
const accountId = z.int().positive().max(0x7fffffff);
const launchSchema = z.strictObject({
  argv: argvSchema,
  cwd: folder,
  scratch: folder.optional(),
  user: z.strictObject({
    uid: accountId, gid: accountId, home: folder, name: z.string().min(1).refine(name => !name.includes("\0")),
  }).optional(),
  testOwnAccount: z.literal(true).optional(),
  gateways: gatewaysSchema.optional(),
  provider: z.enum(["claude", "antigravity", "codex"]).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().refine(value => !value.includes("\0"))),
  ...terminalSize,
  hookToken: z.string().regex(/^[A-Za-z0-9._~-]{32,}$/).optional(),
  hookWaitMs: z.int().min(1).max(5000).default(5000),
  silenceMs: z.int().min(2 * PING_MS).max(0x7fffffff).default(SILENCE_MS),
});

type RunChild = (file: string, args: string[]) => Promise<void>;
type Finish = (pty: IPty, env: Record<string, string>, run: RunChild) => Promise<Pick<ExitRecord, "tailComplete" | "drain">>;
const skipDrain: Finish = async () => ({ tailComplete: true, drain: "skipped" });
const execute = promisify(execFile);

async function trustClaude(cwd: string, env: Record<string, string>, run: RunChild) {
  if (!env.HOME || !isAbsolute(env.HOME)) throw new Error("Claude requires a Sprite home");
  const source = import.meta.url.endsWith(".ts");
  const cli = fileURLToPath(new URL(source ? "../workspace-trust.ts" : "../workspace-trust.js", import.meta.url));
  const loader = source ? ["--import", import.meta.resolve("tsx")] : [];
  env.INFINITE_TRUSTED_WORKSPACE = cwd;
  await run(process.execPath, [...loader, cli, "claude"]);
}

async function requireExecutable(command: string, path: string | undefined, run: RunChild) {
  const candidates = command.includes("/") ? [command]
    : (path ?? "/usr/bin:/bin").split(delimiter).map(dir => dir ? dir + "/" + command : command);
  const check = 'for file in "$@"; do [ -f "$file" ] && [ -x "$file" ] && exit 0; done; exit 1';
  await run("/bin/sh", ["-c", check, "sh", ...candidates]);
}

export async function serve(directory: string, file: string, finish: Finish = skipDrain): Promise<void> {
  const uid = process.geteuid!();
  const dir = privateDirectory(directory, uid, true);
  const launch = launchSchema.parse(readLaunch(file, uid));
  const user = providerAccount(uid, launch);
  const { cwd } = launch;
  const path = await claimRunner(dir);
  const store = new RunnerStore(dir);
  const token = launch.hookToken ?? randomBytes(32).toString("hex");
  replacePrivateFile(join(dir, "hook.token"), token);
  const hooks = await serveHooks(token, launch.hookWaitMs, launch.gateways);
  const env: Record<string, string> = {
    ...launch.env, ...hooks.gatewayEnv, TERM: "xterm-256color", INFINITE_HOOK_URL: hooks.url, INFINITE_HOOK_TOKEN: token,
  };
  if (user) {
    env.HOME = user.home;
    env.USER = env.LOGNAME = user.name;
  }
  if (launch.scratch) env.TMPDIR = launch.scratch;
  const childRunner = (deadline: number): RunChild => async (file, args) => {
    const child = providerCommand(user, cwd, [file, ...args]);
    await execute(child.file, child.args, { ...child.options, env, timeout: remaining(deadline), killSignal: "SIGKILL" });
  };
  let provider: IPty | undefined;
  let finishing = false;
  const sandbox = user && new Sandbox(user);
  const events = providerEvents(store);

  async function spawnProvider(argv: string[], deadline: number) {
    const run = childRunner(deadline);
    await requireExecutable(argv[0], env.PATH, run);
    if (launch.provider === "claude") await trustClaude(cwd, env, run);
    const { cols, rows } = store.lastSize ?? launch;
    const child = providerCommand(user, cwd, argv);
    remaining(deadline);
    const pty = spawn(child.file, child.args, {
      name: "xterm-256color", ...child.options, env, cols, rows, encoding: null,
    });
    provider = pty;
    const output = pty.onData(data => {
      if (provider === pty) events.emit({ k: "o", d: Buffer.from(data).toString("base64") });
    });
    pty.onExit(async ({ exitCode, signal }) => {
      if (provider !== pty) return output.dispose();
      finishing = true;
      const tail = await finish(pty, env, childRunner(performance.now() + 15_000))
        .catch(() => ({ tailComplete: false, drain: "failed" as const }));
      output.dispose();
      if (provider !== pty) return;
      provider = undefined;
      finishing = false;
      events.emit({ k: "x", code: exitCode, signal: signal || null, lost: false, ...tail });
    });
    return { k: "started" as const, pid: pty.pid, cols, rows };
  }

  const actions: RunnerActions = {
    start: await bootProvider(store, launch.argv, sandbox, spawnProvider),
    apply(frame) {
      if (frame.k === "hr") return hooks.reply(frame);
      if (!provider || finishing) return;
      switch (frame.k) {
        case "i": provider.write(Buffer.from(frame.d, "base64")); break;
        case "z": provider.resize(frame.cols, frame.rows); break;
        case "s": provider.kill(frame.signal); break;
      }
    },
  };

  const link = serveLink(path, store, hooks, actions, launch.silenceMs);
  events.bind(link.publish);
  if (sandbox) watchSandbox(sandbox, link.enqueue, () => {
    provider = undefined;
    finishing = false;
  }, events.emit);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { dir: { type: "string" }, "argv-file": { type: "string" } },
  });
  if (!values.dir || positionals.length !== 1) throw new Error("Expected runner serve|attach --dir D");
  const dir = resolve(values.dir);
  if (positionals[0] === "attach") return attach(join(privateDirectory(dir, process.geteuid!()), "attach.sock"));
  if (positionals[0] === "serve") return serve(dir, values["argv-file"] ?? join(dir, "launch.json"));
  throw new Error("Unknown runner command");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof LaunchError ? error.message : "Could not start Sprite runner");
    process.exit(1);
  });
}
