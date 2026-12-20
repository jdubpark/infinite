import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ApiContext, ApiError, type Api, type Me } from "../../apps/web/src/api";
import { MachineProvider } from "../../apps/web/src/machines";
import { GoalDetail, type ProductGoal } from "../../apps/web/src/goals";
import { TaskCostRow } from "../../apps/web/src/cost";
import type { TeamListItem } from "../../apps/web/src/teams";

type Mode = "ok" | "stale" | "mission" | "fail" | "hold";
type Call = { path: string; body: unknown };
type Control = { calls: Call[]; mode: Mode; setRevision: (revision: number | undefined) => void; release: () => void };

const params = new URLSearchParams(window.location.search);
const scenario = params.get("scenario") ?? "team";
const initial = params.get("revision") === null ? undefined : Number(params.get("revision"));
const TEAM = "team-1";
let revisionSetter: (revision: number | undefined) => void = () => undefined;
let releaseHeld: () => void = () => undefined;
const control: Control = { calls: [], mode: "ok", setRevision: revision => revisionSetter(revision), release: () => releaseHeld() };
Object.assign(window, { __ratingTest: control });

const me: Me = { role: "owner", environment: "cloud", providers: ["claude"], projects: [{ id: "proj", name: "Core repo" }], goals: { enabled: true }, usage: { enabled: true, budgets: {} } };
const profile = { id: "p1", label: "Lead", model: "model-a", provider: "claude" as const, effort: "high" as const };
const goal = {
  id: "goal-1", revision: 4, status: "running", createdAt: "2026-11-27T09:00:00.000Z", updatedAt: "2026-11-27T12:00:00.000Z", deadlineAt: "2026-11-28T09:00:00.000Z",
  projectId: "proj", title: "Cut cold start time", objective: "Cold start under one second.", successCriteria: "The cold start benchmark stays under one second.",
  nonGoals: [], allowedPaths: ["."], evidence: [], maxRuns: 8, maxMinutes: 60, maxMembers: 6, parallelism: 2, memberCount: 2,
  lineup: { coordinator: profile, implementers: [profile], integrator: profile, reviewer: profile },
  cycles: [{ teamId: TEAM, cycle: 1, goalRevision: 1, status: "finished", startedAt: "2026-11-27T10:00:00.000Z", memberCount: 2 }],
  tasks: [{ teamId: TEAM, taskId: "build", title: "Build", revision: 2 }], steering: [], events: [], outcomes: [],
} as unknown as ProductGoal;
const teams = [{ id: TEAM, tasks: [{ id: "build", title: "Build", status: "integrated", paths: [] }] }] as unknown as TeamListItem[];

const host = (async (path: string, body?: unknown) => {
  if (path === "/goals/goal-1") return goal;
  if (path === "/goals/goal-1/metrics") return { series: [], omittedSeries: 0, omittedValues: 0, dropped: 0 };
  if (!path.endsWith("/rating")) throw new Error("Unexpected request: " + path);
  control.calls.push({ path, body });
  if (control.mode === "stale") throw new ApiError("Conflict", 409, "stale-task-revision");
  if (control.mode === "mission") throw new ApiError("Run by its mission coordinator. Talk to the coordinator from the mission.", 409, "mission-managed");
  if (control.mode === "fail") throw new ApiError("Server error", 500);
  if (control.mode === "hold") await new Promise<void>(resolve => { releaseHeld = resolve; });
  return {};
}) as unknown as Api;

function Row() {
  const [revision, setRevision] = useState<number | undefined>(initial);
  useEffect(() => { revisionSetter = setRevision; }, []);
  return <TaskCostRow teamId={TEAM} taskId="build" canRate revision={revision} />;
}

createRoot(document.getElementById("root")!).render(
  <MachineProvider>
    <ApiContext.Provider value={host}>
      {scenario === "goal"
        ? <GoalDetail id="goal-1" me={me} connected teams={teams} teamsStale={false} refreshGoals={() => undefined} openTeam={() => undefined} />
        : <Row />}
    </ApiContext.Provider>
  </MachineProvider>,
);
