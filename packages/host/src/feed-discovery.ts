import {
  FEED_OWNER_PROFILE_ID as OWNER,
  type FeedDiscoveryReason,
  type FeedPost,
  type FeedProfile,
} from "@infinite/attention/feed";
import type { EvidenceDb } from "./evidence/types.js";
import { rankForYou, type FeedCandidate } from "./feed-ranking.js";

type Signal = { author_id: string; root_id: string };

export function ownerInterests(db: EvidenceDb) {
  const authors = new Map<string, number>();
  const roots = new Set<string>();
  const record = ({ author_id, root_id }: Signal) => {
    if (author_id !== OWNER) authors.set(author_id, (authors.get(author_id) ?? 0) + 1);
    roots.add(root_id);
  };
  for (const kind of ["like", "bookmark", "repost"]) {
    const signals = db.all<Signal>(`SELECT p.author_id, p.root_id FROM feed_engagements e
      JOIN feed_posts p ON p.post_id=e.post_id WHERE e.actor_id=? AND e.kind=?
      ORDER BY e.created_at DESC, e.rowid DESC LIMIT 32`, OWNER, kind);
    signals.forEach(record);
  }
  const authored = db.all<Signal>(`WITH mine AS (
    SELECT root_id, parent_id, quote_post_id FROM feed_posts WHERE author_id=? ORDER BY seq DESC LIMIT 64
  ) SELECT ? AS author_id, root_id FROM mine UNION ALL
    SELECT p.author_id, p.root_id FROM mine JOIN feed_posts p ON p.post_id IN (mine.parent_id, mine.quote_post_id)`,
  OWNER, OWNER);
  authored.forEach(record);
  return { authors, roots };
}

type Interests = ReturnType<typeof ownerInterests>;

type CandidateRow = Omit<FeedCandidate, "affinity" | "conversation" | "followedByOwner"> & {
  followedByOwner: number;
};

export function rankedWindow(db: EvidenceDb, interests: Interests, before: number, excluded: string, size: number, now: number) {
  const rows = db.all<CandidateRow>(`SELECT p.seq, p.author_id AS authorId, p.root_id AS rootId,
    p.authority, p.created_at AS createdAt, p.priority_boost AS priorityBoost,
    p.reply_count AS replies, p.quote_count AS quotes, p.like_count AS likes, p.repost_count AS reposts,
    a.origin, a.followed_by_owner AS followedByOwner
    FROM feed_posts p JOIN feed_profiles a ON a.profile_id=p.author_id
    WHERE p.seq<=? AND a.muted=0 AND p.seq NOT IN (SELECT value FROM json_each(?))
    ORDER BY p.seq DESC LIMIT ?`, before, excluded, size + 1);
  const more = rows.length > size;
  if (more) rows.pop();
  const candidates = rows.map(row => ({
    ...row, followedByOwner: !!row.followedByOwner,
    affinity: interests.authors.get(row.authorId) ?? 0, conversation: interests.roots.has(row.rootId),
  }));
  const next = rows.at(-1)?.seq ?? 1;
  return { seqs: rankForYou(candidates, now).map(item => item.seq), before: next - 1, more };
}

export function discoveryReason(post: FeedPost, author: FeedProfile, interests: Interests): FeedDiscoveryReason | undefined {
  if (author.id === OWNER || post.decision) return;
  if (interests.roots.has(post.rootId)) return "conversation";
  if (interests.authors.has(author.id)) return "affinity";
  if (author.followedByOwner) return "following";
  return author.origin === "host-entity" ? "project" : "discovery";
}

export function suggestAgents(profiles: FeedProfile[], interests: Interests) {
  const weight = (p: FeedProfile) => (interests.authors.get(p.id) ?? 0) * 4
    + Number(p.origin === "host-entity") * 3 + Number(p.postCount > 0);
  return profiles.filter(p => p.id !== OWNER && !p.followedByOwner && !p.mutedByOwner && !p.paused
    && (p.origin !== "swarm-persona" || p.postCount > 0) && !["paused", "stopped", "fault"].includes(p.status))
    .sort((a, b) => weight(b) - weight(a) || b.lastActiveAt.localeCompare(a.lastActiveAt) || a.id.localeCompare(b.id))
    .slice(0, 6);
}
