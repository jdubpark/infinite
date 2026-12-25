import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { waitFor } from "./helpers.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { Manager } from "../packages/host/src/manager.js";
import { TeamError, TeamService } from "../packages/host/src/teams.js";
import { MissionService, type ProjectGroupLookup } from "../packages/host/src/missions.js";
import { missionPromptWithMessageCount, type MissionMessage } from "../packages/host/src/team-prompts.js";
import { lineup, scriptedMissionHarness as scripted } from "./mission-harness.js";
import type { Config } from "../packages/host/src/types.js";
import { missionReportEnvelopeSchema, type Mission, type MissionReport } from "../packages/host/src/mission-types.js";
import { checkCredentials } from "../packages/host/src/sprites/guest-credentials.js";
import { emptyUsage, type UsageRollup } from "../packages/host/src/team-usage.js";

const until = <T>(read: () => T, accepts: (value: T) => boolean, timeout = 60000) => waitFor(async () => read(), accepts, timeout);
type PromptMessage = { type: string; kind?: string; reason?: string; check?: string; text?: string };

const plan = (id: string, repoProjectId: string, dependsOn: string[] = []) =>
  ({ id, repoProjectId, title: `Subtask ${id}`, objective: `Do ${id}`, size: "solo" as const, parallelism: 1, dependsOn });
const teamPlan = (id: string, repoProjectId: string, parallelism = 1, dependsOn: string[] = []) =>
  ({ id, repoProjectId, title: `Subtask ${id}`, objective: `Do ${id}`, size: "team" as const, parallelism, dependsOn });
const teamOf = (mission: Mission, subtaskId: string) => mission.subtasks.find(item => item.id === subtaskId)?.teamId;

for (const kind of ["dispatch", "answer-child"] as const) {
  test(`the coordinator can correct a refused ${kind} after restart and blocks on a third refusal`, { timeout: 60000 }, async () => {
    const sprite = ["fm2", "m".repeat(21)].join("_"), access = ["sk", "z".repeat(24)].join("-");
    const field = kind === "dispatch" ? "dispatch.subtasks[2].objective" : "answerChild.text";
    for (const exhaust of [false, true]) {
      const h = scripted();
      try {
        const { id } = await h.create();
        const decisionId = randomUUID(), unusedId = randomUUID();
        let attempt = 1;
        if (kind === "answer-child") {
          await h.submit(attempt++, { kind: "dispatch", summary: "Update the API", subtasks: [plan("a", "api")] });
          const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
          h.set(teamId, { status: "needs-input", decisions: [{ id: decisionId, memberId: randomUUID(), revision: 1,
            question: "Which format?", options: ["JSON", "CSV"], createdAt: new Date().toISOString() }] });
          await h.report(attempt++, { kind: "question", question: "Which format?", options: ["JSON", "CSV"], subtaskId: "a",
            childDecisionId: decisionId, recommendation: { answers: ["JSON"], reason: "Clients parse JSON." } });
          const asked = await until(() => h.get(id), mission => mission.decisions.some(item => item.childDecisionId === decisionId));
          await h.missions.steer(id, { requestId: randomUUID(), revision: asked.revision, text: "Use the client format." });
        }
        for (let count = 1; count <= (exhaust ? 3 : 1); count++) {
          const text = count === 2 ? access : sprite;
          const report: MissionReport = kind === "dispatch"
            ? { kind, summary: "discarded-batch", subtasks: [plan("discarded-first", "api"), { ...plan("discarded-second", "web"), objective: text }] }
            : { kind, subtaskId: count === 2 ? "discarded-id" : "a", decisionId: count === 2 ? unusedId : decisionId, text };
          const journal = await h.submit(attempt++, report, "discarded-note");
          assert.deepEqual(journal.report, { kind: "plan-credential-refusal", field, credential: count === 2 ? "access token" : "Sprite token" });
          assert.equal(journal.note, undefined);
          assert.equal(missionReportEnvelopeSchema.safeParse(journal).success, false);
          if (count < 3) {
            const messages: PromptMessage[] = await h.messages(attempt);
            const corrections = messages.filter(item => item.type === "refused" && item.kind === kind);
            assert.equal(corrections.length, 1);
            assert.ok(corrections[0]!.reason?.includes(field));
            assert.match(corrections[0]!.reason!, count === 2 ? /access token/ : /Sprite token/);
            checkCredentials({ prompt: (await h.attempt(attempt)).prompt });
            if (count === 1) await h.restart();
          } else {
            const blocked = await until(() => h.get(id), mission => mission.status === "blocked");
            assert.match(blocked.reason!, /refused three times in a row/);
            assert.equal(h.attempts(), attempt - 1);
          }
          const saved = h.stored(id);
          assert.equal(saved.refusals, count);
          for (const value of [sprite, access, unusedId, "discarded-"]) assert.ok(!JSON.stringify([journal, saved, h.created, h.answers]).includes(value));
          if (kind === "dispatch") {
            assert.deepEqual(saved.mission.subtasks, []);
            assert.equal(saved.mission.dispatchSummary, undefined);
            assert.equal(h.created.length, 0);
          } else {
            assert.equal(saved.mission.decisions[0]!.answer, undefined);
            assert.equal(h.answers.length, 0);
          }
        }
        if (exhaust) continue;
        if (kind === "dispatch") {
          const clean = { kind, summary: "Update both clients", subtasks: [plan("a", "api"), plan("b", "web")] };
          assert.deepEqual((await h.submit(attempt, clean)).report, clean);
          const started = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a") && teamOf(mission, "b")));
          assert.equal(started.dispatchSummary, clean.summary);
        } else {
          await h.submit(attempt, { kind, subtaskId: "a", decisionId, text: "JSON" });
          await until(() => h.answers.length, count => count === 1);
          assert.equal(h.answers[0]!.text, "JSON");
          assert.equal(h.stored(id).mission.decisions[0]!.answer, "JSON");
        }
        assert.equal(h.refusals(id), 0);
      } finally { h.close(); }
    }
  });
}

test("permission recovery wakes the mission once with bounded observations and permits a scoped correction", { timeout: 30000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = (await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")))).subtasks[0].teamId!;
    const outcomeId = randomUUID();
    const recovery = { outcomes: [{ id: outcomeId, decisionId: randomUUID(), revision: 1, promptId: 1,
      status: "exhausted" as const, cause: "Missing executable evidence", action: "Read requested files",
      decision: "Cannot approve the unread command", consequence: "界".repeat(4000), execution: "unknown" as const,
      at: new Date().toISOString() }] };
    Object.assign(h.runs.get(teamId)!, { permissionRecovery: recovery });
    const delivered = (await h.messages(2)).filter((message: MissionMessage) => message.type === "permission-recovery");
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].outcomeId, outcomeId);
    assert.equal(delivered[0].execution, "unknown");
    assert.ok(Buffer.byteLength(JSON.stringify(delivered[0])) < 2000);
    assert.equal(h.get(id).decisions.length, 0, "A diagnostic outcome does not create an owner question");
    await h.report(2, { kind: "steer-subtask", subtaskId: "a", text: "Keep the approved check; place its helper in the assigned scratch directory so it can be inspected." });
    await waitFor(async () => h.steers.length, count => count === 1, 10000);
    h.set(teamId, { status: "ready-for-review" });
    const later = await h.messages(3);
    assert.equal(later.filter((message: MissionMessage) => message.type === "permission-recovery").length, 0);
    assert.equal(h.answers.length, 0, "The mission's correction does not answer a provider permission");
  } finally { h.close(); }
});

for (const scenario of [
  { name: "a large mission delivers a compact recovery outcome", objectiveLength: 23240, summary: "One API change", held: false },
  { name: "a full mission blocks and cancels its subteam when recovery evidence cannot fit", objectiveLength: 23140, summary: "S".repeat(778), held: true },
]) test(scenario.name, { timeout: 30000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create("界".repeat(scenario.objectiveLength));
    await h.report(1, { kind: "dispatch", summary: scenario.summary, subtasks: [plan("a", "api")] });
    const dispatched = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")));
    const teamId = dispatched.subtasks[0].teamId!;
    const repos = h.config.projects.map(project => ({ projectId: project.id, name: project.name, path: project.path, teamReady: true }));
    const stateOnly = missionPromptWithMessageCount(dispatched, repos, [], 2, "claude", lineup.coordinator, { openChildDecisions: [], waiting: 0 });
    assert.ok(Buffer.byteLength(stateOnly.prompt, "utf8") <= 80 * 1024, "The post-dispatch state fits before recovery arrives");
    const outcomeId = randomUUID();
    Object.assign(h.runs.get(teamId)!, { permissionRecovery: { outcomes: [{ id: outcomeId, revision: 1, promptId: 1,
      status: "exhausted", cause: "界".repeat(400), action: "界".repeat(400), decision: "界".repeat(400),
      consequence: "界".repeat(400), execution: "unknown", at: new Date().toISOString() }] } });
    if (scenario.held) {
      const blocked = await until(() => h.get(id), mission => mission.status === "blocked", 10000);
      assert.equal(blocked.reason, "The next coordinator message cannot fit with the mission state, even shortened. No empty coordinator attempt was started; start a new mission with a consolidated objective.");
      assert.equal(h.attempts(), 1, "An undeliverable notification must not spend coordinator attempts");
      assert.equal(blocked.events.filter(event => event.text === blocked.reason).length, 1);
      await waitFor(async () => h.runs.get(teamId)!.status, status => status === "cancelled", 10000);
    } else {
      const messages = await h.messages(2);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].outcomeId, outcomeId);
      assert.equal(messages[0].cause, "See the subteam permissionRecovery outcome.");
      assert.equal(h.attempts(), 2);
      assert.equal(h.runs.get(teamId)!.status, "implementing");
    }
  } finally { h.close(); }
});

test("mission restore adopts a legacy pending solo launch and persists capacity once", () => {
  const root = realpathSync(mkdtempSync("/tmp/inf-mission-capacity-restore-"));
  const stateDir = join(root, "state"), key = randomBytes(32), missionId = randomUUID(), teamId = randomUUID();
  mkdirSync(join(stateDir, "missions"), { recursive: true, mode: 0o700 });
  const at = new Date().toISOString();
  const mission: Mission = { id: missionId, groupId: "shop", groupName: "Shop", repoProjectIds: ["api"], title: "Legacy mission", objective: "Scale the solo subtask safely",
    maxSubtasks: 8, maxMinutes: 30, deadlineAt: new Date(Date.now() + 30 * 60000).toISOString(), revision: 1, status: "working", createdAt: at, updatedAt: at,
    lineup, subtasks: [{ id: "legacy-solo", repoProjectId: "api", title: "Legacy solo", objective: "One worker only", size: "solo", parallelism: 4, dependsOn: [], status: "queued" }],
    decisions: [], steering: [], events: [] };
  const text = ["fm2", "w".repeat(20)].join("_");
  const attempts = [
    { kind: "dispatch", summary: text, subtasks: [plan("legacy-solo", "api")] },
    { kind: "answer-child", subtaskId: "legacy-solo", decisionId: randomUUID(), text },
  ].map(report => ({ memberId: randomUUID(), sessionId: randomUUID(), revision: 1, prompt: "Coordinate", cursor: 1, stopRequestId: randomUUID(), status: "stopped", report }));
  const stored = { mission, fingerprint: "legacy", receipts: {}, folder: root, repos: [], attempts, inbox: [], notes: [], notified: [],
    launches: { "legacy-solo": { requestId: teamId, projectId: "api", provider: lineup.coordinator.provider, useConfiguredLineup: true, title: "Legacy solo", objective: "One worker only", parallelism: 4 } }, ops: [], refusals: 0 };
  const file = join(stateDir, "missions", `${missionId}.sealed`);
  writeSealed(file, key, `mission:${missionId}`, stored);
  let parallelism = 4, ceiling: number | undefined, reconciliations = 0;
  const teams = {
    useMissionReservations() {},
    useMissionReviews() {},
    ensureMissionCapacityCeiling(_id: string, linkedMission: string, expected: number) {
      assert.equal(linkedMission, missionId);
      if (ceiling !== expected || parallelism > expected) {
        ceiling = expected;
        parallelism = Math.min(parallelism, expected);
        reconciliations++;
      }
      return parallelism;
    },
  } as unknown as TeamService;
  const config: Config = { port: 0, origin: "http://127.0.0.1", keyFile: join(root, "key"), stateDir, runDir: join(root, "run"), tokens: [],
    environment: "local", enableDemo: false, maxSessions: 4, projects: [], agents: {}, teams: { workspaceDir: join(root, "teams"), lineup } };
  const groups: ProjectGroupLookup = { get: () => { throw new Error("Restore must not query the project group"); } };
  try {
    const first = new MissionService(config, key, {} as Manager, teams, groups);
    const restored = unseal<typeof stored>(key, `mission:${missionId}`, readFileSync(file, "utf8"));
    assert.deepEqual(restored.attempts, attempts);
    const persisted = restored.mission;
    assert.equal(persisted.subtasks[0].parallelism, 1, "The restored mission mirror is durably clamped to the solo ceiling");
    assert.equal(persisted.events.filter(event => /worker limits were reconciled/.test(event.text)).length, 1);
    first.close();

    const second = new MissionService(config, key, {} as Manager, teams, groups);
    const restoredAgain = unseal<{ mission: Mission }>(key, `mission:${missionId}`, readFileSync(file, "utf8")).mission;
    assert.equal(restoredAgain.subtasks[0].parallelism, 1);
    assert.equal(restoredAgain.events.filter(event => /worker limits were reconciled/.test(event.text)).length, 1, "A second restore does not repeat the migration");
    assert.equal(reconciliations, 1);
    second.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mission capacity resizes queued and active subtasks with retry, stale-revision, and solo boundaries", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "A team subtask, its queued follow-up, and a solo subtask", subtasks: [
      teamPlan("a", "api", 2), teamPlan("b", "api", 1, ["a"]), plan("solo", "web"),
    ] });
    const started = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")) && Boolean(teamOf(mission, "solo")));
    const teamId = teamOf(started, "a")!, soloId = teamOf(started, "solo")!;
    assert.equal(h.runs.get(teamId)?.parallelismCeiling, 4);
    assert.equal(h.runs.get(teamId)?.parallelism, 2);
    assert.equal(h.get(id).subtasks.find(item => item.id === "b")?.status, "queued");

    const poke = async () => {
      h.set(teamId, { status: "needs-input", decisions: [{ id: randomUUID(), memberId: randomUUID(), revision: h.runs.get(teamId)!.revision, question: "Keep working?", options: [], createdAt: new Date().toISOString() }] });
      return h.attempt(h.attempts() + 1);
    };
    await poke();
    await h.report(2, { kind: "resize-subtask", subtaskId: "b", parallelism: 3, summary: "The queued follow-up has three independent tasks ready." });
    const queued = await until(() => h.get(id), mission => mission.subtasks.find(item => item.id === "b")?.parallelism === 3);
    assert.equal(queued.subtasks.find(item => item.id === "b")?.status, "queued");
    assert.equal(teamOf(queued, "b"), undefined);

    await poke();
    h.loseNextCapacityReply();
    await h.report(3, { kind: "resize-subtask", subtaskId: "a", parallelism: 4, summary: "Four independent tasks are ready with little repository contention." });
    await until(() => h.get(id), mission => mission.events.some(event => /set subtask a to a 4-worker limit/.test(event.text)));
    const replayed = h.capacityCalls.filter(call => call.teamId === teamId && call.parallelism === 4);
    assert.equal(replayed.length, 2, "A lost reply retries the durable child operation");
    assert.equal(replayed[0].requestId, replayed[1].requestId, "An uncertain delivery replays the same request receipt");
    assert.equal(replayed[0].revision, replayed[1].revision);
    assert.equal(h.runs.get(teamId)?.parallelism, 4);
    assert.equal(h.get(id).events.filter(event => /set subtask a to a 4-worker limit/.test(event.text)).length, 1);

    await poke();
    h.bumpNextCapacityRevision();
    await h.report(4, { kind: "resize-subtask", subtaskId: "a", parallelism: 1, summary: "Repository contention is higher, so drain to one active worker." });
    await until(() => h.get(id), mission => mission.events.some(event => /set subtask a to a 1-worker limit/.test(event.text)));
    const rebound = h.capacityCalls.filter(call => call.teamId === teamId && call.parallelism === 1);
    assert.equal(rebound.length, 2, "A stale team revision is refreshed and retried");
    assert.notEqual(rebound[0].requestId, rebound[1].requestId, "A new revision uses a new idempotency key");
    assert.notEqual(rebound[0].revision, rebound[1].revision);
    assert.equal(h.runs.get(teamId)?.parallelism, 1);

    await poke();
    await h.report(5, { kind: "resize-subtask", subtaskId: "solo", parallelism: 2, summary: "The solo subtask has two independent tasks." });
    await until(() => h.get(id), mission => mission.events.some(event => /resize-subtask report was refused/.test(event.text)));
    assert.equal(h.runs.get(soloId)?.parallelism, 1, "A mission coordinator cannot grow a solo subtask beyond one worker");
  } finally { h.close(); }
});

test("a coordinator result that predates owner direction is not applied, and a create retry outlives its group", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const request = { requestId: randomUUID(), groupId: "shop", objective: "Change the API", maxSubtasks: 8, maxMinutes: 30 };
    const { id } = await h.missions.create(request);
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = (await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")))).subtasks[0].teamId!;

    const decisionId = randomUUID();
    h.set(teamId, { status: "needs-input", decisions: [{ id: decisionId, memberId: randomUUID(), revision: 1, question: "Which format?", options: [], createdAt: new Date().toISOString() }] });
    assert.equal((await h.messages(2)).find((message: { type: string }) => message.type === "child-decision").decisionId, decisionId);
    await h.report(2, { kind: "answer-child", subtaskId: "a", decisionId, text: "JSON" });
    await waitFor(async () => h.answers.length, count => count === 1, 20000);
    assert.deepEqual(h.answers[0], { teamId, decisionId, text: "JSON", by: "coordinator" });

    h.set(teamId, { status: "ready-for-review" });
    await h.attempt(3);
    const steered = await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Also update the changelog" });
    await h.report(3, { kind: "result", summary: "Done before reading the direction" });
    const fourth = await h.messages(4);
    assert.ok(fourth.some((message: { type: string; text?: string }) => message.type === "owner-direction" && message.text === "Also update the changelog"), "The direction is not dropped");
    assert.ok(fourth.some((message: { type: string; kind?: string }) => message.type === "refused" && message.kind === "result"));
    const pending = h.get(id);
    assert.notEqual(pending.status, "ready-for-review");
    assert.equal(pending.result, undefined);
    assert.ok(pending.events.some(event => /result was not applied: the owner sent direction/.test(event.text)));
    assert.ok(pending.revision >= steered.revision);
    await h.report(4, { kind: "result", summary: "Done, and the changelog subtask is not needed" });
    assert.equal((await until(() => h.get(id), mission => mission.status === "ready-for-review", 20000)).result?.summary, "Done, and the changelog subtask is not needed");

    h.remove();
    assert.equal((await h.missions.create(request)).id, id);
    await assert.rejects(h.missions.create({ ...request, requestId: randomUUID() }), (error: TeamError) => error.code === "project-group-not-found");
  } finally { h.close(); }
});

test("a result waits until blocked and stranded subtasks are cancelled, and each local cancel wakes the coordinator", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    h.failing.add("web");
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "API, web, then API again", subtasks: [plan("a", "api"), plan("b", "web"), plan("c", "api", ["b"])] });
    const started = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")) && mission.subtasks[1].status === "blocked");
    assert.equal((await h.messages(2)).find((message: { subtaskId?: string }) => message.subtaskId === "b").status, "blocked");
    h.set(teamOf(started, "a")!, { status: "ready-for-review" });
    await until(() => h.get(id), mission => mission.subtasks[0].status === "done");
    await h.report(2, { kind: "result", summary: "Reporting with a blocked subtask" });
    const refusal = (await h.messages(3)).find((message: { type: string }) => message.type === "refused");
    assert.equal(refusal.reason, "Subtasks b, c did not finish. Cancel each with cancel-subtask, dispatch a replacement, or report blocked.");
    assert.notEqual(h.get(id).status, "ready-for-review");

    await h.report(3, { kind: "cancel-subtask", subtaskId: "c", reason: "Its dependency is blocked" });
    assert.deepEqual((await h.messages(4)).filter((message: { type: string }) => message.type === "subtask-finished"),
      [{ type: "subtask-finished", subtaskId: "c", status: "cancelled", reason: "Cancelled before its subteam started." }]);
    await h.report(4, { kind: "cancel-subtask", subtaskId: "b", reason: "The web repository cannot start a run" });
    assert.equal((await h.messages(5)).find((message: { subtaskId?: string }) => message.subtaskId === "b").status, "cancelled");
    await h.report(5, { kind: "result", summary: "The API change is ready; the web change was cancelled" });
    const ready = await until(() => h.get(id), mission => mission.status === "ready-for-review", 20000);
    assert.deepEqual(ready.subtasks.map(subtask => subtask.status), ["done", "cancelled", "cancelled"]);
  } finally { h.close(); }
});

test("a deleted cancelled mission child keeps its measured usage in the mission rollup", { timeout: 30000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const running = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")));
    const childId = teamOf(running, "a")!;
    const total = { ...emptyUsage(), cost: 0.0123, tokens: { input: 10, output: 20, reasoning: 3, cacheRead: 4, cacheWrite: 5 }, messages: 2,
      pricing: { configured: 0, catalog: 2, provider: 0, unknown: 0 } };
    const usage: UsageRollup = { total, byProfile: { light: total }, byProvider: { codex: total }, unmeasuredMembers: 2 };
    h.set(childId, { status: "cancelled", workspaceRemovedAt: new Date().toISOString(), usage });
    const cancelled = await h.missions.cancel(id, { requestId: randomUUID(), revision: running.revision });
    assert.equal(cancelled.status, "cancelled");

    const deleted = await until(() => h.get(id), mission => !mission.subtasks[0].teamId, 20000);
    assert.deepEqual(deleted.subtasks[0].finalEvidence?.usage, usage);
    assert.deepEqual(deleted.usage?.total, total);
    assert.equal(deleted.usage?.unmeasuredMembers, h.attempts() + usage.unmeasuredMembers,
      "Deleting the child must preserve its unmeasured member count as well as measured totals");
  } finally { h.close(); }
});

test("each subteam is titled by its subtask first, so a long mission title cannot make siblings identical", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const objective = "Add a /health endpoint to the api returning {ok:true} with a test, and make web call it and print the result";
    const { id } = await h.create(objective);
    await h.report(1, { kind: "dispatch", summary: "One change per repository", subtasks: [plan("api-health", "api"), plan("web-health", "web")] });
    await until(() => h.get(id), mission => Boolean(teamOf(mission, "api-health") && teamOf(mission, "web-health")));
    const titles = h.created.map(item => item.request.title).sort();
    assert.deepEqual(titles.map(title => title.split(" · ")[0]), ["Subtask api-health", "Subtask web-health"]);
    assert.ok(titles.every(title => title.length <= 100 && title.includes("Add a /health endpoint")));
  } finally { h.close(); }
});

test("a coordinator with nothing to decide waits without opening an owner question, but cannot wait when nothing would wake it", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Keep the change small" });
    await h.report(2, { kind: "wait", summary: "The API subteam is still working; the direction is already in its objective" });
    const waiting = await until(() => h.get(id), mission => mission.events.some(event => /waiting for subteam progress/.test(event.text)));
    assert.deepEqual(waiting.decisions, [], "Waiting opens no owner decision");
    assert.equal(waiting.status, "working");
    await new Promise(done => setTimeout(done, 1500));
    assert.equal(h.attempts(), 2, "A wait starts no new attempt by itself");

    h.set(teamId, { status: "ready-for-review" });
    await h.report(3, { kind: "wait", summary: "Nothing to do" });
    const refusal = (await h.messages(4)).find((message: { type: string }) => message.type === "refused");
    assert.equal(refusal.kind, "wait");
    assert.match(refusal.reason, /no later attempt would start/);
    await h.report(4, { kind: "result", summary: "The API change is ready" });
    await until(() => h.get(id), mission => mission.status === "ready-for-review", 20000);
  } finally { h.close(); }
});

test("a coordinator that ends its turn without a report is replaced, so the last subtask's finish still reaches a new attempt", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One change per repository", subtasks: [plan("a", "api"), plan("b", "web")] });
    const started = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a") && teamOf(mission, "b")));
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Keep both changes small" });
    await h.report(2, { kind: "wait", summary: "Both subteams are working" });
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Mention the endpoint in the summary" });
    assert.ok((await h.messages(3)).some((message: { type: string }) => message.type === "owner-direction"));
    h.set(teamOf(started, "a")!, { status: "ready-for-review" });
    h.set(teamOf(started, "b")!, { status: "ready-for-review" });
    await h.endTurn(3);
    const fourth = await h.messages(4);
    assert.ok(fourth.some((message: { type: string; kind?: string }) => message.type === "refused" && message.kind === "missing"), "The next attempt is told the previous one filed no report");
    assert.deepEqual(fourth.filter((message: { type: string }) => message.type === "subtask-finished").map((message: { subtaskId: string }) => message.subtaskId).sort(), ["a", "b"]);
    assert.ok(h.get(id).events.some(event => /missing report was refused: Your previous attempt ended without a mission report/.test(event.text)));
    await h.report(4, { kind: "result", summary: "Both repositories are ready; the endpoint is GET /health" });
    await until(() => h.get(id), mission => mission.status === "ready-for-review", 20000);
  } finally { h.close(); }
});

test("a second coordinator attempt resumes the confirmed native conversation with a delta prompt", { timeout: 30000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    const first = await h.attempt(1);
    assert.equal(first.request.continuation?.mode, "start");
    await h.confirmNative(1);
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")));
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Check the new endpoint" });

    const second = await h.attempt(2);
    assert.equal(second.request.continuation?.mode, "resume");
    assert.equal(second.request.continuation?.nativeSessionId, first.request.continuation?.nativeSessionId);
    assert.match(second.prompt, /Mission state:/);
    assert.match(second.prompt, /Check the new endpoint/);
    assert.doesNotMatch(second.prompt, /Repositories in this project/);
  } finally { h.close(); }
});

test("a failed coordinator resume restores consumed messages and starts with the full prompt", { timeout: 30000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.confirmNative(1);
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")));
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "First direction" });
    const resumed = await h.attempt(2);
    assert.equal(resumed.request.continuation?.mode, "resume");
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Second direction" });
    const refusalsBefore = h.refusals(id);
    await h.exitWithoutNative(2);

    const fallback = await h.attempt(3);
    assert.equal(fallback.request.continuation?.mode, "start");
    assert.notEqual(fallback.request.continuation?.nativeSessionId, resumed.request.continuation?.nativeSessionId);
    assert.match(fallback.prompt, /Repositories in this project/);
    assert.deepEqual((await h.messages(3)).filter((message: { type: string }) => message.type === "owner-direction").map((message: { text: string }) => message.text),
      ["First direction", "Second direction"]);
    assert.equal((await h.messages(3)).some((message: { type: string; kind?: string }) => message.type === "refused" && message.kind === "missing"), false);
    await until(() => h.get(id), mission => mission.events.some(event => event.text === "The coordinator's conversation could not be resumed; a fresh attempt starts with the full mission state."));
    assert.equal(h.refusals(id), refusalsBefore);
    assert.ok(!h.get(id).events.some(event => /missing report was refused/.test(event.text)));
  } finally { h.close(); }
});

test("a subtask with two same-repository predecessors starts from the later run's head", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "Layered changes", subtasks: [plan("a", "api"), plan("a2", "api"), plan("w", "web", ["a"]), plan("b", "api", ["w", "a", "a2"])] });
    const first = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")));
    assert.equal(h.created[0].options?.baseRunId, undefined, "The first subtask starts from the repository");
    assert.deepEqual(first.subtasks.find(subtask => subtask.id === "a2")?.dependsOn, ["a"]);
    assert.ok(first.events.some(event => /added same-repository dependencies/i.test(event.text) && event.text.includes("a2 depends on a")));
    h.set(teamOf(first, "a")!, { status: "ready-for-review" });
    const second = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a2") && teamOf(mission, "w")));
    const options = (subtaskId: string) => h.created.find(item => item.request.requestId === teamOf(h.get(id), subtaskId))!.options;
    assert.equal(options("a2")?.baseRunId, teamOf(second, "a"));
    assert.equal(options("w")?.baseRunId, undefined, "Work in another repository is not a base");
    h.set(teamOf(second, "w")!, { status: "ready-for-review" });
    h.set(teamOf(second, "a2")!, { status: "ready-for-review" });
    await until(() => h.get(id), mission => Boolean(teamOf(mission, "b")));
    assert.equal(options("b")?.baseRunId, teamOf(second, "a2"), "b builds on a2, which already includes a");
    assert.match(h.created.at(-1)!.request.objective, /starts from the finished work of subtask a2/);
  } finally { h.close(); }
});

test("a no-change predecessor keeps the latest reviewed same-repository run as the base", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "Review an API change, then continue", subtasks: [
      plan("reviewed", "api"), plan("no-change", "api"), plan("after", "api"),
    ] });
    const first = await until(() => h.get(id), mission => Boolean(teamOf(mission, "reviewed")));
    const reviewedTeamId = teamOf(first, "reviewed")!;
    h.set(reviewedTeamId, { status: "ready-for-review" });

    const second = await until(() => h.get(id), mission => Boolean(teamOf(mission, "no-change")));
    const noChangeTeamId = teamOf(second, "no-change")!;
    h.set(noChangeTeamId, { status: "no-change" });

    const third = await until(() => h.get(id), mission => Boolean(teamOf(mission, "after")));
    const afterTeamId = teamOf(third, "after")!;
    assert.equal(h.created.find(item => item.request.requestId === afterTeamId)?.options?.baseRunId, reviewedTeamId);
  } finally { h.close(); }
});

test("same-repository subtasks dispatched later are chained and start from the earlier subtask's head", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "Start the API change", subtasks: [plan("first", "api")] });
    const first = await until(() => h.get(id), mission => Boolean(teamOf(mission, "first")));
    const firstTeamId = teamOf(first, "first")!;

    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Add another API change after the first." });
    await h.attempt(2);
    await h.report(2, { kind: "dispatch", summary: "Follow up in the same repository", subtasks: [plan("second", "api"), plan("third", "api")] });
    const chained = await until(() => h.get(id), mission => Boolean(mission.subtasks.find(subtask => subtask.id === "third")));
    const second = chained.subtasks.find(subtask => subtask.id === "second")!;
    const third = chained.subtasks.find(subtask => subtask.id === "third")!;
    assert.deepEqual(second.dependsOn, ["first"]);
    assert.equal(second.status, "queued");
    assert.deepEqual(third.dependsOn, ["second"], "The second plan in this dispatch follows the first same-repository plan");
    assert.equal(third.status, "queued");
    assert.ok(chained.events.some(event => /added same-repository dependencies/i.test(event.text) &&
      event.text.includes("second depends on first") && event.text.includes("third depends on second")));

    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Continue with the accepted dependency chain." });
    const state = await h.state(3);
    assert.deepEqual(state.subtasks.find((subtask: { id: string }) => subtask.id === "second")?.dependsOn, ["first"]);
    assert.deepEqual(state.subtasks.find((subtask: { id: string }) => subtask.id === "third")?.dependsOn, ["second"]);

    h.set(firstTeamId, { status: "ready-for-review" });
    const launched = await until(() => h.get(id), mission => Boolean(teamOf(mission, "second")));
    const secondTeamId = teamOf(launched, "second")!;
    assert.equal(h.created.find(item => item.request.requestId === secondTeamId)?.options?.baseRunId, firstTeamId);
    h.set(secondTeamId, { status: "ready-for-review" });
    const thirdLaunched = await until(() => h.get(id), mission => Boolean(teamOf(mission, "third")));
    const thirdTeamId = teamOf(thirdLaunched, "third")!;
    assert.equal(h.created.find(item => item.request.requestId === thirdTeamId)?.options?.baseRunId, secondTeamId);
  } finally { h.close(); }
});

test("a coordinator cannot wait past a subteam decision it has not handled, or behind a repository only a paused run holds", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    h.runs.set("paused-web", { id: "paused-web", projectId: "web", missionId: "", status: "paused", revision: 1, decisions: [], updatedAt: new Date().toISOString() });
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "The API, then the web client", subtasks: [plan("a", "api"), plan("b", "web", ["a"])] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    const decisionId = randomUUID();
    h.set(teamId, { status: "needs-input", decisions: [{ id: decisionId, memberId: randomUUID(), revision: 1, question: "Which format?", options: [], createdAt: new Date().toISOString() }] });
    assert.ok((await h.messages(2)).some((message: { type: string }) => message.type === "child-decision"));
    await h.report(2, { kind: "wait", summary: "The API subteam is working" });
    const open = (await h.messages(3)).find((message: { type: string }) => message.type === "refused");
    assert.equal(open.kind, "wait");
    assert.equal(open.reason, `Decision ${decisionId} of subtask a is still open. Answer it with answer-child, ask the owner with question, or cancel the subtask.`);
    await h.report(3, { kind: "answer-child", subtaskId: "a", decisionId, text: "JSON" });
    await waitFor(async () => h.answers.length, count => count === 1, 20000);

    h.set(teamId, { status: "ready-for-review" });
    const fourth = await h.messages(4);
    assert.ok(fourth.some((message: { type: string; subtaskId?: string }) => message.type === "subtask-finished" && message.subtaskId === "a"));
    assert.ok(fourth.some((message: { type: string; teamId?: string }) => message.type === "repository-held" && message.teamId === "paused-web"));
    assert.equal(h.get(id).subtasks[1].status, "queued");
    await h.report(4, { kind: "wait", summary: "Subtask b is queued" });
    const held = (await h.messages(5)).find((message: { type: string }) => message.type === "refused");
    assert.equal(held.kind, "wait");
    assert.match(held.reason, /no later attempt would start/);
  } finally { h.close(); }
});

test("a coordinator still working after an earlier turn-end is not stopped when its screen goes quiet", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.continueAfterTurnEnd(1);
    assert.equal(await h.quietScreen(1), "turn-finished");
    await new Promise(done => setTimeout(done, 1500));
    assert.equal(await h.stops(1), 0, "The working coordinator is not stopped");
    assert.equal(h.attempts(), 1);
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const started = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")));
    assert.ok(!started.events.some(event => /missing report was refused/.test(event.text)));
  } finally { h.close(); }
});

test("a report filed while a missed-report stop is still pending is applied, not charged as missing", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.holdStop(1);
    await h.endTurn(1, new Date(Date.now() - 10000));
    await waitFor(() => h.stops(1), count => count > 0, 20000);
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    await new Promise(done => setTimeout(done, 1000));
    await h.releaseStop(1);
    const started = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")), 20000);
    assert.ok(!started.events.some(event => /missing report was refused/.test(event.text)));
    await new Promise(done => setTimeout(done, 1000));
    assert.equal(h.attempts(), 1, "The applied report leaves nothing to wake a new attempt");
  } finally { h.close(); }
});

test("a wait filed on the tick that resumes a paused subteam is accepted", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    await h.missions.pause(id, { requestId: randomUUID(), revision: h.get(id).revision });
    await until(() => h.get(id), mission => mission.subtasks[0].teamStatus === "paused");
    h.holdResume();
    await h.missions.resume(id, { requestId: randomUUID(), revision: h.get(id).revision });
    assert.ok((await h.messages(2)).some((message: { type: string }) => message.type === "resumed"));
    await h.holdStop(2);
    await h.report(2, { kind: "wait", summary: "The API subteam resumes" });
    await new Promise(done => setTimeout(done, 1000));
    assert.equal(h.runs.get(teamId)!.status, "paused", "The resume has not reached the subteam yet");
    await h.releaseStopAndResume(2);
    const waiting = await until(() => h.get(id), mission => mission.events.some(event => /waiting for subteam progress|wait report was refused/.test(event.text)), 20000);
    assert.ok(!waiting.events.some(event => /wait report was refused/.test(event.text)), "The resumed subteam is working, so the wait is accepted");
  } finally { h.close(); }
});

test("a coordinator cannot wait behind a repository that a paused run holds alongside a working one", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const at = new Date().toISOString();
    h.runs.set("paused-web", { id: "paused-web", projectId: "web", missionId: "", status: "paused", revision: 1, decisions: [], updatedAt: at });
    h.runs.set("busy-web", { id: "busy-web", projectId: "web", missionId: "", status: "implementing", revision: 1, decisions: [], updatedAt: at });
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One web change", subtasks: [plan("b", "web")] });
    await until(() => h.get(id), mission => mission.subtasks.length === 1);
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Keep it small" });
    await h.report(2, { kind: "wait", summary: "Subtask b waits for the web repository" });
    const refusal = (await h.messages(3)).find((message: { type: string }) => message.type === "refused");
    assert.equal(refusal.kind, "wait");
    assert.match(refusal.reason, /no later attempt would start/);
  } finally { h.close(); }
});

test("a stopped coordinator is told once when only a paused run outside the mission holds a ready subtask's repository", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const at = new Date().toISOString();
    h.runs.set("paused-web", { id: "paused-web", projectId: "web", missionId: "", status: "paused", revision: 1, decisions: [], updatedAt: at });
    h.runs.set("busy-web", { id: "busy-web", projectId: "web", missionId: "", status: "implementing", revision: 1, decisions: [], updatedAt: at });
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One web change", subtasks: [plan("b", "web")] });
    await until(() => h.get(id), mission => mission.subtasks.length === 1);
    await new Promise(done => setTimeout(done, 1500));
    assert.equal(h.attempts(), 1, "A working holder will free the repository, so the coordinator is not woken");
    h.set("busy-web", { status: "ready-for-review" });
    const held = (await h.messages(2)).filter((message: { type: string }) => message.type === "repository-held");
    assert.deepEqual(held, [{ type: "repository-held", subtaskId: "b", repoProjectId: "web", teamId: "paused-web", teamStatus: "paused" }]);
    assert.equal(h.get(id).subtasks[0].status, "queued");
    await h.report(2, { kind: "question", question: "A paused run holds the web repository. Cancel it or resume it?", options: ["Cancel it", "Resume it"] });
    await until(() => h.get(id), mission => mission.status === "needs-input");
    await new Promise(done => setTimeout(done, 1500));
    assert.equal(h.attempts(), 2, "The same holder and status are reported once");
    h.set("paused-web", { status: "blocked" });
    assert.ok((await h.messages(3)).some((message: { type: string; teamStatus?: string }) => message.type === "repository-held" && message.teamStatus === "blocked"));
  } finally { h.close(); }
});

test("subtasks wait for a repository that another mission or a run outside any mission is using", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    h.standalone.add("web");
    const first = await h.create(), second = await h.create();
    const firstAttempt = (await h.attempt(1)).assignment.runId === first.id ? 1 : 2;
    await h.report(firstAttempt, { kind: "dispatch", summary: "Both repositories", subtasks: [plan("x", "api"), plan("y", "web")] });
    const running = await until(() => h.get(first.id), mission => Boolean(teamOf(mission, "x")));
    await h.report(3 - firstAttempt, { kind: "dispatch", summary: "The API", subtasks: [plan("z", "api")] });
    await until(() => h.get(second.id), mission => mission.subtasks.length === 1);
    await new Promise(done => setTimeout(done, 1500));
    assert.equal(h.get(second.id).subtasks[0].status, "queued", "Another mission's API subteam holds the repository");
    assert.equal(h.get(first.id).subtasks[1].status, "queued", "A run outside any mission holds the web repository");
    assert.equal(h.created.length, 1);
    h.standalone.delete("web");
    await until(() => h.get(first.id), mission => Boolean(teamOf(mission, "y")));
    h.set(teamOf(running, "x")!, { status: "ready-for-review" });
    await until(() => h.get(second.id), mission => Boolean(teamOf(mission, "z")));
  } finally { h.close(); }
});

test("messages beyond one attempt's limit wait for the next, and open subteam decisions always reach the coordinator", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    const decision = (n: number) => ({ id: randomUUID(), memberId: randomUUID(), revision: 1, question: `Question ${n}?`, options: [], createdAt: new Date().toISOString() });
    const decisions = [decision(1)];
    h.set(teamId, { status: "needs-input", decisions });
    await h.attempt(2);
    for (let n = 2; n <= 15; n++) decisions.push(decision(n));
    h.set(teamId, { decisions });
    for (let n = 1; n <= 20; n++) await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: `Direction ${n}` });
    await new Promise(done => setTimeout(done, 1500));
    await h.report(2, { kind: "answer-child", subtaskId: "a", decisionId: decisions[0].id, text: "Yes" });
    const third = await h.messages(3);
    assert.equal(third.length, 30);
    assert.match((await h.attempt(3)).prompt, /4 more messages are waiting/);
    const open = (await h.state(3)).openChildDecisions;
    assert.deepEqual(open.map((item: { decisionId: string }) => item.decisionId), decisions.map(item => item.id), "Every unanswered subteam decision is listed from durable state");
    assert.equal(open[0].answerPendingBy, "coordinator");
    await h.report(3, { kind: "answer-child", subtaskId: "a", decisionId: decisions[1].id, text: "No" });
    const delivered = [...third, ...await h.messages(4)];
    assert.equal(delivered.length, 34);
    assert.deepEqual(delivered.filter((message: { type: string }) => message.type === "child-decision").map((message: { decisionId: string }) => message.decisionId).sort(),
      decisions.slice(1).map(item => item.id).sort());
    assert.equal(delivered.filter((message: { type: string }) => message.type === "owner-direction").length, 20);
    await waitFor(async () => h.answers.length, count => count === 2, 20000);
    assert.ok(h.answers.every(answer => answer.by === "coordinator"));
  } finally { h.close(); }
});

test("a full prompt lists only the new owner direction whose message it delivers; one queued past the message limit waits for its message", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    const decision = (n: number) => ({ id: randomUUID(), memberId: randomUUID(), revision: 1, question: `Question ${n}?`, options: [], createdAt: new Date().toISOString() });
    const decisions = [decision(1)];
    h.set(teamId, { status: "needs-input", decisions });
    await h.attempt(2);
    for (let n = 2; n <= 17; n++) decisions.push(decision(n));
    h.set(teamId, { decisions });
    await new Promise(done => setTimeout(done, 1500));
    const directions = Array.from({ length: 20 }, (_, index) => `Direction ${index + 1}`);
    for (const text of directions) await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text });
    await h.report(2, { kind: "answer-child", subtaskId: "a", decisionId: decisions[0].id, text: "Yes" });

    const sent = (messages: PromptMessage[]) => messages.filter(message => message.type === "owner-direction").map(message => message.text!);
    const listed = (prompt: string, text: string) => new RegExp(`${text}(?!\\d)`).test(prompt);
    const third = await h.attempt(3), now = sent((await h.messages(3)) as PromptMessage[]);
    assert.ok(now.length > 0 && now.length < 20, "Some directions wait behind the message limit");
    for (const text of directions) assert.equal(listed(third.prompt, text), now.includes(text), `${text} is listed only with its message`);

    await h.report(3, { kind: "answer-child", subtaskId: "a", decisionId: decisions[1].id, text: "No" });
    const fourth = (await h.attempt(4)).prompt, later = sent((await h.messages(4)) as PromptMessage[]);
    assert.deepEqual(later, directions.filter(text => !now.includes(text)));
    const earlierAt = fourth.indexOf("Directions that earlier coordinator attempts already received"), newAt = fourth.indexOf("Directions that no earlier attempt received:");
    assert.ok(earlierAt >= 0 && newAt > earlierAt);
    for (const text of now) assert.ok(fourth.search(new RegExp(`${text}(?!\\d)`)) > earlierAt && fourth.search(new RegExp(`${text}(?!\\d)`)) < newAt, `${text} is under the received heading`);
    for (const text of later) assert.ok(fourth.search(new RegExp(`${text}(?!\\d)`)) > newAt, `${text} is under the new heading`);
  } finally { h.close(); }
});

test("a coordinator forwards owner direction to a running subteam, held while it is paused and refused for queued work", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "API first, then web", subtasks: [plan("a", "api"), plan("b", "web", ["a"])] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    h.set(teamId, { status: "paused" });
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Return JSON, not text" });
    assert.ok((await h.messages(2)).some((message: { type: string }) => message.type === "owner-direction"));
    await h.report(2, { kind: "steer-subtask", subtaskId: "a", text: "The owner wants JSON responses" });
    await until(() => h.get(id), mission => mission.events.some(event => /sent direction to subtask a/.test(event.text)));
    await new Promise(done => setTimeout(done, 1200));
    assert.deepEqual(h.steers, [], "A paused subteam is not restarted by forwarded direction");
    h.set(teamId, { status: "implementing" });
    await until(() => h.steers, steers => steers.length === 1);
    assert.deepEqual(h.steers, [{ teamId, text: "The owner wants JSON responses" }]);
    await until(() => h.get(id), mission => mission.events.some(event => /Subtask a received the coordinator's direction/.test(event.text)));

    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Label the web button Check health" });
    await h.report(3, { kind: "steer-subtask", subtaskId: "b", text: "Label the button Check health" });
    await until(() => h.get(id), mission => mission.events.some(event => /steer-subtask report was refused: Subtask b has no running or blocked subteam/.test(event.text)));

    h.limitSteering();
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Also log each request" });
    await h.report(4, { kind: "steer-subtask", subtaskId: "a", text: "Log each request" });
    const refused = (await h.messages(5)).find((message: { type: string; kind?: string }) => message.type === "refused" && message.kind === "steer-subtask");
    assert.match(refused.reason, /steering limit/, "A subteam's refusal wakes the coordinator with the reason");
    assert.equal(h.steers.length, 1);
  } finally { h.close(); }
});

test("a steer whose reply was lost replays its request instead of steering the subteam twice", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Return JSON" });
    h.loseNextSteerReply();
    await h.report(2, { kind: "steer-subtask", subtaskId: "a", text: "The owner wants JSON responses" });
    await until(() => h.get(id), mission => mission.events.some(event => /Subtask a received the coordinator's direction/.test(event.text)));
    await new Promise(done => setTimeout(done, 1200));
    assert.equal(h.steers.length, 1, "The retry replays the recorded request rather than sending a second direction");
    assert.equal(h.runs.get(teamId)!.revision, 2);
  } finally { h.close(); }
});

test("direction for a blocked subteam waits while the mission is paused, and is delivered after it resumes", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    h.set(teamId, { status: "blocked" });
    assert.ok((await h.messages(2)).some((message: { type: string; status?: string }) => message.type === "subtask-finished" && message.status === "blocked"));
    h.holdSteers(true);
    await h.report(2, { kind: "steer-subtask", subtaskId: "a", text: "Use the cached client; it is allowed" });
    await until(() => h.get(id), mission => mission.events.some(event => /sent direction to subtask a/.test(event.text)));
    await h.missions.pause(id, { requestId: randomUUID(), revision: h.get(id).revision });
    h.holdSteers(false);
    await new Promise(done => setTimeout(done, 1500));
    assert.deepEqual(h.steers, [], "A paused mission does not restart its blocked subteam");
    assert.equal(h.runs.get(teamId)!.status, "blocked");
    await h.missions.resume(id, { requestId: randomUUID(), revision: h.get(id).revision });
    await until(() => h.steers, steers => steers.length === 1);
    assert.equal(h.runs.get(teamId)!.status, "planning");
  } finally { h.close(); }
});

for (const recoveryPhase of ["planning", "delivering"] as const) test(`a mission blocked report waits for bounded subteam recovery during ${recoveryPhase} without starting retry attempts`, { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    const teamId = teamOf(await until(() => h.get(id), mission => Boolean(teamOf(mission, "a"))), "a")!;
    const decision = { id: randomUUID(), memberId: randomUUID(), revision: 1, question: "Should the API stay backward compatible?", options: ["Yes", "No"], createdAt: new Date().toISOString() };
    h.set(teamId, { status: "needs-input", decisions: [decision] });
    await h.attempt(2);
    h.set(teamId, { status: recoveryPhase, recovery: { attempts: 1, status: "planning", source: {
      code: "agent-blocked", memberId: decision.memberId, revision: 1, reportKind: "blocked", reason: "The worker found a routine implementation issue.", at: new Date().toISOString(),
    } } });

    await h.report(2, { kind: "blocked", summary: "The API change is blocked." });
    const deferred = await until(() => h.get(id), mission => mission.status === "blocked" || mission.events.some(event => /blocked report was deferred/.test(event.text)));
    assert.ok(deferred.events.some(event => /blocked report was deferred/.test(event.text)), "The active subteam recovery defers a stale mission-level blocker");
    assert.equal(deferred.status, "working");
    assert.equal(h.runs.get(teamId)?.status, recoveryPhase, "The child remains supervised during its repair window");
    await new Promise(done => setTimeout(done, 1200));
    assert.equal(h.attempts(), 2, "A deferred report does not immediately wake the same coordinator into a refusal loop");

    h.set(teamId, { status: "blocked", recovery: { attempts: 2, status: "exhausted", source: {
      code: "agent-blocked", memberId: decision.memberId, revision: 1, reportKind: "blocked", reason: "The bounded recovery was exhausted.", at: new Date().toISOString(),
    } } });
    await h.attempt(3);
    const deferredNote = (await h.messages(3)).find((message: { type: string; kind?: string }) => message.type === "refused" && message.kind === "blocked");
    assert.match(deferredNote?.reason ?? "", /The API change is blocked/, "The next attempt retains the original report alongside the exhausted child state");
    await h.report(3, { kind: "blocked", summary: "The bounded recovery could not resolve the issue." });
    assert.equal((await until(() => h.get(id), mission => mission.status === "blocked")).status, "blocked",
      "A coordinator can still report a terminal blocker after recovery is exhausted");
  } finally { h.close(); }
});

test("three directions in a row that subteams refuse block the mission like other refused reports", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API change", subtasks: [plan("a", "api")] });
    await until(() => h.get(id), mission => Boolean(teamOf(mission, "a")));
    h.limitSteering();
    await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: "Log each request" });
    for (const n of [2, 3, 4]) await h.report(n, { kind: "steer-subtask", subtaskId: "a", text: "Log each request" });
    const blocked = await until(() => h.get(id), mission => mission.status === "blocked", 20000);
    assert.match(blocked.reason ?? "", /refused three times in a row.*steering limit/);
  } finally { h.close(); }
});

test("a direction delivered between refused ones resets the refusal count in delivery order", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One change per repository", subtasks: [plan("a", "api"), plan("b", "web")] });
    const started = await until(() => h.get(id), mission => Boolean(teamOf(mission, "a") && teamOf(mission, "b")));
    h.limitSteering([teamOf(started, "a")!]);
    h.holdSteers(true);
    for (const [n, subtaskId] of [[2, "a"], [3, "b"], [4, "a"], [5, "a"]] as const) {
      await h.missions.steer(id, { requestId: randomUUID(), revision: h.get(id).revision, text: `Direction ${n}` });
      await h.report(n, { kind: "steer-subtask", subtaskId, text: `Direction ${n}` });
      await until(() => h.get(id), mission => mission.events.filter(event => /sent direction to subtask/.test(event.text)).length === n - 1);
    }
    h.holdSteers(false);
    await until(() => h.steers, steers => steers.length === 1);
    await new Promise(done => setTimeout(done, 1500));
    assert.notEqual(h.get(id).status, "blocked", "Only two refusals follow the delivered direction");
    assert.equal(h.get(id).events.filter(event => /steer-subtask report was refused/.test(event.text)).length, 3);
  } finally { h.close(); }
});
