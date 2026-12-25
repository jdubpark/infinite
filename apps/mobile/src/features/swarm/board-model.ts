import type { AgentState } from "@infinite/attention/swarm";
import type { TeamEntryHead, TeamEntryPage } from "../../api/client";
import { applyMobileEvidencePage, authorityLabel, createMobileEvidenceFeedState, entryAuthorLabel, formatEntryBodySummary, type MobileEvidenceFeedState } from "../teams/inspector-model";
import { shortDate, TASK_LABELS, type TeamMember, type TeamTask } from "../teams/model";
import type { Fact, FurOrder, Monkey } from "./model";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export type TaskTone = "integrated" | "active" | "idle" | "waiting" | "blocked";
export type BoardTask = { key: string; title: string; status: string; tone: TaskTone; owner?: { name: string; fur?: number; status?: string; state?: AgentState } };

const TASK_TONE: Record<TeamTask["status"], TaskTone> = { pending: "idle", running: "active", waiting: "waiting", integrated: "integrated", blocked: "blocked" };

export function boardTasks(
  team: { tasks: readonly Pick<TeamTask, "id" | "title" | "status" | "memberId">[]; members: readonly Pick<TeamMember, "memberId" | "title">[] },
  monkeys: readonly Monkey[], order: FurOrder,
): BoardTask[] {
  return team.tasks.map(task => {
    const monkey = task.memberId ? monkeys.find(item => item.agent.id === task.memberId) : undefined;
    const member = task.memberId ? team.members.find(item => item.memberId === task.memberId) : undefined;
    const owner = monkey ? { name: monkey.name, fur: monkey.fur, status: monkey.status, state: monkey.agent.state }
      : member ? { name: member.title, fur: order.get(member.memberId) } : undefined;
    return { key: task.id, title: task.title, status: TASK_LABELS[task.status], tone: TASK_TONE[task.status], owner };
  });
}

export function taskProgress(tasks: readonly Pick<TeamTask, "status">[]): string {
  return `${tasks.filter(task => task.status === "integrated").length} of ${plural(tasks.length, "task")} integrated`;
}

export function rosterLine(monkeys: readonly Monkey[], trunk?: string): string {
  const waiting = monkeys.filter(monkey => monkey.agent.state === "waiting" || monkey.agent.state === "queued").length;
  return [`${plural(monkeys.length, "member")}, ${waiting} waiting`, trunk ? `on the trunk ${trunk}` : ""].filter(Boolean).join(" · ");
}

export const POSTS_PAGE = 100;
export const POSTS_SWEEP_MS = 30_000;
const POSTS_PAGES = 5;

export type PostFeed = MobileEvidenceFeedState;
export const emptyPosts = createMobileEvidenceFeedState;

export async function readPosts(feed: PostFeed, read: (since: number) => Promise<TeamEntryPage>, now: number, force = false): Promise<PostFeed> {
  let state = feed, since = feed.cursor;
  for (let page = 0; page < POSTS_PAGES; page += 1) {
    const result = await read(since);
    state = applyMobileEvidencePage(state, result, { mode: "incremental" });
    if (!result.more || result.cursor <= since) break;
    since = result.cursor;
  }
  const sweptAt = state.lastRevalidatedAtMs;
  if (sweptAt === undefined) return state.entries.length ? { ...state, lastRevalidatedAtMs: now } : state;
  if (!force && state.revalidateCursor === 0 && now - sweptAt < POSTS_SWEEP_MS) return state;
  const upper = state.cursor;
  let from = force ? 0 : state.revalidateCursor, complete = false;
  for (let page = 0; page < POSTS_PAGES && !complete; page += 1) {
    const result = await read(from);
    state = applyMobileEvidencePage(state, result, { mode: "revalidate" });
    complete = !result.more || result.cursor <= from || result.cursor >= upper;
    from = complete ? 0 : result.cursor;
  }
  return { ...state, revalidateCursor: from, lastRevalidatedAtMs: complete ? now : sweptAt };
}

export type BoardPost = { key: string; seq: number; time: string; author: string; fur?: number; kind: string; authority: string; summary: string; state: TeamEntryHead["state"] };

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function boardPosts(
  entries: readonly TeamEntryHead[], members: readonly Pick<TeamMember, "memberId" | "title">[], order: FurOrder,
  formatTime: (iso: string) => string = shortDate,
): BoardPost[] {
  return [...entries].sort((a, b) => a.seq - b.seq).map(entry => {
    const member = entry.authorMemberId ? members.find(item => item.memberId === entry.authorMemberId) : undefined;
    return {
      key: entry.entryId, seq: entry.seq, time: formatTime(entry.at),
      author: member?.title.trim() || capital(entryAuthorLabel(entry.author, entry.authorRole)),
      fur: member ? order.get(member.memberId) : undefined,
      kind: entry.kind, authority: authorityLabel(entry.authority), summary: entry.summary, state: entry.state,
    };
  });
}

export function latestPosts(posts: readonly BoardPost[], limit: number): { shown: BoardPost[]; earlier: number } {
  const shown = posts.slice(-Math.max(1, limit));
  return { shown, earlier: posts.length - shown.length };
}

const OUTPUT_LIMIT = 4000;

export type BoardMessage = { heading: string; facts: Fact[]; output?: string };

export function boardMessage(post: BoardPost, body: unknown): BoardMessage {
  const formatted = formatEntryBodySummary(body);
  const facts: Fact[] = [
    { label: "Summary", value: formatted.summary ?? post.summary },
    { label: "Question", value: formatted.question ?? "" },
    { label: "Answer", value: formatted.answer ?? "" },
    { label: "Verdict", value: formatted.verdict ?? "" },
    ...formatted.facts,
  ].filter(fact => fact.value);
  const output = formatted.output?.trim();
  return {
    heading: [post.author, post.kind, post.time, post.authority, post.state === "active" ? "" : post.state].filter(Boolean).join(" · "),
    facts,
    output: output ? output.length > OUTPUT_LIMIT ? `${output.slice(0, OUTPUT_LIMIT)}\n… output cut at ${OUTPUT_LIMIT} characters` : output : undefined,
  };
}
