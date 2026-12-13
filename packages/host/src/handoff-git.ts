import { isUtf8 } from "node:buffer";
import { execFile, type ExecFileException } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { ContentError } from "./session-content.js";
import type { WorkspaceGitBundlePayload } from "./wave-p1-types.js";
import { WORKSPACE_LIMITS, WorkspaceCaptureChangedError } from "./workspace-checkpoint.js";

type Chunk = NonNullable<WorkspaceGitBundlePayload["casChunks"]>[number];
type Snapshot = Omit<WorkspaceGitBundlePayload, "bundleBase64" | "bundleSha256">;
type Blobs = Record<string, string>;
type MaterializeOptions = {
  transferId: string;
  worktreesRootDir: string;
  preferDetachedWorktree?: boolean;
  casBlobs?: Blobs;
};

const execute = promisify(execFile);
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const chunkBytes = WORKSPACE_LIMITS.chunkBytes;
const statusArgs = ["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=none"];

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

async function git(cwd: string, args: string[], index?: string, action?: string): Promise<string> {
  const { PATH, HOME, XDG_CONFIG_HOME, TMPDIR } = process.env;
  const env = {
    PATH, HOME, XDG_CONFIG_HOME, TMPDIR, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1", GIT_ALLOW_PROTOCOL: "file",
    GIT_INDEX_FILE: index, GIT_REFLOG_ACTION: action,
  };
  let bytes: Buffer;
  try {
    const { stdout } = await execute("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false",
      "-c", "submodule.recurse=false", "-c", "commit.gpgSign=false", "-c", "gc.auto=0", "-c", "fetch.fsckObjects=true",
      "-c", "user.name=Infinite", "-c", "user.email=agent@example.invalid", ...args,
    ], { cwd, env, encoding: "buffer", maxBuffer: 128 * 1024 * 1024, timeout: 300_000 });
    bytes = stdout;
  } catch (error) {
    if (args[0] === "symbolic-ref" && (error as ExecFileException).code === 1) return "";
    throw new Error(`Git ${args[0]} failed during workspace handoff`, { cause: error });
  }
  if (!isUtf8(bytes)) throw new Error("Workspace handoff requires UTF-8 Git paths");
  return bytes.toString().replace(/\n$/, "");
}

async function repositoryRoot(directory: string) {
  return realpath(await git(directory, ["rev-parse", "--show-toplevel"]));
}

async function temporary<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "infinite-move-"));
  try { return await run(dir); }
  finally { await rm(dir, { force: true, recursive: true }); }
}

function safePath(path: string) {
  if (typeof path !== "string" || /[\\\0]/.test(path) || /^[a-z]:/i.test(path) ||
      path.split("/").some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part)))
    throw new Error("Unsafe workspace handoff path");
  return path;
}

function records(output: string) {
  return output.split("\0").filter(Boolean);
}

function parseStatus(output: string) {
  const entries = records(output), untracked: string[] = [], ignored: string[] = [];
  let dirty = false, intentToAdd = false, unstaged = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i], code = entry.slice(0, 2), path = entry.slice(3);
    if (code === "!!") {
      ignored.push(path.replace(/\/$/, ""));
      continue;
    }
    dirty = true;
    if (code === "??") untracked.push(path);
    else if (code[1] !== " ") unstaged = true;
    if (code === " A") intentToAdd = true;
    if (/[RC]/.test(code)) i++;
  }
  return { dirty, untracked, ignored, intentToAdd, unstaged };
}

async function captureChunks(root: string, path: string, chunks: Chunk[], blobs?: Blobs) {
  const file = join(root, path);
  if (await realpath(dirname(file)) !== dirname(file)) throw new Error("Unsafe workspace CAS directory");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile() || !info.size) throw new WorkspaceCaptureChangedError();
    const mode = Number(info.mode & 0o777n), buffer = Buffer.allocUnsafe(chunkBytes);
    let total = 0n;
    while (total < info.size) {
      const length = Math.min(chunkBytes, Number(info.size - total));
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(buffer, offset, length - offset, null);
        if (!bytesRead) throw new WorkspaceCaptureChangedError();
        offset += bytesRead;
      }
      const bytes = buffer.subarray(0, length), hash = sha256(bytes);
      if (blobs) blobs[hash] ??= bytes.toString("base64");
      chunks.push({ path, sha256: hash, mode, size: length });
      total += BigInt(length);
    }
    const after = await lstat(file, { bigint: true });
    if (after.dev !== info.dev || after.ino !== info.ino || after.ctimeNs !== info.ctimeNs)
      throw new WorkspaceCaptureChangedError();
  } finally { await handle.close(); }
}

async function copyIndex(root: string, dir: string) {
  const index = join(dir, "index"), source = await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  try { await copyFile(source, index); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await git(root, ["read-tree", "--empty"], index);
  }
  return index;
}

async function trees(root: string, dir: string, threshold: number, blobs?: Blobs) {
  const index = await copyIndex(root, dir);
  const initial = await git(root, statusArgs, index);
  const staged = await git(root, ["write-tree"], index);
  const { untracked, intentToAdd } = parseStatus(initial);
  if (intentToAdd) throw new Error("Workspace handoff cannot preserve intent-to-add index entries");
  if (initial) {
    const diff = await git(root, ["diff", "--raw", "-z", "--no-renames", "--ignore-submodules=none", "--"], index);
    if (records(diff).some((entry, i) => i % 2 === 0 && /^:(?:160000 |\d{6} 160000 )/.test(entry)))
      throw new Error("Workspace handoff cannot preserve dirty submodules");
  }
  const small: string[] = [], chunks: Chunk[] = [];
  for (const path of untracked) {
    const info = await lstat(join(root, safePath(path)));
    if (!(info.isFile() || info.isSymbolicLink())) throw new Error("Unsupported untracked workspace entry");
    if (info.isFile() && info.size > threshold) {
      await captureChunks(root, path, chunks, blobs);
    } else small.push(path);
  }
  await git(root, ["add", "-u"], index);
  if (small.length) {
    const paths = join(dir, "paths");
    await writeFile(paths, small.join("\0") + "\0", { mode: 0o600 });
    await git(root, ["add", `--pathspec-from-file=${paths}`, "--pathspec-file-nul"], index);
  }
  const working = await git(root, ["write-tree"], index);
  return { staged, working, untracked, chunks };
}

async function changedPaths(root: string, from: string, to: string, kind: "A" | "D") {
  if (from === to) return [];
  return records(await git(root, ["diff", "--no-renames", "--name-only", "-z", `--diff-filter=${kind}`, from, to, "--"]));
}

async function deletedPaths(root: string, head: string, staged: string, working: string) {
  const deleted = await changedPaths(root, head, staged, "D");
  return [...new Set([...deleted, ...await changedPaths(root, staged, working, "D")])].sort();
}

function chunkData(chunks: Chunk[] = []) {
  return chunks.map(({ path, sha256, mode, size }) => [path, sha256, mode, size]);
}

function snapshotHash(snapshot: Snapshot) {
  return sha256(JSON.stringify([
    snapshot.headRef, snapshot.baseBranch, snapshot.headCommit, snapshot.stagedCommit, snapshot.worktreeCommit,
    snapshot.untrackedPaths, snapshot.deletedPaths, chunkData(snapshot.casChunks),
  ]));
}

function tip(snapshot: Snapshot) {
  return snapshot.worktreeCommit ?? snapshot.stagedCommit ?? snapshot.headCommit;
}

async function verifyBundle(root: string, path: string, snapshot: Snapshot) {
  await git(root, ["bundle", "verify", path]);
  const heads = await git(root, ["bundle", "list-heads", path]);
  const [commit, ref] = heads.split(" ");
  if (heads !== `${tip(snapshot)} ${ref}` || commit !== tip(snapshot) ||
      !/^refs\/infinite-move\/[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(ref) || !ref.endsWith(`/${snapshotHash(snapshot)}`))
    throw new Error("Workspace Git bundle does not match the handoff metadata");
  return ref;
}

export async function captureWorkspaceGitBundle(
  repoDir: string,
  options: { casThresholdBytes?: number; baseBranch?: string } = {},
): Promise<{ payload: WorkspaceGitBundlePayload; casBlobs: Blobs }> {
  const threshold = options.casThresholdBytes ?? 512 * 1024;
  if (!Number.isSafeInteger(threshold) || threshold < 0) throw new Error("Invalid workspace CAS threshold");
  const root = await repositoryRoot(repoDir);
  return temporary(async dir => {
    const headCommit = await git(root, ["rev-parse", "--verify", "HEAD"]).catch(() => {
      throw new ContentError("Cannot move a repository before its initial commit", 409);
    });
    const headRef = await git(root, ["symbolic-ref", "--quiet", "HEAD"]) || undefined;
    const baseBranch = options.baseBranch ?? headRef?.slice("refs/heads/".length);
    const headTree = await git(root, ["rev-parse", `${headCommit}^{tree}`]);
    const blobs: Blobs = {};
    const { staged, working, untracked, chunks } = await trees(root, dir, threshold, blobs);
    const stagedCommit = staged !== headTree
      ? await git(root, ["commit-tree", staged, "-p", headCommit, "-m", "Capture staged workspace changes"]) : undefined;
    const worktreeCommit = await git(root, [
      "commit-tree", working, "-p", stagedCommit ?? headCommit, "-m", "Capture working tree changes",
    ]);
    const snapshot: Snapshot = {
      headCommit, headRef, baseBranch, stagedCommit, worktreeCommit, untrackedPaths: untracked,
      deletedPaths: await deletedPaths(root, headTree, staged, working),
      casChunks: chunks.length ? chunks : undefined,
    };
    const ref = `refs/infinite-move/${randomUUID()}/${snapshotHash(snapshot)}`, path = join(dir, "workspace.bundle");
    await git(root, ["update-ref", "--no-deref", ref, tip(snapshot), ""]);
    try {
      await git(root, ["bundle", "create", path, ref]);
      await verifyBundle(root, path, snapshot);
      const current = await trees(root, dir, threshold);
      if (staged !== current.staged || working !== current.working ||
          JSON.stringify(chunkData(chunks)) !== JSON.stringify(chunkData(current.chunks)) ||
          headCommit !== await git(root, ["rev-parse", "--verify", "HEAD"]) ||
          headRef !== (await git(root, ["symbolic-ref", "--quiet", "HEAD"]) || undefined))
        throw new WorkspaceCaptureChangedError();
      const bundle = await readFile(path);
      const payload = { ...snapshot, bundleBase64: bundle.toString("base64"), bundleSha256: sha256(bundle) };
      return { payload, casBlobs: blobs };
    } finally {
      try { await git(root, ["update-ref", "--no-deref", "-d", ref, tip(snapshot)]); } catch {}
    }
  });
}

function verifyTransfer(payload: WorkspaceGitBundlePayload, options: MaterializeOptions) {
  if (typeof payload.bundleBase64 !== "string") throw new Error("Missing workspace Git bundle");
  const bundle = Buffer.from(payload.bundleBase64, "base64");
  if (!bundle.length || sha256(bundle) !== payload.bundleSha256 || bundle.toString("base64") !== payload.bundleBase64)
    throw new Error("Workspace Git bundle SHA-256 mismatch");
  const { transferId, casBlobs } = options;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(transferId) || transferId.includes("..") || /(?:\.lock|\.)$/.test(transferId))
    throw new Error("Invalid workspace transfer ID");
  if (!commitId.test(payload.headCommit) ||
      [payload.stagedCommit, payload.worktreeCommit].some(id => id !== undefined && !commitId.test(id)) ||
      (payload.headRef !== undefined && !payload.headRef.startsWith("refs/heads/")) ||
      !Array.isArray(payload.untrackedPaths) || !Array.isArray(payload.deletedPaths) ||
      (payload.casChunks !== undefined && !Array.isArray(payload.casChunks)))
    throw new Error("Invalid workspace Git handoff metadata");
  payload.deletedPaths.forEach(safePath);
  const untracked = new Set(payload.untrackedPaths.map(safePath));
  const files = new Map<string, Chunk[]>(), blobs = new Map<string, Buffer>();
  let previous: Chunk | undefined;
  for (const chunk of payload.casChunks ?? []) {
    const { path, mode, size, sha256: hash } = chunk;
    const chunks = files.get(path) ?? [];
    if (!untracked.has(safePath(path)) || !Number.isInteger(mode) || mode < 0 || mode > 0o777 ||
        !Number.isInteger(size) || size < 1 || size > chunkBytes || !/^[a-f0-9]{64}$/.test(hash) ||
        (chunks.length && (previous?.path !== path || previous.size !== chunkBytes || previous.mode !== mode)))
      throw new Error("Invalid workspace CAS chunk metadata");
    const encoded = casBlobs?.[hash];
    if (typeof encoded !== "string" || encoded.length !== Math.ceil(size / 3) * 4)
      throw new Error("Missing or invalid workspace CAS blob");
    const bytes = blobs.get(hash) ?? Buffer.from(encoded, "base64");
    if (bytes.length !== size || bytes.toString("base64") !== encoded || sha256(bytes) !== hash)
      throw new Error("Workspace CAS blob SHA-256 or size mismatch");
    blobs.set(hash, bytes);
    chunks.push(chunk);
    files.set(path, chunks);
    previous = chunk;
  }
  return { bundle, files, blobs };
}

function samePaths(expected: string[], actual: string[]) {
  return JSON.stringify([...expected].sort()) === JSON.stringify([...actual].sort());
}

function overlaps(paths: Set<string>, path: string) {
  for (let current = path; current !== "." && current !== dirname(current); current = dirname(current)) {
    if (paths.has(current)) return true;
  }
  return false;
}

async function treeFiles(root: string, commit: string) {
  return records(await git(root, ["ls-tree", "-r", "--name-only", "-z", commit]));
}

async function verifyTrees(root: string, payload: WorkspaceGitBundlePayload, cas: Set<string>) {
  const head = payload.headCommit, staged = payload.stagedCommit ?? head, working = tip(payload);
  if (await git(root, ["rev-parse", "--verify", `${head}^{commit}`]) !== head)
    throw new Error("Invalid workspace Git head");
  for (const [child, parent] of [[staged, head], [working, staged]]) {
    if (child !== parent && await git(root, ["rev-list", "--parents", "-1", child]) !== `${child} ${parent}`)
      throw new Error("Invalid workspace Git snapshot parent");
  }
  const added = await changedPaths(root, staged, working, "A");
  if (!samePaths(payload.deletedPaths, await deletedPaths(root, head, staged, working)) ||
      !samePaths(payload.untrackedPaths, [...added, ...cas]))
    throw new Error("Workspace paths do not match the Git snapshot");
  if (cas.size) {
    const files = new Set(await treeFiles(root, working));
    for (const path of cas) {
      if (overlaps(files, path) || overlaps(cas, dirname(path))) throw new Error("Conflicting workspace CAS paths");
    }
    for (const path of files) if (overlaps(cas, path)) throw new Error("Conflicting workspace CAS paths");
  }
}

async function ignoredConflict(root: string, payload: WorkspaceGitBundlePayload, ignored: string[]) {
  if (!ignored.length) return false;
  const paths = new Set(ignored);
  const incoming = new Set(payload.untrackedPaths);
  for (const commit of new Set([payload.headCommit, tip(payload)])) {
    for (const path of await treeFiles(root, commit)) incoming.add(path);
  }
  for (const path of incoming) if (overlaps(paths, path)) return true;
  return ignored.some(path => overlaps(incoming, path));
}

async function installChunks(root: string, files: Map<string, Chunk[]>, blobs: Map<string, Buffer>) {
  for (const [path, chunks] of files) {
    let parent = root;
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      try { await mkdir(parent); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent)
        throw new Error("Unsafe workspace CAS directory");
    }
    const handle = await open(join(root, path), "wx", 0o600);
    try {
      for (const chunk of chunks) await handle.writeFile(blobs.get(chunk.sha256)!);
      await handle.chmod(chunks[0].mode);
    } finally { await handle.close(); }
  }
}

async function existingDirectory(path: string) {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error("Unsafe workspace handoff directory");
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function completed(root: string, dir: string, payload: WorkspaceGitBundlePayload, files: Map<string, Chunk[]>) {
  if (await git(root, ["symbolic-ref", "--quiet", "HEAD"]) || await git(root, ["rev-parse", "HEAD"]) !== payload.headCommit)
    throw new Error("The previous handoff worktree changed HEAD");
  const index = await copyIndex(root, dir);
  const staged = payload.stagedCommit ?? payload.headCommit;
  const actual = await git(root, ["write-tree"], index);
  const expected = await git(root, ["rev-parse", `${staged}^{tree}`]);
  if (actual !== expected) throw new Error("The previous handoff index changed");
  await git(root, ["read-tree", tip(payload)], index);
  const status = parseStatus(await git(root, statusArgs, index));
  if (status.unstaged) throw new Error("The previous handoff working tree changed");
  if (!samePaths(status.untracked, [...files.keys()])) throw new Error("The previous handoff untracked files changed");
  for (const [path, expectedChunks] of files) {
    const chunks: Chunk[] = [];
    await captureChunks(root, path, chunks);
    if (JSON.stringify(chunkData(chunks)) !== JSON.stringify(chunkData(expectedChunks)))
      throw new Error("The previous handoff CAS file changed");
  }
}

async function completionFile(root: string) {
  return join(await git(root, ["rev-parse", "--absolute-git-dir"]), "infinite-move-complete");
}

async function matchesCasPrefix(root: string, path: string, chunks: Chunk[], blobs: Map<string, Buffer>) {
  const file = join(root, path);
  if (await realpath(dirname(file)) !== dirname(file)) return false;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    const mode = info.mode & 0o777;
    if (!info.isFile() || (mode !== 0o600 && mode !== chunks[0].mode)) return false;
    if (mode !== 0o600 && info.size !== chunks.reduce((sum, chunk) => sum + chunk.size, 0)) return false;
    let remaining = info.size;
    for (const chunk of chunks) {
      if (!remaining) break;
      const length = Math.min(remaining, chunk.size);
      const bytes = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await handle.read(bytes, offset, length - offset, null);
        if (!bytesRead) return false;
        offset += bytesRead;
      }
      if (!bytes.equals(blobs.get(chunk.sha256)!.subarray(0, length))) return false;
      remaining -= length;
    }
    return remaining === 0;
  } finally { await handle.close(); }
}

async function recoverable(
  root: string, dir: string, payload: WorkspaceGitBundlePayload, files: Map<string, Chunk[]>, blobs: Map<string, Buffer>,
) {
  try {
    await lstat(await completionFile(root));
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (await git(root, ["symbolic-ref", "--quiet", "HEAD"]) || await git(root, ["rev-parse", "HEAD"]) !== payload.headCommit)
    return false;
  const copied = await copyIndex(root, dir);
  const actual = await git(root, ["write-tree"], copied);
  const head = await git(root, ["rev-parse", `${payload.headCommit}^{tree}`]);
  const working = await git(root, ["rev-parse", `${tip(payload)}^{tree}`]);
  if (actual !== head && actual !== working) return false;
  const index = join(dir, "recovery-index");
  await git(root, ["read-tree", actual], index);
  const status = parseStatus(await git(root, [...statusArgs, "--ignored=matching"], index));
  if (status.unstaged || status.ignored.length) return false;
  if (actual === head && !status.untracked.length) return true;
  if (actual !== working) return false;
  for (const path of status.untracked) {
    const chunks = files.get(path);
    if (!chunks || !await matchesCasPrefix(root, path, chunks, blobs)) return false;
  }
  return true;
}

async function install(
  root: string, dir: string, payload: WorkspaceGitBundlePayload, options: MaterializeOptions,
  files: Map<string, Chunk[]>, blobs: Map<string, Buffer>,
) {
  const registered = (await git(root, ["worktree", "list", "--porcelain", "-z"])).split("\0\0").map(records);
  const listed = registered.flat();
  const busy = (payload.headRef && listed.includes(`branch ${payload.headRef}`)) ||
    (payload.baseBranch && listed.includes(`branch refs/heads/${payload.baseBranch}`));
  const status = parseStatus(await git(root, [...statusArgs, "--ignored=matching"]));
  const worktrees = resolve(options.worktreesRootDir);
  const directory = await existingDirectory(worktrees);
  const linked = join(directory ?? worktrees, options.transferId);
  const action = `infinite-move/${options.transferId}/${payload.bundleSha256}`;
  const previous = directory && await existingDirectory(linked);
  let targetCwd = root;
  if (previous) {
    const registration = registered.find(worktree => worktree[0] === `worktree ${linked}`);
    const commonDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    if (!registration || registration === registered[0] || linked === root || await repositoryRoot(linked) !== linked ||
        await realpath(await git(linked, commonDir)) !== await realpath(await git(root, commonDir)))
      throw new Error("Workspace handoff directory is already occupied");
    try {
      await completed(linked, dir, payload, files);
      return { targetCwd: linked, detachedWorktree: true };
    } catch (error) {
      if (registration.some(field => /^(?:locked|prunable)(?: |$)/.test(field)) ||
          !await recoverable(linked, dir, payload, files, blobs)) throw error;
      await git(root, ["worktree", "remove", "--force", "--", linked]);
      try { await rmdir(linked); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  } else if (!options.preferDetachedWorktree && !busy && listed.includes("detached") &&
      (await git(root, ["reflog", "show", "-1", "--format=%gs", "HEAD"])).startsWith(action)) {
    await completed(root, dir, payload, files);
    return { targetCwd: root, detachedWorktree: false };
  }
  if (previous || options.preferDetachedWorktree || busy || status.dirty ||
      await ignoredConflict(root, payload, status.ignored)) {
    if (!directory) await mkdir(worktrees, { recursive: true, mode: 0o700 });
    targetCwd = join(await realpath(worktrees), options.transferId);
    await git(root, ["worktree", "add", "--detach", targetCwd, payload.headCommit]);
  } else {
    await git(root, ["checkout", "--detach", "--no-overwrite-ignore", payload.headCommit], undefined, action);
  }
  if (tip(payload) !== payload.headCommit)
    await git(targetCwd, ["read-tree", "-m", "-u", payload.headCommit, tip(payload)]);
  await installChunks(targetCwd, files, blobs);
  await git(targetCwd, ["read-tree", payload.stagedCommit ?? payload.headCommit]);
  if (targetCwd !== root) await writeFile(await completionFile(targetCwd), action, { flag: "wx", mode: 0o600 });
  return { targetCwd, detachedWorktree: targetCwd !== root };
}

export async function materializeWorkspaceGitBundle(
  destRepoDir: string,
  payload: WorkspaceGitBundlePayload,
  options: MaterializeOptions,
): Promise<{ targetCwd: string; detachedWorktree: boolean }> {
  const { bundle, files, blobs } = verifyTransfer(payload, options);
  const root = await repositoryRoot(destRepoDir);
  return temporary(async dir => {
    const path = join(dir, "workspace.bundle");
    await writeFile(path, bundle, { mode: 0o600 });
    const source = await verifyBundle(root, path, payload);
    const ref = `refs/infinite-move/${options.transferId}/${randomUUID()}`;
    try {
      await git(root, [
        "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules",
        "--no-auto-maintenance", path, `${source}:${ref}`,
      ]);
      if (await git(root, ["rev-parse", "--verify", ref]) !== tip(payload)) throw new Error("Unexpected workspace Git bundle tip");
      await verifyTrees(root, payload, new Set(files.keys()));
      return await install(root, dir, payload, options, files, blobs);
    } finally {
      try { await git(root, ["update-ref", "--no-deref", "-d", ref, tip(payload)]); } catch {}
    }
  });
}
