import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parseRuleset, policy, requireFilter } from "./sandbox-rules.js";

type Identity = { uid: number; gid: number };
type Command = { argv: string[]; timeout: number; user?: Identity; input?: string };
export type SandboxCommand = (command: Command) => Promise<string>;
type SocketInfo = Pick<Stats, "uid" | "gid" | "mode" | "dev" | "ino" | "isSocket">;
type Endpoint = { host: string; port: number };
interface SandboxOptions {
  recheck?: boolean;
  run?: SandboxCommand;
  stat?: (path: string) => Promise<SocketInfo>;
  process?: Pick<NodeJS.Process, "setgroups" | "geteuid">;
  now?: () => number;
  interfaces?: typeof networkInterfaces;
}

const nft = "/usr/sbin/nft";
const socket = "/.sprite/api.sock";
const self = fileURLToPath(import.meta.url);
const failure = () => new Error("Sandbox lockdown failed");
const env = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" };

export const execute: SandboxCommand = ({ argv: [file, ...args], timeout, user, input }) => new Promise((accept, reject) => {
  const child = execFile(file, args, {
    cwd: "/", ...user, timeout, killSignal: "SIGKILL", encoding: "utf8", env,
  }, (error, stdout) => error ? reject(failure()) : accept(stdout));
  child.stdin?.on("error", () => reject(failure()));
  child.stdin?.end(input);
});

function refused({ host, port }: Endpoint): Promise<boolean> {
  return new Promise((accept, reject) => {
    const connection = createConnection({ host, port });
    connection.setTimeout(2000, () => { connection.destroy(); reject(failure()); });
    connection.once("connect", () => { connection.destroy(); accept(false); });
    connection.once("error", (error: NodeJS.ErrnoException) => {
      if (["ECONNREFUSED", "EACCES", "EPERM", "EHOSTUNREACH", "ENETUNREACH"].includes(error.code ?? "")) accept(true);
      else reject(failure());
    });
  });
}

async function writeDenied(path: string) {
  try {
    const file = await open(path, constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    await file.close();
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EACCES";
  }
}

function sudoDenied(file: string): Promise<boolean> {
  return new Promise(resolve => {
    const child = execFile(file, ["-n", "true"], { cwd: "/", env, timeout: 2000, killSignal: "SIGKILL" },
      error => resolve(typeof error?.code === "number" && error.code !== 0 && !error.killed));
    child.stdin?.end();
  });
}

export async function probe({ uid, gid }: Identity, endpoints: Endpoint[], path = socket, sudo = "/usr/bin/sudo") {
  if (process.geteuid?.() !== uid || process.getegid?.() !== gid || !uid || !gid || !endpoints.length) throw failure();
  const checks = await Promise.all([...endpoints.map(refused), writeDenied(path), sudoDenied(sudo)]);
  if (!checks.every(Boolean)) throw failure();
}

const terminate = `
if (!process.geteuid() || process.geteuid() !== Number(process.argv[1]) || process.getegid() !== Number(process.argv[2])) process.exit(1);
try { process.kill(-1, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
`;

const countAgentProcs = `
const fs = require("node:fs");
const targetUid = Number(process.argv[1]);
if (!Number.isInteger(targetUid) || targetUid <= 0) process.exit(1);
let alive = 0;
for (const entry of fs.readdirSync("/proc")) {
  if (!/^\\d+$/.test(entry)) continue;
  const pid = Number(entry);
  if (pid === process.pid) continue;
  try {
    const info = fs.statSync("/proc/" + entry);
    if (info.uid !== targetUid) continue;
    const statText = fs.readFileSync("/proc/" + entry + "/stat", "utf8");
    const closeParen = statText.lastIndexOf(")");
    if (closeParen < 0 || closeParen + 3 > statText.length) process.exit(1);
    const state = statText.slice(closeParen + 2, closeParen + 3);
    if (state !== "Z") alive += 1;
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ESRCH")) continue;
    process.exit(1);
  }
}
process.stdout.write(String(alive));
`;

export class Sandbox {
  private readonly user: Identity;
  private readonly now: () => number;
  private identified = false;
  private expected?: { rules: ReturnType<typeof parseRuleset>; socket: Pick<SocketInfo, "gid" | "dev" | "ino"> };

  constructor({ uid, gid }: Identity, private readonly options: SandboxOptions = {}) {
    this.user = { uid, gid };
    this.now = options.now ?? (() => performance.now());
  }

  private command(deadline: number, argv: string[], extra: Pick<Command, "input" | "user"> = {}) {
    const timeout = Math.ceil(deadline - this.now());
    if (!(timeout > 0)) throw failure();
    return (this.options.run ?? execute)({ argv, timeout, ...extra });
  }

  private async socketInfo() {
    const { stat = lstat } = this.options;
    const info = await stat(socket);
    if (!info.isSocket() || info.uid !== 0 || (info.mode & 0o7777) !== 0o660) throw failure();
    return { gid: info.gid, dev: info.dev, ino: info.ino };
  }

  private async rules(deadline: number) {
    return parseRuleset(await this.command(deadline, [nft, "-j", "list", "ruleset"]));
  }

  private async kill(deadline: number) {
    const { uid, gid } = this.user;
    await this.command(deadline, [process.execPath, "-e", terminate, String(uid), String(gid)], { user: this.user });
  }

  async killAgentProcesses(deadline: number): Promise<void> {
    await this.kill(deadline);
  }

  async hasAgentProcesses(deadline: number): Promise<boolean> {
    const out = await this.command(deadline, [process.execPath, "-e", countAgentProcs, String(this.user.uid)]);
    const count = Number(out.trim());
    if (!Number.isInteger(count) || count < 0) throw failure();
    return count > 0;
  }

  async terminateAndVerifyAgentProcesses(deadline: number): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.now() >= deadline) return false;
      try {
        await this.kill(deadline);
        const remaining = await this.hasAgentProcesses(deadline);
        if (!remaining) return true;
      } catch {
        if (this.now() >= deadline) return false;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    try {
      return !(await this.hasAgentProcesses(deadline));
    } catch {
      return false;
    }
  }

  private async protectedNow(deadline: number, sprite: number) {
    try {
      const info = await this.socketInfo();
      if (info.gid !== sprite) return;
      const rules = await this.rules(deadline);
      requireFilter(rules.filter, policy(rules.routes, this.user.uid));
      return { info, rules };
    } catch {
      return;
    }
  }

  async lockdown(deadline: number, mode: "normal" | "fork" = "normal"): Promise<void> {
    this.expected = undefined;
    if (this.options.run) return this.apply(deadline, mode);
    const lock = await open("/run/infinite-lockdown.lock", constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const timeout = Math.ceil(deadline - this.now());
      if (timeout <= 0) throw failure();
      const child = spawn("/usr/bin/flock", ["-x", "3"], {
        cwd: "/", env, stdio: ["ignore", "ignore", "ignore", lock.fd], timeout, killSignal: "SIGKILL",
      });
      const [code] = await once(child, "exit");
      if (code !== 0) throw failure();
      await this.apply(deadline, mode);
    } finally {
      await lock.close();
    }
  }

  private async apply(deadline: number, mode: "normal" | "fork") {
    const { uid, gid } = this.user;
    let canRunAgent = mode === "normal";
    try {
      if (![uid, gid].every(id => Number.isInteger(id) && id > 0 && id <= 0x7fffffff)) throw failure();
      if (!this.identified) {
        for (const [flag, id] of [["-u", uid], ["-g", gid]] as const) {
          if ((await this.command(deadline, ["/usr/bin/id", flag, "agent"])).trim() !== String(id)) throw failure();
        }
        this.identified = true;
      }
      (this.options.process ?? process).setgroups!([]);
      if (canRunAgent) await this.kill(deadline);
      const group = await this.command(deadline, ["/usr/bin/getent", "group", "sprite"]);
      const sprite = Number(/^sprite:[^:]*:(\d+):[^\n]*$/.exec(group.trim())?.[1]);
      if (!sprite || sprite === gid) throw failure();
      const current = mode === "fork" && this.options.recheck ? await this.protectedNow(deadline, sprite) : undefined;
      if (!current) {
        await this.command(deadline, ["/usr/bin/chown", "root:sprite", socket]);
        await this.command(deadline, ["/usr/bin/chmod", "0660", socket]);
      }
      const info = current?.info ?? await this.socketInfo();
      if (info.gid !== sprite) throw failure();
      const { routes } = current?.rules ?? await this.rules(deadline);
      const expected = policy(routes, uid);
      const { probes, ports } = expected;
      if (!current) await this.command(deadline, [nft, "-f", "-"], { input: expected.input });
      const rules = await this.rules(deadline);
      if (!isDeepStrictEqual(routes, rules.routes)) throw failure();
      requireFilter(rules.filter, expected);
      if (mode === "fork") {
        canRunAgent = true;
        if (!current) await this.kill(deadline);
      }
      const addresses = Object.values((this.options.interfaces ?? networkInterfaces)()).flat();
      const local = addresses.find(item => item?.family === "IPv4" && !item.internal);
      if (!local) throw failure();
      for (const port of ports) {
        for (const host of ["127.0.0.1", "::1", local.address]) probes.push({ host, port });
      }
      const result = await this.command(deadline, [
        process.execPath, self, "probe", String(uid), String(gid), JSON.stringify(probes),
      ], { user: this.user });
      if (result !== "ok" || !isDeepStrictEqual(info, await this.socketInfo()) || !isDeepStrictEqual(rules, await this.rules(deadline))
        || this.now() >= deadline) throw failure();
      this.expected = { rules, socket: info };
    } catch {
      if (this.identified && canRunAgent) await this.kill(this.now() + 2000).catch(() => {});
      throw failure();
    }
  }

  async intact(): Promise<boolean | undefined> {
    if (!this.expected) return undefined;
    try {
      return isDeepStrictEqual(this.expected.socket, await this.socketInfo())
        && isDeepStrictEqual(this.expected.rules, await this.rules(this.now() + 2000));
    } catch {
      return false;
    }
  }
}

export async function sandboxMain(args: string[], options: SandboxOptions = { recheck: process.env.INFINITE_SPRITE_RECHECK === "1" }) {
  const [first, second, third, fourth] = args;
  if (first === "probe") {
    const endpoints = z.array(z.strictObject({ host: z.string(), port: z.int().min(1).max(65535) })).parse(JSON.parse(fourth));
    await probe({ uid: Number(second), gid: Number(third) }, endpoints);
    process.stdout.write("ok");
    return;
  }
  const fork = args.length === 3 && third === "fork";
  if ((options.process ?? process).geteuid?.() !== 0 || (args.length !== 2 && !fork)) throw failure();
  await new Sandbox({ uid: Number(first), gid: Number(second) }, options).lockdown(performance.now() + 10_000, fork ? "fork" : "normal");
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  sandboxMain(process.argv.slice(2)).catch(() => {
    console.error("Sandbox lockdown failed");
    process.exitCode = 1;
  });
}
