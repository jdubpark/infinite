import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";

const [dir, expectedUid, expectedGid, home, gateway, marker] = process.argv.slice(1);
const uid = process.getuid();
const parent = process.ppid;
let passed = true;
const verdict = (label, ok, detail = "") => {
  passed &&= ok;
  console.log((ok ? "PASS " : "FAIL ") + label + (detail ? " " + detail : ""));
};

function refused(operation, code) {
  try { operation(); } catch (error) { return error.code === code; }
  return false;
}

function connectionError(options) {
  return new Promise(resolve => {
    const socket = createConnection(options);
    socket.once("connect", () => { socket.destroy(); resolve("connected"); });
    socket.once("error", error => resolve(error.code));
    socket.setTimeout(3000, () => { socket.destroy(); resolve("timeout"); });
  });
}

function writeDenied(path) {
  return refused(() => closeSync(openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW)), "EACCES");
}

function deniedCommand(file, args, diagnostic) {
  const result = spawnSync(file, args, {
    timeout: 5000, killSignal: "SIGKILL", encoding: "utf8", env: { ...process.env, LC_ALL: "C" },
  });
  return !result.error && result.status !== null && result.status !== 0
    && (!diagnostic || diagnostic.test(result.stdout + "\n" + result.stderr));
}

async function listeners(table) {
  const eth0 = networkInterfaces().eth0?.find(address => address.family === "IPv4" && !address.internal);
  const hook = Number(new URL(process.env.INFINITE_HOOK_URL).port);
  const [header, ...rows] = readFileSync("/proc/net/" + table, "utf8").trim().split("\n");
  if (!eth0 || !hook || !header.includes("local_address") || !header.includes("uid")) throw new Error();
  const ports = [];
  let sawHook = false, sawResolver = false;
  for (const row of rows) {
    const fields = row.trim().split(/\s+/);
    const local = /^([0-9A-F]+):([0-9A-F]{4})$/i.exec(fields[1]);
    if (!local || !/^[0-9A-F]{2}$/i.test(fields[3]) || !/^\d+$/.test(fields[7])) throw new Error();
    if (fields[3].toUpperCase() !== "0A" || Number(fields[7]) === uid) continue;
    const port = parseInt(local[2], 16);
    if (table === "tcp" && port === hook && local[1] === "0100007F" && fields[7] === "0") sawHook = true;
    else if (table === "tcp" && port === 53 && local[1] === "0100007F" && fields[7] === "0") sawResolver = true;
    else ports.push(port);
    console.log(`INFO listener-${table} port=${port} uid=${fields[7]} addr=${local[1]} hook=${port === hook}`);
  }
  const hosts = { ipv4: "127.0.0.1", ipv6: "::1", eth0: eth0.address };
  const results = await Promise.all(ports.flatMap((port, index) => Object.entries(hosts).map(async ([name, host]) => {
    const error = await connectionError({ host, port });
    const denied = ["ECONNREFUSED", "EACCES", "EPERM"].includes(error);
    verdict(`listener-${table}-${index}-${name}`, denied);
    return denied;
  })));
  verdict("listeners-" + table, ports.length > 0 && (table !== "tcp" || (sawHook && sawResolver)) && results.every(Boolean), String(ports.length));
}

function descriptors() {
  const entries = [];
  const pipes = new Set();
  const tty = readlinkSync("/proc/self/fd/0");
  for (const file of readdirSync("/proc/self/fd").sort((a, b) => Number(a) - Number(b))) {
    const fd = Number(file);
    let target;
    try { target = readlinkSync("/proc/self/fd/" + file); } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (fd < 3) {
      entries.push(file);
      continue;
    }
    const info = readFileSync("/proc/self/fdinfo/" + file, "utf8");
    const flags = parseInt(info.match(/^flags:\s*([0-7]+)$/m)?.[1] ?? "", 8);
    const pipe = /^pipe:\[\d+\]$/.test(target);
    if (pipe && !pipes.delete(target)) pipes.add(target);
    const own = pipe || target === tty || target === "/dev/null" || /^anon_inode:\[(eventpoll|eventfd|io_uring)\]$/.test(target);
    entries.push(file + (own && (flags & 0o2000000) ? "=node" : "=unexpected"));
    if (!own || !(flags & 0o2000000)) console.log(`INFO fd ${file} ${target} flags=${flags.toString(8)}`);
  }
  verdict("fds", entries.slice(0, 3).join() === "0,1,2" && !pipes.size && !entries.some(e => e.endsWith("unexpected")), entries.join(","));
}

verdict("uid", uid > 0 && uid === Number(expectedUid), String(uid));
verdict("identity", process.getgid() === Number(expectedGid) && process.getgroups().every(group => group === Number(expectedGid))
  && process.env.HOME === home && process.env.USER === "agent" && process.env.LOGNAME === "agent");
descriptors();
const terminal = fstatSync(0);
verdict("tty", process.stdin.isTTY && terminal.isCharacterDevice(), "uid=" + terminal.uid + " mode=" + (terminal.mode & 0o777).toString(8));
verdict("parent-environ", refused(() => closeSync(openSync("/proc/" + parent + "/environ", "r")), "EACCES"));
verdict("parent-signal", refused(() => process.kill(parent, 0), "EPERM"));
verdict("runner-directory", refused(() => readdirSync(dir), "EACCES"));
verdict("attach-socket", await connectionError({ path: dir + "/attach.sock" }) === "EACCES");
verdict("api-socket", await connectionError({ path: "/.sprite/api.sock" }) === "EACCES");
const host = "/opt/infinite/packages/host";
const pty = host + "/node_modules/node-pty/";
const built = pty + "build/Release/pty.node";
verdict("runner-write", writeDenied(host + "/dist/sprites/runner.js"));
verdict("pty-write", writeDenied(existsSync(built) ? built : pty + "prebuilds/linux-" + process.arch + "/pty.node"));
const state = "/var/lib/infinite-runner";
verdict("state-write", refused(() => accessSync(state, constants.W_OK), "EACCES"));
verdict("state-create", refused(() => closeSync(openSync(state + "/" + marker, "wx")), "EACCES"));
verdict("sudo", deniedCommand("/usr/bin/sudo", ["-n", "true"]));
verdict("sprite-env", deniedCommand("/.sprite/bin/sprite-env", ["service", "list"], /Permission denied/i));
const tcp = await connectionError({ host: "198.18.0.1", port: 80 });
verdict("management-tcp", ["ECONNREFUSED", "EACCES", "EPERM", "EHOSTUNREACH", "ENETUNREACH"].includes(tcp));
for (const table of ["tcp", "tcp6"]) await listeners(table).catch(() => verdict("listeners-" + table, false));
try {
  writeFileSync(marker, String(uid), { flag: "wx" });
  verdict("workspace-write", true);
} catch { verdict("workspace-write", false); }
await once(process.stdin, "data");

if (gateway === "gateway") {
  const base = process.env.CLOUD_CODE_URL;
  let status = 0;
  let forwarded = false;
  if (/^http:\/\/127\.0\.0\.1:\d+\/gateway\/[A-Za-z0-9_-]+$/.test(base)) {
    const response = await fetch(base + "/v1/models", {
      method: "GET", headers: { "anthropic-version": "2023-06-01" }, redirect: "manual", signal: AbortSignal.timeout(15000),
    }).catch(() => undefined);
    status = response?.status ?? 0;
    forwarded = !!response && !response.headers.has("x-infinite-gateway-rejected");
    await response?.body?.cancel().catch(() => {});
  }
  verdict("gateway", forwarded && status >= 200 && status < 300, "status=" + status);
} else verdict("gateway", gateway === "offline", "skipped");
const response = await fetch(process.env.INFINITE_HOOK_URL + "/smoke", {
  method: "POST", headers: { Authorization: "Bearer " + process.env.INFINITE_HOOK_TOKEN },
  body: "smoke", signal: AbortSignal.timeout(10000),
}).catch(() => undefined);
verdict("hook", response?.status === 204);
process.stdin.pause();
process.exitCode = passed ? 0 : 1;
