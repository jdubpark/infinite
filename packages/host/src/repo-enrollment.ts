import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { validateLinearConfig } from "./config.js";
import { missingTeamExecutionIdentity, type Config, type Project } from "./types.js";
import { projectSourceSchema, teamProjectSchema, type ProjectSource, type TeamCommand } from "./team-types.js";
import { TeamError, teamCommand } from "./team-workspace.js";
import { unsealWith, writeSealed } from "./vault.js";
import { homeRelativePath } from "./mirrored-projects.js";
import { autonomyReady, evaluatorOverlaps, type NotReady } from "./evaluator-profiles.js";
import { autonomyModeSchema, autonomyOf, enrollmentAutonomy, type AutonomyMode, type AutonomySource } from "./autonomy.js";
import type { EffectGate } from "./authority/effect-gate.js";
import { normalizeGenerationFloor } from "./authority/types.js";

const enrollmentTeamSchema = teamProjectSchema;
const enrollmentLinearSchema = z.object({ teamId: z.uuid(), projectId: z.uuid().optional() }).strict();
export const repoEnrollmentRequestSchema = z.object({
  requestId: z.uuid(),
  revision: z.number().int().min(0),
  team: enrollmentTeamSchema,
  linear: z.union([enrollmentLinearSchema, z.null()]).optional(),
  teamwork: z.union([z.string().refine(homeRelativePath), z.null()]).optional(),
  source: projectSourceSchema.optional(),
  autonomy: autonomyModeSchema.optional(),
  permissionOptOut: z.literal(true).optional(),
}).strict().refine(request => !(request.permissionOptOut && request.team.permissions), {
  path: ["permissionOptOut"], message: "An opt-out cannot carry a permission policy.",
});
export type RepoEnrollmentRequest = z.infer<typeof repoEnrollmentRequestSchema>;
export type RepoEnrollmentHooks = { beforeWrite?: () => void };

export const autonomyChangeSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1), mode: autonomyModeSchema }).strict();
export type AutonomyChange = z.infer<typeof autonomyChangeSchema>;

export interface RepoEnrollmentView {
  id: string;
  name: string;
  path: string;
  team?: z.infer<typeof enrollmentTeamSchema>;
  linear?: z.infer<typeof enrollmentLinearSchema>;
  teamwork?: string | null;
  source?: ProjectSource;
  revision: number;
  execution: "cloud" | "local";
  hostSetup: { ready: boolean; missing: string[] };
  autonomy: AutonomyMode;
  autonomySource: AutonomySource;
  autonomyReady: boolean; autonomyReason?: NotReady;
  evaluatorOverlaps: string[];
}

interface StoredEnrollment {
  path: string;
  team: z.infer<typeof enrollmentTeamSchema>;
  linear?: z.infer<typeof enrollmentLinearSchema> | null;
  teamwork?: string | null;
  source?: ProjectSource;
  autonomy?: AutonomyMode;
  revision: number;
}
interface Receipt { fingerprint: string; projectId: string; path: string; response: RepoEnrollmentView; created?: true }
export interface EnrollmentGeneration {
  generation: number;
  active: boolean;
  retiredThrough: number;
  pathDigest: string;
}
export interface EnrollmentChangeEvent {
  projectId: string;
  generation: number;
  fromGeneration: number;
  retiredThrough: number;
  active: boolean;
  pathDigest: string;
  action: "grant" | "update" | "retire";
}
export interface PendingEnrollmentRetirement {
  path: string;
  startedAt: string;
}
interface EnrollmentStore {
  version: 2;
  projects: Record<string, StoredEnrollment>;
  requests: Record<string, Receipt>;
  generations: Record<string, EnrollmentGeneration>;
  pendingRetirements?: Record<string, PendingEnrollmentRetirement>;
}
interface Options {
  isBusy?: (projectId: string, correction: boolean) => boolean | Promise<boolean>;
  correctionBlocker?: (projectId: string) => string | undefined;
  corrected?: (projectId: string, changed: string) => void;
  effectGate?: EffectGate;
  onEnrollmentChanged?: (event: EnrollmentChangeEvent) => void;
}
const CORRECTABLE: ReadonlySet<string> = new Set(["team.checks", "team.setup"]);
const changedFields = (before: object, after: object) => [...new Set([...Object.keys(before), ...Object.keys(after)])]
  .filter(field => !isDeepStrictEqual(Reflect.get(before, field), Reflect.get(after, field)));

const emptyStore = (): EnrollmentStore => ({ version: 2, projects: {}, requests: {}, generations: {} });
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isSafeKey = (key: string) => key !== "__proto__" && key !== "constructor" && key !== "prototype" && !(key in Object.prototype);
const pathHash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function parseEnrollmentStore(value: unknown): EnrollmentStore {
  if (!isPlainRecord(value) || (value.version !== 1 && value.version !== 2) || !isPlainRecord(value.projects) || !isPlainRecord(value.requests)) {
    throw new Error("Unsupported repository enrollment store");
  }
  if (value.version === 2 && !isPlainRecord(value.generations)) {
    throw new Error("Unsupported repository enrollment store");
  }
  const projects: Record<string, StoredEnrollment> = {};
  for (const [id, entry] of Object.entries(value.projects)) {
    if (!isSafeKey(id)) throw new Error("Unsupported repository enrollment store");
    if (
      !isPlainRecord(entry)
      || typeof entry.path !== "string"
      || !isPlainRecord(entry.team)
      || typeof entry.revision !== "number"
      || !Number.isInteger(entry.revision)
      || entry.revision < 0
      || (entry.linear !== undefined && entry.linear !== null && (!isPlainRecord(entry.linear) || typeof entry.linear.teamId !== "string" || (entry.linear.projectId !== undefined && typeof entry.linear.projectId !== "string")))
      || (entry.source !== undefined && !isPlainRecord(entry.source))
    ) {
      throw new Error("Unsupported repository enrollment store");
    }
    const stored: StoredEnrollment = {
      path: entry.path,
      team: entry.team as StoredEnrollment["team"],
      revision: entry.revision,
    };
    if (Object.hasOwn(entry, "linear")) stored.linear = entry.linear as StoredEnrollment["linear"];
    if (Object.hasOwn(entry, "teamwork")) stored.teamwork = entry.teamwork as StoredEnrollment["teamwork"];
    if (Object.hasOwn(entry, "source")) stored.source = entry.source as StoredEnrollment["source"];
    if (Object.hasOwn(entry, "autonomy")) stored.autonomy = entry.autonomy as StoredEnrollment["autonomy"];
    projects[id] = stored;
  }
  const requests: Record<string, Receipt> = {};
  for (const [requestId, receipt] of Object.entries(value.requests)) {
    if (!isSafeKey(requestId)) throw new Error("Unsupported repository enrollment store");
    if (
      !isPlainRecord(receipt)
      || typeof receipt.fingerprint !== "string"
      || typeof receipt.projectId !== "string"
      || typeof receipt.path !== "string"
      || !isPlainRecord(receipt.response)
      || (receipt.created !== undefined && receipt.created !== true)
    ) {
      throw new Error("Unsupported repository enrollment store");
    }
    const storedReceipt: Receipt = {
      fingerprint: receipt.fingerprint,
      projectId: receipt.projectId,
      path: receipt.path,
      response: receipt.response as unknown as RepoEnrollmentView,
    };
    if (receipt.created === true) storedReceipt.created = true;
    requests[requestId] = storedReceipt;
  }
  const generations: Record<string, EnrollmentGeneration> = {};
  if (value.version === 2) {
    for (const [id, entry] of Object.entries(value.generations as Record<string, unknown>)) {
      if (!isSafeKey(id)) throw new Error("Unsupported repository enrollment store");
      if (
        !isPlainRecord(entry)
        || typeof entry.generation !== "number"
        || !Number.isInteger(entry.generation)
        || entry.generation < 1
        || typeof entry.active !== "boolean"
        || typeof entry.retiredThrough !== "number"
        || !Number.isInteger(entry.retiredThrough)
        || entry.retiredThrough < 0
        || typeof entry.pathDigest !== "string"
        || !/^[a-f0-9]{64}$/.test(entry.pathDigest)
      ) {
        throw new Error("Unsupported repository enrollment store");
      }
      generations[id] = {
        generation: entry.generation,
        active: entry.active,
        retiredThrough: entry.retiredThrough,
        pathDigest: entry.pathDigest,
      };
    }
  } else {
    for (const [id, entry] of Object.entries(projects)) {
      generations[id] = {
        generation: Math.max(1, entry.revision),
        active: true,
        retiredThrough: 0,
        pathDigest: pathHash(entry.path),
      };
    }
  }
  const pendingRetirements: Record<string, PendingEnrollmentRetirement> = {};
  if (value.version === 2 && value.pendingRetirements !== undefined) {
    if (!isPlainRecord(value.pendingRetirements)) throw new Error("Unsupported repository enrollment store");
    for (const [id, entry] of Object.entries(value.pendingRetirements)) {
      if (!isSafeKey(id) || !isPlainRecord(entry) || typeof entry.path !== "string" || typeof entry.startedAt !== "string") {
        throw new Error("Unsupported repository enrollment store");
      }
      pendingRetirements[id] = { path: entry.path, startedAt: entry.startedAt };
    }
  }
  return {
    version: 2,
    projects,
    requests,
    generations,
    ...(Object.keys(pendingRetirements).length > 0 ? { pendingRetirements } : {}),
  };
}
const canonicalPath = (path: string) => realpathSync(resolve(path));
const fingerprint = (value: RepoEnrollmentRequest) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function assertTeamworkPath(config: Config, path: string) {
  const home = canonicalMissing(resolve(config.sync?.homeDir ?? homedir()));
  const target = resolve(path);
  if (target === home || !target.startsWith(home.endsWith(sep) ? home : `${home}${sep}`))
    throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder must be below the sync home directory.");
  let current = home;
  for (const part of relative(home, target).split(sep)) {
    current = join(current, part);
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) throw new TeamError(409, "teamwork-path-symlink", "The teamwork folder cannot contain a symbolic link.");
      if (!info.isDirectory()) throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder path contains a non-directory component.");
    } catch (error) {
      if (error instanceof TeamError || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const comparable = (value: string) => { try { return canonicalMissing(resolve(value)); } catch { return resolve(value); } };
  const conflicts = [...config.projects.map(project => project.path), config.stateDir, config.runDir, config.socketDir, config.keyFile,
    config.teams?.workspaceDir, config.linear?.apiKeyFile, config.push?.accessTokenFile,
    config.remote?.relay?.tokenFile, config.summaries?.apiKeyFile, config.jev?.apiKeyFile].filter((value): value is string => Boolean(value));
  const overlaps = (left: string, right: string) => {
    const rel = relative(left, right);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  if (conflicts.some(value => { const other = comparable(value); return overlaps(target, other) || overlaps(other, target); }))
    throw new TeamError(409, "teamwork-path-conflict", "The teamwork folder overlaps a project or protected host path.");
}

function canonicalMissing(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(canonicalMissing(dirname(path)), basename(path));
  }
}

export class RepoEnrollmentService {
  private readonly file: string;
  private store: EnrollmentStore;
  private storageState: "missing" | "loaded" | "unreadable";
  private pendingRecoveryCheck = false;
  private readonly projectLocks = new Map<string, Promise<unknown>>();
  private effectGate?: EffectGate;
  private onEnrollmentChanged?: (event: EnrollmentChangeEvent) => void;

  constructor(private readonly config: Config, private readonly key: Buffer, private readonly options: Options = {}) {
    this.file = join(config.stateDir, "repo-enrollments.sealed");
    this.effectGate = options.effectGate;
    this.onEnrollmentChanged = options.onEnrollmentChanged;
    if (existsSync(this.file)) {
      this.store = unsealWith(key, "repo-enrollments", readFileSync(this.file, "utf8"), parseEnrollmentStore);
      this.storageState = "loaded";
    } else {
      this.store = emptyStore();
      this.storageState = "missing";
    }
    this.applyOverlays();
  }

  useAuthorityHooks(hooks: { effectGate?: EffectGate; onEnrollmentChanged?: (event: EnrollmentChangeEvent) => void }): void {
    if (hooks.effectGate !== undefined) this.effectGate = hooks.effectGate;
    if (hooks.onEnrollmentChanged !== undefined) this.onEnrollmentChanged = hooks.onEnrollmentChanged;
  }

  checkDisk(): { ok: true; recovered: boolean } | { ok: false } {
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
      const parsed = unsealWith(this.key, "repo-enrollments", raw, parseEnrollmentStore);
      const wasUnreadable = this.storageState === "unreadable";
      const changed = JSON.stringify(parsed) !== JSON.stringify(this.store);
      this.store = parsed;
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

  private writeStore(next: EnrollmentStore): void {
    writeSealed(this.file, this.key, "repo-enrollments", next);
    this.store = next;
    this.storageState = "loaded";
  }

  listPendingRetirements(): Array<{ projectId: string; path: string; startedAt: string }> {
    return Object.entries(this.store.pendingRetirements ?? {}).map(([projectId, item]) => ({
      projectId,
      path: item.path,
      startedAt: item.startedAt,
    }));
  }

  beginRetire(projectId: string, resolvedPath?: string): EnrollmentChangeEvent {
    const prev = Object.hasOwn(this.store.generations, projectId) ? this.store.generations[projectId] : undefined;
    const saved = Object.hasOwn(this.store.projects, projectId) ? this.store.projects[projectId] : undefined;
    const configured = this.config.projects.find(item => item.id === projectId);
    let effectivePath = resolvedPath;
    if (!effectivePath && configured) {
      try { effectivePath = canonicalPath(configured.path); } catch { effectivePath = configured.path; }
    }
    const pathDigest = effectivePath
      ? pathHash(effectivePath)
      : prev?.pathDigest ?? (saved ? pathHash(saved.path) : pathHash(projectId));
    const fromGeneration = prev?.generation ?? Math.max(1, saved?.revision ?? 1);
    const normalized = normalizeGenerationFloor(fromGeneration + 1, fromGeneration + 1, false, fromGeneration + 1);
    const entry: EnrollmentGeneration = {
      generation: normalized.generation,
      active: false,
      retiredThrough: normalized.retiredThrough,
      pathDigest,
    };
    const nextPending: Record<string, PendingEnrollmentRetirement> = {
      ...(this.store.pendingRetirements ?? {}),
      [projectId]: { path: effectivePath ?? saved?.path ?? projectId, startedAt: new Date().toISOString() },
    };
    const next: EnrollmentStore = {
      version: 2,
      projects: { ...this.store.projects },
      requests: { ...this.store.requests },
      generations: { ...this.store.generations, [projectId]: entry },
      pendingRetirements: nextPending,
    };
    this.writeStore(next);
    const event: EnrollmentChangeEvent = {
      projectId,
      generation: normalized.generation,
      fromGeneration,
      retiredThrough: normalized.retiredThrough,
      active: false,
      pathDigest,
      action: "retire",
    };
    this.onEnrollmentChanged?.(event);
    return event;
  }

  completeRetire(projectId: string): void {
    if (!this.store.pendingRetirements || !Object.hasOwn(this.store.pendingRetirements, projectId)) return;
    const remaining = { ...this.store.pendingRetirements };
    delete remaining[projectId];
    const next: EnrollmentStore = {
      version: 2,
      projects: { ...this.store.projects },
      requests: { ...this.store.requests },
      generations: { ...this.store.generations },
      ...(Object.keys(remaining).length > 0 ? { pendingRetirements: remaining } : {}),
    };
    this.writeStore(next);
  }

  reconcileBindings(skipProjectIds?: ReadonlySet<string>): EnrollmentChangeEvent[] {
    if (!this.checkDisk().ok) return [];
    const events: EnrollmentChangeEvent[] = [];
    const configuredById = new Map(this.config.projects.map(project => [project.id, project]));
    const ids = new Set<string>([
      ...Object.keys(this.store.generations),
      ...Object.keys(this.store.projects),
      ...configuredById.keys(),
    ]);
    for (const projectId of ids) {
      if (skipProjectIds?.has(projectId)) continue;
      const configured = configuredById.get(projectId);
      const savedGen = Object.hasOwn(this.store.generations, projectId) ? this.store.generations[projectId] : undefined;
      const saved = Object.hasOwn(this.store.projects, projectId) ? this.store.projects[projectId] : undefined;
      if (!configured) {
        if (savedGen?.active) events.push(this.retire(projectId));
        continue;
      }
      let resolvedPath: string;
      try { resolvedPath = canonicalPath(configured.path); }
      catch {
        if (savedGen?.active) events.push(this.retire(projectId));
        continue;
      }
      const liveDigest = pathHash(resolvedPath);
      if (saved && saved.path !== resolvedPath) {
        if (!savedGen || savedGen.active || savedGen.pathDigest !== liveDigest) {
          events.push(this.retire(projectId, resolvedPath));
        }
        continue;
      }
      if (savedGen && savedGen.active && savedGen.pathDigest !== liveDigest) {
        events.push(this.retire(projectId, resolvedPath));
      }
    }
    return events;
  }

  scopeState(projectId: string): (EnrollmentGeneration & { projectId: string; revision: number }) | undefined {
    if (!this.verifyReadableOnDisk()) return undefined;
    const savedGen = Object.hasOwn(this.store.generations, projectId) ? this.store.generations[projectId] : undefined;
    const saved = Object.hasOwn(this.store.projects, projectId) ? this.store.projects[projectId] : undefined;
    const configured = this.config.projects.find(item => item.id === projectId);
    if (!configured) {
      if (!savedGen) return undefined;
      const norm = normalizeGenerationFloor(savedGen.generation, 1, false, savedGen.retiredThrough);
      return { projectId, ...savedGen, ...norm, active: false, revision: saved?.revision ?? 0 };
    }
    let resolvedPath: string;
    try { resolvedPath = canonicalPath(configured.path); }
    catch {
      if (!savedGen) return undefined;
      const norm = normalizeGenerationFloor(savedGen.generation, Math.max(1, saved?.revision ?? 1), false, savedGen.retiredThrough);
      return { projectId, ...savedGen, ...norm, active: false, revision: saved?.revision ?? 0 };
    }
    const liveDigest = pathHash(resolvedPath);
    if (saved && saved.path !== resolvedPath) {
      const norm = normalizeGenerationFloor(savedGen?.generation, Math.max(1, saved.revision), false, savedGen?.retiredThrough);
      return {
        projectId,
        generation: norm.generation,
        active: false,
        retiredThrough: norm.retiredThrough,
        pathDigest: liveDigest,
        revision: saved.revision,
      };
    }
    if (savedGen) {
      const active = savedGen.active && savedGen.pathDigest === liveDigest;
      const norm = normalizeGenerationFloor(savedGen.generation, Math.max(1, saved?.revision ?? 1), active, savedGen.retiredThrough);
      return {
        projectId,
        generation: norm.generation,
        active,
        retiredThrough: norm.retiredThrough,
        pathDigest: liveDigest,
        revision: saved?.revision ?? 0,
      };
    }
    const norm = normalizeGenerationFloor(undefined, Math.max(1, saved?.revision ?? 1), true, 0);
    return {
      projectId,
      generation: norm.generation,
      active: true,
      retiredThrough: norm.retiredThrough,
      pathDigest: liveDigest,
      revision: saved?.revision ?? 0,
    };
  }

  rawSealedScopeStates(): Array<EnrollmentGeneration & { projectId: string; revision: number }> | undefined {
    if (!this.verifyReadableOnDisk()) return undefined;
    const ids = new Set<string>([
      ...Object.keys(this.store.generations),
      ...Object.keys(this.store.projects),
      ...this.config.projects.map(project => project.id),
    ]);
    const out: Array<EnrollmentGeneration & { projectId: string; revision: number }> = [];
    for (const id of [...ids].sort()) {
      const state = this.scopeState(id);
      if (state) out.push(state);
    }
    return out;
  }

  allScopeStates(): Array<EnrollmentGeneration & { projectId: string; revision: number }> | undefined {
    return this.rawSealedScopeStates();
  }

  retire(projectId: string, resolvedPath?: string): EnrollmentChangeEvent {
    const prev = Object.hasOwn(this.store.generations, projectId) ? this.store.generations[projectId] : undefined;
    const saved = Object.hasOwn(this.store.projects, projectId) ? this.store.projects[projectId] : undefined;
    const configured = this.config.projects.find(item => item.id === projectId);
    let pathDigest = resolvedPath
      ? pathHash(resolvedPath)
      : prev?.pathDigest ?? (saved ? pathHash(saved.path) : pathHash(projectId));
    if (!resolvedPath && configured) {
      try { pathDigest = pathHash(canonicalPath(configured.path)); } catch {}
    }
    const fromGeneration = prev?.generation ?? Math.max(1, saved?.revision ?? 1);
    const normalized = normalizeGenerationFloor(fromGeneration + 1, fromGeneration + 1, false, fromGeneration + 1);
    const entry: EnrollmentGeneration = {
      generation: normalized.generation,
      active: false,
      retiredThrough: normalized.retiredThrough,
      pathDigest,
    };
    const next: EnrollmentStore = {
      version: 2,
      projects: { ...this.store.projects },
      requests: { ...this.store.requests },
      generations: { ...this.store.generations, [projectId]: entry },
      ...(this.store.pendingRetirements ? { pendingRetirements: { ...this.store.pendingRetirements } } : {}),
    };
    this.writeStore(next);
    const event: EnrollmentChangeEvent = {
      projectId,
      generation: normalized.generation,
      fromGeneration,
      retiredThrough: normalized.retiredThrough,
      active: false,
      pathDigest,
      action: "retire",
    };
    this.onEnrollmentChanged?.(event);
    return event;
  }

  get(projectId: string): RepoEnrollmentView {
    const project = this.project(projectId);
    const saved = this.store.projects[projectId];
    this.assertPathBinding(project, saved);
    this.assertProjectPathAllowed(this.projectPath(project));
    return this.view(project, saved?.revision ?? 0, saved);
  }

  verifyBinding(projectId: string): { ok: true; revision: number } | { ok: false } {
    try {
      const matches = this.config.projects.filter(item => item.id === projectId);
      if (matches.length !== 1) return { ok: false };
      const project = matches[0]!;
      const saved = this.store.projects[projectId];
      if (!saved) return { ok: false };
      const path = this.projectPath(project);
      if (saved.path !== path) return { ok: false };
      this.assertProjectPathAllowed(path);
      return { ok: true, revision: saved.revision };
    } catch {
      return { ok: false };
    }
  }

  async put(projectId: string, input: RepoEnrollmentRequest): Promise<RepoEnrollmentView> {
    return (await this.enroll(projectId, input)).view;
  }

  async enroll(projectId: string, input: RepoEnrollmentRequest, hooks: RepoEnrollmentHooks = {}): Promise<{ view: RepoEnrollmentView; first: boolean }> {
    return this.serialized(projectId, () => {
      if (!this.effectGate) return this.putLocked(projectId, input, hooks);
      return this.effectGate.withExclusiveBarrier([{ kind: "enrollment", scopeId: projectId }], {
        mutate: () => this.putLocked(projectId, input, hooks),
      });
    });
  }

  async setAutonomy(projectId: string, input: AutonomyChange): Promise<RepoEnrollmentView> {
    return this.serialized(projectId, () => {
      if (!this.effectGate) return this.setAutonomyLocked(projectId, input);
      return this.effectGate.withExclusiveBarrier([{ kind: "enrollment", scopeId: projectId }], {
        mutate: () => this.setAutonomyLocked(projectId, input),
      });
    });
  }

  private serialized<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.projectLocks.get(projectId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.catch(() => {});
    this.projectLocks.set(projectId, settled);
    void settled.finally(() => {
      if (this.projectLocks.get(projectId) === settled) this.projectLocks.delete(projectId);
    });
    return next;
  }

  private persistUpdate(projectId: string, entry: StoredEnrollment, requestId: string, receipt: Receipt, beforeWrite?: () => void): void {
    const prior = this.store.requests[requestId];
    if (prior) {
      if (prior.fingerprint !== receipt.fingerprint || prior.projectId !== projectId)
        throw new TeamError(409, "request-conflict", "This request ID belongs to a different repository enrollment request.");
    }
    const prevGen = Object.hasOwn(this.store.generations, projectId) ? this.store.generations[projectId] : undefined;
    const fromGeneration = prevGen?.generation ?? Math.max(0, entry.revision - 1);
    const generation = Math.max(fromGeneration + 1, entry.revision);
    const pathDigest = pathHash(entry.path);
    const nextGen: EnrollmentGeneration = {
      generation,
      active: true,
      retiredThrough: prevGen?.retiredThrough ?? 0,
      pathDigest,
    };
    const nextPending = { ...(this.store.pendingRetirements ?? {}) };
    delete nextPending[projectId];
    const next: EnrollmentStore = {
      version: 2,
      projects: { ...this.store.projects, [projectId]: entry },
      requests: { ...this.store.requests, [requestId]: receipt },
      generations: { ...this.store.generations, [projectId]: nextGen },
      ...(Object.keys(nextPending).length > 0 ? { pendingRetirements: nextPending } : {}),
    };
    beforeWrite?.();
    this.writeStore(next);
    this.onEnrollmentChanged?.({
      projectId,
      generation,
      fromGeneration,
      retiredThrough: nextGen.retiredThrough,
      active: true,
      pathDigest,
      action: prevGen ? "update" : "grant",
    });
  }

  private async setAutonomyLocked(projectId: string, input: AutonomyChange): Promise<RepoEnrollmentView> {
    const change = autonomyChangeSchema.parse(input);
    const project = this.project(projectId);
    const path = this.projectPath(project);
    const requestFingerprint = createHash("sha256").update(JSON.stringify({ action: "autonomy", ...change })).digest("hex");
    const prior = this.store.requests[change.requestId];
    if (prior) {
      if (prior.fingerprint !== requestFingerprint || prior.projectId !== projectId)
        throw new TeamError(409, "request-conflict", "This request ID belongs to a different repository enrollment request.");
      if (prior.path !== path) throw this.pathMismatch();
      return structuredClone(prior.response);
    }

    const current = this.store.projects[projectId];
    if (!current) throw new TeamError(409, "autonomy-requires-enrollment", "Only a repository enrolled with infinite repo init has an autonomy mode. Other projects stay supervised.");
    this.assertPathBinding(project, current);
    if (project.autonomy === undefined) throw new TeamError(409, "autonomy-requires-enrollment", "Only a repository enrolled with infinite repo init has an autonomy mode. Other projects stay supervised.");
    if (change.revision !== current.revision) throw new TeamError(409, "stale-enrollment-revision", "The repository enrollment changed. Refresh it before saving.");

    const entry: StoredEnrollment = { ...current, autonomy: change.mode, revision: current.revision + 1 };
    const applied = enrollmentAutonomy(entry, this.config).mode;
    const response = this.view({ ...project, autonomy: applied }, entry.revision, entry);
    this.persistUpdate(projectId, entry, change.requestId, { fingerprint: requestFingerprint, projectId, path, response });
    project.autonomy = applied;
    return structuredClone(response);
  }

  private async putLocked(projectId: string, input: RepoEnrollmentRequest, hooks: RepoEnrollmentHooks): Promise<{ view: RepoEnrollmentView; first: boolean }> {
    const request = repoEnrollmentRequestSchema.parse(input);
    const project = this.project(projectId);
    const path = this.projectPath(project);
    const requestFingerprint = fingerprint(request);
    const prior = this.store.requests[request.requestId];
    if (prior) {
      if (prior.fingerprint !== requestFingerprint || prior.projectId !== projectId)
        throw new TeamError(409, "request-conflict", "This request ID belongs to a different repository enrollment request.");
      if (prior.path !== path) throw this.pathMismatch();
      return { view: structuredClone(prior.response), first: prior.created === true };
    }

    const current = this.store.projects[projectId];
    this.assertPathBinding(project, current);
    const revision = current?.revision ?? 0;
    if (request.revision !== revision) throw new TeamError(409, "stale-enrollment-revision", "The repository enrollment changed. Refresh it before saving.");
    if (!this.config.teams) throw new TeamError(409, "teams-not-configured", "Configure the host team workspace before enrolling a repository.");
    if (missingTeamExecutionIdentity(this.config))
      throw new TeamError(409, "team-execution-identity-required", "Configure a team command prefix for the provider execution identity before enrolling this repository.");
    const teamworkPath = request.teamwork === undefined ? (current?.teamwork ? this.teamworkPath(current.teamwork) : project.teamworkDir) : request.teamwork === null ? undefined : this.teamworkPath(request.teamwork);
    const nextRevision = revision + 1;
    const inheritedLinear = current && Object.hasOwn(current, "linear") ? current.linear : project.linear ?? null;
    const entry: StoredEnrollment = {
      path,
      team: structuredClone(request.team),
      linear: request.linear === undefined ? inheritedLinear : request.linear,
      ...(request.teamwork !== undefined ? { teamwork: request.teamwork === null ? null : this.relativeTeamworkPath(teamworkPath!) } : current?.teamwork !== undefined ? { teamwork: current.teamwork } : project.teamworkDir ? { teamwork: this.relativeTeamworkPath(teamworkPath!) } : {}),
      ...(request.source ? { source: structuredClone(request.source) } : current?.source ? { source: current.source } : {}),
      ...(request.autonomy !== undefined ? { autonomy: request.autonomy } : current?.autonomy !== undefined ? { autonomy: current.autonomy } : {}),
      revision: nextRevision,
    };
    const changed = [...changedFields({ ...current, linear: inheritedLinear, ...(request.teamwork === undefined ? { teamwork: entry.teamwork } : {}), team: undefined, revision: undefined }, { ...entry, team: undefined, revision: undefined }),
      ...changedFields(current?.team ?? {}, entry.team).map(field => `team.${field}`), ...(request.permissionOptOut ? ["permissionOptOut"] : [])];
    const fixed = changed.filter(field => !CORRECTABLE.has(field));
    const correction = Boolean(current) && changed.length > 0 && fixed.length === 0;
    const refuseWhile = (busy: unknown) => {
      if (!busy) return;
      const detail = correction ? this.options.correctionBlocker?.(projectId) ?? "A session of the project is still active."
        : current && fixed.length ? `While every run is blocked or paused, only the checks and the setup can change. This request also changes ${fixed.join(", ")}.` : undefined;
      throw new TeamError(409, "project-busy", ["Repository enrollment cannot change while a team run or project synchronization is active.", ...(detail ? [detail] : [])].join(" "));
    };
    refuseWhile(await this.options.isBusy?.(projectId, correction));

    this.assertProjectPathAllowed(path);
    this.assertTeamworkPathAllowed(teamworkPath);
    const commit = await this.assertCleanGitRoot(project.path, this.config.teams?.commandPrefix);
    if (!commit) throw new TeamError(409, "project-git-head-required", "Commit the repository before enrolling it for team work.");

    const applied = enrollmentAutonomy(entry, this.config).mode;
    const prospective: Config = { ...this.config, projects: this.config.projects.map(item => item.id === projectId ? { ...item, team: entry.team, ...(entry.teamwork ? { teamworkDir: teamworkPath } : {}), ...(entry.linear === null ? { linear: undefined } : entry.linear ? { linear: entry.linear } : {}) } : item) };
    try { validateLinearConfig(prospective); }
    catch { throw new TeamError(409, "linear-configuration-invalid", "The requested Linear mapping conflicts with the host credential or protected workspace paths."); }
    refuseWhile(await this.options.isBusy?.(projectId, correction));
    if (this.projectPath(project) !== path || await this.assertCleanGitRoot(project.path, this.config.teams.commandPrefix) !== commit)
      throw new TeamError(409, "project-changed", "The repository changed during enrollment validation. Refresh it before saving.");
    if (correction) refuseWhile(this.options.correctionBlocker?.(projectId));

    const responseProject: Project = { ...project, team: entry.team as Project["team"] };
    if (entry.source) responseProject.source = entry.source; else delete responseProject.source;
    responseProject.autonomy = applied;
    if (entry.teamwork) responseProject.teamworkDir = teamworkPath;
    else delete responseProject.teamworkDir;
    if (entry.linear) responseProject.linear = entry.linear;
    else delete responseProject.linear;
    const response = this.view(responseProject, nextRevision, entry);
    this.persistUpdate(
      projectId,
      entry,
      request.requestId,
      { fingerprint: requestFingerprint, projectId, path, response, ...(nextRevision === 1 ? { created: true as const } : {}) },
      hooks.beforeWrite,
    );
    Object.assign(project, { team: entry.team });
    if (entry.source) project.source = entry.source; else delete project.source;
    project.autonomy = applied;
    if (entry.teamwork) project.teamworkDir = teamworkPath;
    else delete project.teamworkDir;
    if (entry.linear === null) delete project.linear;
    else if (entry.linear) project.linear = entry.linear;
    if (correction) this.options.corrected?.(projectId, changed.map(field => field.slice("team.".length)).sort().join(" and "));
    return { view: structuredClone(response), first: nextRevision === 1 };
  }

  private project(projectId: string): Project {
    const project = this.config.projects.find(item => item.id === projectId);
    if (!project) throw new TeamError(404, "unknown-project", "The selected project is not configured or mirrored on this host.");
    return project;
  }

  private projectPath(project: Project): string {
    try { return canonicalPath(project.path); }
    catch { throw this.pathMismatch(); }
  }

  private assertPathBinding(project: Project, saved?: StoredEnrollment) {
    if (saved && saved.path !== this.projectPath(project)) throw this.pathMismatch();
  }

  private pathMismatch() { return new TeamError(409, "project-path-mismatch", "The configured repository path no longer matches its saved enrollment."); }

  private syncHome() { return canonicalMissing(resolve(this.config.sync?.homeDir ?? homedir())); }

  private teamworkPath(path: string): string {
    if (!homeRelativePath(path)) throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder must be a valid home-relative path.");
    const home = this.syncHome();
    const target = resolve(home, ...path.split("/"));
    if (target === home || !target.startsWith(home.endsWith(sep) ? home : `${home}${sep}`))
      throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder must be below the sync home directory.");
    return target;
  }

  private relativeTeamworkPath(path: string) { return relative(this.syncHome(), path).split(sep).join("/"); }

  private assertTeamworkPathAllowed(path?: string) {
    if (!path) return;
    assertTeamworkPath(this.config, path);
  }

  private assertProjectPathAllowed(path: string) {
    const protectedPaths = [
      this.config.stateDir, this.config.runDir, this.config.socketDir, this.config.keyFile, this.config.teams?.workspaceDir,
      this.config.linear?.apiKeyFile, this.config.push?.accessTokenFile, this.config.remote?.relay?.tokenFile,
      this.config.summaries?.apiKeyFile,
      this.config.jev?.apiKeyFile,
    ].filter((value): value is string => Boolean(value));
    const overlaps = (left: string, right: string) => {
      const rel = relative(left, right);
      return rel === "" || (rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel));
    };
    for (const protectedPath of protectedPaths) {
      let protectedRoot: string;
      try { protectedRoot = realpathSync(resolve(protectedPath)); }
      catch { protectedRoot = resolve(protectedPath); }
      if (overlaps(path, protectedRoot) || overlaps(protectedRoot, path))
        throw new TeamError(409, "protected-project-path", "The repository overlaps host runtime, team workspace, or credential storage.");
    }
  }

  private view(project: Project, revision: number, saved?: StoredEnrollment): RepoEnrollmentView {
    const missing: string[] = [];
    if (!this.config.teams?.workspaceDir) missing.push("teams.workspaceDir");
    if (missingTeamExecutionIdentity(this.config))
      missing.push("teams.commandPrefix");
    return {
      id: project.id,
      name: project.name,
      path: project.path,
      ...(project.team ? { team: structuredClone(project.team) as RepoEnrollmentView["team"] } : {}),
      ...(project.linear ? { linear: { ...project.linear } } : {}),
      ...(saved && Object.hasOwn(saved, "teamwork") ? { teamwork: saved.teamwork ?? null } : Object.hasOwn(project, "teamworkDir") ? { teamwork: project.teamworkDir ? this.relativeTeamworkPath(project.teamworkDir) : null } : {}),
      ...(project.source ? { source: structuredClone(project.source) } : {}),
      revision,
      execution: this.config.environment === "cloud" ? "cloud" : "local",
      hostSetup: { ready: missing.length === 0, missing },
      autonomy: autonomyOf(project),
      autonomySource: project.autonomy === undefined ? "not-enrolled" : saved?.autonomy !== undefined ? "saved" : "host-default",
      ...((readiness) => readiness.ready ? { autonomyReady: true } : { autonomyReady: false, autonomyReason: readiness.reason })(autonomyReady(this.config.teams?.lineup)),
      evaluatorOverlaps: this.config.teams?.lineup ? evaluatorOverlaps(this.config.teams.lineup) : [],
    };
  }

  private applyOverlays() {
    for (const projectId of Object.keys(this.store.projects)) this.restoreOverlay(projectId, false);
  }

  restore(projectId: string) {
    this.restoreOverlay(projectId, true);
  }

  private restoreOverlay(projectId: string, reactivate: boolean) {
    const project = this.config.projects.find(item => item.id === projectId);
    if (!project) return;
    const prevGen = Object.hasOwn(this.store.generations, projectId) ? this.store.generations[projectId] : undefined;
    if (reactivate && prevGen && !prevGen.active) {
      let resolved: string;
      try { resolved = this.projectPath(project); }
      catch { return; }
      const fromGeneration = prevGen.generation;
      const generation = fromGeneration + 1;
      const pathDigest = pathHash(resolved);
      const nextGen: EnrollmentGeneration = {
        generation,
        active: true,
        retiredThrough: prevGen.retiredThrough,
        pathDigest,
      };
      const next: EnrollmentStore = {
        version: 2,
        projects: { ...this.store.projects },
        requests: { ...this.store.requests },
        generations: { ...this.store.generations, [projectId]: nextGen },
        ...(this.store.pendingRetirements ? { pendingRetirements: { ...this.store.pendingRetirements } } : {}),
      };
      this.writeStore(next);
      this.onEnrollmentChanged?.({
        projectId,
        generation,
        fromGeneration,
        retiredThrough: nextGen.retiredThrough,
        active: true,
        pathDigest,
        action: "grant",
      });
    }
    const enrollment = this.store.projects[projectId];
    if (!enrollment) return;
    if (Object.hasOwn(this.store.generations, projectId) && !this.store.generations[projectId]!.active) return;
    try {
      if (this.projectPath(project) !== enrollment.path) return;
      this.assertProjectPathAllowed(enrollment.path);
      if (enrollment.teamwork) project.teamworkDir = this.teamworkPath(enrollment.teamwork);
      else if (Object.hasOwn(enrollment, "teamwork")) delete project.teamworkDir;
    } catch { return; }
    project.team = enrollment.team as Project["team"];
    if (enrollment.source) project.source = enrollment.source; else delete project.source;
    project.autonomy = enrollmentAutonomy(enrollment, this.config).mode;
    if (Object.hasOwn(enrollment, "linear")) {
      if (enrollment.linear) project.linear = enrollment.linear;
      else delete project.linear;
    }
  }

  private async assertCleanGitRoot(path: string, prefix?: TeamCommand): Promise<string> {
    let root: string;
    try { root = canonicalPath(path); }
    catch { throw new TeamError(409, "project-not-git-root", "The configured repository must be an accessible Git root with a committed HEAD."); }
    const run = async (args: string[]) => {
      const result = await teamCommand({ command: "git", args: ["-c", `safe.directory=${root}`, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "user.name=Infinite", "-c", "user.email=agent@example.invalid", ...args] }, root, undefined, 30000, prefix);
      if (result.exitCode !== 0 || result.interrupted || result.truncated) throw new TeamError(409, "project-git-check-failed", "The repository Git check failed. Verify the configured command prefix and repository access.");
      return result.stdout.trim();
    };
    let top: string;
    try { top = await run(["rev-parse", "--show-toplevel"]); }
    catch (error) { if (error instanceof TeamError) throw error; throw new TeamError(409, "project-not-git-root", "The configured repository must be an accessible Git root with a committed HEAD."); }
    if (canonicalPath(top) !== root) throw new TeamError(409, "project-not-git-root", "The configured project must be the Git repository root.");
    if (await run(["status", "--porcelain=v1", "--untracked-files=all"])) throw new TeamError(409, "project-dirty", "Commit or separately preserve repository changes before enrolling it for team work.");
    const head = await run(["rev-parse", "HEAD"]);
    if (!/^[a-f0-9]{40,64}$/i.test(head)) throw new TeamError(409, "project-git-head-required", "Commit the repository before enrolling it for team work.");
    return head;
  }
}
