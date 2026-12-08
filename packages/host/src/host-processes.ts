import { execFile } from "node:child_process";
import type { HostProcesses, ProcessIdentity, ProcessTable, ProcessWitness } from "./process-census.js";

export async function captureWitnessDescendants(witness: ProcessWitness, table: ProcessTable, readStart: HostProcesses["start"], limit: number): Promise<boolean> {
  if (process.platform !== "linux" || witness.boot !== table.boot || witness.boot === "unsupported") return false;
  const known = new Map<number, Set<string>>();
  for (const { pid, start } of witness.processes) {
    const starts = known.get(pid) ?? new Set<string>();
    starts.add(start);
    known.set(pid, starts);
  }
  const children = new Map<number, typeof table.rows>();
  for (const row of table.rows) {
    const siblings = children.get(row.ppid) ?? [];
    siblings.push(row);
    children.set(row.ppid, siblings);
  }
  const queue = table.rows.filter(row => known.get(row.pid)?.has(row.start));
  const seen = new Set(queue.map(row => row.pid));
  const found: ProcessIdentity[] = [];
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i]!, descendants = children.get(parent.pid);
    if (!descendants) continue;
    try { if (await readStart(parent.pid) !== parent.start) continue; }
    catch { continue; }
    for (const child of descendants) {
      if (child.pid <= 1 || seen.has(child.pid) || known.get(child.pid)?.has(child.start) ||
          !/^\d+$/.test(child.start) || !/^\d+$/.test(parent.start) || BigInt(child.start) < BigInt(parent.start)) continue;
      seen.add(child.pid);
      found.push({ pid: child.pid, start: child.start });
      queue.push(child);
    }
  }
  if (!found.length) return false;
  const capacity = Math.max(0, limit - witness.processes.length);
  const changed = capacity > 0 || !witness.overflow;
  if (found.length > capacity) witness.overflow = true;
  witness.processes.push(...found.slice(0, capacity));
  return changed;
}

const signalWitness = String.raw`
import json, os, re, signal, sys

confined = len(sys.argv) == 1
if confined:
    directory = os.path.realpath(os.getcwd(), strict=True)
    root = os.stat(os.path.dirname(directory))
    dir_stat = os.stat(directory)
    if (os.geteuid() in (0, dir_stat.st_uid) or root.st_uid not in (0, dir_stat.st_uid) or (root.st_mode & 0o022) or (dir_stat.st_mode & 0o002)
        or not re.fullmatch(r"(?:.+-)?\d{4}-\d{2}-\d{2}-.+-[a-f0-9]{8}", os.path.basename(directory), re.I)):
        sys.exit(1)
data = sys.stdin.buffer.read(512 * 1024 + 1)
if len(data) > 512 * 1024:
    sys.exit(1)
request = json.loads(data)
if not isinstance(request, dict) or set(request) != {"boot", "processes"}:
    sys.exit(1)
if request["boot"] != open("/proc/sys/kernel/random/boot_id").read().strip():
    sys.exit(1)
targets = request["processes"]
if not isinstance(targets, list) or len(targets) > 4096:
    sys.exit(1)
for target in targets:
    if not isinstance(target, dict) or set(target) != {"pid", "start"}:
        sys.exit(1)
    pid, start = target["pid"], target["start"]
    if type(pid) is not int or not 1 < pid <= 2147483647 or not isinstance(start, str) or not re.fullmatch(r"[0-9]{1,20}", start):
        sys.exit(1)

sent = 0
for target in targets:
    pid, start = target["pid"], target["start"]
    if pid in (os.getpid(), os.getppid()):
        continue
    try:
        fd = os.pidfd_open(pid)
        try:
            proc = f"/proc/{pid}"
            with open(proc + "/stat", "rb") as f:
                fields = f.read().rsplit(b") ", 1)[1].split()
            if fields[19].decode() != start or fields[0] == b"Z":
                continue
            with open(proc + "/status") as f:
                uids = next(line.split()[1:] for line in f if line.startswith("Uid:"))
            if int(uids[0]) != os.getuid() or confined and int(uids[1]) != os.geteuid():
                continue
            signal.pidfd_send_signal(fd, signal.SIGKILL)
            sent += 1
        finally:
            os.close(fd)
    except (OSError, ValueError, IndexError, StopIteration):
        continue
print(sent)
`;

export const witnessStopCommand = { command: "/usr/bin/python3", args: ["-I", "-S", "-c", signalWitness] };

export function stopHostWitness(input: string): Promise<number> {
  return new Promise(resolve => {
    const helper = execFile(witnessStopCommand.command, [...witnessStopCommand.args, "host"], {
      env: {}, timeout: 4000, killSignal: "SIGKILL", maxBuffer: 4096,
    }, (error, stdout) => resolve(!error && /^\d+$/.test(stdout.trim()) ? Number(stdout.trim()) : 0));
    helper.stdin?.on("error", () => {});
    helper.stdin?.end(input);
  });
}
