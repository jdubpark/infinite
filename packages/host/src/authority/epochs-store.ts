import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unseal, writeSealed } from "../vault.js";
import { normalizeGenerationFloor, scopeKeyString, type AuthorityTransitionAction, type ScopeRecord } from "./types.js";

export const AUTHORITY_EPOCHS_FILE = "authority-epochs.sealed";
const AUTHORITY_EPOCHS_SEAL_SCOPE = "authority-epochs";

export type ConfigAuthorityScopeKind = "audience-slack" | "connector" | "device-auth";

export interface StoredConfigScope extends ScopeRecord {
  kind: ConfigAuthorityScopeKind;
}

export interface AuthorityEpochsFile {
  version: 1;
  scopes: Record<string, StoredConfigScope>;
}

const configScopeSchema = z.object({
  kind: z.enum(["audience-slack", "connector", "device-auth"]),
  scopeId: z.string().min(1).max(200),
  generation: z.number().int().min(1),
  retiredThrough: z.number().int().min(0),
  active: z.boolean(),
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
  updatedAt: z.string().min(1).max(64),
}).strict();

const epochsFileSchema: z.ZodType<AuthorityEpochsFile> = z.object({
  version: z.literal(1),
  scopes: z.record(z.string().min(1).max(256), configScopeSchema),
}).strict();

export interface ConfigScopeTransition {
  record: StoredConfigScope;
  fromGeneration: number;
  action: AuthorityTransitionAction;
}

export interface DesiredConfigScope {
  kind: ConfigAuthorityScopeKind;
  scopeId: string;
  bindingDigest: string;
}

export type EpochsStorageState = "missing" | "loaded" | "unreadable";

export type EpochsDiskCheck =
  | { ok: true; state: "missing" | "loaded"; recovered: boolean }
  | { ok: false; state: "unreadable" };

export class AuthorityEpochsStore {
  private readonly file: string;
  private readonly key: Buffer;
  private data: AuthorityEpochsFile = { version: 1, scopes: {} };
  private state: EpochsStorageState = "missing";
  private readonly highWater = new Map<string, number>();
  private pendingRecoveryCheck = false;

  constructor(stateDir: string, key: Buffer) {
    this.file = join(stateDir, AUTHORITY_EPOCHS_FILE);
    this.key = key;
    this.reload();
  }

  get filePath(): string {
    return this.file;
  }

  storageState(): EpochsStorageState {
    return this.state;
  }

  isReadable(): boolean {
    return this.state !== "unreadable";
  }

  private recordHighWater(scopes: Record<string, StoredConfigScope>): void {
    for (const [key, entry] of Object.entries(scopes)) {
      const prev = this.highWater.get(key) ?? 0;
      if (entry.generation > prev) this.highWater.set(key, entry.generation);
    }
  }

  reload(): boolean {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (this.state !== "missing" || this.highWater.size > 0) {
          this.state = "unreadable";
          return false;
        }
        this.data = { version: 1, scopes: {} };
        this.state = "missing";
        return true;
      }
      this.state = "unreadable";
      return false;
    }
    try {
      const parsed = epochsFileSchema.safeParse(unseal<unknown>(this.key, AUTHORITY_EPOCHS_SEAL_SCOPE, raw));
      if (!parsed.success) {
        this.state = "unreadable";
        return false;
      }
      this.data = parsed.data;
      this.recordHighWater(parsed.data.scopes);
      this.state = "loaded";
      return true;
    } catch {
      this.state = "unreadable";
      return false;
    }
  }

  checkDisk(): EpochsDiskCheck {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (this.state !== "missing" || this.highWater.size > 0) {
          this.state = "unreadable";
          return { ok: false, state: "unreadable" };
        }
        this.state = "missing";
        return { ok: true, state: "missing", recovered: false };
      }
      this.state = "unreadable";
      return { ok: false, state: "unreadable" };
    }
    try {
      const parsed = epochsFileSchema.safeParse(unseal<unknown>(this.key, AUTHORITY_EPOCHS_SEAL_SCOPE, raw));
      if (!parsed.success) {
        this.state = "unreadable";
        return { ok: false, state: "unreadable" };
      }
      const wasUnreadable = this.state === "unreadable";
      const changed = JSON.stringify(parsed.data) !== JSON.stringify(this.data);
      this.data = parsed.data;
      this.state = "loaded";
      if (wasUnreadable || changed) this.pendingRecoveryCheck = true;
      return { ok: true, state: "loaded", recovered: this.pendingRecoveryCheck };
    } catch {
      this.state = "unreadable";
      return { ok: false, state: "unreadable" };
    }
  }

  markRecoveryChecked(): void {
    this.pendingRecoveryCheck = false;
  }

  verifyReadableOnDisk(): boolean {
    return this.checkDisk().ok;
  }

  get(kind: ConfigAuthorityScopeKind, scopeId: string): StoredConfigScope | undefined {
    if (this.state === "unreadable") return undefined;
    const key = scopeKeyString({ kind, scopeId });
    const entry = Object.hasOwn(this.data.scopes, key) ? this.data.scopes[key] : undefined;
    return entry ? { ...entry } : undefined;
  }

  all(): StoredConfigScope[] {
    if (this.state === "unreadable") return [];
    return Object.values(this.data.scopes).map(entry => ({ ...entry }));
  }

  reconcile(
    desired: readonly DesiredConfigScope[],
    updatedAt: string,
    kindsToReconcile: readonly ConfigAuthorityScopeKind[] = ["audience-slack", "connector", "device-auth"],
    skipScopeKeys?: ReadonlySet<string>,
  ): { ok: true; transitions: ConfigScopeTransition[] } | { ok: false } {
    if (!this.checkDisk().ok) return { ok: false };
    const nextScopes: Record<string, StoredConfigScope> = {};
    for (const [key, entry] of Object.entries(this.data.scopes)) {
      nextScopes[key] = { ...entry };
    }
    const desiredMap = new Map<string, DesiredConfigScope>();
    for (const item of desired) {
      const key = scopeKeyString(item);
      if (!skipScopeKeys?.has(key)) desiredMap.set(key, item);
    }
    const kindSet = new Set<ConfigAuthorityScopeKind>(kindsToReconcile);
    const transitions: ConfigScopeTransition[] = [];
    let changed = false;

    for (const [key, existing] of Object.entries(nextScopes)) {
      if (!kindSet.has(existing.kind)) continue;
      if (skipScopeKeys?.has(key)) continue;
      if (desiredMap.has(key)) continue;
      if (!existing.active) continue;
      const floor = Math.max(existing.generation, this.highWater.get(key) ?? 0);
      const nextGen = floor + 1;
      const normalized = normalizeGenerationFloor(nextGen, nextGen, false, nextGen);
      const updated: StoredConfigScope = {
        ...existing,
        generation: normalized.generation,
        retiredThrough: normalized.retiredThrough,
        active: false,
        updatedAt,
      };
      nextScopes[key] = updated;
      transitions.push({ record: updated, fromGeneration: existing.generation, action: "config-drift" });
      changed = true;
    }

    for (const [key, want] of desiredMap) {
      const existing = Object.hasOwn(nextScopes, key) ? nextScopes[key] : undefined;
      const seenFloor = this.highWater.get(key) ?? 0;
      if (!existing) {
        const gen = Math.max(1, seenFloor + (seenFloor > 0 ? 1 : 0));
        const normalized = normalizeGenerationFloor(gen, gen, true, seenFloor);
        const created: StoredConfigScope = {
          kind: want.kind,
          scopeId: want.scopeId,
          generation: normalized.generation,
          retiredThrough: normalized.retiredThrough,
          active: true,
          bindingDigest: want.bindingDigest,
          updatedAt,
        };
        nextScopes[key] = created;
        transitions.push({ record: created, fromGeneration: seenFloor, action: seenFloor > 0 ? "grant" : "init" });
        changed = true;
        continue;
      }
      if (!existing.active) {
        const nextGen = Math.max(existing.generation, seenFloor) + 1;
        const normalized = normalizeGenerationFloor(nextGen, nextGen, true, Math.max(existing.retiredThrough, existing.generation));
        const reactivated: StoredConfigScope = {
          ...existing,
          generation: normalized.generation,
          retiredThrough: normalized.retiredThrough,
          active: true,
          bindingDigest: want.bindingDigest,
          updatedAt,
        };
        nextScopes[key] = reactivated;
        transitions.push({ record: reactivated, fromGeneration: existing.generation, action: "grant" });
        changed = true;
        continue;
      }
      if (existing.bindingDigest !== want.bindingDigest) {
        const nextGen = Math.max(existing.generation, seenFloor) + 1;
        const normalized = normalizeGenerationFloor(nextGen, nextGen, true, nextGen - 1);
        const updated: StoredConfigScope = {
          ...existing,
          generation: normalized.generation,
          retiredThrough: normalized.retiredThrough,
          active: true,
          bindingDigest: want.bindingDigest,
          updatedAt,
        };
        nextScopes[key] = updated;
        transitions.push({ record: updated, fromGeneration: existing.generation, action: "config-drift" });
        changed = true;
      }
    }

    if (changed) {
      const nextFile: AuthorityEpochsFile = { version: 1, scopes: nextScopes };
      if (!this.persist(nextFile)) return { ok: false };
    }
    return { ok: true, transitions };
  }

  retireScope(
    kind: ConfigAuthorityScopeKind,
    scopeId: string,
    updatedAt: string,
  ): { ok: true; transition?: ConfigScopeTransition } | { ok: false } {
    if (!this.checkDisk().ok) return { ok: false };
    const key = scopeKeyString({ kind, scopeId });
    const existing = Object.hasOwn(this.data.scopes, key) ? this.data.scopes[key] : undefined;
    if (!existing) return { ok: true };
    if (!existing.active) return { ok: true };
    const nextGen = Math.max(existing.generation, this.highWater.get(key) ?? 0) + 1;
    const normalized = normalizeGenerationFloor(nextGen, nextGen, false, nextGen);
    const updated: StoredConfigScope = {
      ...existing,
      generation: normalized.generation,
      retiredThrough: normalized.retiredThrough,
      active: false,
      updatedAt,
    };
    const nextFile: AuthorityEpochsFile = {
      version: 1,
      scopes: { ...this.data.scopes, [key]: updated },
    };
    if (!this.persist(nextFile)) return { ok: false };
    return { ok: true, transition: { record: updated, fromGeneration: existing.generation, action: "revoke" } };
  }

  private persist(nextFile: AuthorityEpochsFile): boolean {
    try {
      if (!epochsFileSchema.safeParse(nextFile).success) return false;
      writeSealed(this.file, this.key, AUTHORITY_EPOCHS_SEAL_SCOPE, nextFile);
      this.data = nextFile;
      this.recordHighWater(nextFile.scopes);
      this.state = "loaded";
      return true;
    } catch {
      this.state = "unreadable";
      return false;
    }
  }
}
