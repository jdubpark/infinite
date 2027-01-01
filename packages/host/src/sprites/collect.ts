import { finished } from "node:stream/promises";
import { z } from "zod";
import { SPRITE_WORK } from "./launch-spec.js";
import type { SpriteCollectManifest } from "./member-types.js";
import { commitId } from "./seed.js";
import { SpritesConnectionError, type SpriteCommand, type SpritesApi } from "./types.js";
import { TeamError } from "../team-workspace.js";

const manifestSchema: z.ZodType<SpriteCollectManifest> = z.strictObject({
  head: commitId,
  tree: commitId,
  baseIsAncestor: z.boolean(),
  treeChanged: z.boolean(),
  untrackedNested: z.array(z.string().min(1).max(4096).refine(path =>
    !path.includes("\0") && path.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git"))).max(256),
});

const maxBundleBytes = 64 * 1024 * 1024;
const maxManifestBytes = 64 * 1024;
const gitArgs = [
  "/usr/bin/git", "--no-pager", "--no-replace-objects",
  "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
  "-c", "core.sparseCheckout=false", "-c", "core.excludesFile=/dev/null", "-c", "commit.gpgSign=false", "-c", "user.name=Infinite",
  "-c", "user.email=agent@example.invalid", "-c", "protocol.allow=never",
];

function command(argv: string[]): SpriteCommand {
  return {
    user: "agent", cwd: SPRITE_WORK,
    argv: ["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null",
      "GIT_OPTIONAL_LOCKS=0", "GIT_NO_REPLACE_OBJECTS=1", "GIT_PAGER=cat", "LC_ALL=C", ...argv],
  };
}

export function guestGit(args: string[]): SpriteCommand {
  return command([...gitArgs, ...args]);
}

const inspect = String.raw`
import json, os, subprocess, sys, tempfile

base, *git = sys.argv[1:]
def read(*args):
    return subprocess.check_output([*git, *args]).decode().strip()

if read("rev-parse", "--show-toplevel") != os.getcwd():
    raise ValueError()
head = read("rev-parse", "--verify", "HEAD^{commit}")
original = read("rev-parse", head + "^{tree}")
ancestry = subprocess.call([*git, "merge-base", "--is-ancestor", base, head])
if ancestry not in (0, 1):
    raise ValueError()

def dirty(path):
    if not os.path.lexists(os.path.join(path, ".git")):
        return False
    return bool(subprocess.check_output([*git, "-C", path, "status", "--porcelain=v1", "-z",
        "--untracked-files=all", "--ignore-submodules=none"], env={k:v for k,v in os.environ.items() if k != "GIT_INDEX_FILE"}))

def restore_seed_links():
    seed = "refs/infinite/seed"
    if not read("for-each-ref", "--format=%(refname)", seed):
        return
    changes = subprocess.check_output([*git, "diff-tree", "-r", "-z", "--no-renames", "--no-abbrev",
        "--diff-filter=A", head, seed]).split(b"\0")
    links = []
    for meta, path in zip(changes[::2], changes[1::2]):
        if not meta.startswith(b":000000 160000 ") or os.path.realpath(path) != os.path.abspath(path):
            continue
        if os.path.isdir(path) and not os.listdir(path):
            links.append(b"160000 " + meta.split()[3] + b"\t" + path + b"\0")
    if links:
        subprocess.run([*git, "update-index", "-z", "--index-info"], input=b"".join(links), check=True)

with tempfile.TemporaryDirectory() as tmp:
    os.environ["GIT_INDEX_FILE"] = os.path.join(tmp, "index")
    read("read-tree", head)
    others = subprocess.check_output([*git, "ls-files", "-z", "--others", "--exclude-standard"]).split(b"\0")
    nested = {os.fsdecode(p[:-1]) for p in others if p.endswith(b"/")}
    dirty_paths = {p for p in nested if dirty(p)}
    tree = original
    if not dirty_paths:
        read("add", "-A", "--", ".")
        restore_seed_links()
        entries = subprocess.check_output([*git, "ls-files", "-z", "--stage"]).split(b"\0")
        links = [os.fsdecode(e.split(b"\t", 1)[1]) for e in entries if e.startswith(b"160000 ")]
        dirty_paths.update(p for p in links if dirty(p))
        tree = read("write-tree")
    if tree != original and not dirty_paths and ancestry == 0:
        date = read("-c", "log.showSignature=false", "show", "-s", "--format=@%ct +0000", head)
        os.environ.update(GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
        commit = read("commit-tree", tree, "-p", head, "-m", "Collect team member work")
        read("update-ref", "--no-deref", "refs/infinite/collect", commit)
print(json.dumps(dict(head=head, tree=tree, treeChanged=tree != original,
    baseIsAncestor=ancestry == 0, untrackedNested=sorted(dirty_paths))))
`;

export async function collectManifest(api: Pick<SpritesApi, "exec">, name: string, base: string, signal?: AbortSignal) {
  const result = await api.exec(name, {
    ...command(["/usr/bin/python3", "-I", "-c", inspect, commitId.parse(base), ...gitArgs]),
    timeoutMs: 60_000, maxOutputBytes: maxManifestBytes, signal,
  });
  if (result.exitStatus !== 0) throw new TeamError(409, "sprite-collect-failed", "The Sprite could not collect the member's Git workspace.");
  try {
    if (!result.truncated && Buffer.byteLength(result.stdout) <= maxManifestBytes) return manifestSchema.parse(JSON.parse(result.stdout));
  } catch {}
  throw new TeamError(409, "sprite-collect-invalid", "The Sprite returned an invalid or incomplete workspace manifest.");
}

export function collectRef(manifest: SpriteCollectManifest) {
  return manifest.treeChanged ? "refs/infinite/collect" : "HEAD";
}

export async function collectBundle(api: Pick<SpritesApi, "openExec">, name: string, base: string, manifest: SpriteCollectManifest, signal?: AbortSignal) {
  if (!manifest.treeChanged && manifest.head === base) return;
  const timeout = AbortSignal.timeout(120_000);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  const session = await api.openExec(name, {
    ...command([...gitArgs, "bundle", "create", "--version=2", "-", commitId.parse(base) + ".." + collectRef(manifest)]),
    signal: deadline,
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let interrupt!: (reason: Error) => void;
  const interrupted = new Promise<never>((_, reject) => { interrupt = reject; });
  const abort = () => interrupt(new SpritesConnectionError("Sprite bundle transfer interrupted"));
  deadline.addEventListener("abort", abort, { once: true });
  try {
    deadline.throwIfAborted();
    session.stderr.resume();
    session.end();
    const receive = async () => {
      for await (const chunk of session.stdout) {
        size += chunk.length;
        if (size > maxBundleBytes) throw new TeamError(409, "sprite-collect-limit", "The Sprite's work exceeds the 64 MiB bundle limit.");
        chunks.push(chunk);
      }
    };
    const [status] = await Promise.race([Promise.all([session.exit, receive(), finished(session.stderr)]), interrupted]);
    if (status !== 0 || !size) throw new TeamError(409, "sprite-collect-failed", "The Sprite could not send the member's Git bundle.");
    return Buffer.concat(chunks, size);
  } catch (error) {
    session.stdin.destroy();
    session.stdout.destroy();
    session.stderr.destroy();
    await session.kill("KILL").catch(() => {});
    throw error;
  } finally {
    deadline.removeEventListener("abort", abort);
  }
}
