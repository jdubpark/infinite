import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import {
  extractMentions, extractTags, FEED_MAX_POST_LENGTH, FEED_OWNER_PROFILE_ID as OWNER,
  type FeedArenaSpeed, type FeedDecisionAttachment, type FeedEngageKind, type FeedEngineState,
  type FeedNewPostsPreview, type FeedNotification, type FeedNotificationKind, type FeedNotificationsResponse,
  type FeedPost, type FeedPostPreview, type FeedPostView, type FeedProfile, type FeedProfileResponse,
  type FeedSearchResponse, type FeedStatusResponse, type FeedTab, type FeedThreadResponse,
  type FeedTimelineResponse, type FeedTrend,
} from "@infinite/attention/feed";
import { discoveryReason, ownerInterests, rankedWindow, suggestAgents } from "./feed-discovery.js";
import { feedRunIds, liveTeamPostKeysSince, readPostSourceInfo, removeFeedMaterial, removeFeedPostsBySourceKeys, teamEntryKeyTeams, type Deletion } from "./feed-retention.js";
export { feedGoalKey } from "./feed-retention.js";
import { feedEntityId } from "./feed-projector.js";
import { closeLeftPreparations, closePreparation, targetRecordedNothing, type Preparation, type RequestTargets } from "./feed-requests.js";
import { TeamError } from "./team-workspace.js";
import { canonicalJson } from "./evidence/crypto.js";
import type { OperationReceiptStore } from "./evidence/operation-receipts.js";
import { assertFeedCachedIdentity, currentOperationReceiptMeta, recordFeedOperationInTx, type StoredOperationIdentity } from "./operation-receipt-helpers.js";
import { HOUR_MS } from "./fuse/rules.js";
import { countModelTurns, spendKey, type ModelTurn } from "./feed-spend.js";
export { withFeedSpend } from "./feed-spend.js";
import type { EvidenceStore } from "./evidence/store.js";
import { count, feedModule } from "./feed-schema.js";
import type { FeedOpportunityDraft } from "@infinite/attention/feed";
import type { EvidenceDb, EvidenceTx } from "./evidence/types.js";

export type FeedRuntime = Pick<FeedEngineState,
  "speed" | "runtime" | "model" | "tickSeq" | "lastTickAt" | "haltReason" | "fuseReason"
>;

type NewPost = Pick<FeedPost, "authorId" | "kind" | "authority" | "stance" | "body" | "sourceKey" | "linkedEntity" | "decision">
  & Partial<Pick<FeedPost, "parentId" | "quotePostId" | "createdAt" | "heated">>;
type ProfileFlags = Partial<Pick<FeedProfile, "paused" | "status" | "bio" | "linkedEntity" | "controlTarget">> & { muted?: boolean };
type TimelineQuery = { tab: FeedTab; cursor?: string | null; limit: number; sinceSeq?: number; nowMs: number };
type PostData = Pick<FeedPost, "body" | "sourceKey" | "linkedEntity" | "decision" | "mentions" | "tags">;
type PostRow = Pick<FeedPost, "seq" | "kind" | "authority" | "stance"> & {
  post_id: string; author_id: string; parent_id: string | null; root_id: string; quote_post_id: string | null;
  priority_boost: number; heated: number; created_at: string; sealed: string; source_key_hash: string | null;
  reply_count: number; repost_count: number; quote_count: number; like_count: number; view_count: number;
  bookmark_count: number; liked: number; reposted: number; bookmarked: number;
};
type ProfileRow = Pick<FeedProfile, "tier" | "origin"> & {
  profile_id: string; paused: number; muted: number; followed_by_owner: number; follower_count: number;
  following_count: number; post_count: number; heat_score: number; updated_at: string; sealed: string;
};
type ProfileData = Omit<FeedProfile, "id" | "tier" | "origin" | "paused" | "mutedByOwner" | "followedByOwner"
  | "followerCount" | "followingCount" | "postCount" | "heatScore" | "lastActiveAt">;
type NotificationRow = {
  notification_id: string; seq: number; kind: FeedNotificationKind; actor_id: string; post_id: string | null;
  is_read: number; created_at: string; sealed: string;
};

const POST_SQL = `SELECT p.*,
  EXISTS(SELECT 1 FROM feed_engagements WHERE post_id=p.post_id AND actor_id=? AND kind='like') AS liked,
  EXISTS(SELECT 1 FROM feed_engagements WHERE post_id=p.post_id AND actor_id=? AND kind='repost') AS reposted,
  EXISTS(SELECT 1 FROM feed_engagements WHERE post_id=p.post_id AND actor_id=? AND kind='bookmark') AS bookmarked
  FROM feed_posts p`;
const engagementColumns: Record<FeedEngageKind, string> = {
  like: "like_count", repost: "repost_count", view: "view_count", bookmark: "bookmark_count",
};

export class FeedError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message);
    this.name = "FeedError";
  }
}

function refused(error: unknown): boolean {
  return (error instanceof FeedError || error instanceof TeamError) && error.status < 500;
}

function wire(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function latest(db: EvidenceDb): number {
  return db.get<{ seq: number }>(`SELECT max(?,
    coalesce((SELECT max(seq) FROM feed_posts), 0),
    coalesce((SELECT max(seq) FROM feed_notifications), 0)) AS seq`, meta<number>(db, "deleted-seq") ?? 0)!.seq;
}

function meta<T>(db: EvidenceDb, key: string): T | undefined {
  const row = db.get<{ sealed: string }>("SELECT sealed FROM feed_meta WHERE meta_key=?", key);
  return row && db.open<T>("feed_meta", key, row.sealed);
}

function setMeta(tx: EvidenceTx, key: string, value: unknown): void {
  tx.run(`INSERT INTO feed_meta (meta_key, sealed) VALUES (?, ?)
    ON CONFLICT(meta_key) DO UPDATE SET sealed=excluded.sealed`, key, tx.seal("feed_meta", key, value));
}

function pending(db: EvidenceDb): string[] {
  return meta<string[]>(db, "open-decisions") ?? [];
}

function indexDecision(tx: EvidenceTx, id: string, decision: FeedDecisionAttachment): void {
  const ids = new Set(pending(tx));
  if (decision.resolved) ids.delete(id);
  else ids.add(id);
  setMeta(tx, "open-decisions", [...ids]);
}

function readProfile(db: EvidenceDb, row: ProfileRow): FeedProfile {
  return {
    ...db.open<ProfileData>("feed_profiles", row.profile_id, row.sealed),
    id: row.profile_id, tier: row.tier, origin: row.origin, paused: !!row.paused,
    mutedByOwner: !!row.muted, followedByOwner: !!row.followed_by_owner,
    followerCount: row.follower_count, followingCount: row.following_count, postCount: row.post_count,
    heatScore: row.heat_score, lastActiveAt: row.updated_at,
  };
}

function byId(db: EvidenceDb, id: string): FeedProfile {
  const row = db.get<ProfileRow>("SELECT * FROM feed_profiles WHERE profile_id=?", id);
  if (!row) throw new FeedError("profile-not-found", "The feed profile does not exist.", 404);
  return readProfile(db, row);
}

function activeAgent(profile: FeedProfile): boolean {
  return profile.origin === "host-entity" && !profile.paused && profile.status !== "paused"
    && profile.status !== "stopped" && profile.status !== "fault";
}

function saveProfile(tx: EvidenceTx, profile: FeedProfile, previous?: FeedProfile): FeedProfile {
  const { id, tier, origin, mutedByOwner, paused, lastActiveAt, followedByOwner, followerCount,
    followingCount, postCount, heatScore, ...data } = profile;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
    throw new FeedError("invalid-profile-id", "The feed profile ID is invalid.", 400);
  }
  tx.run(`INSERT INTO feed_profiles (profile_id, tier, origin, paused, muted, updated_at, sealed)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(profile_id) DO UPDATE SET tier=excluded.tier,
      origin=excluded.origin, paused=excluded.paused, muted=excluded.muted,
      updated_at=max(updated_at, excluded.updated_at), sealed=excluded.sealed`,
    id, tier, origin, Number(paused), Number(mutedByOwner), new Date(lastActiveAt).toISOString(),
    tx.seal("feed_profiles", id, wire(data)));
  const delta = Number(activeAgent(profile)) - Number(previous ? activeAgent(previous) : false);
  if (delta) setMeta(tx, "active-agents", (meta<number>(tx, "active-agents") ?? 0) + delta);
  return byId(tx, id);
}

function readPost(db: EvidenceDb, row: PostRow): FeedPost {
  return {
    ...db.open<PostData>("feed_posts", row.post_id, row.sealed),
    id: row.post_id, seq: row.seq, authorId: row.author_id, kind: row.kind, authority: row.authority,
    stance: row.stance, createdAt: row.created_at, parentId: row.parent_id, rootId: row.root_id,
    quotePostId: row.quote_post_id, priorityBoost: row.priority_boost, heated: !!row.heated,
    metrics: { replies: row.reply_count, reposts: row.repost_count, quotes: row.quote_count,
      likes: row.like_count, views: row.view_count, bookmarks: row.bookmark_count },
    viewer: { liked: !!row.liked, reposted: !!row.reposted, bookmarked: !!row.bookmarked },
  };
}

function posts(db: EvidenceDb, clause: string, ...params: (number | string)[]): FeedPost[] {
  return db.all<PostRow>(`${POST_SQL} ${clause}`, OWNER, OWNER, OWNER, ...params).map(row => readPost(db, row));
}

function postById(db: EvidenceDb, id: string): FeedPost {
  const post = posts(db, "WHERE p.post_id=?", id)[0];
  if (!post) throw new FeedError("post-not-found", "The feed post does not exist.", 404);
  return post;
}

function preview(author: FeedProfile, post: FeedPost): FeedPostPreview {
  const { id, seq, kind, authority, stance, body, createdAt, parentId, rootId, heated, metrics, linkedEntity } = post;
  return { id, seq, author, kind, authority, stance, body, createdAt,
    parentId, rootId, heated, metrics, ...(linkedEntity && { linkedEntity }) };
}

function view(db: EvidenceDb, post: FeedPost, withReplies = false, profiles = new Map<string, FeedProfile>()): FeedPostView {
  const profile = (id: string) => {
    const cached = profiles.get(id);
    if (cached) return cached;
    const author = byId(db, id);
    profiles.set(id, author);
    return author;
  };
  const { sourceKey, ...visible } = post;
  const result: FeedPostView = { ...visible, author: profile(post.authorId) };
  const link = post.linkedEntity;
  if (link && (link.kind === "team" || link.kind === "goal" || link.kind === "mission")) {
    const id = feedEntityId(link);
    if (!profiles.has(id)) {
      const row = db.get<ProfileRow>("SELECT * FROM feed_profiles WHERE profile_id=?", id);
      if (row) profiles.set(id, readProfile(db, row));
    }
    const lead = profiles.get(id);
    if (lead?.controlTarget && !lead.paused) result.steerTarget = lead.controlTarget;
  }
  if (post.parentId) {
    const parent = db.get<{ author_id: string }>("SELECT author_id FROM feed_posts WHERE post_id=?", post.parentId);
    if (parent) result.replyToHandle = profile(parent.author_id).handle;
  }
  if (post.quotePostId) {
    const quote = postById(db, post.quotePostId);
    const author = profile(quote.authorId);
    if (!author.mutedByOwner) result.quotedPost = preview(author, quote);
  }
  if (withReplies && post.metrics.replies) {
    result.threadReplyPreviews = posts(db, `JOIN feed_profiles a ON a.profile_id=p.author_id
      WHERE p.parent_id=? AND a.muted=0 ORDER BY p.seq DESC LIMIT 2`, post.id).map(reply => preview(profile(reply.authorId), reply));
  }
  return result;
}

function notify(tx: EvidenceTx, kind: FeedNotificationKind, actor: FeedProfile, post?: FeedPost): void {
  if (actor.id === OWNER || (actor.mutedByOwner && kind !== "decision")) return;
  const id = randomUUID();
  const data = { excerpt: post?.body.slice(0, 180) ?? actor.displayName,
    ...(post?.decision && { requiresOwner: post.decision.requiresOwner && !post.decision.resolved }) };
  tx.run(`INSERT INTO feed_notifications (notification_id, seq, kind, actor_id, post_id, created_at, sealed)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, id, latest(tx) + 1, kind, actor.id, post?.id ?? null,
    new Date().toISOString(), tx.seal("feed_notifications", id, data));
}

function addHeat(tx: EvidenceTx, author: string, change: number): void {
  tx.run("UPDATE feed_profiles SET heat_score=heat_score+? WHERE profile_id=?", change, author);
}

function heatThread(tx: EvidenceTx, target: FeedPost): void {
  for (const row of tx.all<{ author_id: string }>(
    "SELECT author_id FROM feed_posts WHERE post_id IN (?, ?) AND heated=0", target.id, target.rootId,
  )) addHeat(tx, row.author_id, 5);
  tx.run("UPDATE feed_posts SET heated=1 WHERE post_id IN (?, ?)", target.id, target.rootId);
}

function isHeated(input: NewPost, target?: FeedPost): boolean {
  return !!input.heated || input.kind === "fight" || input.stance === "challenge" || input.stance === "escalate"
    || (input.stance === "support" && (target?.stance === "challenge" || target?.stance === "escalate"));
}

function incrementTarget(tx: EvidenceTx, target: FeedPost, owner: boolean, quote: boolean, heated: boolean): void {
  tx.run(`UPDATE feed_posts SET reply_count=reply_count+?, quote_count=quote_count+?,
    priority_boost=priority_boost+? WHERE post_id=?`,
  quote ? 0 : 1, quote ? 1 : 0, quote && owner ? 2 : 0, target.id);
  addHeat(tx, target.authorId, 1);
  if (heated) heatThread(tx, target);
  if (owner) setMeta(tx, `reset:${target.rootId}`, latest(tx));
}

function unread(db: EvidenceDb): number {
  return count(db, "feed_notifications WHERE is_read=0");
}

function requestKey(db: EvidenceDb, requestId: string, payload: unknown) {
  if (!requestId.trim()) throw new FeedError("invalid-request-id", "A request ID is required.", 400);
  return {
    id: db.index("feed-request", requestId),
    preparation: db.index("feed-request", "prepare:" + requestId),
    fingerprint: db.index("feed-fingerprint", canonicalJson(wire(payload))),
  };
}

type RequestKey = ReturnType<typeof requestKey>;

function match(key: RequestKey, existing?: { fingerprint: string }): void {
  if (existing && existing.fingerprint !== key.fingerprint) {
    throw new FeedError("request-conflict", "The request ID was used with a different request.", 409);
  }
}

function cached<T>(db: EvidenceDb, key: RequestKey): { response: T } | undefined {
  const row = db.get<{ fingerprint: string; sealed: string }>("SELECT fingerprint, sealed FROM feed_requests WHERE request_id=?", key.id);
  match(key, row);
  const saved = row && db.open<{ response: T; removed?: boolean; op?: StoredOperationIdentity }>("feed_requests", key.id, row.sealed);
  const prepared = !row ? meta<{ fingerprint: string; removed?: boolean; op?: StoredOperationIdentity }>(db, key.preparation) : undefined;
  match(key, prepared);
  assertFeedCachedIdentity(saved?.op ?? prepared?.op);
  if (saved?.removed || prepared?.removed) throw new FeedError("request-removed", "The work referenced by this request was deleted.", 410);
  return saved;
}

function saveResponse(tx: EvidenceTx, key: RequestKey, response: unknown, receipts?: OperationReceiptStore): void {
  if (response instanceof Promise) throw new TypeError("An atomic feed request must be synchronous.");
  const op = currentOperationReceiptMeta();
  tx.run("INSERT INTO feed_requests (request_id, fingerprint, created_at, sealed) VALUES (?, ?, ?, ?)",
    key.id, key.fingerprint, new Date().toISOString(), tx.seal("feed_requests", key.id, wire(op ? { response, op } : { response })));
  tx.run("DELETE FROM feed_requests WHERE rowid < (SELECT rowid FROM feed_requests ORDER BY rowid DESC LIMIT 1 OFFSET 999)");
  tx.run("DELETE FROM feed_meta WHERE meta_key=?", key.preparation);
  recordFeedOperationInTx(tx, receipts, response);
}

function engine(db: EvidenceDb, runtime: FeedRuntime): FeedEngineState {
  return {
    ...runtime,
    activeAgents: meta<number>(db, "active-agents") ?? 0,
    topAgentCount: count(db, "feed_profiles WHERE tier='top' AND origin='host-entity'"),
    totalPosts: count(db, "feed_posts"),
    totalFights: count(db, "feed_posts WHERE heated=1"),
    pendingDecisions: pending(db).length,
    unreadNotifications: unread(db),
  };
}

const openDecision = "p.post_id IN (SELECT value FROM json_each(?))";
const timelineFilter: Record<FeedTab, string> = {
  "for-you": `(a.muted=0 OR ${openDecision})`,
  following: "a.followed_by_owner=1 AND a.muted=0",
  fights: "p.heated=1 AND a.muted=0",
  decisions: `((p.kind='decision' AND a.muted=0) OR ${openDecision})`,
};

function timelineFrom(tab: FeedTab): string {
  return `JOIN feed_profiles a ON a.profile_id=p.author_id WHERE ${timelineFilter[tab]}`;
}

function newPosts(db: EvidenceDb, tab: FeedTab, since: number | undefined, latestSeq: number): FeedNewPostsPreview {
  if (since === undefined || since >= latestSeq) return { count: 0, latestSeq, authors: [] };
  const from = `feed_posts p ${timelineFrom(tab)} AND p.seq>?`;
  const params = tab === "for-you" || tab === "decisions" ? [JSON.stringify(pending(db)), since] : [since];
  const rows = db.all<{ author_id: string }>(`SELECT p.author_id FROM ${from}
    GROUP BY p.author_id ORDER BY max(p.seq) DESC LIMIT 3`, ...params);
  const authors = rows.map(row => {
    const { id, handle, accentColor, avatarInitials } = byId(db, row.author_id);
    return { id, handle, accentColor, avatarInitials };
  });
  return { count: count(db, from, ...params), latestSeq, authors };
}

const windowSize = 256;
const cursorShape = z.strictObject({
  tab: z.string(), before: z.number().int().nonnegative(), time: z.number().int().nonnegative(),
  pinBefore: z.number().int().nonnegative(), more: z.boolean(),
  pinGaps: z.array(z.number().int().positive()),
  offsets: z.array(z.number().int().positive()).max(windowSize),
}).transform(({ pinGaps, offsets, ...fields }) => {
  let previous = fields.before + 1;
  const pinned = pinGaps.map(gap => previous -= gap);
  const remaining = offsets.map(offset => fields.before + offset);
  return { ...fields, pinned, remaining };
});

function encodeCursor({ pinned, remaining, ...fields }: z.infer<typeof cursorShape>): string {
  const pinGaps = pinned.map((seq, i) => (i ? pinned[i - 1] : fields.before + 1) - seq);
  const offsets = remaining.map(seq => seq - fields.before);
  return Buffer.from(JSON.stringify({ ...fields, pinGaps, offsets })).toString("base64url");
}

function position(query: TimelineQuery, latestSeq: number): z.infer<typeof cursorShape> {
  if (query.cursor == null) return { tab: query.tab, before: latestSeq, time: query.nowMs, pinBefore: latestSeq, more: true, pinned: [], remaining: [] };
  const invalid = new FeedError("invalid-cursor", "The feed cursor is invalid.", 400);
  const decoded = Buffer.from(query.cursor, "base64url");
  if (decoded.toString("base64url") !== query.cursor) throw invalid;
  let raw: unknown;
  try { raw = JSON.parse(decoded.toString()); } catch { throw invalid; }
  const cursor = cursorShape.safeParse(raw);
  if (!cursor.success || cursor.data.tab !== query.tab || cursor.data.before > latestSeq || cursor.data.pinBefore > cursor.data.before ||
      cursor.data.pinned.some(seq => seq <= cursor.data.pinBefore) ||
      (cursor.data.remaining.length && (query.tab !== "for-you" || cursor.data.pinBefore > 0)) ||
      cursor.data.remaining.some(seq => seq > latestSeq) ||
      new Set(cursor.data.remaining).size !== cursor.data.remaining.length) throw invalid;
  return cursor.data;
}

function page(db: EvidenceDb, query: TimelineQuery, seq: number) {
  const { tab, limit } = query;
  const cursor = position(query, seq);
  const ranked = tab === "for-you";
  const pin = ranked || tab === "decisions";
  const ids = JSON.stringify(pin ? pending(db) : []);
  const items: FeedPostView[] = [];
  const profiles = new Map<string, FeedProfile>();
  const interests = ranked ? ownerInterests(db) : undefined;
  const append = (post: FeedPost) => {
    const item = view(db, post, true, profiles);
    if (interests) item.discoveryReason = discoveryReason(post, item.author, interests);
    items.push(item);
  };
  if (pin && cursor.pinBefore && ids !== "[]") {
    const open = posts(db, `WHERE p.post_id IN (SELECT value FROM json_each(?))
      AND p.seq<=? ORDER BY p.seq DESC LIMIT ?`, ids, cursor.pinBefore, limit + 1);
    cursor.pinBefore = open.length > limit ? open.pop()!.seq : 0;
    open.forEach(append);
    cursor.pinned.push(...open.map(post => post.seq));
  } else cursor.pinBefore = 0;
  if (cursor.remaining.length) {
    const rows = posts(db, `JOIN json_each(?) r ON r.value=p.seq ${timelineFrom(tab)}
      ORDER BY r.key LIMIT ?`, JSON.stringify(cursor.remaining), ids, limit - items.length);
    rows.forEach(append);
    const last = rows.at(-1);
    cursor.remaining = !last || items.length < limit ? [] : cursor.remaining.slice(cursor.remaining.indexOf(last.seq) + 1);
  }
  if (cursor.more && items.length < limit) {
    const take = limit - items.length;
    const openSeqs = ids === "[]" ? [] : db.all<{ seq: number }>(
      "SELECT seq FROM feed_posts WHERE post_id IN (SELECT value FROM json_each(?))", ids,
    ).map(row => row.seq);
    const excluded = JSON.stringify([...cursor.pinned, ...openSeqs]);
    if (interests) {
      const window = rankedWindow(db, interests, cursor.before, excluded, windowSize, cursor.time);
      cursor.more = window.more;
      cursor.before = window.before;
      cursor.remaining = window.seqs.slice(take);
      const selected = window.seqs.slice(0, take);
      posts(db, "JOIN json_each(?) r ON r.value=p.seq ORDER BY r.key", JSON.stringify(selected)).forEach(append);
    } else {
      const filter = tab === "decisions"
        ? "a.muted=0 AND p.kind='decision' AND p.seq NOT IN (SELECT value FROM json_each(?))"
        : timelineFilter[tab];
      const rows = posts(db, `JOIN feed_profiles a ON a.profile_id=p.author_id WHERE ${filter}
        AND p.seq<=? ORDER BY p.seq DESC LIMIT ?`, ...(pin ? [excluded] : []), cursor.before, take + 1);
      cursor.more = rows.length > take;
      if (cursor.more) cursor.before = rows.pop()!.seq;
      rows.forEach(append);
    }
  }
  cursor.pinned = cursor.pinned.filter(value => value <= cursor.before);
  const nextCursor = cursor.more || cursor.remaining.length ? encodeCursor(cursor) : null;
  if (nextCursor && nextCursor.length > 6144)
    throw new FeedError("cursor-full", "Resolve open decisions and refresh to continue.", 409);
  return { items, nextCursor };
}

type TrendPost = Pick<FeedPost, "tags" | "heated" | "createdAt">;

function trendsFor(recent: TrendPost[]): FeedTrend[] {
  const tags = new Map<string, FeedTrend>();
  for (const post of recent) {
    for (const tag of post.tags) {
      const trend = tags.get(tag) ?? { tag, postCount: 0, fightCount: 0, latestAt: post.createdAt };
      trend.postCount++;
      if (post.heated) trend.fightCount++;
      if (post.createdAt > trend.latestAt) trend.latestAt = post.createdAt;
      tags.set(tag, trend);
    }
  }
  return [...tags.values()].sort((a, b) => b.postCount - a.postCount || b.fightCount - a.fightCount
    || b.latestAt.localeCompare(a.latestAt)).slice(0, 10);
}

export type OpportunityState = "later" | "dismissed" | "launched";
type OpportunityRecord = {
  state?: OpportunityState;
  version?: string;
  pending?: { kind: "goal" | "team"; requestId: string };
};

export class FeedStore {
  private revision = 0;
  private retentionFailed = false;
  get retentionRevision() { return this.revision; }
  private transaction?: EvidenceTx;
  private receipts?: OperationReceiptStore;
  private readonly inFlight = new Map<string, { fingerprint: string; done: Promise<void> }>();
  private targets?: RequestTargets;
  useOperationReceipts(store: OperationReceiptStore) { this.receipts = store; }
  useTargets(targets: RequestTargets) {
    this.targets = targets;
    if (this.available()) this.evidence.tryWrite(tx => closeLeftPreparations(tx, targets, this.receipts));
  }

  constructor(private readonly evidence: EvidenceStore, manager?: Pick<import("./manager.js").Manager, "observeDeletions">) {
    evidence.register({ ...feedModule, runIds: feedRunIds, deleteRun: (tx, run) => this.purge(tx, { run }) });
    manager?.observeDeletions(ids => this.deleteSessions(ids));
  }

  private purge(tx: EvidenceTx, deletion: Deletion): void {
    this.revision++;
    const before = latest(tx);
    const removed = removeFeedMaterial(tx, deletion);
    if (!removed) return;
    setMeta(tx, "deleted-seq", before);
    setMeta(tx, "open-decisions", pending(tx).filter(id => !removed.has(id)));
    const profiles = tx.all<ProfileRow>("SELECT * FROM feed_profiles");
    setMeta(tx, "active-agents", profiles.filter(row => activeAgent(readProfile(tx, row))).length);
  }

  deleteSessions(sessions: ReadonlySet<string>): void {
    if (!sessions.size || !this.available()) return;
    try { this.write(tx => this.purge(tx, { sessions })); }
    catch { this.retentionFailed = true; }
  }

  available(): boolean { return !this.retentionFailed && this.evidence.status().modules.feed === "ready"; }
  private ready(): void { if (!this.available()) throw new FeedError("feed-unavailable", "The feed store is unavailable.", 503); }
  private read<T>(fn: (db: EvidenceDb) => T): T { if (this.transaction) return fn(this.transaction); this.ready(); return this.evidence.read(fn); }
  private write<T>(fn: (tx: EvidenceTx) => T): T {
    if (this.transaction) return fn(this.transaction);
    this.ready();
    return this.evidence.write(tx => { this.transaction = tx; try { return fn(tx); } finally { this.transaction = undefined; } });
  }
  async drainRequests(): Promise<void> { await Promise.allSettled([...this.inFlight.values()].map(request => request.done)); }
  runAtomic<T>(fn: () => T): T { return this.write(() => fn()); }
  teamEntryKeys(teamId: string): Record<string, string> { return this.read(db => meta<Record<string, string>>(db, `team-entry-keys:${teamId}`) ?? {}); }
  saveTeamEntryKeys(teamId: string, entries: Record<string, string>): void {
    this.write(tx => Object.keys(entries).length ? setMeta(tx, `team-entry-keys:${teamId}`, entries) : tx.run("DELETE FROM feed_meta WHERE meta_key=?", `team-entry-keys:${teamId}`));
  }
  hasPost(id: string): boolean { return this.read(db => Boolean(db.get("SELECT 1 FROM feed_posts WHERE post_id=?", id))); }
  postSourceInfo(id: string) { return this.read(db => readPostSourceInfo(db, id)); }
  liveTeamPostKeysSince(afterSeq = 0) { return this.read(db => liveTeamPostKeysSince(db, afterSeq)); }
  teamEntryKeyTeams() { return this.read(teamEntryKeyTeams); }
  removePostsBySourceKeys(sourceKeys: readonly string[]): Set<string> {
    if (!sourceKeys.length) return new Set();
    return this.write(tx => {
      const before = latest(tx);
      const removed = removeFeedPostsBySourceKeys(tx, new Set(sourceKeys.map(key => tx.index("feed-source", key))));
      if (!removed.size) return removed;
      setMeta(tx, "deleted-seq", before);
      setMeta(tx, "open-decisions", pending(tx).filter(id => !removed.has(id)));
      return removed;
    });
  }

  prepareRequest<T>(requestId: string, payload: unknown, prepare: () => T): T {
    return this.write(tx => {
      const key = requestKey(tx, requestId, payload);
      match(key, this.inFlight.get(key.id));
      if (cached(tx, key)) throw new FeedError("request-complete", "The feed request has already completed.", 409);
      const saved = meta<{ prepared?: boolean; value: T }>(tx, key.preparation);
      if (saved?.prepared) return saved.value;
      const value = prepare();
      if (value instanceof Promise) throw new TypeError("Preparing a feed request must be synchronous.");
      const op = currentOperationReceiptMeta();
      setMeta(tx, key.preparation, wire({ fingerprint: key.fingerprint, prepared: true, value, ...(op ? { op } : {}) }));
      recordFeedOperationInTx(tx, this.receipts, null, "intent-pending");
      return value;
    });
  }
  runIdempotent<T>(requestId: string, payload: unknown, fn: () => Promise<T> | T): Promise<T> { return this.request(requestId, payload, fn, false); }
  runIdempotentAtomic<T>(requestId: string, payload: unknown, fn: () => T): Promise<T> { return this.request<T>(requestId, payload, fn, true); }
  completeRequest<T>(requestId: string, payload: unknown, finish: () => T): T {
    return this.write(tx => {
      const key = requestKey(tx, requestId, payload);
      match(key, this.inFlight.get(key.id));
      const prior = cached<T>(tx, key);
      if (prior) return prior.response;
      const response = finish();
      saveResponse(tx, key, response, this.receipts);
      return response;
    });
  }
  private async request<T>(requestId: string, payload: unknown, fn: () => Promise<T> | T, atomic: boolean): Promise<T> {
    const key = this.read(db => requestKey(db, requestId, payload));
    const active = this.inFlight.get(key.id);
    match(key, active);
    if (active) {
      await active.done;
    } else {
      const prior = this.read(db => cached<T>(db, key));
      if (prior) return prior.response;
      const done = Promise.resolve().then(async () => {
        if (atomic) this.completeRequest(requestId, payload, fn);
        else {
          const reserved = this.write(tx => {
            if (cached(tx, key)) return false;
            const op = currentOperationReceiptMeta();
            if (!meta(tx, key.preparation)) setMeta(tx, key.preparation, wire({ fingerprint: key.fingerprint, ...(op ? { op } : {}) }));
            return true;
          });
          if (!reserved) return;
          try {
            const result = await fn();
            if (!this.read(db => cached(db, key))) this.completeRequest(requestId, payload, () => result);
          } catch (error) {
            this.write(tx => {
              const saved = meta<Preparation>(tx, key.preparation);
              if (saved?.fingerprint !== key.fingerprint) return;
              if (saved.prepared !== true || refused(error) && targetRecordedNothing(this.targets, requestId, saved))
                closePreparation(tx, key.preparation, saved, this.receipts);
            });
            throw error;
          }
        }
      });
      this.inFlight.set(key.id, { fingerprint: key.fingerprint, done });
      try {
        await done;
      } finally {
        this.inFlight.delete(key.id);
      }
    }
    const saved = this.read(db => cached<T>(db, key));
    if (!saved) throw new FeedError("request-unavailable", "The feed request could not be read.", 503);
    return saved.response;
  }

  upsertProfile(profile: FeedProfile): FeedProfile {
    return this.write(tx => {
      const old = tx.get<ProfileRow>("SELECT * FROM feed_profiles WHERE profile_id=?", profile.id);
      if (!old) return saveProfile(tx, profile);
      const prior = readProfile(tx, old);
      const paused = profile.controlTarget ? profile.paused : !prior.controlTarget && prior.paused;
      return saveProfile(tx, { ...profile, joinedAt: prior.joinedAt, paused,
        mutedByOwner: prior.mutedByOwner, status: paused ? "paused" : profile.status }, prior);
    });
  }

  getProfile(idOrHandle: string): FeedProfile {
    return this.read(db => {
      const row = db.get<ProfileRow>("SELECT * FROM feed_profiles WHERE profile_id=?", idOrHandle);
      if (row) return readProfile(db, row);
      const handle = idOrHandle.replace(/^@/, "").toLowerCase();
      const profile = this.listProfiles().find(item => item.handle.toLowerCase() === handle);
      if (!profile) throw new FeedError("profile-not-found", "The feed profile does not exist.", 404);
      return profile;
    });
  }

  listProfiles(): FeedProfile[] {
    return this.read(db => db.all<ProfileRow>("SELECT * FROM feed_profiles ORDER BY heat_score DESC, profile_id")
      .map(row => readProfile(db, row)));
  }

  discussionProfiles(): FeedProfile[] {
    return this.read(db => db.all<ProfileRow>("SELECT * FROM feed_profiles WHERE origin='swarm-persona' AND muted=0 AND paused=0")
      .map(row => readProfile(db, row)).filter(profile => !["paused", "stopped", "fault"].includes(profile.status)));
  }

  setProfileFlags(id: string, flags: ProfileFlags): FeedProfile {
    return this.write(tx => {
      const current = byId(tx, id);
      const { muted, ...changes } = flags;
      return saveProfile(tx, { ...current, ...changes, mutedByOwner: muted ?? current.mutedByOwner,
        status: flags.status ?? (flags.paused ? "paused" : flags.paused === false ? "idle" : current.status) }, current);
    });
  }

  createPost(input: NewPost): FeedPostView {
    return this.write(tx => {
      const sourceHash = input.sourceKey === undefined ? null : tx.index("feed-source", input.sourceKey);
      if (sourceHash) {
        const existing = posts(tx, "WHERE p.source_key_hash=?", sourceHash)[0];
        if (existing) return view(tx, existing);
      }
      if (!input.body.trim() || input.body.length > FEED_MAX_POST_LENGTH) {
        throw new FeedError("invalid-post", "The feed post must contain between 1 and 500 characters.", 400);
      }
      const actor = byId(tx, input.authorId);
      const parent = input.parentId == null ? undefined : postById(tx, input.parentId);
      const quote = input.quotePostId == null ? undefined : postById(tx, input.quotePostId);
      const id = randomUUID();
      const createdAt = new Date(input.createdAt ?? Date.now()).toISOString();
      const heated = isHeated(input, parent ?? quote);
      const { body, linkedEntity, decision, sourceKey } = input;
      const data: PostData = { body, linkedEntity, decision, sourceKey, mentions: extractMentions(body), tags: extractTags(body) };
      tx.run(`INSERT INTO feed_posts (post_id, seq, author_id, kind, authority, stance, parent_id, root_id,
        quote_post_id, heated, source_key_hash, created_at, sealed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, latest(tx) + 1, actor.id, input.kind, input.authority, input.stance, parent?.id ?? null,
      parent?.rootId ?? id, quote?.id ?? null, Number(heated), sourceHash, createdAt, tx.seal("feed_posts", id, wire(data)));
      tx.run(`UPDATE feed_profiles SET post_count=post_count+1, heat_score=heat_score+?,
        updated_at=max(updated_at, ?) WHERE profile_id=?`, heated ? 5 : 0, createdAt, actor.id);
      if (parent) incrementTarget(tx, parent, actor.id === OWNER, false, heated);
      if (quote) incrementTarget(tx, quote, actor.id === OWNER, true, heated);
      if (decision) indexDecision(tx, id, decision);
      const post = postById(tx, id);
      if (decision && !decision.resolved) notify(tx, "decision", actor, post);
      if (heated) notify(tx, "fight", actor, post);
      if (parent?.authorId === OWNER || quote?.authorId === OWNER) notify(tx, "reply", actor, post);
      if (data.mentions.length && data.mentions.includes(byId(tx, OWNER).handle.toLowerCase())) {
        notify(tx, "mention", actor, post);
      }
      return view(tx, post);
    });
  }

  getPost(id: string): FeedPostView {
    return this.read(db => view(db, postById(db, id), true));
  }

  postBySourceKey(sourceKey: string): FeedPost | undefined {
    return this.read(db => posts(db, "WHERE p.source_key_hash=?", db.index("feed-source", sourceKey))[0]);
  }

  opportunitySources() {
    return this.read(db => {
      const saved = meta<Record<string, { postId: string; restored?: boolean }>>(db, "opportunity-pins") ?? {};
      const restored = Object.values(saved).find(pin => pin.restored)?.postId;
      const eligible = `JOIN feed_profiles a ON a.profile_id=p.author_id
        WHERE p.kind='post' AND p.parent_id IS NULL AND p.quote_post_id IS NULL AND p.source_key_hash IS NOT NULL
        AND a.muted=0 AND ((a.origin='host-entity' AND p.authority IN ('host-receipt','agent-claim'))
          OR (a.origin='owner' AND p.authority='owner-direction'))`;
      const sources = posts(db, `${eligible} ORDER BY p.seq DESC LIMIT 256`);
      const seen = new Set(sources.map(post => post.id));
      const pinned = Object.values(saved).map(pin => pin.postId).filter(id => !seen.has(id));
      if (pinned.length) sources.push(...posts(db, `${eligible} AND p.post_id IN (SELECT value FROM json_each(?))
        ORDER BY p.seq DESC`, JSON.stringify(pinned)));
      const drafts = new Map<string, FeedOpportunityDraft>();
      const keys = sources.map(post => `opportunity-draft:${post.id}`);
      for (const row of db.all<{ meta_key: string; sealed: string }>(
        "SELECT meta_key, sealed FROM feed_meta WHERE meta_key IN (SELECT value FROM json_each(?))", JSON.stringify(keys))) {
        drafts.set(row.meta_key.slice("opportunity-draft:".length), db.open("feed_meta", row.meta_key, row.sealed));
      }
      return { sources, drafts, restored };
    });
  }

  saveOpportunityDraft(postId: string, draft: FeedOpportunityDraft) {
    this.write(tx => setMeta(tx, `opportunity-draft:${postId}`, draft));
  }

  opportunityState(id: string): OpportunityRecord {
    return this.read(db => meta<OpportunityRecord>(db, `opportunity:${db.index("feed-source", "opportunity:" + id)}`) ?? {});
  }

  reserveOpportunity(id: string, kind: "team" | "goal", requestId: string) {
    this.write(tx => {
      const key = `opportunity:${tx.index("feed-source", "opportunity:" + id)}`;
      setMeta(tx, key, { ...this.opportunityState(id), pending: { kind, requestId } });
    });
  }

  setOpportunityState(id: string, state: OpportunityState | undefined, postId?: string) {
    this.write(tx => {
      const hash = tx.index("feed-source", "opportunity:" + id);
      const saved = meta<Record<string, { postId: string; restored?: boolean }>>(tx, "opportunity-pins") ?? {};
      if (!state) for (const [key, pin] of Object.entries(saved)) if (pin.restored) delete saved[key];
      if ((!state || state === "later") && postId) saved[hash] = { postId, restored: !state };
      else delete saved[hash];
      setMeta(tx, "opportunity-pins", saved);
      setMeta(tx, `opportunity:${hash}`, { ...(state && { state }), version: randomUUID() });
    });
  }

  recentPosts(limit: number): FeedPost[] {
    return this.read(db => posts(db, "ORDER BY p.seq DESC LIMIT ?", Math.max(0, limit)));
  }

  remainingReplies(rootId: string, max: number): number {
    return this.read(db => {
      const boundary = meta<number>(db, `reset:${rootId}`) ?? 0;
      const used = count(db, "feed_posts WHERE root_id=? AND parent_id IS NOT NULL AND authority='swarm-debate' AND seq>?",
        rootId, boundary);
      return Math.max(0, max - used);
    });
  }

  openDecisions(): FeedPost[] {
    return this.read(db => posts(db, "WHERE p.post_id IN (SELECT value FROM json_each(?)) ORDER BY p.seq DESC",
      JSON.stringify(pending(db))));
  }

  updatePostDecision(id: string, updater: (decision: FeedDecisionAttachment) => FeedDecisionAttachment): FeedPostView {
    return this.write(tx => {
      const post = postById(tx, id);
      if (!post.decision) throw new FeedError("not-a-decision", "This post has no decision.", 409);
      const { body, sourceKey, mentions, tags, linkedEntity } = post;
      const decision = updater(post.decision);
      const data: PostData = { body, sourceKey, mentions, tags, linkedEntity, decision };
      tx.run("UPDATE feed_posts SET sealed=? WHERE post_id=?", tx.seal("feed_posts", id, wire(data)), id);
      indexDecision(tx, id, decision);
      return view(tx, postById(tx, id));
    });
  }

  setFollow(followerId: string, followeeId: string, active: boolean): FeedProfile {
    if (followerId === followeeId) throw new FeedError("self-follow", "A profile cannot follow itself.", 400);
    return this.write(tx => {
      const actor = byId(tx, followerId);
      const target = byId(tx, followeeId);
      const result = active
        ? tx.run("INSERT INTO feed_follows VALUES (?, ?, ?) ON CONFLICT DO NOTHING", followerId, followeeId, new Date().toISOString())
        : tx.run("DELETE FROM feed_follows WHERE follower_id=? AND followee_id=?", followerId, followeeId);
      if (!result.changes) return target;
      const delta = active ? 1 : -1;
      tx.run("UPDATE feed_profiles SET following_count=following_count+? WHERE profile_id=?", delta, followerId);
      tx.run("UPDATE feed_profiles SET follower_count=follower_count+?, followed_by_owner=? WHERE profile_id=?",
        delta, Number(followerId === OWNER ? active : target.followedByOwner), followeeId);
      if (active && followeeId === OWNER) notify(tx, "follow", actor);
      return byId(tx, followeeId);
    });
  }

  isFollowing(followerId: string, followeeId: string): boolean {
    return this.read(db => !!db.get("SELECT 1 FROM feed_follows WHERE follower_id=? AND followee_id=?", followerId, followeeId));
  }

  setEngagement(postId: string, actorId: string, kind: FeedEngageKind, active: boolean): FeedPostView {
    return this.write(tx => {
      const post = postById(tx, postId);
      const actor = byId(tx, actorId);
      const result = active
        ? tx.run("INSERT INTO feed_engagements VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
          postId, actorId, kind, new Date().toISOString())
        : tx.run("DELETE FROM feed_engagements WHERE post_id=? AND actor_id=? AND kind=?", postId, actorId, kind);
      if (!result.changes) return view(tx, post);
      const delta = active ? 1 : -1;
      const boost = kind === "repost" && actorId === OWNER;
      const column = engagementColumns[kind];
      tx.run(`UPDATE feed_posts SET ${column}=${column}+?, priority_boost=priority_boost+? WHERE post_id=?`,
        delta, boost ? delta : 0, postId);
      if (boost && active) setMeta(tx, `reset:${post.rootId}`, latest(tx));
      if (kind === "like" || kind === "repost") {
        addHeat(tx, post.authorId, delta);
        if (active && post.authorId === OWNER) notify(tx, kind, actor, post);
      }
      return view(tx, postById(tx, postId));
    });
  }

  modelTurnsLastHour(now = Date.now()): number {
    return this.read(db => countModelTurns(db, { scope: "host", sinceMs: now - HOUR_MS + 1, now }));
  }

  recordModelTurn(projectId?: string): void {
    this.write(tx => {
      const at = Date.now();
      const key = spendKey(at);
      const rows = meta<ModelTurn[]>(tx, key) ?? [];
      rows.push(projectId ? { at, projectId } : { at });
      setMeta(tx, key, rows);
      tx.run("DELETE FROM feed_meta WHERE meta_key >= 'model-turns:' AND meta_key < ?", spendKey(at - 7 * 24 * HOUR_MS));
    });
  }

  getSpeed(): FeedArenaSpeed | undefined {
    return this.read(db => meta<FeedArenaSpeed>(db, "speed"));
  }

  setSpeed(speed: FeedArenaSpeed): void {
    this.write(tx => setMeta(tx, "speed", speed));
  }

  markNotificationsRead(upToSeq: number): number {
    return this.write(tx => {
      tx.run("UPDATE feed_notifications SET is_read=1 WHERE is_read=0 AND seq<=?", upToSeq);
      return unread(tx);
    });
  }

  getStatus(sinceSeq: number | undefined, runtime: FeedRuntime, tab: FeedTab = "for-you"): FeedStatusResponse {
    return this.read(db => {
      const latestSeq = latest(db);
      return { engine: engine(db, runtime), latestSeq,
        ...(sinceSeq !== undefined && { newPosts: newPosts(db, tab, sinceSeq, latestSeq) }) };
    });
  }

  getTimeline(query: TimelineQuery, runtime: FeedRuntime): FeedTimelineResponse {
    return this.read(db => {
      const latestSeq = latest(db);
      return { tab: query.tab, ...page(db, query, latestSeq), latestSeq, ownerProfile: byId(db, OWNER),
        newPosts: newPosts(db, query.tab, query.sinceSeq, latestSeq), engine: engine(db, runtime) };
    });
  }

  getThread(postId: string, runtime: FeedRuntime, recentLimit?: number): FeedThreadResponse {
    return { ...this.threadPosts(postId, recentLimit), engine: this.read(db => engine(db, runtime)) };
  }

  threadPosts(postId: string, recentLimit?: number): Omit<FeedThreadResponse, "engine"> {
    return this.read(db => {
      const focal = postById(db, postId);
      const ancestors: FeedPostView[] = [];
      let parent = focal.parentId;
      while (parent && (recentLimit === undefined || ancestors.length < recentLimit)) {
        const item = postById(db, parent);
        ancestors.push(view(db, item));
        parent = item.parentId;
      }
      const replies = posts(db, `WHERE p.post_id IN (
        WITH RECURSIVE children(id) AS (
          SELECT post_id FROM feed_posts WHERE parent_id=?
          UNION ALL SELECT child.post_id FROM feed_posts child JOIN children ON child.parent_id=children.id
        ) SELECT id FROM children
      ) ORDER BY p.seq DESC LIMIT ?`, postId, recentLimit ?? -1).reverse().map(post => view(db, post));
      return { focal: view(db, focal), ancestors: ancestors.reverse(), replies };
    });
  }

  getProfileView(idOrHandle: string, runtime: FeedRuntime): FeedProfileResponse {
    const profile = this.getProfile(idOrHandle);
    return this.read(db => {
      const list = (select: string) => db.all<ProfileRow>(
        `SELECT * FROM feed_profiles WHERE profile_id IN (${select}) ORDER BY heat_score DESC, profile_id`, profile.id,
      ).map(row => readProfile(db, row));
      const authored = (replies: boolean) => posts(db, `WHERE p.author_id=? AND p.parent_id IS ${replies ? "NOT" : ""}
        NULL ORDER BY p.seq DESC LIMIT 100`, profile.id).map(post => view(db, post));
      return {
        profile,
        followers: list("SELECT follower_id FROM feed_follows WHERE followee_id=?"),
        following: list("SELECT followee_id FROM feed_follows WHERE follower_id=?"),
        posts: authored(false),
        replies: authored(true),
        likes: posts(db, `JOIN feed_engagements e ON e.post_id=p.post_id
          WHERE e.actor_id=? AND e.kind='like' ORDER BY e.created_at DESC, p.seq DESC LIMIT 100`, profile.id)
          .map(post => view(db, post)),
        engine: engine(db, runtime),
      };
    });
  }

  listNotifications(limit: number, runtime: FeedRuntime): FeedNotificationsResponse {
    return this.read(db => {
      const rows = db.all<NotificationRow>("SELECT * FROM feed_notifications ORDER BY seq DESC LIMIT ?", limit);
      const openIds = new Set(pending(db));
      const items: FeedNotification[] = rows.map(row => {
        const data = db.open<Pick<FeedNotification, "excerpt" | "requiresOwner">>(
          "feed_notifications", row.notification_id, row.sealed);
        if (data.requiresOwner && row.post_id && !openIds.has(row.post_id)) data.requiresOwner = false;
        return { ...data, id: row.notification_id, seq: row.seq, kind: row.kind, actorId: row.actor_id,
          actor: byId(db, row.actor_id), ...(row.post_id && { postId: row.post_id }), read: !!row.is_read, createdAt: row.created_at };
      });
      const state = engine(db, runtime);
      return { items, unreadCount: state.unreadNotifications, latestSeq: latest(db), engine: state };
    });
  }

  async search(query: string, runtime: FeedRuntime, cancelled = () => false): Promise<FeedSearchResponse> {
    const revision = this.retentionRevision;
    const batchSize = 256;
    const maxResults = 50;
    const text = query.trim().toLowerCase();
    const all = this.listProfiles();
    const profiles = text ? all.filter(p => [p.handle, "@" + p.handle, p.displayName, p.role, p.bio]
      .some(value => value.toLowerCase().includes(text))) : [];
    const matchingAuthors = new Set(profiles.map(p => p.id));
    const recent: TrendPost[] = [];
    const matches: number[] = [];
    let before = this.read(latest) + 1;
    for (;;) {
      if (cancelled() || revision !== this.retentionRevision) throw new FeedError("search-cancelled", "Feed search stopped.", 503);
      const collectTrends = recent.length === 0;
      const nextBefore = this.read(db => {
        const rows = db.all<Pick<PostRow, "seq" | "post_id" | "author_id" | "sealed" | "created_at" | "heated">>(
          `SELECT p.seq,p.post_id,p.author_id,p.sealed,p.created_at,p.heated FROM feed_posts p
          ${timelineFrom("for-you")} AND p.seq<? ORDER BY p.seq DESC LIMIT ?`, JSON.stringify(pending(db)), before, batchSize);
        for (const row of rows) {
          if (!collectTrends && matches.length === maxResults) break;
          const data = db.open<PostData>("feed_posts", row.post_id, row.sealed);
          if (collectTrends) recent.push({ tags: data.tags, heated: !!row.heated, createdAt: row.created_at });
          if (text && matches.length < maxResults && (matchingAuthors.has(row.author_id) || data.body.toLowerCase().includes(text)))
            matches.push(row.seq);
        }
        return rows.length === batchSize ? rows[rows.length - 1].seq : 0;
      });
      if (!text || !nextBefore || matches.length === maxResults) break;
      before = nextBefore;
      await setImmediate();
    }
    return this.read(db => {
      const authors = new Map<string, FeedProfile>();
      const found = matches.length ? posts(db, `JOIN json_each(?) r ON r.value=p.seq
        ${timelineFrom("for-you")} ORDER BY r.key`, JSON.stringify(matches), JSON.stringify(pending(db))) : [];
      return { query, profiles, posts: found.map(post => view(db, post, false, authors)), trends: trendsFor(recent),
        topAgents: text ? [] : suggestAgents(all, ownerInterests(db)), engine: engine(db, runtime) };
    });
  }

  auditInvariants(): string[] {
    return this.read(db => {
      const errors: string[] = [];
      const profiles = db.all<{ profile_id: string }>(`SELECT profile_id FROM feed_profiles a WHERE
        a.following_count<>(SELECT count(*) FROM feed_follows WHERE follower_id=a.profile_id)
        OR a.follower_count<>(SELECT count(*) FROM feed_follows WHERE followee_id=a.profile_id)
        OR a.followed_by_owner<>EXISTS(SELECT 1 FROM feed_follows WHERE follower_id=? AND followee_id=a.profile_id)
        OR a.post_count<>(SELECT count(*) FROM feed_posts WHERE author_id=a.profile_id)
        OR a.heat_score<>(SELECT coalesce(sum(5*heated + reply_count + quote_count + repost_count + like_count), 0)
          FROM feed_posts WHERE author_id=a.profile_id)`, OWNER);
      for (const profile of profiles) errors.push(`Profile counters disagree for ${profile.profile_id}`);
      if (this.listProfiles().filter(activeAgent).length !== (meta<number>(db, "active-agents") ?? 0)) {
        errors.push("Active agent count disagrees");
      }
      const mismatches = db.all<{ post_id: string }>(`SELECT p.post_id FROM feed_posts p WHERE
        p.reply_count<>(SELECT count(*) FROM feed_posts WHERE parent_id=p.post_id)
        OR p.quote_count<>(SELECT count(*) FROM feed_posts WHERE quote_post_id=p.post_id)
        OR p.priority_boost<>2*(SELECT count(*) FROM feed_posts WHERE quote_post_id=p.post_id AND author_id=?)
          + (SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND actor_id=? AND kind='repost')
        OR p.like_count<>(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='like')
        OR p.bookmark_count<>(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='bookmark')
        OR p.repost_count<>(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='repost')
        OR p.view_count<>(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='view')`, OWNER, OWNER);
      for (const row of mismatches) errors.push(`Post counters disagree for ${row.post_id}`);
      if (db.get("SELECT 1 FROM feed_follows WHERE follower_id=followee_id")) errors.push("Self follow");
      if (db.get("SELECT 1 FROM feed_posts JOIN feed_notifications USING (seq)")) errors.push("Reused sequence");
      if (db.get(`SELECT 1 FROM feed_posts p LEFT JOIN feed_posts parent ON parent.post_id=p.parent_id
        WHERE p.root_id<>coalesce(parent.root_id, p.post_id) OR parent.seq>=p.seq`)) errors.push("Invalid thread");
      const indexed = new Set(pending(db));
      for (const row of db.all<PostRow>(POST_SQL, OWNER, OWNER, OWNER)) {
        const post = readPost(db, row);
        if (indexed.delete(post.id) !== (post.decision?.resolved === false)) errors.push(`Decision index disagrees for ${post.id}`);
        if ((post.sourceKey === undefined ? null : db.index("feed-source", post.sourceKey)) !== row.source_key_hash) {
          errors.push(`Source key disagrees for ${post.id}`);
        }
      }
      if (indexed.size) errors.push("Decision index refers to missing posts");
      return errors;
    });
  }
}
