import assert from "node:assert/strict";
import test from "node:test";
import { checkCredentials } from "../packages/host/src/sprites/guest-input.js";
import { CredentialRefusal } from "../packages/host/src/sprites/guest-credentials.js";
import { PlanCredentialRefusal, plannerCredentialRefusal, withheldPlannerText, withheldPlannerValue } from "../packages/host/src/team-plan-credentials.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";

const header = "-".repeat(5) + ["BEGIN", "TEST", "PRIVATE", "KEY"].join(" ") + "-".repeat(5);
const token = "gh" + "p_" + "b".repeat(36);
const spriteToken = ["fm2", "c".repeat(24)].join("_");
const flaggedId = ["fix", "sk", "d".repeat(22)].join("-");
const marker = (cls: string) => `[withheld by the host: matched the ${cls} credential pattern]`;

const member = (role: TeamMember["role"], extra: Partial<TeamMember> = {}) =>
  ({ runId: "run", memberId: `${role}-1`, revision: 1, role, sessionId: "session", title: role, status: "stopped", cwd: "/fixture", baseCommit: "base", prompt: "", cursor: 0, stopRequestId: "stop", ...extra }) as TeamMember;
const task = (id: string, instructions: string) => ({ id, title: "Write a test", instructions, paths: ["tests/pack.test.ts"], dependsOn: [], revision: 1, status: "pending" });
const baseRun = (extra: Partial<TeamRun> = {}) =>
  ({ id: "run", projectId: "fixture", provider: "demo", title: "Inspect the fixture", objective: "Check the context pack", parallelism: 1, revision: 1, status: "implementing",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", workspace: "/fixture", branch: "main", baseCommit: "base",
    tasks: [], decisions: [], checks: [], steering: [], events: [], round: 0, members: [], ...extra }) as unknown as TeamRun;
const config = { projects: [{ id: "fixture", name: "Fixture", path: "/fixture" }] } as unknown as Config;
const planReport = (tasks: unknown[], summary = "Write one test.") => ({ kind: "plan", summary, tasks }) as unknown as TeamMember["report"];
const refuse = (cls: string, run: TeamRun, role: TeamMember["role"], context: { text?: string } = {}) =>
  plannerCredentialRefusal(new CredentialRefusal(cls), run, member(role), context, config);

test("the planner view withholds flagged planner text and keeps owner text and the current task", () => {
  const current = task("write-pack", `Check that a file starting with ${header} is dropped.`);
  const run = baseRun({
    title: `Check ${header} handling`, titleSource: "brief",
    tasks: [current] as never,
    continuations: [{ revision: 1, requestId: "r", at: "t", reason: "Earlier", headCommit: "head", tasks: [task(flaggedId, `Earlier ${header}`)] }] as never,
    steering: [{ text: `Coordinator direction ${token}`, revision: 1, at: "t", source: "coordinator" }, { text: "Owner steering about naming.", revision: 1, at: "t" }],
    members: [member("project-manager", { report: planReport([task("write-pack", `Quote ${header}`)]) }), member("implementer", { taskId: flaggedId })],
  });
  const before = JSON.stringify(run);
  const view = withheldPlannerText(run, "implementer");
  assert.equal(JSON.stringify(run), before, "the stored run is not changed");
  const text = JSON.stringify(view);
  for (const secret of [header, token, flaggedId]) assert.equal(text.includes(secret), false, "the view leaves out the matched text");
  assert.ok(text.includes(marker("private-key")));
  assert.ok(text.includes(marker("access-token")));
  assert.equal(view.objective, "Check the context pack");
  assert.equal(view.steering[1]!.text, "Owner steering about naming.");
  assert.equal(view.tasks[0]!.instructions, current.instructions, "an implementer keeps its current task");
  assert.throws(() => checkCredentials({ task: view.tasks[0] }), CredentialRefusal);
  assert.equal(view.title.includes(header), false);
});

test("the project manager's view also withholds the current tasks and brief", () => {
  const run = baseRun({ tasks: [task("write-pack", `Quote ${header}`)] as never, brief: { title: "Brief", problem: `Problem with ${token}` } as never });
  const view = withheldPlannerText(run, "project-manager");
  assert.equal(JSON.stringify(view).includes(header), false);
  assert.equal(JSON.stringify(view).includes(token), false);
  assert.equal(view.tasks[0]!.instructions, marker("private-key"));
});

test("the planner view returns the run itself when nothing is flagged", () => {
  const run = baseRun({ tasks: [task("write-pack", "Write the test.")] as never });
  assert.equal(withheldPlannerText(run, "project-manager"), run);
  assert.equal(withheldPlannerValue("write-pack"), "write-pack");
  assert.equal(withheldPlannerValue(undefined), undefined);
  assert.equal(withheldPlannerValue(flaggedId), marker("access-token"));
});

test("a refusal of the intent checker is attributed to the held plan while run.tasks is empty", () => {
  const run = baseRun({ members: [member("project-manager", { report: planReport([task("write-pack", `Quote ${header}`)]) })] });
  const result = refuse("private-key", run, "intent-checker");
  assert.ok(result instanceof PlanCredentialRefusal);
  assert.equal(result.code, "plan-credential-refused");
  assert.equal(result.status, 409);
  assert.equal(result.memberId, "intent-checker-1");
  assert.match(result.message, /task 1 of 1/);
  assert.match(result.message, /private-key/);
  assert.equal(result.message.includes(header), false);
});

test("a scout refusal names the discovery task or the read step", () => {
  const discovery = { revision: 1, summary: "Look around", tasks: [{ id: "look", title: "Look", instructions: `Find ${header}`, status: "pending" }] };
  const found = refuse("private-key", baseRun({ discovery: discovery as never }), "scout");
  assert.match((found as Error).message, /discovery task 1 of 1/);
  const step = (id: string, instructions: string) => ({ id, title: id, instructions, output: "findings" });
  const read = { kind: "read", summary: "Read", phases: [{ id: "one", steps: [step("a", "Read a"), step("b", "Read b")] }, { id: "two", steps: [step("c", `Read ${token}`)] }] };
  const second = refuse("access-token", baseRun({ members: [member("project-manager", { report: read as never })] }), "scout");
  assert.match((second as Error).message, /read step 3 of 3/);
  assert.equal((second as Error).message.includes(token), false);
});

test("the refusal names the class that caused it when a task has two matches", () => {
  const run = baseRun({ tasks: [task(flaggedId, `Quote ${header}`)] as never });
  assert.match((refuse("private-key", run, "implementer") as Error).message, /private-key/);
  assert.match((refuse("access-token", run, "implementer") as Error).message, /access-token/);
});

test("owner text that matches keeps the original refusal", () => {
  const planned = [task("write-pack", `Quote ${header}`)] as never;
  const objective = baseRun({ objective: `Deploy with ${token}`, tasks: planned });
  const error = new CredentialRefusal("access-token");
  assert.equal(plannerCredentialRefusal(error, objective, member("implementer"), {}, config), error);
  const steered = baseRun({ steering: [{ text: `Use ${token}`, revision: 1, at: "t" }], tasks: planned });
  assert.equal(plannerCredentialRefusal(error, steered, member("implementer"), {}, config), error);
  assert.equal(plannerCredentialRefusal(error, baseRun({ tasks: planned }), member("implementer"), { text: `Context ${token}` }, config), error);
});

test("a project manager refusal, another error and an unflagged plan come back unchanged", () => {
  const run = baseRun({ tasks: [task("write-pack", `Quote ${header}`)] as never });
  const error = new CredentialRefusal("private-key");
  assert.equal(plannerCredentialRefusal(error, run, member("project-manager"), {}, config), error);
  const other = new Error("Sprite launch failed");
  assert.equal(plannerCredentialRefusal(other, run, member("implementer"), {}, config), other);
  assert.equal(plannerCredentialRefusal(error, baseRun({ tasks: [task("write-pack", "Write the test.")] as never }), member("implementer"), {}, config), error);
});

test("a real credential in a launch input is still refused", () => {
  assert.throws(() => checkCredentials({ prompt: `Use ${header}` }), (error: unknown) => error instanceof CredentialRefusal && error.cls === "private-key" && /private credentials/.test(error.message));
  assert.throws(() => checkCredentials({ context: [token] }), (error: unknown) => error instanceof CredentialRefusal && error.cls === "access-token");
  assert.throws(() => checkCredentials({ env: { VALUE: spriteToken } }), (error: unknown) => error instanceof CredentialRefusal && error.cls === "sprite-token");
  assert.doesNotThrow(() => checkCredentials({ prompt: "Describe the key header in words." }));
});
