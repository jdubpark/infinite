import {
  FEED_OWNER_PROFILE_ID as OWNER, type FeedLinkedEntity, type FeedPost, type FeedProfile,
} from "@infinite/attention/feed";
import type { EvidenceDb, EvidenceTx } from "./evidence/types.js";

type Profile = Pick<FeedProfile, "linkedEntity" | "controlTarget">;
type Post = Pick<FeedPost, "linkedEntity" | "decision" | "sourceKey">;
type PostRow = {
  post_id: string; author_id: string; parent_id: string | null; quote_post_id: string | null; root_id: string;
  kind: FeedPost["kind"]; sealed: string;
};

export type Deletion = { run: string } | { sessions: ReadonlySet<string> };

function profiles(db: EvidenceDb) {
  return db.all<{ profile_id: string; sealed: string }>("SELECT profile_id, sealed FROM feed_profiles WHERE origin='host-entity'");
}

export const feedGoalKey = (id: string) => `feed-goal:${id}`;

export function feedRunIds(db: EvidenceDb): string[] {
  const ids = new Set<string>();
  const add = (link?: FeedLinkedEntity) => {
    if (link && link.kind !== "project" && link.kind !== "session") ids.add(link.kind === "goal" ? feedGoalKey(link.id) : link.id);
  };
  for (const row of profiles(db)) {
    const profile = db.open<Profile>("feed_profiles", row.profile_id, row.sealed);
    add(profile.linkedEntity);
    add(profile.controlTarget);
  }
  for (const row of db.all<{ post_id: string; sealed: string }>("SELECT post_id, sealed FROM feed_posts")) {
    const post = db.open<Post>("feed_posts", row.post_id, row.sealed);
    add(post.linkedEntity);
    if (post.decision && post.decision.kind !== "session") ids.add(post.decision.targetId);
  }
  return [...ids];
}

function redactReceipts(tx: EvidenceTx, references: Set<string>): void {
  function contains(value: unknown): boolean {
    if (typeof value === "string") return references.has(value);
    return !!value && typeof value === "object" && Object.values(value).some(contains);
  }
  const hasOpReceipts = Boolean(tx.get("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='operation_receipts'"));
  const deleteOpReceipt = (opId: string | undefined) => {
    if (!hasOpReceipts || !opId) return;
    tx.run("DELETE FROM operation_receipts WHERE operation_id=?", opId.toLowerCase());
  };
  for (const row of tx.all<{ request_id: string; sealed: string }>("SELECT request_id, sealed FROM feed_requests")) {
    const opened = tx.open<{ response?: unknown; removed?: boolean; op?: { operationId?: string } }>("feed_requests", row.request_id, row.sealed);
    if (!contains(opened)) continue;
    deleteOpReceipt(opened.op?.operationId);
    tx.run("UPDATE feed_requests SET sealed=? WHERE request_id=?",
      tx.seal("feed_requests", row.request_id, { removed: true }), row.request_id);
  }
  for (const row of tx.all<{ meta_key: string; sealed: string }>(
    "SELECT meta_key, sealed FROM feed_meta WHERE length(meta_key)=64")) {
    const saved = tx.open<{ fingerprint: string; value?: unknown; op?: { operationId?: string } }>("feed_meta", row.meta_key, row.sealed);
    if (!contains(saved.value)) continue;
    deleteOpReceipt(saved.op?.operationId);
    tx.run("UPDATE feed_meta SET sealed=? WHERE meta_key=?",
      tx.seal("feed_meta", row.meta_key, { fingerprint: saved.fingerprint, prepared: true, removed: true }), row.meta_key);
  }
  if (hasOpReceipts) {
    const feedRows = tx.all<{ scope_hmac: string; operation_id: string; encrypted_response: string }>(
      "SELECT scope_hmac, operation_id, encrypted_response FROM operation_receipts "
      + "WHERE action IN ('create-post','engage','answer','opportunity-action','profile-action','arena-config','notifications-read','space')",
    );
    for (const row of feedRows) {
      try {
        const opened = tx.open<{ target?: { kind?: string; id?: string }; response?: unknown }>(
          "operation_receipts",
          `${row.scope_hmac}:${row.operation_id}`,
          row.encrypted_response,
        );
        if (
          (opened.target?.kind === "feed-post" || opened.target?.kind === "feed-opportunity" || opened.target?.kind === "feed-space")
          && (contains(opened.response) || (opened.target.id && references.has(opened.target.id)))
        ) {
          tx.run("DELETE FROM operation_receipts WHERE scope_hmac=? AND operation_id=?", row.scope_hmac, row.operation_id);
        }
      } catch {}
    }
  }
}

function finalizeRemovedPosts(
  tx: EvidenceTx,
  removed: Set<string>,
  actors: Set<string>,
  references: Set<string>,
): Set<string> | undefined {
  redactReceipts(tx, references);
  if (!removed.size && !actors.size) return;
  const posts = JSON.stringify([...removed]);
  tx.run("DELETE FROM feed_meta WHERE meta_key IN (SELECT 'opportunity-draft:' || value FROM json_each(?))", posts);
  const pins = tx.get<{ sealed: string }>("SELECT sealed FROM feed_meta WHERE meta_key='opportunity-pins'");
  if (pins) {
    const saved = tx.open<Record<string, { postId: string }>>("feed_meta", "opportunity-pins", pins.sealed);
    for (const [hash, pin] of Object.entries(saved)) {
      if (!removed.has(pin.postId)) continue;
      delete saved[hash];
      tx.run("DELETE FROM feed_meta WHERE meta_key=?", `opportunity:${hash}`);
    }
    tx.run("UPDATE feed_meta SET sealed=? WHERE meta_key='opportunity-pins'", tx.seal("feed_meta", "opportunity-pins", saved));
  }
  const ids = JSON.stringify([...actors]);
  tx.run(`DELETE FROM feed_notifications WHERE post_id IN (SELECT value FROM json_each(?))
    OR actor_id IN (SELECT value FROM json_each(?))`, posts, ids);
  tx.run(`DELETE FROM feed_engagements WHERE post_id IN (SELECT value FROM json_each(?))
    OR actor_id IN (SELECT value FROM json_each(?))`, posts, ids);
  tx.run(`DELETE FROM feed_follows WHERE follower_id IN (SELECT value FROM json_each(?))
    OR followee_id IN (SELECT value FROM json_each(?))`, ids, ids);
  tx.run("DELETE FROM feed_meta WHERE meta_key IN (SELECT 'reset:' || value FROM json_each(?))", posts);
  tx.run("DELETE FROM feed_posts WHERE post_id IN (SELECT value FROM json_each(?))", posts);
  tx.run("DELETE FROM feed_profiles WHERE profile_id IN (SELECT value FROM json_each(?))", ids);

  tx.run(`UPDATE feed_posts AS p SET
    reply_count=(SELECT count(*) FROM feed_posts WHERE parent_id=p.post_id),
    quote_count=(SELECT count(*) FROM feed_posts WHERE quote_post_id=p.post_id),
    priority_boost=2*(SELECT count(*) FROM feed_posts WHERE quote_post_id=p.post_id AND author_id=?)
      + EXISTS(SELECT 1 FROM feed_engagements WHERE post_id=p.post_id AND actor_id=? AND kind='repost'),
    like_count=(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='like'),
    repost_count=(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='repost'),
    view_count=(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='view'),
    bookmark_count=(SELECT count(*) FROM feed_engagements WHERE post_id=p.post_id AND kind='bookmark')`, OWNER, OWNER);
  tx.run(`UPDATE feed_profiles AS a SET
    following_count=(SELECT count(*) FROM feed_follows WHERE follower_id=a.profile_id),
    follower_count=(SELECT count(*) FROM feed_follows WHERE followee_id=a.profile_id),
    post_count=(SELECT count(*) FROM feed_posts WHERE author_id=a.profile_id),
    heat_score=(SELECT coalesce(sum(5*heated + reply_count + quote_count + repost_count + like_count), 0)
      FROM feed_posts WHERE author_id=a.profile_id)`);
  return removed;
}

export type TeamPostKeyRecord = {
  teamId: string;
  sourceKey: string;
  authority: FeedPost["authority"];
};

export function liveTeamPostKeysSince(db: EvidenceDb, afterSeq = 0): { maxSeq: number; records: TeamPostKeyRecord[] } {
  let maxSeq = afterSeq;
  const records: TeamPostKeyRecord[] = [];
  for (const row of db.all<{ seq: number; post_id: string; authority: FeedPost["authority"]; sealed: string }>(
    "SELECT seq, post_id, authority, sealed FROM feed_posts WHERE seq > ? AND source_key_hash IS NOT NULL ORDER BY seq",
    afterSeq,
  )) {
    if (row.seq > maxSeq) maxSeq = row.seq;
    const post = db.open<Post>("feed_posts", row.post_id, row.sealed);
    if (!post.sourceKey || post.decision || post.linkedEntity?.kind !== "team") continue;
    if (post.sourceKey.startsWith("compose:") || post.sourceKey.startsWith("burst:") || post.sourceKey.startsWith("update:")) continue;
    records.push({ teamId: post.linkedEntity.id, sourceKey: post.sourceKey, authority: row.authority });
  }
  return { maxSeq, records };
}

export function teamEntryKeyTeams(db: EvidenceDb): string[] {
  return db.all<{ meta_key: string }>(
    "SELECT meta_key FROM feed_meta WHERE meta_key LIKE 'team-entry-keys:%'",
  ).map(row => row.meta_key.slice("team-entry-keys:".length));
}

export function readPostSourceInfo(
  db: EvidenceDb,
  id: string,
): Pick<FeedPost, "sourceKey" | "linkedEntity" | "authority"> | undefined {
  const row = db.get<{ authority: FeedPost["authority"]; sealed: string }>(
    "SELECT authority, sealed FROM feed_posts WHERE post_id=?",
    id,
  );
  if (!row) return undefined;
  const data = db.open<Post>("feed_posts", id, row.sealed);
  return { sourceKey: data.sourceKey, linkedEntity: data.linkedEntity, authority: row.authority };
}

export function removeFeedPostsBySourceKeys(tx: EvidenceTx, sourceKeyHashes: ReadonlySet<string>): Set<string> {
  if (!sourceKeyHashes.size) return new Set();
  const removed = new Set<string>();
  const references = new Set<string>();
  const roots = new Map<string, string>();
  for (const row of tx.all<PostRow & { source_key_hash: string | null }>(
    "SELECT post_id, author_id, parent_id, root_id, quote_post_id, kind, source_key_hash, sealed FROM feed_posts ORDER BY seq",
  )) {
    const data = tx.open<Post>("feed_posts", row.post_id, row.sealed);
    const derivedUpdate = Boolean(data.sourceKey?.startsWith("update:") && removed.has(data.sourceKey.slice("update:".length)));
    const matched = (row.source_key_hash !== null && sourceKeyHashes.has(row.source_key_hash)) || derivedUpdate;
    const parent = row.parent_id && !removed.has(row.parent_id) ? row.parent_id : null;
    const quote = row.quote_post_id && !removed.has(row.quote_post_id) ? row.quote_post_id : null;
    const root = parent ? roots.get(parent) ?? row.root_id : row.post_id;
    const cascaded = parent !== row.parent_id || quote !== row.quote_post_id;
    if (matched) {
      references.add(row.post_id);
      removed.add(row.post_id);
      continue;
    }
    if (cascaded) {
      references.add(row.post_id);
      if (row.author_id !== OWNER || data.decision || (data.sourceKey && !data.sourceKey.startsWith("compose:"))) {
        removed.add(row.post_id);
        continue;
      }
      roots.set(row.post_id, root);
      const kind = quote ? "quote" : parent ? "reply" : "post";
      tx.run("UPDATE feed_posts SET parent_id=?, root_id=?, quote_post_id=?, kind=?, sealed=? WHERE post_id=?",
        parent, root, quote, kind, tx.seal("feed_posts", row.post_id, data), row.post_id);
      continue;
    }
    roots.set(row.post_id, root);
    if (row.root_id !== root) {
      tx.run("UPDATE feed_posts SET root_id=? WHERE post_id=?", root, row.post_id);
    }
  }
  return finalizeRemovedPosts(tx, removed, new Set(), references) ?? new Set();
}

export function removeFeedMaterial(tx: EvidenceTx, deletion: Deletion): Set<string> | undefined {
  const goal = "run" in deletion && deletion.run.startsWith(feedGoalKey("")) ? deletion.run.slice(feedGoalKey("").length) : undefined;
  const matches = (kind: string, id: string) => "run" in deletion
    ? goal ? kind === "goal" && id === goal : kind !== "session" && kind !== "project" && id === deletion.run
    : kind === "session" && deletion.sessions.has(id);
  const affected = (link?: FeedLinkedEntity) => link && matches(link.kind, link.id);
  const actors = new Set<string>();
  const removed = new Set<string>();
  const references = new Set("run" in deletion ? [goal ?? deletion.run] : deletion.sessions);
  for (const row of profiles(tx)) {
    const profile = tx.open<Profile>("feed_profiles", row.profile_id, row.sealed);
    if (affected(profile.linkedEntity)) {
      actors.add(row.profile_id);
      references.add(row.profile_id);
    } else if (affected(profile.controlTarget)) {
      const { controlTarget, ...kept } = profile;
      tx.run("UPDATE feed_profiles SET sealed=? WHERE profile_id=?", tx.seal("feed_profiles", row.profile_id, kept), row.profile_id);
    }
  }

  const roots = new Map<string, string>();
  for (const row of tx.all<PostRow>(
    "SELECT post_id, author_id, parent_id, root_id, quote_post_id, kind, sealed FROM feed_posts ORDER BY seq")) {
    const data = tx.open<Post>("feed_posts", row.post_id, row.sealed);
    const parent = row.parent_id && !removed.has(row.parent_id) ? row.parent_id : null;
    const quote = row.quote_post_id && !removed.has(row.quote_post_id) ? row.quote_post_id : null;
    const root = parent ? roots.get(parent) ?? row.root_id : row.post_id;
    const linked = affected(data.linkedEntity);
    const related = linked || actors.has(row.author_id) || parent !== row.parent_id || quote !== row.quote_post_id ||
      (data.decision && matches(data.decision.kind, data.decision.targetId));
    if (related) {
      references.add(row.post_id);
      if (data.decision) references.add(data.decision.targetId);
      if (row.author_id !== OWNER || data.decision || (data.sourceKey && !data.sourceKey.startsWith("compose:"))) {
        removed.add(row.post_id);
        continue;
      }
    }
    if (!related && row.root_id === root) continue;
    roots.set(row.post_id, root);
    const kind = quote ? "quote" : parent ? "reply" : "post";
    if (linked) delete data.linkedEntity;
    tx.run("UPDATE feed_posts SET parent_id=?, root_id=?, quote_post_id=?, kind=?, sealed=? WHERE post_id=?",
      parent, root, quote, related ? kind : row.kind, tx.seal("feed_posts", row.post_id, data), row.post_id);
  }

  if ("run" in deletion && !goal) {
    tx.run("DELETE FROM feed_meta WHERE meta_key=?", `team-entry-keys:${deletion.run}`);
  }
  return finalizeRemovedPosts(tx, removed, actors, references);
}
