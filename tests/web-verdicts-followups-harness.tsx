import { createRoot } from "react-dom/client";
import "../apps/web/src/style.css";
import { ApiContext, type Api, type Me, type TeamModelProfile } from "../apps/web/src/api";
import { MachineProvider } from "../apps/web/src/machines";
import { GoalCreate, GoalDetail, type ProductGoal } from "../apps/web/src/goals";
import { TeamCreate } from "../apps/web/src/teams";

const scenario = new URLSearchParams(window.location.search).get("scenario") ?? "provisional";
const requests: { path: string; body?: unknown }[] = [];
Object.assign(window, { __verdictTest: { requests } });

const checks = [{ command: "npm", args: ["test"] }];
const profile: TeamModelProfile = { id: "p1", label: "Lead", model: "model-a", provider: "claude", effort: "high" };
const lineup = { coordinator: profile, implementers: [profile], integrator: profile, reviewer: profile };
const me: Me = { role: "owner", environment: "cloud", providers: ["claude"], projects: [{ id: "proj", name: "Core repo", team: { checks } }], goals: { enabled: true },
  teams: { enabled: true, lineup, evaluatorOverlaps: ["codex-evaluator"] } } as Me;
const verdictId = "11111111-1111-4111-8111-111111111111";
const at = "2026-11-21T10:00:00.000Z";
const goal: ProductGoal = {
  id: "goal-1", projectId: "proj", title: "Faster cold start", objective: "Make cold start fast.", successCriteria: "Cold start stays under 900 ms.", nonGoals: [], allowedPaths: ["."], evidence: [],
  maxMinutes: 60, maxMembers: 8, parallelism: 2, revision: 4, status: "ready-for-review", reason: "The agent assessment is met. Record your assessment.", createdAt: at, updatedAt: at, deadlineAt: "2026-11-21T11:00:00.000Z",
  stopReason: "provisional-met", lineup, memberCount: 3, steering: [], events: [], outcomes: [],
  cycles: [{ teamId: "team-1", cycle: 1, goalRevision: 1, status: "ready-for-review", startedAt: at, memberCount: 3,
    assessment: { verdictId, revision: 1, head: "a".repeat(40), kind: "reviewed", result: "met", counts: { met: 1, notMet: 0, inconclusive: 0, pendingOwner: 0 }, criteria: [], at, progress: 1 } }],
};

const host = (async (path: string, body?: unknown) => {
  requests.push({ path, body });
  if (path === "/goals/goal-1" && body === undefined) return goal;
  if (path === "/goals/goal-1/outcome") return { ...goal, revision: goal.revision + 1, outcomes: [{ ...(body as object), at, revision: goal.revision + 1 }] };
  throw new Error("Unavailable in this harness: " + path);
}) as unknown as Api;

const page = scenario === "goal-create" ? <GoalCreate me={me} connected done={() => undefined} />
  : scenario === "team-create" ? <TeamCreate me={me} connected done={() => undefined} />
  : <GoalDetail id="goal-1" me={me} connected teams={[]} teamsStale={false} refreshGoals={() => undefined} openTeam={() => undefined} />;

createRoot(document.getElementById("root")!).render(
  <MachineProvider>
    <ApiContext.Provider value={host}>
      <div className="verdict-harness">{page}</div>
    </ApiContext.Provider>
  </MachineProvider>,
);
