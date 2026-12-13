import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { inProcessHost, waitFor } from "./helpers.js";
import { socketPath } from "../packages/host/src/ipc.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { Manager } from "../packages/host/src/manager.js";
import { TeamError, TeamService } from "../packages/host/src/teams.js";
import { MissionService, missionBoard, type ProjectGroupLookup } from "../packages/host/src/missions.js";
import { createMissionReportEnvelope } from "../packages/host/src/team-report-client.js";
import { missionFollowUpPromptWithMessageCount, missionPromptWithMessageCount, type MissionOpenChildDecision, type MissionMessage } from "../packages/host/src/team-prompts.js";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { git, lineup, missionHarness as harness, scriptedMissionHarness as scripted } from "./mission-harness.js";
import type { Config, Session } from "../packages/host/src/types.js";
import type { CreateTeam, TeamAssignment, TeamView } from "../packages/host/src/team-types.js";
import type { CreateMission, Mission } from "../packages/host/src/mission-types.js";
import { initialAttention } from "@infinite/attention";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { EventOutbox } from "../packages/host/src/evidence/outbox.js";
import { configurationModule, configurationProjector } from "../packages/host/src/configuration-store.js";
import { outcomeProjector } from "../packages/host/src/outcome-projector.js";
import { outcomeModule, runOutcomes } from "../packages/host/src/outcome-store.js";
import { queryRollup } from "../packages/host/src/outcome-reads.js";
import { teamReportSchema } from "../packages/host/src/team-types.js";
import { missionReportSchema, recordedMissionReportSchema } from "../packages/host/src/mission-types.js";

const until = <T>(read: () => T, accepts: (value: T) => boolean, timeout = 60000) => waitFor(async () => read(), accepts, timeout);
const plan = (id: string, repoProjectId: string, dependsOn: string[] = []) =>
  ({ id, repoProjectId, title: `Subtask ${id}`, objective: `Do ${id}`, size: "solo" as const, parallelism: 1, dependsOn });
const teamOf = (mission: Mission, subtaskId: string) => mission.subtasks.find(item => item.id === subtaskId)?.teamId;
const standaloneRequest = (projectId: string): CreateTeam => ({
  requestId: randomUUID(), projectId, provider: "claude", useConfiguredLineup: true,
  title: "Standalone run", objective: "Make an independent repository change", parallelism: 1,
});

function missionCheckoutAdmission(primaryReady: boolean) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mission-checkouts-")));
  const project = (id: string) => { const path = join(root, id); mkdirSync(path); return path; };
  const api = project("api"), apiAlt = project("api-alt");
  const checks = [{ command: process.execPath, args: ["-e", "0"] }];
  const config: Config = { port: 0, origin: "http://127.0.0.1", keyFile: join(root, "key"), stateDir: join(root, "state"), runDir: join(root, "run"), tokens: [],
    environment: "local", enableDemo: false, maxSessions: 24, agents: { claude: { command: process.execPath, args: [] } },
    projects: [
      { id: "api", name: "API", path: api, ...(primaryReady ? { team: { checks } } : {}) },
      { id: "api-alt", name: "API alternate", path: apiAlt, team: { checks } },
    ], teams: { workspaceDir: join(root, "teams"), lineup } };
  const at = new Date().toISOString();
  const groups: ProjectGroupLookup = { get: id => {
    if (id !== "shop") throw new TeamError(404, "project-group-not-found", "This project does not exist.");
    return { id, name: "Shop", kind: "owner", hidden: false, implicit: false, revision: 1, createdAt: at, updatedAt: at,
      repos: [
        { projectId: "api", name: "API", path: api, checkouts: [
          { projectId: "api", name: "API", path: api, primary: true, teamReady: primaryReady },
          { projectId: "api-alt", name: "API alternate", path: apiAlt, primary: false, teamReady: true },
        ] },
      ] };
  } };
  const teams = { useMissionReservations() {}, useMissionReviews() {}, isActiveRun() { return false; } };
  const missions = new MissionService(config, randomBytes(32), {} as Manager, teams as unknown as TeamService, groups);
  return { missions, close: () => { missions.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("mission-managed sessions refuse direct human input but keep answers, reads, and standalone access", { timeout: 60000 }, async () => {
  const host = await inProcessHost();
  const workers: ReturnType<typeof createNetServer>[] = [];
  const workerRequests: { sessionId: string; request: Record<string, unknown> }[] = [];
  const missionId = randomUUID(), subteamId = randomUUID(), standaloneId = randomUUID();
  const coordinatorId = randomUUID(), subteamSessionId = randomUUID(), standaloneSessionId = randomUUID(), ordinarySessionId = randomUUID();
  const refusal = { error: "This session is run by its mission coordinator. Talk to the coordinator from the mission.", code: "mission-managed" };
  const lease = { id: randomUUID(), label: "Test owner", expiresAt: Date.now() + 30000 };
  const assignment = (runId: string, role: TeamAssignment["role"], memberId = randomUUID()): TeamAssignment => ({ runId, memberId, revision: 1, role });
  const sessions: Session[] = [
    { id: coordinatorId, team: assignment(missionId, "mission-coordinator"), provider: "demo", title: "Coordinator", projectId: "rehearsal", cwd: host.config.projects[0].path, createdAt: new Date().toISOString(), status: "running", contextVersion: 0, context: "", initialPrompt: "", runtime: { id: randomUUID(), location: "local", transport: "pty" } },
    { id: subteamSessionId, team: { ...assignment(subteamId, "implementer"), taskId: "api" }, provider: "demo", title: "Subteam member", projectId: "rehearsal", cwd: host.config.projects[0].path, createdAt: new Date().toISOString(), status: "running", contextVersion: 0, context: "", initialPrompt: "", runtime: { id: randomUUID(), location: "local", transport: "pty", nativeUi: "opencode" } },
    { id: standaloneSessionId, team: { ...assignment(standaloneId, "implementer"), taskId: "api" }, provider: "demo", title: "Standalone member", projectId: "rehearsal", cwd: host.config.projects[0].path, createdAt: new Date().toISOString(), status: "running", contextVersion: 0, context: "", initialPrompt: "", runtime: { id: randomUUID(), location: "local", transport: "pty" } },
    { id: ordinarySessionId, provider: "demo", title: "Ordinary session", projectId: "rehearsal", cwd: host.config.projects[0].path, createdAt: new Date().toISOString(), status: "running", contextVersion: 0, context: "", initialPrompt: "", runtime: { id: randomUUID(), location: "local", transport: "pty" } },
  ];
  const state = { status: "running", pid: 123, seq: 1, screen: "", attention: initialAttention(new Date().toISOString(), false), capabilities: { inputControl: 1 }, control: lease };
  let providerPromptOpen = false;
  const currentState = () => providerPromptOpen
    ? { ...state, attention: { ...state.attention, state: "needs-you" as const } }
    : state;
  try {
    assert.throws(() => host.teams.missionIdOf(randomUUID()), error => error instanceof TeamError && error.code === "team-not-found");
    host.teams.get = (id: string) => {
      if (id === subteamId) throw new Error("Team tracking update failed while building a view");
      return { id, title: "Standalone team" } as ReturnType<typeof host.teams.get>;
    };
    host.teams.missionIdOf = (id: string) => id === subteamId ? missionId : undefined;
    for (const session of sessions) {
      const directory = join(host.config.stateDir, "sessions", session.id);
      mkdirSync(directory, { recursive: true });
      mkdirSync(join(directory, "events"), { recursive: true });
      writeSealed(join(directory, "meta.sealed"), host.manager.key, `${session.id}:meta`, { session, fingerprint: "fixture" });
      const worker = createNetServer(socket => {
        let text = "";
        socket.on("error", () => {});
        socket.on("data", chunk => {
          text += chunk.toString();
          const end = text.indexOf("\n");
          if (end < 0) return;
          const request = JSON.parse(text.slice(0, end));
          workerRequests.push({ sessionId: session.id, request });
          const result = request.op === "state" ? currentState()
            : request.op === "control" ? request.action === "release" ? null : lease
              : { requestId: request.requestId, state: "delivered", seq: 2 };
          socket.end(JSON.stringify({ result }) + "\n");
        });
      });
      await new Promise<void>((resolve, reject) => { worker.once("error", reject); worker.listen(socketPath(host.config, session.id), resolve); });
      workers.push(worker);
    }

    const listed = await host.fetchApi("/sessions");
    assert.equal(listed.status, 200);
    const rows = new Map(listed.body.sessions.map((session: { id: string }) => [session.id, session]));
    assert.deepEqual((rows.get(coordinatorId) as any).managedBy, { kind: "mission", missionId });
    assert.deepEqual((rows.get(subteamSessionId) as any).managedBy, { kind: "mission", missionId, teamId: subteamId });
    assert.equal("managedBy" in (rows.get(standaloneSessionId) as object), false);
    assert.equal("managedBy" in (rows.get(ordinarySessionId) as object), false);
    assert.deepEqual((await host.fetchApi(`/sessions/${subteamSessionId}`)).body.managedBy, { kind: "mission", missionId, teamId: subteamId });

    const roles = ["owner", "controller", "viewer"] as const;
    for (const sessionId of [coordinatorId, subteamSessionId]) {
      for (const role of roles) {
        const response = await host.fetchApi(`/sessions/${sessionId}/input`, role, { requestId: randomUUID(), text: "direct input" });
        assert.equal(response.status, 409, `${role} input to ${sessionId}`);
        assert.deepEqual(response.body, refusal);
      }
    }
    const encodedSubteamId = `%${subteamSessionId.charCodeAt(0).toString(16).padStart(2, "0")}${subteamSessionId.slice(1)}`;
    for (const path of [
      `/sessions/${subteamSessionId}/input/`,
      `/sessions/${subteamSessionId}/INPUT`,
      `/sessions/${encodedSubteamId}/input`,
    ]) {
      const response = await host.fetchApi(path, "owner", { requestId: randomUUID(), text: "path variant input" });
      assert.equal(response.status, 409, `${path} cannot bypass the route guard`);
      assert.deepEqual(response.body, refusal);
    }
    for (const role of roles) {
      for (const [suffix, body] of [
        ["key", { requestId: randomUUID(), key: "enter" }],
        ["raw", { requestId: randomUUID(), text: "native bytes" }],
        ["stop", { requestId: randomUUID() }],
        ["resume", { requestId: randomUUID() }],
      ] as const) {
        const response = await host.fetchApi(`/sessions/${subteamSessionId}/${suffix}`, role, body);
        assert.equal(response.status, 409, `${role} ${suffix}`);
        assert.deepEqual(response.body, refusal);
      }
      const claim = await host.fetchApi(`/sessions/${subteamSessionId}/control`, role, { action: "claim" });
      assert.equal(claim.status, 409, `${role} control claim`);
      assert.deepEqual(claim.body, refusal);
      const native = await host.fetchApi(`/sessions/${subteamSessionId}/native`, role);
      assert.equal(native.status, 409, `${role} native attach`);
      assert.deepEqual(native.body, refusal);
      const opencode = await host.fetchApi(`/sessions/${subteamSessionId}/opencode/session/${randomUUID()}/prompt_async`, role, { parts: [] });
      assert.equal(opencode.status, 409, `${role} OpenCode attach`);
      assert.deepEqual(opencode.body, refusal);
    }
    const opencodeRead = await host.fetchApi(`/sessions/${subteamSessionId}/opencode/session/${randomUUID()}/event`, "owner", undefined, {}, "GET");
    assert.equal(opencodeRead.status, 409, "OpenCode attachment reads are also closed for managed sessions");
    assert.deepEqual(opencodeRead.body, refusal);
    const trailingClaim = await host.fetchApi(`/sessions/${subteamSessionId}/control/`, "owner", { action: "claim" });
    assert.equal(trailingClaim.status, 409, "a trailing slash cannot bypass the claim guard");
    assert.deepEqual(trailingClaim.body, refusal);

    providerPromptOpen = true;
    const scopedRequestOffset = workerRequests.length;
    const clientId = randomUUID();
    const promptClaim = await host.fetchApi(`/sessions/${subteamSessionId}/control`, "owner", { action: "claim" }, { "X-Infinite-Client": clientId });
    assert.equal(promptClaim.status, 200, "a managed session can claim control while a provider prompt is open");
    const promptLease = promptClaim.body.control.id as string;
    const promptHeaders = { "X-Infinite-Client": clientId, "X-Infinite-Control": promptLease };
    for (const [suffix, body] of [
      ["input", { requestId: randomUUID(), text: "provider prompt input" }],
      ["key", { requestId: randomUUID(), key: "enter" }],
      ["raw", { requestId: randomUUID(), text: "provider prompt bytes" }],
    ] as const) {
      const response = await host.fetchApi(`/sessions/${subteamSessionId}/${suffix}`, "owner", body, promptHeaders);
      assert.equal(response.status, 200, `${suffix} is available while the provider prompt is open`);
      assert.equal(response.body.state, "delivered");
    }
    const scopedWrites = workerRequests.slice(scopedRequestOffset).filter(({ sessionId, request }) => sessionId === subteamSessionId && ["input", "key", "raw"].includes(String(request.op)));
    assert.equal(scopedWrites.length, 3);
    for (const { request } of scopedWrites) {
      assert.equal(request.leaseId, promptLease, "prompt fallback preserves normal worker lease fencing");
      assert.ok(request.actor);
    }
    for (const { path, body, method } of [
      { path: `/sessions/${subteamSessionId}/stop`, body: { requestId: randomUUID() } },
      { path: `/sessions/${subteamSessionId}/resume`, body: { requestId: randomUUID() } },
      { path: `/sessions/${subteamSessionId}/native`, method: "GET" },
      { path: `/sessions/${subteamSessionId}/opencode/session/${randomUUID()}/prompt_async`, body: { parts: [] } },
    ]) {
      const response = await host.fetchApi(path, "owner", body, {}, method);
      assert.equal(response.status, 409, `${path} remains refused while a provider prompt is open`);
      assert.deepEqual(response.body, refusal);
    }
    providerPromptOpen = false;
    for (const [suffix, body] of [
      ["input", { requestId: randomUUID(), text: "after prompt closed" }],
      ["key", { requestId: randomUUID(), key: "enter" }],
      ["raw", { requestId: randomUUID(), text: "after prompt closed" }],
    ] as const) {
      const response = await host.fetchApi(`/sessions/${subteamSessionId}/${suffix}`, "owner", body, promptHeaders);
      assert.equal(response.status, 409, `${suffix} returns to the mission-managed refusal after the prompt closes`);
      assert.deepEqual(response.body, refusal);
    }

    providerPromptOpen = true;
    const wsUrl = new URL(`/api/sessions/${subteamSessionId}/native?client=${randomUUID()}&lease=${randomUUID()}`, host.origin);
    wsUrl.protocol = "ws:";
    const websocketResponse = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const socket = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${host.tokens.owner}` } });
      const timer = setTimeout(() => { socket.terminate(); reject(new Error("Native WebSocket did not refuse the managed session")); }, 3000);
      socket.on("error", error => { if (socket.readyState !== WebSocket.CLOSED) { clearTimeout(timer); reject(error); } });
      socket.once("open", () => { clearTimeout(timer); socket.terminate(); reject(new Error("Managed native WebSocket unexpectedly opened")); });
      socket.once("unexpected-response", (_request, response) => {
        let body = "";
        response.on("data", chunk => { body += chunk.toString(); });
        response.on("end", () => { clearTimeout(timer); socket.terminate(); resolve({ status: response.statusCode ?? 0, body }); });
      });
    });
    assert.equal(websocketResponse.status, 409);
    assert.deepEqual(JSON.parse(websocketResponse.body), refusal);
    providerPromptOpen = false;

    const closedClaimId = randomUUID(), openClaimId = randomUUID(), inputRequestId = randomUUID(), rawRequestId = randomUUID(), closedInputId = randomUUID();
    const terminalFrames = await new Promise<{ sawState: boolean; closedClaim: unknown; openClaim: any; input: any; raw: any; closedInput: unknown }>((resolve, reject) => {
      const url = new URL(`/api/sessions/${subteamSessionId}/terminal?after=0`, host.origin);
      url.protocol = "ws:";
      const socket = new WebSocket(url);
      let sawState = false;
      let sentClosedClaim = false, sentOpenClaim = false, sentPromptWrites = false, sentClosedInput = false;
      let openedLease: string | undefined;
      let closedClaim: unknown, openClaim: any, input: any, raw: any;
      const timer = setTimeout(() => { socket.terminate(); reject(new Error("Managed terminal prompt-scoped frames did not complete")); }, 5000);
      socket.once("open", () => socket.send(JSON.stringify({ token: host.tokens.owner, clientId: randomUUID() })));
      socket.on("message", data => {
        const frame = JSON.parse(data.toString());
        sawState ||= Boolean(frame.state);
        if (frame.state && !sentClosedClaim) {
          sentClosedClaim = true;
          socket.send(JSON.stringify({ op: "control", requestId: closedClaimId, action: "claim" }));
        }
        if (frame.refusal?.requestId === closedClaimId && !sentOpenClaim) {
          closedClaim = frame.refusal;
          providerPromptOpen = true;
          sentOpenClaim = true;
          socket.send(JSON.stringify({ op: "control", requestId: openClaimId, action: "claim" }));
        }
        if (frame.requestId === openClaimId && frame.control && !sentPromptWrites) {
          openClaim = frame.control;
          openedLease = frame.control.id;
          sentPromptWrites = true;
          socket.send(JSON.stringify({ op: "input", requestId: inputRequestId, text: "prompt terminal input", submit: false, leaseId: openedLease }));
          socket.send(JSON.stringify({ op: "raw", requestId: rawRequestId, text: "prompt terminal bytes", leaseId: openedLease }));
        }
        if (frame.receipt?.requestId === inputRequestId) input = frame.receipt;
        if (frame.receipt?.requestId === rawRequestId) raw = frame.receipt;
        if (input && raw && !sentClosedInput) {
          providerPromptOpen = false;
          sentClosedInput = true;
          socket.send(JSON.stringify({ op: "input", requestId: closedInputId, text: "after prompt closed", submit: false, leaseId: openedLease }));
        }
        if (frame.refusal?.requestId === closedInputId) {
          clearTimeout(timer); socket.close(); resolve({ sawState, closedClaim, openClaim, input, raw, closedInput: frame.refusal });
        }
      });
      socket.on("error", error => { clearTimeout(timer); reject(error); });
      socket.once("close", () => { if (timer) { clearTimeout(timer); reject(new Error("Managed terminal closed before returning its refusal")); } });
    });
    assert.equal(terminalFrames.sawState, true, "managed terminal keeps its live read stream");
    assert.deepEqual(terminalFrames.closedClaim, { requestId: closedClaimId, code: "mission-managed", error: refusal.error });
    assert.equal(terminalFrames.openClaim.id, lease.id, "a terminal claim is accepted while the worker reports an open prompt");
    assert.equal(terminalFrames.input.state, "delivered", "terminal input is accepted for the open prompt");
    assert.equal(terminalFrames.raw.state, "delivered", "terminal raw input is accepted for the open prompt");
    assert.deepEqual(terminalFrames.closedInput, { requestId: closedInputId, code: "mission-managed", error: refusal.error }, "terminal writes are refused again after the prompt closes");

    const answer = await host.fetchApi(`/sessions/${coordinatorId}/answer`, "owner", { requestId: randomUUID(), promptId: 1, option: 0 });
    assert.equal(answer.status, 200, "provider prompts remain answerable through the owner API");
    assert.equal(answer.body.state, "delivered");
    const controllerAnswer = await host.fetchApi(`/sessions/${coordinatorId}/answer`, "controller", { requestId: randomUUID(), promptId: 1, option: 0 });
    assert.equal(controllerAnswer.status, 200, "the authorized controller can still answer provider prompts");
    const viewerAnswer = await host.fetchApi(`/sessions/${coordinatorId}/answer`, "viewer", { requestId: randomUUID(), promptId: 1, option: 0 });
    assert.equal(viewerAnswer.status, 403, "the managed-answer lease exception does not widen the role gate");
    const managedAnswers = workerRequests.filter(({ sessionId, request }) => sessionId === coordinatorId && request.op === "answer");
    assert.equal(managedAnswers.length, 2);
    for (const { request } of managedAnswers) {
      assert.equal(request.missionManaged, true, "the host marks mission answers for the worker's lease-free path");
      assert.equal("leaseId" in request, false, "mission answers do not depend on a refused input lease");
      assert.equal("actor" in request, false);
    }
    const closedRenew = await host.fetchApi(`/sessions/${subteamSessionId}/control`, "owner", { action: "renew", leaseId: lease.id });
    assert.deepEqual([closedRenew.status, closedRenew.body.code], [409, "mission-managed"], "a lease cannot be kept alive after its prompt closes");
    providerPromptOpen = true;
    const openRenew = await host.fetchApi(`/sessions/${subteamSessionId}/control`, "owner", { action: "renew", leaseId: lease.id });
    assert.equal(openRenew.status, 200, "a lease renews while the prompt is open");
    providerPromptOpen = false;
    const released = await host.fetchApi(`/sessions/${subteamSessionId}/control`, "owner", { action: "release", leaseId: lease.id });
    assert.equal(released.status, 200, "release can drop a managed-session lease at any time");
    for (const sessionId of [standaloneSessionId, ordinarySessionId]) {
      const input = await host.fetchApi(`/sessions/${sessionId}/input`, "owner", { requestId: randomUUID(), text: "allowed input" });
      assert.equal(input.status, 200, `input to ${sessionId} remains available`);
    }
    const resized = await host.fetchApi(`/sessions/${coordinatorId}/resize`, "owner", { cols: 80, rows: 24 });
    assert.equal(resized.status, 200, "resize remains available");
    const events = await host.fetchApi(`/sessions/${subteamSessionId}/events`);
    assert.equal(events.status, 200, "read routes remain available");
  } finally {
    await host.stop();
    await Promise.all(workers.map(worker => new Promise<void>(resolve => worker.close(() => resolve()))));
  }
});

test("mission prompt keeps 21 open child questions under the byte limit without repeating their text", () => {
  const openChildDecisions: MissionOpenChildDecision[] = Array.from({ length: 21 }, (_, index) => ({
    subtaskId: `repo-${index % 7}-task-${Math.floor(index / 7)}`,
    teamId: `team-${index}`,
    decisionId: `decision-${index}`,
    question: `Question ${index}: ${"q".repeat(2000 - `Question ${index}: `.length)}`,
    options: [],
  }));
  const messages: MissionMessage[] = openChildDecisions.map(decision => ({
    type: "child-decision", subtaskId: decision.subtaskId, teamId: decision.teamId,
    decisionId: decision.decisionId, question: decision.question, options: decision.options,
  }));
  const mission = {
    id: "mission", groupName: "Example", status: "working", deadlineAt: "", maxSubtasks: 21,
    subtasks: [], decisions: [], dispatchSummary: "", steering: [], objective: "Coordinate repository work.",
  } as unknown as Mission;
  const repos = Array.from({ length: 7 }, (_, index) => ({ projectId: `repo-${index}`, name: `Repo ${index}`, path: `/repo/${index}`, teamReady: true }));
  const result = missionPromptWithMessageCount(mission, repos, messages, 2, "claude", lineup.coordinator,
    { openChildDecisions, waiting: 0 });

  assert.ok(Buffer.byteLength(result.prompt) < 80 * 1024);
  assert.equal(result.includedMessageCount, messages.length);
  assert.equal(result.prompt.match(/Question 0:/g)?.length, 1, "The question text appears only in durable open-decision state");
  assert.match(result.prompt, /See openChildDecisions for decision decision-0 in subtask repo-0-task-0/);

  const oversizedMessages: MissionMessage[] = [...messages, ...Array.from({ length: 20 }, (_, index) => ({
    type: "owner-direction" as const, text: `Direction ${index}: ${"d".repeat(3000)}`,
  }))];
  const bounded = missionPromptWithMessageCount(mission, repos, oversizedMessages, 2, "claude", lineup.coordinator,
    { openChildDecisions, waiting: 0 });
  assert.ok(Buffer.byteLength(bounded.prompt) < 80 * 1024);
  assert.ok(bounded.includedMessageCount < oversizedMessages.length, "Messages that exceed the byte budget remain for a later attempt");
  assert.match(bounded.prompt, new RegExp(`${oversizedMessages.length - bounded.includedMessageCount} more messages are waiting`));
});

test("mission prompt shortens and counts a leading message before deferring later messages", () => {
  const mission = {
    id: "mission", groupName: "Example", status: "working", deadlineAt: "", maxSubtasks: 8,
    subtasks: [], decisions: [], dispatchSummary: "", steering: [], objective: "界".repeat(23000),
  } as unknown as Mission;
  const result = missionPromptWithMessageCount(mission, [], [
    { type: "owner-direction", text: "界".repeat(8000) },
    { type: "owner-direction", text: "Keep the existing check." },
  ], 2, "claude", lineup.coordinator, { openChildDecisions: [], waiting: 0 });
  assert.ok(Buffer.byteLength(result.prompt, "utf8") <= 80 * 1024);
  assert.equal(result.includedMessageCount, 1);
  const label = "Messages since your last attempt (JSON): ";
  const messages = JSON.parse(result.prompt.split("\n").find(line => line.startsWith(label))!.slice(label.length));
  assert.ok(messages[0].text.length > 0 && messages[0].text.length < 8000);
  assert.match(messages[0].truncated, /Shortened by the host to fit the prompt budget/);
  assert.match(result.prompt, /1 more message is waiting/);
  assert.match(result.prompt, /optional blocker follows the report tool schema/);
  assert.match(result.prompt, /You cannot query shared knowledge/);
});

test("mission prompt cuts blocker evidence to the remaining budget, not to the shortest top-level field", () => {
  const mission = {
    id: "mission", groupName: "Example", status: "working", deadlineAt: "", maxSubtasks: 8,
    subtasks: [], decisions: [], dispatchSummary: "", steering: [], objective: "",
  } as unknown as Mission;
  const build = (messages: MissionMessage[]) => missionPromptWithMessageCount(mission, [], messages, 2, "claude", lineup.coordinator,
    { openChildDecisions: [], waiting: 0 });
  const emptyPromptBytes = Buffer.byteLength(build([]).prompt, "utf8");
  mission.objective = "界".repeat(Math.floor((80 * 1024 - emptyPromptBytes - 4 * 1024) / Buffer.byteLength("界", "utf8")));
  const teamId = "6f1d6a1e-2b3c-4d5e-8f90-123456789abc";
  const result = build([{
    type: "subtask-finished", subtaskId: "api", teamId, status: "blocked", teamStatus: "blocked", reason: "The API route is absent.",
    blocker: { cause: { status: "observed", detail: "界".repeat(1200) }, proposedRecovery: "界".repeat(1200),
      prevention: "Confirm the upstream interface first.", validationEvidence: [{ sourceRef: "packages/host/src/server.ts", observation: "Route absent." }] },
  }] as MissionMessage[]);
  assert.ok(Buffer.byteLength(result.prompt, "utf8") <= 80 * 1024);
  assert.equal(result.includedMessageCount, 1);
  const label = "Messages since your last attempt (JSON): ";
  const [delivered] = JSON.parse(result.prompt.split("\n").find(line => line.startsWith(label))!.slice(label.length));
  assert.equal(delivered.blocker.cause.status, "observed");
  for (const [shortened, original] of [[delivered.blocker.cause.detail, "界".repeat(1200)], [delivered.blocker.proposedRecovery, "界".repeat(1200)]]) {
    assert.ok(shortened.length > 300 && shortened.length < original.length && original.startsWith(shortened), "each long field keeps a prefix of its text");
  }
  assert.equal("prevention" in delivered.blocker, false);
  assert.equal("validationEvidence" in delivered.blocker, false);
  assert.match(delivered.truncated, new RegExp(`subteam ${teamId}`));
});

test("a shortened leading message takes the whole prompt: no coordinator note is added, and a follow-up keeps its identifiers in every form", () => {
  const followUpId = "0b0e7c1e-5a2f-4d53-9c1b-6f2a4e8d9b10", dueAt = "2026-11-14T10:00:00.000Z";
  const message: MissionMessage = { type: "follow-up", followUpId, dueAt, reason: "Look at the staging check again.", check: "界".repeat(12000) };
  const notes = [{ at: "2026-11-14T09:00:00.000Z", text: "First note" }, { at: "2026-11-14T09:10:00.000Z", text: "Second note" }];
  const build = (objectiveLength: number, withNotes = true) => missionPromptWithMessageCount({
    id: "mission", groupName: "Example", status: "working", deadlineAt: "", maxSubtasks: 8,
    subtasks: [], decisions: [], dispatchSummary: "", steering: [], objective: "界".repeat(objectiveLength),
  } as unknown as Mission, [], [message], 2, "claude", lineup.coordinator, { openChildDecisions: [], waiting: 0, ...(withNotes ? { notes } : {}) });
  const label = "Messages since your last attempt (JSON): ";
  const delivered = (prompt: string) => JSON.parse(prompt.split("\n").find(line => line.startsWith(label))!.slice(label.length))[0];

  const roomy = build(20000);
  assert.equal(roomy.shortened, true);
  assert.ok(delivered(roomy.prompt).check.length > 0 && delivered(roomy.prompt).check.length < 12000, "the long field keeps a prefix of its text");
  assert.equal(roomy.prompt, build(20000, false).prompt, "the prompt is the one a mission without notes gets");

  let fits = 20000, tooLarge = 27500;
  assert.throws(() => build(tooLarge), /exceeds the coordinator prompt limit/);
  while (tooLarge - fits > 1) {
    const middle = Math.floor((fits + tooLarge) / 2);
    try { build(middle); fits = middle; } catch { tooLarge = middle; }
  }
  const tight = build(fits);
  assert.ok(Buffer.byteLength(tight.prompt, "utf8") <= 80 * 1024);
  assert.equal(tight.shortened, true);
  assert.equal(tight.prompt, build(fits, false).prompt, "notes never keep a message that fits without them from being delivered");
  const least = delivered(tight.prompt);
  assert.equal(least.followUpId, followUpId);
  assert.equal(least.dueAt, dueAt);
  assert.ok(!least.check && !least.reason, "nothing but identifiers fits at the limit");
  assert.match(least.truncated, /Shortened by the host to fit the prompt budget/);

  let narrow: ReturnType<typeof delivered> | undefined;
  for (let less = 1; less <= 60 && !narrow; less++) {
    const candidate = delivered(build(fits - less).prompt);
    if (typeof candidate.reason === "string") narrow = candidate;
  }
  assert.ok(narrow, "a slightly smaller objective leaves room for cut text");
  assert.ok(Buffer.byteLength(narrow.reason, "utf8") < dueAt.length && Buffer.byteLength(narrow.check, "utf8") < dueAt.length, "the cut is shorter than either identifier");
  assert.equal(narrow.followUpId, followUpId);
  assert.equal(narrow.dueAt, dueAt);
});

test("mission follow-up prompt defers trailing messages when they exceed the byte limit", () => {
  const mission = {
    id: "mission", groupName: "Example", status: "working", deadlineAt: "", maxSubtasks: 8,
    subtasks: [], decisions: [], dispatchSummary: "", steering: [], objective: "Coordinate repository work.",
  } as unknown as Mission;
  const repos = [{ projectId: "api", name: "API", path: "/repo/api", teamReady: true }];
  const messages: MissionMessage[] = Array.from({ length: 30 }, (_, index) => ({
    type: "owner-direction", text: "Direction " + index + ": " + "d".repeat(3500),
  }));
  const result = missionFollowUpPromptWithMessageCount(mission, repos, messages, 3, "claude", lineup.coordinator,
    { openChildDecisions: [], waiting: 2 });

  assert.ok(Buffer.byteLength(result.prompt) < 80 * 1024);
  assert.ok(result.includedMessageCount < messages.length, "Trailing messages remain queued for the next attempt");
  assert.match(result.prompt, /Mission state:/);
  assert.match(result.prompt, /coordinator attempt 3, continuing the same mission conversation/);
  assert.doesNotMatch(result.prompt, /Repositories in this project|Requested runtime profile/);
  assert.match(result.prompt, new RegExp(String(messages.length - result.includedMessageCount + 2) + " more messages are waiting"));
});

test("mission blocked reports accept summary-only legacy and bounded structured evidence", () => {
  const legacy = { kind: "blocked", summary: "The remaining subtask cannot proceed safely." };
  assert.deepEqual(missionReportSchema.parse(legacy), legacy, "summary-only legacy blocked reports remain valid");
  const blocker = {
    cause: { status: "observed", detail: "The required service endpoint is not present." },
    issueRefs: ["TASK-123"],
    sourceRefs: ["packages/host/src/server.ts@abc123"],
    attemptedFixes: [{ fix: "Inspected the current route registration.", outcome: "No matching endpoint exists." }],
    proposedRecovery: "Dispatch a scoped API subtask before the dependent client work.",
    prevention: "Verify the upstream interface before dispatching its consumer.",
    validationEvidence: [{ sourceRef: "packages/host/src/server.ts", observation: "The expected route is absent at the inspected revision." }],
  };
  assert.deepEqual(missionReportSchema.parse({ ...legacy, blocker }), { ...legacy, blocker });
  assert.equal(missionReportSchema.safeParse({ ...legacy, blocker: { ...blocker, issueRefs: Array(9).fill("TASK-123") } }).success, false, "issue references stay bounded");
  assert.equal(missionReportSchema.safeParse({ ...legacy, blocker: { ...blocker, unexpected: true } }).success, false, "evidence objects are strict");
});

test("mission question modes preserve legacy behavior and validate selectable semantics", () => {
  const legacy = { kind: "question", question: "Which response format?", options: ["JSON", "Text"] };
  assert.deepEqual(recordedMissionReportSchema.parse(legacy), legacy, "Two legacy options do not infer approval mode");
  assert.equal(recordedMissionReportSchema.safeParse({ ...legacy, answerMode: "approval" }).success, true);
  assert.equal(recordedMissionReportSchema.safeParse({ ...legacy, answerMode: "approval", options: ["Approve"] }).success, false);
  assert.equal(recordedMissionReportSchema.safeParse({ ...legacy, answerMode: "multiple" }).success, true);
  assert.equal(recordedMissionReportSchema.safeParse({ ...legacy, answerMode: "multiple", options: ["Only one"] }).success, false);
});

test("a forwarded child decision retains its selection mode in messages, prompt context, and stored owner decision", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const { id } = await h.create();
    await h.report(1, { kind: "dispatch", summary: "One API subtask", subtasks: [plan("api-work", "api")] });
    const dispatched = await until(() => h.get(id), mission => Boolean(mission.subtasks[0]?.teamId));
    const teamId = dispatched.subtasks[0].teamId!;
    const decisionId = randomUUID();
    h.set(teamId, { status: "needs-input", decisions: [{ id: decisionId, memberId: randomUUID(), revision: 1, question: "May this operation proceed?",
      options: ["Approve once", "Deny"], answerMode: "approval", createdAt: new Date().toISOString() }] });

    const childMessage = (await h.messages(2)).find((message: MissionMessage) => message.type === "child-decision");
    assert.ok(childMessage?.type === "child-decision");
    if (childMessage?.type === "child-decision") assert.equal(childMessage.answerMode, "approval");
    assert.match((await h.attempt(2)).prompt, /"answerMode":"approval"/);
    assert.match((await h.attempt(2)).prompt, /preserve the child's answerMode/);

    await h.report(2, { kind: "question", question: "May this operation proceed?", options: ["Approve", "Deny", "Defer"], subtaskId: "api-work", childDecisionId: decisionId });
    const correction = await h.messages(3);
    assert.ok(correction.some((message: { type: string; kind?: string; reason?: string }) => message.type === "refused" && message.kind === "question" && /exactly two options/.test(message.reason ?? "")),
      "Inherited approval semantics reject incompatible owner-facing options");
    await h.report(3, { kind: "question", question: "May this operation proceed?", options: ["Approve once", "Deny"], subtaskId: "api-work", childDecisionId: decisionId });
    const waiting = await until(() => h.get(id), mission => mission.status === "needs-input");
    assert.equal(waiting.decisions[0].answerMode, "approval", "The child mode is inherited when a forwarded report omits it");
    assert.equal(h.stored(id).mission.decisions[0].answerMode, "approval", "The inherited mode is durable");
  } finally { h.close(); }
});

test("a later mission coordinator attempt receives and durably records blocked subteam evidence", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const mission = await h.create("Repair the API, then update its client.");
    await h.report(1, { kind: "dispatch", summary: "Start the API work first.", subtasks: [plan("api", "api")] });
    const started = await until(() => h.get(mission.id), value => Boolean(teamOf(value, "api")));
    const teamId = teamOf(started, "api")!;
    const blocker = {
      cause: { status: "observed", detail: "The required API route is absent." },
      issueRefs: ["TASK-123"],
      sourceRefs: ["packages/host/src/server.ts@abc123"],
      attemptedFixes: [{ fix: "Inspected route registration.", outcome: "No matching route exists." }],
      proposedRecovery: "Implement the route, then recheck its caller.",
      prevention: "Confirm the upstream interface before dispatching dependent work.",
      validationEvidence: [
        { sourceRef: "packages/host/src/server.ts", observation: "界".repeat(1000) },
        { sourceRef: "packages/host/src/server.ts", observation: "界".repeat(1000) },
        { sourceRef: "packages/host/src/server.ts", observation: "界".repeat(1000) },
      ],
    };
    const bytes = Buffer.byteLength(JSON.stringify(blocker), "utf8");
    assert.ok(bytes > 9 * 1024 && bytes < 12 * 1024, "the fixture is a near-limit blocker that the schema accepts");
    assert.equal(teamReportSchema.safeParse({ kind: "blocked", summary: "The API route is absent.", blocker }).success, true);
    h.set(teamId, { status: "blocked", blockCode: "agent-blocked", reason: "The API route is absent.",
      members: [{ memberId: "blocked-member", revision: 1, role: "implementer", status: "stopped", report: { kind: "blocked", summary: "The API route is absent.", blocker } }] as unknown as TeamView["members"] });
    const messages = await h.messages(2);
    assert.ok(messages.some((message: MissionMessage) => message.type === "subtask-finished" && JSON.stringify(message.blocker) === JSON.stringify(blocker)),
      "the subteam-finished message carries the structured evidence to the next coordinator attempt");
    const stored = await waitFor(async () => h.stored(mission.id), record => record.attempts.length >= 2, 5000);
    const prompt = stored.attempts.at(-1)!.prompt;
    assert.ok(prompt.includes("Messages since your last attempt"), "the evidence arrives through the normal inbox");
    assert.ok(prompt.includes(JSON.stringify(blocker)), "the durable attempt prompt retains the blocker evidence");
  } finally { h.close(); }
});

test("a large mission consumes a shortened blocked subteam message exactly once", { timeout: 60000 }, async () => {
  const h = scripted();
  try {
    const mission = await h.create("界".repeat(23000));
    await h.report(1, { kind: "dispatch", summary: "Start the API work first.", subtasks: [plan("api", "api")] });
    const started = await until(() => h.get(mission.id), value => Boolean(teamOf(value, "api")));
    const teamId = teamOf(started, "api")!;
    const blocker = {
      cause: { status: "observed", detail: "The required API route is absent." },
      issueRefs: ["TASK-123"],
      sourceRefs: ["packages/host/src/server.ts@abc123"],
      attemptedFixes: [{ fix: "Inspected route registration.", outcome: "No matching route exists." }],
      proposedRecovery: "Implement the route, then recheck its caller.",
      prevention: "Confirm the upstream interface before dispatching dependent work.",
      validationEvidence: [
        { sourceRef: "packages/host/src/server.ts", observation: "界".repeat(1000) },
        { sourceRef: "packages/host/src/server.ts", observation: "界".repeat(1000) },
        { sourceRef: "packages/host/src/server.ts", observation: "界".repeat(1000) },
      ],
    };
    const bytes = Buffer.byteLength(JSON.stringify(blocker), "utf8");
    assert.ok(bytes > 9 * 1024 && bytes < 12 * 1024, "the fixture is a near-limit blocker that the schema accepts");
    assert.equal(teamReportSchema.safeParse({ kind: "blocked", summary: "The API route is absent.", blocker }).success, true);
    h.set(teamId, { status: "blocked", blockCode: "agent-blocked", reason: "The API route is absent.",
      members: [{ memberId: "blocked-member", revision: 1, role: "implementer", status: "stopped", report: { kind: "blocked", summary: "The API route is absent.", blocker } }] as unknown as TeamView["members"] });
    const messages = await h.messages(2);
    const attempt = await h.attempt(2);
    assert.ok(Buffer.byteLength(attempt.prompt, "utf8") <= 80 * 1024);
    assert.equal(messages.length, 1);
    const delivered = messages[0] as MissionMessage;
    assert.equal(delivered.type, "subtask-finished");
    assert.match(delivered.truncated ?? "", new RegExp(`subteam ${teamId}.*\\.git/infinite-team-context\\.json`));
    assert.deepEqual(delivered.blocker?.cause, blocker.cause);
    assert.equal(delivered.blocker?.proposedRecovery, blocker.proposedRecovery);
    assert.equal(delivered.blocker && "validationEvidence" in delivered.blocker, false);
    const stored = await waitFor(async () => h.stored(mission.id), record => record.attempts.length >= 2, 5000);
    assert.equal(stored.attempts.at(-1)!.consumedInbox.length, 1);
    assert.deepEqual(stored.attempts.at(-1)!.consumedInbox[0].blocker, blocker, "the prompt projection does not replace the full stored message");
    assert.equal(stored.inbox.length, 0, "the shortened message is consumed from the inbox");
    await h.report(2, { kind: "steer-subtask", subtaskId: "api", text: "Continue after reviewing the blocker." });
    await waitFor(async () => h.steers.length, count => count === 1, 10000);
    h.set(teamId, { status: "ready-for-review" });
    assert.equal((await h.messages(3)).filter((message: MissionMessage) => message.type === "subtask-finished" && message.blocker).length, 0,
      "the consumed blocked evidence is not delivered again");
  } finally { h.close(); }
});

test("mission blocker handoff attaches evidence only to the one current agent block that explains the team", { timeout: 60000 }, async () => {
  const evidence = {
    cause: { status: "observed", detail: "An older API failure." }, issueRefs: ["TASK-123"], sourceRefs: ["src/api.ts"],
    proposedRecovery: "Recheck the current API state.", prevention: "Verify the current report revision.",
    validationEvidence: [{ sourceRef: "src/api.ts", observation: "The old route was absent." }],
  };
  const cases = [
    { name: "a later summary-only blocker", revision: 2, blockCode: "agent-blocked", reason: "The current API route is absent.", members: [
      { memberId: "old", revision: 1, role: "implementer", status: "stopped", report: { kind: "blocked", summary: "The old API route is absent.", blocker: evidence } },
      { memberId: "current", revision: 2, role: "implementer", status: "stopped", report: { kind: "blocked", summary: "The current API route is absent." } },
    ] },
    { name: "ambiguous current blocked reports", revision: 2, blockCode: "agent-blocked", reason: "The current API route is absent.", members: [
      { memberId: "current-with-evidence", revision: 2, role: "implementer", status: "stopped", report: { kind: "blocked", summary: "The current API route is absent.", blocker: evidence } },
      { memberId: "current-legacy", revision: 2, role: "implementer", status: "stopped", report: { kind: "blocked", summary: "The current API route is absent." } },
    ] },
    { name: "a host-generated block", revision: 2, blockCode: "team-decision-limit", reason: "The team reached its decision limit.", members: [
      { memberId: "old", revision: 1, role: "implementer", status: "stopped", report: { kind: "blocked", summary: "The old API route is absent.", blocker: evidence } },
    ] },
  ];
  for (const scenario of cases) {
    const h = scripted();
    try {
      const mission = await h.create("Repair the API.");
      await h.report(1, { kind: "dispatch", summary: "Start API work.", subtasks: [plan("api", "api")] });
      const started = await until(() => h.get(mission.id), value => Boolean(teamOf(value, "api")));
      h.set(teamOf(started, "api")!, { revision: scenario.revision, status: "blocked", blockCode: scenario.blockCode, reason: scenario.reason,
        members: scenario.members as unknown as TeamView["members"] });
      const messages = await h.messages(2);
      const finished = messages.find((message: MissionMessage) => message.type === "subtask-finished");
      assert.ok(finished, `${scenario.name} still wakes the coordinator`);
      assert.equal(finished.blocker, undefined, `${scenario.name} carries no structured evidence`);
      assert.equal(JSON.stringify(messages).includes(JSON.stringify(evidence)), false, `${scenario.name} does not carry stale structured evidence`);
    } finally { h.close(); }
  }
});

test("a mission pins a team-ready alternate checkout when its primary checkout is not configured", async () => {
  const h = missionCheckoutAdmission(false);
  try {
    const mission = await h.missions.create({ requestId: randomUUID(), groupId: "shop", objective: "Update the API", maxSubtasks: 8, maxMinutes: 30 });
    assert.deepEqual(mission.repoProjectIds, ["api-alt"]);
    assert.ok(mission.events.some(event => /the primary checkout is not configured for subteams; using/i.test(event.text)), "the mission records why it selected the alternate checkout");
  } finally { h.close(); }
});

test("a mission pins a team-ready primary checkout without a primary-not-configured event", async () => {
  const h = missionCheckoutAdmission(true);
  try {
    const mission = await h.missions.create({ requestId: randomUUID(), groupId: "shop", objective: "Update the API", maxSubtasks: 8, maxMinutes: 30 });
    assert.deepEqual(mission.repoProjectIds, ["api"]);
    assert.equal(mission.events.some(event => /the primary checkout is not configured for subteams; using/i.test(event.text)), false);
  } finally { h.close(); }
});

test("mission checkout overrides pin the requested alternate and reject checkouts outside the group", async () => {
  const h = missionCheckoutAdmission(false);
  try {
    const mission = await h.missions.create({ requestId: randomUUID(), groupId: "shop", objective: "Update the API", maxSubtasks: 8, maxMinutes: 30, checkouts: ["api-alt"] });
    assert.deepEqual(mission.repoProjectIds, ["api-alt"]);
    assert.equal(mission.events.some(event => /the primary checkout is not configured for subteams; using/i.test(event.text)), false);

    await assert.rejects(
      h.missions.create({ requestId: randomUUID(), groupId: "shop", objective: "Update the API", maxSubtasks: 8, maxMinutes: 30, checkouts: ["outside"] }),
      (error: TeamError) => error.status === 400 && error.code === "mission-checkout-invalid",
    );
  } finally { h.close(); }
});

test("mission create replays the original host-project group alias after canonicalizing its group id", async () => {
  const h = missionCheckoutAdmission(true);
  try {
    const original: CreateMission = { requestId: randomUUID(), groupId: "api", objective: "Update the API", maxSubtasks: 8, maxMinutes: 30 };
    const created = await h.missions.create({ ...original, groupId: "shop" }, original);
    const replayed = h.missions.replayCreate(original);
    assert.equal(replayed?.id, created.id);
    assert.equal(replayed?.groupId, "shop");
  } finally { h.close(); }
});

test("a mission dispatches dependent subteams across two repositories, routes their questions, and reports only after every subtask finishes", { timeout: 240000 }, async () => {
  const h = harness();
  const store = new EvidenceStore({ databasePath: evidenceDatabasePath(h.state), vaultKey: h.key });
  store.register(configurationModule());
  store.register(outcomeModule());
  const outbox = new EventOutbox(store);
  outbox.registerProjector(configurationProjector());
  outbox.registerProjector(outcomeProjector(store));
  const open = () => h.open({ events: outbox });
  try {
    let { missions, teams } = open();
    const request = h.create();
    await assert.rejects(missions.create({ ...request, groupId: "unknown" }), (error: TeamError) => error.code === "project-group-not-found");
    const created = await missions.create(request);
    assert.equal(created.status, "planning");
    assert.deepEqual(created.repoProjectIds, ["api", "web"]);
    assert.equal(created.groupName, "Shop");
    assert.equal(created.title, "Add an endpoint to the API and call it from the web client");
    assert.equal((await missions.create(request)).id, created.id, "A replayed create returns the same mission");
    await assert.rejects(missions.create({ ...request, objective: "A different mission" }), (error: TeamError) => error.code === "request-conflict");
    assert.equal(missions.list().length, 1);

    await waitFor(async () => h.coordinatorReceipts().length, count => count === 1, 30000);
    const first = missions.get(created.id).coordinator!;
    assert.equal(first.status, "running");
    assert.ok(realpathSync(h.coordinatorReceipts()[0].cwd).startsWith(join(h.root, "teams", "missions")), "The coordinator runs in a mission folder under the team workspace root");
    h.shut(); ({ missions, teams } = open());
    h.release("release-dispatch");
    const asked = await until(() => missions.get(created.id), mission => mission.status === "needs-input");
    assert.equal(h.coordinatorReceipts().filter(receipt => receipt.memberId === first.memberId).length, 1);
    assert.deepEqual(asked.subtasks.map(subtask => [subtask.id, subtask.repoProjectId, subtask.size, subtask.parallelism, subtask.status]),
      [["api-change", "api", "solo", 1, "running"], ["web-change", "web", "team", 2, "queued"]]);
    const apiTeam = teams.get(asked.subtasks[0].teamId!);
    assert.equal(apiTeam.missionId, created.id);
    assert.equal(apiTeam.parallelism, 1, "A solo subtask runs with parallelism 1");
    assert.equal(apiTeam.status, "needs-input");
    const decision = asked.decisions[0];
    assert.equal(decision.childDecisionId, apiTeam.decisions[0].id);
    assert.equal(decision.subtaskId, "api-change");
    assert.match(decision.question, /Which response format/);
    assert.equal(teams.list().length, 1, "The dependent web subtask waits for the API subtask");

    h.shut(); ({ missions, teams } = open());
    const answer = { requestId: randomUUID(), revision: asked.revision, text: "JSON" };
    const answered = await missions.answer(created.id, decision.id, answer);
    assert.equal(answered.decisions[0].answeredBy, "owner");
    assert.equal(answered.status, "working");
    assert.equal((await missions.answer(created.id, decision.id, answer)).revision, answered.revision, "A replayed answer is not applied twice");
    await waitFor(async () => teams.get(apiTeam.id).decisions[0].answer, value => value === "JSON", 30000);

    const refused = await until(() => missions.get(created.id), mission => mission.events.some(event => /result report was refused/.test(event.text)), 120000);
    assert.equal(refused.subtasks[0].status, "done");
    assert.equal(refused.subtasks[0].teamStatus, "ready-for-review");
    assert.equal(refused.subtasks[1].status, "running");
    assert.notEqual(refused.status, "ready-for-review");
    const webTeam = teams.get(refused.subtasks[1].teamId!);
    assert.equal(webTeam.projectId, "web");
    assert.equal(webTeam.parallelism, 2);
    h.release("release-web-question");

    const ready = await until(() => missions.get(created.id), mission => mission.status === "ready-for-review", 120000);
    assert.equal(ready.subtasks.every(subtask => subtask.status === "done"), true);
    assert.match(ready.result!.summary, /reviewed in their own repository/);
    assert.equal(ready.coordinator?.status, "stopped");
    assert.equal(ready.decisions.length, 1, "The coordinator answered the web question itself instead of asking the owner");
    const web = teams.get(webTeam.id);
    assert.equal(web.decisions[0].answer, "Use the primary button; the objective settles it.");
    assert.ok(ready.events.some(event => /answered by the coordinator/.test(event.text)));
    assert.equal(teams.list().length, 2);
    for (const team of teams.list()) {
      assert.equal(team.review?.verdict, "approved");
      assert.ok(team.checks.length > 0 && team.checks.every(check => check.status === "passed"));
    }
    assert.equal(git(h.api, "status", "--porcelain"), "", "Subteams work in isolated copies; the source repositories are unchanged");
    assert.equal(existsSync(join(h.web, "web.txt")), false);
    assert.equal(h.coordinatorReceipts().length, 5, "Dispatch, escalate, early result, answer, and final result each used one attempt");

    const rollup = queryRollup(store, { kind: "mission", id: created.id }, { known: true, assessment: null });
    assert.equal(rollup.runs.total, 2);
    const subteamRows = ready.subtasks.flatMap(subtask => store.read(db => runOutcomes(db, subtask.teamId!)));
    const implementerRows = subteamRows.filter(row => row.role === "implementer");
    assert.ok(implementerRows.length > 0, "The subteams wrote implementer rows");
    const counted = rollup.implementer.reduce((sum, cell) => sum + cell.attempts + cell.open + cell.excluded.limit + cell.excluded.owner + cell.excluded.host + cell.excluded.duel, 0);
    assert.equal(counted, implementerRows.length);
    assert.equal(queryRollup(store, { kind: "mission", id: randomUUID() }, { known: false, assessment: null }).runs.total, 0);
  } finally { await h.close(() => store.close()); }
});

test("standalone team creation is reserved only while a mission subteam holds that repository", { timeout: 180000 }, async () => {
  const h = harness();
  try {
    const { missions, teams } = h.open();
    const mission = await missions.create(h.create());
    await waitFor(async () => h.coordinatorReceipts().length, count => count === 1, 30000);
    h.release("release-dispatch");
    const waiting = await until(() => missions.get(mission.id), value => value.status === "needs-input", 120000);
    const api = waiting.subtasks.find(subtask => subtask.id === "api-change")!;
    assert.ok(api.teamId);

    const rejected = standaloneRequest("api");
    await assert.rejects(teams.create(rejected), (error: TeamError) =>
      error.status === 409 && error.code === "mission-repository-reserved" && error.message.includes(mission.id));

    const decision = waiting.decisions[0]!;
    await missions.answer(mission.id, decision.id, {
      requestId: randomUUID(), revision: waiting.revision, text: "JSON",
    });
    await waitFor(async () => teams.get(api.teamId!).status, status => status === "ready-for-review", 120000);

    const started = await teams.create(rejected);
    assert.equal(started.id, rejected.requestId);
    assert.equal(started.missionId, undefined, "The new run is standalone after the mission subteam finishes");
  } finally { await h.close(); }
});

test("standalone team creation is reserved while a mission launch is pending", { timeout: 120000 }, async () => {
  const h = harness();
  try {
    const { missions, teams } = h.open();
    const createForMission = teams.createForMission.bind(teams);
    let launchRequested = false;
    let releaseLaunch!: () => void;
    const launchGate = new Promise<void>(resolve => { releaseLaunch = resolve; });
    teams.createForMission = async (request, missionId, pinnedLineup, options) => {
      launchRequested = true;
      await launchGate;
      return createForMission(request, missionId, pinnedLineup, options);
    };

    const mission = await missions.create(h.create());
    await waitFor(async () => h.coordinatorReceipts().length, count => count === 1, 30000);
    h.release("release-dispatch");
    await waitFor(async () => launchRequested, value => value, 30000);

    await assert.rejects(teams.create(standaloneRequest("api")), (error: TeamError) =>
      error.status === 409 && error.code === "mission-repository-reserved" && error.message.includes(mission.id));

    releaseLaunch();
    const launched = await until(() => missions.get(mission.id), value => Boolean(value.subtasks.find(subtask => subtask.id === "api-change")?.teamId), 30000);
    assert.ok(launched.subtasks.find(subtask => subtask.id === "api-change")?.teamId);
  } finally { await h.close(); }
});

test("a mission launch rechecks an active standalone run and records the launch reason", { timeout: 180000 }, async () => {
  const h = harness();
  try {
    const { missions, teams } = h.open();
    const standalone = await teams.create({ ...standaloneRequest("api"), objective: "HOLD-SUBTEAM while the mission attempts to launch" });
    await waitFor(async () => teams.get(standalone.id).members.some(member => member.status === "running"), value => value, 30000);

    const activeForProject = teams.activeForProject.bind(teams);
    let skipSchedulerCheck = false;
    teams.activeForProject = projectId => {
      if (skipSchedulerCheck && projectId === "api") { skipSchedulerCheck = false; return false; }
      return activeForProject(projectId);
    };

    const mission = await missions.create(h.create());
    await waitFor(async () => h.coordinatorReceipts().length, count => count === 1, 30000);
    skipSchedulerCheck = true;
    h.release("release-dispatch");
    const blocked = await until(() => missions.get(mission.id), value => value.subtasks.some(subtask => subtask.status === "blocked"), 120000);
    const api = blocked.subtasks.find(subtask => subtask.id === "api-change")!;
    assert.equal(api.teamId, undefined);
    assert.ok(blocked.events.some(event => event.text.includes("Subtask api-change could not start:") && /active team run already holds repository api/.test(event.text)));
  } finally { await h.close(); }
});

test("a mission refuses invalid dispatches, and pausing and cancelling reach its coordinator and active subteam", { timeout: 120000 }, async () => {
  const h = harness();
  try {
    const { missions, teams } = h.open();
    h.release("release-dispatch");
    const created = await missions.create(h.create("HOLD-SUBTEAM so the subteam stays active; INVALID-DISPATCH first"));
    const running = await until(() => missions.get(created.id), mission => mission.subtasks[0]?.status === "running" && mission.coordinator?.status === "waiting");
    assert.deepEqual(running.events.filter(event => /refused/.test(event.text)).map(event => event.text), [
      "The coordinator's dispatch report was refused: The subtask dependencies form a cycle.",
      "The coordinator's dispatch report was refused: Repository docs is not part of this mission's project.",
    ]);
    assert.deepEqual(running.subtasks.map(subtask => subtask.id), ["held"], "Refused dispatches add no subtasks");
    const teamId = running.subtasks[0].teamId!;
    await waitFor(async () => teams.get(teamId).members.some(member => member.status === "running"), value => value, 30000);
    await assert.rejects(missions.resume(created.id, { requestId: randomUUID(), revision: running.revision }), (error: TeamError) => error.code === "mission-not-paused");
    const paused = await missions.pause(created.id, { requestId: randomUUID(), revision: running.revision });
    assert.equal(paused.status, "paused");
    await waitFor(async () => teams.get(teamId).status, status => status === "paused", 30000);
    const resumed = await missions.resume(created.id, { requestId: randomUUID(), revision: paused.revision });
    assert.equal(resumed.status, "working");
    await waitFor(async () => teams.get(teamId).status, status => status !== "paused", 30000);
    await until(() => missions.get(created.id), mission => mission.coordinator?.status === "running");
    const cancelled = await missions.cancel(created.id, { requestId: randomUUID(), revision: resumed.revision });
    assert.equal(cancelled.status, "cancelled");
    await waitFor(async () => teams.get(teamId).status, status => status === "cancelled", 30000);
    const ended = await until(() => missions.get(created.id), mission => mission.coordinator?.status === "stopped" && mission.subtasks[0].status === "cancelled");
    assert.equal(ended.subtasks[0].teamStatus, "cancelled");
    assert.deepEqual(missionBoard([ended], [], [], [], () => undefined).items[0].subtasks, { total: 0, running: 0, done: 0 }, "Cancelled subtasks do not count toward the board's done/total");
    await assert.rejects(missions.steer(created.id, { requestId: randomUUID(), revision: ended.revision, text: "More" }), (error: TeamError) => error.code === "mission-not-running");
  } finally { await h.close(); }
});

test("a mission coordinator reports through its own MCP tool and envelope, separate from team reports", { timeout: 20000 }, async () => {
  const missionId = randomUUID(), memberId = randomUUID();
  const env = { INFINITE_HOOK_URL: "http://127.0.0.1:9/hook", INFINITE_HOOK_TOKEN: "capability",
    INFINITE_TEAM_ASSIGNMENT: JSON.stringify({ runId: missionId, memberId, revision: 3, role: "mission-coordinator" }),
    INFINITE_MISSION_ASSIGNMENT: JSON.stringify({ missionId, memberId, revision: 3 }) };
  const envelope = createMissionReportEnvelope({ kind: "result", summary: "Every subtask finished" }, env);
  assert.deepEqual({ ...envelope, requestId: undefined }, { requestId: undefined, missionId, memberId, revision: 3, report: { kind: "result", summary: "Every subtask finished" } });
  assert.equal(createMissionReportEnvelope({ kind: "result", summary: "Every subtask finished" }, env).requestId, envelope.requestId, "A retried report keeps its identity");
  const noted = createMissionReportEnvelope({ report: { kind: "result", summary: "Every subtask finished" }, note: "Chose JSON for the web client." }, env);
  assert.equal(noted.note, "Chose JSON for the web client.", "The tool's note reaches the envelope");
  assert.notEqual(noted.requestId, envelope.requestId, "A note joins the report identity");
  assert.throws(() => createMissionReportEnvelope({ kind: "review", verdict: "approved", summary: "A team report" }, env));
  assert.throws(() => createMissionReportEnvelope({ ...envelope, missionId: randomUUID() }, env), /does not match/);
  assert.throws(() => createMissionReportEnvelope({ kind: "result", summary: "No assignment" }, { ...env, INFINITE_MISSION_ASSIGNMENT: "" }), /unavailable/);

  const tools = async (extra: NodeJS.ProcessEnv) => {
    const child = spawn(process.execPath, ["--import", "tsx", resolve("packages/host/src/team-mcp.ts")], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...env, ...extra } });
    const lines = createInterface({ input: child.stdout });
    const replies: any[] = [];
    lines.on("line", line => replies.push(JSON.parse(line)));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    await waitFor(async () => replies.length, count => count === 2);
    child.kill("SIGKILL"); lines.close();
    return replies[1].result.tools.map((tool: { name: string }) => tool.name);
  };
  assert.deepEqual(await tools({}), ["mission_report"]);
  assert.deepEqual(await tools({ INFINITE_MISSION_ASSIGNMENT: "", INFINITE_TEAM_ASSIGNMENT: JSON.stringify({ runId: missionId, memberId, revision: 3, role: "implementer" }) }), ["report"]);
});
