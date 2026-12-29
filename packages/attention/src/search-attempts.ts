export type SearchRecord = {
  id: string;
  mode: "measure" | "live";
  state: "admitting" | "armed" | "wide" | "resolved" | "exhausted" | "abandoned" | "measured";
  decisionKey: string;
  contestants: { memberId: string; profileId: string; resultAt?: string; gate?: { result: "pass" | "fail-scope" | "fail-empty" | "fail-check" }; left?: string }[];
  winner?: string;
  endReason?: string;
};
export type SearchedRun = {
  searches?: readonly SearchRecord[];
  tasks?: readonly { id: string; title: string }[];
  members?: readonly { memberId: string; modelProfile?: { label: string } }[];
};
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
const reasonText = (reason: string) => reason.startsWith("champion-") ? `the first attempt stopped (${words(reason.slice("champion-".length))})` : words(reason);
const isOpen = (search: SearchRecord) => search.state === "admitting" || search.state === "armed" || search.state === "wide";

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

function attemptText(search: SearchRecord, attempt: SearchRecord["contestants"][number]): string {
  if (attempt.gate) return `${GATES[attempt.gate.result]}${attempt.memberId === search.winner ? ", winner" : ""}`;
  if (attempt.left) return `stopped: ${words(attempt.left)}`;
  if (!isOpen(search)) return "not checked";
  return attempt.resultAt ? "waiting for its check" : "working";
}

export function searchAttempts(run: SearchedRun): SearchAttempts[] {
  return (run.searches ?? []).map(search => ({
    id: search.id,
    title: run.tasks?.find(task => task.id === search.decisionKey)?.title ?? search.decisionKey,
    state: stateText(search),
    attempts: search.contestants.map((attempt, index) => {
      const profile = run.members?.find(member => member.memberId === attempt.memberId)?.modelProfile?.label ?? attempt.profileId;
      return `Attempt ${index + 1} · ${profile} · ${attemptText(search, attempt)}`;
    }),
  }));
}
