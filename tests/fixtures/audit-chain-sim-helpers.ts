import { accessSync, constants, cpSync, existsSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SignedCheckpoint, WitnessRecord } from "@infinite/remote";
import type { AnchorLatestResult, AnchorPutResult, AuditAnchor } from "../../packages/host/src/audit/anchor.js";
import { EvidenceStore } from "../../packages/host/src/evidence/store.js";
import { AuditChain } from "../../packages/host/src/evidence/audit-chain.js";
import { hashAuditRowFast, type SealedAuditDetail } from "../../packages/host/src/evidence/audit-chain-verify.js";
import type {
  PermissionAgentCore,
  PermissionQualification,
  PermissionRequest,
  PermissionReview,
} from "../../packages/host/src/permission-agent-types.js";
import type { Config } from "../../packages/host/src/types.js";

export type MutantId = "M1" | "M2" | "M3" | "M4" | "M5" | "M6" | "M7" | "M8" | "M9" | "M10" | "M11";

export class SimViolation extends Error {
  readonly invariant: string;
  constructor(seed: number, step: number, invariant: string, detail: string) {
    super(`seed=${seed} step=${step}: ${invariant}: ${detail}`);
    this.invariant = invariant;
  }
}

export class SeededRng {
  private state: number;
  constructor(seed: number) {
    this.state = (seed >>> 0) || 1;
  }
  next(): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state / 0x100000000;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
}

export class MemoryAnchor implements AuditAnchor {
  available = true;
  private readonly items = new Map<string, SignedCheckpoint>();
  private newest: SignedCheckpoint | undefined;

  async put(signed: SignedCheckpoint): Promise<AnchorPutResult> {
    if (!this.available) return { ok: false, reason: "down" };
    const c = signed.checkpoint;
    const key = `${c.instanceId}:${c.restoreEpoch}:${c.seq}`;
    if (this.items.has(key)) return { ok: false, reason: "exists" };
    this.items.set(key, structuredClone(signed));
    if (
      !this.newest
      || c.restoreEpoch > this.newest.checkpoint.restoreEpoch
      || (c.restoreEpoch === this.newest.checkpoint.restoreEpoch && c.seq > this.newest.checkpoint.seq)
    ) {
      this.newest = structuredClone(signed);
    }
    return { ok: true, receipt: `mem-${key}` };
  }

  async latest(): Promise<AnchorLatestResult> {
    if (!this.available) return { ok: false, reason: "down" };
    return { ok: true, ...(this.newest ? { checkpoint: structuredClone(this.newest) } : {}) };
  }
}

export type WitnessPeer = {
  id: string;
  role: "owner" | "controller" | "viewer";
  record?: WitnessRecord;
  prompted?: boolean;
};

export type Snapshot = {
  id: number;
  dir: string;
  seq: number;
  restoreEpoch: number;
  haltRevision: number;
  haltEpochRevision: number;
  epochDemo: string | undefined;
};

export const OWNER_ACTOR = { deviceId: "owner-1", label: "Owner phone" };
export const PROJECTS = ["demo", "beta"] as const;

export function simTempBase(): string {
  const current = tmpdir();
  if (process.platform === "linux" && !current.startsWith("/dev/shm") && existsSync("/dev/shm")) {
    try {
      accessSync("/dev/shm", constants.W_OK);
      const stat = statfsSync("/dev/shm");
      if (stat.bavail * stat.bsize >= 16 * 1024 * 1024) return "/dev/shm";
    } catch {
    }
  }
  return current;
}

export function simConfig(stateDir: string): Config {
  return {
    port: 0,
    origin: "http://127.0.0.1:0",
    stateDir,
    runDir: stateDir,
    keyFile: join(stateDir, "vault.key"),
    tokens: [
      { id: "owner-1", label: "Owner", role: "owner", hash: "1".repeat(64) },
      { id: "ctrl-1", label: "Controller", role: "controller", hash: "2".repeat(64) },
      { id: "view-1", label: "Viewer", role: "viewer", hash: "3".repeat(64) },
    ],
    projects: [
      { id: "demo", name: "Demo", path: stateDir },
      { id: "beta", name: "Beta", path: stateDir },
    ],
    agents: {},
    autonomy: {
      fuse: {
        host: { launchesPerHour: 1 },
        project: { launchesPerHour: 1000 },
      },
    },
    environment: "local",
    enableDemo: false,
    maxSessions: 4,
  };
}

export class SimPermissionCore implements PermissionAgentCore {
  binding(): string { return "sim-rules-1"; }
  readiness() { return { ready: true, reasons: [] }; }
  familyOf() { return "sim-family"; }
  classify() { return undefined; }
  qualify(request: PermissionRequest): PermissionQualification {
    if (!request.shape.completeEvidence) return { qualified: false, reason: "incomplete-evidence" };
    if (!request.shape.oneShotAccept) return { qualified: false, reason: "no-one-shot-accept" };
    if (!request.shape.oneShotReject) return { qualified: false, reason: "no-one-shot-reject" };
    return { qualified: true };
  }
  readRules() { return { match: undefined, raised: [] }; }
  raise() { return []; }
  async review(): Promise<PermissionReview> {
    return {
      verdict: "allow",
      tiers: [{
        tier: "strong",
        profileId: "sim-strong",
        family: "sim-family",
        startedAt: "2026-12-29T12:00:00.000Z",
        endedAt: "2026-12-29T12:00:01.000Z",
      }],
      note: "sim-allow",
    };
  }
}

export function makeSimPermissionRequest(id: string, projectId: string, action: string): PermissionRequest {
  return {
    id,
    requester: {
      kind: "team-member",
      sessionId: "s-1",
      projectId,
      taskId: "t-1",
      assignment: "t-1:implementer:a",
      role: "implementer",
      provider: "claude",
      model: "sim-model",
      sessionRoot: "/home/dev/projects/infinite",
      scratchRoots: [],
      task: { title: "Sim task", text: "Run checks." },
    },
    tool: "Bash",
    input: { command: action },
    action,
    shape: { completeEvidence: true, oneShotAccept: true, oneShotReject: true, persistentOnly: false, trustPrompt: false },
    evidenceHash: `ev:${action}`,
    reuseKey: `reuse:${action}`,
  };
}

export function installSqliteAbortTrigger(dbPath: string, triggerName: string, actionPredicateSql: string): void {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const db = new sqlite!.DatabaseSync(dbPath);
  try {
    db.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
    db.exec(
      `CREATE TRIGGER ${triggerName} BEFORE INSERT ON audit_chain `
      + `WHEN ${actionPredicateSql} `
      + `BEGIN SELECT RAISE(ABORT, 'sim-injected-tx-failure'); END`,
    );
  } finally {
    db.close();
  }
}

export function dropSqliteTrigger(dbPath: string, triggerName: string): void {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const db = new sqlite!.DatabaseSync(dbPath);
  try {
    db.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
  } finally {
    db.close();
  }
}

export function makeSimGroups(stateDir: string) {
  return {
    list: () => ({
      groups: [{
        id: "ws-1",
        name: "Workspace",
        kind: "implicit" as const,
        hidden: false,
        implicit: true,
        revision: 1,
        createdAt: "2026-12-29T00:00:00.000Z",
        updatedAt: "2026-12-29T00:00:00.000Z",
        repos: PROJECTS.map(projectId => ({
          projectId,
          name: projectId,
          path: stateDir,
          checkouts: [{ projectId, name: projectId, path: stateDir, primary: true, teamReady: true }],
        })),
      }],
      suggestions: [],
    }),
    containing: () => ({ id: "ws-1", name: "Workspace" }),
    ownerMoveMark: () => "m1",
    storedHolder: () => "ws-1",
  };
}

export function tamperPredecessorInDb(dbPath: string, targetSeq: number): void {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const db = new sqlite!.DatabaseSync(dbPath);
  try {
    db.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_update");
    db.prepare("UPDATE audit_chain SET hash = ? WHERE seq = ?").run(Buffer.alloc(32, 0xaa), targetSeq - 1);
  } finally {
    db.close();
  }
}

export function tamperSkippedSeqInDb(dbPath: string, instanceId: string, row1Hash: Uint8Array): void {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const db = new sqlite!.DatabaseSync(dbPath);
  try {
    db.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_delete");
    db.exec("DROP TRIGGER IF EXISTS audit_chain_append_only_update");
    const row3 = db.prepare("SELECT created_at, action, actor_ref, object_ref, detail_digest FROM audit_chain WHERE seq = 3").get() as {
      created_at: string;
      action: string;
      actor_ref: Uint8Array | null;
      object_ref: Uint8Array | null;
      detail_digest: Uint8Array;
    } | undefined;
    if (row3) {
      const skippedHash = hashAuditRowFast(
        Buffer.allocUnsafe(512),
        Buffer.from(instanceId, "utf8"),
        3,
        row3.created_at,
        row3.action,
        row3.actor_ref,
        row3.object_ref,
        row3.detail_digest,
        row1Hash,
      );
      db.prepare("DELETE FROM audit_chain WHERE seq = 2 OR seq > 3").run();
      db.prepare("UPDATE audit_chain SET prev_hash = ?, hash = ? WHERE seq = 3").run(row1Hash, skippedHash);
    }
  } finally {
    db.close();
  }
}

export function checkM5TamperedRange(
  stateDir: string,
  root: string,
  step: number,
  key: Buffer,
  now: () => number,
): boolean {
  const copyDir = join(root, `m5-copy-${step}`);
  cpSync(join(stateDir, "evidence"), copyDir, { recursive: true });
  const copyDbPath = join(copyDir, "evidence.sqlite3");
  tamperPredecessorInDb(copyDbPath, 3);
  const copyStore = new EvidenceStore({ databasePath: copyDbPath, vaultKey: Buffer.from(key) });
  try {
    const copyChain = new AuditChain({ store: copyStore, vaultKey: Buffer.from(key), now });
    return copyChain.verifyRange(3, 4, { seedPredecessor: false }).ok;
  } finally {
    copyStore.close();
    rmSync(copyDir, { recursive: true, force: true });
  }
}

export function assertLostHeadsRecorded(
  store: EvidenceStore,
  baseSeq: number,
  expected: ReadonlyArray<{ id: string; seq: number; headHash: string }>,
  seed: number,
  step: number,
): void {
  if (expected.length === 0) return;
  const recordedLost = store.read(db => {
    const rows = db.all<{ seq: number; action: string; encrypted_detail: string | null }>(
      "SELECT seq, action, encrypted_detail FROM audit_chain WHERE seq > ? AND action IN ('restore.acknowledged', 'witness.lost-head')",
      baseSeq,
    );
    const found = new Set<string>();
    for (const r of rows) {
      if (!r.encrypted_detail) continue;
      const opened = db.open<SealedAuditDetail>("audit_chain", String(r.seq), r.encrypted_detail);
      const ckpt = (opened.detail.seen ?? opened.detail.lostHead) as { seq?: number; headHash?: string } | undefined;
      if (ckpt && typeof ckpt.seq === "number" && typeof ckpt.headHash === "string") {
        found.add(`${ckpt.seq}:${ckpt.headHash}`);
      }
    }
    return found;
  });
  for (const item of expected) {
    if (!recordedLost.has(`${item.seq}:${item.headHash}`)) {
      throw new SimViolation(seed, step, "I8", `lost head of witness ${item.id} (${item.seq}) missing from chain`);
    }
  }
}
