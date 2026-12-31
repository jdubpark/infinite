import { NOOP_TRACER, traceHash, type ConformanceTracer } from "../conformance/trace.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { initialAttention } from "@infinite/attention";
import { bootId } from "../process-census.js";
import { inventoryRuntimeProcesses } from "../team-retirement.js";
import { agentProfileSchema, type Bootstrap, type WorkerState } from "../types.js";
import { unsealWith, writeSealed } from "../vault.js";

export const RESUME_LIMIT = 3;
export const STABLE_LINK_MS = 60_000;

const worker = z.strictObject({ pid: z.int().gt(1), boot: z.string(), born: z.string() });
const failure = z.enum(["deadline", "mismatch", "link"]);
const record = z.strictObject({
  version: z.literal(1),
  epoch: z.int().positive(),
  attempts: z.int().min(0).max(RESUME_LIMIT).optional(),
  retryAt: z.int().nonnegative().optional(),
  phase: z.enum(["reserved", "starting", "attached", "stable"]).optional(),
  attemptId: z.uuid().optional(),
  startedAt: z.int().nonnegative().optional(),
  failure: failure.optional(),
  worker: worker.optional(),
  profile: agentProfileSchema,
  hooks: z.strictObject({ claude: z.boolean(), codex: z.boolean() }),
});
export type StartRecord = z.infer<typeof record>;

export type ReserveTraceContext = {
  readonly attempt: number;
  readonly fromEpoch: number;
  readonly outFrom: number;
  readonly tracer: ConformanceTracer;
};

export class SpriteWorkerStarts {
  private readonly path: string;
  private readonly scope: string;
  private readonly sessionId: string;
  private readonly tracer: ConformanceTracer;

  constructor(private readonly dir: string, private readonly key: Buffer, sessionId: string, tracer: ConformanceTracer = NOOP_TRACER) {
    this.path = join(dir, "sprite-worker.sealed");
    this.scope = sessionId + ":sprite-worker";
    this.sessionId = sessionId;
    this.tracer = tracer;
  }

  async exclusive(work: () => Promise<void>, attempt = 0) {
    const lock = new DatabaseSync(join(this.dir, "sprite-worker.lock"), { timeout: 0 });
    let acquired = false;
    try {
      try {
        lock.exec("BEGIN IMMEDIATE");
        acquired = true;
      } catch (error) {
        if ((error as { errcode?: number }).errcode === 5) {
          if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.lock", { attempt, held: false });
          return false;
        }
        throw error;
      }
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.lock", { attempt, held: true });
      await work();
      return true;
    } finally {
      lock.close();
      if (acquired) {
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.unlock", { attempt });
      }
    }
  }

  read(): StartRecord | undefined {
    let raw: string;
    try { raw = readFileSync(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    return unsealWith(this.key, this.scope, raw, value => record.parse(value));
  }

  private writeRecord(value: StartRecord) {
    const parsed = record.parse(value);
    writeSealed(this.path, this.key, this.scope, parsed);
    return parsed;
  }

  private emitRecorded(value: StartRecord, activeTracer: ConformanceTracer = this.tracer) {
    if (activeTracer.enabled) activeTracer.record("sprite-ownership", this.sessionId, "sprite.start-recorded", {
      epoch: value.epoch,
      phase: value.phase ?? "none",
      pid: value.worker?.pid ?? null,
      boot: value.worker ? traceHash(value.worker.boot) : null,
      born: value.worker ? traceHash(value.worker.born) : null,
      failure: value.failure ?? null,
    });
  }

  private save(value: StartRecord) {
    this.emitRecorded(this.writeRecord(value));
  }

  async launch(input: Pick<Bootstrap, "session" | "profile" | "permissionChannel"> & Pick<StartRecord, "hooks">,
    publishAndStart: () => Promise<void>) {
    const started = await this.exclusive(async () => {
      if (existsSync(join(this.dir, "meta.sealed"))) throw new Error("The Sprite session is already recorded");
      const { session, profile, hooks, permissionChannel } = input;
      const previous = this.read();
      if (previous?.worker || previous?.attempts || previous?.phase || existsSync(join(this.dir, "events")))
        throw new Error("The Sprite session already has a worker history");
      this.save({ version: 1, epoch: 1, profile, hooks });
      writeSealed(join(this.dir, "status.sealed"), this.key, session.id + ":status", {
        status: "starting", runtime: session.runtime, seq: 0, screen: "", attention: initialAttention(session.createdAt, true),
        capabilities: { terminalSnapshot: 1, inputControl: 1 }, permissionSocketPath: permissionChannel?.socket,
      } satisfies WorkerState);
      await publishAndStart();
    });
    if (!started) throw new Error("A Sprite worker is already starting");
  }

  reserve(previous: StartRecord | undefined, epoch: number, plan: Pick<StartRecord, "profile" | "hooks">, trace?: ReserveTraceContext) {
    if (previous && previous.epoch > epoch) throw new Error("The Sprite resume epoch went backwards");
    const saved = this.writeRecord({ version: 1, phase: "reserved", epoch, profile: plan.profile, hooks: plan.hooks });
    if (trace) {
      const reserveTracer = trace.tracer;
      if (reserveTracer.enabled) reserveTracer.record("sprite-ownership", this.sessionId, "sprite.reserve", {
        attempt: trace.attempt,
        fromEpoch: trace.fromEpoch,
        epoch,
        outFrom: trace.outFrom,
      });
      this.emitRecorded(saved, reserveTracer);
    } else {
      this.emitRecorded(saved);
    }
  }

  async starting(pid: number, bootstrap: Pick<Bootstrap, "sprite" | "profile" | "attention">) {
    const { sprite, profile, attention } = bootstrap;
    if (!sprite) throw new Error("Missing Sprite bootstrap");
    const row = (await inventoryRuntimeProcesses()).find(item => item.pid === pid);
    if (!row || row.state.startsWith("Z")) throw new Error("The Sprite worker did not start");
    const prior = this.read();
    if (!prior || prior.epoch !== sprite.epoch || prior.worker || prior.phase !== (sprite.resume ? "reserved" : undefined)) {
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.starting-refused", { epoch: sprite.epoch, pid });
      throw new Error("The Sprite worker start changed");
    }
    const boot = bootId();
    const saved = this.writeRecord({
      version: 1, epoch: sprite.epoch, profile, hooks: attention.hooks,
      ...(sprite.resume ? { phase: "starting" as const, attemptId: randomUUID(), startedAt: Date.now() } : {}),
      worker: { pid, boot, born: row.born },
    });
    if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.starting", {
      epoch: sprite.epoch,
      pid,
      boot: traceHash(boot),
      born: traceHash(row.born),
    });
    this.emitRecorded(saved);
  }

  private owned(epoch: number) {
    const current = this.read();
    if (!current?.attemptId || current.epoch !== epoch || current.worker?.pid !== process.pid) {
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.owner-refused", { epoch, pid: process.pid });
      throw new Error("The Sprite worker no longer owns this start");
    }
    return current;
  }

  attached(epoch: number) {
    const current = this.owned(epoch);
    if (current.phase === "starting") {
      const saved = this.writeRecord({ ...current, phase: "attached" });
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.attached", { epoch, pid: process.pid });
      this.emitRecorded(saved);
    }
  }

  stable(epoch: number) {
    const current = this.owned(epoch);
    if (current.phase === "attached" && !current.failure) {
      const saved = this.writeRecord({ ...current, phase: "stable" });
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.stable", { epoch, pid: process.pid });
      this.emitRecorded(saved);
    }
  }

  failed(epoch: number, reason: z.infer<typeof failure>) {
    const current = this.owned(epoch);
    if (!current.failure && current.phase !== "stable") this.save({ ...current, failure: reason });
  }
}

export async function workerGone(start: StartRecord | undefined, sealedPid: number | undefined) {
  const identity = start?.worker;
  if (start && !identity) return true;
  const pid = identity?.pid ?? sealedPid;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return false;
  const boot = bootId();
  if (identity && boot !== "unsupported" && identity.boot !== "unsupported" && identity.boot !== boot) return true;
  const row = (await inventoryRuntimeProcesses()).find(item => item.pid === pid);
  return !row || row.state.startsWith("Z") || Boolean(identity && identity.born !== row.born);
}
