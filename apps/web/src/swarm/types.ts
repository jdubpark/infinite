import type { SwarmModel } from "@infinite/attention/swarm";

export type Selection = { kind: "agent"; id: string } | { kind: "unit"; id: string } | { kind: "area"; id: string } | null;

export interface ActivityStore {
  record(agents: { id: string; lastActivityAt?: string }[], now: number): void;
  buckets(id: string, now: number): number[];
}

export interface ViewProps {
  model: SwarmModel;
  selection: Selection;
  onSelect(selection: Selection): void;
  openSession(sessionId: string): void;
  openTeam(teamId: string): void;
  openMission(missionId: string): void;
  activity: ActivityStore;
  now: number;
}

export type CodeMap =
  | { state: "ready"; lane: string; head: string; builtAt: string;
      areas: { id: string; files: number; symbols: number }[];
      links: { source: string; target: string; weight: number }[];
      truncated: { areas: boolean; links: boolean } }
  | { state: "disabled" }
  | { state: "unavailable"; reason: "none-built" | "too-large" };
export type FileTouch = { path: string; reads: number; edits: number; lastAt: string };
export type SessionTouches = { sessionId: string; observable: boolean; complete: boolean; graphQueries: number; files: FileTouch[]; truncated: boolean };
export type TeamTouches = { teamId: string; revision: number; members: (SessionTouches & { memberId: string })[] };
