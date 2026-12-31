import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isValidAuthorityStamp } from "./authority/types.js";
import { writeSealed, unsealWith } from "./vault.js";
import type { IntakeRecord, IntakeThread } from "./intake-types.js";
import type { Config } from "./types.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const metaScope = "intake:meta";
const recordScope = (issueId: string) => `intake-record:${issueId}`;
const now = () => new Date().toISOString();
const oldestIssueFirst = (a: IntakeRecord, b: IntakeRecord) =>
  a.issueCreatedAt.localeCompare(b.issueCreatedAt) || a.issueId.localeCompare(b.issueId);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const intakeStates = new Set<string>(["queued", "started", "finished", "skipped"]);
const MAX_INBOUND = 200;
const MAX_HANDLED_INBOUND_IDS = 2000;
const validIdRing = (value: unknown): value is string[] | undefined =>
  value === undefined
  || (Array.isArray(value) && value.length <= MAX_HANDLED_INBOUND_IDS && value.every(item => typeof item === "string" && item.length > 0));

export function isDuplicateInbound(record: IntakeRecord, eventId: string, ts?: string): boolean {
  if (record.inbound.some(item => item.eventId === eventId || (ts !== undefined && item.ts === ts))) return true;
  if (record.handledInboundIds?.includes(eventId)) return true;
  return ts !== undefined && Boolean(record.handledInboundTs?.includes(ts));
}

export function isDuplicateInteraction(record: IntakeRecord, interactionId: string, eventId: string): boolean {
  return record.inbound.some(item => item.interactionId === interactionId || item.eventId === eventId)
    || Boolean(record.handledInboundIds?.includes(eventId));
}

export function rememberHandledInbound(record: IntakeRecord, eventId: string, ts?: string): void {
  if (eventId) record.handledInboundIds = [...(record.handledInboundIds ?? []), eventId];
  if (ts) record.handledInboundTs = [...(record.handledInboundTs ?? []), ts];
}

function parseIntakeRecord(expectedIssueId: string) {
  return (raw: unknown): IntakeRecord => {
    if (!isRecord(raw)) throw new Error("Invalid intake record");
    if (
      raw.issueId !== expectedIssueId
      || typeof raw.identifier !== "string"
      || typeof raw.url !== "string"
      || typeof raw.title !== "string"
      || typeof raw.description !== "string"
      || typeof raw.issueCreatedAt !== "string"
      || typeof raw.issueUpdatedAt !== "string"
      || typeof raw.createdAt !== "string"
      || typeof raw.updatedAt !== "string"
      || typeof raw.state !== "string"
      || !intakeStates.has(raw.state)
      || !isRecord(raw.comments)
      || !Array.isArray(raw.messages)
      || !Array.isArray(raw.questions)
      || !Array.isArray(raw.inbound)
      || !validIdRing(raw.handledInboundIds)
      || !validIdRing(raw.handledInboundTs)
      || (raw.slackAudienceId !== undefined && typeof raw.slackAudienceId !== "string")
      || (raw.retiredReason !== undefined && typeof raw.retiredReason !== "string")
      || (raw.authorityStamp !== undefined && !isValidAuthorityStamp(raw.authorityStamp))
    ) {
      throw new Error("Invalid intake record");
    }
    if (raw.state === "skipped" && typeof raw.skipReason !== "string") {
      throw new Error("Invalid intake record");
    }
    if ((raw.state === "started" || raw.state === "finished") && (typeof raw.rule !== "string" || typeof raw.missionId !== "string")) {
      throw new Error("Invalid intake record");
    }
    return raw as unknown as IntakeRecord;
  };
}

function parseIntakeMeta(raw: unknown): { enabledAt: string } {
  if (!isRecord(raw) || typeof raw.enabledAt !== "string" || raw.enabledAt.length === 0) {
    throw new Error("Invalid intake metadata");
  }
  return { enabledAt: raw.enabledAt };
}

export class IntakeStore {
  private readonly directory: string;
  private readonly recordsDirectory: string;
  private readonly metaFile: string;
  private readonly records = new Map<string, IntakeRecord>();
  private readonly listeners = new Set<(record: IntakeRecord) => void>();
  private readonly key: Buffer;
  private enabledAtValue?: string;
  private skippedRecordCount = 0;

  constructor(config: Config, key: Buffer) {
    this.directory = join(config.stateDir, "intake");
    this.recordsDirectory = join(this.directory, "records");
    this.metaFile = join(this.directory, "meta.sealed");
    this.key = key;
    mkdirSync(this.recordsDirectory, { recursive: true, mode: 0o700 });

    for (const file of readdirSync(this.recordsDirectory).filter(name => name.endsWith(".sealed") && uuidPattern.test(name.slice(0, -7)))) {
      const issueId = file.slice(0, -7);
      try {
        const record = unsealWith(key, recordScope(issueId), readFileSync(join(this.recordsDirectory, file), "utf8"), parseIntakeRecord(issueId));
        this.records.set(issueId, record);
      } catch {
        this.skippedRecordCount += 1;
      }
    }
  }

  enabledAt(): string {
    if (this.enabledAtValue) return this.enabledAtValue;
    if (existsSync(this.metaFile)) {
      this.enabledAtValue = unsealWith(this.key, metaScope, readFileSync(this.metaFile, "utf8"), parseIntakeMeta).enabledAt;
      return this.enabledAtValue;
    }
    const enabledAt = now();
    writeSealed(this.metaFile, this.key, metaScope, { enabledAt });
    this.enabledAtValue = enabledAt;
    return enabledAt;
  }

  list(): IntakeRecord[] {
    return [...this.records.values()]
      .sort(oldestIssueFirst)
      .map(record => structuredClone(record));
  }

  get(issueId: string): IntakeRecord | undefined {
    const record = this.records.get(issueId);
    return record && structuredClone(record);
  }

  create(record: IntakeRecord): IntakeRecord {
    if (!uuidPattern.test(record.issueId)) throw new Error("An intake issue ID must be a UUID.");
    if (this.records.has(record.issueId)) throw new Error("This issue already has an intake record.");
    const saved = structuredClone(record);
    this.trim(saved);
    writeSealed(join(this.recordsDirectory, `${saved.issueId}.sealed`), this.key, recordScope(saved.issueId), saved);
    this.records.set(saved.issueId, saved);
    this.notify(saved);
    return structuredClone(saved);
  }

  update(issueId: string, change: (record: IntakeRecord) => IntakeRecord | void): IntakeRecord {
    const current = this.records.get(issueId);
    if (!current) throw new Error("This issue does not have an intake record.");
    const changed = structuredClone(current);
    const next = change(changed) ?? changed;
    if (next.issueId !== issueId) throw new Error("An intake record issue ID cannot be changed.");
    if (next.slackAudienceId !== current.slackAudienceId) throw new Error("An intake record Slack audience identity cannot be changed.");
    if (current.authorityStamp !== undefined && next.authorityStamp?.stampDigest !== current.authorityStamp.stampDigest) {
      throw new Error("An intake record authority stamp cannot be changed.");
    }
    const saved = structuredClone(next);
    saved.updatedAt = now();
    this.trim(saved);
    writeSealed(join(this.recordsDirectory, `${issueId}.sealed`), this.key, recordScope(issueId), saved);
    this.records.set(issueId, saved);
    this.notify(saved);
    return structuredClone(saved);
  }

  boundTo(thread: IntakeThread): IntakeRecord[] {
    return [...this.records.values()]
      .filter(record => record.state !== "skipped" && record.thread?.channelId === thread.channelId && record.thread.threadTs === thread.threadTs)
      .sort(oldestIssueFirst)
      .map(record => structuredClone(record));
  }

  forMission(missionId: string): IntakeRecord | undefined {
    const record = [...this.records.values()]
      .filter(item => item.missionId === missionId)
      .sort((a, b) => b.issueCreatedAt.localeCompare(a.issueCreatedAt) || b.issueId.localeCompare(a.issueId))[0];
    return record && structuredClone(record);
  }

  onChange(listener: (record: IntakeRecord) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(saved: IntakeRecord) {
    for (const listener of this.listeners) {
      try { listener(structuredClone(saved)); }
      catch {}
    }
  }

  private appendRing(existing: string[] | undefined, added: string[]): string[] | undefined {
    if (!existing?.length && !added.length) return undefined;
    const combined = [...(existing ?? []), ...added].filter(id => id.length > 0);
    const unique: string[] = [];
    const seen = new Set<string>();
    for (let index = combined.length - 1; index >= 0; index -= 1) {
      const id = combined[index]!;
      if (seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
      if (unique.length === MAX_HANDLED_INBOUND_IDS) break;
    }
    unique.reverse();
    return unique.length ? unique : undefined;
  }

  private trim(record: IntakeRecord) {
    const evictedIds: string[] = [];
    const evictedTs: string[] = [];
    let inboundExcess = record.inbound.length - MAX_INBOUND;
    if (inboundExcess > 0) record.inbound = record.inbound.filter(entry => {
      if (inboundExcess === 0 || !entry.handledAt) return true;
      inboundExcess -= 1;
      evictedIds.push(entry.eventId);
      if (!entry.interactionId && entry.ts) evictedTs.push(entry.ts);
      return false;
    });
    const handledInboundIds = this.appendRing(record.handledInboundIds, evictedIds);
    if (handledInboundIds) record.handledInboundIds = handledInboundIds;
    else delete record.handledInboundIds;
    let excess = record.messages.length - 400;
    if (excess > 0) record.messages = record.messages.filter(message => {
      if (excess === 0 || !message.key.startsWith("reply:") || message.status === "pending") return true;
      excess -= 1;
      const statusMatch = /^reply:thread-status:([^#]+)/.exec(message.key);
      if (statusMatch?.[1]) evictedTs.push(statusMatch[1]);
      return false;
    });
    const handledInboundTs = this.appendRing(record.handledInboundTs, evictedTs);
    if (handledInboundTs) record.handledInboundTs = handledInboundTs;
    else delete record.handledInboundTs;
  }
}
