import { canonicalJson } from "./evidence/crypto.js";
import { getForMember, listForMember, readMemberScope, supersedeTargetState, type MemberEntry, type MemberList } from "./evidence/entry-reads.js";
import type { MemberEntryKind, PendingEntry } from "./evidence/entry-types.js";
import { buildEntryVisibility, type EntryVisibilityPolicy } from "./evidence/entry-visibility.js";
import {
  MAX_ENTRY_BODY_BYTES,
  MAX_ENTRY_REQUEST_BYTES,
  memberEntryEnvelopeSchema,
  memberEntryId,
  postAllowed,
  refusalPath,
  type MemberEntryEnvelope,
  type MemberEntryPost,
  type MemberScope,
} from "./evidence/member-entry.js";
import type { EvidenceReader } from "./evidence/reader.js";
import { findSecret, type SecretClass } from "./evidence/secret-scan.js";
import type { EvidenceDb } from "./evidence/types.js";
import { ENTRY_ROLES } from "./entry-roles.js";
import { HookPayloadError, type HookReply } from "./hooks.js";
import { readStepRefusal } from "./team-plan-credentials.js";
import { assignedReadScout } from "./team-read-pool.js";
import type { TeamAssignment, TeamRole, TeamRun } from "./team-types.js";

export type { PendingEntry } from "./evidence/entry-types.js";

export const MAX_ATTEMPT_POSTS = 20;
export const MAX_ATTEMPT_POST_BYTES = 64 * 1024;
export const MAX_ATTEMPT_SERVED_BYTES = 256 * 1024;
export const MAX_ATTEMPT_READ_CALLS = 200;

export type EntryRefusal = "entry-tools-off" | "entry-too-large" | "entry-invalid" | "entry-binding" | "entry-closed"
  | "entry-id-mismatch" | "entry-kind-forbidden" | "entry-task-forbidden" | "entry-supersede-forbidden" | "entry-secret"
  | "entry-post-limit" | "entry-read-limit" | "entry-not-found" | "entry-unavailable";

export const ENTRY_REFUSALS: Readonly<Record<EntryRefusal, string>> = {
  "entry-tools-off": "entry-tools-off: entry tools are not enabled for this member.",
  "entry-too-large": "entry-too-large: a request is at most 16 KiB.",
  "entry-invalid": "entry-invalid: the request does not match the entry schema.",
  "entry-binding": "entry-binding: the request does not match this member's assignment.",
  "entry-closed": "entry-closed: entry tools close when the member reports or stops.",
  "entry-id-mismatch": "entry-id-mismatch: requestId must be the identity of this entry.",
  "entry-kind-forbidden": "entry-kind-forbidden: this role may not post this kind.",
  "entry-task-forbidden": "entry-task-forbidden: an entry may name only this member's own task, and a handoff needs one.",
  "entry-supersede-forbidden": "entry-supersede-forbidden: an entry may supersede only an entry of the same kind that this member wrote or that belongs to its own task.",
  "entry-secret": "entry-secret: this field looks like a secret. Remove it and post again.",
  "entry-post-limit": "entry-post-limit: this attempt has posted 20 entries or 64 KiB.",
  "entry-read-limit": "entry-read-limit: this attempt has read 256 KiB or made 200 read calls.",
  "entry-not-found": "entry-not-found: no entry with this id is visible to this member.",
  "entry-unavailable": "entry-unavailable: the entry store cannot be read now. Continue your assignment without it.",
};

const BODY_TOO_LARGE = "entry-too-large: an entry body is at most 12 KiB.";
const SERVED_TOO_LARGE = "entry-too-large: this entry's body is over 64 KiB and is not served in this phase.";
const SECRET_CLASSES: Readonly<Record<SecretClass, string>> = {
  "private-key": "a private key",
  "access-token": "an access token",
  "hook-token": "this member's hook token",
  "hook-url": "this member's hook address",
  "session-credential": "a credential the host gave this session",
};

export type PendingPostTarget = {
  entryId: string;
  kind: MemberEntryKind;
  author: "member";
  authorMemberId: string;
  taskId?: string;
  bodyBytes: number;
  reply: HookReply;
};

export type RestoredEntryHistory = {
  posts: ReadonlyMap<string, Extract<MemberEntryEnvelope, { op: "post" }>>;
  readCalls: number;
  servedBytes: number;
};

export type EntryRouteOptions = {
  team: TeamAssignment;
  history?: RestoredEntryHistory;
  own: () => { token: string; url: string; credentials?: readonly string[] };
  reader: () => Pick<EvidenceReader, "read">;
  readRun: () => TeamRun | undefined;
  running: () => boolean;
  reported: () => boolean;
  append: (type: "team-entry" | "team-entry-read", data: Record<string, unknown>) => void;
};

const refuse = (status: number, text: string) => new HookPayloadError(status, text);
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const bytesOf = (value: unknown) => Buffer.byteLength(canonicalJson(value), "utf8");

function oversizedBody(body: unknown): boolean {
  if (!isRecord(body) || body.op !== "post" || !isRecord(body.entry) || body.entry.body === undefined) return false;
  return bytesOf(body.entry.body) > MAX_ENTRY_BODY_BYTES;
}

function supersedeAllowed(
  target: { kind: string; author: string; authorMemberId?: string; taskId?: string },
  entry: MemberEntryPost,
  memberId: string,
): boolean {
  if (target.author !== "member" || target.kind !== entry.kind) return false;
  if (target.authorMemberId === memberId) return true;
  return entry.taskId !== undefined && target.taskId === entry.taskId;
}

export function createEntryRoute(options: EntryRouteOptions): { handle(body: unknown): HookReply } {
  const { team } = options;
  const binding = { runId: team.runId, memberId: team.memberId, revision: team.revision };
  const accepted = new Map<string, PendingPostTarget>();
  let postBytes = 0;
  let readCalls = options.history?.readCalls ?? 0;
  let servedBytes = options.history?.servedBytes ?? 0;
  const remember = (envelope: Extract<MemberEntryEnvelope, { op: "post" }>): HookReply => {
    const size = bytesOf(envelope.entry.body);
    postBytes += size;
    const receipt: PendingEntry = { entryId: envelope.requestId, state: "pending" };
    const reply: HookReply = { entry: receipt };
    accepted.set(envelope.requestId, {
      entryId: envelope.requestId,
      kind: envelope.entry.kind,
      author: "member",
      authorMemberId: binding.memberId,
      ...(envelope.entry.taskId === undefined ? {} : { taskId: envelope.entry.taskId }),
      bodyBytes: size,
      reply,
    });
    return reply;
  };
  for (const [requestId, rawEnvelope] of options.history?.posts ?? []) {
    const parsed = memberEntryEnvelopeSchema.safeParse(rawEnvelope);
    if (!parsed.success || parsed.data.op !== "post"
      || parsed.data.requestId !== requestId
      || parsed.data.runId !== binding.runId
      || parsed.data.memberId !== binding.memberId
      || parsed.data.revision !== binding.revision
      || memberEntryId(binding, parsed.data.entry) !== requestId) {
      throw new Error("Invalid restored entry receipt");
    }
    remember(parsed.data);
  }

  const read = <T>(fn: (db: EvidenceDb, scope: MemberScope, policy: EntryVisibilityPolicy) => T): T => {
    try {
      return options.reader().read(db => {
        const scope = readMemberScope(db, team.memberId);
        if (scope === undefined || scope.runId !== team.runId) throw new Error("no scope for this member");
        const run = options.readRun();
        if (!run || run.id !== team.runId) throw new Error("no current run for this member");
        return fn(db, scope, buildEntryVisibility(run, { kind: "member", memberId: team.memberId }));
      });
    } catch (error) {
      if (error instanceof HookPayloadError) throw error;
      throw refuse(503, ENTRY_REFUSALS["entry-unavailable"]);
    }
  };

  return {
    handle(body: unknown): HookReply {
      if (team.entryTools !== true || !ENTRY_ROLES.has(team.role as TeamRole)) throw refuse(403, ENTRY_REFUSALS["entry-tools-off"]);
      if (bytesOf(body) > MAX_ENTRY_REQUEST_BYTES) throw refuse(413, ENTRY_REFUSALS["entry-too-large"]);
      const parsed = memberEntryEnvelopeSchema.safeParse(body);
      if (!parsed.success) {
        if (oversizedBody(body)) throw refuse(413, BODY_TOO_LARGE);
        const path = refusalPath(parsed.error.issues[0]?.path ?? []) || "request";
        throw refuse(400, `entry-invalid at ${path}: the request does not match the entry schema.`);
      }
      const envelope = parsed.data;
      if (envelope.runId !== binding.runId || envelope.memberId !== binding.memberId || envelope.revision !== binding.revision) {
        throw refuse(403, ENTRY_REFUSALS["entry-binding"]);
      }
      if (!options.running() || options.reported()) throw refuse(409, ENTRY_REFUSALS["entry-closed"]);

      if (envelope.op === "post") {
        const { entry, requestId } = envelope;
        if (memberEntryId(binding, entry) !== requestId) throw refuse(400, ENTRY_REFUSALS["entry-id-mismatch"]);
        const allowed = postAllowed(team, entry);
        if (allowed === "entry-kind-forbidden") throw refuse(403, ENTRY_REFUSALS["entry-kind-forbidden"]);
        if (allowed === "entry-task-forbidden") throw refuse(403, ENTRY_REFUSALS["entry-task-forbidden"]);
        const secret = findSecret({ entry }, options.own());
        if (secret) {
          throw refuse(422, `entry-secret at ${secret.path}: this field looks like ${SECRET_CLASSES[secret.cls]}. Remove it and post again.`);
        }
        if (team.role === "scout" && entry.kind === "finding") {
          const reason = readStepRefusal(entry);
          if (reason) {
            const run = options.readRun();
            if (!run) throw refuse(503, ENTRY_REFUSALS["entry-unavailable"]);
            if (assignedReadScout(run, team)) throw refuse(422, `entry-secret: ${reason}`);
          }
        }
        const first = accepted.get(requestId);
        if (first) return first.reply;
        const size = bytesOf(entry.body);
        if (accepted.size >= MAX_ATTEMPT_POSTS || postBytes + size > MAX_ATTEMPT_POST_BYTES) {
          throw refuse(429, ENTRY_REFUSALS["entry-post-limit"]);
        }
        const supersedes = "supersedes" in entry ? entry.supersedes : undefined;
        if (supersedes !== undefined) {
          const lookup = read((db, scope, policy) => supersedeTargetState(db, scope, supersedes, policy));
          if (lookup.status === "withdrawn") throw refuse(404, ENTRY_REFUSALS["entry-not-found"]);
          if (lookup.status === "visible") {
            if (!supersedeAllowed(lookup.target, entry, binding.memberId)) {
              throw refuse(403, ENTRY_REFUSALS["entry-supersede-forbidden"]);
            }
          } else {
            const pending = accepted.get(supersedes);
            if (pending === undefined) throw refuse(404, ENTRY_REFUSALS["entry-not-found"]);
            if (!supersedeAllowed(pending, entry, binding.memberId)) {
              throw refuse(403, ENTRY_REFUSALS["entry-supersede-forbidden"]);
            }
          }
        }
        options.append("team-entry", envelope);
        return remember(envelope);
      }

      if (readCalls >= MAX_ATTEMPT_READ_CALLS) throw refuse(429, ENTRY_REFUSALS["entry-read-limit"]);
      let value: MemberList | MemberEntry;
      if (envelope.op === "list") {
        value = read((db, scope, policy) => listForMember(db, scope, envelope.query, undefined, policy));
      } else {
        const found = read((db, scope, policy) => getForMember(db, scope, envelope.entryId, policy));
        if (found === undefined) throw refuse(404, ENTRY_REFUSALS["entry-not-found"]);
        if (found === "too-large") throw refuse(413, SERVED_TOO_LARGE);
        value = found;
      }
      const answer: HookReply = { entry: value as unknown as Record<string, unknown> };
      const bytes = Buffer.byteLength(JSON.stringify(answer), "utf8");
      if (servedBytes + bytes > MAX_ATTEMPT_SERVED_BYTES) throw refuse(429, ENTRY_REFUSALS["entry-read-limit"]);
      readCalls += 1;
      servedBytes += bytes;
      options.append("team-entry-read", { op: envelope.op, servedBytes: bytes });
      return answer;
    },
  };
}
