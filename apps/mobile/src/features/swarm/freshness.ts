import type { SwarmMission, SwarmTeam } from "@infinite/attention/swarm";

export type FeedKey = "agents" | "team" | "teams" | "missions" | "goals" | "routines" | "posts";
export type FeedState = "fresh" | "reading" | "stale" | "failed";
export type FeedRead = { online: boolean; stale: boolean; held: boolean };
export type FeedSource = FeedRead & { key: FeedKey; shown: boolean };
export type Feed = { key: FeedKey; state: FeedState };
export type FeedNotes = Partial<Record<FeedKey, string>>;
export type Freshness = { status: "live" | "pending" | "partial" | "offline"; behind: Feed[] };
export type SwarmView = "reading" | "missing" | "last-known" | "current";
export type PayloadTrack = { mark: number; failed: boolean; lifecycle: number };
export type ReadStart = Pick<PayloadTrack, "mark" | "lifecycle">;

export function feedState(read: FeedRead): FeedState {
  if (read.online) return "fresh";
  if (!read.stale) return "reading";
  return read.held ? "stale" : "failed";
}

export function sharedFeed(key: FeedKey, read: Pick<FeedRead, "online" | "stale">, list: readonly unknown[] | null | undefined): FeedSource {
  return { key, shown: list !== null, online: read.online, stale: read.stale, held: Boolean(list) };
}

export function shownFeeds(sources: readonly FeedSource[]): Feed[] {
  return sources.filter(source => source.shown).map(source => ({ key: source.key, state: feedState(source) }));
}

const behindNow = (feed: Feed) => feed.state === "stale" || feed.state === "failed";

export function freshness(primary: Feed, others: readonly Feed[]): Freshness {
  if (behindNow(primary)) return { status: "offline", behind: [] };
  const behind = others.filter(behindNow);
  if (behind.length) return { status: "partial", behind };
  return { status: [primary, ...others].every(feed => feed.state === "fresh") ? "live" : "pending", behind };
}

export function swarmView(required: readonly FeedSource[]): SwarmView {
  const shown = required.filter(source => source.shown);
  if (shown.some(source => feedState(source) === "failed")) return "missing";
  if (shown.some(source => !source.held)) return "reading";
  return shown.some(source => feedState(source) === "stale") ? "last-known" : "current";
}

export const NEW_TRACK: PayloadTrack = { mark: 0, failed: false, lifecycle: 0 };

export function nextLifecycle(track: PayloadTrack): PayloadTrack {
  return { ...track, lifecycle: track.lifecycle + 1 };
}

export function payloadRead(track: PayloadTrack): PayloadTrack {
  return { ...track, mark: track.mark + 1, failed: false };
}

export function readSucceeded(track: PayloadTrack, started: ReadStart): PayloadTrack {
  return started.lifecycle === track.lifecycle ? payloadRead(track) : track;
}

export function readFailed(track: PayloadTrack, started: ReadStart): PayloadTrack {
  return started.lifecycle === track.lifecycle && started.mark === track.mark && !track.failed ? { ...track, failed: true } : track;
}

export function liveRead(stream: Pick<FeedRead, "online" | "stale">, refetchFailed: boolean): Pick<FeedRead, "online" | "stale"> {
  return { online: stream.online && !refetchFailed, stale: stream.stale || (stream.online && refetchFailed) };
}

const SECTION: Record<FeedKey, { name: string; last: string }> = {
  agents: { name: "Agent states", last: "states" },
  team: { name: "Team", last: "team" },
  teams: { name: "Teams", last: "teams" },
  missions: { name: "Missions", last: "grouping" },
  goals: { name: "Goals", last: "goals" },
  routines: { name: "Routines", last: "routines" },
  posts: { name: "Posts", last: "posts" },
};

export function feedNote(feed: Feed): string | undefined {
  const { name, last } = SECTION[feed.key];
  if (feed.state === "stale") return `${name} unavailable. Showing the last known ${last}.`;
  if (feed.state === "failed") return `${name} unavailable.`;
  return undefined;
}

export function feedNotes(behind: readonly Feed[]): FeedNotes {
  const notes: FeedNotes = {};
  for (const feed of behind) {
    const note = feedNote(feed);
    if (note) notes[feed.key] = note;
  }
  return notes;
}

export const PARTIAL_LABEL = "Partly offline";

export function partialLabel(behind: readonly Feed[]): string {
  return `${PARTIAL_LABEL}. Unavailable: ${behind.map(feed => SECTION[feed.key].name.toLowerCase()).join(", ")}.`;
}

const UNREAD_STATUS: SwarmMission["status"] = "cancelled";
const NONE_UNREAD: ReadonlySet<string> = new Set();

export type MissionInput = { missions: SwarmMission[]; unread: ReadonlySet<string> };

export function missionInput(known: SwarmMission[], teams: readonly SwarmTeam[], fresh: boolean): MissionInput {
  if (fresh) return { missions: known, unread: NONE_UNREAD };
  const read = new Set(known.map(mission => mission.id));
  const owned = new Map<string, SwarmTeam[]>();
  for (const team of teams) {
    if (team.missionId === undefined || read.has(team.missionId)) continue;
    owned.set(team.missionId, [...(owned.get(team.missionId) ?? []), team]);
  }
  if (!owned.size) return { missions: known, unread: NONE_UNREAD };
  const unread = [...owned].map(([id, group]): SwarmMission => ({
    id, title: "Mission", status: UNREAD_STATUS,
    createdAt: group.map(team => team.createdAt).sort()[0] ?? "",
    updatedAt: group.map(team => team.updatedAt).sort().reverse()[0] ?? "",
    subtasks: [], decisions: [],
  }));
  return { missions: [...known, ...unread], unread: new Set(owned.keys()) };
}
