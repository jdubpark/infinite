import { isUtf8 } from "node:buffer";
import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { deterministicUuid } from "./intake-types.js";
import { KeyedQueue, mapConcurrent } from "./keyed-queue.js";
import { ContentError } from "./session-content.js";
import { SealedDirectorySyncError, unsealWith, writeSealed } from "./vault.js";
import {
  THREAD_REWIND_MODES, TURN_CHECKPOINT_STATUSES, threadRewindRequestSchema,
  type ThreadRewindReceipt, type ThreadRewindRequest, type TurnCheckpointFileEntry,
  type TurnCheckpointRecord, type TurnDiffFilePatch, type TurnDiffResult,
} from "./wave-p2-types.js";

const execute = promisify(execFile);
const VALID_ID = /^[A-Za-z0-9_-]{1,200}$/;
const COMMIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const EXTERNAL_REFLOG_ACTION = /^(?:pull|merge|rebase|fast-forward)\b/i;
const REBASE_CONTINUE_ACTION = /^(?:pull\b.*\brebase|rebase)\b.*\bcontinue\b/i;
const MERGE_COMMIT_ACTION = /^commit\s*\(merge\)/i;
const MAX_CAPTURE_RETRIES = 2;
const DIFF_PATCH_CONCURRENCY = 4;
const INDEX_BATCH_SIZE = 200;

const threadQueue = new KeyedQueue();
const repoQueue = new KeyedQueue();

type MaybePromise<T> = T | Promise<T>;

const fileEntrySchema = z.object({
  path: z.string().min(1), previousPath: z.string().min(1).optional(), status: z.enum(TURN_CHECKPOINT_STATUSES),
}).strict();

const checkpointRecordSchema = z.object({
  id: z.string().min(1), threadId: z.string().regex(VALID_ID), sessionId: z.string().min(1),
  projectId: z.string().min(1), cwd: z.string().min(1), turnIndex: z.number().int().min(0).max(100_000),
  baselineRef: z.string().min(1), baselineCommit: z.string().regex(COMMIT_OID),
  postTurnRef: z.string().min(1).optional(), postTurnCommit: z.string().regex(COMMIT_OID).optional(),
  headCommitBefore: z.string().regex(COMMIT_OID), headCommitAfter: z.string().regex(COMMIT_OID).optional(),
  turnFiles: z.array(fileEntrySchema), excludedExternalPaths: z.array(z.string().min(1)),
  createdAt: z.string().min(1), completedAt: z.string().min(1).optional(),
  stale: z.boolean().optional(), staleReason: z.string().min(1).optional(),
}).strict();

const rewindReceiptSchema = z.object({
  id: z.string().min(1), requestId: z.uuid(), threadId: z.string().regex(VALID_ID),
  sessionId: z.string().min(1), toTurnIndex: z.number().int().min(0).max(100_000),
  mode: z.enum(THREAD_REWIND_MODES), restoredCommit: z.string().regex(COMMIT_OID).optional(),
  invalidatedCheckpointIds: z.array(z.string().min(1)), invalidatedCheckReceiptIds: z.array(z.string().min(1)),
  rewoundAt: z.string().min(1), summary: z.string().min(1),
}).strict();

const storedCheckpointsSchema = z.object({
  version: z.literal(1),
  threadId: z.string().regex(VALID_ID),
  checkpoints: z.array(checkpointRecordSchema),
  rewindReceipts: z.array(rewindReceiptSchema),
  staleCheckReceiptIds: z.array(z.string().min(1)),
  rewindRequests: z.record(z.string(), z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/), receiptId: z.string().min(1) }).strict()),
  baselineIndexTrees: z.record(z.string(), z.string().regex(COMMIT_OID)).optional(),
  filesRewoundCheckpointIds: z.array(z.string().min(1)).optional(),
}).strict();

type StoredTurnCheckpoints = z.infer<typeof storedCheckpointsSchema>;

export interface CaptureBaselineInput {
  threadId: string; sessionId: string; projectId: string; cwd: string; turnIndex: number;
}
export interface CapturePostTurnInput {
  threadId: string; sessionId?: string; turnIndex: number; cwd?: string; externalHeadCommits?: readonly string[];
}
export interface CheckoutIsolationCheck {
  threadId: string; sessionId: string; projectId: string; cwd: string;
}
export interface CheckoutIsolationResult {
  isolated: boolean; reason?: string;
}
export interface TurnRewindHooks {
  sessionId?: string;
  canRollbackConversation(threadId: string, turnIndex: number): MaybePromise<boolean>;
  checkCheckoutIsolation(input: CheckoutIsolationCheck): MaybePromise<CheckoutIsolationResult>;
  rollbackConversation(threadId: string, turnIndex: number): MaybePromise<void | { undo?: () => MaybePromise<boolean | void> }>;
  invalidateAfterTurn?(threadId: string, turnIndex: number): MaybePromise<string[]>;
}
export interface TurnCheckpointListView {
  checkpoints: TurnCheckpointRecord[];
  staleCheckReceiptIds: string[];
  rewindReceipts: ThreadRewindReceipt[];
}

const now = () => new Date().toISOString();
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const splitNul = (output: string) => output.split("\0").filter(Boolean);
const baselineRefName = (threadId: string, turnIndex: number) => `refs/infinite/checkpoints/${threadId}/turn-${turnIndex}-baseline`;
const postTurnRefName = (threadId: string, turnIndex: number) => `refs/infinite/checkpoints/${threadId}/turn-${turnIndex}-post`;
const indexRefName = (threadId: string, turnIndex: number) => `refs/infinite/checkpoints/${threadId}/turn-${turnIndex}-index`;

function assertValidThreadId(threadId: string): string {
  if (!VALID_ID.test(threadId)) throw new ContentError("Invalid thread ID.", 400);
  return threadId;
}

function assertValidTurnIndex(turnIndex: number): number {
  if (!Number.isSafeInteger(turnIndex) || turnIndex < 0 || turnIndex > 100_000) {
    throw new ContentError("Invalid turn index.", 400);
  }
  return turnIndex;
}

async function git(
  cwd: string,
  args: readonly string[],
  options: { index?: string; preserveTrailingNewline?: boolean; allowExitOne?: boolean } = {},
): Promise<string> {
  const { PATH, HOME, XDG_CONFIG_HOME, TMPDIR } = process.env;
  const env: NodeJS.ProcessEnv = {
    PATH, HOME, XDG_CONFIG_HOME, TMPDIR,
    LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1",
    ...(options.index ? { GIT_INDEX_FILE: options.index } : {}),
  };
  let bytes: Buffer;
  try {
    const { stdout } = await execute("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "core.splitIndex=false", "-c", "submodule.recurse=false",
      "-c", "commit.gpgSign=false", "-c", "gc.auto=0",
      "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false",
      "-c", "user.name=Infinite", "-c", "user.email=agent@example.invalid",
      ...args,
    ], { cwd, env, encoding: "buffer", maxBuffer: 128 * 1024 * 1024, timeout: 120_000 });
    bytes = stdout;
  } catch (error) {
    if (options.allowExitOne && (error as ExecFileException).code === 1) return "";
    throw new ContentError(`Git ${args[0] ?? "command"} failed during turn checkpoint operation.`, 409);
  }
  if (!isUtf8(bytes)) throw new ContentError("Turn checkpoints require UTF-8 Git output.", 409);
  const text = bytes.toString("utf8");
  return options.preserveTrailingNewline || args.includes("-z") ? text : text.replace(/\n$/, "");
}

async function repositoryRoot(cwd: string): Promise<string> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new ContentError("Turn checkpoints require a Git repository.", 409);
  });
  return realpath(top);
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "infinite-ckpt-"));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function copyRealIndexToTemp(root: string, dir: string, name = "index"): Promise<string> {
  const target = join(dir, name);
  const source = await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  try {
    await copyFile(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await git(root, ["read-tree", "HEAD"], { index: target }).catch(async () => {
      await git(root, ["read-tree", "--empty"], { index: target });
    });
  }
  return target;
}

async function captureWorkingTreeSnapshot(
  root: string,
  message: string,
): Promise<{ headCommit: string; headTree: string; tree: string; indexTree: string; commit: string }> {
  return withTempDir(async dir => {
    for (let attempt = 0; attempt <= MAX_CAPTURE_RETRIES; attempt++) {
      const headCommit = await git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => {
        throw new ContentError("Turn checkpoints require a repository with an initial commit.", 409);
      });
      const headTree = await git(root, ["rev-parse", "--verify", `${headCommit}^{tree}`]);
      const index = await copyRealIndexToTemp(root, dir, `index-${attempt}`);
      const indexTree = await git(root, ["write-tree"], { index });
      await git(root, ["add", "-A", "--", "."], { index });
      const tree = await git(root, ["write-tree"], { index });
      const headAfter = await git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (headAfter !== headCommit) {
        if (attempt < MAX_CAPTURE_RETRIES) continue;
        throw new ContentError("Repository HEAD changed during checkpoint capture.", 409);
      }
      const commit = await git(root, ["commit-tree", tree, "-p", headCommit, "-m", message]);
      return { headCommit, headTree, tree, indexTree, commit };
    }
    throw new ContentError("Repository HEAD changed during checkpoint capture.", 409);
  });
}

async function diffPathSet(root: string, fromRef: string, toRef: string): Promise<Set<string>> {
  if (fromRef === toRef) return new Set();
  const raw = await git(root, [
    "diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none", fromRef, toRef, "--",
  ]);
  return new Set(splitNul(raw));
}

async function commitChangedPathSet(root: string, parentRef: string | undefined, commitRef: string): Promise<Set<string>> {
  if (parentRef) return diffPathSet(root, parentRef, commitRef);
  const raw = await git(root, [
    "diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", "--no-renames", "--ignore-submodules=none", commitRef,
  ]);
  return new Set(splitNul(raw));
}

async function commitParents(root: string, commitRef: string): Promise<string[]> {
  const raw = await git(root, ["rev-list", "--parents", "-n", "1", commitRef]);
  return raw.trim().split(/\s+/).filter(Boolean).slice(1);
}

async function parseReflogEntries(root: string): Promise<{ oid: string; msg: string }[]> {
  const raw = await git(root, ["log", "-g", "-z", "--format=%H%x1f%gs", "-n", "128", "HEAD"]).catch(() => "");
  if (!raw) return [];
  const entries: { oid: string; msg: string }[] = [];
  for (const record of splitNul(raw)) {
    const sepIndex = record.indexOf("\x1f");
    if (sepIndex < 0) continue;
    const oid = record.slice(0, sepIndex).trim();
    const msg = record.slice(sepIndex + 1);
    if (COMMIT_OID.test(oid)) entries.push({ oid, msg });
  }
  return entries;
}

async function collectMergeExternalAndLocal(
  root: string, fromOid: string, toOid: string, parents: readonly string[],
  externalPaths: Set<string>, localPaths: Set<string>,
): Promise<void> {
  const changed = await diffPathSet(root, fromOid, toOid);
  const otherParents = parents.slice(1);
  if (!otherParents.length) {
    for (const path of changed) localPaths.add(path);
    return;
  }
  const parentDiffs = await Promise.all(otherParents.map(parent => diffPathSet(root, parent, toOid)));
  for (const path of changed) {
    if (parentDiffs.some(diff => !diff.has(path))) externalPaths.add(path);
    else localPaths.add(path);
  }
}

async function collectExternalTips(root: string, explicitExternalCommits: readonly string[]): Promise<string[]> {
  const tips = new Set<string>();
  for (const commit of explicitExternalCommits) if (COMMIT_OID.test(commit)) tips.add(commit);
  const remotes = await git(root, ["for-each-ref", "--format=%(objectname)", "refs/remotes"]).catch(() => "");
  for (const line of remotes.split("\n")) {
    const oid = line.trim();
    if (COMMIT_OID.test(oid)) tips.add(oid);
  }
  const fetchHead = await git(root, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]).catch(() => "");
  if (COMMIT_OID.test(fetchHead)) tips.add(fetchHead);
  const currentBranch = await git(root, ["symbolic-ref", "--quiet", "HEAD"], { allowExitOne: true }).catch(() => "");
  const branches = await git(root, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads"]).catch(() => "");
  for (const line of branches.split("\n")) {
    if (!line) continue;
    const [refName, oid] = line.split("\0");
    if (refName && refName !== currentBranch && oid && COMMIT_OID.test(oid)) tips.add(oid);
  }
  return [...tips];
}

async function classifyExternalHeadPaths(
  root: string, headCommitBefore: string, headCommitAfter: string,
  baselineCommit: string, postTurnCommit: string, explicitExternalCommits: readonly string[] = [],
): Promise<Set<string>> {
  if (headCommitBefore === headCommitAfter) return new Set();
  const [headChanged, dirtyBaseline, dirtyPost] = await Promise.all([
    diffPathSet(root, headCommitBefore, headCommitAfter),
    diffPathSet(root, headCommitBefore, baselineCommit),
    diffPathSet(root, headCommitAfter, postTurnCommit),
  ]);
  const candidates = new Set<string>();
  for (const path of headChanged) {
    if (!dirtyBaseline.has(path) && !dirtyPost.has(path)) candidates.add(path);
  }
  if (!candidates.size) return new Set();

  const explicitSet = new Set(explicitExternalCommits.filter(commit => COMMIT_OID.test(commit)));
  const externalPaths = new Set<string>();
  const localPaths = new Set<string>();

  const reflog = await parseReflogEntries(root);
  const endIdx = reflog.findIndex(entry => entry.oid === headCommitAfter);
  const startIdx = endIdx >= 0
    ? reflog.findIndex((entry, idx) => idx > endIdx && entry.oid === headCommitBefore)
    : -1;

  if (endIdx >= 0 && startIdx > endIdx) {
    for (let i = startIdx - 1; i >= endIdx; i--) {
      const fromOid = reflog[i + 1]!.oid;
      const toOid = reflog[i]!.oid;
      const msg = reflog[i]!.msg;
      if (fromOid === toOid) continue;
      if (MERGE_COMMIT_ACTION.test(msg)) {
        const parents = await commitParents(root, toOid);
        await collectMergeExternalAndLocal(root, fromOid, toOid, parents, externalPaths, localPaths);
        continue;
      }
      const isExternalAction =
        (EXTERNAL_REFLOG_ACTION.test(msg) && !REBASE_CONTINUE_ACTION.test(msg))
        || explicitSet.has(toOid);
      const changed = await diffPathSet(root, fromOid, toOid);
      const targetSet = isExternalAction ? externalPaths : localPaths;
      for (const path of changed) targetSet.add(path);
    }
    return new Set([...candidates].filter(path => externalPaths.has(path) && !localPaths.has(path)));
  }

  const mergeBase = await git(root, ["merge-base", headCommitBefore, headCommitAfter], { allowExitOne: true }).catch(() => "");
  const rangeExpr = mergeBase ? `${mergeBase}..${headCommitAfter}` : headCommitAfter;
  const firstParents = (await git(root, ["rev-list", "--first-parent", "--reverse", rangeExpr]))
    .split("\n").map(line => line.trim()).filter(Boolean);
  const externalTips = await collectExternalTips(root, explicitExternalCommits);
  const reachableFromExternal = new Set<string>(explicitSet);
  if (externalTips.length) {
    const revArgs = ["rev-list", "--max-count=4000", ...(mergeBase ? [`^${mergeBase}`] : []), ...externalTips];
    for (const line of (await git(root, revArgs).catch(() => "")).split("\n")) {
      const oid = line.trim();
      if (COMMIT_OID.test(oid)) reachableFromExternal.add(oid);
    }
  }
  const rebasedExternal = new Set<string>();
  if (mergeBase !== headCommitBefore) {
    const cherryLines = (await git(root, ["cherry", headCommitBefore, headCommitAfter]).catch(() => ""))
      .split("\n").map(line => line.trim()).filter(Boolean);
    let lastReplayedIdx = -1;
    for (let i = 0; i < cherryLines.length; i++) if (cherryLines[i]!.startsWith("- ")) lastReplayedIdx = i;
    for (let i = 0; i <= lastReplayedIdx; i++) {
      const oid = cherryLines[i]!.slice(2).trim();
      if (COMMIT_OID.test(oid)) rebasedExternal.add(oid);
    }
  }

  let prev: string | undefined = mergeBase || undefined;
  for (const commit of firstParents) {
    const parents = await commitParents(root, commit);
    if (parents.length >= 2) {
      if (prev) await collectMergeExternalAndLocal(root, prev, commit, parents, externalPaths, localPaths);
      else for (const path of await commitChangedPathSet(root, undefined, commit)) externalPaths.add(path);
    } else if (reachableFromExternal.has(commit) || rebasedExternal.has(commit)) {
      for (const path of await commitChangedPathSet(root, prev, commit)) externalPaths.add(path);
    } else {
      for (const path of await commitChangedPathSet(root, prev, commit)) localPaths.add(path);
    }
    prev = commit;
  }
  return new Set([...candidates].filter(path => externalPaths.has(path) && !localPaths.has(path)));
}

function mapDiffStatus(code: string): TurnCheckpointFileEntry["status"] {
  const kind = code[0];
  if (kind === "A" || kind === "C") return "added";
  if (kind === "D") return "deleted";
  if (kind === "R") return "renamed";
  return "modified";
}

async function diffNameStatusEntries(root: string, baselineCommit: string, postTurnCommit: string): Promise<TurnCheckpointFileEntry[]> {
  if (baselineCommit === postTurnCommit) return [];
  const raw = await git(root, [
    "diff", "--name-status", "-M", "-z", "--ignore-submodules=none", baselineCommit, postTurnCommit, "--",
  ]);
  const tokens = splitNul(raw);
  const entries: TurnCheckpointFileEntry[] = [];
  for (let i = 0; i < tokens.length; ) {
    const code = tokens[i++];
    if (!code) break;
    if (code.startsWith("R") || code.startsWith("C")) {
      const previousPath = tokens[i++];
      const path = tokens[i++];
      if (previousPath && path) {
        entries.push(code.startsWith("R") ? { path, previousPath, status: "renamed" } : { path, status: "added" });
      }
    } else {
      const path = tokens[i++];
      if (path) entries.push({ path, status: mapDiffStatus(code) });
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

function filterTurnEntries(
  entries: readonly TurnCheckpointFileEntry[], excludedRawPaths: ReadonlySet<string>,
): { turnFiles: TurnCheckpointFileEntry[]; excludedExternalPaths: string[] } {
  const turnFiles: TurnCheckpointFileEntry[] = [];
  const excluded: string[] = [];
  for (const entry of entries) {
    const isExcluded = entry.status === "renamed" && entry.previousPath
      ? excludedRawPaths.has(entry.path) && excludedRawPaths.has(entry.previousPath)
      : excludedRawPaths.has(entry.path);
    if (isExcluded) excluded.push(entry.path);
    else turnFiles.push(entry);
  }
  return { turnFiles, excludedExternalPaths: [...new Set(excluded)].sort() };
}

async function buildFilePatch(
  root: string, baselineCommit: string, postTurnCommit: string, entry: TurnCheckpointFileEntry,
): Promise<TurnDiffFilePatch> {
  const args = entry.status === "renamed" && entry.previousPath
    ? ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", baselineCommit, postTurnCommit, "--", entry.previousPath, entry.path]
    : ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", baselineCommit, postTurnCommit, "--", entry.path];
  const patch = await git(root, args, { preserveTrailingNewline: true });
  return {
    path: entry.path,
    ...(entry.previousPath ? { previousPath: entry.previousPath } : {}),
    status: entry.status,
    patch,
  };
}

async function buildScopedTurnPatch(
  root: string, baselineCommit: string, postTurnCommit: string, paths: readonly string[],
): Promise<string> {
  if (!paths.length || baselineCommit === postTurnCommit) return "";
  return git(
    root,
    ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color", "-M", baselineCommit, postTurnCommit, "--", ...paths],
    { preserveTrailingNewline: true },
  );
}

async function reverseApplyPatch(root: string, patch: string, paths: readonly string[]): Promise<void> {
  await withTempDir(async dir => {
    const patchPath = join(dir, "turn-rewind.patch");
    await writeFile(patchPath, patch, { mode: 0o600 });
    try {
      await git(root, ["apply", "--reverse", "--whitespace=nowarn", patchPath]);
      return;
    } catch {}
    const tempIndex = join(dir, "apply-index");
    await git(root, ["read-tree", "--empty"], { index: tempIndex });
    const existingPaths: string[] = [];
    for (const rel of paths) {
      try {
        const info = await lstat(join(root, rel));
        if (!info.isDirectory()) existingPaths.push(rel);
      } catch {}
    }
    for (let i = 0; i < existingPaths.length; i += INDEX_BATCH_SIZE) {
      await git(root, ["add", "-f", "--", ...existingPaths.slice(i, i + INDEX_BATCH_SIZE)], { index: tempIndex });
    }
    try {
      await git(root, ["apply", "--reverse", "--3way", "--whitespace=nowarn", patchPath], { index: tempIndex });
    } catch {
      throw new ContentError("Cannot cleanly rewind turn files because later edits conflict with the turn diff.", 409);
    }
  });
}

async function restoreScopedIndexEntries(root: string, targetBaselineIndexTree: string, paths: readonly string[]): Promise<void> {
  const baselineEntries = new Map<string, { mode: string; oid: string }>();
  for (let i = 0; i < paths.length; i += INDEX_BATCH_SIZE) {
    const batch = paths.slice(i, i + INDEX_BATCH_SIZE);
    const raw = await git(root, ["ls-tree", "-r", "-z", "--full-tree", targetBaselineIndexTree, "--", ...batch]);
    for (const record of splitNul(raw)) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const [mode, type, oid] = record.slice(0, tab).split(" ");
      const path = record.slice(tab + 1);
      if (mode && oid && path && (type === "blob" || type === "commit")) baselineEntries.set(path, { mode, oid });
    }
  }
  const toRemove = paths.filter(path => !baselineEntries.has(path));
  for (let i = 0; i < toRemove.length; i += INDEX_BATCH_SIZE) {
    await git(root, ["update-index", "--force-remove", "--", ...toRemove.slice(i, i + INDEX_BATCH_SIZE)]);
  }
  for (const path of paths) {
    const entry = baselineEntries.get(path);
    if (entry) await git(root, ["update-index", "--add", "--cacheinfo", entry.mode, entry.oid, path]);
  }
}

async function scopedRewindWorkingTreeAndIndex(
  root: string, rewoundCheckpoints: readonly TurnCheckpointRecord[],
  preRewind: { headCommit: string; commit: string }, targetHeadCommitBefore: string, targetBaselineIndexTree: string,
): Promise<void> {
  const scopedPaths = new Set<string>();
  const pulledPaths = new Set<string>();

  for (let idx = 0; idx < rewoundCheckpoints.length; idx++) {
    const cp = rewoundCheckpoints[idx]!;
    for (const externalPath of cp.excludedExternalPaths) pulledPaths.add(externalPath);
    let postCommit = cp.postTurnCommit;
    let turnFiles = cp.turnFiles;
    if (!postCommit) {
      if (idx !== 0) continue;
      postCommit = preRewind.commit;
      const excludedRaw = await classifyExternalHeadPaths(
        root, cp.headCommitBefore, preRewind.headCommit, cp.baselineCommit, preRewind.commit,
      );
      const filtered = filterTurnEntries(await diffNameStatusEntries(root, cp.baselineCommit, preRewind.commit), excludedRaw);
      turnFiles = filtered.turnFiles;
      for (const externalPath of filtered.excludedExternalPaths) pulledPaths.add(externalPath);
    }
    if (!turnFiles.length) continue;

    const cpPaths = new Set<string>();
    for (const entry of turnFiles) {
      cpPaths.add(entry.path);
      scopedPaths.add(entry.path);
      if (entry.previousPath) {
        cpPaths.add(entry.previousPath);
        scopedPaths.add(entry.previousPath);
      }
    }
    const sortedCpPaths = [...cpPaths].sort();
    const patch = await buildScopedTurnPatch(root, cp.baselineCommit, postCommit, sortedCpPaths);
    if (patch.length) await reverseApplyPatch(root, patch, sortedCpPaths);
  }

  let headChangedSinceTarget = new Set<string>();
  const dirtyAfterRewind = new Set<string>();
  if (scopedPaths.size && preRewind.headCommit !== targetHeadCommitBefore) {
    headChangedSinceTarget = await diffPathSet(root, targetHeadCommitBefore, preRewind.headCommit);
    if (headChangedSinceTarget.size) {
      const allScoped = [...scopedPaths];
      for (let i = 0; i < allScoped.length; i += INDEX_BATCH_SIZE) {
        const rawDirty = await git(root, [
          "diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=none",
          "HEAD", "--", ...allScoped.slice(i, i + INDEX_BATCH_SIZE),
        ]);
        for (const path of splitNul(rawDirty)) dirtyAfterRewind.add(path);
      }
    }
  }

  const indexPaths = [...scopedPaths]
    .filter(path => !pulledPaths.has(path) && !(headChangedSinceTarget.has(path) && !dirtyAfterRewind.has(path)))
    .sort();
  if (indexPaths.length) await restoreScopedIndexEntries(root, targetBaselineIndexTree, indexPaths);
}

async function restoreWorkingTreeAndIndex(root: string, targetTreeOrCommit: string, restoreIndexTree?: string): Promise<void> {
  await git(root, ["clean", "-fd", "--", "."]);
  await git(root, ["read-tree", "--reset", "-u", targetTreeOrCommit]);
  await git(root, ["checkout-index", "-a", "-f"]);
  await git(root, ["clean", "-fd", "--", "."]);
  if (restoreIndexTree && restoreIndexTree !== targetTreeOrCommit) {
    await git(root, ["read-tree", "--reset", restoreIndexTree]);
  }
}

function emptyStore(threadId: string): StoredTurnCheckpoints {
  return {
    version: 1, threadId, checkpoints: [], rewindReceipts: [],
    staleCheckReceiptIds: [], rewindRequests: {}, baselineIndexTrees: {}, filesRewoundCheckpointIds: [],
  };
}

export class TurnCheckpointService {
  private readonly directory: string;

  constructor(stateDir: string, private readonly key: Buffer) {
    this.directory = resolve(stateDir, "turn-checkpoints");
  }

  private file(threadId: string): string {
    return join(this.directory, `${assertValidThreadId(threadId)}.sealed`);
  }

  private load(threadId: string): StoredTurnCheckpoints {
    const id = assertValidThreadId(threadId);
    const path = this.file(id);
    if (!existsSync(path)) return emptyStore(id);
    const raw = readFileSync(path, "utf8");
    const parsed = unsealWith(this.key, `turn-checkpoints:${id}`, raw, value => storedCheckpointsSchema.parse(value));
    if (parsed.threadId !== id) throw new ContentError("Turn checkpoint thread ID mismatch.", 409);
    return parsed;
  }

  private save(store: StoredTurnCheckpoints): void {
    writeSealed(this.file(store.threadId), this.key, `turn-checkpoints:${store.threadId}`, store);
  }

  listThreadIds(): string[] {
    if (!existsSync(this.directory)) return [];
    const ids: string[] = [];
    for (const entry of readdirSync(this.directory)) {
      if (!entry.endsWith(".sealed")) continue;
      const id = entry.slice(0, -7);
      if (!VALID_ID.test(id)) continue;
      try {
        this.load(id);
        ids.push(id);
      } catch {}
    }
    return ids.sort();
  }

  list(threadId: string): TurnCheckpointListView {
    const store = this.load(threadId);
    return {
      checkpoints: structuredClone(store.checkpoints).sort((a, b) => a.turnIndex - b.turnIndex),
      staleCheckReceiptIds: [...store.staleCheckReceiptIds],
      rewindReceipts: structuredClone(store.rewindReceipts),
    };
  }

  getCheckpoint(threadId: string, turnIndex: number): TurnCheckpointRecord | undefined {
    const index = assertValidTurnIndex(turnIndex);
    const found = this.load(threadId).checkpoints.find(item => item.turnIndex === index);
    return found ? structuredClone(found) : undefined;
  }

  captureBaseline(input: CaptureBaselineInput): Promise<TurnCheckpointRecord> {
    const threadId = assertValidThreadId(input.threadId);
    const turnIndex = assertValidTurnIndex(input.turnIndex);
    return threadQueue.enqueue(this.file(threadId), async () => {
      const root = await repositoryRoot(input.cwd);
      return repoQueue.enqueue(root, async () => {
        const store = this.load(threadId);
        const ref = baselineRefName(threadId, turnIndex);
        const postRef = postTurnRefName(threadId, turnIndex);
        const idxRef = indexRefName(threadId, turnIndex);
        const snapshot = await captureWorkingTreeSnapshot(root, `Infinite turn ${turnIndex} baseline (${threadId})`);
        await git(root, ["update-ref", "--no-deref", ref, snapshot.commit]);
        await git(root, ["update-ref", "--no-deref", "-d", postRef]).catch(() => {});
        if (snapshot.indexTree !== snapshot.headTree && snapshot.indexTree !== snapshot.tree) {
          const indexCommit = await git(root, [
            "commit-tree", snapshot.indexTree, "-p", snapshot.headCommit,
            "-m", `Infinite turn ${turnIndex} baseline index (${threadId})`,
          ]);
          await git(root, ["update-ref", "--no-deref", idxRef, indexCommit]);
        } else {
          await git(root, ["update-ref", "--no-deref", "-d", idxRef]).catch(() => {});
        }
        const createdAt = now();
        const record: TurnCheckpointRecord = {
          id: deterministicUuid("turn-checkpoint", JSON.stringify([threadId, turnIndex, snapshot.commit, createdAt])),
          threadId, sessionId: input.sessionId, projectId: input.projectId, cwd: input.cwd, turnIndex,
          baselineRef: ref, baselineCommit: snapshot.commit, headCommitBefore: snapshot.headCommit,
          turnFiles: [], excludedExternalPaths: [], createdAt,
        };
        store.baselineIndexTrees ??= {};
        const replacedIds = new Set<string>();
        for (const replaced of store.checkpoints) {
          if (replaced.turnIndex === turnIndex) {
            delete store.baselineIndexTrees[replaced.id];
            replacedIds.add(replaced.id);
          }
        }
        if (replacedIds.size && store.filesRewoundCheckpointIds?.length) {
          store.filesRewoundCheckpointIds = store.filesRewoundCheckpointIds.filter(item => !replacedIds.has(item));
        }
        store.baselineIndexTrees[record.id] = snapshot.indexTree;
        store.checkpoints = [...store.checkpoints.filter(item => item.turnIndex !== turnIndex), record]
          .sort((a, b) => a.turnIndex - b.turnIndex);
        this.save(store);
        return structuredClone(record);
      });
    });
  }

  discardUnfinishedBaseline(rawThreadId: string, rawTurnIndex: number): Promise<void> {
    const threadId = assertValidThreadId(rawThreadId);
    const turnIndex = assertValidTurnIndex(rawTurnIndex);
    return threadQueue.enqueue(this.file(threadId), async () => {
      const store = this.load(threadId);
      const target = store.checkpoints.find(item => item.turnIndex === turnIndex);
      if (!target || target.postTurnCommit || target.stale) return;
      if (store.baselineIndexTrees) delete store.baselineIndexTrees[target.id];
      store.checkpoints = store.checkpoints.filter(item => item.id !== target.id);
      try { this.save(store); } catch (err) { if (!(err instanceof SealedDirectorySyncError)) throw err; }
      try {
        const root = await repositoryRoot(target.cwd);
        await git(root, ["update-ref", "--no-deref", "-d", baselineRefName(threadId, turnIndex)]).catch(() => {});
        await git(root, ["update-ref", "--no-deref", "-d", indexRefName(threadId, turnIndex)]).catch(() => {});
      } catch {}
    });
  }

  capturePostTurn(input: CapturePostTurnInput): Promise<TurnCheckpointRecord> {
    const threadId = assertValidThreadId(input.threadId);
    const turnIndex = assertValidTurnIndex(input.turnIndex);
    return threadQueue.enqueue(this.file(threadId), async () => {
      const store = this.load(threadId);
      const checkpoint = store.checkpoints.find(item => item.turnIndex === turnIndex);
      if (!checkpoint) throw new ContentError("Checkpoint baseline not found for turn.", 404);
      const targetCwd = input.cwd ?? checkpoint.cwd;
      const [baselineRoot, postRoot] = await Promise.all([repositoryRoot(checkpoint.cwd), repositoryRoot(targetCwd)]);
      if (baselineRoot !== postRoot) throw new ContentError("Checkpoint repository mismatch.", 409);
      return repoQueue.enqueue(postRoot, async () => {
        const freshStore = this.load(threadId);
        const target = freshStore.checkpoints.find(item => item.turnIndex === turnIndex);
        if (!target) throw new ContentError("Checkpoint baseline not found for turn.", 404);
        const postRef = postTurnRefName(threadId, turnIndex);
        const snapshot = await captureWorkingTreeSnapshot(postRoot, `Infinite turn ${turnIndex} post-turn (${threadId})`);
        await git(postRoot, ["update-ref", "--no-deref", postRef, snapshot.commit]);
        const excludedRaw = await classifyExternalHeadPaths(
          postRoot, target.headCommitBefore, snapshot.headCommit, target.baselineCommit, snapshot.commit, input.externalHeadCommits,
        );
        const rawEntries = await diffNameStatusEntries(postRoot, target.baselineCommit, snapshot.commit);
        const { turnFiles, excludedExternalPaths } = filterTurnEntries(rawEntries, excludedRaw);
        if (input.sessionId) target.sessionId = input.sessionId;
        target.postTurnRef = postRef;
        target.postTurnCommit = snapshot.commit;
        target.headCommitAfter = snapshot.headCommit;
        target.turnFiles = turnFiles;
        target.excludedExternalPaths = excludedExternalPaths;
        target.completedAt = now();
        this.save(freshStore);
        return structuredClone(target);
      });
    });
  }

  async diffTurn(threadId: string, turnIndex: number): Promise<TurnDiffResult> {
    const id = assertValidThreadId(threadId);
    const index = assertValidTurnIndex(turnIndex);
    const store = this.load(id);
    const checkpoint = store.checkpoints.find(item => item.turnIndex === index);
    if (!checkpoint) throw new ContentError("Checkpoint not found for turn.", 404);
    if (!checkpoint.postTurnCommit) throw new ContentError("Turn checkpoint has not been finalized yet.", 409);
    const root = await repositoryRoot(checkpoint.cwd);
    const files = await mapConcurrent(
      checkpoint.turnFiles, DIFF_PATCH_CONCURRENCY,
      entry => buildFilePatch(root, checkpoint.baselineCommit, checkpoint.postTurnCommit!, entry),
    );
    return {
      threadId: id, turnIndex: index, checkpointId: checkpoint.id,
      baselineCommit: checkpoint.baselineCommit, postTurnCommit: checkpoint.postTurnCommit,
      files, excludedExternalPaths: [...checkpoint.excludedExternalPaths], stale: Boolean(checkpoint.stale),
    };
  }

  rewind(threadId: string, input: ThreadRewindRequest, hooks: TurnRewindHooks): Promise<ThreadRewindReceipt> {
    const id = assertValidThreadId(threadId);
    const parsed = threadRewindRequestSchema.safeParse(input);
    if (!parsed.success) throw new ContentError(parsed.error.issues[0]?.message ?? "Invalid rewind request.", 400);
    const request = parsed.data;
    return threadQueue.enqueue(this.file(id), async () => {
      const store = this.load(id);
      const digest = sha256(JSON.stringify({ turnIndex: request.turnIndex, mode: request.mode }));
      const prior = store.rewindRequests[request.requestId];
      if (prior) {
        if (prior.digest !== digest) throw new ContentError("Conflicting rewind payload for requestId.", 409);
        const cached = store.rewindReceipts.find(item => item.id === prior.receiptId);
        if (!cached) throw new ContentError("Persisted rewind receipt is missing.", 409);
        return structuredClone(cached);
      }

      const target = store.checkpoints.find(item => item.turnIndex === request.turnIndex);
      if (request.mode === "conversation-and-files") {
        if (!target) throw new ContentError("Checkpoint not found for turn.", 404);
        if (target.stale) throw new ContentError("Target checkpoint is stale from an earlier rewind.", 409);
      }

      const canRollback = await hooks.canRollbackConversation(id, request.turnIndex);
      if (!canRollback) {
        throw new ContentError("Provider conversation state cannot be rolled back to that turn.", 409);
      }

      let restoredCommit: string | undefined;
      let preRewindRecovery: { root: string; commit: string; indexTree: string } | undefined;
      let rollbackUndo: (() => MaybePromise<boolean | void>) | undefined;
      const newlyFilesRewoundIds: string[] = [];
      if (request.mode === "conversation-and-files") {
        const root = await repositoryRoot(target!.cwd);
        await repoQueue.enqueue(root, async () => {
          const isolation = await hooks.checkCheckoutIsolation({
            threadId: id, sessionId: target!.sessionId, projectId: target!.projectId, cwd: target!.cwd,
          });
          if (!isolation.isolated) {
            throw new ContentError(isolation.reason || "Checkout is in use by another active session, team, or check.", 409);
          }
          await git(root, ["rev-parse", "--verify", `${target!.baselineCommit}^{commit}`]).catch(() => {
            throw new ContentError("Baseline checkpoint commit is no longer present in the repository.", 409);
          });
          const preRewind = await captureWorkingTreeSnapshot(root, `Infinite pre-rewind safety snapshot (${id})`);
          try {
            const filesRewoundSet = new Set(store.filesRewoundCheckpointIds ?? []);
            const rewoundCheckpoints = store.checkpoints
              .filter(item => item.turnIndex >= request.turnIndex && !filesRewoundSet.has(item.id))
              .sort((a, b) => b.turnIndex - a.turnIndex);
            const targetBaselineIndexTree = store.baselineIndexTrees?.[target!.id]
              ?? await git(root, ["rev-parse", "--verify", `${target!.headCommitBefore}^{tree}`]);
            await scopedRewindWorkingTreeAndIndex(
              root, rewoundCheckpoints, preRewind, target!.headCommitBefore, targetBaselineIndexTree,
            );
            const rb = await hooks.rollbackConversation(id, request.turnIndex);
            rollbackUndo = rb && typeof rb === "object" ? rb.undo : undefined;
            for (const cp of rewoundCheckpoints) newlyFilesRewoundIds.push(cp.id);
            preRewindRecovery = { root, commit: preRewind.commit, indexTree: preRewind.indexTree };
          } catch (error) {
            if (!(error as { unconfirmedReplacementWorker?: boolean })?.unconfirmedReplacementWorker) {
              await restoreWorkingTreeAndIndex(root, preRewind.commit, preRewind.indexTree).catch(() => {});
            }
            throw error;
          }
          restoredCommit = target!.baselineCommit;
        });
      } else {
        const rb = await hooks.rollbackConversation(id, request.turnIndex);
        rollbackUndo = rb && typeof rb === "object" ? rb.undo : undefined;
      }

      try {
        const freshStore = this.load(id);
        if (newlyFilesRewoundIds.length) {
          freshStore.filesRewoundCheckpointIds = [
            ...new Set([...(freshStore.filesRewoundCheckpointIds ?? []), ...newlyFilesRewoundIds]),
          ];
        }
        const staleReason = `Invalidated by rewind to turn ${request.turnIndex} (${request.mode}).`;
        const invalidatedCheckpointIds: string[] = [];
        for (const checkpoint of freshStore.checkpoints) {
          if (checkpoint.turnIndex >= request.turnIndex) {
            checkpoint.stale = true;
            checkpoint.staleReason = staleReason;
            invalidatedCheckpointIds.push(checkpoint.id);
          }
        }

        const invalidatedCheckReceiptIds = [...new Set(await hooks.invalidateAfterTurn?.(id, request.turnIndex) ?? [])];
        freshStore.staleCheckReceiptIds = [...new Set([...freshStore.staleCheckReceiptIds, ...invalidatedCheckReceiptIds])];

        const sessionId = target?.sessionId ?? hooks.sessionId ?? freshStore.checkpoints.at(-1)?.sessionId ?? id;
        const rewoundAt = now();
        const summaryParts = [`[host receipt] Rewound thread to turn ${request.turnIndex} (${request.mode})`];
        if (restoredCommit) summaryParts.push(`restored checkout to ${restoredCommit.slice(0, 12)}`);
        if (invalidatedCheckReceiptIds.length) {
          summaryParts.push(`marked ${invalidatedCheckReceiptIds.length} check receipt(s) stale`);
        }

        const receipt: ThreadRewindReceipt = {
          id: deterministicUuid("turn-rewind", JSON.stringify([id, request.requestId])),
          requestId: request.requestId, threadId: id, sessionId, toTurnIndex: request.turnIndex, mode: request.mode,
          ...(restoredCommit ? { restoredCommit } : {}),
          invalidatedCheckpointIds, invalidatedCheckReceiptIds, rewoundAt, summary: `${summaryParts.join("; ")}.`,
        };

        freshStore.rewindReceipts.push(receipt);
        freshStore.rewindRequests[request.requestId] = { digest, receiptId: receipt.id };
        try {
          this.save(freshStore);
        } catch (err) {
          if (!(err instanceof SealedDirectorySyncError)) throw err;
        }
        return structuredClone(receipt);
      } catch (error) {
        const undoOk = rollbackUndo ? await Promise.resolve(rollbackUndo()).catch(() => false) : true;
        if (undoOk !== false && preRewindRecovery) {
          await restoreWorkingTreeAndIndex(
            preRewindRecovery.root,
            preRewindRecovery.commit,
            preRewindRecovery.indexTree,
          ).catch(() => {});
        }
        throw error;
      }
    });
  }
}
