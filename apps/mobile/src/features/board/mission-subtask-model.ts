import type {
  MissionProgressLinkedChild, MissionProgressMember, MissionProgressSnapshot, MissionProgressWorkerStatus, MissionSubtask,
} from "../../api/client";

export type ResolvedMissionChild =
  | { kind: "loading"; reason: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "not-created" }
  | { kind: "missing" }
  | { kind: "mismatched"; reason: string }
  | { kind: "linked"; child: MissionProgressLinkedChild; verifiedTeamId: string };

export type CompactAssignmentGroup = { member: MissionProgressMember; priorAttempts: MissionProgressMember[] };
export type CompactAssignments = { active: CompactAssignmentGroup[]; finished: MissionProgressMember[] };
export type SubtaskFinalEvidence = { reason?: string; headCommit?: string };

export function isConfirmedFinishedMember(member: Pick<MissionProgressMember, "recordedStatus" | "exitConfirmedAt">): boolean {
  return member.recordedStatus === "stopped" || (member.recordedStatus === "reported" && Boolean(member.exitConfirmedAt));
}

export function isAwaitingExitMember(member: Pick<MissionProgressMember, "recordedStatus" | "exitConfirmedAt">): boolean {
  return member.recordedStatus === "reported" && !member.exitConfirmedAt;
}

export function resolveMissionChild(
  missionId: string,
  subtask: Pick<MissionSubtask, "id" | "repoProjectId" | "teamId">,
  snapshot: MissionProgressSnapshot | undefined,
  options: { progressError?: string; progressLoading?: boolean } = {},
): ResolvedMissionChild {
  if (!snapshot) {
    if (options.progressError) return { kind: "unavailable", reason: `Mission progress is unavailable: ${options.progressError}` };
    if (options.progressLoading) return { kind: "loading", reason: "Loading subteam progress from the host…" };
    return { kind: "unavailable", reason: "Mission progress is unavailable." };
  }
  if (snapshot.mission.id !== missionId) return { kind: "unavailable", reason: "The loaded progress belongs to a different mission." };
  const progressSubtask = snapshot.subtasks.find(item => item.id === subtask.id);
  if (!progressSubtask) {
    return snapshot.subtasksTruncated
      ? { kind: "unavailable", reason: "The progress snapshot is truncated and leaves out this subtask." }
      : { kind: "unavailable", reason: "The latest progress snapshot does not include this subtask yet." };
  }
  const { child } = progressSubtask;
  if (child.kind === "not-created") {
    return subtask.teamId
      ? { kind: "unavailable", reason: "The mission records a subteam, but the latest progress snapshot has not observed it yet." }
      : { kind: "not-created" };
  }
  if (child.kind === "missing") return { kind: "missing" };
  if (child.kind === "mismatched") return { kind: "mismatched", reason: "The linked subteam record does not match this mission or project." };
  if (child.missionId !== missionId || child.projectId !== subtask.repoProjectId || !child.runId) {
    return { kind: "mismatched", reason: "The linked subteam progress record does not match this mission or repository." };
  }
  if (!subtask.teamId || child.runId !== subtask.teamId) {
    return { kind: "mismatched", reason: "The linked subteam run does not match the mission subtask record." };
  }
  return { kind: "linked", child, verifiedTeamId: child.runId };
}

export function unlinkedChildText(resolved: Exclude<ResolvedMissionChild, { kind: "linked" }>): string {
  switch (resolved.kind) {
    case "loading": return resolved.reason;
    case "unavailable": return resolved.reason;
    case "not-created": return "No subteam run has been created for this subtask yet.";
    case "missing": return "The linked subteam record is no longer on the host.";
    case "mismatched": return `${resolved.reason} Entries and team navigation stay off until the link is verified.`;
  }
}

export function compactAssignments(assignments: readonly MissionProgressMember[]): CompactAssignments {
  const activeMembers = assignments.filter(member => !isConfirmedFinishedMember(member));
  const finishedMembers = assignments.filter(isConfirmedFinishedMember);
  const latestBySlot = new Map<string, number>();
  activeMembers.forEach((member, index) => {
    if (member.taskId === undefined) return;
    const key = `${member.role}\0${member.taskId}`;
    const priorIndex = latestBySlot.get(key);
    if (priorIndex === undefined) { latestBySlot.set(key, index); return; }
    const prior = activeMembers[priorIndex]!;
    const memberAwaiting = isAwaitingExitMember(member);
    const priorAwaiting = isAwaitingExitMember(prior);
    if ((priorAwaiting && !memberAwaiting) || (priorAwaiting === memberAwaiting && member.revision >= prior.revision)) latestBySlot.set(key, index);
  });
  const priorByIndex = new Map<number, MissionProgressMember[]>();
  const finished: MissionProgressMember[] = [];
  for (const member of finishedMembers) {
    const target = member.taskId === undefined ? undefined : latestBySlot.get(`${member.role}\0${member.taskId}`);
    if (target === undefined) { finished.push(member); continue; }
    priorByIndex.set(target, [...(priorByIndex.get(target) ?? []), member]);
  }
  return {
    active: activeMembers.map((member, index) => ({ member, priorAttempts: [...(priorByIndex.get(index) ?? [])].sort((a, b) => a.revision - b.revision) })),
    finished,
  };
}

export function workerTone(status: MissionProgressWorkerStatus): "live" | "error" | "attention" | undefined {
  if (status === "running" || status === "starting") return "live";
  if (status === "unavailable" || status === "recording-error" || status === "mismatched") return "error";
  if (status === "exited" || status === "unknown") return "attention";
  return undefined;
}

export function recordedLabel(member: Pick<MissionProgressMember, "recordedStatus" | "exitConfirmedAt">): string {
  return isAwaitingExitMember(member) ? "reported, awaiting exit" : member.recordedStatus;
}

export function subtaskMetaLine(
  subtask: Pick<MissionSubtask, "status" | "size" | "parallelism" | "dependsOn">,
  repo: string,
  titleOf: (subtaskId: string) => string,
): string {
  return [
    repo,
    subtask.status,
    subtask.size,
    subtask.size === "team" && subtask.parallelism ? `${subtask.parallelism} parallel` : "",
    subtask.dependsOn.length ? `after ${subtask.dependsOn.map(titleOf).join(", ")}` : "",
  ].filter(Boolean).join(" · ");
}

export function finalEvidenceOf(subtask: MissionSubtask): SubtaskFinalEvidence | undefined {
  const value: unknown = (subtask as MissionSubtask & { finalEvidence?: unknown }).finalEvidence;
  if (!value || typeof value !== "object") return undefined;
  const { reason, headCommit } = value as Record<string, unknown>;
  const evidence: SubtaskFinalEvidence = {
    ...(typeof reason === "string" && reason.trim() ? { reason } : {}),
    ...(typeof headCommit === "string" && headCommit.trim() ? { headCommit } : {}),
  };
  return evidence.reason || evidence.headCommit ? evidence : undefined;
}
