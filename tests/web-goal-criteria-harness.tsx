import { createRoot } from "react-dom/client";
import "../apps/web/src/style.css";
import { ApiContext, ApiError, type Api, type Me, type TeamModelProfile } from "../apps/web/src/api";
import { MachineProvider } from "../apps/web/src/machines";
import { GoalCreate } from "../apps/web/src/goals";
import { GoalCriteriaPanel } from "../apps/web/src/goal-criteria";
import type { GoalRecordView, RecordCriterion } from "../packages/attention/src/goal-criteria";

const scenario = new URLSearchParams(window.location.search).get("scenario") ?? "record";
const requests: { path: string; body?: unknown }[] = [];
Object.assign(window, { __criteriaTest: { requests } });

const checks = [{ command: "npm", args: ["test"] }, { command: "npm", args: ["run", "bench"] }];
const profile: TeamModelProfile = { id: "p1", label: "Lead", model: "model-a", provider: "claude", effort: "high" };
const me: Me = { role: "owner", environment: "cloud", providers: ["claude"], projects: [{ id: "proj", name: "Core repo", team: { checks } }], goals: { enabled: true },
  teams: { lineup: { coordinator: profile, implementers: [profile], integrator: profile, reviewer: profile } } } as Me;
const c0: RecordCriterion = { id: "c0", origin: "owner", statement: "Cold start feels instant.", check: { kind: "judgement", item: "owner-text" }, producer: "evaluator", threshold: { kind: "pass" }, state: "active" };
const c1: RecordCriterion = { id: "c1", origin: "owner", statement: "The bench stays fast.", check: { kind: "artifact", path: "reports/bench.json" }, producer: "host", threshold: { kind: "pass" },
  pinned: [{ path: "bench/cold.ts", blob: "a".repeat(40), mode: "100644" }], state: "active" };
let version = 3;
const view = (): GoalRecordView => ({ version, latestVersion: version, rebuilt: false, record: { schemaVersion: scenario === "v2" ? 2 : 1, criteria: [c0, c1] } });

const host = (async (path: string, body?: unknown) => {
  requests.push({ path, body });
  if (path === "/goals/goal-1/record" && body === undefined) return view();
  if (path === "/goals/goal-1/record") {
    if (scenario === "stale") { version += 1; throw new ApiError("The record changed since it was read.", 409, "objective-version-stale"); }
    if (scenario === "lost") throw new Error("The host did not respond.");
    if (scenario === "laptop") throw new ApiError("Metric criteria and pinned files need a GitHub project.", 409, "objective-pins-unavailable");
    version += 1;
    return view();
  }
  if (path === "/goals") {
    if (scenario === "create-off") throw new ApiError("Turn on objective prompts.", 409, "objective-prompts-off");
    return { id: "goal-2" };
  }
  throw new Error("Unexpected request: " + path);
}) as unknown as Api;

createRoot(document.getElementById("root")!).render(
  <MachineProvider>
    <ApiContext.Provider value={host}>
      <div className="goal-detail">{scenario.startsWith("create") ? <GoalCreate me={me} connected done={() => undefined} /> : <GoalCriteriaPanel goalId="goal-1" stamp="s1" checks={checks} canEdit />}</div>
    </ApiContext.Provider>
  </MachineProvider>,
);
