import type { EntryDigest } from "./evidence/entry-reads.js";
import { resolveTaskFindingRefs } from "./outcome-findings.js";
import type { TeamContextSnapshot } from "./team-prompts.js";
import type { TeamCommand, TeamMember, TeamRun, TeamScout, TeamTask } from "./team-types.js";
import { memberContextPath, writeTeamContext } from "./team-workspace.js";

function workerEvidence(run: TeamRun, member: TeamMember, snapshot: TeamContextSnapshot) {
  const task = member.role === "implementer" ? snapshot.tasks.find(item => item.id === member.taskId) : undefined;
  if (member.role === "implementer" && !task) return;
  const tasks = new Set(task ? [task.id, ...task.dependsOn] : []);
  const findings = new Set(resolveTaskFindingRefs(run, task?.uses));
  const usesScout = (id?: string) => id !== undefined && (id === member.memberId || findings.has(`${run.id}:${id}`));
  const omitted = {
    memberReports: [] as TeamContextSnapshot["memberReports"],
    tasks: [] as Pick<TeamTask, "id" | "revision" | "summary">[],
    discovery: [] as Pick<TeamScout, "id" | "memberId" | "summary" | "evidence">[],
  };
  const taskRecord = (item: TeamTask) => {
    if (item.summary === undefined || (item.revision === member.revision && tasks.has(item.id))) return item;
    const { summary, ...record } = item;
    omitted.tasks.push({ id: item.id, revision: item.revision, summary });
    return record;
  };
  const discovery = snapshot.discovery;
  const view = {
    tasks: snapshot.tasks.map(taskRecord),
    continuations: snapshot.continuations.map(item => ({ ...item, tasks: item.tasks.map(taskRecord) })),
    memberReports: snapshot.memberReports.filter(item => {
      if (item.taskId === undefined || (item.role === "scout" ? usesScout(item.memberId)
        : item.revision === member.revision && tasks.has(item.taskId))) return true;
      omitted.memberReports.push(item);
      return false;
    }),
    discovery: discovery && { ...discovery, tasks: discovery.tasks.map(scout => {
      if (usesScout(scout.memberId) || (!scout.evidence && !scout.summary)) return scout;
      const { evidence, summary, ...record } = scout;
      omitted.discovery.push({ id: scout.id, memberId: scout.memberId, evidence, summary });
      return record;
    }) },
  };
  if (omitted.memberReports.length || omitted.tasks.length || omitted.discovery.length) return { view, omitted };
}

export async function writeLaunchContext(
  run: TeamRun, member: TeamMember, context: object & { entries?: EntryDigest },
  snapshot: TeamContextSnapshot | undefined, prefix: TeamCommand | undefined, sharedRead: boolean,
) {
  if (member.sprite) return Buffer.byteLength(JSON.stringify(context));
  const id = sharedRead ? member.memberId : undefined;
  const split = snapshot && context.entries && "heads" in context.entries &&
    (member.role === "implementer" || member.role === "scout") ? workerEvidence(run, member, snapshot) : undefined;
  if (split) {
    const reportsId = `reports-${member.memberId}`;
    const view = { ...context, ...split.view, additionalReportsPath: memberContextPath(reportsId) };
    if (Buffer.byteLength(JSON.stringify(view, null, 2)) < Buffer.byteLength(JSON.stringify(context, null, 2))) {
      await writeTeamContext(member.cwd, split.omitted, prefix, undefined, reportsId);
      return writeTeamContext(member.cwd, view, prefix, undefined, id);
    }
  }
  return writeTeamContext(member.cwd, context, prefix, undefined, id);
}
