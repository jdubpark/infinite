import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { spawn, type IPty } from "node-pty";
import { z } from "zod";
import { argvSchema, SILENCE_MS, terminalSize, type ExitRecord } from "./link-protocol.js";
import { serveHooks } from "./runner-hooks.js";
import { attach, claimRunner, serveLink } from "./runner-link.js";
import { replacePrivateFile, RunnerStore, type RunnerActions } from "./runner-store.js";

const folder = z.string().refine(path => isAbsolute(path) && !path.includes("\0"));
const accountId = z.int().positive().max(0x7fffffff);
const launchSchema = z.strictObject({
  argv: argvSchema,
  cwd: folder,
  scratch: folder.optional(),
  user: z.strictObject({
    uid: accountId, gid: accountId, home: folder, name: z.string().min(1).refine(name => !name.includes("\0")),
  }).optional(),
  provider: z.enum(["claude", "antigravity"]).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().refine(value => !value.includes("\0"))),
  ...terminalSize,
  hookToken: z.string().regex(/^[A-Za-z0-9._~-]{32,}$/).optional(),
  hookWaitMs: z.int().min(1).max(5000).default(5000),
  silenceMs: z.int().positive().max(0x7fffffff).default(SILENCE_MS),
});

type RunChild = (file: string, args: string[]) => Promise<void>;
type Finish = (pty: IPty, env: Record<string, string>, run: RunChild) => Promise<Pick<ExitRecord, "tailComplete" | "drain">>;
const skipDrain: Finish = async () => ({ tailComplete: true, drain: "skipped" });
const execute = promisify(execFile);

class LaunchError extends Error {}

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

export async function serve(dir: string, file: string, finish: Finish = skipDrain): Promise<void> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  const uid = process.geteuid?.();
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new LaunchError("Expected a private Sprite runner directory");
  }
  const launch = launchSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const { user, cwd } = launch;
  if (user && uid !== 0) throw new LaunchError("Sprite provider account requires a root runner");
  const identity = user ? { uid: user.uid, gid: user.gid } : {};
  const path = await claimRunner(dir);
  const store = new RunnerStore(dir);
  const token = launch.hookToken ?? randomBytes(32).toString("hex");
  replacePrivateFile(join(dir, "hook.token"), token);
  const hooks = await serveHooks(token, launch.hookWaitMs);
  const env: Record<string, string> = {
    ...launch.env, TERM: "xterm-256color", INFINITE_HOOK_URL: hooks.url, INFINITE_HOOK_TOKEN: token,
  };
  if (user) {
    process.setgroups?.([]);
    env.HOME = user.home;
    env.USER = env.LOGNAME = user.name;
  }
  if (launch.scratch) env.TMPDIR = launch.scratch;
  const run: RunChild = async (file, args) => {
    await execute(file, args, { cwd, env, ...identity, timeout: 10_000, killSignal: "SIGKILL" });
  };
  let provider: IPty | undefined;
  let finishing = false;

  async function prepare(argv: string[]) {
    await requireExecutable(argv[0], env.PATH, run);
    if (launch.provider === "claude") await trustClaude(cwd, env, run);
  }

  function spawnProvider(argv: string[]) {
    const { cols, rows } = store.lastSize ?? launch;
    const pty = spawn(argv[0], argv.slice(1), {
      name: "xterm-256color", cwd, env, ...identity, cols, rows, encoding: null,
    });
    provider = pty;
    const output = pty.onData(data => publish(store.append({ k: "o", d: Buffer.from(data).toString("base64") })));
    pty.onExit(async ({ exitCode, signal }) => {
      finishing = true;
      const tail = await finish(pty, env, run).catch(() => ({ tailComplete: false, drain: "failed" as const }));
      output.dispose();
      provider = undefined;
      finishing = false;
      publish(store.append({ k: "x", code: exitCode, signal: signal || null, lost: false, ...tail }));
    });
    return { k: "started" as const, pid: pty.pid, cols, rows };
  }

  const actions: RunnerActions = {
    async start(argv) {
      await prepare(argv);
      return spawnProvider(argv);
    },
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

  if (!store.lastOut) await prepare(launch.argv);
  const publish = serveLink(path, store, hooks, actions, launch.silenceMs);
  if (!store.lastOut) store.append(spawnProvider(launch.argv));
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: { dir: { type: "string" }, "argv-file": { type: "string" } },
  });
  if (!values.dir || positionals.length !== 1) throw new Error("Expected runner serve|attach --dir D");
  const dir = resolve(values.dir);
  if (positionals[0] === "attach") return attach(join(dir, "attach.sock"));
  if (positionals[0] === "serve") return serve(dir, values["argv-file"] ?? join(dir, "launch.json"));
  throw new Error("Unknown runner command");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof LaunchError ? error.message : "Could not start Sprite runner");
    process.exit(1);
  });
}
