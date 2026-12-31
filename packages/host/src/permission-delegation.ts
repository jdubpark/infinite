import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { TeamError } from "./team-workspace.js";
import { INTERRUPT_CLASSES, interruptClassesInForce, PERMISSION_POLICY_VERSION } from "./permission-policy.js";
import type { ProjectGroupService } from "./project-groups.js";
import type { Config, Project } from "./types.js";
import { unseal, writeSealed } from "./vault.js";
import { canonicalJson } from "./evidence/crypto.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { AuditChain } from "./evidence/audit-chain.js";
import {
  permissionDelegationActorSchema,
  permissionDelegationBatchIdentitySchema,
  permissionDelegationBatchTargetsSchema,
  permissionDelegationMutationRequestSchema,
  permissionDelegationRequestSchema,
  permissionDelegationStoredStateSchema,
  type CoverageResult,
  type PermissionCoverageEntry,
  type PermissionDelegationActor,
  type PermissionDelegationBatch,
  type PermissionDelegationBatchResult,
  type PermissionDelegationGroup,
  type PermissionOptOut,
  type PermissionScopeGeneration,
  type WorkspaceDelegationProjectView,
  type WorkspaceDelegationView,
} from "./permission-delegation-types.js";

type Receipt = { fingerprint: string; result: unknown };
type Stored = {
  entries: Record<string, PermissionCoverageEntry>;
  optOuts: Record<string, PermissionOptOut>;
  knownProjectIds: string[];
  receipts: Record<string, Receipt>;
  generations: Record<string, PermissionScopeGeneration>;
};
export type DelegationGenerationChange = {
  projectId: string;
  generation: number;
  fromGeneration: number;
  retiredThrough: number;
  active: boolean;
  bindingDigest: string;
  action: "grant" | "revoke";
};
export type DelegationScopeView = {
  projectId: string;
  generation: number;
  retiredThrough: number;
  active: boolean;
  bindingDigest: string;
};
type StateWriter = (file: string, key: Buffer, scope: string, value: unknown) => void;
type Groups = Pick<ProjectGroupService, "list" | "containing" | "ownerMoveMark" | "storedHolder">;
type DelegationAudit = { store: EvidenceStore; chain: AuditChain; noteChainLag?: () => void };
type Options = {
  now?: () => number;
  writeState?: StateWriter;
  policyVersion?: number;
  onAuthorityChanged?: (changes: DelegationGenerationChange[]) => void;
  audit?: DelegationAudit;
};

const SCOPE = "permission-delegations";
const emptyState = (): Stored => ({ entries: {}, optOuts: {}, knownProjectIds: [], receipts: {}, generations: {} });
const own = <T>(map: Record<string, T>, key: string): T | undefined => Object.hasOwn(map, key) ? map[key] : undefined;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const delegationStateDigest = (state: Stored) => createHash("sha256")
  .update(canonicalJson({ entries: state.entries, optOuts: state.optOuts, knownProjectIds: state.knownProjectIds }))
  .digest("hex");
const conflict = (message: string) => new TeamError(409, "request-conflict", message);
const notFound = () => new TeamError(404, "project-group-not-found", "This project group does not exist.");
const projectIds = (group: PermissionDelegationGroup): string[] =>
  [...new Set(group.repos.flatMap(repo => repo.checkouts.map(checkout => checkout.projectId)))];

function uniqueWorkspace(found: PermissionDelegationGroup[]) {
  if (found.length === 0) throw notFound();
  if (found.length > 1)
    throw new TeamError(409, "permission-workspace-ambiguous", "Two workspaces share this id. Regroup so that the id names one workspace, or delegate every workspace.");
  return found[0]!;
}

export class PermissionDelegationService {
  private readonly file: string;
  private readonly writeState: StateWriter;
  private readonly clock: () => number;
  private readonly policyVersion: number;
  private onAuthorityChanged?: (changes: DelegationGenerationChange[]) => void;
  private readonly audit: DelegationAudit | undefined;
  private state: Stored;
  private storageState: "missing" | "loaded" | "unreadable" = "missing";
  private pendingRecoveryCheck = false;
  private uncertain = false;

  constructor(
    private readonly config: Pick<Config, "stateDir" | "projects">,
    private readonly key: Buffer,
    private readonly groups: Groups,
    options: Options = {},
  ) {
    const directory = resolve(config.stateDir, "permission-delegations");
    this.file = resolve(directory, "state.sealed");
    this.writeState = options.writeState ?? writeSealed;
    this.clock = options.now ?? Date.now;
    this.policyVersion = options.policyVersion ?? PERMISSION_POLICY_VERSION;
    this.onAuthorityChanged = options.onAuthorityChanged;
    this.audit = options.audit;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.state = this.load();
  }

  useAuthorityHook(onAuthorityChanged: (changes: DelegationGenerationChange[]) => void): void {
    this.onAuthorityChanged = onAuthorityChanged;
  }

  stateDigest(): string {
    this.settle();
    return delegationStateDigest(this.state);
  }

  checkDisk(): { ok: true; recovered: boolean } | { ok: false } {
    if (this.uncertain) return { ok: false };
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (this.storageState !== "missing") {
          this.storageState = "unreadable";
          return { ok: false };
        }
        return { ok: true, recovered: false };
      }
      this.storageState = "unreadable";
      return { ok: false };
    }
    try {
      const parsed = permissionDelegationStoredStateSchema.safeParse(unseal<unknown>(this.key, SCOPE, raw));
      if (!parsed.success) {
        this.storageState = "unreadable";
        return { ok: false };
      }
      const normalized = this.normalizeGenerations(parsed.data);
      const wasUnreadable = this.storageState === "unreadable";
      const changed = JSON.stringify(normalized) !== JSON.stringify(this.state);
      this.state = normalized;
      this.storageState = "loaded";
      if (wasUnreadable || changed) this.pendingRecoveryCheck = true;
      return { ok: true, recovered: this.pendingRecoveryCheck };
    } catch {
      this.storageState = "unreadable";
      return { ok: false };
    }
  }

  markRecoveryChecked(): void {
    this.pendingRecoveryCheck = false;
  }

  verifyReadableOnDisk(): boolean {
    return this.checkDisk().ok;
  }

  private normalizeGenerations(raw: Omit<Stored, "generations"> & { generations?: Record<string, PermissionScopeGeneration> }): Stored {
    const generations: Record<string, PermissionScopeGeneration> = {};
    if (raw.generations) {
      for (const [projectId, gen] of Object.entries(raw.generations)) {
        generations[projectId] = { ...gen };
      }
    }
    for (const [projectId, entry] of Object.entries(raw.entries)) {
      if (!own(generations, projectId)) {
        const gen = entry.delegationGen ?? 1;
        generations[projectId] = { generation: gen, active: true, retiredThrough: 0 };
      }
      if (entry.delegationGen === undefined) {
        entry.delegationGen = generations[projectId]!.generation;
      }
    }
    for (const projectId of Object.keys(raw.optOuts)) {
      if (!own(generations, projectId)) {
        generations[projectId] = { generation: 1, active: false, retiredThrough: 1 };
      }
    }
    for (const projectId of raw.knownProjectIds) {
      if (!own(generations, projectId)) {
        generations[projectId] = { generation: 1, active: false, retiredThrough: 1 };
      }
    }
    return {
      entries: raw.entries,
      optOuts: raw.optOuts,
      knownProjectIds: raw.knownProjectIds,
      receipts: raw.receipts,
      generations,
    };
  }

  private load(): Stored {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.storageState = "missing";
        return emptyState();
      }
      this.storageState = "unreadable";
      throw error;
    }

    let parsed;
    try { parsed = permissionDelegationStoredStateSchema.safeParse(unseal<unknown>(this.key, SCOPE, raw)); }
    catch { this.storageState = "unreadable"; throw new Error("Invalid permission-delegation state"); }
    if (!parsed.success) { this.storageState = "unreadable"; throw new Error("Invalid permission-delegation state"); }
    this.storageState = "loaded";
    return this.normalizeGenerations(parsed.data);
  }

  private timestamp() { return new Date(this.clock()).toISOString(); }

  private enrolled(projectId: string): Project | undefined {
    return this.config.projects.find(project => project.id === projectId);
  }

  private validEntry(projectId: string, state: Stored): PermissionCoverageEntry | undefined {
    const project = this.enrolled(projectId), entry = own(state.entries, projectId);
    if (!project || !entry || own(state.optOuts, projectId)) return undefined;
    if (entry.path !== resolve(project.path) || entry.moveMark !== this.groups.ownerMoveMark(projectId)) return undefined;
    return entry;
  }

  private allocateGrant(candidate: Stored, projectId: string): { fromGeneration: number; generation: number; retiredThrough: number } {
    const prev = own(candidate.generations, projectId);
    const fromGeneration = prev?.generation ?? 0;
    const generation = fromGeneration + 1;
    const retiredThrough = prev?.retiredThrough ?? 0;
    candidate.generations[projectId] = { generation, active: true, retiredThrough };
    return { fromGeneration, generation, retiredThrough };
  }

  private allocateRetire(candidate: Stored, projectId: string): { fromGeneration: number; generation: number; retiredThrough: number } {
    const prev = own(candidate.generations, projectId);
    const fromGeneration = prev?.generation ?? 0;
    const generation = fromGeneration + 1;
    const retiredThrough = generation;
    candidate.generations[projectId] = { generation, active: false, retiredThrough };
    return { fromGeneration, generation, retiredThrough };
  }

  private newEntry(
    project: Project,
    act: PermissionCoverageEntry["act"],
    workspaceId: string,
    actor: PermissionDelegationActor,
    at: string,
    delegationGen: number,
    direction?: string,
  ): PermissionCoverageEntry {
    return {
      projectId: project.id,
      act,
      workspaceId,
      by: actor.deviceId,
      at,
      interruptClasses: [...INTERRUPT_CLASSES],
      policyVersion: this.policyVersion,
      path: resolve(project.path),
      moveMark: this.groups.ownerMoveMark(project.id),
      delegationGen,
      ...(direction === undefined ? {} : { direction }),
    };
  }

  private bindingDigestFor(projectId: string, state: Stored): string {
    const cov = this.coverageFrom(projectId, state);
    if (cov.covered) return cov.authorityHash;
    return digest({ projectId, covered: false, reason: cov.reason, generation: own(state.generations, projectId)?.generation ?? 0 });
  }

  scopeState(projectId: string): DelegationScopeView | undefined {
    if (!this.verifyReadableOnDisk()) return undefined;
    const cov = this.coverageFrom(projectId, this.state);
    const gen = own(this.state.generations, projectId);
    const generation = cov.covered
      ? (cov.coverage.delegationGen ?? gen?.generation ?? 1)
      : (gen?.generation ?? 1);
    const retiredThrough = gen?.retiredThrough ?? (cov.covered ? 0 : generation);
    return {
      projectId,
      generation,
      retiredThrough,
      active: cov.covered && (gen?.active !== false),
      bindingDigest: this.bindingDigestFor(projectId, this.state),
    };
  }

  allScopeStates(): DelegationScopeView[] | undefined {
    if (!this.verifyReadableOnDisk()) return undefined;
    const ids = new Set<string>([
      ...Object.keys(this.state.generations),
      ...Object.keys(this.state.entries),
      ...Object.keys(this.state.optOuts),
      ...this.state.knownProjectIds,
    ]);
    const out: DelegationScopeView[] = [];
    for (const id of [...ids].sort()) {
      const view = this.scopeState(id);
      if (view) out.push(view);
    }
    return out;
  }

  private diffChanges(previous: Stored, next: Stored): DelegationGenerationChange[] {
    const ids = new Set<string>([...Object.keys(previous.generations), ...Object.keys(next.generations)]);
    const changes: DelegationGenerationChange[] = [];
    for (const projectId of [...ids].sort()) {
      const before = own(previous.generations, projectId);
      const after = own(next.generations, projectId);
      if (!after) continue;
      if (before && before.generation === after.generation && before.active === after.active) continue;
      changes.push({
        projectId,
        generation: after.generation,
        fromGeneration: before?.generation ?? 0,
        retiredThrough: after.retiredThrough,
        active: after.active,
        bindingDigest: this.bindingDigestFor(projectId, next),
        action: after.active ? "grant" : "revoke",
      });
    }
    return changes;
  }

  private remember(candidate: Stored, ids: string[]) {
    candidate.knownProjectIds = [...new Set([...candidate.knownProjectIds, ...ids])].sort();
  }

  private persist(candidate: Stored) {
    const previous = this.state;
    try {
      this.writeState(this.file, this.key, SCOPE, candidate);
    } catch (error) {
      this.uncertain = true;
      throw error;
    }
    this.state = candidate;
    this.storageState = "loaded";
    const changes = this.diffChanges(previous, candidate);
    if (changes.length > 0) this.onAuthorityChanged?.(changes);
  }

  private settle() {
    if (!this.uncertain) return;
    this.state = this.load();
    this.uncertain = false;
  }

  private replay<T>(requestId: string, fingerprint: string): T | undefined {
    const receipt = own(this.state.receipts, requestId);
    if (!receipt) return undefined;
    if (receipt.fingerprint !== fingerprint) throw conflict("This request ID belongs to a different permission-delegation action.");
    return structuredClone(receipt.result) as T;
  }

  private record<T>(
    candidate: Stored,
    requestId: string,
    fingerprint: string,
    result: T,
    meta?: { act: string; projectIds: string[]; actorId: string },
  ): T {
    candidate.receipts[requestId] = { fingerprint, result: structuredClone(result) };
    const fromDigest = delegationStateDigest(this.state);
    const toDigest = delegationStateDigest(candidate);
    const detail = {
      v: 1,
      requestId,
      projectIds: meta?.projectIds ?? [],
      act: meta?.act ?? "mutate",
      fromDigest,
      toDigest,
    };
    const actor = meta?.actorId ? { kind: "device" as const, id: meta.actorId } : { kind: "host" as const, id: "host" };
    if (this.audit) {
      try {
        this.audit.store.write(tx => {
          this.audit!.chain.appendInTx(tx, {
            action: "permission.delegation.intent",
            actor,
            object: { kind: "delegation", id: requestId },
            detail,
          });
        });
      } catch {
        throw new TeamError(503, "audit-unavailable", "The host could not record the permission delegation intent. Nothing changed.");
      }
    }
    this.persist(candidate);
    if (this.audit) {
      try {
        this.audit.store.write(tx => {
          this.audit!.chain.appendInTx(tx, {
            action: "permission.delegation.applied",
            actor,
            object: { kind: "delegation", id: requestId },
            detail,
          });
        });
      } catch {
        this.audit.noteChainLag?.();
      }
    }
    return structuredClone(result);
  }

  private fingerprint(action: string, target: string | undefined, request: unknown, actor: PermissionDelegationActor) {
    return digest({ action, target, request, actor });
  }

  private target(id: string, state: Stored, listed: PermissionDelegationGroup[] = this.groups.list().groups) {
    const away = Object.keys(state.entries).filter(projectId => !this.enrolled(projectId));
    const namesake = away.filter(projectId => projectId === id && this.groups.storedHolder(projectId) === undefined);
    let found = listed.filter(group => group.id === id);
    if (found.length === 0 && namesake.length === 0) {
      const holder = this.enrolled(id) ? undefined : this.groups.storedHolder(id);
      found = listed.filter(group => projectIds(group).includes(id) || (!group.implicit && group.id === holder));
    }
    const stored = new Set(found.filter(group => !group.implicit).map(group => group.id));
    const held = away.filter(projectId => stored.has(this.groups.storedHolder(projectId) ?? ""));
    return { found, absent: [...namesake, ...held] };
  }

  private endEntries(candidate: Stored, ids: string[]) {
    for (const projectId of ids) {
      const had = Boolean(own(candidate.entries, projectId)) || own(candidate.generations, projectId)?.active === true;
      delete candidate.entries[projectId];
      if (had) this.allocateRetire(candidate, projectId);
    }
  }

  private members(group: PermissionDelegationGroup) {
    return projectIds(group).filter(projectId => this.enrolled(projectId));
  }

  private directionForDelegate(candidate: Stored, memberIds: string[], direction: string | null | undefined) {
    if (direction !== undefined) return direction ?? undefined;
    const existing = [...new Set(memberIds.flatMap(projectId => {
      const entry = this.validEntry(projectId, candidate);
      return entry ? [entry.direction ?? null] : [];
    }))];
    if (existing.length > 1)
      throw new TeamError(409, "permission-delegation-direction-conflict", "Covered projects have different direction text. Supply an explicit direction to delegate.");
    return existing[0] ?? undefined;
  }

  private applyDelegate(
    candidate: Stored,
    group: PermissionDelegationGroup,
    direction: string | null | undefined,
    actor: PermissionDelegationActor,
    at: string,
  ): string[] {
    const memberIds = this.members(group);
    const selectedDirection = this.directionForDelegate(candidate, memberIds, direction);
    const replaced: string[] = [];
    this.remember(candidate, memberIds);
    for (const projectId of memberIds) {
      if (own(candidate.optOuts, projectId)) {
        delete candidate.optOuts[projectId];
        replaced.push(projectId);
      }
      const { generation } = this.allocateGrant(candidate, projectId);
      candidate.entries[projectId] = this.newEntry(this.enrolled(projectId)!, "delegate", group.id, actor, at, generation, selectedDirection);
    }
    return replaced;
  }

  private projectView(projectId: string, state: Stored): WorkspaceDelegationProjectView {
    const project = this.enrolled(projectId)!;
    if (own(state.optOuts, projectId)) return { projectId, name: project.name, state: "opt-out" };
    const entry = this.validEntry(projectId, state);
    return entry
      ? { projectId, name: project.name, state: "covered", act: entry.act, at: entry.at }
      : { projectId, name: project.name, state: "not-covered" };
  }

  private view(group: PermissionDelegationGroup, state: Stored): WorkspaceDelegationView {
    const ids = this.members(group);
    const covered = ids.flatMap(projectId => this.validEntry(projectId, state) ?? []);
    const stateName = ids.length > 0 && covered.length === ids.length
      ? "delegated"
      : covered.length > 0 ? "partly-delegated" : "not-delegated";
    const directions = [...new Set(covered.map(entry => entry.direction ?? null))];
    const direction = directions.length === 1 ? directions[0] : undefined;
    return {
      workspaceId: group.id,
      name: group.name,
      state: stateName,
      ...(direction === undefined || direction === null ? {} : { direction }),
      projects: ids.map(projectId => this.projectView(projectId, state)),
    };
  }

  private coverageFrom(projectId: string, state: Stored): CoverageResult {
    if (!this.enrolled(projectId)) return { covered: false, projectId, reason: "unknown-project" };
    if (own(state.optOuts, projectId)) return { covered: false, projectId, reason: "opt-out" };
    const entry = this.validEntry(projectId, state);
    const holder = entry && this.groups.containing(projectId);
    if (!entry || !holder) return { covered: false, projectId, reason: "not-covered" };
    const classes = interruptClassesInForce(entry.interruptClasses);
    const delegationGen = entry.delegationGen ?? own(state.generations, projectId)?.generation ?? 1;
    return {
      covered: true,
      projectId,
      workspaceId: holder.id,
      coverage: structuredClone(entry),
      interruptClasses: classes,
      authorityHash: digest({
        version: 2,
        pinnedPolicyVersion: entry.policyVersion,
        policyVersionInForce: this.policyVersion,
        interruptClasses: classes,
        direction: entry.direction ?? null,
        delegationGen,
        path: entry.path,
        moveMark: entry.moveMark,
      }),
    };
  }

  delegate(
    workspaceId: string,
    input: { requestId: string; direction?: string | null },
    actorInput: { deviceId: string },
  ): { view: WorkspaceDelegationView; replacedOptOuts: string[] } {
    this.settle();
    const request = permissionDelegationRequestSchema.parse(input);
    const actor = permissionDelegationActorSchema.parse(actorInput);
    const fingerprint = this.fingerprint("delegate", workspaceId, request, actor);
    const replay = this.replay<{ view: WorkspaceDelegationView; replacedOptOuts: string[] }>(request.requestId, fingerprint);
    if (replay) return replay;

    const candidate = structuredClone(this.state);
    const { found, absent } = this.target(workspaceId, candidate);
    const group = uniqueWorkspace(found);
    const replacedOptOuts = this.applyDelegate(candidate, group, request.direction, actor, this.timestamp());
    this.endEntries(candidate, absent);
    return this.record(candidate, request.requestId, fingerprint, {
      view: this.view(group, candidate),
      replacedOptOuts: replacedOptOuts.sort(),
    }, { act: "delegate", projectIds: this.members(group), actorId: actor.deviceId });
  }

  delegateBatch<M>(
    input: { requestId: string; fingerprint: string } & (
      PermissionDelegationBatch<M> | { prepare: (workspaces: WorkspaceDelegationView[]) => PermissionDelegationBatch<M> }
    ),
    actorInput: { deviceId: string },
  ): PermissionDelegationBatchResult<M> & { replayed: boolean } {
    this.settle();
    const request = permissionDelegationBatchIdentitySchema.parse({ requestId: input.requestId, fingerprint: input.fingerprint });
    const actor = permissionDelegationActorSchema.parse(actorInput);
    const fingerprint = this.fingerprint("delegateBatch", undefined, request, actor);
    const replay = this.replay<PermissionDelegationBatchResult<M>>(request.requestId, fingerprint);
    if (replay) return { ...replay, replayed: true };

    const listed = this.groups.list().groups;
    const batch = "prepare" in input ? input.prepare(listed.map(group => this.view(group, this.state))) : input;
    const targets = permissionDelegationBatchTargetsSchema.parse(batch.workspaces);
    const seen = new Set<string>();
    const resolved = targets.map(({ workspaceId, direction }) => {
      const { found, absent } = this.target(workspaceId, this.state, listed);
      const group = uniqueWorkspace(found);
      if (group.id !== workspaceId) throw notFound();
      if (seen.has(workspaceId)) throw new TeamError(409, "permission-workspace-ambiguous", "List each workspace only once.");
      seen.add(workspaceId);
      return { group, direction, absent };
    });
    const candidate = structuredClone(this.state);
    const at = this.timestamp();
    const replacedOptOuts: string[] = [];
    for (const { group, direction, absent } of resolved) {
      replacedOptOuts.push(...this.applyDelegate(candidate, group, direction, actor, at));
      this.endEntries(candidate, absent);
    }
    const result = this.record(candidate, request.requestId, fingerprint, {
      views: resolved.map(({ group }) => this.view(group, candidate)),
      replacedOptOuts: replacedOptOuts.sort(),
      metadata: batch.metadata,
    });
    return { ...result, replayed: false };
  }

  delegateAll(
    input: { requestId: string; direction?: string | null },
    actorInput: { deviceId: string },
  ): { views: WorkspaceDelegationView[]; replacedOptOuts: string[] } {
    this.settle();
    const request = permissionDelegationRequestSchema.parse(input);
    const actor = permissionDelegationActorSchema.parse(actorInput);
    const fingerprint = this.fingerprint("delegateAll", undefined, request, actor);
    const replay = this.replay<{ views: WorkspaceDelegationView[]; replacedOptOuts: string[] }>(request.requestId, fingerprint);
    if (replay) return replay;

    const groups = this.groups.list().groups as PermissionDelegationGroup[];
    const candidate = structuredClone(this.state);
    const at = this.timestamp();
    const replacedOptOuts: string[] = [];
    for (const group of groups)
      replacedOptOuts.push(...this.applyDelegate(candidate, group, request.direction, actor, at));
    this.endEntries(candidate, Object.keys(candidate.entries).filter(projectId => !this.enrolled(projectId)));
    return this.record(candidate, request.requestId, fingerprint, {
      views: groups.map(group => this.view(group, candidate)),
      replacedOptOuts: [...new Set(replacedOptOuts)].sort(),
    }, { act: "delegateAll", projectIds: Object.keys(candidate.entries).sort(), actorId: actor.deviceId });
  }

  coverProject(
    projectId: string,
    input: { requestId: string },
    actorInput: { deviceId: string },
  ): CoverageResult {
    this.settle();
    const request = permissionDelegationMutationRequestSchema.parse(input);
    const actor = permissionDelegationActorSchema.parse(actorInput);
    const fingerprint = this.fingerprint("coverProject", projectId, request, actor);
    const replay = this.replay<CoverageResult>(request.requestId, fingerprint);
    if (replay) return replay;
    const project = this.enrolled(projectId);
    if (!project) throw new TeamError(404, "unknown-project", "The selected project is not configured on this host.");

    const candidate = structuredClone(this.state);
    if (!candidate.knownProjectIds.includes(projectId)) {
      const holder = this.groups.containing(projectId);
      if (!holder) throw new TeamError(409, "project-workspace-unavailable", "The selected project has no current workspace.");
      this.remember(candidate, [projectId]);
      const { generation } = this.allocateGrant(candidate, projectId);
      candidate.entries[projectId] = this.newEntry(project, "onboarding", holder.id, actor, this.timestamp(), generation);
    }
    return this.record(candidate, request.requestId, fingerprint, this.coverageFrom(projectId, candidate),
      { act: "coverProject", projectIds: [projectId], actorId: actor.deviceId });
  }

  optOut(projectId: string, input: { requestId: string }, actorInput: { deviceId: string }): CoverageResult {
    this.settle();
    const request = permissionDelegationMutationRequestSchema.parse(input);
    const actor = permissionDelegationActorSchema.parse(actorInput);
    const fingerprint = this.fingerprint("optOut", projectId, request, actor);
    const replay = this.replay<CoverageResult>(request.requestId, fingerprint);
    if (replay) return replay;
    if (!this.enrolled(projectId)) throw new TeamError(404, "unknown-project", "The selected project is not configured on this host.");

    const candidate = structuredClone(this.state);
    delete candidate.entries[projectId];
    this.remember(candidate, [projectId]);
    this.allocateRetire(candidate, projectId);
    candidate.optOuts[projectId] = { projectId, by: actor.deviceId, at: this.timestamp() };
    return this.record(candidate, request.requestId, fingerprint, this.coverageFrom(projectId, candidate),
      { act: "optOut", projectIds: [projectId], actorId: actor.deviceId });
  }

  revoke(workspaceId: string, input: { requestId: string }, actorInput: { deviceId: string }): WorkspaceDelegationView {
    this.settle();
    const request = permissionDelegationMutationRequestSchema.parse(input);
    const actor = permissionDelegationActorSchema.parse(actorInput);
    const fingerprint = this.fingerprint("revoke", workspaceId, request, actor);
    const replay = this.replay<WorkspaceDelegationView>(request.requestId, fingerprint);
    if (replay) return replay;

    const candidate = structuredClone(this.state);
    const { found, absent } = this.target(workspaceId, candidate);
    this.endEntries(candidate, absent);
    if (found.length === 0) {
      if (absent.length === 0) throw notFound();
      return this.record<WorkspaceDelegationView>(candidate, request.requestId, fingerprint,
        { workspaceId, name: workspaceId, state: "not-delegated", projects: [] },
        { act: "revoke", projectIds: absent, actorId: actor.deviceId });
    }
    const group = { ...found[0]!, repos: found.flatMap(workspace => workspace.repos) };
    const memberIds = this.members(group);
    this.remember(candidate, memberIds);
    this.endEntries(candidate, memberIds);
    return this.record(candidate, request.requestId, fingerprint, this.view(group, candidate),
      { act: "revoke", projectIds: [...new Set([...memberIds, ...absent])].sort(), actorId: actor.deviceId });
  }

  coverage(projectId: string): CoverageResult {
    this.settle();
    return this.coverageFrom(projectId, this.state);
  }

  status(): WorkspaceDelegationView[] {
    this.settle();
    return (this.groups.list().groups as PermissionDelegationGroup[]).map(group => this.view(group, this.state));
  }

  statusFor(role: string) {
    const workspaces = this.status();
    return role === "owner" ? { workspaces, savedProjectGrants: Object.keys(this.state.entries).length } : { workspaces };
  }
}
