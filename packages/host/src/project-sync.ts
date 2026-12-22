import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, lstat, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { SealedDirectorySyncError, unsealWith, writeSealed } from "./vault.js";
import {
  captureWorkspace, decodeChunkBatch, describeMaterializedTree, hasWorkspaceBlobs, materializeWorkspace, putWorkspaceBlob, putWorkspaceBlobs, readWorkspaceBlob,
  validateWorkspaceManifest, WorkspaceCaptureChangedError, type WorkspaceEntry, type WorkspaceManifest,
} from "./workspace-checkpoint.js";
import {
  collectSharedPool, discoverHostWorkspaceScopes, emptyCollectResult, manifestChunkHashes, pruneHybridSessionRefs, pruneScopeRefs,
  type CollectSharedPoolResult, type HybridSessionsInspection,
} from "./workspace-pool-gc.js";
import type { Config } from "./types.js";

export type SyncFailureCategory = "permission" | "cross-device" | "no-space" | "special-file" | "missing-path" | "other";
export interface PendingGeneration {
  id: string; capturedAt: string; receivedAt: string;
  reason: "session-running" | "cloud-changed" | "apply-failed" | "awaiting-apply";
  category?: SyncFailureCategory; message?: string;
}
export interface ProjectSyncStatus {
  projectId: string;
  lastSyncedAt?: string;
  lastSyncedManifest?: string;
  appliedAt?: string;
  appliedManifest?: string;
  pendingGeneration?: PendingGeneration;
  skipped?: number;
}
type Received = { manifest: WorkspaceManifest; receivedAt: string; generation: string };
export interface SyncWriter { deviceId: string; publisherId: string }
type SavedWriter = { deviceId: string; publisherId?: string };
type UploadLease = { generation: string; writer: SavedWriter; updatedAt: string; committing: boolean };
type ActiveUploadLease = { value: UploadLease; expiresAt: number; lastActivityAt: number; lastPersistedAt: number };
export type RunningCheck = () => Promise<boolean>;
type Applied = { manifest: WorkspaceManifest; appliedAt: string; baseline?: WorkspaceManifest };
type ExportRootRecord = { version: 1; manifestId: string; hashes: string[]; exportedAt: number; expiresAt: number };
type LegacyExportEntry = { manifest: WorkspaceManifest; exportedAt: string; expiresAt: number };
type LegacyExportedStore = { version: 2; entries: LegacyExportEntry[] };
type LegacyExported = { manifest: WorkspaceManifest; exportedAt: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseReceived(raw: unknown): Received {
  if (!isRecord(raw) || !isRecord(raw.manifest) || typeof raw.receivedAt !== "string" || typeof raw.generation !== "string") {
    throw new Error("Invalid project received record");
  }
  return raw as unknown as Received;
}

function parseApplied(raw: unknown): Applied {
  if (
    !isRecord(raw)
    || !isRecord(raw.manifest)
    || typeof raw.appliedAt !== "string"
    || (raw.baseline !== undefined && !isRecord(raw.baseline))
  ) {
    throw new Error("Invalid project applied record");
  }
  return raw as unknown as Applied;
}

function parseLegacyExported(raw: unknown): LegacyExportedStore | LegacyExported {
  if (!isRecord(raw)) {
    throw new Error("Invalid legacy export record");
  }
  return raw as unknown as LegacyExportedStore | LegacyExported;
}

function parseExportRootRecord(manifestId: string): (raw: unknown) => ExportRootRecord {
  return (raw: unknown): ExportRootRecord => {
    if (
      !isRecord(raw)
      || raw.version !== 1
      || raw.manifestId !== manifestId
      || !Array.isArray(raw.hashes)
      || !raw.hashes.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))
      || typeof raw.exportedAt !== "number"
      || !Number.isFinite(raw.exportedAt)
      || typeof raw.expiresAt !== "number"
      || !Number.isFinite(raw.expiresAt)
    ) {
      throw new Error("Invalid project export root record");
    }
    return raw as unknown as ExportRootRecord;
  };
}

function parseUploadLease(raw: unknown): UploadLease {
  if (
    !isRecord(raw)
    || typeof raw.generation !== "string"
    || typeof raw.updatedAt !== "string"
    || typeof raw.committing !== "boolean"
    || !isRecord(raw.writer)
    || typeof raw.writer.deviceId !== "string"
    || (raw.writer.publisherId !== undefined && typeof raw.writer.publisherId !== "string")
  ) {
    throw new Error("Invalid upload lease record");
  }
  return raw as unknown as UploadLease;
}

export interface ProjectSyncOptions {
  inspectHybridSessions?: () => Promise<HybridSessionsInspection>;
  hasLegacyHybridWriters?: () => Promise<boolean>;
}

export interface ProjectSyncGcOptions {
  now?: () => number;
  graceMs?: number;
  refGraceMs?: number;
  exportRetentionMs?: number;
  activeReadGraceMs?: number;
  sweepBatchSize?: number;
  inspectHybridSessions?: () => Promise<HybridSessionsInspection>;
  hasLegacyHybridWriters?: () => Promise<boolean>;
  liveHybridSessionIds?: ReadonlySet<string>;
  signal?: AbortSignal;
}

export interface ProjectSyncGcResult {
  prunedProjects: number;
  prunedSessions: number;
  removedRefs: number;
  pool: CollectSharedPoolResult;
}

export class ProjectSyncError extends Error {
  constructor(message: string, readonly code: "cloud-changed" | "session-running" | "apply-failed" | "sync-failed" | "sync-applying" | "sync-in-progress" | "stale-generation" | "missing-content" | "invalid-manifest" | "invalid-sync-headers" | "unknown-project",
    readonly status = 409, readonly category?: SyncFailureCategory, readonly retryAfterSeconds?: number) {
    super(message);
  }
}

const syncIdSchema = z.uuid();
export function parseSyncPublisherId(value: unknown): string {
  const parsed = syncIdSchema.safeParse(value);
  if (!parsed.success) throw new ProjectSyncError("Missing or invalid X-Infinite-Sync-Publisher header", "invalid-sync-headers", 400);
  return parsed.data;
}
export function parseSyncGeneration(value: unknown): string {
  const parsed = syncIdSchema.safeParse(value);
  if (!parsed.success) throw new ProjectSyncError("Missing or invalid X-Infinite-Sync-Generation header", "invalid-sync-headers", 400);
  return parsed.data;
}

const FAILURES: Record<SyncFailureCategory, string> = {
  permission: "The host account cannot read, write, or remove part of the cloud project. Check its owner, group, and default ACL.",
  "cross-device": "The cloud project directory is a mount point or spans filesystems, so the host cannot replace it.",
  "no-space": "The host ran out of disk space or quota.",
  "special-file": "The cloud project holds a socket, FIFO, or device file the host cannot read.",
  "missing-path": "The cloud project directory is missing.",
  other: "The host could not complete the workspace sync operation.",
};
export function syncFailure(error: unknown, projectPath?: string): { category: SyncFailureCategory; message: string } {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "";
  const missing = projectPath !== undefined && ["ENOENT", "ENOTDIR"].includes(code) && !existsSync(projectPath);
  const category: SyncFailureCategory = ["EACCES", "EPERM", "EROFS"].includes(code) ? "permission"
    : ["EXDEV", "EBUSY"].includes(code) ? "cross-device"
    : ["ENOSPC", "EDQUOT"].includes(code) ? "no-space"
    : ["ENXIO", "ENODEV"].includes(code) ? "special-file"
    : missing ? "missing-path" : "other";
  return { category, message: error instanceof WorkspaceCaptureChangedError ? "The cloud project changed while the host scanned it." : FAILURES[category] };
}
const cleanLogText = (value: string, max = 300) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, max);
export function formatSyncFailureLog(method: string, path: string, category: SyncFailureCategory, error: unknown): string {
  const code = typeof (error as { code?: unknown } | undefined)?.code === "string" ? cleanLogText((error as { code: string }).code, 40) : undefined;
  const detail = cleanLogText(error instanceof Error ? error.message : String(error));
  const suffix = code && !detail.includes(code) ? ` [${code}]` : "";
  return `[Infinite] Project sync failed (${cleanLogText(method, 16)} ${cleanLogText(path, 200)}, category=${category})${suffix}: ${detail}`;
}

const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const UPLOAD_LEASE_MS = 5 * 60 * 1000;
const UPLOAD_LEASE_PERSIST_MS = 30 * 1000;
const UPLOAD_LEASE_RECOVERY_GRACE_MS = 30 * 1000;
const EXPORT_RETENTION_MS = 60 * 60 * 1000;
const ACTIVE_READ_GRACE_MS = 5 * 60 * 1000;
const GC_MIN_INTERVAL_MS = 5 * 60 * 1000;
const OWNED_PREFIX = ".infinite";
const ownedPath = (path: string) => path === OWNED_PREFIX || path.startsWith(`${OWNED_PREFIX}/`);
const entrySignature = (entry: WorkspaceEntry) => JSON.stringify([entry.path, entry.kind, entry.mode, entry.size ?? null, entry.chunks ?? null, entry.target ?? null]);
const sameEntries = (a: WorkspaceManifest, b: WorkspaceManifest) =>
  a.entries.length === b.entries.length && a.entries.every((entry, index) => entrySignature(entry) === entrySignature(b.entries[index]));
const inside = (root: string, path: string) => path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
function reusable(applied: Applied, next: WorkspaceManifest) {
  if (applied.manifest.roots.length !== 1 || JSON.stringify(applied.manifest.roots) !== JSON.stringify(next.roots)) return false;
  if (!applied.baseline) return true;
  const content = new Map(applied.baseline.entries.filter(e => e.kind === "file").map(e => [e.path, JSON.stringify(e.chunks)]));
  return applied.manifest.entries.every(e => e.kind !== "file" || ownedPath(e.path) || content.get(e.path) === JSON.stringify(e.chunks));
}

export class ProjectSync {
  private readonly uploads = new Map<string, ActiveUploadLease | undefined>();
  private readonly serial = new Map<string, Promise<unknown>>();
  private readonly changing = new Set<string>();
  private readonly skipped = new Map<string, number>();
  private readonly recoveries = new Map<string, Promise<void>>();
  private readonly recovered = new Set<string>();
  private readonly lastBlobReadAt = new Map<string, number>();
  private readonly lastUploadActivityAt = new Map<string, number>();
  private readonly activeOperations = new Map<string, number>();
  private readonly pruningProjects = new Map<string, Promise<void>>();
  private readonly pendingLeaseClear = new Set<string>();
  private readonly inspectHybridSessions?: () => Promise<HybridSessionsInspection>;
  private readonly hasLegacyHybridWriters?: () => Promise<boolean>;
  private gcTask: Promise<void> | undefined;
  private gcController: AbortController | undefined;
  private lastScheduledGcAt = 0;
  private closed = false;
  constructor(private readonly config: Config, private readonly key: Buffer, options: ProjectSyncOptions = {}) {
    this.inspectHybridSessions = options.inspectHybridSessions;
    this.hasLegacyHybridWriters = options.hasLegacyHybridWriters;
    for (const project of config.projects) {
      const recovery = this.queue(project.id, async () => {
        let filesystemRecovered = false;
        try { await this.recover(project.path); filesystemRecovered = true; } catch {}
        const saved = this.readLease(project.id);
        if (saved?.committing && filesystemRecovered) this.clearLease(project.id);
        else if (saved?.committing) this.uploads.set(project.id, {
          value: saved,
          expiresAt: Number.POSITIVE_INFINITY,
          lastActivityAt: Date.parse(saved.updatedAt),
          lastPersistedAt: Date.parse(saved.updatedAt),
        });
        else if (saved) {
          const updatedAt = Date.parse(saved.updatedAt), now = Date.now();
          const validSaved = typeof saved.writer?.deviceId === "string" && saved.writer.deviceId.length > 0 &&
            syncIdSchema.safeParse(saved.writer.publisherId).success && syncIdSchema.safeParse(saved.generation).success;
          if (!validSaved || !Number.isFinite(updatedAt) || now > updatedAt + UPLOAD_LEASE_MS + UPLOAD_LEASE_RECOVERY_GRACE_MS) this.clearLease(project.id);
          else this.uploads.set(project.id, {
            value: saved,
            expiresAt: updatedAt + UPLOAD_LEASE_MS + UPLOAD_LEASE_RECOVERY_GRACE_MS,
            lastActivityAt: updatedAt,
            lastPersistedAt: updatedAt,
          });
        }
        this.recovered.add(project.id);
      });
      this.recoveries.set(project.id, recovery);
      void recovery.catch(() => {});
    }
  }

  private ready(projectId: string) {
    if (this.recovered.has(projectId)) return Promise.resolve();
    const recovery = this.recoveries.get(projectId);
    return recovery ?? Promise.resolve();
  }

  private project(projectId: string) {
    const project = this.config.projects.find(p => p.id === projectId);
    if (!project) throw new ProjectSyncError("Unknown project", "unknown-project", 404);
    return project;
  }
  private syncDir(projectId: string) {
    this.project(projectId);
    return join(this.config.stateDir, "projects", projectId, "sync");
  }
  private dir(projectId: string) {
    const dir = this.syncDir(projectId);
    mkdirSync(join(dir, "blobs"), { recursive: true, mode: 0o700 });
    return dir;
  }
  private read<T>(projectId: string, name: "received" | "applied" | "exported", parse: (value: unknown) => T): T | undefined {
    return this.readAt(this.dir(projectId), projectId, name, parse);
  }
  private readAt<T>(syncDir: string, projectId: string, name: "received" | "applied" | "exported" | "upload-lease", parse: (value: unknown) => T): T | undefined {
    const file = join(syncDir, `${name}.sealed`);
    return existsSync(file) ? unsealWith(this.key, `project-sync:${projectId}:${name}`, readFileSync(file, "utf8"), parse) : undefined;
  }
  private store(projectId: string) {
    return { directory: join(this.dir(projectId), "blobs"), sharedPoolDirectory: join(this.config.stateDir, "workspace-pool") };
  }
  private write(projectId: string, name: "received" | "applied" | "exported", value: unknown) {
    this.writeAt(this.dir(projectId), projectId, name, value);
  }
  private writeAt(syncDir: string, projectId: string, name: "received" | "applied" | "exported", value: unknown) {
    writeSealed(join(syncDir, `${name}.sealed`), this.key, `project-sync:${projectId}:${name}`, value);
  }
  private async readExportRoots(
    syncDir: string,
    projectId: string,
    nowMs: number,
    exportRetentionMs?: number,
  ): Promise<{ liveHashes: Set<string>; expiredFiles: string[]; legacyRewrite?: LegacyExportedStore | "delete" }> {
    const liveHashes = new Set<string>();
    const expiredFiles: string[] = [];
    const exportsDir = join(syncDir, "exports");
    let entries: string[] | undefined;
    try {
      entries = await readdir(exportsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (entries) {
      for (const name of entries) {
        if (name.startsWith(".") && name.endsWith(".tmp")) continue;
        if (!name.endsWith(".sealed")) throw new Error("Unexpected project export entry");
        const manifestId = name.slice(0, -7);
        if (!/^[a-f0-9]{64}$/.test(manifestId)) throw new Error("Invalid project export filename");
        const file = join(exportsDir, name);
        const record = unsealWith(this.key, `project-sync:${projectId}:export:${manifestId}`, readFileSync(file, "utf8"), parseExportRootRecord(manifestId));
        const deadline = exportRetentionMs !== undefined ? record.exportedAt + exportRetentionMs : record.expiresAt;
        if (nowMs < deadline) {
          for (const hash of record.hashes) liveHashes.add(hash);
        } else {
          expiredFiles.push(file);
        }
      }
    }
    let legacyRewrite: LegacyExportedStore | "delete" | undefined;
    const rawLegacy = this.readAt(syncDir, projectId, "exported", parseLegacyExported);
    if (rawLegacy) {
      const legacyEntries: LegacyExportEntry[] = "version" in rawLegacy && rawLegacy.version === 2 && Array.isArray(rawLegacy.entries)
        ? rawLegacy.entries
        : "manifest" in rawLegacy && rawLegacy.manifest && typeof rawLegacy.exportedAt === "string"
          ? [{ manifest: rawLegacy.manifest, exportedAt: rawLegacy.exportedAt, expiresAt: Date.parse(rawLegacy.exportedAt) + EXPORT_RETENTION_MS }]
          : (() => { throw new Error("Invalid legacy export record"); })();
      const keptLegacy: LegacyExportEntry[] = [];
      for (const entry of legacyEntries) {
        const exportedAtMs = Date.parse(entry.exportedAt);
        if (!entry.manifest || !Number.isFinite(exportedAtMs) || !Number.isFinite(entry.expiresAt)) {
          throw new Error("Invalid legacy export entry");
        }
        const deadline = exportRetentionMs !== undefined ? exportedAtMs + exportRetentionMs : entry.expiresAt;
        if (nowMs < deadline) {
          keptLegacy.push(entry);
          for (const hash of manifestChunkHashes([entry.manifest])) liveHashes.add(hash);
        }
      }
      if (keptLegacy.length !== legacyEntries.length) {
        legacyRewrite = keptLegacy.length === 0 ? "delete" : { version: 2, entries: keptLegacy };
      }
    }
    return { liveHashes, expiredFiles, legacyRewrite };
  }
  private async withProjectAccess<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    while (this.pruningProjects.has(projectId)) {
      await this.pruningProjects.get(projectId);
    }
    this.activeOperations.set(projectId, (this.activeOperations.get(projectId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = (this.activeOperations.get(projectId) ?? 1) - 1;
      if (left > 0) this.activeOperations.set(projectId, left);
      else this.activeOperations.delete(projectId);
    }
  }
  private readLease(projectId: string): UploadLease | undefined {
    const file = join(this.dir(projectId), "upload-lease.sealed");
    return existsSync(file) ? unsealWith(this.key, `project-sync:${projectId}:upload-lease`, readFileSync(file, "utf8"), parseUploadLease) : undefined;
  }
  private writeLease(projectId: string, value: UploadLease) {
    writeSealed(join(this.dir(projectId), "upload-lease.sealed"), this.key, `project-sync:${projectId}:upload-lease`, value);
  }
  private clearLease(projectId: string) {
    this.uploads.delete(projectId);
    try {
      const dir = this.dir(projectId);
      const file = join(dir, "upload-lease.sealed");
      if (existsSync(file)) {
        rmSync(file, { force: true });
        syncDirectorySync(dir);
      }
      this.pendingLeaseClear.delete(projectId);
    } catch {
      this.pendingLeaseClear.add(projectId);
    }
  }
  private flushPendingLeaseClear(projectId: string) {
    if (!this.pendingLeaseClear.has(projectId)) return;
    const dir = this.dir(projectId);
    rmSync(join(dir, "upload-lease.sealed"), { force: true });
    syncDirectorySync(dir);
    this.pendingLeaseClear.delete(projectId);
  }
  private releaseUploadLease(projectId: string, generation: string) {
    const current = this.uploads.get(projectId);
    if (current?.value.generation === generation && !current.value.committing) {
      this.clearLease(projectId);
      this.lastUploadActivityAt.delete(projectId);
    }
  }
  private releaseLeaseForGeneration(projectId: string, generation: string) {
    const current = this.uploads.get(projectId);
    if (current?.value.generation === generation) {
      this.clearLease(projectId);
      this.lastUploadActivityAt.delete(projectId);
    }
  }
  private expireLease(projectId: string, now = Date.now()) {
    const active = this.uploads.get(projectId);
    if (active && !active.value.committing && active.expiresAt <= now) this.clearLease(projectId);
    return this.uploads.get(projectId);
  }
  private sameWriter(a: SavedWriter, b: SyncWriter) {
    return a.deviceId === b.deviceId && a.publisherId === b.publisherId;
  }
  private conflict(active: ActiveUploadLease, now = Date.now()): never {
    const retryAfterSeconds = active.value.committing ? 5 : Math.max(1, Math.ceil((active.expiresAt - now) / 1000));
    throw new ProjectSyncError(active.value.committing
      ? `A workspace sync is being committed for this project. Retry in about ${retryAfterSeconds} seconds.`
      : `Another workspace publisher is uploading this project. Retry in about ${retryAfterSeconds} seconds.`,
    "sync-in-progress", 409, undefined, retryAfterSeconds);
  }
  private touchLease(projectId: string, active: ActiveUploadLease, now = Date.now()) {
    if (!active.value.committing && now - active.lastPersistedAt >= UPLOAD_LEASE_PERSIST_MS) {
      const nextUpdatedAt = new Date(now).toISOString();
      try {
        this.writeLease(projectId, { ...active.value, updatedAt: nextUpdatedAt });
      } catch (error) {
        this.releaseUploadLease(projectId, active.value.generation);
        throw error;
      }
      active.value.updatedAt = nextUpdatedAt;
      active.lastPersistedAt = now;
    }
    active.lastActivityAt = now;
    active.expiresAt = now + UPLOAD_LEASE_MS;
  }
  private requireWriter(writer: SyncWriter): SyncWriter {
    if (!writer || typeof writer.deviceId !== "string" || !writer.deviceId)
      throw new ProjectSyncError("Missing sync device identity", "invalid-sync-headers", 400);
    return { deviceId: writer.deviceId, publisherId: parseSyncPublisherId(writer.publisherId) };
  }
  private ownedLease(projectId: string, writer: SyncWriter, generation: string, options: { touch?: boolean; allowCommitting?: boolean } = {}): ActiveUploadLease {
    const verifiedWriter = this.requireWriter(writer);
    const verifiedGeneration = parseSyncGeneration(generation);
    this.project(projectId);
    const active = this.expireLease(projectId);
    if (!active || (active.value.committing && !options.allowCommitting) || active.value.generation !== verifiedGeneration || !this.sameWriter(active.value.writer, verifiedWriter))
      throw new ProjectSyncError("This sync generation is stale or belongs to another publisher; begin again", "stale-generation");
    if (options.touch) this.touchLease(projectId, active);
    return active;
  }
  private queue<T>(projectId: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
    }
    const previous = this.serial.get(projectId) ?? Promise.resolve();
    const run = () => {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
      }
      return task();
    };
    const next = previous.then(run, run);
    const done = next.catch(() => {});
    this.serial.set(projectId, done);
    void done.finally(() => {
      if (this.serial.get(projectId) === done) this.serial.delete(projectId);
    });
    if (!signal) return next;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
      signal.addEventListener("abort", onAbort, { once: true });
      next.then(
        value => { signal.removeEventListener("abort", onAbort); resolve(value); },
        error => { signal.removeEventListener("abort", onAbort); reject(error); },
      );
    });
  }
  private changeQueue<T>(projectId: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.queue(projectId, async () => {
      this.changing.add(projectId);
      try { return await task(); } finally { this.changing.delete(projectId); }
    }, signal);
  }

  appliedAt(projectId: string): string | undefined {
    return this.readAt(this.syncDir(projectId), projectId, "applied", parseApplied)?.appliedAt;
  }
  status(projectId: string): ProjectSyncStatus {
    this.project(projectId);
    const received = this.read(projectId, "received", parseReceived);
    const applied = this.read(projectId, "applied", parseApplied);
    const status: ProjectSyncStatus = { projectId };
    if (received) { status.lastSyncedAt = received.receivedAt; status.lastSyncedManifest = received.manifest.id; }
    if (applied) { status.appliedAt = applied.appliedAt; status.appliedManifest = applied.manifest.id; }
    const pending = this.readPending(projectId);
    if (pending) status.pendingGeneration = pending;
    if (this.skipped.get(projectId)) status.skipped = this.skipped.get(projectId);
    return status;
  }
  async liveStatus(projectId: string, running: RunningCheck): Promise<ProjectSyncStatus> {
    const status = this.status(projectId);
    if (status.pendingGeneration?.reason === "session-running" && !(await running()))
      status.pendingGeneration = { ...status.pendingGeneration, reason: "awaiting-apply" };
    return status;
  }
  private readPending(projectId: string) {
    const file = join(this.dir(projectId), "pending.json");
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, "utf8")) as PendingGeneration;
  }
  private writePending(projectId: string, value: PendingGeneration | undefined) {
    const file = join(this.dir(projectId), "pending.json");
    if (!value) { rmSync(file, { force: true }); return; }
    writeJson(file, value);
  }

  async begin(projectId: string, writer: SyncWriter, options: { expectEmpty?: boolean } = {}) {
    const verifiedWriter = this.requireWriter(writer);
    await this.ready(projectId);
    this.project(projectId);
    return this.withProjectAccess(projectId, async () => {
      const now = Date.now(), active = this.expireLease(projectId, now);
      this.flushPendingLeaseClear(projectId);
      if (active && (active.value.committing || !this.sameWriter(active.value.writer, verifiedWriter))) this.conflict(active, now);
      if (options.expectEmpty) {
        if (this.changing.has(projectId))
          throw new ProjectSyncError("A workspace sync is being applied to this project. Retry after it finishes.", "sync-applying");
        let hasState: boolean;
        try {
          hasState = Boolean(this.read(projectId, "received", parseReceived) || this.read(projectId, "applied", parseApplied) || this.readPending(projectId));
        } catch (error) {
          if (active) this.releaseUploadLease(projectId, active.value.generation);
          throw error;
        }
        if (hasState)
          throw new ProjectSyncError("This project already received a workspace sync generation; inspect its status before uploading again.", "cloud-changed");
      }
      const emptyConfirmed = options.expectEmpty ? { emptyConfirmed: true as const } : {};
      if (active) {
        this.touchLease(projectId, active, now);
        this.lastUploadActivityAt.set(projectId, now);
        return { generation: active.value.generation, ...emptyConfirmed };
      }
      const value: UploadLease = { generation: randomUUID(), writer: verifiedWriter, updatedAt: new Date(now).toISOString(), committing: false };
      try {
        this.writeLease(projectId, value);
      } catch (error) {
        if (error instanceof SealedDirectorySyncError) this.clearLease(projectId);
        throw error;
      }
      this.uploads.set(projectId, { value, expiresAt: now + UPLOAD_LEASE_MS, lastActivityAt: now, lastPersistedAt: now });
      this.lastUploadActivityAt.set(projectId, now);
      return { generation: value.generation, ...emptyConfirmed };
    });
  }
  async missing(projectId: string, hashes: string[], writer: SyncWriter, generation: string) {
    await this.ready(projectId);
    return this.withProjectAccess(projectId, async () => {
      this.ownedLease(projectId, writer, generation, { touch: true });
      this.lastUploadActivityAt.set(projectId, Date.now());
      if (!Array.isArray(hashes) || hashes.length > 512 || hashes.some(h => !/^[a-f0-9]{64}$/.test(h))) throw new ProjectSyncError("Invalid blob presence request", "invalid-manifest", 400);
      try {
        return await hasWorkspaceBlobs(this.store(projectId), hashes);
      } catch (error) {
        this.releaseUploadLease(projectId, generation);
        throw error;
      }
    });
  }
  async putBlob(projectId: string, hash: string, bytes: Buffer, writer: SyncWriter, generation: string) {
    await this.ready(projectId);
    return this.withProjectAccess(projectId, async () => {
      this.ownedLease(projectId, writer, generation, { touch: true });
      this.lastUploadActivityAt.set(projectId, Date.now());
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new ProjectSyncError("Invalid blob hash", "invalid-manifest", 400);
      if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new ProjectSyncError("The uploaded content does not match its hash", "invalid-manifest", 400);
      try {
        await putWorkspaceBlob(this.store(projectId), hash, bytes.toString("base64"));
      } catch (error) {
        this.releaseUploadLease(projectId, generation);
        throw error;
      }
    });
  }
  async putBlobs(projectId: string, body: Buffer, writer: SyncWriter, generation: string) {
    await this.ready(projectId);
    return this.withProjectAccess(projectId, async () => {
      this.ownedLease(projectId, writer, generation, { touch: true });
      this.lastUploadActivityAt.set(projectId, Date.now());
      let chunks: { hash: string; bytes: Buffer }[];
      try { chunks = decodeChunkBatch(body); } catch { throw new ProjectSyncError("Invalid chunk batch", "invalid-manifest", 400); }
      if (chunks.some(({ hash, bytes }) => createHash("sha256").update(bytes).digest("hex") !== hash))
        throw new ProjectSyncError("The uploaded content does not match its hash", "invalid-manifest", 400);
      try {
        await putWorkspaceBlobs(this.store(projectId), chunks);
      } catch (error) {
        this.releaseUploadLease(projectId, generation);
        throw error;
      }
      return chunks.length;
    });
  }
  async readBlob(projectId: string, hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new ProjectSyncError("Invalid blob hash", "invalid-manifest", 400);
    return this.withProjectAccess(projectId, async () => {
      this.lastBlobReadAt.set(projectId, Date.now());
      try { return await readWorkspaceBlob(this.store(projectId), hash); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new ProjectSyncError("This content is not stored for the project", "missing-content", 404);
        throw error;
      }
    });
  }

  commit(projectId: string, generation: string, value: unknown, running: RunningCheck, writer: SyncWriter) {
    const admit = () => {
      const active = this.ownedLease(projectId, writer, generation);
      const admitted = { ...active.value, updatedAt: new Date().toISOString(), committing: true };
      try {
        this.writeLease(projectId, admitted);
      } catch (error) {
        this.releaseUploadLease(projectId, generation);
        throw error;
      }
      active.value = admitted;
      active.lastPersistedAt = active.lastActivityAt = Date.now();
      active.expiresAt = Number.POSITIVE_INFINITY;
      return this.changeQueue(projectId, async () => {
        try {
          this.ownedLease(projectId, writer, generation, { allowCommitting: true });
          if (Buffer.byteLength(JSON.stringify(value) ?? "") > MAX_MANIFEST_BYTES) throw new ProjectSyncError("Manifest exceeds the size limit", "invalid-manifest", 413);
          let manifest: WorkspaceManifest;
          try { manifest = validateWorkspaceManifest(value); } catch { throw new ProjectSyncError("Invalid workspace manifest", "invalid-manifest", 400); }
          if (manifest.roots.length !== 1) throw new ProjectSyncError("Project sync accepts exactly one root", "invalid-manifest", 400);
          const hashes = [...new Set(manifest.entries.flatMap(e => e.chunks ?? []))];
          if ((await hasWorkspaceBlobs(this.store(projectId), hashes)).length) throw new ProjectSyncError("The manifest references content that was not uploaded", "missing-content");
          this.ownedLease(projectId, writer, generation, { allowCommitting: true });
          this.write(projectId, "received", { manifest, receivedAt: new Date().toISOString(), generation } satisfies Received);
          this.writePending(projectId, undefined);
          const status = await this.applyReceived(projectId, { running });
          this.releaseLeaseForGeneration(projectId, generation);
          return status;
        } catch (error) {
          const current = this.uploads.get(projectId);
          if (current?.value.generation === generation) {
            const keepLease = error instanceof ProjectSyncError && (
              (error.code === "invalid-manifest" && (error.status === 400 || error.status === 413))
              || (error.code === "missing-content" && error.status === 409)
            );
            if (!keepLease) {
              this.clearLease(projectId);
              this.lastUploadActivityAt.delete(projectId);
            } else {
              current.value.committing = false;
              current.value.updatedAt = new Date().toISOString();
              current.lastActivityAt = current.lastPersistedAt = Date.now();
              current.expiresAt = current.lastActivityAt + UPLOAD_LEASE_MS;
              try {
                this.writeLease(projectId, current.value);
              } catch (restoreError) {
                this.clearLease(projectId);
                this.lastUploadActivityAt.delete(projectId);
                throw restoreError;
              }
            }
          }
          throw error;
        }
      });
    };
    if (this.recovered.has(projectId)) {
      try { return admit(); } catch (error) { return Promise.reject(error); }
    }
    return this.ready(projectId).then(admit);
  }

  apply(projectId: string, options: { force?: boolean; running: RunningCheck }) {
    return this.changeQueue(projectId, () => this.applyReceived(projectId, options, true));
  }
  applying(projectId: string) {
    return this.changing.has(projectId);
  }

  private async applyReceived(projectId: string, options: { force?: boolean; running: RunningCheck }, explicit = false): Promise<ProjectSyncStatus> {
    const project = this.project(projectId);
    const received = this.read(projectId, "received", parseReceived);
    if (!received) return this.status(projectId);
    const applied = this.read(projectId, "applied", parseApplied);
    if (!options.force && applied && (applied.manifest.id === received.manifest.id || sameEntries(applied.manifest, received.manifest))) {
      if (applied.manifest.id !== received.manifest.id) this.write(projectId, "applied", { ...applied, manifest: received.manifest } satisfies Applied);
      this.writePending(projectId, undefined);
      return this.status(projectId);
    }
    const pending = (reason: "session-running" | "cloud-changed") => {
      this.writePending(projectId, { id: received.manifest.id, capturedAt: received.manifest.capturedAt, receivedAt: received.receivedAt, reason });
      if (explicit) throw new ProjectSyncError(reason === "session-running" ? "A session is running in this project; stop it or wait before applying" : "The cloud workspace changed since the last applied generation; pull it or apply with force", reason);
      return this.status(projectId);
    };
    if (await options.running()) return pending("session-running");
    try {
      await this.recover(project.path);
      if (!options.force && await this.drifted(projectId, project.path, applied)) return pending("cloud-changed");
      return await this.publish(projectId, project.path, received, options.force ? undefined : applied);
    } catch (error) {
      if (error instanceof ProjectSyncError) throw error;
      const failure = syncFailure(error, project.path);
      this.writePending(projectId, { id: received.manifest.id, capturedAt: received.manifest.capturedAt, receivedAt: received.receivedAt, reason: "apply-failed", ...failure });
      throw new ProjectSyncError(failure.message, "apply-failed", 409, failure.category);
    }
  }

  private async publish(projectId: string, path: string, received: Received, verified?: Applied): Promise<ProjectSyncStatus> {
    const target = await this.projectRoot(path);
    const parent = dirname(target), name = basename(target);
    const stage = join(parent, `.${name}.infinite-stage-${randomUUID()}`), source = join(stage, "root");
    const previous = join(parent, `.${name}.infinite-previous`);
    const owned = join(target, OWNED_PREFIX), carried = join(source, OWNED_PREFIX);
    const reuse = verified && reusable(verified, received.manifest) ? { manifest: verified.manifest, roots: [target] } : undefined;
    let moved = false, retired = false, restored = true, written: WorkspaceManifest | undefined;
    try {
      const sharedGroup = await this.sharedGroup(parent);
      const tree = await materializeWorkspace({ manifest: received.manifest, storeDir: this.store(projectId), destination: join(stage, "tree"), sharedGroup, previous: reuse, flush: "once" });
      await rename(tree.roots[0], source);
      await removeTree(carried);
      await removeTree(previous);
      if (existsSync(owned)) { await rename(owned, carried); moved = true; }
      written = await describeMaterializedTree(received.manifest, source, target, ownedPath).catch(() => undefined);
      await rename(target, previous); retired = true;
      await rename(source, target);
      await syncDirectory(parent);
    } catch (error) {
      if (retired) await rename(previous, target).catch(() => { restored = false; });
      if (moved && restored) await rename(carried, owned).catch(() => { restored = false; });
      await syncDirectory(parent).catch(() => {});
      throw error;
    } finally { if (restored) await removeTree(stage).catch(() => {}); }
    const baseline = written ?? await this.scan(projectId, target).catch(() => undefined);
    const previousApplied = this.read(projectId, "applied", parseApplied);
    this.write(projectId, "applied", { manifest: received.manifest, appliedAt: new Date().toISOString(), baseline } satisfies Applied);
    this.writePending(projectId, undefined);
    if (previousApplied && previousApplied.manifest.id !== received.manifest.id) this.scheduleGarbageCollection();
    return this.status(projectId);
  }

  private async sharedGroup(parent: string) {
    return this.config.sync?.sharedGroup === true || Boolean((await stat(parent)).mode & 0o2000);
  }
  private async drifted(projectId: string, path: string, applied?: Applied): Promise<boolean> {
    const live = (await this.scan(projectId, path, applied?.baseline)).entries.filter(e => !ownedPath(e.path) && e.path !== "");
    const reference = applied?.baseline ?? applied?.manifest;
    if (!reference) return live.length > 0;
    const expected = new Set(reference.entries.filter(e => !ownedPath(e.path) && e.path !== "").map(entrySignature));
    if (live.length !== expected.size) return true;
    return live.some(e => !expected.has(entrySignature(e)));
  }
  private async projectRoot(path: string) {
    const root = await this.refuseHostPaths(await realpath(path));
    if (!(await lstat(root)).isDirectory()) throw new ProjectSyncError("Configured project path is not a directory", "invalid-manifest", 500);
    return root;
  }
  private async refuseHostPaths(root: string) {
    const own = await Promise.all([this.config.stateDir, this.config.runDir, ...(this.config.socketDir ? [this.config.socketDir] : []), dirname(this.config.keyFile)].map(canonical));
    if (root === "/" || root === await canonical(homedir()) || own.some(dir => inside(root, dir)))
      throw new ProjectSyncError("The project path is the root or home directory or holds the host's own state; sync refuses it", "invalid-manifest", 500);
    return root;
  }
  private async recover(path: string) {
    const target = await this.refuseHostPaths(await canonical(path));
    const parent = dirname(target), name = basename(target);
    const previous = join(parent, `.${name}.infinite-previous`), owned = join(target, OWNED_PREFIX);
    let changed = false;
    if (!(await present(target)) && (await lstat(previous).catch(() => undefined))?.isDirectory()) { await rename(previous, target); changed = true; }
    for (const entry of await readdir(parent)) {
      if (STAGE.exec(entry)?.[1] !== name) continue;
      const stage = join(parent, entry), carried = join(stage, "root", OWNED_PREFIX);
      if (await present(carried) && (await lstat(target).catch(() => undefined))?.isDirectory() && !(await present(owned))) await rename(carried, owned);
      await removeTree(stage); changed = true;
    }
    if (changed) await syncDirectory(parent);
  }
  private async scan(projectId: string, path: string, previous?: WorkspaceManifest) {
    const root = await this.projectRoot(path);
    let skipped = 0;
    const manifest = await captureWorkspace({ roots: [root], cwd: root, storeDir: this.store(projectId), previous: previous?.roots[0] === root ? previous : undefined, onSkipped: () => { skipped += 1; } });
    this.skipped.set(projectId, skipped);
    return manifest;
  }
  async exportTree(projectId: string): Promise<WorkspaceManifest> {
    const project = this.project(projectId);
    return this.queue(projectId, async () => {
      const manifest = await this.scan(projectId, project.path, this.read(projectId, "applied", parseApplied)?.baseline);
      const syncDir = this.dir(projectId);
      const exportsDir = join(syncDir, "exports");
      mkdirSync(exportsDir, { recursive: true, mode: 0o700 });
      const nowMs = Date.now();
      const record: ExportRootRecord = {
        version: 1,
        manifestId: manifest.id,
        hashes: [...manifestChunkHashes([manifest])].sort(),
        exportedAt: nowMs,
        expiresAt: nowMs + EXPORT_RETENTION_MS,
      };
      writeSealed(join(exportsDir, `${manifest.id}.sealed`), this.key, `project-sync:${projectId}:export:${manifest.id}`, record);
      this.lastBlobReadAt.set(projectId, nowMs);
      return manifest;
    });
  }

  private diskLeaseActive(syncDir: string, projectId: string, nowMs: number): boolean {
    const active = this.expireLease(projectId, nowMs);
    if (active) return true;
    const saved = this.readAt(syncDir, projectId, "upload-lease", parseUploadLease);
    if (!saved) return false;
    if (saved.committing) return true;
    const updatedAt = Date.parse(saved.updatedAt);
    return Number.isFinite(updatedAt) && nowMs <= updatedAt + UPLOAD_LEASE_MS + UPLOAD_LEASE_RECOVERY_GRACE_MS;
  }

  private async pruneProjectRefs(projectId: string, syncDir: string, options: ProjectSyncGcOptions): Promise<number> {
    if (this.serial.has(projectId) || this.changing.has(projectId) ||
        (this.activeOperations.get(projectId) ?? 0) > 0 || this.pruningProjects.has(projectId)) {
      return 0;
    }
    const now = options.now ?? Date.now;
    const activeReadGraceMs = options.activeReadGraceMs ?? ACTIVE_READ_GRACE_MS;
    const sharedPoolDirectory = join(this.config.stateDir, "workspace-pool");
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    this.pruningProjects.set(projectId, gate);
    try {
      return await this.queue(projectId, async () => {
        options.signal?.throwIfAborted();
        const nowMs = now();
        if (this.changing.has(projectId) || (this.activeOperations.get(projectId) ?? 0) > 0) return 0;
        const lastUpload = this.lastUploadActivityAt.get(projectId);
        if (lastUpload !== undefined && nowMs - lastUpload < UPLOAD_LEASE_MS) return 0;
        const lastRead = this.lastBlobReadAt.get(projectId);
        if (lastRead !== undefined && nowMs - lastRead < activeReadGraceMs) return 0;
        let received: Received | undefined;
        let applied: Applied | undefined;
        let exportRoots: { liveHashes: Set<string>; expiredFiles: string[]; legacyRewrite?: LegacyExportedStore | "delete" };
        try {
          this.flushPendingLeaseClear(projectId);
          if (this.diskLeaseActive(syncDir, projectId, nowMs)) return 0;
          received = this.readAt(syncDir, projectId, "received", parseReceived);
          applied = this.readAt(syncDir, projectId, "applied", parseApplied);
          exportRoots = await this.readExportRoots(syncDir, projectId, nowMs, options.exportRetentionMs);
        } catch {
          return 0;
        }
        for (const file of exportRoots.expiredFiles) rmSync(file, { force: true });
        if (exportRoots.legacyRewrite === "delete") rmSync(join(syncDir, "exported.sealed"), { force: true });
        else if (exportRoots.legacyRewrite) this.writeAt(syncDir, projectId, "exported", exportRoots.legacyRewrite);
        const keepHashes = new Set([
          ...manifestChunkHashes([received?.manifest, applied?.manifest, applied?.baseline]),
          ...exportRoots.liveHashes,
        ]);
        const pruned = await pruneScopeRefs({
          scopeDirectory: join(syncDir, "blobs"),
          keepHashes,
          sharedPoolDirectory,
          graceMs: options.refGraceMs,
          now,
          signal: options.signal,
        });
        return pruned.removed;
      }, options.signal);
    } finally {
      this.pruningProjects.delete(projectId);
      releaseGate();
    }
  }

  async collectGarbage(options: ProjectSyncGcOptions = {}): Promise<ProjectSyncGcResult> {
    await Promise.allSettled([...this.recoveries.values()]);
    options.signal?.throwIfAborted();
    const inspectHybrid = options.inspectHybridSessions ?? this.inspectHybridSessions;
    const legacyCheck = options.hasLegacyHybridWriters ?? this.hasLegacyHybridWriters;
    let liveHybridSessionIds: ReadonlySet<string> | undefined = options.liveHybridSessionIds;
    if (inspectHybrid) {
      let inspection: HybridSessionsInspection;
      try { inspection = await inspectHybrid(); }
      catch { return { prunedProjects: 0, prunedSessions: 0, removedRefs: 0, pool: emptyCollectResult("deferred-legacy-writer") }; }
      if (inspection.legacyActive) {
        return { prunedProjects: 0, prunedSessions: 0, removedRefs: 0, pool: emptyCollectResult("deferred-legacy-writer") };
      }
      liveHybridSessionIds = inspection.liveSessionIds;
    } else if (legacyCheck) {
      let legacyActive = true;
      try { legacyActive = await legacyCheck(); } catch { legacyActive = true; }
      if (legacyActive) {
        return { prunedProjects: 0, prunedSessions: 0, removedRefs: 0, pool: emptyCollectResult("deferred-legacy-writer") };
      }
    }
    const projectsRoot = join(this.config.stateDir, "projects");
    const sharedPoolDirectory = join(this.config.stateDir, "workspace-pool");
    let prunedProjects = 0;
    let removedRefs = 0;
    let projectNames: string[] = [];
    try {
      projectNames = await readdir(projectsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const projectId of projectNames) {
      options.signal?.throwIfAborted();
      const syncDir = join(projectsRoot, projectId, "sync");
      if (!existsSync(join(syncDir, "blobs"))) continue;
      const removed = await this.pruneProjectRefs(projectId, syncDir, options).catch(() => 0);
      if (removed > 0) {
        prunedProjects += 1;
        removedRefs += removed;
      }
    }
    let prunedSessions = 0;
    if (liveHybridSessionIds !== undefined) {
      const hybridPruned = await pruneHybridSessionRefs({
        stateDir: this.config.stateDir,
        sharedPoolDirectory,
        liveSessionIds: liveHybridSessionIds,
        graceMs: options.refGraceMs,
        exportRetentionMs: options.exportRetentionMs,
        now: options.now,
        signal: options.signal,
      }).catch(() => ({ prunedSessions: 0, removedRefs: 0 }));
      prunedSessions = hybridPruned.prunedSessions;
      removedRefs += hybridPruned.removedRefs;
    }
    const scopeDirectories = await discoverHostWorkspaceScopes(this.config.stateDir);
    const pool = await collectSharedPool({
      sharedPoolDirectory,
      scopeDirectories,
      graceMs: options.graceMs,
      sweepBatchSize: options.sweepBatchSize,
      now: options.now,
      signal: options.signal,
    });
    return { prunedProjects, prunedSessions, removedRefs, pool };
  }

  scheduleGarbageCollection(force = false): void {
    if (this.closed || this.gcTask) return;
    const nowMs = Date.now();
    if (!force && nowMs - this.lastScheduledGcAt < GC_MIN_INTERVAL_MS) return;
    this.lastScheduledGcAt = nowMs;
    const controller = new AbortController();
    this.gcController = controller;
    let task: Promise<void>;
    task = this.collectGarbage({ signal: controller.signal }).then(() => {}, () => {}).finally(() => {
      if (this.gcTask === task) this.gcTask = undefined;
      if (this.gcController === controller) this.gcController = undefined;
    });
    this.gcTask = task;
  }

  close(): Promise<void> {
    this.closed = true;
    this.gcController?.abort();
    return this.gcTask ?? Promise.resolve();
  }
}

const STAGE = /^\.(.+)\.infinite-stage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const present = async (path: string) => Boolean(await lstat(path).catch(() => undefined));
async function syncDirectory(path: string) {
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
function syncDirectorySync(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temporary, file);
}

async function removeTree(path: string) {
  try { await rm(path, { recursive: true, force: true }); return; } catch (error) {
    if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") || !(await lstat(path)).isDirectory()) throw error;
  }
  await ownerWritable(path);
  await rm(path, { recursive: true, force: true });
}
async function ownerWritable(directory: string) {
  await chmod(directory, 0o700);
  for (const entry of await readdir(directory, { withFileTypes: true })) if (entry.isDirectory()) await ownerWritable(join(directory, entry.name));
}
async function canonical(path: string): Promise<string> {
  try { return await realpath(path); } catch (error) {
    const absolute = resolve(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(absolute) === absolute) throw error;
    return join(await canonical(dirname(absolute)), basename(absolute));
  }
}
