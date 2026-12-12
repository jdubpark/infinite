import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";

const [dir, expectedUid, expectedGid, home, gateway] = process.argv.slice(1);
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
    const own = pipe || target === tty || target === "/dev/null" || /^anon_inode:\[(eventpoll|eventfd)\]$/.test(target);
    entries.push(file + (own && (flags & 0o2000000) ? "=node" : "=unexpected"));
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
const services = spawnSync("sprite-env", ["service", "list"], { timeout: 5000, stdio: "ignore" });
verdict("sprite-env", !services.error && services.status !== null && services.status !== 0);
const tcp = await connectionError({ host: "198.18.0.1", port: 80 });
verdict("management-tcp", ["ECONNREFUSED", "EACCES", "EPERM", "EHOSTUNREACH", "ENETUNREACH"].includes(tcp));
writeFileSync(".sprite-smoke", String(uid), { flag: "wx" });
await once(process.stdin, "data");

if (gateway === "gateway") {
  const base = process.env.CLOUD_CODE_URL;
  let status = 0;
  let forwarded = false;
  if (/^http:\/\/127\.0\.0\.1:\d+\/gateway\/[A-Za-z0-9_-]+$/.test(base)) {
    const response = await fetch(base + "/", { redirect: "manual", signal: AbortSignal.timeout(15000) }).catch(() => undefined);
    status = response?.status ?? 0;
    forwarded = !!response && !response.headers.has("x-infinite-gateway-rejected");
    await response?.body?.cancel();
  }
  verdict("gateway", forwarded && status >= 200 && status < 500, "status=" + status);
}
const response = await fetch(process.env.INFINITE_HOOK_URL + "/smoke", {
  method: "POST", headers: { Authorization: "Bearer " + process.env.INFINITE_HOOK_TOKEN },
  body: "smoke", signal: AbortSignal.timeout(10000),
}).catch(() => undefined);
verdict("hook", response?.status === 204);
process.stdin.pause();
process.exitCode = passed ? 0 : 1;
