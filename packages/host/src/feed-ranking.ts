import type { FeedPost, FeedProfile } from "@infinite/attention/feed";

export interface FeedCandidate extends Pick<FeedPost, "seq" | "authorId" | "rootId" | "authority" | "createdAt" | "priorityBoost">,
  Pick<FeedProfile, "origin" | "followedByOwner"> {
  replies: number;
  quotes: number;
  likes: number;
  reposts: number;
  affinity: number;
  conversation: boolean;
}

const authorityWeight: Record<FeedPost["authority"], number> = {
  "host-receipt": 32,
  "evaluator-assessment": 26,
  "agent-claim": 24,
  "owner-direction": 20,
  "swarm-debate": 8,
};

function relevance(post: FeedCandidate, nowMs: number): number {
  const ageHours = Math.max(0, nowMs - Date.parse(post.createdAt)) / 3_600_000;
  const activity = post.likes + post.reposts + 2 * (post.replies + post.quotes);
  const engagement = Math.min(post.authority === "swarm-debate" ? 2 : 4, Math.log2(1 + activity));
  const affinity = Math.min(16, 8 * Math.log2(1 + post.affinity));
  const owner = (post.followedByOwner ? 6 : 0) + affinity + Math.min(12, 6 * post.priorityBoost)
    + (post.conversation && post.origin !== "owner" ? 12 : 0);
  return (authorityWeight[post.authority] + owner + engagement) / (1 + ageHours);
}

type Scored = { post: FeedCandidate; score: number };

function strongestFirst(a: Scored, b: Scored, boost = 1): number {
  return b.score - a.score * boost || b.post.seq - a.post.seq;
}

export function rankForYou(candidates: FeedCandidate[], nowMs: number): FeedCandidate[] {
  const ranked = candidates.map(post => ({ post, score: relevance(post, nowMs) })).sort(strongestFirst);
  const authors = new Map<string, number>();
  const threads = new Map<string, number>();
  const known: Scored[] = [];
  const discovery: Scored[] = [];
  for (const { post, score } of ranked) {
    const authorCount = authors.get(post.authorId) ?? 0;
    const threadCount = threads.get(post.rootId) ?? 0;
    authors.set(post.authorId, authorCount + 1);
    threads.set(post.rootId, threadCount + 1);
    const familiar = post.origin === "owner" || post.followedByOwner || post.affinity > 0 || post.conversation;
    const pool = familiar ? known : discovery;
    pool.push({ post, score: score / (1 + 2 * authorCount + 3 * threadCount) });
  }

  known.sort(strongestFirst);
  discovery.sort(strongestFirst);
  const result: FeedCandidate[] = [];
  let consecutiveKnown = 0;
  let i = 0;
  let j = 0;
  while (i < known.length || j < discovery.length) {
    const bonus = consecutiveKnown >= 3 ? 2 : 1;
    if (i === known.length || (j < discovery.length && strongestFirst(discovery[j], known[i], bonus) < 0)) {
      result.push(discovery[j++].post);
      consecutiveKnown = 0;
    } else {
      result.push(known[i++].post);
      consecutiveKnown++;
    }
  }
  return result;
}
