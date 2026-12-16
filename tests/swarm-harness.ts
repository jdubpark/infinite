import { swarmScreen, type SwarmHandoff, type SwarmRuntime } from "../packages/host/src/swarm-cli.js";
import type { BoardEntry, SwarmAnswerable, SwarmTeamRecord } from "../packages/host/src/swarm-view.js";
import type { SwarmFixture } from "./fixtures/web-swarm-data";

export const NOW = Date.parse("2026-11-13T14:00:00.000Z");
export const HOME_KEYS = "↑↓ select · enter open · q quit";
export const HOME_ANSWER_KEYS = "↑↓ select · enter open · a answer · q quit";
export const BOARD_KEYS = "↑↓ post · ←→ member · l member log · esc back · q quit";
export const BOARD_ANSWER_KEYS = "↑↓ post · ←→ member · a answer · l member log · esc back · q quit";
export const LEAVE_SCREEN = "\x1b[?25h\x1b[?1049l\x1b[?2004l";
export const STALE = "This decision was answered or changed elsewhere.";
export const SENT_WARNING = "The answer for fix-login was sent but not confirmed. Check the decision before answering again.\n";
export const QUESTION = "Ship the cookie fix?";
export const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
export const teamOf = (fixture: SwarmFixture, title: string) => fixture.teams.find(team => team.title === title) as SwarmTeamRecord;
export const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function branched(fixture: SwarmFixture): SwarmFixture {
  for (const team of fixture.teams) Object.assign(team, { branch: `infinite/${team.title}`, objective: `Ship ${team.title} behind a flag.`, delivery: { baseBranch: "main" } });
  return fixture;
}

export function withoutPrompt(fixture: SwarmFixture): SwarmFixture {
  const asking = teamOf(fixture, "search-index").members[2]!;
  const session = fixture.sessions.find(item => item.id === asking.sessionId)!;
  session.attention = { ...session.attention!, state: "working", prompt: undefined };
  return fixture;
}

export function queueOf(fixture: SwarmFixture): SwarmAnswerable[] {
  return [
    ...fixture.teams.filter(team => !team.missionId).flatMap(team => team.decisions.filter(item => !item.answer && item.revision === team.revision).map(item => (
      { kind: "team", origin: { id: team.id }, revision: team.revision, decision: { id: item.id, question: QUESTION, options: ["Ship", "Hold"] } }))),
    ...fixture.missions.flatMap(mission => mission.decisions.filter(item => !item.answer).map(item => (
      { kind: "mission", origin: { id: mission.id }, revision: 4, decision: { id: item.id, question: "Proceed with the migration?", options: ["Proceed", "Wait"] } }))),
  ];
}

export function entriesOf(team: SwarmTeamRecord): (BoardEntry & { authority: string; revision: number })[] {
  const shared = { revision: 1, state: "active" as const };
  return [
    { ...shared, entryId: "entry-1", seq: 1, at: at(-1), kind: "direction", author: "member", authority: "claim", authorMemberId: team.members[0]!.memberId, summary: "Split the work into index and planner." },
    { ...shared, entryId: "entry-2", seq: 2, at: at(-0.5), kind: "finding", author: "member", authority: "claim", authorMemberId: team.members[1]!.memberId, summary: "Search is called from 14 sites." },
    { ...shared, entryId: "entry-3", seq: 3, at: at(-0.1), kind: "check", author: "host", authority: "receipt", summary: "npm test passed on revision 1." },
  ];
}

export function override(target: object, key: string, value: unknown): () => void {
  const saved = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  return () => {
    if (saved) Object.defineProperty(target, key, saved);
    else delete (target as Record<string, unknown>)[key];
  };
}

export function withTerminal(tty: boolean): () => void {
  const { stdin, stdout } = process;
  const restorers = [
    override(stdout, "isTTY", tty), override(stdout, "columns", 120), override(stdout, "rows", 80), override(stdin, "isTTY", tty),
    override(stdin, "setRawMode", () => stdin), override(stdin, "setEncoding", () => stdin), override(stdin, "resume", () => stdin), override(stdin, "pause", () => stdin),
  ];
  return () => { for (const restore of restorers.reverse()) restore(); };
}

export async function waitUntil(check: () => boolean, description: string, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

export function hostReply(fixture: SwarmFixture, path: string, entries = entriesOf): unknown {
  if (path === "/me") return { role: "owner" };
  if (path === "/sessions") return { sessions: fixture.sessions };
  if (path === "/teams?view=list") return { teams: fixture.teams };
  if (path === "/missions") return { missions: fixture.missions };
  if (path === "/decision-queue") return { decisions: queueOf(fixture) };
  if (path === "/goals") return { goals: [{ id: "goal-finite", title: "one finite goal", status: "running", cycles: [] }] };
  if (path === "/routines") return { routines: [] };
  if (path === "/machine/resources") return { cpu: { usagePercent: 12 } };
  const mission = fixture.missions.find(item => path === `/missions/${item.id}`);
  if (mission) return { ...mission, revision: 4 };
  const [, teamId, rest] = /^\/teams\/([^/?]+)(.*)$/.exec(path) ?? [];
  const team = fixture.teams.find(item => item.id === teamId) as SwarmTeamRecord | undefined;
  if (team && rest === "") return team;
  if (team && rest?.startsWith("/entries?")) {
    const since = Number(new URLSearchParams(rest.slice(9)).get("since") ?? 0);
    return { entries: entries(team).filter(entry => entry.seq > since), cursor: 3, more: false };
  }
  const head = team && entries(team).find(entry => rest === `/entries/${entry.entryId}`);
  if (head) return { head, body: { status: "passed", exitCode: 0, summary: `Body of ${head.entryId}.` } };
  throw new Error(`Unexpected path: ${path}`);
}

export function hostApi(fixture: SwarmFixture, route: (path: string, body: unknown) => unknown = () => undefined) {
  branched(fixture);
  const paths: string[] = [];
  const signals = new Map<string, AbortSignal | undefined>();
  const json = async (path: string, body?: unknown, signal?: AbortSignal) => {
    paths.push(path);
    signals.set(path, signal);
    const custom = await route(path, body);
    return custom !== undefined ? custom : hostReply(fixture, path);
  };
  return { api: { json } as never, paths, signals };
}

export type Screen = { raw: string[]; latest: () => string; press: (keys: string) => void; screen: Promise<SwarmHandoff | undefined> };
export async function withScreen(api: never, runtime: SwarmRuntime, run: (io: Screen) => Promise<void>): Promise<void> {
  const raw: string[] = [], frames: string[] = [];
  const press = (keys: string) => { process.stdin.emit("data", keys); };
  const restore = withTerminal(true);
  const screen = swarmScreen(api, {}, { pollIntervalMs: 15, ...runtime, write: chunk => { raw.push(chunk); if (strip(chunk)) frames.push(strip(chunk)); } });
  screen.catch(() => {});
  try {
    await run({ raw, latest: () => frames.at(-1) ?? "", press, screen });
  } finally {
    press("\x03");
    await screen.catch(() => {});
    restore();
  }
}
