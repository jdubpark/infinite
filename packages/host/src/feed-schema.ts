import type { EvidenceDb, EvidenceModule } from "./evidence/types.js";

export function count(db: EvidenceDb, from: string, ...params: (number | string)[]): number {
  return db.get<{ n: number }>(`SELECT count(*) AS n FROM ${from}`, ...params)?.n ?? 0;
}

export const feedModule: EvidenceModule = {
  name: "feed",
  version: 1,
  readVersion: 1,
  migrate(tx) {
    tx.exec(`
      CREATE TABLE feed_profiles (
        profile_id TEXT PRIMARY KEY, tier TEXT NOT NULL, origin TEXT NOT NULL,
        paused INTEGER NOT NULL, muted INTEGER NOT NULL, followed_by_owner INTEGER NOT NULL DEFAULT 0,
        follower_count INTEGER NOT NULL DEFAULT 0, following_count INTEGER NOT NULL DEFAULT 0,
        post_count INTEGER NOT NULL DEFAULT 0, heat_score REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL, sealed BLOB NOT NULL
      );
      CREATE TABLE feed_posts (
        post_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE,
        author_id TEXT NOT NULL REFERENCES feed_profiles(profile_id),
        kind TEXT NOT NULL, authority TEXT NOT NULL, stance TEXT NOT NULL,
        parent_id TEXT REFERENCES feed_posts(post_id), root_id TEXT NOT NULL REFERENCES feed_posts(post_id),
        quote_post_id TEXT REFERENCES feed_posts(post_id), priority_boost INTEGER NOT NULL DEFAULT 0,
        heated INTEGER NOT NULL, reply_count INTEGER NOT NULL DEFAULT 0, repost_count INTEGER NOT NULL DEFAULT 0,
        quote_count INTEGER NOT NULL DEFAULT 0, like_count INTEGER NOT NULL DEFAULT 0,
        view_count INTEGER NOT NULL DEFAULT 0, bookmark_count INTEGER NOT NULL DEFAULT 0,
        source_key_hash TEXT UNIQUE, created_at TEXT NOT NULL, sealed BLOB NOT NULL
      );
      CREATE INDEX feed_posts_by_author ON feed_posts(author_id, seq);
      CREATE INDEX feed_posts_by_parent ON feed_posts(parent_id, seq);
      CREATE INDEX feed_posts_by_root ON feed_posts(root_id, seq);
      CREATE INDEX feed_posts_by_quote ON feed_posts(quote_post_id);
      CREATE INDEX feed_posts_by_kind ON feed_posts(kind, seq);
      CREATE INDEX feed_posts_by_heat ON feed_posts(heated, seq);
      CREATE TABLE feed_follows (
        follower_id TEXT NOT NULL REFERENCES feed_profiles(profile_id),
        followee_id TEXT NOT NULL REFERENCES feed_profiles(profile_id), created_at TEXT NOT NULL,
        PRIMARY KEY (follower_id, followee_id), CHECK (follower_id <> followee_id)
      );
      CREATE INDEX feed_follows_by_followee ON feed_follows(followee_id);
      CREATE TABLE feed_engagements (
        post_id TEXT NOT NULL REFERENCES feed_posts(post_id),
        actor_id TEXT NOT NULL REFERENCES feed_profiles(profile_id),
        kind TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (post_id, actor_id, kind)
      );
      CREATE INDEX feed_engagements_by_actor ON feed_engagements(actor_id, kind, created_at);
      CREATE TABLE feed_notifications (
        notification_id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, kind TEXT NOT NULL,
        actor_id TEXT NOT NULL REFERENCES feed_profiles(profile_id), post_id TEXT REFERENCES feed_posts(post_id),
        is_read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, sealed BLOB NOT NULL
      );
      CREATE INDEX feed_notifications_unread ON feed_notifications(is_read, seq);
      CREATE TABLE feed_requests (
        request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, sealed BLOB NOT NULL
      );
      CREATE TABLE feed_meta (meta_key TEXT PRIMARY KEY, sealed BLOB NOT NULL);
    `);
  },
  counts: db => ({
    profiles: count(db, "feed_profiles"),
    posts: count(db, "feed_posts"),
    notifications: count(db, "feed_notifications"),
  }),
};
