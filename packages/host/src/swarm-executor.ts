import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { chmod, readdir, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { CheckMetricScanner } from "./check-metrics.js";
import { LaunchHeldError, type HostLoadGate } from "./host-load.js";
import { canonicalOrResolved } from "./ipc.js";
import type { Manager } from "./manager.js";
import type { ProviderRegistry } from "./provider-registry.js";
import { createArtifactManifest, gitObjectIdSchema, pathCovered } from "./swarm-manifest.js";
import { resolveSwarmExecution, type SwarmRunService, type SwarmRunView, type SwarmServiceOptions } from "./swarm-service.js";
import type { SwarmKernelAction, SwarmTopologyEvent } from "./swarm-topology.js";
import {
  assertMemberReadOnly, assertTeamPath, ensureDefaultTeamRoot, ensureHostDirectory, teamCommand, teamGitArgs, teamOperationCommand, TeamError,
} from "./team-workspace.js";
import { unseal, writeSealed } from "./vault.js";

export type SwarmExecutorManager = Pick<Manager, "createSwarmSession" | "stopSwarmSession" | "state" | "events"> & {
  hostLoad?: Pick<HostLoadGate, "held">;
  freeSessionSlots?: () => Promise<number>;
};
export interface SwarmExecutorOptions {
  config: SwarmServiceOptions["config"];
  key: Buffer;
  swarms: Pick<SwarmRunService, "get" | "hostManagedIds" | "applyHostEvent" | "reconcileRestart" | "requeueAssignment" | "stop">;
  manager: SwarmExecutorManager;
  providers: ProviderRegistry;
  pollIntervalMs?: number;
  tickIntervalMs?: number;
}

type Dispatch = Extract<SwarmKernelAction, { kind: "dispatch" }>;
type Verify = Extract<SwarmKernelAction, { kind: "verify" }>;
type Join = Extract<SwarmKernelAction, { kind: "join" }>;
type Execution = NonNullable<SwarmRunView["execution"]>;
const oracleResultSchema = z.strictObject({
  resultCommit: gitObjectIdSchema,
  resultTree: gitObjectIdSchema,
  changedPaths: z.array(z.string()),
  oracleCommand: z.string(),
  environmentDigest: z.string(),
  exitCode: z.int(),
  oraclePassed: z.boolean(),
  durationMs: z.number().nonnegative(),
  metrics: z.record(z.string(), z.number()),
});
const ledgerSchema = z.record(z.string(), z.strictObject({
  sessionId: z.uuid(), cwd: z.string(), baseCommit: gitObjectIdSchema, laneId: z.string(), legIndex: z.int().nonnegative(),
  role: z.enum(["reader", "writer", "contestant", "relay-leg"]), allowedPaths: z.array(z.string()),
  parentManifestId: z.uuid().optional(), startedAt: z.number().optional(), reviewerId: z.uuid().optional(),
  authorModel: z.string().optional(), oracleResult: oracleResultSchema.optional(),
}));
type Ledger = z.infer<typeof ledgerSchema>;
type Binding = Ledger[string];
type Run = {
  id: string; directory: string; ledger: Ledger; abort: AbortController; jobs: Map<string, Promise<void>>;
  ready: Promise<void>; repo?: Promise<string>; attaching: Set<string>;
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const verdictSchema = z.strictObject({
  type: z.literal("swarm-review"),
  verdict: z.enum(["approved", "rejected"]),
  reviewedHead: gitObjectIdSchema,
  nonce: z.string().regex(/^[a-f0-9]{32}$/),
});
const invalid = () => new TeamError(409, "swarm-workspace-invalid", "The host cannot confirm the assigned Git snapshot.");
const live = (status: string) => status === "starting" || status === "running";
const transient = (error: unknown) => !(error instanceof TeamError) || error.status >= 500;
const retryable = (error: unknown) =>
  (error instanceof TeamError && (error.code === "halted" || error.code === "fuse-open"))
  || error instanceof LaunchHeldError
  || (error instanceof Error && (error as { code?: unknown }).code === "session-limit");
const minimalGitConfig = (sha256: boolean) => sha256
  ? "[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = false\n[extensions]\n\tobjectformat = sha256\n"
  : "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = false\n";

const MAX_GIT_STREAM_BYTES = 8 * 1024 * 1024;
const GIT_LITERAL_ENV = { GIT_LITERAL_PATHSPECS: "1" };

async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const result = await teamCommand({ command: "git", args: teamGitArgs(cwd, args) }, cwd, signal, 300_000, undefined, undefined, GIT_LITERAL_ENV);
  if (result.exitCode !== 0 || result.interrupted || result.truncated || result.stdout.includes("\uFFFD")) throw invalid();
  return args.includes("-z") ? result.stdout : result.stdout.trim();
}

async function gitStream(cwd: string, args: string[], signal?: AbortSignal) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let overflow = false;
  const result = await teamCommand({ command: "git", args: teamGitArgs(cwd, args) }, cwd, signal, 300_000, undefined, undefined, GIT_LITERAL_ENV, undefined, (chunk, stream) => {
    if (stream !== "stdout" || overflow) return;
    bytes += chunk.length;
    if (bytes > MAX_GIT_STREAM_BYTES) {
      overflow = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  });
  if (result.exitCode !== 0 || result.interrupted || overflow) throw invalid();
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.includes("\uFFFD")) throw invalid();
  return text;
}

async function readOnly(cwd: string, lock: boolean) {
  const stat = lstatSync(cwd);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
  if (!lock) await chmod(cwd, 0o700);
  for (const entry of await readdir(cwd, { withFileTypes: true })) {
    const path = join(cwd, entry.name);
    if (entry.isDirectory()) await readOnly(path, lock);
    else if (entry.isFile()) {
      const mode = lstatSync(path).mode;
      await chmod(path, lock ? mode & 0o555 : mode | 0o200);
    }
  }
  if (lock) await chmod(cwd, 0o500);
}

async function sanitizeLaneGitDir(cwd: string, sha256: boolean, signal?: AbortSignal) {
  const dotGit = join(cwd, ".git");
  const stat = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) throw invalid();
  for (const forbidden of ["commondir", "gitdir", "config.worktree", "worktrees", "modules", "grafts"]) {
    if (lstatSync(join(dotGit, forbidden), { throwIfNoEntry: false })) throw invalid();
  }
  for (const name of ["HEAD", "config", "objects", "refs", "index", "info"]) {
    const entry = lstatSync(join(dotGit, name), { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw invalid();
  }
  if (lstatSync(join(dotGit, "objects", "info", "alternates"), { throwIfNoEntry: false })
      || lstatSync(join(dotGit, "objects", "info", "http-alternates"), { throwIfNoEntry: false })) throw invalid();
  await rm(join(dotGit, "hooks"), { recursive: true, force: true });
  await rm(join(dotGit, "info", "attributes"), { recursive: true, force: true });
  await rm(join(dotGit, "info", "grafts"), { recursive: true, force: true });
  writeFileSync(join(dotGit, "config"), minimalGitConfig(sha256), { mode: 0o600 });
  const expected = realpathSync(dotGit);
  if (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"], signal) !== expected) throw invalid();
  if (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal) !== expected) throw invalid();
}

function reviewApproved(manager: SwarmExecutorManager, id: string, head: string, nonce: string): boolean {
  let cursor = 0;
  let approved = false;
  let invalidVerdict = false;
  function inspect(line: string) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let row: unknown;
    try { row = JSON.parse(trimmed); } catch { return; }
    if (!row || typeof row !== "object" || (row as { type?: unknown }).type !== "swarm-review") return;
    const parsed = verdictSchema.safeParse(row);
    if (!parsed.success || parsed.data.verdict !== "approved" || parsed.data.reviewedHead !== head || parsed.data.nonce !== nonce) {
      invalidVerdict = true;
      return;
    }
    approved = true;
  }
  for (;;) {
    const page = manager.events(id, cursor, 200, new Set(["message"]));
    for (const { type, data } of page.events) {
      if (type !== "message" || data.role !== "assistant" || data.toolName || typeof data.text !== "string") continue;
      for (const line of data.text.split("\n")) inspect(line);
      if (invalidVerdict) return false;
    }
    if (!page.more) break;
    if (page.cursor <= cursor) return false;
    cursor = page.cursor;
  }
  return approved && !invalidVerdict;
}

export class SwarmExecutor {
  private readonly root: string;
  private readonly runs = new Map<string, Run>();
  private readonly draining = new Map<string, Promise<void>>();
  private readonly unlaunched = new Set<string>();
  private readonly retryBackoff = new Map<string, { until: number; delayMs: number }>();
  private runningOracles = 0;
  private timer?: NodeJS.Timeout;
  private starting?: Promise<void>;
  private ticking?: Promise<void>;
  private closed = false;

  constructor(private readonly options: SwarmExecutorOptions) {
    const { stateDir, teams } = options.config;
    this.root = join(canonicalOrResolved(teams?.workspaceDir ?? stateDir), teams?.workspaceDir ? "swarms" : "swarm-workspaces");
  }

  pendingSlots() { return this.unlaunched.size; }

  private file(id: string) { return join(this.options.config.stateDir, "swarms", `${id}.exec.sealed`); }
  private bundlePath(id: string) { return join(this.options.config.stateDir, "swarms", `${id}.bundle`); }
  private persist(run: Run) { writeSealed(this.file(run.id), this.options.key, `swarm-exec:${run.id}`, run.ledger); }

  private readLedger(id: string): Ledger | undefined {
    const file = this.file(z.uuid().parse(id));
    if (!existsSync(file)) return undefined;
    return ledgerSchema.parse(unseal(this.options.key, `swarm-exec:${id}`, readFileSync(file, "utf8")));
  }

  private open(id: string) {
    const existing = this.runs.get(id);
    if (existing) return existing;
    const ledger = this.readLedger(id) ?? {};
    const run: Run = {
      id, directory: join(this.root, id), ledger, abort: new AbortController(), jobs: new Map(),
      ready: this.draining.get(id) ?? Promise.resolve(), attaching: new Set(),
    };
    this.runs.set(id, run);
    return run;
  }

  private clearRunBackoff(runId: string) {
    const prefix = runId + ":";
    for (const key of this.retryBackoff.keys()) if (key.startsWith(prefix)) this.retryBackoff.delete(key);
  }

  private noteBackoff(backoffKey: string) {
    const base = Math.min(1000, this.options.tickIntervalMs ?? 2000);
    const prev = this.retryBackoff.get(backoffKey);
    const delayMs = Math.min(30_000, prev ? prev.delayMs * 2 : base);
    this.retryBackoff.set(backoffKey, { until: Date.now() + delayMs, delayMs });
  }

  private async waitBackoff(backoffKey: string, signal: AbortSignal) {
    const entry = this.retryBackoff.get(backoffKey);
    if (!entry) return;
    const wait = entry.until - Date.now();
    if (wait > 0) await delay(wait, undefined, { signal });
  }

  private async stopSession(id: string) {
    const { manager } = this.options;
    const initial = await manager.state(id).catch(() => undefined);
    if (!initial || !live(initial.status)) return;
    let state = await manager.stopSwarmSession(id, randomUUID());
    const deadline = Date.now() + 10_000;
    while (live(state.status)) {
      if (Date.now() >= deadline) throw invalid();
      await delay(Math.min(150, this.options.pollIntervalMs ?? 500));
      state = await manager.state(id);
    }
  }

  private async cloneIsolated(repo: string, root: string, cwd: string, commit: string, signal?: AbortSignal) {
    assertTeamPath(root, cwd);
    ensureHostDirectory(root, dirname(cwd), 0o700);
    if (existsSync(cwd)) {
      await readOnly(cwd, false).catch(() => {});
      await rm(cwd, { recursive: true, force: true });
    }
    ensureHostDirectory(root, cwd, 0o700);
    await git(cwd, ["init", "-q", "--object-format=" + (commit.length === 64 ? "sha256" : "sha1")], signal);
    await git(cwd, ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", repo, commit], signal);
    await git(cwd, ["checkout", "-q", "--detach", "--force", "FETCH_HEAD"], signal);
  }

  private async integrateTasks(repo: string, root: string, cwd: string, view: SwarmRunView, targetLaneIds: readonly string[], signal?: AbortSignal) {
    const { baseCommit, plan, promoted } = view.topology;
    if (plan.kind !== "parallel-dag") throw invalid();
    await this.cloneIsolated(repo, root, cwd, baseCommit, signal);
    try {
      const seen = new Set<string>();
      const integrate = async (id: string): Promise<void> => {
        if (seen.has(id)) return;
        seen.add(id);
        const task = plan.tasks.find(t => t.laneId === id);
        if (!task) throw invalid();
        for (const dependency of [...task.dependsOn].sort()) await integrate(dependency);
        if (task.role !== "writer") return;
        const assignmentId = `${view.id.length}:${view.id}:${id}:0`;
        const manifest = promoted.find(m => m.assignmentId === assignmentId);
        if (!manifest) throw invalid();
        if (!manifest.changedPaths.length) return;
        await git(cwd, ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", repo, manifest.resultCommit], signal);
        const toRemove: string[] = [];
        const toCheckout: string[] = [];
        for (let offset = 0; offset < manifest.changedPaths.length; offset += 100) {
          const chunk = manifest.changedPaths.slice(offset, offset + 100);
          const listed = await gitStream(cwd, ["ls-tree", "-r", "-z", "--name-only", manifest.resultCommit, "--", ...chunk], signal);
          const present = new Set(listed.split("\0").filter(Boolean));
          for (const filePath of chunk) {
            if (present.has(filePath)) toCheckout.push(filePath);
            else toRemove.push(filePath);
          }
        }
        for (let offset = 0; offset < toRemove.length; offset += 100) {
          await git(cwd, ["rm", "-q", "-f", "-r", "--ignore-unmatch", "--", ...toRemove.slice(offset, offset + 100)], signal);
        }
        for (let offset = 0; offset < toCheckout.length; offset += 100) {
          await git(cwd, ["checkout", "-q", manifest.resultCommit, "--", ...toCheckout.slice(offset, offset + 100)], signal);
        }
        if (await gitStream(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"], signal)) {
          await git(cwd, ["commit", "-q", "-m", `Swarm join ${id}`], signal);
        }
      };
      for (const id of [...targetLaneIds].sort()) await integrate(id);
      const joined = gitObjectIdSchema.parse(await git(cwd, ["rev-parse", "HEAD"], signal));
      await git(repo, ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", cwd, `HEAD:refs/swarm/joins/${joined}`], signal);
      return joined;
    } finally {
      await readOnly(cwd, false).catch(() => {});
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async exportPromotedBundle(id: string, view: SwarmRunView): Promise<boolean> {
    const bundle = this.bundlePath(id);
    if (existsSync(bundle)) return true;
    const directory = join(this.root, z.uuid().parse(id));
    const repo = join(directory, "verify.git");
    if (!existsSync(repo)) return false;
    const { baseCommit, plan, promoted, status } = view.topology;
    const refs = new Set<string>(["refs/swarm/base"]);
    const commits = new Map<string, string>();
    for (const manifest of promoted) {
      const ref = "refs/swarm/promoted/" + manifest.manifestId;
      await git(repo, ["update-ref", ref, manifest.resultCommit]);
      refs.add(ref);
      commits.set(ref, manifest.resultCommit);
    }
    if (plan.kind === "parallel-dag") {
      if (status === "complete") {
        const finalCwd = join(directory, "joins", "final");
        const integrated = await this.integrateTasks(repo, directory, finalCwd, view, plan.tasks.map(t => t.laneId));
        await git(repo, ["update-ref", "refs/swarm/winner", integrated]);
        refs.add("refs/swarm/winner");
        commits.set("refs/swarm/winner", integrated);
      }
    } else if (promoted.length > 0) {
      const winner = promoted.at(-1)!.resultCommit;
      await git(repo, ["update-ref", "refs/swarm/winner", winner]);
      refs.add("refs/swarm/winner");
      commits.set("refs/swarm/winner", winner);
    }
    const deltaRefs = [...commits.entries()].filter(([, commit]) => commit !== baseCommit).map(([ref]) => ref);
    if (!deltaRefs.length) return true;
    const tmp = `${bundle}.${randomUUID()}.tmp`;
    try {
      await git(repo, ["bundle", "create", "-q", tmp, "^refs/swarm/base", ...deltaRefs]);
      renameSync(tmp, bundle);
      return true;
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
      return false;
    }
  }

  private retire(id: string, terminal: boolean, view?: SwarmRunView): Promise<void> {
    const run = this.runs.get(id);
    this.runs.delete(id);
    run?.abort.abort();
    const attaching = new Set(run?.attaching ?? []);
    const prior = this.draining.get(id);
    const done = Promise.allSettled([prior, ...(run?.jobs.values() ?? [])]).then(async () => {
      const sessions = new Set<string>();
      if (!this.closed) {
        let ledger = run?.ledger;
        if (!ledger) {
          try { ledger = this.readLedger(id); } catch {}
        }
        for (const binding of Object.values(ledger ?? {})) {
          sessions.add(binding.sessionId);
          if (binding.reviewerId) sessions.add(binding.reviewerId);
        }
        for (const sessionId of attaching) sessions.add(sessionId);
      }
      let allStopped = true;
      if (sessions.size > 0) {
        const results = await Promise.allSettled([...sessions].map(sessionId => this.stopSession(sessionId)));
        allStopped = results.every(result => result.status === "fulfilled");
      }
      if (!terminal) return;
      this.clearRunBackoff(id);
      let finalView = view;
      if (!finalView) {
        try { finalView = this.options.swarms.get(id); } catch {}
      }
      if (finalView && finalView.topology.promoted.length > 0) {
        const exported = await this.exportPromotedBundle(id, finalView).catch(() => false);
        if (!exported) return;
      }
      if (existsSync(this.root)) {
        const directory = join(this.root, z.uuid().parse(id));
        assertTeamPath(this.root, directory);
        if (existsSync(directory) && (existsSync(this.file(id)) || existsSync(join(directory, "verify.git")))) {
          await readOnly(directory, false).catch(() => {});
          await rm(directory, { recursive: true, force: true });
        }
      }
      if (allStopped && existsSync(this.file(id))) await rm(this.file(id), { force: true }).catch(() => {});
    }).finally(() => { if (this.draining.get(id) === done) this.draining.delete(id); });
    this.draining.set(id, done);
    void done.catch(() => {});
    return done;
  }

  private async repository(run: Run, view: SwarmRunView) {
    const { project } = resolveSwarmExecution(view, this.options.config, this.options.providers);
    const source = realpathSync(project.path);
    if (this.root === source || this.root.startsWith(source + sep) || source.startsWith(this.root + sep)) throw invalid();
    const anchor = dirname(this.root);
    if (!existsSync(anchor)) ensureDefaultTeamRoot(anchor, true);
    if (!existsSync(this.file(run.id))) {
      if (existsSync(run.directory)) throw invalid();
      this.persist(run);
    }
    ensureHostDirectory(anchor, run.directory, 0o700);
    const repo = ensureHostDirectory(run.directory, join(run.directory, "verify.git"), 0o700);
    const { baseCommit } = view.topology;
    const { signal } = run.abort;
    if (!existsSync(join(repo, "HEAD"))) {
      await git(repo, ["init", "-q", "--bare", "--object-format=" + (baseCommit.length === 64 ? "sha256" : "sha1")], signal);
      await git(repo, ["config", "uploadpack.allowReachableSHA1InWant", "true"], signal);
    }
    if (!existsSync(join(repo, "refs", "swarm", "base"))) {
      await git(repo, ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", source, `${baseCommit}:refs/swarm/base`], signal);
    }
    if (await git(repo, ["rev-parse", "refs/swarm/base^{commit}"], signal) !== baseCommit) throw invalid();
    return repo;
  }

  private async checkout<T>(run: Run, cwd: string, commit: string, task: () => Promise<T>, attached = false) {
    const repo = await run.repo!;
    const { signal } = run.abort;
    signal.throwIfAborted();
    if (!attached) await this.cloneIsolated(repo, run.directory, cwd, commit, signal);
    try {
      return await task();
    } finally {
      if (!(this.closed && dirname(cwd) === join(run.directory, "lanes"))) {
        await readOnly(cwd, false).catch(() => {});
        await rm(cwd, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private async session(
    run: Run, view: SwarmRunView, id: string, cwd: string, profile: Execution | NonNullable<Execution["reviewer"]>,
    timeout: number, prompt?: string, startedAt = Date.now(), onCreated?: (model?: string) => void,
  ) {
    const { manager } = this.options;
    const { signal } = run.abort;
    signal.throwIfAborted();
    run.attaching.delete(id);
    let launched = prompt === undefined;
    try {
      if (prompt !== undefined) {
        const resolved = resolveSwarmExecution(view, this.options.config, this.options.providers);
        const expectedModel = "laneTimeoutMs" in profile ? resolved.authorModel : resolved.reviewerModel;
        const role = "laneTimeoutMs" in profile ? "lane" : "reviewer";
        const created = await manager.createSwarmSession({
          requestId: id, provider: profile.provider, projectId: view.projectId, title: view.title, prompt, protocol: profile.protocol,
        }, cwd, run.directory, { runId: view.id, role });
        launched = true;
        onCreated?.(created.model);
        const { providers } = this.options;
        if (created.id !== id || created.provider !== profile.provider || created.cwd !== cwd ||
            (profile.model !== undefined && created.model !== profile.model) ||
            (expectedModel !== undefined && created.model !== expectedModel) ||
            (view.topology.expected.requireCrossFamilyReview !== false &&
              providers.familyOf(created) !== providers.familyOf({ provider: profile.provider, model: expectedModel }))) throw invalid();
      }
      for (;;) {
        signal.throwIfAborted();
        const state = await manager.state(id);
        if (state.status === "exited" && state.exitCode === 0 && !state.outputTailIncomplete) return;
        const remaining = startedAt + timeout - Date.now();
        if (remaining <= 0) throw invalid();
        if (!live(state.status)) throw invalid();
        await delay(Math.min(this.options.pollIntervalMs ?? 500, remaining), undefined, { signal });
      }
    } catch (error) {
      if (launched && !(this.closed && "laneTimeoutMs" in profile)) await this.stopSession(id).catch(() => {});
      throw error;
    }
  }

  private async dispatch(run: Run, view: SwarmRunView, action: Dispatch, slotKey: string, backoffKey: string, previous?: Binding): Promise<SwarmTopologyEvent> {
    const { assignmentId, baseCommit, role, laneId, legIndex, allowedPaths, parentManifestId, targetScore } = action;
    const { signal } = run.abort;
    const execution = view.execution!;
    const cwd = join(run.directory, "lanes", hash(assignmentId));
    if (previous && previous.cwd !== cwd) throw invalid();
    if (!previous) {
      await this.waitBackoff(backoffKey, signal);
      const hold = this.options.manager.hostLoad?.held();
      if (hold) throw new LaunchHeldError(hold);
    }
    return this.checkout<SwarmTopologyEvent>(run, cwd, baseCommit, async () => {
      const binding: Binding = previous ?? {
        sessionId: randomUUID(), cwd, baseCommit, role, laneId, legIndex, allowedPaths: [...allowedPaths], parentManifestId, startedAt: Date.now(),
      };
      const { metric, direction } = view.topology.objective;
      const prompt = [
        execution.prompt, `Objective: ${direction} ${metric}`,
        JSON.stringify({ laneId, role, legIndex, allowedPaths, targetScore }),
        role === "reader" ? "Read only. Leave HEAD and all files unchanged." : "Change only your allowed paths. Leave the oracle files unchanged.",
      ].join("\n");
      if (!previous) {
        run.ledger[assignmentId] = binding;
        this.persist(run);
      }
      let created = Boolean(previous);
      try {
        await this.session(run, view, binding.sessionId, cwd, execution, execution.laneTimeoutMs, previous ? undefined : prompt, binding.startedAt, model => {
          created = true;
          this.unlaunched.delete(slotKey);
          this.retryBackoff.delete(backoffKey);
          if (model !== undefined) {
            binding.authorModel = model;
            this.persist(run);
          }
        });
      } catch (error) {
        if (!created && retryable(error)) {
          delete run.ledger[assignmentId];
          this.persist(run);
        }
        throw error;
      }
      const repo = await run.repo!;
      assertTeamPath(run.directory, cwd);
      await sanitizeLaneGitDir(cwd, baseCommit.length === 64, signal);
      if (role === "reader") {
        await assertMemberReadOnly(cwd, baseCommit, undefined, signal);
        const resultTree = await git(repo, ["rev-parse", baseCommit + "^{tree}"], signal);
        return { kind: "result", assignmentId, resultCommit: baseCommit, resultTree };
      }
      if (await gitStream(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"], signal)) {
        await git(cwd, ["add", "-A"], signal);
        await git(cwd, ["commit", "-q", "-m", `Swarm lane ${laneId}`], signal);
      }
      const resultCommit = gitObjectIdSchema.parse(await git(cwd, ["rev-parse", "HEAD"], signal));
      const ref = "refs/swarm/results/" + hash(assignmentId);
      await git(repo, ["fetch", "-q", "--no-tags", "--no-recurse-submodules", "--", cwd, `HEAD:${ref}`], signal);
      if (await git(repo, ["rev-parse", "--verify", `${ref}^{commit}`], signal) !== resultCommit) throw invalid();
      await git(repo, ["merge-base", "--is-ancestor", baseCommit, resultCommit], signal);
      const resultTree = await git(repo, ["rev-parse", resultCommit + "^{tree}"], signal);
      return { kind: "result", assignmentId, resultCommit, resultTree };
    }, !!previous);
  }

  private async review(run: Run, view: SwarmRunView, lane: Binding, action: Verify, slotKey: string, backoffKey: string) {
    const reviewer = view.execution?.reviewer;
    if (!reviewer) return;
    const resolved = resolveSwarmExecution(view, this.options.config, this.options.providers);
    const family = this.options.providers.familyOf({ provider: reviewer.provider, model: resolved.reviewerModel });
    if (!family) return;
    const { signal } = run.abort;
    await this.waitBackoff(backoffKey, signal);
    const hold = this.options.manager.hostLoad?.held();
    if (hold) throw new LaunchHeldError(hold);
    if (this.options.manager.freeSessionSlots && await this.options.manager.freeSessionSlots() <= 0)
      throw Object.assign(new Error("The configured session limit has been reached"), { code: "session-limit" });
    const { resultCommit, assignmentId } = action;
    const nonce = randomBytes(16).toString("hex");
    const cwd = join(run.directory, "verify", hash("review:" + assignmentId));
    const prompt = [
      `Independently review the changes from ${lane.baseCommit} to ${resultCommit}. Do not modify the checkout.`,
      `Objective: ${view.topology.objective.direction} ${view.topology.objective.metric}. Check correctness and scope.`,
      `Emit one assistant message containing a single JSON line with keys type="swarm-review", verdict="approved" or "rejected", reviewedHead="${resultCommit}", and nonce="${nonce}".`,
    ].join("\n");
    return this.checkout<string | undefined>(run, cwd, resultCommit, async () => {
      const id = lane.reviewerId = randomUUID();
      this.persist(run);
      try {
        await readOnly(cwd, true);
        await this.session(run, view, id, cwd, reviewer, reviewer.timeoutMs, prompt, Date.now(), () => {
          this.unlaunched.delete(slotKey);
          this.retryBackoff.delete(backoffKey);
        });
        await assertMemberReadOnly(cwd, resultCommit, undefined, signal);
        if (reviewApproved(this.options.manager, id, resultCommit, nonce)) return family;
      } finally {
        await readOnly(cwd, false).catch(() => {});
        delete lane.reviewerId;
        this.persist(run);
      }
    });
  }

  private async verify(run: Run, view: SwarmRunView, action: Verify, slotKey: string, backoffKey: string): Promise<SwarmTopologyEvent> {
    const { assignmentId, resultCommit, resultTree } = action;
    const { expected } = view.topology;
    const { signal } = run.abort;
    const lane = run.ledger[assignmentId];
    if (!lane) throw invalid();
    const { baseCommit: sourceCommit, legIndex, allowedPaths, parentManifestId } = lane;
    const { execution, check, prefix, authorFamily, authorModel } = resolveSwarmExecution(view, this.options.config, this.options.providers);
    let cached = lane.oracleResult && lane.oracleResult.resultCommit === resultCommit && lane.oracleResult.resultTree === resultTree
      && lane.oracleResult.oracleCommand === action.oracleCommand && lane.oracleResult.environmentDigest === expected.expectedEnvironmentDigest
      ? lane.oracleResult : undefined;
    if (!cached) {
      await this.waitBackoff(backoffKey, signal);
      const hold = this.options.manager.hostLoad?.held();
      if (hold) throw new LaunchHeldError(hold);
      const oracleLimit = Math.max(1, Math.min(4, this.options.config.maxSessions));
      if (this.runningOracles >= oracleLimit)
        throw Object.assign(new Error("Oracle verification concurrency limit reached"), { code: "session-limit" });
      this.runningOracles++;
      const cwd = join(run.directory, "verify", hash(assignmentId));
      try {
        cached = await this.checkout(run, cwd, resultCommit, async () => {
          if (await git(cwd, ["rev-parse", "HEAD^{tree}"], signal) !== resultTree) throw invalid();
          for (const { path, blob, mode } of expected.expectedPins) {
            const entry = await git(cwd, ["ls-tree", "-z", resultCommit, "--", path], signal);
            if (entry !== `${mode} blob ${blob}\t${path}\0` || await git(cwd, ["hash-object", "--no-filters", "--", path], signal) !== blob)
              throw invalid();
          }
          const diff = await gitStream(cwd, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", sourceCommit, resultCommit, "--"], signal);
          const changedPaths = [...new Set(diff.split("\0").filter(Boolean))].sort();
          const pins = expected.expectedPins.map(pin => pin.path);
          if (lane.role === "reader" && (sourceCommit !== resultCommit || changedPaths.length)) throw invalid();
          if (changedPaths.some(path => !pathCovered(path, allowedPaths) || pathCovered(path, pins) ||
              pins.some(pin => pin.startsWith(path + "/")))) throw invalid();
          const scanner = new CheckMetricScanner();
          const start = Date.now();
          const result = await teamOperationCommand(check, cwd, signal, execution.oracleTimeoutMs, prefix, undefined, scanner.push.bind(scanner));
          signal.throwIfAborted();
          const durationMs = Math.max(0, Date.now() - start);
          const metrics: Record<string, number> = {};
          for (const metric of scanner.finish().metrics)
            if (metric.state === "value" && metric.value !== undefined) metrics[metric.name] = metric.value;
          const oraclePassed = result.exitCode === 0 && !result.interrupted && !result.leftover;
          const exitCode = typeof result.exitCode === "number" ? result.exitCode : -1;
          return {
            resultCommit, resultTree, changedPaths, oracleCommand: action.oracleCommand,
            environmentDigest: expected.expectedEnvironmentDigest, exitCode, oraclePassed, durationMs, metrics,
          };
        });
      } finally {
        this.runningOracles--;
      }
      lane.oracleResult = cached;
      this.persist(run);
    }
    let reviewer: string | undefined;
    if (cached.oraclePassed && expected.requireCrossFamilyReview !== false) {
      try { reviewer = await this.review(run, view, lane, action, slotKey, backoffKey); }
      catch (error) { if (signal.aborted || retryable(error)) throw error; }
    }
    signal.throwIfAborted();
    const reviewStatus = !cached.oraclePassed || expected.requireCrossFamilyReview === false ? "skipped" : reviewer ? "passed" : "failed";
    const passed = cached.oraclePassed && (expected.requireCrossFamilyReview === false || !!reviewer);
    const at = new Date().toISOString();
    const manifest = createArtifactManifest({
      version: 1, runId: run.id, assignmentId, manifestId: randomUUID(), createdAt: at, sourceCommit, resultCommit, resultTree,
      parentManifestId, legIndex, allowedPaths, changedPaths: cached.changedPaths, authorityDigest: view.authorityDigest,
      oracle: { command: action.oracleCommand, pinnedFiles: expected.expectedPins, environmentDigest: expected.expectedEnvironmentDigest },
      verification: { status: passed ? "passed" : "failed", exitCode: cached.exitCode, reviewStatus,
        receiptId: randomUUID(), metrics: cached.metrics, verifiedAt: at, durationMs: cached.durationMs },
      provenance: { authorProvider: execution.provider, authorFamily,
        authorModel: lane.authorModel ?? authorModel ?? "unknown",
        reviewerFamilies: reviewer ? [reviewer] : [], ...(reviewer && { reviewedHead: resultCommit }) },
    });
    return { kind: "verified", assignmentId, manifest };
  }

  private async join(run: Run, view: SwarmRunView, action: Join): Promise<SwarmTopologyEvent> {
    const repo = await run.repo!;
    const laneIds = [...action.laneIds].sort();
    const cwd = join(run.directory, "joins", hash(JSON.stringify(laneIds)));
    const joined = await this.integrateTasks(repo, run.directory, cwd, view, laneIds, run.abort.signal);
    return { kind: "joined", laneIds, baseCommit: joined };
  }

  private async deliverEvent(run: Run, event: SwarmTopologyEvent) {
    const { swarms } = this.options;
    const { signal } = run.abort;
    const requestId = randomUUID();
    const delays = [100, 250];
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted || this.closed) return;
      try {
        await swarms.applyHostEvent(run.id, { requestId, event });
        return;
      } catch (error) {
        if (signal.aborted || this.closed) return;
        if (!transient(error)) {
          await swarms.stop(run.id, randomUUID()).catch(() => {});
          return;
        }
        if (attempt >= delays.length) return;
        await delay(delays[attempt], undefined, { signal }).catch(() => {});
      }
    }
  }

  private schedule(run: Run, view: SwarmRunView, action: Dispatch | Verify | Join, previous?: Binding) {
    const key = action.kind === "join" ? JSON.stringify([...action.laneIds].sort()) : action.kind + ":" + action.assignmentId;
    if (run.jobs.has(key)) return;
    const { swarms } = this.options;
    const { signal } = run.abort;
    const slotKey = action.kind === "dispatch" && !previous
      ? `lane:${run.id}:${action.assignmentId}`
      : action.kind === "verify" && view.topology.expected.requireCrossFamilyReview !== false
        ? `review:${run.id}:${action.assignmentId}` : "";
    const backoffKey = action.kind === "join" ? "" : `${run.id}:${action.kind}:${action.assignmentId}`;
    if (slotKey) this.unlaunched.add(slotKey);
    const execute = async () => {
      await run.ready;
      signal.throwIfAborted();
      run.repo ??= this.repository(run, view);
      await run.repo;
      if (action.kind === "join") return this.join(run, view, action);
      if (action.kind === "verify") return this.verify(run, view, action, slotKey, backoffKey);
      return this.dispatch(run, view, action, slotKey, backoffKey, previous);
    };
    const job = (async () => {
      try {
        let event: SwarmTopologyEvent | undefined;
        try {
          event = await execute();
        } catch (error) {
          if (slotKey) this.unlaunched.delete(slotKey);
          if (signal.aborted) return;
          if (action.kind !== "join" && retryable(error)) {
            if (backoffKey) this.noteBackoff(backoffKey);
            await swarms.requeueAssignment(run.id, randomUUID(), action.assignmentId).catch(() => {});
            return;
          }
          if (action.kind === "join") {
            await swarms.stop(run.id, randomUUID()).catch(() => {});
            return;
          }
          await this.deliverEvent(run, { kind: "failed", assignmentId: action.assignmentId });
          return;
        }
        if (slotKey) this.unlaunched.delete(slotKey);
        if (!signal.aborted && event) await this.deliverEvent(run, event);
      } finally {
        if (slotKey) this.unlaunched.delete(slotKey);
        run.jobs.delete(key);
      }
    })();
    run.jobs.set(key, job);
    void job.catch(() => {});
  }

  handleActions(runId: string, view: SwarmRunView, actions: SwarmKernelAction[]) {
    if (this.closed || view.id !== runId || !view.execution) return;
    const { status } = view.topology;
    if (status !== "active") void this.retire(runId, status !== "paused", view);
    else {
      try {
        for (const action of actions) {
          if (action.kind === "dispatch" || action.kind === "verify" || action.kind === "join")
            this.schedule(this.open(runId), view, action);
        }
      } catch {
        void this.options.swarms.stop(runId, randomUUID()).catch(() => {});
      }
    }
    this.refreshTimer();
  }

  private async restore(id: string) {
    const { manager, swarms } = this.options;
    const run = this.open(id);
    const view = swarms.get(id);
    const running: string[] = [];
    for (const [assignmentId, binding] of Object.entries(run.ledger)) {
      const lane = view.topology.lanes.find(l => l.laneId === binding.laneId && l.legIndex === binding.legIndex);
      if (binding.reviewerId) {
        await this.stopSession(binding.reviewerId);
        delete binding.reviewerId;
        this.persist(run);
      }
      if (lane?.phase !== "running" && lane?.phase !== "reserved") continue;
      run.attaching.add(binding.sessionId);
      const state = await manager.state(binding.sessionId);
      if (run.abort.signal.aborted) return;
      const completedDuringRestart = state.status === "exited" && state.exitCode === 0 && !state.outputTailIncomplete;
      if ((live(state.status) || completedDuringRestart) && existsSync(binding.cwd) && lane.phase === "running" && view.topology.status === "active")
        running.push(assignmentId);
      else {
        run.attaching.delete(binding.sessionId);
        if (live(state.status)) await this.stopSession(binding.sessionId);
      }
    }
    if (run.abort.signal.aborted) return;
    const result = await swarms.reconcileRestart(id, { requestId: randomUUID(), running, verifying: [] });
    if (run.abort.signal.aborted || this.closed) return;
    this.handleActions(id, result.view, result.actions);
    if (result.view.topology.status === "active") for (const assignmentId of running) {
      const binding = run.ledger[assignmentId];
      this.schedule(run, result.view, { ...binding, kind: "dispatch", assignmentId, cleanWorkspace: true }, binding);
    }
  }

  async recover() {
    const { swarms, config } = this.options;
    if (this.closed) return;
    const candidates = new Set<string>();
    try {
      for (const entry of readdirSync(this.root)) if (z.uuid().safeParse(entry).success) candidates.add(entry);
    } catch {}
    try {
      for (const entry of readdirSync(join(config.stateDir, "swarms"))) {
        if (!entry.endsWith(".exec.sealed")) continue;
        const id = entry.slice(0, -12);
        if (z.uuid().safeParse(id).success) candidates.add(id);
      }
    } catch {}
    for (const id of candidates) {
      if (this.closed) break;
      try {
        const view = swarms.get(id);
        if (view.execution && (view.topology.status === "stopped" || view.topology.status === "complete"))
          await this.retire(id, true, view);
      } catch {}
    }
    for (const id of swarms.hostManagedIds()) {
      if (this.closed) break;
      try { await this.restore(id); }
      catch (error) { if (!this.closed && !transient(error)) await swarms.stop(id, randomUUID()).catch(() => {}); }
    }
    this.refreshTimer();
  }

  start() {
    return this.starting ??= this.recover();
  }

  private refreshTimer() {
    const { swarms } = this.options;
    if (this.closed || !swarms.hostManagedIds().length) {
      clearInterval(this.timer);
      this.timer = undefined;
    } else if (!this.timer) {
      this.timer = setInterval(() => {
        this.ticking ??= this.tick().finally(() => { this.ticking = undefined; });
      }, this.options.tickIntervalMs ?? 2000).unref();
    }
  }

  private async reconcileOrphans(id: string, view: SwarmRunView) {
    if (view.topology.status !== "active" || this.draining.has(id)) return;
    const { manager, swarms } = this.options;
    const run = this.open(id);
    for (const lane of view.topology.lanes) {
      const assignmentId = `${view.id.length}:${view.id}:${lane.laneId}:${lane.legIndex}`;
      if (lane.phase === "running" && !run.jobs.has("dispatch:" + assignmentId)) {
        const binding = run.ledger[assignmentId];
        if (binding && existsSync(binding.cwd)) {
          const state = await manager.state(binding.sessionId).catch(() => undefined);
          if (state && (live(state.status) || (state.status === "exited" && state.exitCode === 0 && !state.outputTailIncomplete))) {
            this.schedule(run, view, { ...binding, kind: "dispatch", assignmentId, cleanWorkspace: true }, binding);
            continue;
          }
        }
        await swarms.requeueAssignment(id, randomUUID(), assignmentId);
      } else if (lane.phase === "verifying" && !run.jobs.has("verify:" + assignmentId)) {
        await swarms.requeueAssignment(id, randomUUID(), assignmentId);
      } else if (lane.phase === "joining" && view.topology.plan.kind === "parallel-dag") {
        const task = view.topology.plan.tasks.find(t => t.laneId === lane.laneId);
        if (task) {
          const joinKey = JSON.stringify([...task.dependsOn].sort());
          if (!run.jobs.has(joinKey)) await swarms.requeueAssignment(id, randomUUID(), assignmentId);
        }
      }
    }
  }

  private async tick() {
    const { swarms } = this.options;
    for (const id of swarms.hostManagedIds()) {
      if (this.closed) break;
      try {
        const view = swarms.get(id);
        if (view.operatorPaused) continue;
        await this.reconcileOrphans(id, view);
        await swarms.applyHostEvent(id, { event: { kind: "tick" } });
      } catch (error) {
        if (!this.closed && !transient(error)) await swarms.stop(id, randomUUID()).catch(() => {});
      }
    }
    this.refreshTimer();
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const id of this.runs.keys()) void this.retire(id, false);
    await Promise.allSettled([this.starting, this.ticking, ...this.draining.values()]);
    this.unlaunched.clear();
    this.retryBackoff.clear();
  }
}
