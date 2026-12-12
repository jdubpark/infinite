import { Readable } from "node:stream";
import { z } from "zod";
import { SPRITE_WORK } from "./launch-spec.js";
import type { SpriteOwner, SpritesApi } from "./types.js";

export const commitId = z.string().regex(/^[0-9a-f]{40}$/);
export const seedSchema = z.strictObject({
  baseCommit: commitId,
  changes: z.strictObject({
    snapshot: z.string().min(1),
    deleted: z.array(z.string().refine(path =>
      !path.includes("\0") && path.split("/").every(part => part && part !== "." && part !== ".." && part !== ".git"))),
  }).optional(),
});
export type SpriteSeed = z.infer<typeof seedSchema>;
export type OpenSeed = (input: {
  owner: Extract<SpriteOwner, { kind: "team-member" }>;
  goldenCommit: string;
  baseCommit: string;
  snapshot?: string;
}) => Readable | Promise<Readable>;

const fetch = [
  'bundle=$(mktemp)',
  'trap \'rm -f "$bundle"\' EXIT',
  'cat > "$bundle"',
  'git fetch --no-tags -- "$bundle" "$1"',
  'test "$(git rev-parse FETCH_HEAD)" = "$1"',
  'git checkout --force --detach "$1"',
].join("\n");

async function stream(api: SpritesApi, name: string, argv: string[], stdin: Readable): Promise<void> {
  try {
    const result = await api.exec(name, {
      user: "agent", cwd: SPRITE_WORK, argv: ["flock", ".git/infinite-seed.lock", ...argv], stdin, timeoutMs: 600_000,
    });
    if (result.exitStatus !== 0) throw new Error("Sprite repository seed failed");
  } finally {
    stdin.destroy();
  }
}

export async function fetchBundle(api: SpritesApi, name: string, commit: string, bundle: Readable): Promise<void> {
  await stream(api, name, ["/bin/sh", "-eu", "-c", fetch, "seed", commitId.parse(commit)], bundle);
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
  api: SpritesApi, name: string, owner: Extract<SpriteOwner, { kind: "team-member" }>,
  goldenCommit: string, seed: SpriteSeed, open?: OpenSeed,
): Promise<void> {
  const { baseCommit, changes } = seed;
  if (goldenCommit === baseCommit && !changes) return;
  if (!open) throw new Error("Sprite repository source unavailable");
  if (goldenCommit !== baseCommit) {
    const bundle = Readable.from((async function* () {
      yield* await open({ owner, goldenCommit, baseCommit });
    })());
    await fetchBundle(api, name, baseCommit, bundle);
  }
  if (changes) {
    const { snapshot, deleted } = changes;
    const input = Readable.from((async function* () {
      yield JSON.stringify(deleted) + "\n";
      yield* await open({ owner, goldenCommit, baseCommit, snapshot });
    })());
    await stream(api, name, ["python3", "-c", overlay], input);
  }
}
