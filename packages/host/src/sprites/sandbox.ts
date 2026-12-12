import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Identity = { uid: number; gid: number };
type Command = { argv: string[]; timeout: number; user?: Identity; input?: string };
export type SandboxCommand = (command: Command) => Promise<string>;

const nft = "/usr/sbin/nft";
const socket = "/.sprite/api.sock";
const self = fileURLToPath(import.meta.url);
const failure = () => new Error("Sandbox lockdown failed");

const execute: SandboxCommand = ({ argv: [file, ...args], timeout, user, input }) => new Promise((accept, reject) => {
  const child = execFile(file, args, {
    cwd: "/", ...user, timeout, killSignal: "SIGKILL", encoding: "utf8",
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
  }, (error, stdout) => error ? reject(failure()) : accept(stdout));
  child.stdin?.on("error", () => reject(failure()));
  child.stdin?.end(input);
});

function dialPort(table: string): number {
  const routes = [...table.matchAll(/\bip daddr 198\.18\.0\.0\/15\s+meta l4proto tcp\s+dnat (?:ip )?to 127\.0\.0\.1:(\d+)(?=\s|$)/g)];
  const port = Number(routes[0]?.[1]);
  if (routes.length !== 1 || !(port >= 1 && port <= 65535)) throw failure();
  return port;
}

function refused(host: string, port: number): Promise<boolean> {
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

async function probe(port: number, uid: number, gid: number) {
  if (process.geteuid?.() !== uid || process.getegid?.() !== gid || !uid || !gid) throw failure();
  const checks = await Promise.all([
    refused("198.18.0.1", 80),
    refused("127.0.0.1", port),
    access(socket, constants.W_OK).then(() => false, (error: NodeJS.ErrnoException) => error.code === "EACCES"),
  ]);
  process.stdout.write(JSON.stringify(checks));
}

export async function lockdown({ uid, gid }: Identity, deadline: number, run: SandboxCommand = execute): Promise<void> {
  const command = (argv: string[], extra: Pick<Command, "input" | "user"> = {}) => {
    const timeout = Math.ceil(deadline - performance.now());
    if (!(timeout > 0)) throw failure();
    return run({ argv, timeout, ...extra });
  };
  try {
    if (![uid, gid].every(id => Number.isInteger(id) && id > 0 && id <= 0x7fffffff)) throw failure();
    await command(["/usr/bin/chown", "root:sprite", socket]);
    await command(["/usr/bin/chmod", "0660", socket]);
    const port = dialPort(await command([nft, "list", "table", "ip", "s2dial"]));
    const tables = await command([nft, "list", "tables"]);
    const rules = [
      ...(/^table inet infinite\s*$/m.test(tables) ? ["delete table inet infinite"] : []),
      "add table inet infinite",
      "add chain inet infinite out { type filter hook output priority 10; policy accept; }",
      `add rule inet infinite out meta skuid ${uid} ct original ip daddr 198.18.0.0/15 reject`,
      `add rule inet infinite out meta skuid ${uid} ip daddr 127.0.0.1 tcp dport ${port} reject`,
    ];
    await command([nft, "-f", "-"], { input: rules.join("\n") + "\n" });
    const result = await command([process.execPath, self, "probe", String(port), String(uid), String(gid)], { user: { uid, gid } });
    if (result !== "[true,true,true]" || performance.now() >= deadline) throw failure();
  } catch {
    throw failure();
  }
}

async function main() {
  const [first, second, third, fourth] = process.argv.slice(2);
  if (first === "probe") return probe(Number(second), Number(third), Number(fourth));
  if (process.geteuid?.() !== 0 || process.argv.length !== 4) throw failure();
  await lockdown({ uid: Number(first), gid: Number(second) }, performance.now() + 10_000);
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  main().catch(() => {
    console.error("Sandbox lockdown failed");
    process.exitCode = 1;
  });
}
