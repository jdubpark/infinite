export type SearchRecord = {
  id: string;
  mode: "measure" | "live";
  state: "admitting" | "armed" | "wide" | "resolved" | "exhausted" | "abandoned" | "measured";
  decisionKey: string;
  revision?: number;
  contestants: { memberId: string; profileId: string; resultAt?: string; gate?: { result: "pass" | "fail-scope" | "fail-empty" | "fail-check" }; left?: string }[];
  winner?: string;
  endReason?: string;
};
type Task = { id: string; title: string };
type Profile = { id?: string; label: string };
type Member = { memberId: string; revision: number; status: string; modelProfile?: Profile };
export type SearchedRun = {
  revision: number;
  searches?: readonly SearchRecord[];
  tasks?: readonly Task[];
  continuations?: readonly { revision: number; tasks: readonly Task[] }[];
  members?: readonly Member[];
  lineup?: { implementers?: readonly Profile[]; escalations?: readonly Profile[]; fallbacks?: readonly Profile[] };
};
export const MEMBER_LABELS: Record<string, string> = { queued: "Queued", running: "Working", waiting: "Waiting", reported: "Reported", stopped: "Stopped", unavailable: "Unreachable" };
export type SearchAttempts = { id: string; title: string; state: string; attempts: string[] };

const GATES: Record<NonNullable<SearchRecord["contestants"][number]["gate"]>["result"], string> = {
  pass: "check passed", "fail-check": "check failed", "fail-scope": "changed files outside its scope", "fail-empty": "made no change",
};
const REASONS: Record<string, string> = {
  "base-pass": "the check already passed on the base commit",
  "base-timeout": "the check timed out on the base commit",
  "base-setup": "the check could not start on the base commit",
  "base-yielded": "the base check gave way to other work",
  "no-challenger": "no other profile could start",
  "prep-failed": "could not start",
  hold: "time ran out",
  wait: "time ran out",
  window: "time ran out",
  host: "ended by the host",
};
const words = (reason: string) => REASONS[reason] ?? reason.replaceAll("-", " ");
const reasonText = (reason: string) => reason.startsWith("champion-") ? `the first attempt left the search (${words(reason.slice("champion-".length))})` : words(reason);
export const isOpenSearch = (search: Pick<SearchRecord, "state">) => search.state === "admitting" || search.state === "armed" || search.state === "wide";

function stateText(search: SearchRecord): string {
  const because = search.endReason ? `: ${reasonText(search.endReason)}` : "";
  switch (search.state) {
    case "resolved": return `Attempt ${search.contestants.findIndex(item => item.memberId === search.winner) + 1} won`;
    case "exhausted": return `No attempt won${because}`;
    case "abandoned": return `Ended early${because}`;
    case "measured": return "Measured only";
    default: return search.mode === "measure" ? "Measuring" : search.state === "admitting" ? "Checking the base commit" : "In progress";
  }
}

function attemptText(search: SearchRecord, attempt: SearchRecord["contestants"][number], member: Member | undefined): string {
  if (attempt.gate) return `${GATES[attempt.gate.result]}${attempt.memberId === search.winner ? ", winner" : ""}`;
  if (attempt.left) return `left the search: ${words(attempt.left)}`;
  if (!isOpenSearch(search)) return "not checked";
  if (attempt.resultAt) return "waiting for its check";
  return member ? (MEMBER_LABELS[member.status] ?? member.status).toLowerCase() : "state unknown";
}

function taskTitle(run: SearchedRun, search: SearchRecord): string {
  const revision = search.revision ?? run.members?.find(member => member.memberId === search.contestants[0]?.memberId)?.revision;
  if (revision === undefined) return search.decisionKey;
  const current = revision === run.revision;
  const tasks = current ? run.tasks : run.continuations?.find(item => item.revision === revision)?.tasks;
  const title = tasks?.find(task => task.id === search.decisionKey)?.title;
  return current && title ? title : `${title ?? search.decisionKey} · revision ${revision}`;
}

export function searchAttempts(run: SearchedRun): SearchAttempts[] {
  const { members = [], lineup } = run;
  const profiles = [...members.flatMap(member => member.modelProfile ?? []), ...(lineup?.implementers ?? []), ...(lineup?.escalations ?? []), ...(lineup?.fallbacks ?? [])];
  return (run.searches ?? []).map(search => ({
    id: search.id,
    title: taskTitle(run, search),
    state: stateText(search),
    attempts: search.contestants.map((attempt, index) => {
      const profile = profiles.find(item => item.id === attempt.profileId)?.label ?? attempt.profileId;
      const member = members.find(item => item.memberId === attempt.memberId);
      return `Attempt ${index + 1} · ${profile} · ${attemptText(search, attempt, member)}`;
    }),
  }));
}
