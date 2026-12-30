import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { canonicalJson } from "./evidence/crypto.js";
import { fuseReason } from "./fuse/rules.js";
import type { FuseGate } from "./fuse/types.js";
import { haltReason } from "./halt/rules.js";
import type { HaltService } from "./halt/service.js";
import { canonicalOrResolved } from "./ipc.js";
import { KeyedQueue } from "./keyed-queue.js";
import type { Manager } from "./manager.js";
import { defaultProviderRegistry, type ProviderRegistry } from "./provider-registry.js";
import { sha256Schema, type ArtifactManifest } from "./swarm-manifest.js";
import {
  createTopology, promotionReason, stepTopology, swarmEnvironmentSchema, swarmKernelActionSchema, swarmTopologyConfigSchema,
  swarmTopologyEventSchema, swarmTopologyStateSchema, type SwarmEnvironment, type SwarmKernelAction,
  type SwarmTopologyEvent, type SwarmTopologyState, type TopologyStep,
} from "./swarm-topology.js";
import { TeamError } from "./team-workspace.js";
import type { Config } from "./types.js";
import { SealedDirectorySyncError, unseal, writeSealed } from "./vault.js";

const maxReceipts = 256;
const maxActions = 64;
const uuid = z.uuid().transform(value => value.toLowerCase());
const project = z.string().regex(/^[a-z0-9-]{1,80}$/);
const title = z.string().trim().min(1).max(200);
const queueLimit = swarmEnvironmentSchema.shape.maxVerifierQueue;

export const createSwarmSchema = swarmTopologyConfigSchema.omit({ runId: true }).extend({
  requestId: uuid, projectId: project, title, maxVerifierQueue: queueLimit.default(16),
});
const signalsSchema = swarmEnvironmentSchema.omit({ authorityDigest: true, halted: true }).partial();
const stepSchema = z.strictObject({ requestId: uuid.optional(), event: swarmTopologyEventSchema, signals: signalsSchema.optional() })
  .refine(value => value.event.kind === "tick" || value.requestId !== undefined, "Non-tick swarm events require a requestId");
const viewSchema = z.strictObject({
  id: z.uuid(), projectId: project, title, authorityDigest: sha256Schema, maxVerifierQueue: queueLimit,
  attestation: z.literal("owner-attested").default("owner-attested"),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(), operatorPaused: z.boolean().optional(),
  topology: swarmTopologyStateSchema, recentActions: z.array(swarmKernelActionSchema).max(maxActions),
}).refine(view => view.topology.runId === view.id && view.authorityDigest === view.topology.expected.authorityDigest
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

export type CreateSwarm = Omit<z.infer<typeof createSwarmSchema>, "maxVerifierQueue"> & { maxVerifierQueue?: number };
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
  config: Pick<Config, "stateDir" | "projects" | "maxSessions" | "intake">;
  key: Buffer;
  halt: Pick<HaltService, "check">;
  fuse: Pick<FuseGate, "check">;
  manager: Pick<Manager, "freeSessionSlots">;
  providers?: ProviderRegistry;
}

const digest = (data: unknown) => createHash("sha256").update(canonicalJson(JSON.parse(JSON.stringify(data)))).digest("hex");
const conflict = () => new TeamError(409, "request-conflict", "This request ID belongs to a different swarm action.");
const unreadable = () => new TeamError(409, "swarm-unreadable", "The host cannot authenticate this swarm record.");
const terminal = (state: SwarmTopologyState) => state.status === "complete" || state.status === "stopped";
const tick = { kind: "tick" } as const;

function creationDigest(view: SwarmRunView) {
  const { id: requestId, projectId, title, maxVerifierQueue, topology: { baseCommit, objective, expected, plan } } = view;
  return digest({ requestId, projectId, title, maxVerifierQueue, baseCommit, objective, expected, plan });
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
  private closed = false;
  private available = false;

  constructor(private readonly options: SwarmServiceOptions) {
    this.directory = join(options.config.stateDir, "swarms");
    this.providers = options.providers ?? defaultProviderRegistry;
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
        action.reason = promotionReason(record.view.topology.plan);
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
      if (!name.endsWith(".sealed")) continue;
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

  private save(record: StoredRun, prior?: StoredRun) {
    const id = record.view.id;
    if (this.current(id) !== prior) throw conflict();
    const file = this.file(id);
    const publish = () => {
      const stamp = revision(file);
      if (!stamp) throw unreadable();
      this.records.set(id, { record, revision: stamp });
    };
    try {
      writeSealed(file, this.options.key, `swarm:${id}`, record);
    } catch (error) {
      if (error instanceof SealedDirectorySyncError) publish();
      throw new TeamError(503, "write-failed", "The host could not confirm the swarm record.");
    }
    publish();
  }

  private enqueue(id: string, task: () => Promise<SwarmResult>) {
    if (this.closed) throw new TeamError(503, "swarm-closed", "The swarm service is shutting down.");
    return this.queue.enqueue(id, task);
  }

  close() {
    this.closed = true;
    return this.queue.drain();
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

    let running = 0, externalVerifications = 0;
    for (const { record } of this.records.values()) {
      const state = record.view.topology;
      if (terminal(state)) continue;
      if (state.runId === view.id && event.kind === "resume") {
        running += event.running.length;
        continue;
      }
      for (const lane of state.lanes) {
        if (lane.phase === "running") running++;
        if (state.runId !== view.id && lane.phase === "verifying") externalVerifications++;
      }
    }
    const capacity = Math.min(config.maxSessions, available) - running;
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
    if (event.kind === "verified" && next.state.receipts.length === state.receipts.length)
      throw new TeamError(409, "manifest-rejected", "The manifest does not match a pending verification and its pinned evidence.");
    return next;
  }

  async create(input: CreateSwarm): Promise<SwarmResult> {
    const request = createSwarmSchema.parse(input);
    const { requestId: id, projectId, title, maxVerifierQueue, ...config } = request;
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
        attestation: "owner-attested", createdAt: at, updatedAt: at, topology, recentActions: [],
      };
      const initialStep = (slots?: number) => this.advance(view, binding, { event: tick }, true, slots);
      const proposed = initialStep();
      const { state, actions } = proposed.actions.some(a => a.kind === "dispatch")
        ? initialStep(await this.options.manager.freeSessionSlots()) : proposed;
      const initial = viewSchema.parse({ ...view, topology: state, recentActions: actions.slice(-maxActions) });
      this.save({ version: 1, fingerprint, binding, view: initial, receipts: {} });
      return structuredClone({ view: initial, actions });
    });
  }

  async step(id: string, input: SwarmStepInput): Promise<SwarmResult> {
    const parsed = stepSchema.parse(input);
    return this.mutate(uuid.parse(id), "step", parsed);
  }

  reconcileRestart(id: string, { requestId, running, verifying }: { requestId: string; running: string[]; verifying: string[] }) {
    return this.step(id, { requestId, event: { kind: "resume", running, verifying } });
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

  private mutate(id: string, action: Action, input: SwarmStepInput) {
    const { requestId } = input;
    const fingerprint = digest({ action, ...input });
    return this.enqueue(id, async () => {
      const record = this.require(id);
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
      this.save({ ...record, view: result.view, receipts }, record);
      return structuredClone(result);
    });
  }
}
