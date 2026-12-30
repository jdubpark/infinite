export type TeamBriefStatus = {
  state?: string;
  error?: string;
  summary?: {
    engine?: string;
    text?: string;
    at?: string;
    repository?: {
      generatedAt?: string;
      brief?: {
        summary?: string;
        architecture?: { text?: string }[];
        review?: { priority?: string; area?: string; why?: string; question?: string }[];
        changes?: { text?: string }[];
        checks?: { text?: string }[];
        guidance?: { basis?: string; text?: string }[];
        unknowns?: string[];
      };
    };
  };
};
export type TeamBriefMember = { memberId: string; sessionId?: string; role: string; revision: number; title: string; status: string };
type Team<Member> = { readonly revision?: number; readonly members?: readonly Member[] };
type Row = { readonly sessionId: string; readonly status: TeamBriefStatus };

const TEAM_BRIEF_READS = 6;
const roleRank = ["project-manager", "intent-checker", "scout", "implementer", "integrator", "reviewer", "evaluator", "judge", "delivery"];

export function orderedTeamMembers<Member extends TeamBriefMember>(team: Team<Member> | undefined): Member[] {
  const rank = (member: Member) => {
    const role = roleRank.indexOf(member.role);
    return [
      member.revision === team?.revision ? 0 : 1,
      member.status === "running" || member.status === "waiting" ? 0 : 1,
      role < 0 ? roleRank.length : role,
    ];
  };
  return [...team?.members ?? []].sort((left, right) => {
    const a = rank(left), b = rank(right);
    for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return a[index]! - b[index]!;
    return String(left.title ?? "").localeCompare(String(right.title ?? "")) || left.memberId.localeCompare(right.memberId);
  });
}

export function teamBriefMembers<Member extends TeamBriefMember>(team: Team<Member> | undefined): Member[] {
  const ordered = orderedTeamMembers(team).filter(member => member.sessionId);
  const current = ordered.filter(member => member.revision === team?.revision);
  const eligible = current.length ? current : ordered, coordinator = eligible.find(member => member.role === "project-manager");
  return (coordinator ? [coordinator, ...eligible.filter(member => member !== coordinator)] : eligible).slice(0, TEAM_BRIEF_READS);
}

export function summaryMember<Member extends TeamBriefMember>(team: Team<Member> | undefined): Member | undefined {
  const ordered = orderedTeamMembers(team), current = ordered.filter(member => member.revision === team?.revision);
  return current.find(member => member.role === "project-manager") ?? current[0] ?? ordered[0];
}

export function briefText(status: TeamBriefStatus | undefined): string {
  return String(status?.summary?.repository?.brief?.summary || status?.summary?.text || "").trim();
}

export function briefWrittenAt(status: TeamBriefStatus | undefined): string {
  return status?.summary?.repository?.generatedAt || status?.summary?.at || "";
}

export function chooseTeamBrief<Status extends Row>(rows: readonly Status[], coordinatorSessionId?: string): Status | undefined {
  const written = rows.filter(row => briefText(row.status));
  const coordinator = (row: Status) => row.sessionId === coordinatorSessionId;
  return written.find(coordinator)
    ?? [...written].sort((left, right) => briefWrittenAt(right.status).localeCompare(briefWrittenAt(left.status)))[0]
    ?? rows.find(coordinator) ?? rows[0];
}
