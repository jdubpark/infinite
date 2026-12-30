import { Readable } from "node:stream";
import { z } from "zod";
import { retrySprite } from "./api.js";
import { SPRITE_SCRIPT_SHELL, SPRITE_WORK } from "./launch-spec.js";
import { SpriteExecError, type SpriteOwner, type SpritesApi } from "./types.js";

export const commitId = z.string().regex(/^[0-9a-f]{40}$/);
export const collectRef = "refs/infinite/collect";
export const seedSchema = z.strictObject({
  baseCommit: commitId,
  changes: z.union([z.strictObject({
    snapshot: z.string().min(1),
    deleted: z.array(z.string().refine(path =>
      !path.includes("\0") && path.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git"))),
  }), z.strictObject({ ref: z.literal(collectRef), snapshot: commitId })]).optional(),
});
export type SpriteSeed = z.infer<typeof seedSchema>;
export type OpenSeed = (input: {
  owner: Extract<SpriteOwner, { kind: "team-member" }>;
  goldenCommit: string;
  baseCommit: string;
  snapshot?: string;
}) => Readable | Promise<Readable>;

export function syncNpmShell() {
  return ["/bin/sh", "-eu", "-c", `
    path=scripts/cloud-check/npm-shell.sh
    if [ -f "$path" ] && [ "$(realpath -e "$path")" = "$PWD/$path" ]; then
      install -Dm700 "$path" "$1"
      ln -sfT "$PWD" "$(dirname "$1")/../t"
      printf installed
    else
      rm -f -- "$1"
    fi
  `, "npm-shell", SPRITE_SCRIPT_SHELL];
}

const spool = [
  'bundle=$(mktemp)',
  'trap \'rm -f "$bundle"\' EXIT',
  'cat > "$bundle"',
];
const fetch = [
  ...spool,
  'git fetch --no-tags -- "$bundle" "$1"',
  'test "$(git rev-parse FETCH_HEAD)" = "$1"',
  'git checkout --force --detach "$1"',
].join("\n");

const restoreCollect = [
  ...spool,
  'test "$(git rev-parse HEAD)" = "$1"',
  'git fetch --no-tags -- "$bundle" "$3"',
  'test "$(git show -s --format=%P FETCH_HEAD)" = "$1"',
  'test "$(git rev-parse FETCH_HEAD^{tree})" = "$2"',
  'git update-ref --no-deref refs/infinite/seed FETCH_HEAD',
  'git read-tree --reset -u "$2"',
  'git read-tree --reset "$1"',
].join("\n");

type Guest = Pick<SpritesApi, "exec">;

async function execute(api: Guest, name: string, argv: string[], stdin?: Readable, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    const result = await retrySprite(() => api.exec(name, {
      user: "agent", cwd: SPRITE_WORK, argv: ["flock", ".git/infinite-seed.lock", ...argv], stdin, signal, timeoutMs: 600_000,
    }), false, signal);
    return result.exitStatus;
  } finally {
    stdin?.destroy();
  }
}

export async function fetchBundle(api: Guest, name: string, commit: string, bundle: Readable, signal?: AbortSignal): Promise<void> {
  const status = await execute(api, name, ["/bin/sh", "-eu", "-c", fetch, "seed", commitId.parse(commit)], bundle, signal);
  if (status !== 0) throw new SpriteExecError("repository fetch", status);
}

const overlay = [
  "import json, pathlib, sys, tarfile",
  "root = pathlib.Path.cwd()",
  "def target(name):",
  "    p = pathlib.Path(name)",
  "    if p.is_absolute() or not p.parts or '..' in p.parts or '.git' in p.parts: raise ValueError()",
  "    if p.parent.resolve() != root / p.parent: raise ValueError()",
  "    return p",
  "for name in json.loads(sys.stdin.buffer.readline()):",
  "    p = target(name)",
  "    if p.is_symlink() or p.is_file(): p.unlink()",
  "    for parent in p.parents:",
  "        if parent == pathlib.Path('.'): break",
  "        try: parent.rmdir()",
  "        except OSError: break",
  "with tarfile.open(fileobj=sys.stdin.buffer, mode='r|*') as tar:",
  "    for entry in tar:",
  "        if entry.isdir() and entry.name in ('.', './'): continue",
  "        p = target(entry.name)",
  "        if not (entry.isfile() or entry.isdir() or entry.issym()): raise ValueError()",
  "        if p.is_symlink() or p.is_file(): p.unlink()",
  "        elif p.is_dir() and not entry.isdir(): p.rmdir()",
  "        tar.extract(entry, filter='data')",
  "while sys.stdin.buffer.read(65536): pass",
].join("\n");

export async function seedRepository(
  api: Guest, name: string, owner: Extract<SpriteOwner, { kind: "team-member" }>,
  goldenCommit: string, seed: SpriteSeed, open?: OpenSeed, signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const { baseCommit, changes } = seed;
  if (goldenCommit !== baseCommit) {
    const status = await execute(api, name, [
      "/bin/sh", "-eu", "-c", 'git cat-file -e "$1^{commit}" || exit 44; git checkout --force --detach "$1"',
      "seed-probe", commitId.parse(baseCommit),
    ], undefined, signal);
    if (status === 44) {
      if (!open) throw new Error("Sprite repository source unavailable");
      signal?.throwIfAborted();
      const bundle = Readable.from((async function* () {
        yield* await open({ owner, goldenCommit, baseCommit });
      })());
      await fetchBundle(api, name, baseCommit, bundle, signal);
    } else if (status !== 0) throw new SpriteExecError("repository checkout", status);
  }
  if (changes) {
    if (!open) throw new Error("Sprite repository source unavailable");
    signal?.throwIfAborted();
    const { snapshot } = changes;
    if ("ref" in changes) {
      const bundle = await open({ owner, goldenCommit, baseCommit, snapshot });
      const status = await execute(api, name, [
        "/bin/sh", "-eu", "-c", restoreCollect, "seed", baseCommit, snapshot, collectRef,
      ], bundle, signal);
      if (status !== 0) throw new SpriteExecError("repository collect", status);
      return;
    }
    const { deleted } = changes;
    const input = Readable.from((async function* () {
      yield JSON.stringify(deleted) + "\n";
      yield* await open({ owner, goldenCommit, baseCommit, snapshot });
    })());
    const status = await execute(api, name, ["python3", "-I", "-c", overlay], input, signal);
    if (status !== 0) throw new SpriteExecError("repository overlay", status);
  }
}
