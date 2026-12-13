import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { teamCommand, TeamError } from "../team-workspace.js";
import type { TeamCommand } from "../team-types.js";
import { SPRITE_WORK } from "./launch-spec.js";
import { SPRITE_SCRATCH } from "./member-types.js";
import type { SpritesApi } from "./types.js";

const maxBytes = 4 * 1024 * 1024;
const maxOutput = 8 * 1024 * 1024;
const maxFiles = 1024;
const files = z.array(z.tuple([
  z.string().min(1).max(4096).refine(path => !path.includes("\0") && !path.includes("\\") &&
    path.split("/").every(part => part && part !== ".." && part !== ".")),
  z.base64(),
])).max(maxFiles);
const scratchCopy = z.strictObject({ entries: files, truncated: z.boolean() });

const readScratch = `
import base64, json, os, stat, sys
root = sys.argv[1]
remaining, count, output = map(int, sys.argv[2:])
output -= len(json.dumps({"entries": [], "truncated": False})) + 1
def fail(error):
    raise error
out = []
truncated = False
fd = os.open(root, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
for parent, directories, names, directory in os.fwalk(".", dir_fd=fd, onerror=fail, follow_symlinks=False):
    directories.sort()
    for name in sorted(names):
        info = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode):
            continue
        if len(out) >= count:
            truncated = True
            break
        if info.st_size > remaining:
            truncated = True
            continue
        file = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(file, "rb") as stream:
            if not stat.S_ISREG(os.fstat(file).st_mode):
                raise ValueError()
            data = stream.read(remaining + 1)
        if len(data) > remaining:
            truncated = True
            continue
        entry = [os.path.relpath(os.path.join(parent, name)), base64.b64encode(data).decode()]
        size = len(json.dumps(entry)) + 2
        if size > output:
            truncated = True
            continue
        remaining -= len(data)
        output -= size
        out.append(entry)
    else:
        continue
    break
print(json.dumps({"entries": out, "truncated": truncated}))
`;

const writeScratch = `
const fs = require("node:fs");
const { join } = require("node:path");
const root = process.argv[1];
const entries = JSON.parse(fs.readFileSync(0, "utf8"));
if (fs.realpathSync(root) !== root || fs.statSync(process.cwd()).uid !== process.getuid()) process.exit(1);
const directories = new Set();
process.umask(0o007);
for (const [path, value] of entries) {
  const parts = path.split("/");
  const name = parts.pop();
  let parent = root;
  for (const part of parts) {
    parent = join(parent, part);
    if (!directories.has(parent)) {
      fs.mkdirSync(parent, { mode: 0o770 });
      directories.add(parent);
    }
    if (!fs.lstatSync(parent).isDirectory()) process.exit(1);
  }
  fs.writeFileSync(join(parent, name), Buffer.from(value, "base64"), { flag: "wx", mode: 0o640 });
}
`;

export async function collectScratch(api: Pick<SpritesApi, "exec">, name: string, target: string, cwd: string, prefix?: TeamCommand, signal?: AbortSignal) {
  const parent = dirname(target);
  const invalid = () => new TeamError(409, "sprite-scratch-invalid", "The host could not safely collect the Sprite scratch directory within its file and size limits.");
  const result = await api.exec(name, {
    user: "agent", cwd: SPRITE_WORK, timeoutMs: 30_000, maxOutputBytes: maxOutput, signal,
    argv: ["/usr/bin/python3", "-I", "-c", readScratch, SPRITE_SCRATCH, String(maxBytes), String(maxFiles), String(maxOutput)],
  });
  try {
    if (result.exitStatus || result.truncated || Buffer.byteLength(result.stdout) > maxOutput) throw invalid();
    const { entries, truncated } = scratchCopy.parse(JSON.parse(result.stdout));
    if (entries.reduce((sum, [, value]) => sum + Buffer.byteLength(value, "base64"), 0) > maxBytes) throw invalid();
    const root = await lstat(parent);
    const current = await lstat(target).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    });
    if (!root.isDirectory() || root.mode & 0o022 || root.uid !== 0 && root.uid !== process.getuid?.() ||
        await realpath(parent) !== parent || current && !current.isDirectory()) throw invalid();
    const staging = await mkdtemp(join(parent, ".collect-"));
    let moved = false;
    try {
      const next = join(staging, "next"), previous = join(staging, "previous");
      await mkdir(next, { mode: 0o700 });
      await chmod(staging, 0o2710);
      await chmod(next, 0o2770);
      if (entries.length) {
        const written = await teamCommand({ command: process.execPath, args: ["-e", writeScratch, next] },
          cwd, signal, 30_000, prefix, JSON.stringify(entries));
        if (written.exitCode !== 0 || written.interrupted || written.truncated) throw invalid();
      }
      signal?.throwIfAborted();
      if (current) {
        await rename(target, previous);
        moved = true;
      }
      try { await rename(next, target); }
      catch (error) {
        if (moved) await rename(previous, target);
        moved = false;
        throw error;
      }
      moved = false;
      return truncated;
    } finally {
      if (!moved) await rm(staging, { recursive: true, force: true });
    }
  } catch { throw invalid(); }
}
