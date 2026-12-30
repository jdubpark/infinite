import type { WorkChangeBus, WorkChangeHint } from "./work-change-bus.js";
export type { WorkChangeBus } from "./work-change-bus.js";

export class DebouncedEntityWake {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly delayMs: number;
  private readonly onWake: (id: string) => void;
  private closed = false;

  constructor(delayMs: number, onWake: (id: string) => void) {
    this.delayMs = delayMs;
    this.onWake = onWake;
  }

  schedule(id: string): void {
    if (this.closed || this.timers.has(id)) return;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      if (!this.closed) this.onWake(id);
    }, this.delayMs);
    timer.unref();
    this.timers.set(id, timer);
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

export function dispatchPostCommitListeners<T>(listeners: ReadonlySet<(value: T) => void>, snapshot: T): void {
  if (listeners.size === 0) return;
  const targets = [...listeners];
  queueMicrotask(() => {
    for (const listener of targets) {
      try { listener(structuredClone(snapshot)); } catch {}
    }
  });
}

export function publishTeamPostCommit(
  bus: WorkChangeBus | undefined,
  run: {
    readonly id: string;
    readonly projectId: string;
    readonly revision: number;
    readonly status: string;
    readonly goal?: { readonly id: string };
    readonly missionId?: string;
    readonly decisions: readonly unknown[];
    readonly permissionDecisions?: readonly unknown[];
  },
): void {
  if (!bus) return;
  const teamHint: WorkChangeHint = {
    kind: "team",
    runId: run.id,
    projectId: run.projectId,
    revision: run.revision,
    status: run.status,
    ...(run.goal?.id ? { goalId: run.goal.id } : {}),
    ...(run.missionId ? { missionId: run.missionId } : {}),
  };
  bus.publish(teamHint);
  bus.publish({ kind: "teams", projectId: run.projectId });
  if (run.decisions.length > 0 || (run.permissionDecisions?.length ?? 0) > 0) {
    bus.publish({ kind: "decisions" });
  }
}

export function publishGoalPostCommit(
  bus: WorkChangeBus | undefined,
  goal: { readonly id: string; readonly projectId: string; readonly revision: number; readonly status: string },
): void {
  if (!bus) return;
  bus.publish({ kind: "goal", goalId: goal.id, projectId: goal.projectId, revision: goal.revision, status: goal.status });
  bus.publish({ kind: "goals", projectId: goal.projectId });
}

export function publishMissionPostCommit(
  bus: WorkChangeBus | undefined,
  mission: {
    readonly id: string;
    readonly groupId: string;
    readonly revision: number;
    readonly status: string;
    readonly decisions: readonly unknown[];
  },
): void {
  if (!bus) return;
  bus.publish({ kind: "mission", missionId: mission.id, groupId: mission.groupId, revision: mission.revision, status: mission.status });
  bus.publish({ kind: "missions", groupId: mission.groupId });
  if (mission.decisions.length > 0) bus.publish({ kind: "decisions" });
}

export function wireGoalChangeBus(
  bus: WorkChangeBus,
  lookup: () => Iterable<{ readonly id: string; readonly projectId: string; readonly standing?: unknown }>,
  wakeGoal: (goalId: string) => void,
): () => void {
  const wake = new DebouncedEntityWake(25, wakeGoal);
  const unsub = bus.subscribe(batch => {
    const goals = [...lookup()];
    if (batch.overflowed) {
      for (const goal of goals) wake.schedule(goal.id);
      return;
    }
    const goalIds = new Set(goals.map(goal => goal.id));
    for (const item of batch.changes) {
      if (item.hint.kind === "team" && item.hint.goalId && goalIds.has(item.hint.goalId)) {
        wake.schedule(item.hint.goalId);
      } else if (item.hint.kind === "signals") {
        for (const goal of goals) {
          if (goal.standing && goal.projectId === item.hint.projectId) wake.schedule(goal.id);
        }
      }
    }
  }, { kinds: ["team", "signals"] });
  return () => { unsub(); wake.close(); };
}

export function wireMissionChangeBus(
  bus: WorkChangeBus,
  hasMission: (missionId: string) => boolean,
  allMissionIds: () => Iterable<string>,
  wakeMission: (missionId: string) => void,
): () => void {
  const wake = new DebouncedEntityWake(25, wakeMission);
  const unsub = bus.subscribe(batch => {
    if (batch.overflowed) {
      for (const id of allMissionIds()) wake.schedule(id);
      return;
    }
    for (const item of batch.changes) {
      if (item.hint.kind === "team" && item.hint.missionId && hasMission(item.hint.missionId)) {
        wake.schedule(item.hint.missionId);
      }
    }
  }, { kinds: ["team"] });
  return () => { unsub(); wake.close(); };
}

export function wireRoutineChangeBus(
  bus: WorkChangeBus,
  lookup: () => Iterable<{ readonly id: string; readonly projectId: string; readonly hasWakeOn: boolean }>,
  wakeRoutine: (routineId: string) => void,
): () => void {
  const wake = new DebouncedEntityWake(50, wakeRoutine);
  const unsub = bus.subscribe(batch => {
    const routines = [...lookup()];
    if (batch.overflowed) {
      for (const routine of routines) if (routine.hasWakeOn) wake.schedule(routine.id);
      return;
    }
    for (const item of batch.changes) {
      if (item.hint.kind !== "signals") continue;
      for (const routine of routines) {
        if (routine.hasWakeOn && routine.projectId === item.hint.projectId) wake.schedule(routine.id);
      }
    }
  }, { kinds: ["signals"] });
  return () => { unsub(); wake.close(); };
}
