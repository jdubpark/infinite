import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { KeyedQueue, mapConcurrent } from "./keyed-queue.js";
import type { SignalService } from "./signals/service.js";
import { TeamError } from "./team-workspace.js";
import { unsealWith, writeSealed } from "./vault.js";
import {
  PR_WATCH_MAX_COMMENT_WAKES,
  PR_WATCH_POLL_INTERVAL_MS,
  prWatchRegisterSchema,
  type PrWatchRegistration,
} from "./wave-p2-types.js";

const SEAL_SCOPE = "pr-watch";
const MAX_REGISTRATIONS = 500;
const MAX_REQUEST_RECEIPTS = 1000;
const MAX_SEEN_COMMENTS = 500;
const MAX_SUMMARY_LENGTH = 500;
const TIMER_TICK_MS = 30_000;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const KEY_RE = /^[\x21-\x7e]+$/;

export interface PrComment {
  id: string;
  author?: string;
  body: string;
  commit?: string;
  createdAt?: string;
}

export type FetchPrComments = (input: {
  repoSlug: string;
  prNumber: number;
  branch: string;
  projectId: string;
  since?: string;
  lastSeenCommentId?: string;
}) => Promise<readonly PrComment[]>;

export type PrWatchSignalSink = Pick<SignalService, "record">;

export interface PrWatchServiceOptions {
  stateDir: string;
  key: Buffer;
  signals?: PrWatchSignalSink;
  fetchComments?: FetchPrComments;
  now?: () => number;
}

export type PrWatchSkipReason =
  | "inactive"
  | "exhausted"
  | "interval-not-elapsed"
  | "no-fetcher"
  | "closed";

export interface PrWatchPollResult {
  id: string;
  checked: boolean;
  skippedReason?: PrWatchSkipReason;
  emitted: number;
  exhausted: boolean;
  error?: string;
  registration: PrWatchRegistration;
}

interface StoredWatch {
  registration: PrWatchRegistration;
  seenCommentIds: string[];
  lastAttemptedAt?: string;
}

interface RequestReceipt {
  id: string;
  fingerprint: string;
}

interface StoredState {
  version: 1;
  records: StoredWatch[];
  requests: Record<string, RequestReceipt>;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseStoredWatch(raw: unknown): StoredWatch | undefined {
  if (!isRecord(raw) || !isRecord(raw.registration) || !Array.isArray(raw.seenCommentIds)) return undefined;
  const reg = raw.registration;
  if (
    typeof reg.id !== "string"
    || typeof reg.projectId !== "string"
    || typeof reg.repoSlug !== "string"
    || typeof reg.branch !== "string"
    || typeof reg.prNumber !== "number"
    || !Number.isSafeInteger(reg.prNumber)
    || reg.prNumber < 1
    || typeof reg.prePushConfirmed !== "boolean"
    || typeof reg.pollIntervalMs !== "number"
    || !Number.isFinite(reg.pollIntervalMs)
    || typeof reg.maxCommentWakes !== "number"
    || !Number.isSafeInteger(reg.maxCommentWakes)
    || typeof reg.commentWakesEmitted !== "number"
    || !Number.isSafeInteger(reg.commentWakesEmitted)
    || reg.commentWakesEmitted < 0
    || typeof reg.active !== "boolean"
    || typeof reg.createdAt !== "string"
    || typeof reg.updatedAt !== "string"
    || (reg.threadId !== undefined && typeof reg.threadId !== "string")
    || (reg.lastSeenCommentId !== undefined && typeof reg.lastSeenCommentId !== "string")
    || (reg.lastCheckedAt !== undefined && typeof reg.lastCheckedAt !== "string")
    || (reg.exhaustedReason !== undefined && typeof reg.exhaustedReason !== "string")
    || (raw.lastAttemptedAt !== undefined && typeof raw.lastAttemptedAt !== "string")
  ) {
    return undefined;
  }
  const pollIntervalMs = Math.max(PR_WATCH_POLL_INTERVAL_MS, Math.min(3_600_000, Math.floor(reg.pollIntervalMs)));
  const maxCommentWakes = Math.max(1, Math.min(PR_WATCH_MAX_COMMENT_WAKES, reg.maxCommentWakes));
  const exhausted = reg.commentWakesEmitted >= maxCommentWakes;
  const seenCommentIds = raw.seenCommentIds.filter((item): item is string => typeof item === "string" && item.length > 0).slice(-MAX_SEEN_COMMENTS);
  const registration: PrWatchRegistration = {
    id: reg.id,
    projectId: reg.projectId,
    ...(reg.threadId !== undefined ? { threadId: reg.threadId } : {}),
    repoSlug: reg.repoSlug,
    branch: reg.branch,
    prNumber: reg.prNumber,
    prePushConfirmed: reg.prePushConfirmed,
    pollIntervalMs,
    maxCommentWakes,
    commentWakesEmitted: reg.commentWakesEmitted,
    ...(reg.lastSeenCommentId !== undefined ? { lastSeenCommentId: reg.lastSeenCommentId } : {}),
    ...(reg.lastCheckedAt !== undefined ? { lastCheckedAt: reg.lastCheckedAt } : {}),
    active: exhausted ? false : reg.active,
    ...(exhausted
      ? { exhaustedReason: reg.exhaustedReason ?? `Reached maximum comment wakes (${maxCommentWakes}).` }
      : reg.exhaustedReason !== undefined
        ? { exhaustedReason: reg.exhaustedReason }
        : {}),
    createdAt: reg.createdAt,
    updatedAt: reg.updatedAt,
  };
  return {
    registration,
    seenCommentIds,
    ...(raw.lastAttemptedAt !== undefined ? { lastAttemptedAt: raw.lastAttemptedAt } : {}),
  };
}

function parseStoredState(raw: unknown): StoredState {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.records) || !isRecord(raw.requests)) {
    throw new TeamError(409, "invalid-pr-watch-state", "PR watch state cannot be authenticated.");
  }
  const records: StoredWatch[] = [];
  for (const entry of raw.records) {
    const parsed = parseStoredWatch(entry);
    if (!parsed) throw new TeamError(409, "invalid-pr-watch-state", "A PR watch registration cannot be authenticated.");
    records.push(parsed);
  }
  const requests: Record<string, RequestReceipt> = {};
  for (const [key, value] of Object.entries(raw.requests)) {
    if (!isRecord(value) || typeof value.id !== "string" || typeof value.fingerprint !== "string") {
      throw new TeamError(409, "invalid-pr-watch-state", "A PR watch receipt cannot be authenticated.");
    }
    requests[key] = { id: value.id, fingerprint: value.fingerprint };
  }
  return { version: 1, records, requests };
}

function commentSignalKey(reg: PrWatchRegistration, commentId: string): string {
  const candidate = `pr-${reg.prNumber}-${commentId}`;
  if (candidate.length <= 200 && KEY_RE.test(candidate)) return candidate;
  const hashed = createHash("sha256").update(`${reg.repoSlug}#${reg.prNumber}:${commentId}`).digest("hex");
  return `pr-${reg.prNumber}-${hashed}`;
}

function sanitizeCommentId(commentId: string): string | undefined {
  const cleaned = commentId.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim().slice(0, 200);
  return cleaned.length > 0 ? cleaned : undefined;
}

function summarizeComment(comment: PrComment): string {
  const author = comment.author?.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
  const prefix = author ? `${author}: ` : "";
  const body = comment.body.replace(/\0/g, "").replace(/[\r\n]+/g, " ").trim();
  const combined = `${prefix}${body}`.trim() || `Review comment ${comment.id}`;
  return combined.length > MAX_SUMMARY_LENGTH ? `${combined.slice(0, MAX_SUMMARY_LENGTH - 1)}…` : combined;
}

export class PrWatchService {
  private readonly file: string;
  private readonly key: Buffer;
  private readonly now: () => number;
  private readonly records = new Map<string, StoredWatch>();
  private readonly requests = new Map<string, RequestReceipt>();
  private readonly queues = new KeyedQueue();
  private readonly activeTicks = new Set<Promise<unknown>>();
  private signals?: PrWatchSignalSink;
  private fetchComments?: FetchPrComments;
  private timer?: NodeJS.Timeout;
  private tickQueued = false;
  private closed = false;
  private loadFailed = false;

  constructor(options: PrWatchServiceOptions) {
    mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
    this.file = join(options.stateDir, "pr-watch.sealed");
    this.key = options.key;
    this.signals = options.signals;
    this.fetchComments = options.fetchComments;
    this.now = options.now ?? Date.now;
    this.load();
  }

  useSignals(signals: PrWatchSignalSink): void {
    this.signals = signals;
  }

  useFetcher(fetchComments: FetchPrComments): void {
    this.fetchComments = fetchComments;
  }

  get(id: string): PrWatchRegistration {
    return this.view(this.requireRecord(id).registration);
  }

  list(projectId?: string): PrWatchRegistration[] {
    const items = [...this.records.values()]
      .map(item => this.view(item.registration))
      .filter(item => projectId === undefined || item.projectId === projectId);
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  findByBranch(projectId: string, branch: string): PrWatchRegistration | undefined {
    const matches = this.matchingBranch(projectId, branch);
    const active = matches.find(item => item.registration.active);
    const chosen = active ?? matches[0];
    return chosen ? this.view(chosen.registration) : undefined;
  }

  register(input: z.input<typeof prWatchRegisterSchema>): Promise<PrWatchRegistration> {
    const request = prWatchRegisterSchema.parse(input);
    return this.queues.enqueue("register", () => {
      if (this.closed) throw new TeamError(409, "pr-watch-closed", "The PR watch service is closed.");
      const fingerprint = digest(request);
      const priorReceipt = this.requests.get(request.requestId);
      if (priorReceipt) {
        if (priorReceipt.fingerprint !== fingerprint) {
          throw new TeamError(409, "request-conflict", "This request ID belongs to a different PR watch registration.");
        }
        const existing = this.records.get(priorReceipt.id);
        if (existing) return this.view(existing.registration);
      }
      if (this.records.size >= MAX_REGISTRATIONS) {
        throw new TeamError(409, "pr-watch-capacity", "The host has reached its retained PR watch limit.");
      }
      const createdAt = new Date(this.now()).toISOString();
      const registration: PrWatchRegistration = {
        id: request.requestId,
        projectId: request.projectId,
        ...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
        repoSlug: request.repoSlug,
        branch: request.branch,
        prNumber: request.prNumber,
        prePushConfirmed: request.prePushConfirmed,
        pollIntervalMs: Math.max(PR_WATCH_POLL_INTERVAL_MS, request.pollIntervalMs),
        maxCommentWakes: Math.min(PR_WATCH_MAX_COMMENT_WAKES, request.maxCommentWakes),
        commentWakesEmitted: 0,
        active: true,
        createdAt,
        updatedAt: createdAt,
      };
      const stored: StoredWatch = { registration, seenCommentIds: [] };
      const nextRecords = new Map(this.records);
      nextRecords.set(registration.id, stored);
      const nextRequests = new Map(this.requests);
      nextRequests.set(request.requestId, { id: registration.id, fingerprint });
      let evictedKey: string | undefined;
      if (nextRequests.size > MAX_REQUEST_RECEIPTS) {
        const oldestKey = nextRequests.keys().next().value;
        if (oldestKey !== undefined && oldestKey !== request.requestId) {
          nextRequests.delete(oldestKey);
          evictedKey = oldestKey;
        }
      }
      this.persistState(nextRecords, nextRequests);
      this.records.set(registration.id, stored);
      this.requests.set(request.requestId, { id: registration.id, fingerprint });
      if (evictedKey !== undefined) this.requests.delete(evictedKey);
      return this.view(registration);
    });
  }

  confirmPrePush(id: string, confirmed: boolean): Promise<PrWatchRegistration> {
    if (typeof confirmed !== "boolean") {
      return Promise.reject(new TeamError(400, "invalid-pre-push-confirmation", "Pre-push confirmation must be a boolean."));
    }
    return this.queues.enqueue(`watch:${id}`, () => {
      const stored = this.requireRecord(id);
      const updated: StoredWatch = {
        registration: {
          ...stored.registration,
          prePushConfirmed: confirmed,
          updatedAt: new Date(this.now()).toISOString(),
        },
        seenCommentIds: [...stored.seenCommentIds],
      };
      const nextRecords = new Map(this.records);
      nextRecords.set(id, updated);
      this.persistState(nextRecords, this.requests);
      this.records.set(id, updated);
      return this.view(updated.registration);
    });
  }

  assertBranchPushAllowed(projectId: string, branch: string): PrWatchRegistration | undefined {
    const matches = this.matchingBranch(projectId, branch);
    if (matches.length === 0) return undefined;
    return this.assertPrePushConfirmed(projectId, branch);
  }

  assertPrePushConfirmed(projectId: string, branch: string): PrWatchRegistration {
    const matches = this.matchingBranch(projectId, branch);
    const activeMatches = matches.filter(item => item.registration.active);
    if (activeMatches.length > 0) {
      if (activeMatches.some(item => !item.registration.prePushConfirmed)) {
        throw new TeamError(
          409,
          "pre-push-unconfirmed",
          `Pre-push confirmation is required before pushing branch ${branch} for project ${projectId}.`,
        );
      }
      return this.view(activeMatches[0]!.registration);
    }
    const latest = matches[0];
    if (latest && latest.registration.prePushConfirmed) {
      return this.view(latest.registration);
    }
    throw new TeamError(
      409,
      "pre-push-unconfirmed",
      `Pre-push confirmation is required before pushing branch ${branch} for project ${projectId}.`,
    );
  }

  deactivate(id: string, reason = "Deactivated by owner."): Promise<PrWatchRegistration> {
    return this.queues.enqueue(`watch:${id}`, () => {
      const stored = this.requireRecord(id);
      const updated: StoredWatch = {
        registration: {
          ...stored.registration,
          active: false,
          exhaustedReason: reason,
          updatedAt: new Date(this.now()).toISOString(),
        },
        seenCommentIds: [...stored.seenCommentIds],
      };
      const nextRecords = new Map(this.records);
      nextRecords.set(id, updated);
      this.persistState(nextRecords, this.requests);
      this.records.set(id, updated);
      return this.view(updated.registration);
    });
  }

  remove(id: string): Promise<boolean> {
    return this.queues.enqueue(`watch:${id}`, () => {
      if (!this.records.has(id)) return false;
      const nextRecords = new Map(this.records);
      nextRecords.delete(id);
      const nextRequests = new Map(this.requests);
      const removedRequests: string[] = [];
      for (const [reqId, receipt] of nextRequests.entries()) {
        if (receipt.id === id) {
          nextRequests.delete(reqId);
          removedRequests.push(reqId);
        }
      }
      this.persistState(nextRecords, nextRequests);
      this.records.delete(id);
      for (const reqId of removedRequests) this.requests.delete(reqId);
      return true;
    });
  }

  pollOne(id: string, fetchComments?: FetchPrComments): Promise<PrWatchPollResult> {
    return this.queues.enqueue(`watch:${id}`, async () => {
      const stored = this.requireRecord(id);
      const reg = stored.registration;
      if (this.closed) {
        return { id, checked: false, skippedReason: "closed", emitted: 0, exhausted: !reg.active, registration: this.view(reg) };
      }
      if (!reg.active) {
        return { id, checked: false, skippedReason: "inactive", emitted: 0, exhausted: true, registration: this.view(reg) };
      }
      if (reg.commentWakesEmitted >= reg.maxCommentWakes) {
        const updated: StoredWatch = {
          registration: {
            ...reg,
            active: false,
            exhaustedReason: reg.exhaustedReason ?? `Reached maximum comment wakes (${reg.maxCommentWakes}).`,
            updatedAt: new Date(this.now()).toISOString(),
          },
          seenCommentIds: [...stored.seenCommentIds],
        };
        const nextRecords = new Map(this.records);
        nextRecords.set(id, updated);
        this.persistState(nextRecords, this.requests);
        this.records.set(id, updated);
        return { id, checked: false, skippedReason: "exhausted", emitted: 0, exhausted: true, registration: this.view(updated.registration) };
      }
      const currentMs = this.now();
      const minInterval = Math.max(PR_WATCH_POLL_INTERVAL_MS, reg.pollIntervalMs);
      const throttleAt = stored.lastAttemptedAt ?? reg.lastCheckedAt;
      if (throttleAt !== undefined) {
        const lastMs = Date.parse(throttleAt);
        if (Number.isFinite(lastMs) && currentMs - lastMs < minInterval) {
          return { id, checked: false, skippedReason: "interval-not-elapsed", emitted: 0, exhausted: false, registration: this.view(reg) };
        }
      }
      const fetcher = fetchComments ?? this.fetchComments;
      if (!fetcher) {
        return { id, checked: false, skippedReason: "no-fetcher", emitted: 0, exhausted: false, registration: this.view(reg) };
      }
      const since = reg.lastCheckedAt;
      const lastSeenCommentId = reg.lastSeenCommentId;
      const pollStartedMs = this.now();
      let comments: readonly PrComment[];
      try {
        comments = await fetcher({
          repoSlug: reg.repoSlug,
          prNumber: reg.prNumber,
          branch: reg.branch,
          projectId: reg.projectId,
          ...(since !== undefined ? { since } : {}),
          ...(lastSeenCommentId !== undefined ? { lastSeenCommentId } : {}),
        });
      } catch (error) {
        if (!this.closed) {
          const attemptedAt = new Date(this.now()).toISOString();
          const prevAttemptedAt = stored.lastAttemptedAt;
          stored.lastAttemptedAt = attemptedAt;
          try {
            this.save();
          } catch {
            stored.lastAttemptedAt = prevAttemptedAt;
          }
        }
        throw error;
      }
      if (this.closed) {
        return { id, checked: false, skippedReason: "closed", emitted: 0, exhausted: !stored.registration.active, registration: this.view(stored.registration) };
      }
      const checkedAt = new Date(this.now()).toISOString();
      const overlapWatermark = new Date(Math.max(0, pollStartedMs - 2_000)).toISOString();
      const nextCursor = since !== undefined && since > overlapWatermark ? since : overlapWatermark;
      const seen = new Set(stored.seenCommentIds);
      let emitted = 0;
      let hadRecordFailure = false;
      for (const comment of comments) {
        if (!comment || typeof comment.id !== "string") continue;
        const commentId = comment.id.trim();
        if (!commentId || seen.has(commentId)) continue;
        const activeReg = stored.registration;
        if (activeReg.commentWakesEmitted >= activeReg.maxCommentWakes) {
          const prevExhausted = structuredClone(activeReg);
          activeReg.active = false;
          activeReg.exhaustedReason = activeReg.exhaustedReason ?? `Reached maximum comment wakes (${activeReg.maxCommentWakes}).`;
          activeReg.lastCheckedAt = checkedAt;
          activeReg.updatedAt = checkedAt;
          try {
            this.save();
          } catch (error) {
            stored.registration = prevExhausted;
            throw error;
          }
          break;
        }
        const prevReg = structuredClone(activeReg);
        const prevSeen = [...stored.seenCommentIds];
        stored.seenCommentIds = [...prevSeen, commentId].slice(-MAX_SEEN_COMMENTS);
        activeReg.lastSeenCommentId = commentId;
        activeReg.updatedAt = checkedAt;
        activeReg.commentWakesEmitted += 1;
        if (activeReg.commentWakesEmitted >= activeReg.maxCommentWakes) {
          activeReg.active = false;
          activeReg.exhaustedReason = `Reached maximum comment wakes (${activeReg.maxCommentWakes}).`;
        }
        try {
          this.save();
        } catch (error) {
          stored.registration = prevReg;
          stored.seenCommentIds = prevSeen;
          throw error;
        }
        if (this.signals) {
          const validCommit = typeof comment.commit === "string" && COMMIT_RE.test(comment.commit) ? comment.commit : undefined;
          const cleanId = sanitizeCommentId(commentId);
          let result;
          try {
            result = this.signals.record({
              projectId: activeReg.projectId,
              kind: "pr-comment",
              key: commentSignalKey(activeReg, commentId),
              branch: activeReg.branch,
              prNumber: activeReg.prNumber,
              ...(cleanId !== undefined ? { commentId: cleanId } : {}),
              summary: summarizeComment(comment),
              ...(validCommit !== undefined ? { commit: validCommit } : {}),
            });
          } catch (error) {
            stored.registration = prevReg;
            stored.seenCommentIds = prevSeen;
            try { this.save(); } catch {}
            throw error;
          }
          if (result.recorded) {
            seen.add(commentId);
            emitted += 1;
          } else if ("signal" in result) {
            seen.add(commentId);
            stored.registration = {
              ...prevReg,
              lastSeenCommentId: commentId,
              updatedAt: checkedAt,
            };
            this.save();
          } else {
            hadRecordFailure = true;
            stored.registration = prevReg;
            stored.seenCommentIds = prevSeen;
            this.save();
            continue;
          }
        } else {
          seen.add(commentId);
          emitted += 1;
        }
        if (stored.registration.commentWakesEmitted >= stored.registration.maxCommentWakes) {
          break;
        }
      }
      const desiredCursor = hadRecordFailure ? stored.registration.lastCheckedAt : nextCursor;
      if (stored.registration.lastCheckedAt !== desiredCursor || stored.registration.updatedAt !== checkedAt || stored.lastAttemptedAt !== checkedAt) {
        const prevFinish = structuredClone(stored.registration);
        const prevAttempt = stored.lastAttemptedAt;
        stored.lastAttemptedAt = checkedAt;
        if (desiredCursor !== undefined) stored.registration.lastCheckedAt = desiredCursor;
        stored.registration.updatedAt = checkedAt;
        try {
          this.save();
        } catch (error) {
          stored.registration = prevFinish;
          stored.lastAttemptedAt = prevAttempt;
          throw error;
        }
      }
      return { id, checked: true, emitted, exhausted: !stored.registration.active, registration: this.view(stored.registration) };
    });
  }

  async pollDue(fetchComments?: FetchPrComments): Promise<PrWatchPollResult[]> {
    const ids = [...this.records.keys()];
    const run = mapConcurrent(ids, 4, async id => {
      try {
        return await this.pollOne(id, fetchComments);
      } catch (error) {
        const stored = this.records.get(id);
        const message = error instanceof Error ? error.message : String(error);
        return {
          id,
          checked: true,
          emitted: 0,
          exhausted: stored ? !stored.registration.active : true,
          error: message,
          registration: stored ? this.view(stored.registration) : ({} as PrWatchRegistration),
        };
      }
    }).finally(() => {
      this.activeTicks.delete(run);
    });
    this.activeTicks.add(run);
    return run;
  }

  start(): void {
    if (this.timer || this.closed) return;
    const tick = () => {
      if (this.tickQueued || this.closed) return;
      this.tickQueued = true;
      void this.pollDue().catch(() => {}).finally(() => {
        this.tickQueued = false;
      });
    };
    this.timer = setInterval(tick, TIMER_TICK_MS);
    this.timer.unref();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    while (this.activeTicks.size > 0) {
      await Promise.allSettled([...this.activeTicks]);
    }
    await this.queues.drain();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    try {
      const state = unsealWith(this.key, SEAL_SCOPE, readFileSync(this.file, "utf8"), parseStoredState);
      this.loadFailed = false;
      for (const record of state.records) {
        this.records.set(record.registration.id, record);
      }
      for (const [reqId, receipt] of Object.entries(state.requests)) {
        this.requests.set(reqId, receipt);
      }
    } catch {
      this.loadFailed = true;
      this.records.clear();
      this.requests.clear();
    }
  }

  private persistState(
    records: ReadonlyMap<string, StoredWatch>,
    requests: ReadonlyMap<string, RequestReceipt>,
  ): void {
    if (this.loadFailed) {
      throw new TeamError(409, "pr-watch-store-locked", "Existing PR watch state could not be decrypted with the current key.");
    }
    const state: StoredState = {
      version: 1,
      records: [...records.values()],
      requests: Object.fromEntries(requests.entries()),
    };
    writeSealed(this.file, this.key, SEAL_SCOPE, state);
  }

  private save(): void {
    this.persistState(this.records, this.requests);
  }

  private requireRecord(id: string): StoredWatch {
    const stored = this.records.get(id);
    if (!stored) throw new TeamError(404, "pr-watch-not-found", "This PR watch registration does not exist.");
    return stored;
  }

  private matchingBranch(projectId: string, branch: string): StoredWatch[] {
    return [...this.records.values()]
      .filter(item => item.registration.projectId === projectId && item.registration.branch === branch)
      .sort((a, b) => b.registration.updatedAt.localeCompare(a.registration.updatedAt) || b.registration.createdAt.localeCompare(a.registration.createdAt));
  }

  private view(registration: PrWatchRegistration): PrWatchRegistration {
    return structuredClone(registration);
  }
}
