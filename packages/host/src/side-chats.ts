import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { deterministicUuid } from "./intake-types.js";
import { KeyedQueue } from "./keyed-queue.js";
import { ContentError } from "./session-content.js";
import type { TeamCommand } from "./team-types.js";
import { assertMemberReadOnly, TeamError } from "./team-workspace.js";
import type { Provider } from "./types.js";
import { unsealWith, writeSealed } from "./vault.js";
import {
  sideChatAskRequestSchema,
  sideChatPromoteRequestSchema,
  type SideChatAskRequest,
  type SideChatPromoteRequest,
  type SideChatRecord,
  type SideChatTurn,
} from "./wave-p2-types.js";

const execute = promisify(execFile);
const VALID_ID = /^[A-Za-z0-9_-]{1,200}$/;
const COMMIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_CAPTURE_RETRIES = 2;

const threadQueue = new KeyedQueue();
const repoQueue = new KeyedQueue();

type MaybePromise<T> = T | Promise<T>;

const providerSchema = z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]);

const sideChatTurnSchema = z.object({
  id: z.string().min(1),
  requestId: z.string().min(1).optional(),
  role: z.enum(["user", "assistant"]),
  text: z.string().min(1),
  at: z.string().min(1),
  promotedAt: z.string().min(1).optional(),
  promotedRequestId: z.string().min(1).optional(),
}).strict();

const sideChatRecordSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().regex(VALID_ID),
  sessionId: z.string().min(1),
  projectId: z.string().min(1),
  cwd: z.string().min(1),
  pinnedBaseCommit: z.string().regex(COMMIT_OID),
  provider: providerSchema,
  model: z.string().min(1).optional(),
  readOnlyVerified: z.boolean(),
  turns: z.array(sideChatTurnSchema),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).strict();

const storedSideChatSchema = z.object({
  version: z.literal(1),
  sideChat: sideChatRecordSchema,
  askRequests: z.record(z.string(), z.object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    turnId: z.string().min(1),
  }).strict()),
  promoteRequests: z.record(z.string(), z.object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.enum(["queue", "steer", "input"]),
    requestId: z.uuid(),
    sideTurnId: z.string().min(1),
  }).strict()),
}).strict();

type StoredSideChat = z.infer<typeof storedSideChatSchema>;

export interface SideChatServiceOptions {
  commandPrefix?: TeamCommand;
  defaultProvider?: Provider;
}

export interface SideChatAskInput {
  threadId: string;
  sessionId: string;
  projectId: string;
  cwd: string;
  request: SideChatAskRequest;
  defaultProvider?: Provider;
  defaultModel?: string;
}

export interface SideChatResponderContext {
  cwd: string;
  question: string;
  provider: Provider;
  model?: string;
  history: SideChatTurn[];
}

export type SideChatResponderResult = string | {
  text: string;
  provider?: Provider;
  model?: string;
};

export type SideChatResponder = (context: SideChatResponderContext) => MaybePromise<SideChatResponderResult>;

export interface SideChatAskResult {
  sideChat: SideChatRecord;
  turn: SideChatTurn;
}

export interface SideChatPromoteInput {
  threadId: string;
  request: z.input<typeof sideChatPromoteRequestSchema>;
}

export interface SideChatPromoterContext {
  threadId: string;
  sessionId: string;
  projectId: string;
  sideChat: SideChatRecord;
  turn: SideChatTurn;
  mode: SideChatPromoteRequest["mode"];
  requestId: string;
  note?: string;
  text: string;
}

export type SideChatPromoter = (context: SideChatPromoterContext) => MaybePromise<void>;

export interface SideChatPromoteResult {
  sideChat: SideChatRecord;
  promoted: {
    mode: SideChatPromoteRequest["mode"];
    requestId: string;
  };
}

function now(): string {
  return new Date().toISOString();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertValidThreadId(threadId: string): string {
  if (!VALID_ID.test(threadId)) throw new ContentError("Invalid thread ID.", 400);
  return threadId;
}

function sideRefName(threadId: string): string {
  return `refs/infinite/side/${threadId}`;
}

function strictlyInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function git(cwd: string, args: readonly string[], index?: string): Promise<string> {
  const { PATH, HOME, XDG_CONFIG_HOME, TMPDIR } = process.env;
  const env: NodeJS.ProcessEnv = {
    PATH,
    HOME,
    XDG_CONFIG_HOME,
    TMPDIR,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_LITERAL_PATHSPECS: "1",
    ...(index ? { GIT_INDEX_FILE: index } : {}),
  };
  let bytes: Buffer;
  try {
    const { stdout } = await execute("git", [
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.fsmonitor=false",
      "-c", "core.splitIndex=false",
      "-c", "submodule.recurse=false",
      "-c", "commit.gpgSign=false",
      "-c", "gc.auto=0",
      "-c", "user.name=Infinite",
      "-c", "user.email=agent@example.invalid",
      ...args,
    ], { cwd, env, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
    bytes = stdout;
  } catch {
    throw new ContentError(`Git ${args[0] ?? "command"} failed during side chat operation.`, 409);
  }
  if (!isUtf8(bytes)) throw new ContentError("Side chat requires UTF-8 Git output.", 409);
  const text = bytes.toString("utf8");
  return args.includes("-z") ? text : text.replace(/\n$/, "");
}

async function repositoryRoot(cwd: string): Promise<string> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]).catch(() => {
    throw new ContentError("Side chats require a Git repository.", 409);
  });
  return realpath(top);
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "infinite-side-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function copyRealIndexToTemp(root: string, dir: string, name: string): Promise<string> {
  const target = join(dir, name);
  const source = await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  try {
    await copyFile(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await git(root, ["read-tree", "HEAD"], target).catch(async () => {
      await git(root, ["read-tree", "--empty"], target);
    });
  }
  return target;
}

async function captureSnapshotCommit(root: string, threadId: string): Promise<string> {
  return withTempDir(async dir => {
    for (let attempt = 0; attempt <= MAX_CAPTURE_RETRIES; attempt++) {
      const headCommit = await git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => {
        throw new ContentError("Side chats require a repository with an initial commit.", 409);
      });
      const headTree = await git(root, ["rev-parse", `${headCommit}^{tree}`]);
      const index = await copyRealIndexToTemp(root, dir, `index-${attempt}`);
      await git(root, ["add", "-A", "--", "."], index);
      const tree = await git(root, ["write-tree"], index);
      const headAfter = await git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
      if (headAfter !== headCommit) {
        if (attempt < MAX_CAPTURE_RETRIES) continue;
        throw new ContentError("Repository HEAD changed during side chat snapshot.", 409);
      }
      const commit = tree === headTree
        ? headCommit
        : await git(root, ["commit-tree", tree, "-p", headCommit, "-m", `Infinite side chat snapshot (${threadId})`]);
      await git(root, ["update-ref", "--no-deref", sideRefName(threadId), commit]);
      return commit;
    }
    throw new ContentError("Repository HEAD changed during side chat snapshot.", 409);
  });
}

async function resetDetachedWorktree(worktreePath: string, snapshotCommit: string): Promise<void> {
  await git(worktreePath, ["clean", "-fdx", "--", "."]);
  await git(worktreePath, ["checkout", "--detach", "--force", snapshotCommit]);
  await git(worktreePath, ["reset", "--hard", snapshotCommit]);
  await git(worktreePath, ["clean", "-fdx", "--", "."]);
}

async function isRegisteredLinkedWorktree(repoRoot: string, worktreePath: string): Promise<boolean> {
  if (worktreePath === repoRoot) return false;
  const output = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  const blocks = output.split("\0\0").map(block => block.split("\0").filter(Boolean));
  const linked = blocks.slice(1).find(fields => fields[0] === `worktree ${worktreePath}`);
  if (!linked || linked.some(field => /^(?:locked|prunable)(?: |$)/.test(field))) return false;
  try {
    const [wtRoot, wtCommon, repoCommon] = await Promise.all([
      repositoryRoot(worktreePath),
      git(worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then(p => realpath(p)),
      git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then(p => realpath(p)),
    ]);
    return wtRoot === worktreePath && wtCommon === repoCommon;
  } catch {
    return false;
  }
}

async function removeUnsafeOrStaleWorktree(
  canonicalWorktreesRoot: string,
  worktreePath: string,
  repoRoot?: string,
): Promise<void> {
  if (!strictlyInside(canonicalWorktreesRoot, worktreePath)) {
    throw new TeamError(409, "invalid-workspace", "Side chat worktree path escapes its configured root.");
  }
  let info;
  try {
    info = await lstat(worktreePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new TeamError(409, "invalid-workspace", "Side chat worktree path must be a real directory.");
  }
  if (repoRoot) {
    await git(repoRoot, ["worktree", "remove", "--force", "--", worktreePath]).catch(() => {});
  }
  await rm(worktreePath, { recursive: true, force: true });
  if (repoRoot) {
    await git(repoRoot, ["worktree", "prune"]).catch(() => {});
  }
}

async function materializeSideWorktree(
  worktreesDir: string,
  repoRoot: string,
  threadId: string,
  snapshotCommit: string,
): Promise<string> {
  await mkdir(worktreesDir, { recursive: true, mode: 0o700 });
  const canonicalWorktreesRoot = await realpath(worktreesDir);
  const worktreePath = join(canonicalWorktreesRoot, threadId);
  if (!strictlyInside(canonicalWorktreesRoot, worktreePath)) {
    throw new TeamError(409, "invalid-workspace", "Side chat worktree path escapes its configured root.");
  }

  let exists = false;
  try {
    const info = await lstat(worktreePath);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new TeamError(409, "invalid-workspace", "Side chat worktree path must be a real directory.");
    }
    exists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (exists && await isRegisteredLinkedWorktree(repoRoot, worktreePath)) {
    try {
      await resetDetachedWorktree(worktreePath, snapshotCommit);
      return worktreePath;
    } catch {}
  }

  if (exists) {
    await removeUnsafeOrStaleWorktree(canonicalWorktreesRoot, worktreePath, repoRoot);
  } else {
    await git(repoRoot, ["worktree", "prune"]).catch(() => {});
  }

  await git(repoRoot, ["worktree", "add", "--detach", "--", worktreePath, snapshotCommit]);
  return worktreePath;
}

async function recoverReadOnlyWorktree(
  worktreesDir: string,
  repoRoot: string,
  worktreePath: string,
  snapshotCommit: string,
): Promise<void> {
  try {
    await resetDetachedWorktree(worktreePath, snapshotCommit);
  } catch {
    const canonicalWorktreesRoot = await realpath(worktreesDir);
    await removeUnsafeOrStaleWorktree(canonicalWorktreesRoot, worktreePath, repoRoot);
    await git(repoRoot, ["worktree", "add", "--detach", "--", worktreePath, snapshotCommit]);
  }
}

export class SideChatService {
  private readonly directory: string;
  private readonly worktreesDir: string;
  private readonly commandPrefix?: TeamCommand;
  private readonly defaultProvider: Provider;

  constructor(
    stateDir: string,
    private readonly key: Buffer,
    options: SideChatServiceOptions = {},
  ) {
    this.directory = resolve(stateDir, "side-chats");
    this.worktreesDir = resolve(stateDir, "side-worktrees");
    this.commandPrefix = options.commandPrefix;
    this.defaultProvider = options.defaultProvider ?? "codex";
  }

  private file(threadId: string): string {
    return join(this.directory, `${assertValidThreadId(threadId)}.sealed`);
  }

  private load(threadId: string): StoredSideChat | undefined {
    const id = assertValidThreadId(threadId);
    const path = this.file(id);
    if (!existsSync(path)) return undefined;
    const raw = readFileSync(path, "utf8");
    const parsed = unsealWith(this.key, `side-chat:${id}`, raw, value => storedSideChatSchema.parse(value));
    if (parsed.sideChat.threadId !== id) throw new ContentError("Side chat thread ID mismatch.", 409);
    return parsed;
  }

  private save(store: StoredSideChat): void {
    writeSealed(this.file(store.sideChat.threadId), this.key, `side-chat:${store.sideChat.threadId}`, store);
  }

  listThreadIds(): string[] {
    if (!existsSync(this.directory)) return [];
    const ids: string[] = [];
    for (const entry of readdirSync(this.directory)) {
      if (!entry.endsWith(".sealed")) continue;
      const id = entry.slice(0, -7);
      if (!VALID_ID.test(id)) continue;
      try {
        if (this.load(id)) ids.push(id);
      } catch {}
    }
    return ids.sort();
  }

  get(threadId: string): SideChatRecord | null {
    const stored = this.load(threadId);
    return stored ? structuredClone(stored.sideChat) : null;
  }

  ask(input: SideChatAskInput, responder: SideChatResponder): Promise<SideChatAskResult> {
    const threadId = assertValidThreadId(input.threadId);
    const parsed = sideChatAskRequestSchema.safeParse(input.request);
    if (!parsed.success) {
      throw new ContentError(parsed.error.issues[0]?.message ?? "Invalid side chat request.", 400);
    }
    const request = parsed.data;
    return threadQueue.enqueue(this.file(threadId), async () => {
      const existing = this.load(threadId);
      const digest = sha256(JSON.stringify({
        question: request.question,
        provider: request.provider ?? null,
        model: request.model ?? null,
      }));
      const prior = existing?.askRequests[request.requestId];
      if (prior) {
        if (prior.digest !== digest) {
          throw new ContentError("Conflicting side chat payload for requestId.", 409);
        }
        const turn = existing!.sideChat.turns.find(item => item.id === prior.turnId);
        if (!turn) throw new ContentError("Persisted side chat turn is missing.", 409);
        return {
          sideChat: structuredClone(existing!.sideChat),
          turn: structuredClone(turn),
        };
      }

      const canonicalCwd = await realpath(input.cwd).catch(() => {
        throw new ContentError("Side chat working directory does not exist.", 409);
      });
      const repoRoot = await repositoryRoot(canonicalCwd);
      const relSubdir = relative(repoRoot, canonicalCwd);

      const { snapshotCommit, worktreePath } = await repoQueue.enqueue(repoRoot, async () => {
        const commit = await captureSnapshotCommit(repoRoot, threadId);
        const path = await materializeSideWorktree(this.worktreesDir, repoRoot, threadId, commit);
        return { snapshotCommit: commit, worktreePath: path };
      });

      const candidateSubdir = relSubdir && !relSubdir.startsWith("..") && !isAbsolute(relSubdir)
        ? join(worktreePath, relSubdir)
        : worktreePath;
      const sideWorktreeCwd = existsSync(candidateSubdir) ? candidateSubdir : worktreePath;

      const provider: Provider =
        request.provider
        ?? existing?.sideChat.provider
        ?? input.defaultProvider
        ?? this.defaultProvider;
      const model = request.model ?? existing?.sideChat.model ?? input.defaultModel;
      const history = structuredClone(existing?.sideChat.turns ?? []);

      await assertMemberReadOnly(sideWorktreeCwd, snapshotCommit, this.commandPrefix);

      let rawReply: SideChatResponderResult;
      try {
        rawReply = await responder({
          cwd: sideWorktreeCwd,
          question: request.question,
          provider,
          ...(model ? { model } : {}),
          history,
        });
        await assertMemberReadOnly(sideWorktreeCwd, snapshotCommit, this.commandPrefix);
      } catch (error) {
        await repoQueue.enqueue(repoRoot, async () => {
          await recoverReadOnlyWorktree(this.worktreesDir, repoRoot, worktreePath, snapshotCommit);
        }).catch(() => {});
        throw error;
      }

      const answerText = typeof rawReply === "string" ? rawReply : rawReply.text;
      if (typeof answerText !== "string" || !answerText.trim()) {
        throw new ContentError("Side chat responder returned an empty answer.", 502);
      }
      const resolvedProvider = typeof rawReply === "object" && rawReply.provider ? rawReply.provider : provider;
      const resolvedModel = typeof rawReply === "object" && rawReply.model ? rawReply.model : model;

      const askedAt = now();
      const answeredAt = now();
      const userTurn: SideChatTurn = {
        id: deterministicUuid("side-user-turn", JSON.stringify([threadId, request.requestId])),
        requestId: request.requestId,
        role: "user",
        text: request.question,
        at: askedAt,
      };
      const assistantTurn: SideChatTurn = {
        id: deterministicUuid("side-assistant-turn", JSON.stringify([threadId, request.requestId])),
        requestId: request.requestId,
        role: "assistant",
        text: answerText,
        at: answeredAt,
      };

      const sideChat: SideChatRecord = existing
        ? {
            ...existing.sideChat,
            sessionId: input.sessionId,
            projectId: input.projectId,
            cwd: input.cwd,
            pinnedBaseCommit: snapshotCommit,
            provider: resolvedProvider,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            readOnlyVerified: true,
            turns: [...existing.sideChat.turns, userTurn, assistantTurn],
            updatedAt: answeredAt,
          }
        : {
            id: deterministicUuid("side-chat", threadId),
            threadId,
            sessionId: input.sessionId,
            projectId: input.projectId,
            cwd: input.cwd,
            pinnedBaseCommit: snapshotCommit,
            provider: resolvedProvider,
            ...(resolvedModel ? { model: resolvedModel } : {}),
            readOnlyVerified: true,
            turns: [userTurn, assistantTurn],
            createdAt: askedAt,
            updatedAt: answeredAt,
          };

      const nextStore: StoredSideChat = {
        version: 1,
        sideChat,
        askRequests: {
          ...(existing?.askRequests ?? {}),
          [request.requestId]: { digest, turnId: assistantTurn.id },
        },
        promoteRequests: existing?.promoteRequests ?? {},
      };
      this.save(nextStore);
      return {
        sideChat: structuredClone(sideChat),
        turn: structuredClone(assistantTurn),
      };
    });
  }

  promote(input: SideChatPromoteInput, promoter: SideChatPromoter): Promise<SideChatPromoteResult> {
    const threadId = assertValidThreadId(input.threadId);
    const parsed = sideChatPromoteRequestSchema.safeParse(input.request);
    if (!parsed.success) {
      throw new ContentError(parsed.error.issues[0]?.message ?? "Invalid side chat promote request.", 400);
    }
    const request = parsed.data;
    return threadQueue.enqueue(this.file(threadId), async () => {
      const store = this.load(threadId);
      if (!store) throw new ContentError("Side chat not found for thread.", 404);
      const digest = sha256(JSON.stringify({
        sideTurnId: request.sideTurnId,
        mode: request.mode,
        note: request.note ?? null,
      }));
      const prior = store.promoteRequests[request.requestId];
      if (prior) {
        if (prior.digest !== digest) {
          throw new ContentError("Conflicting side chat promote payload for requestId.", 409);
        }
        return {
          sideChat: structuredClone(store.sideChat),
          promoted: { mode: prior.mode, requestId: prior.requestId },
        };
      }

      const turn = store.sideChat.turns.find(item => item.id === request.sideTurnId);
      if (!turn) throw new ContentError("Side chat turn not found.", 404);

      const parts = [`[Side chat (${turn.role})]\n${turn.text}`];
      if (request.note) parts.push(request.note);
      const text = parts.join("\n\n");

      await promoter({
        threadId,
        sessionId: store.sideChat.sessionId,
        projectId: store.sideChat.projectId,
        sideChat: structuredClone(store.sideChat),
        turn: structuredClone(turn),
        mode: request.mode,
        requestId: request.requestId,
        ...(request.note ? { note: request.note } : {}),
        text,
      });

      const promotedAt = now();
      turn.promotedAt = promotedAt;
      turn.promotedRequestId = request.requestId;
      store.sideChat.updatedAt = promotedAt;
      store.promoteRequests[request.requestId] = {
        digest,
        mode: request.mode,
        requestId: request.requestId,
        sideTurnId: turn.id,
      };
      this.save(store);
      return {
        sideChat: structuredClone(store.sideChat),
        promoted: { mode: request.mode, requestId: request.requestId },
      };
    });
  }

  removeWorktree(threadId: string, cwd?: string): Promise<void> {
    const id = assertValidThreadId(threadId);
    return threadQueue.enqueue(this.file(id), async () => {
      if (!existsSync(this.worktreesDir)) return;
      const canonicalWorktreesRoot = await realpath(this.worktreesDir);
      const worktreePath = join(canonicalWorktreesRoot, id);
      const targetCwd = cwd ?? this.load(id)?.sideChat.cwd;
      const repoRoot = targetCwd ? await repositoryRoot(targetCwd).catch(() => undefined) : undefined;
      if (repoRoot) {
        await repoQueue.enqueue(repoRoot, async () => {
          await removeUnsafeOrStaleWorktree(canonicalWorktreesRoot, worktreePath, repoRoot);
          await git(repoRoot, ["update-ref", "--no-deref", "-d", sideRefName(id)]).catch(() => {});
        });
      } else {
        await removeUnsafeOrStaleWorktree(canonicalWorktreesRoot, worktreePath);
      }
    });
  }
}
