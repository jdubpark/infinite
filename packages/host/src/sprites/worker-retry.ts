import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { unsealWith, writeSealed } from "../vault.js";
import { RESUME_LIMIT, type StartRecord } from "./worker-resume-state.js";

const infrastructureDelays = [5, 10, 20, 40, 60, 60, 60, 60, 60];
const hourlyLimit = 10;
const reasons = {
  status: "The host could not verify the saved worker status.",
  claim: "The host could not verify the saved worker identity.",
  census: "The host could not check the worker process.",
  profile: "The host could not restore the provider configuration.",
  lookup: "The Sprites API could not confirm the Sprite.",
  owner: "The host could not verify Sprite ownership.",
  token: "The host could not obtain a scoped Sprite token.",
  channel: "The permission channel was unavailable.",
  spawn: "The host could not start a replacement worker.",
  deadline: "The worker missed its 20 second link deadline.",
  mismatch: "Runner replay did not match the journal.",
  link: "The worker lost the runner link.",
  early: "The worker died before it could attach and match replay.",
  unstable: "The worker died before its connection stabilized.",
  hourly: `The host started ${hourlyLimit} replacement workers for this member in the past hour.`,
  unreadable: "The host could not verify the retry record.",
};

const reason = z.enum(Object.keys(reasons) as (keyof typeof reasons)[]);
export type PreparationFailure = Exclude<keyof typeof reasons, StartRecord["failure"] | "early" | "unstable" | "hourly" | "unreadable">;

const retry = z.strictObject({
  version: z.literal(1),
  attempts: z.int().nonnegative().max(RESUME_LIMIT),
  infrastructure: z.int().nonnegative().max(infrastructureDelays.length + 1),
  retryAt: z.int().nonnegative(),
  lastAttemptId: z.uuid().optional(),
  starts: z.array(z.int().nonnegative()).max(hourlyLimit).default([]),
  reason: reason.optional(),
  exhaustion: z.strictObject({ id: z.uuid(), at: z.int().nonnegative(), reported: z.boolean() }).optional(),
  resets: z.array(z.string().min(1)),
});
type Budget = z.infer<typeof retry>;
const fresh = (): Budget => ({ version: 1, attempts: 0, infrastructure: 0, retryAt: 0, resets: [], starts: [] });

function delayed(value: Budget, seconds: number | undefined): Budget {
  if (seconds === undefined) return { ...value, retryAt: 0, exhaustion: { id: randomUUID(), at: Date.now(), reported: false } };
  return { ...value, retryAt: Date.now() + seconds * 1000 };
}

export function retryMessage(budget: Budget, memberId: string, sessionId: string) {
  const count = budget.attempts === RESUME_LIMIT ? ` after ${RESUME_LIMIT} attempts` : "";
  return `The host could not reconnect member ${memberId} to its Sprite${count}. ${reasons[budget.reason ?? "unreadable"]}` +
    " The member remains unavailable. Its provider may still be running." +
    ` The owner can retry with POST /api/sessions/${sessionId}/resume and a fresh requestId.`;
}

export class SpriteWorkerRetry {
  private readonly file: string;
  private readonly scope: string;

  constructor(dir: string, private readonly key: Buffer, sessionId: string) {
    this.file = join(dir, "sprite-retry.sealed");
    this.scope = sessionId + ":sprite-retry";
  }

  read() {
    let raw: string;
    try { raw = readFileSync(this.file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fresh();
      throw error;
    }
    return unsealWith(this.key, this.scope, raw, value => retry.parse(value));
  }

  waiting() {
    try {
      const budget = this.read();
      return budget.exhaustion?.reported || budget.retryAt > Date.now();
    } catch { return false; }
  }

  private save(value: Budget) {
    writeSealed(this.file, this.key, this.scope, retry.parse(value));
    return value;
  }

  underLock() {
    try { return this.read(); }
    catch { return this.save(delayed({ ...fresh(), reason: "unreadable" }, undefined)); }
  }

  preparationFailed(budget: Budget, reason: PreparationFailure) {
    return this.save(delayed({ ...budget, infrastructure: budget.infrastructure + 1, reason },
      infrastructureDelays[budget.infrastructure]));
  }

  started(budget: Budget) {
    if (budget.infrastructure) this.save({ ...budget, infrastructure: 0, retryAt: 0 });
  }

  workerGone(budget: Budget, start?: StartRecord) {
    if (!start?.attemptId || start.attemptId === budget.lastAttemptId) return budget;
    const cutoff = Date.now() - 3_600_000;
    const starts = budget.starts.filter(at => at > cutoff);
    if (start.startedAt !== undefined && start.startedAt > cutoff) starts.push(start.startedAt);
    const attempts = start.phase === "stable" ? 0 : budget.attempts + 1;
    const next = { ...budget, starts, attempts, lastAttemptId: start.attemptId, infrastructure: 0 };
    if (starts.length >= hourlyLimit) return this.save(delayed({ ...next, reason: "hourly" }, undefined));
    if (start.phase === "stable") return this.save({ ...next, retryAt: 0, reason: undefined });
    const reason = start.failure ?? (start.phase === "attached" ? "unstable" : "early");
    return this.save(delayed({ ...next, reason }, attempts === RESUME_LIMIT ? undefined : attempts * 2));
  }

  reported(budget: Budget) {
    if (budget.exhaustion) this.save({ ...budget, exhaustion: { ...budget.exhaustion, reported: true } });
  }

  reset(budget: Budget, requestId: string) {
    this.save({ ...fresh(), lastAttemptId: budget.lastAttemptId, resets: [...budget.resets, requestId] });
  }
}
