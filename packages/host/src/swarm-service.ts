import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { launchModel } from "./context-continuation.js";
import { canonicalJson } from "./evidence/crypto.js";
import { fuseReason } from "./fuse/rules.js";
import type { FuseGate } from "./fuse/types.js";
import { haltReason } from "./halt/rules.js";
import type { HaltService } from "./halt/service.js";
import type { HostLoadGate } from "./host-load.js";
import { canonicalOrResolved } from "./ipc.js";
import { KeyedQueue } from "./keyed-queue.js";
import { headlessLaunch } from "./launch.js";
import type { Manager } from "./manager.js";
import { customDriverIdSchema, defaultProviderRegistry, ProviderRegistry } from "./provider-registry.js";
import type { SwarmExecutor, SwarmExecutorManager } from "./swarm-executor.js";
import { sha256Schema, type ArtifactManifest } from "./swarm-manifest.js";
import {
  createTopology, promotionReason, stepTopology, swarmEnvironmentSchema, swarmKernelActionSchema, swarmTopologyConfigSchema,
  swarmTopologyEventSchema, swarmTopologyStateSchema, type SwarmEnvironment, type SwarmKernelAction,
  type SwarmTopologyEvent, type SwarmTopologyState, type TopologyStep,
} from "./swarm-topology.js";
import { teamCommand, teamGitArgs, TeamError } from "./team-workspace.js";
import type { TeamCommand } from "./team-types.js";
import { hostUsesSplitIdentity, isBuiltInProvider, profileUsesSplitIdentity, type Config } from "./types.js";
import { SealedDirectorySyncError, unseal, writeSealed } from "./vault.js";

const maxReceipts = 256;
const maxActions = 64;
const uuid = z.uuid().transform(value => value.toLowerCase());
const project = z.string().regex(/^[a-z0-9-]{1,80}$/);
const title = z.string().trim().min(1).max(200);
const queueLimit = swarmEnvironmentSchema.shape.maxVerifierQueue;
const driverSelectorSchema = z.enum(defaultProviderRegistry.sessionProviders).or(customDriverIdSchema);
const profile = {
  provider: driverSelectorSchema, model: z.string().trim().min(1).max(200).optional(),
  protocol: z.enum(["jsonl", "text"]).default("jsonl"),
};
const timeout = z.int().min(1000).max(3600_000);
export const swarmExecutionConfigSchema = z.strictObject({
  mode: z.literal("host-managed"), ...profile,
  prompt: z.string().trim().min(1).max(16000), oracleCheckIndex: z.int().nonnegative().default(0),
  laneTimeoutMs: timeout.default(300_000), oracleTimeoutMs: timeout.default(300_000),
  reviewer: z.strictObject({ ...profile, timeoutMs: timeout.default(120_000) }).optional(),
});

export const createSwarmSchema = swarmTopologyConfigSchema.omit({ runId: true }).extend({
  requestId: uuid, projectId: project, title, maxVerifierQueue: queueLimit.default(16),
  execution: swarmExecutionConfigSchema.optional(),
});
const signalsSchema = swarmEnvironmentSchema.omit({ authorityDigest: true, halted: true }).partial();
const stepSchema = z.strictObject({ requestId: uuid.optional(), event: swarmTopologyEventSchema, signals: signalsSchema.optional() })
  .refine(value => value.event.kind === "tick" || value.requestId !== undefined, "Non-tick swarm events require a requestId");
const viewSchema = z.strictObject({
  id: z.uuid(), projectId: project, title, authorityDigest: sha256Schema, maxVerifierQueue: queueLimit,
  attestation: z.enum(["owner-attested", "host-managed"]).default("owner-attested"),
  execution: swarmExecutionConfigSchema.optional(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), operatorPaused: z.boolean().optional(),
  topology: swarmTopologyStateSchema, recentActions: z.array(swarmKernelActionSchema).max(maxActions),
}).refine(view => view.topology.runId === view.id && view.authorityDigest === view.topology.expected.authorityDigest
  && (view.attestation === "host-managed") === !!view.execution
  && (!view.operatorPaused || view.topology.status === "paused") && view.updatedAt >= view.createdAt);

const resultSchema = z.strictObject({ view: viewSchema, actions: z.array(swarmKernelActionSchema) });
const receiptSchema = z.strictObject({
  fingerprint: sha256Schema, action: z.enum(["step", "pause", "resume", "stop"]), actions: resultSchema.shape.actions,
});
const legacyReceiptSchema = receiptSchema.omit({ actions: true }).extend({ result: resultSchema });
const recordSchema = z.strictObject({
  version: z.literal(1), fingerprint: sha256Schema, binding: sha256Schema, view: viewSchema,
  receipts: z.record(z.uuid(), receiptSchema.or(legacyReceiptSchema)).refine(entries => Object.keys(entries).length <= maxReceipts),
});

export type CreateSwarm = Omit<z.infer<typeof createSwarmSchema>, "maxVerifierQueue" | "execution"> & {
  maxVerifierQueue?: number; execution?: z.input<typeof swarmExecutionConfigSchema>;
};
export type SwarmStepInput = z.infer<typeof stepSchema>;
export type SwarmRunView = z.infer<typeof viewSchema>;
export type SwarmResult = z.infer<typeof resultSchema>;
type StoredRun = Omit<z.infer<typeof recordSchema>, "receipts"> & { receipts: Record<string, z.infer<typeof receiptSchema>> };
type Action = z.infer<typeof receiptSchema>["action"];
type Signals = z.infer<typeof signalsSchema>;
export type SwarmListItem = Pick<SwarmRunView, "id" | "projectId" | "title" | "attestation" | "createdAt" | "updatedAt"> & {
  kind: SwarmTopologyState["plan"]["kind"];
  status: SwarmTopologyState["status"];
  laneCount: number;
  promotedCount: number;
  operatorPaused: boolean;
};
export interface SwarmServiceOptions {
  config: Pick<Config, "stateDir" | "projects" | "maxSessions" | "intake" | "teams" | "customDrivers">
    & Partial<Pick<Config, "agents" | "enableDemo">>;
  key: Buffer;
  halt: Pick<HaltService, "check">;
  fuse: Pick<FuseGate, "check">;
  manager: Pick<Manager, "freeSessionSlots"> & Partial<SwarmExecutorManager> & { hostLoad?: Pick<HostLoadGate, "held"> };
  providers?: ProviderRegistry;
  pendingSlots?: () => number;
  onTransition?: (update: { runId: string; view: SwarmRunView; actions: SwarmKernelAction[] }) => void;
}

const digest = (data: unknown) => createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(data)))).digest("hex");
const conflict = () => new TeamError(409, "request-conflict", "This request ID belongs to a different swarm action.");
const unreadable = () => new TeamError(409, "swarm-unreadable", "The host cannot authenticate this swarm record.");
const terminal = (state: SwarmTopologyState) => state.status === "complete" || state.status === "stopped";
const tick = { kind: "tick" } as const;
const internalOnly = () => new TeamError(409, "host-managed-swarm", "Host-managed swarms record lane results and verification receipts internally.");
const reason = (view: SwarmRunView) => view.execution
  ? view.topology.plan.kind === "parallel-dag" ? "host-managed-task" : "host-managed"
  : promotionReason(view.topology.plan);

export function formatOracleCommand(check: TeamCommand): string {
  const command = [check.command, ...check.args].join(" ");
  if (!command.trim() || command.length > 1024 || command.includes("\0"))
    throw new TeamError(409, "oracle-mismatch", "The configured command cannot be represented as a swarm oracle.");
  return command;
}

export function swarmEnvironmentDigest(check: TeamCommand, prefix?: TeamCommand): string {
  return digest({ check, prefix: prefix ?? null });
}

const builtInHeadlessChecks = new Set(["claude", "codex", "opencode", "antigravity"]);

export function resolveSwarmExecution(view: SwarmRunView, config: SwarmServiceOptions["config"], providers: ProviderRegistry) {
  const { execution, topology: { expected } } = view;
  const project = config.projects.find(p => p.id === view.projectId);
  const check = execution && project?.team?.checks?.[execution.oracleCheckIndex];
  if (!project || !execution || !check)
    throw new TeamError(409, "oracle-not-configured", "Configure the selected project check before starting this swarm.");
  if (expected.oracleCommand !== formatOracleCommand(check))
    throw new TeamError(409, "oracle-mismatch", "The configured check differs from the requested oracle.");
  const prefix = config.teams?.commandPrefix;
  if (expected.expectedEnvironmentDigest !== swarmEnvironmentDigest(check, prefix))
    throw new TeamError(409, "env-drift", "The oracle execution environment changed.");
  const { reviewer, provider } = execution;
  const launch = { ...config, agents: config.agents ?? {}, enableDemo: config.enableDemo ?? false };
  const selected = reviewer ? [provider, reviewer.provider] : [provider];
  if (hostUsesSplitIdentity(launch, selected) || (prefix && profileUsesSplitIdentity(prefix)))
    throw new TeamError(409, "split-identity-unsupported", "Host-managed swarm execution does not support split-identity hosts.");
  const resolveDriver = (entry: { provider: string; model?: string }) => {
    const resolved = providers.launchProfile(entry.provider, launch);
    if (!resolved || !resolved.allowedTransports.includes("headless")) return undefined;
    if (resolved.driver.builtIn && builtInHeadlessChecks.has(entry.provider) && !headlessLaunch(entry.provider, resolved.profile).headless)
      return undefined;
    const model = resolved.driver.builtIn && isBuiltInProvider(entry.provider)
      ? launchModel({ provider: entry.provider }, resolved.profile)
      : !resolved.driver.builtIn ? resolved.driver.config.model : undefined;
    return { resolved, model };
  };
  const author = resolveDriver(execution);
  if (!author) throw new TeamError(409, "driver-not-launchable", "The lane driver cannot run headless.");
  if (execution.model !== undefined && execution.model !== author.model)
    throw new TeamError(409, "model-mismatch", "The declared lane model does not match the configured driver profile.");
  const authorFamily = providers.familyOf({ provider, model: author.model });
  let reviewerModel: string | undefined;
  if (expected.requireCrossFamilyReview !== false) {
    if (!reviewer)
      throw new TeamError(409, "reviewer-family-required", "A certified headless reviewer from another family is required.");
    if (reviewer.protocol !== "jsonl")
      throw new TeamError(409, "reviewer-protocol-required", "Host-managed review requires the JSONL stream protocol.");
    const resolvedReviewer = resolveDriver(reviewer);
    if (!resolvedReviewer)
      throw new TeamError(409, "reviewer-family-required", "A certified headless reviewer from another family is required.");
    if (reviewer.model !== undefined && reviewer.model !== resolvedReviewer.model)
      throw new TeamError(409, "model-mismatch", "The declared reviewer model does not match the configured driver profile.");
    reviewerModel = resolvedReviewer.model;
    if (!authorFamily || !providers.canReviewFamily({ provider: reviewer.provider, model: reviewerModel }, [authorFamily]))
      throw new TeamError(409, "reviewer-family-required", "A certified headless reviewer from another family is required.");
  } else if (reviewer) {
    const resolvedReviewer = resolveDriver(reviewer);
    if (!resolvedReviewer)
      throw new TeamError(409, "reviewer-family-required", "The configured reviewer driver cannot run headless.");
    if (reviewer.model !== undefined && reviewer.model !== resolvedReviewer.model)
      throw new TeamError(409, "model-mismatch", "The declared reviewer model does not match the configured driver profile.");
    reviewerModel = resolvedReviewer.model;
  }
  return { execution, project, check, prefix, authorFamily, authorModel: author.model, reviewerModel };
}

async function verifyBaseAndPins(projectPath: string, baseCommit: string, expectedPins: SwarmRunView["topology"]["expected"]["expectedPins"]) {
  let source: string;
  try { source = realpathSync(projectPath); }
  catch { throw new TeamError(409, "base-commit-missing", "The configured project repository is unavailable."); }
  const runGit = async (args: string[]) => {
    const result = await teamCommand({ command: "git", args: teamGitArgs(source, args) }, source, undefined, 30_000);
    if (result.exitCode !== 0 || result.interrupted || result.truncated || result.stdout.includes("\uFFFD")) return undefined;
    return args.includes("-z") ? result.stdout : result.stdout.trim();
  };
  if (await runGit(["rev-parse", "--verify", `${baseCommit}^{commit}`]) !== baseCommit)
    throw new TeamError(409, "base-commit-missing", "The requested baseCommit does not exist in the project repository.");
  for (const { path, blob, mode } of expectedPins) {
    if (await runGit(["ls-tree", "-z", baseCommit, "--", path]) !== `${mode} blob ${blob}\t${path}\0`)
      throw new TeamError(409, "pin-drift", "One or more expectedPins do not match the requested baseCommit.");
  }
}

function creationDigest(view: SwarmRunView) {
  const { id: requestId, projectId, title, maxVerifierQueue, execution, topology: { baseCommit, objective, expected, plan } } = view;
  return digest({ requestId, projectId, title, maxVerifierQueue, baseCommit, objective, expected, plan, execution });
}

function revision(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw unreadable();
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

export class SwarmRunService {
  private readonly directory: string;
  private readonly providers: ProviderRegistry;
  private readonly records = new Map<string, { record: StoredRun; revision: string }>();
  private readonly unreadableIds = new Set<string>();
  private readonly queue = new KeyedQueue();
  private executor?: SwarmExecutor;
  private closed = false;
  private available = false;

  constructor(private readonly options: SwarmServiceOptions) {
    this.directory = join(options.config.stateDir, "swarms");
    this.providers = options.providers ?? new ProviderRegistry(options.config.customDrivers);
    this.recover();
  }

  private file(id: string) { return join(this.directory, `${id}.sealed`); }

  private binding(projectId: string) {
    const { config } = this.options;
    const matches = config.projects.filter(p => p.id === projectId);
    if (!matches.length) throw new TeamError(404, "unknown-project", "Unknown project.");
    if (matches.length !== 1) throw new TeamError(409, "ambiguous-project", "Multiple projects have this ID.");
    const { path, source, team } = matches[0];
    const pin = config.intake?.slack?.organizationScope?.workspaces?.find(p => p.projectId === projectId);
    return digest({ root: canonicalOrResolved(path), source, delivery: team?.delivery, pin });
  }

  private checkProvenance(m: ArtifactManifest, crossFamily: boolean) {
    const { authorProvider, authorModel, authorFamily, reviewerFamilies } = m.provenance;
    if (!this.providers.get(authorProvider))
      throw new TeamError(409, "unknown-driver", "The manifest names an unknown author driver.");
    if (!crossFamily || m.verification.status !== "passed" || m.verification.exitCode !== 0) return;
    const author = this.providers.familyOf({ provider: authorProvider, model: authorModel });
    if (!author || author !== authorFamily?.trim().toLowerCase())
      throw new TeamError(409, "unknown-author-family", "The host cannot confirm the author's model family.");
    const independent = reviewerFamilies.some(name => {
      const family = name.trim().toLowerCase();
      return this.providers.list().some(driver => {
        const profile = { provider: driver.id, model: driver.trust.defaultFamily ? undefined : family };
        return this.providers.familyOf(profile) === family && this.providers.canReviewFamily(profile, [author]);
      });
    });
    if (!independent) throw new TeamError(409, "same-family-review", "A different model family must review this result.");
  }

  private validateSaved(record: z.infer<typeof recordSchema>, id: string): StoredRun {
    const checkActions = (actions: SwarmKernelAction[], promoted: Set<string>) => {
      for (const action of actions) {
        if (action.kind !== "promote") continue;
        if (!promoted.has(action.manifestId)) throw unreadable();
        action.reason = reason(record.view);
      }
    };
    const checkView = (view: SwarmRunView) => {
      if (view.id !== id || creationDigest(view) !== record.fingerprint) throw unreadable();
      const promoted = new Set(view.topology.promoted.map(m => m.manifestId));
      checkActions(view.recentActions, promoted);
      return promoted;
    };
    const promoted = checkView(record.view);
    const receipts: StoredRun["receipts"] = {};
    for (const [key, receipt] of Object.entries(record.receipts)) {
      if (key === id || key !== key.toLowerCase()) throw unreadable();
      const { action, fingerprint } = receipt;
      const actions = "result" in receipt ? receipt.result.actions : receipt.actions;
      if ("result" in receipt) checkActions(actions, checkView(receipt.result.view));
      checkActions(actions, promoted);
      receipts[key] = { action, fingerprint, actions };
    }
    return { ...record, receipts };
  }

  recover() {
    let names: string[];
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      if (!lstatSync(this.directory).isDirectory()) throw unreadable();
      names = readdirSync(this.directory);
      this.available = true;
    } catch {
      this.available = false;
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".sealed") || name.endsWith(".exec.sealed")) continue;
      const id = name.slice(0, -7);
      try {
        if (uuid.parse(id) !== id) throw unreadable();
        const file = this.file(id);
        const stamp = revision(file);
        if (!stamp) throw unreadable();
        const data = unseal<unknown>(this.options.key, `swarm:${id}`, readFileSync(file, "utf8"));
        const record = this.validateSaved(recordSchema.parse(data), id);
        this.records.set(id, { record, revision: stamp });
        this.unreadableIds.delete(id);
      } catch {
        this.records.delete(id);
        this.unreadableIds.add(id);
      }
    }
  }

  private assertAvailable() {
    if (!this.available) throw new TeamError(503, "swarm-store-unavailable", "The host cannot read the swarm directory.");
  }

  private current(id: string) {
    this.assertAvailable();
    if (this.unreadableIds.has(id)) throw unreadable();
    const saved = this.records.get(id);
    try {
      if (!lstatSync(this.directory).isDirectory() || revision(this.file(id)) !== saved?.revision) throw unreadable();
    } catch {
      this.records.delete(id);
      this.unreadableIds.add(id);
      throw unreadable();
    }
    return saved?.record;
  }

  private require(id: string) {
    const record = this.current(id);
    if (!record) throw new TeamError(404, "swarm-not-found", "Swarm not found.");
    return record;
  }

  unreadable() { return [...this.unreadableIds].sort(); }

  get(id: string): SwarmRunView { return structuredClone(this.require(uuid.parse(id)).view); }

  hostManagedIds(): string[] {
    return [...this.records.values()].map(({ record }) => record.view)
      .filter(view => view.attestation === "host-managed" && !terminal(view.topology)).map(view => view.id);
  }

  list(): SwarmListItem[] {
    this.assertAvailable();
    const items: SwarmListItem[] = [];
    for (const id of this.records.keys()) {
      try {
        const { projectId, title, attestation, topology, createdAt, updatedAt, operatorPaused } = this.require(id).view;
        items.push({ id, projectId, title, attestation, createdAt, updatedAt, operatorPaused: !!operatorPaused,
          kind: topology.plan.kind, status: topology.status, laneCount: topology.lanes.length, promotedCount: topology.promoted.length });
      } catch (error) {
        if (!this.unreadableIds.has(id)) throw error;
      }
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private save(record: StoredRun, actions: SwarmKernelAction[], prior?: StoredRun) {
    const id = record.view.id;
    if (this.current(id) !== prior) throw conflict();
    const file = this.file(id);
    const publish = () => {
      const stamp = revision(file);
      if (!stamp) throw unreadable();
      this.records.set(id, { record, revision: stamp });
    };
    const notify = () => {
      const { onTransition } = this.options;
      if (onTransition) onTransition(structuredClone({ runId: id, view: record.view, actions }));
      else if (record.view.execution) this.executor?.handleActions(id, record.view, actions);
    };
    try {
      writeSealed(file, this.options.key, `swarm:${id}`, record);
    } catch (error) {
      if (error instanceof SealedDirectorySyncError) {
        publish();
        notify();
      }
      throw new TeamError(503, "write-failed", "The host could not confirm the swarm record.");
    }
    publish();
    notify();
  }

  private enqueue(id: string, task: () => Promise<SwarmResult>) {
    if (this.closed) throw new TeamError(503, "swarm-closed", "The swarm service is shutting down.");
    return this.queue.enqueue(id, task);
  }

  startExecutor(Executor: typeof SwarmExecutor) {
    const { manager, key, config, onTransition } = this.options;
    if (onTransition || this.executor || this.closed) return;
    if (!manager.createSwarmSession || !manager.stopSwarmSession || !manager.state || !manager.events) return;
    this.executor = new Executor({ config, key, swarms: this, providers: this.providers, manager: {
      createSwarmSession: manager.createSwarmSession.bind(manager), stopSwarmSession: manager.stopSwarmSession.bind(manager),
      state: manager.state.bind(manager), events: manager.events.bind(manager),
      freeSessionSlots: manager.freeSessionSlots.bind(manager),
      ...(manager.hostLoad ? { hostLoad: manager.hostLoad } : {}),
    } });
    void this.executor.start();
  }

  async close() {
    this.closed = true;
    await this.executor?.close();
    await this.queue.drain();
  }

  private environment(view: SwarmRunView, event: SwarmTopologyEvent, available: number, signals: Signals, starting: boolean): SwarmEnvironment {
    const { config, halt, fuse } = this.options;
    const { projectId, authorityDigest } = view;
    const hold = halt.check({ projectId });
    const gate = hold.state === "halted" ? hold : fuse.check({ projectId });
    if (gate.state === "halted" && starting) throw new TeamError(409, "halted", haltReason(gate));
    if (gate.state === "open" && starting) throw new TeamError(409, "fuse-open", fuseReason(gate));
    if (gate.state !== "closed" || view.operatorPaused || signals.budgetHeadroom === 0) return {
      ...signals, authorityDigest, halted: gate.state === "halted", budgetHeadroom: 0, freeSlots: 0,
      pendingVerifications: signals.pendingVerifications ?? 0, maxVerifierQueue: 0,
    };

    const pendingTracker = this.executor ? () => this.executor!.pendingSlots() : this.options.pendingSlots;
    let running = pendingTracker ? pendingTracker() : 0, externalVerifications = 0;
    for (const { record } of this.records.values()) {
      const state = record.view.topology;
      if (terminal(state)) continue;
      const trackLanes = !pendingTracker || !record.view.execution;
      const reviews = Boolean(record.view.execution && state.expected.requireCrossFamilyReview !== false);
      if (state.runId === view.id && event.kind === "resume") {
        if (trackLanes) running += event.running.length + (reviews ? event.verifying.length : 0);
        continue;
      }
      for (const lane of state.lanes) {
        if (trackLanes && (lane.phase === "running" || (reviews && lane.phase === "verifying"))) running++;
        if (state.runId !== view.id && lane.phase === "verifying") externalVerifications++;
      }
    }
    const hostHeld = Boolean(this.options.manager.hostLoad?.held());
    const capacity = hostHeld ? 0 : Math.min(config.maxSessions, available) - running;
    const limit = Math.min(view.maxVerifierQueue, signals.maxVerifierQueue ?? view.maxVerifierQueue);
    return {
      ...signals, authorityDigest, halted: false, budgetHeadroom: signals.budgetHeadroom ?? 1,
      freeSlots: Math.max(0, Math.min(capacity, signals.freeSlots ?? capacity)),
      pendingVerifications: Math.max(0, (signals.pendingVerifications ?? 0) - externalVerifications),
      maxVerifierQueue: Math.max(0, limit - externalVerifications),
    };
  }

  private advance(view: SwarmRunView, binding: string, input: SwarmStepInput, starting: boolean, available = this.options.config.maxSessions): TopologyStep {
    if (this.binding(view.projectId) !== binding)
      throw new TeamError(409, "authority-drift", "The swarm's project binding changed.");
    const { event, signals } = input;
    const env = this.environment(view, event, available, signals ?? {}, starting);
    const state = view.topology;
    if (event.kind === "verified") {
      this.checkProvenance(event.manifest, state.expected.requireCrossFamilyReview ?? true);
    }
    const next = stepTopology(state, event, env);
    if (view.execution) for (const action of next.actions) {
      if (action.kind === "promote") action.reason = reason(view);
    }
    if (event.kind === "verified" && next.state.receipts.length === state.receipts.length)
      throw new TeamError(409, "manifest-rejected", "The manifest does not match a pending verification and its pinned evidence.");
    return next;
  }

  async create(input: CreateSwarm): Promise<SwarmResult> {
    const request = createSwarmSchema.parse(input);
    const { requestId: id, projectId, title, maxVerifierQueue, execution, ...config } = request;
    const fingerprint = digest(request);
    return this.enqueue(id, async () => {
      const prior = this.current(id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw conflict();
        return { view: structuredClone(prior.view), actions: [] };
      }
      const binding = this.binding(projectId);
      const topology = createTopology({ runId: id, ...config });
      const at = new Date().toISOString();
      const view: SwarmRunView = {
        id, projectId, title, authorityDigest: config.expected.authorityDigest, maxVerifierQueue,
        ...(execution ? { attestation: "host-managed", execution } : { attestation: "owner-attested" }),
        createdAt: at, updatedAt: at, topology, recentActions: [],
      };
      if (execution) {
        const resolved = resolveSwarmExecution(view, this.options.config, this.providers);
        await verifyBaseAndPins(resolved.project.path, config.baseCommit, config.expected.expectedPins);
      }
      const initialStep = (slots?: number) => this.advance(view, binding, { event: tick }, true, slots);
      const proposed = initialStep();
      const { state, actions } = proposed.actions.some(a => a.kind === "dispatch")
        ? initialStep(await this.options.manager.freeSessionSlots()) : proposed;
      const initial = viewSchema.parse({ ...view, topology: state, recentActions: actions.slice(-maxActions) });
      this.save({ version: 1, fingerprint, binding, view: initial, receipts: {} }, actions);
      return structuredClone({ view: initial, actions });
    });
  }

  async step(id: string, input: SwarmStepInput): Promise<SwarmResult> {
    const runId = uuid.parse(id);
    if ((input?.event?.kind !== "tick" || input?.signals !== undefined) && this.records.get(runId)?.record.view.execution) throw internalOnly();
    const parsed = stepSchema.parse(input);
    return this.mutate(runId, "step", parsed, true);
  }

  async applyHostEvent(id: string, input: SwarmStepInput): Promise<SwarmResult> {
    return this.mutate(uuid.parse(id), "step", stepSchema.parse(input));
  }

  reconcileRestart(id: string, { requestId, running, verifying }: { requestId: string; running: string[]; verifying: string[] }) {
    return this.applyHostEvent(id, { requestId, event: { kind: "resume", running, verifying } });
  }

  requeueAssignment(id: string, requestId: string, assignmentId: string): Promise<SwarmResult> {
    const runId = uuid.parse(id);
    const reqId = uuid.parse(requestId);
    return this.enqueue(runId, async () => {
      const record = this.require(runId);
      const { topology } = record.view;
      if (terminal(topology) || topology.status === "paused") return { view: structuredClone(record.view), actions: [] };
      const keyOf = (lane: SwarmTopologyState["lanes"][number]) => `${topology.runId.length}:${topology.runId}:${lane.laneId}:${lane.legIndex}`;
      const running = topology.lanes.filter(l => l.phase === "running" && keyOf(l) !== assignmentId).map(keyOf);
      const verifying = topology.lanes.filter(l => l.phase === "verifying" && keyOf(l) !== assignmentId).map(keyOf);
      return this.mutateQueued(runId, "step", {
        requestId: reqId, event: { kind: "resume", running, verifying }, signals: { freeSlots: 0, maxVerifierQueue: 0 },
      }, false);
    });
  }

  async pause(id: string, requestId: string) {
    return this.mutate(uuid.parse(id), "pause", { requestId: uuid.parse(requestId), event: tick });
  }

  async resume(id: string, requestId: string) {
    return this.mutate(uuid.parse(id), "resume", { requestId: uuid.parse(requestId), event: tick });
  }

  async stop(id: string, requestId: string) {
    return this.mutate(uuid.parse(id), "stop", { requestId: uuid.parse(requestId), event: tick });
  }

  private mutate(id: string, action: Action, input: SwarmStepInput, external = false) {
    return this.enqueue(id, () => this.mutateQueued(id, action, input, external));
  }

  private async mutateQueued(id: string, action: Action, input: SwarmStepInput, external: boolean): Promise<SwarmResult> {
    const { requestId } = input;
    const fingerprint = digest({ action, ...input });
    const record = this.require(id);
    if (external && record.view.execution && (input.event.kind !== "tick" || input.signals !== undefined)) throw internalOnly();
    if (requestId === id) throw conflict();
    const prior = requestId && record.receipts[requestId];
    if (prior) {
      if (prior.action !== action || prior.fingerprint !== fingerprint) throw conflict();
      return { view: structuredClone(record.view), actions: structuredClone(prior.actions) };
    }

    const view = structuredClone(record.view);
    const state = view.topology;
    let actions: SwarmKernelAction[];
    if (terminal(state)) {
      if (action !== "step" && !(action === "stop" && state.status === "stopped"))
        throw new TeamError(409, "swarm-finished", "This swarm has already finished.");
      return { view, actions: [] };
    } else if (action === "stop") {
      delete view.operatorPaused;
      state.status = "stopped";
      actions = [{ kind: "stop", reason: "operator-stopped" }];
    } else if (action === "pause" || (action === "step" && view.operatorPaused && input.event.kind === "tick")) {
      view.operatorPaused = true;
      state.status = "paused";
      actions = [{ kind: "pause", reason: "operator-paused" }];
    } else {
      if (action === "resume") {
        delete view.operatorPaused;
        state.status = "active";
      }
      const advance = (slots?: number) => this.advance(view, record.binding, input, action === "resume", slots);
      const proposed = advance();
      const next = proposed.actions.some(a => a.kind === "dispatch")
        ? advance(await this.options.manager.freeSessionSlots()) : proposed;
      view.topology = next.state;
      actions = next.actions;
    }

    if (view.execution && view.topology.status === "paused") {
      view.topology = stepTopology(view.topology, { kind: "resume", running: [], verifying: [] }, {
        authorityDigest: view.authorityDigest, budgetHeadroom: 0, halted: false, freeSlots: 0, pendingVerifications: 0, maxVerifierQueue: 0,
      }).state;
    }
    if (!requestId && isDeepStrictEqual(view.topology, record.view.topology)) return { view, actions };
    view.updatedAt = new Date(Math.max(Date.now(), Date.parse(view.updatedAt) + 1)).toISOString();
    view.recentActions = [...view.recentActions, ...actions].slice(-maxActions);
    const result = resultSchema.parse({ view, actions });
    const receipts = { ...record.receipts };
    if (requestId) {
      receipts[requestId] = { action, fingerprint, actions: result.actions };
      const keys = Object.keys(receipts);
      if (keys.length > maxReceipts) delete receipts[keys[0]];
    }
    this.save({ ...record, view: result.view, receipts }, result.actions, record);
    return structuredClone(result);
  }
}
