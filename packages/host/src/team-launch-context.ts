import type { EntryDigest } from "./evidence/entry-reads.js";
import { resolveTaskFindings } from "./outcome-findings.js";
import type { TeamContextSnapshot } from "./team-prompts.js";
import { matchingReadMembers } from "./team-read-pool.js";
import type { Stored } from "./teams.js";
import type { TeamCommand, TeamMember, TeamRun, TeamScout, TeamTask } from "./team-types.js";
import { memberContextPath, writeTeamContext } from "./team-workspace.js";

function scoutReports(run: TeamRun, member: TeamMember, snapshot: TeamContextSnapshot) {
  const ids = new Set([member.memberId]);
  if (member.role !== "scout" || !member.taskId) return ids;
  for (const prior of snapshot.memberReports) {
    if (prior.role === "scout" && prior.revision === member.revision && prior.taskId === member.taskId) ids.add(prior.memberId);
  }
  const requests = run.reads?.requests ?? [];
  for (const request of requests) {
    if (request.depth !== 2 || request.revision !== member.revision || !ids.has(request.requester.memberId)) continue;
    for (const phase of request.phases) for (const step of phase.steps) {
      const join = step.join;
      const source = join ? requests.find(item => item.id === join.requestId)?.phases
        .flatMap(item => item.steps).find(item => item.id === join.stepId) : step;
      for (const id of source?.memberIds ?? []) ids.add(id);
    }
  }
  return ids;
}

type LaunchSource = Pick<Stored, "run" | "readSpecs">;

function workerEvidence(stored: LaunchSource, member: TeamMember, snapshot: TeamContextSnapshot) {
  const { run } = stored;
  const task = member.role === "implementer" ? snapshot.tasks.find(item => item.id === member.taskId) : undefined;
  if (member.role === "implementer" && !task) return;
  const tasks = new Set(task ? [task.id, ...task.dependsOn] : []);
  const { refs, unresolved } = resolveTaskFindings(run, task?.uses);
  const findings = new Set(refs.filter(ref => ref.startsWith(`${run.id}:`)));
  const needsFallback = task !== undefined && (unresolved || findings.size === 0);
  const scouts = scoutReports(run, member, snapshot);
  if (needsFallback) {
    for (const id of matchingReadMembers(stored, task.paths)) scouts.add(id);
  }
  const usesScout = (id?: string) => id !== undefined && (scouts.has(id) || findings.has(`${run.id}:${id}`));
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
      if (needsFallback && scout.status === "complete") return scout;
      if (usesScout(scout.memberId) || (!scout.evidence && !scout.summary)) return scout;
      const { evidence, summary, ...record } = scout;
      omitted.discovery.push({ id: scout.id, memberId: scout.memberId, evidence, summary });
      return record;
    }) },
  };
  if (omitted.memberReports.length || omitted.tasks.length || omitted.discovery.length) return { view, omitted };
}

export async function writeLaunchContext(
  stored: LaunchSource, member: TeamMember, context: object & { entries?: EntryDigest },
  snapshot: TeamContextSnapshot | undefined, prefix: TeamCommand | undefined, sharedRead: boolean,
) {
  if (member.sprite) return Buffer.byteLength(JSON.stringify(context));
  const id = sharedRead ? member.memberId : undefined;
  const split = snapshot && context.entries && "heads" in context.entries &&
    (member.role === "implementer" || member.role === "scout") ? workerEvidence(stored, member, snapshot) : undefined;
  if (split) {
    const reportsId = sharedRead ? `reports-${member.memberId}` : "reports";
    const view = { ...context, ...split.view, additionalReportsPath: memberContextPath(reportsId) };
    const savedBytes = Buffer.byteLength(JSON.stringify(context, null, 2)) - Buffer.byteLength(JSON.stringify(view, null, 2));
    if (savedBytes >= 512) {
      await writeTeamContext(member.cwd, split.omitted, prefix, undefined, reportsId);
      return writeTeamContext(member.cwd, view, prefix, undefined, id);
    }
  }
  return writeTeamContext(member.cwd, context, prefix, undefined, id);
}
