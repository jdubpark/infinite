import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { spawn, type IPty } from "node-pty";
import { z } from "zod";
import { argvSchema, terminalSize, type ExitRecord, type HostFrame } from "./link-protocol.js";
import { serveHooks } from "./runner-hooks.js";
import { attach, claimRunner, serveLink } from "./runner-link.js";
import { replacePrivateFile, RunnerStore } from "./runner-store.js";

const folder = z.string().refine(isAbsolute);
const launchSchema = z.strictObject({
  argv: argvSchema,
  cwd: folder,
  scratch: folder.optional(),
  provider: z.enum(["claude", "antigravity"]).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().refine(value => !value.includes("\0"))),
  ...terminalSize,
  hookToken: z.string().regex(/^[A-Za-z0-9._~-]{32,}$/).optional(),
  hookWaitMs: z.int().min(1).max(5000).default(5000),
});

type Finish = (pty: IPty, env: Record<string, string>) => Promise<Pick<ExitRecord, "tailComplete" | "drain">>;
const skipDrain: Finish = async () => ({ tailComplete: true, drain: "skipped" });

function trustClaude(cwd: string, env: Record<string, string>): void {
  if (!env.HOME || !isAbsolute(env.HOME)) throw new Error("Claude requires a Sprite home");
  const source = import.meta.url.endsWith(".ts");
  const cli = fileURLToPath(new URL(source ? "../workspace-trust.ts" : "../workspace-trust.js", import.meta.url));
  const loader = source ? ["--import", import.meta.resolve("tsx")] : [];
  env.INFINITE_TRUSTED_WORKSPACE = cwd;
  execFileSync(process.execPath, [...loader, cli, "claude"], { cwd, env, stdio: "ignore", timeout: 10000 });
}

export async function serve(dir: string, file: string, finish: Finish = skipDrain): Promise<void> {
  const launch = launchSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = await claimRunner(dir);
  const store = new RunnerStore(dir);
  const token = launch.hookToken ?? randomBytes(32).toString("hex");
  replacePrivateFile(join(dir, "hook.token"), token);
  const hooks = await serveHooks(token, launch.hookWaitMs);
  const env: Record<string, string> = {
    ...launch.env, TERM: "xterm-256color", INFINITE_HOOK_URL: hooks.url, INFINITE_HOOK_TOKEN: token,
  };
  if (launch.scratch) env.TMPDIR = launch.scratch;
  let { cols, rows } = launch;
  let provider: IPty | undefined;
  let finishing = false;

  function start(argv: string[]) {
    if (launch.provider === "claude") trustClaude(launch.cwd, env);
    const pty = spawn(argv[0], argv.slice(1), {
      name: "xterm-256color", cwd: launch.cwd, env, cols, rows, encoding: null,
    });
    provider = pty;
    const started = store.append({ k: "started", pid: pty.pid, cols, rows });
    queueMicrotask(() => publish(started));
    const output = pty.onData(data => publish(store.append({ k: "o", d: Buffer.from(data).toString("base64") })));
    pty.onExit(async ({ exitCode, signal }) => {
      finishing = true;
      const tail = await finish(pty, env).catch(() => ({ tailComplete: false, drain: "failed" as const }));
      output.dispose();
      provider = undefined;
      finishing = false;
      publish(store.append({ k: "x", code: exitCode, signal: signal || null, lost: false, ...tail }));
    });
  }

  function apply(frame: HostFrame) {
    if (frame.k === "hr") return hooks.reply(frame);
    if (frame.k === "relaunch") {
      if (!provider) start(frame.argv);
      return;
    }
    if (!provider || finishing) return;
    switch (frame.k) {
      case "i": provider.write(Buffer.from(frame.d, "base64")); break;
      case "z":
        provider.resize(frame.cols, frame.rows);
        cols = frame.cols;
        rows = frame.rows;
        break;
      case "s": provider.kill(frame.signal); break;
    }
  }

  const publish = serveLink(path, store, hooks, apply);
  if (!store.lastOut) start(launch.argv);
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
  main().catch(() => {
    console.error("Could not start Sprite runner");
    process.exit(1);
  });
}
