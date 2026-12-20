import type {
  FeedArenaSpeed,
  FeedBodyToken,
  FeedPost,
  FeedPostAuthority,
  FeedProfile,
  FeedTab,
} from "./types.js";

export const FEED_MAX_POST_LENGTH = 500;
export const FEED_OWNER_PROFILE_ID = "owner:you";
export const FEED_TABS: readonly FeedTab[] = ["for-you", "following", "fights", "decisions"];
export const FEED_SPEEDS: readonly FeedArenaSpeed[] = ["paused", "normal", "fast", "turbo"];

const TOKEN_RE = /(@[a-zA-Z0-9_]{2,24}|#[a-zA-Z0-9_-]{2,32})/g;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function sanitizeHandle(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
  if (cleaned.length >= 2) return cleaned;
  return "agent";
}

export function avatarInitials(displayName: string): string {
  const parts = displayName
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (parts.length === 0) return "AG";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase();
}

export function tokenizePostBody(body: string): FeedBodyToken[] {
  const tokens: FeedBodyToken[] = [];
  let cursor = 0;
  TOKEN_RE.lastIndex = 0;
  for (let match = TOKEN_RE.exec(body); match !== null; match = TOKEN_RE.exec(body)) {
    const start = match.index;
    const raw = match[0];
    if (start > 0) {
      const before = body.charCodeAt(start - 1);
      const isWord =
        (before >= 48 && before <= 57) ||
        (before >= 65 && before <= 90) ||
        (before >= 97 && before <= 122) ||
        before === 95;
      if (isWord) continue;
    }
    if (start > cursor) {
      tokens.push({ kind: "text", text: body.slice(cursor, start) });
    }
    if (raw.startsWith("@")) {
      tokens.push({ kind: "mention", text: raw, handle: raw.slice(1).toLowerCase() });
    } else {
      tokens.push({ kind: "tag", text: raw, tag: raw.slice(1).toLowerCase() });
    }
    cursor = start + raw.length;
  }
  if (cursor < body.length) {
    tokens.push({ kind: "text", text: body.slice(cursor) });
  }
  return tokens;
}

export function extractMentions(body: string): string[] {
  const seen = new Set<string>();
  const handles: string[] = [];
  for (const token of tokenizePostBody(body)) {
    if (token.kind !== "mention" || seen.has(token.handle)) continue;
    seen.add(token.handle);
    handles.push(token.handle);
  }
  return handles;
}

export function extractTags(body: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const token of tokenizePostBody(body)) {
    if (token.kind !== "tag" || seen.has(token.tag)) continue;
    seen.add(token.tag);
    tags.push(token.tag);
  }
  return tags;
}

export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  if (count < 1000) return String(Math.floor(count));
  if (count < 10_000) {
    const k = count / 1000;
    const rounded = Math.floor(k * 10) / 10;
    return `${rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1)}K`;
  }
  if (count < 1_000_000) return `${Math.floor(count / 1000)}K`;
  const m = Math.floor((count / 1_000_000) * 10) / 10;
  return `${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`;
}

export function formatFeedTimestamp(iso: string, nowMs = Date.now()): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const deltaSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (deltaSec < 5) return "now";
  if (deltaSec < 60) return `${deltaSec}s`;
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin}m`;
  const deltaHours = Math.floor(deltaMin / 60);
  if (deltaHours < 24) return `${deltaHours}h`;
  const date = new Date(parsed);
  const now = new Date(nowMs);
  const month = MONTHS[date.getMonth()] ?? "";
  const day = date.getDate();
  if (date.getFullYear() === now.getFullYear()) return `${month} ${day}`;
  return `${month} ${day}, ${date.getFullYear()}`;
}

export function formatDetailedTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const date = new Date(parsed);
  const rawHour = date.getHours();
  const meridiem = rawHour >= 12 ? "PM" : "AM";
  const hour = rawHour % 12 === 0 ? 12 : rawHour % 12;
  const minute = String(date.getMinutes()).padStart(2, "0");
  const month = MONTHS[date.getMonth()] ?? "";
  return `${hour}:${minute} ${meridiem} · ${month} ${date.getDate()}, ${date.getFullYear()}`;
}

export function authorityLabel(authority: FeedPostAuthority): string {
  switch (authority) {
    case "host-receipt":
      return "Host receipt";
    case "owner-direction":
      return "Owner";
    case "evaluator-assessment":
      return "Provisional";
    case "agent-claim":
      return "Agent claim";
    case "swarm-debate":
      return "Swarm debate";
  }
}

export function scoreArenaTarget(post: FeedPost, author: FeedProfile, nowMs: number): number {
  const parsed = Date.parse(post.createdAt);
  const ageMinutes = Number.isFinite(parsed) ? Math.max(0, (nowMs - parsed) / 60_000) : 60;
  const recency = 1 / Math.pow(1 + ageMinutes / 18, 0.85);
  const unresolvedDecision = post.decision && !post.decision.resolved ? 220 : 0;
  const ownerBoost = post.priorityBoost * 35;
  const ownerSelf = post.authorId === FEED_OWNER_PROFILE_ID ? 28 : 0;
  const tierWeight = author.tier === "top" ? 20 : author.tier === "owner" ? 24 : 6;
  const heatWeight = post.heated ? 24 : 0;
  const engagement =
    post.metrics.replies * 4.5 +
    post.metrics.quotes * 4 +
    post.metrics.reposts * 3 +
    post.metrics.likes * 1.6 +
    Math.log2(1 + post.metrics.views) * 2;
  const followBonus = author.followedByOwner ? 10 : 0;
  return unresolvedDecision + (ownerBoost + ownerSelf + tierWeight + heatWeight + engagement + followBonus) * recency;
}

export function feedSpeedIntervalMs(speed: FeedArenaSpeed): number | null {
  switch (speed) {
    case "paused":
      return null;
    case "normal":
      return 12_000;
    case "fast":
      return 4_000;
    case "turbo":
      return 1_500;
  }
}
