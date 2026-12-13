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

export class SpriteWorkerStarts {
  private readonly path: string;
  private readonly scope: string;

  constructor(private readonly dir: string, private readonly key: Buffer, sessionId: string) {
    this.path = join(dir, "sprite-worker.sealed");
    this.scope = sessionId + ":sprite-worker";
  }

  async exclusive(work: () => Promise<void>) {
    const lock = new DatabaseSync(join(this.dir, "sprite-worker.lock"), { timeout: 0 });
    try {
      try { lock.exec("BEGIN IMMEDIATE"); }
      catch (error) {
        if ((error as { errcode?: number }).errcode === 5) return false;
        throw error;
      }
      await work();
      return true;
    } finally {
      lock.close();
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

  private save(value: StartRecord) {
    writeSealed(this.path, this.key, this.scope, record.parse(value));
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

  reserve(previous: StartRecord | undefined, epoch: number, plan: Pick<StartRecord, "profile" | "hooks">) {
    if (previous && previous.epoch > epoch) throw new Error("The Sprite resume epoch went backwards");
    this.save({ version: 1, phase: "reserved", epoch, profile: plan.profile, hooks: plan.hooks });
  }

  async starting(pid: number, bootstrap: Pick<Bootstrap, "sprite" | "profile" | "attention">) {
    const { sprite, profile, attention } = bootstrap;
    if (!sprite) throw new Error("Missing Sprite bootstrap");
    const row = (await inventoryRuntimeProcesses()).find(item => item.pid === pid);
    if (!row || row.state.startsWith("Z")) throw new Error("The Sprite worker did not start");
    const prior = this.read();
    if (!prior || prior.epoch !== sprite.epoch || prior.worker || prior.phase !== (sprite.resume ? "reserved" : undefined))
      throw new Error("The Sprite worker start changed");
    this.save({
      version: 1, epoch: sprite.epoch, profile, hooks: attention.hooks,
      ...(sprite.resume ? { phase: "starting" as const, attemptId: randomUUID(), startedAt: Date.now() } : {}),
      worker: { pid, boot: bootId(), born: row.born },
    });
  }

  private owned(epoch: number) {
    const current = this.read();
    if (!current?.attemptId || current.epoch !== epoch || current.worker?.pid !== process.pid)
      throw new Error("The Sprite worker no longer owns this start");
    return current;
  }

  attached(epoch: number) {
    const current = this.owned(epoch);
    if (current.phase === "starting") this.save({ ...current, phase: "attached" });
  }

  stable(epoch: number) {
    const current = this.owned(epoch);
    if (current.phase === "attached" && !current.failure) this.save({ ...current, phase: "stable" });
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
