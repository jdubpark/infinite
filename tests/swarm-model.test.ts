import test from "node:test";
import assert from "node:assert/strict";
import type { Attention, AttentionState } from "../packages/attention/src/types";
import { type SwarmInput, type SwarmMember, type SwarmMission, type SwarmModel, type SwarmSession, type SwarmTeam, allAgents, buildSwarm, findUnit, approvalOwner } from "@infinite/attention/swarm";

const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const HOUR = 3_600_000;
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const findAgent = (model: SwarmModel, id: string) => model.live.flatMap(allAgents).find(agent => agent.id === id);

function session(id: string, over: Record<string, unknown> = {}): SwarmSession {
  return { id, title: `${id} title`, provider: "claude", projectId: "api", status: "running", createdAt: iso(2 * HOUR), seq: 0, contextVersion: 1, ...over } as SwarmSession;
}

function attention(state: AttentionState, over: Partial<Attention> = {}): Attention {
  return { state, since: iso(60_000), source: "hook", now: iso(0), lastActivityAt: iso(5_000), hooks: "active", hookErrors: 0, sawTurnEnd: false, ...over } as Attention;
}

function prompt(id: number, over: Record<string, unknown> = {}) {
  return { id, kind: "question", title: `prompt ${id}`, options: [], acceptsText: false, source: "hook", ...over } as NonNullable<Attention["prompt"]>;
}

function member(memberId: string, over: Record<string, unknown> = {}): SwarmMember {
  return { memberId, sessionId: `s-${memberId}`, role: "implementer", revision: 1, title: `${memberId} title`, status: "running", ...over } as SwarmMember;
}

function team(id: string, over: Record<string, unknown> = {}): SwarmTeam {
  return {
    id, projectId: "api", provider: "claude", title: `${id} title`, status: "implementing", revision: 1,
    createdAt: iso(3 * HOUR), updatedAt: iso(60_000), baseCommit: "base", members: [], tasks: [], checks: [], decisions: [],
    ...over,
  } as SwarmTeam;
}

function mission(id: string, over: Record<string, unknown> = {}): SwarmMission {
  return { id, title: `${id} title`, status: "working", createdAt: iso(4 * HOUR), updatedAt: iso(60_000), subtasks: [], decisions: [], ...over } as SwarmMission;
}

function input(over: Partial<SwarmInput> = {}): SwarmInput {
  return { sessions: [], teams: [], missions: [], now: NOW, ...over };
}

const DELEGATED = { permissions: { maxDecisions: 5 }, lineup: { coordinator: { tier: "strong" } } };

test("state table", () => {
  const rows: [string, Partial<SwarmMember>, Attention | undefined, string][] = [
    ["queued", { status: "queued" }, undefined, "queued"],
    ["needs-you person", { status: "running" }, attention("needs-you", { prompt: prompt(1) }), "needs-you"],
    ["needs-you coordinator", { status: "running" }, attention("needs-you", { prompt: prompt(2, { kind: "permission", delegable: true }) }), "in-review"],
    ["running working", { status: "running" }, attention("working"), "working"],
    ["running turn-finished", { status: "running" }, attention("turn-finished"), "waiting"],
    ["running idle", { status: "running" }, attention("idle"), "waiting"],
    ["waiting working", { status: "waiting" }, attention("working"), "waiting"],
    ["reported", { status: "reported" }, undefined, "reported"],
    ["stopped", { status: "stopped" }, undefined, "stopped"],
    ["unavailable status", { status: "unavailable" }, undefined, "fault"],
    ["running recording-error", { status: "running" }, attention("recording-error"), "fault"],
  ];
  const members = rows.map(([label], index) => member(`m-${index}`, { title: label, ...rows[index][1] }));
  const sessions = rows.flatMap(([, , att], index) => att ? [session(`s-m-${index}`, { attention: att })] : []);
  const model = buildSwarm(input({
    sessions,
    teams: [team("checkout-v2", { ...DELEGATED, members, status: "implementing" })],
  }));
  rows.forEach(([label, , , expected], index) => {
    assert.equal(findAgent(model, `m-${index}`)?.state, expected, label);
  });
});

test("prompt ownership", () => {
  const run = (over: Record<string, unknown>, sessionOver: Record<string, unknown>) => {
    const model = buildSwarm(input({
      sessions: [session("s-api", { attention: attention("needs-you", { prompt: prompt(7, { kind: "permission", delegable: true, ...sessionOver }) }) })],
      teams: [team("checkout-v2", { ...DELEGATED, members: [member("api", { sessionId: "s-api" })], ...over })],
    }));
    return findAgent(model, "api")?.state;
  };

  const reviewing = { permissionDecisions: [{ targetSessionId: "s-api", promptId: 7, status: "reviewing" }] };
  assert.equal(run(reviewing, {}), "in-review");

  const escalated = { permissionDecisions: [{ targetSessionId: "s-api", promptId: 7, status: "escalated" }] };
  assert.equal(run(escalated, {}), "needs-you");

  assert.equal(run({}, {}), "in-review");
  assert.equal(run({}, { destructive: { pattern: "rm -rf" } }), "needs-you");

  const team1 = team("checkout-v2", { ...DELEGATED });
  const p = prompt(7, { kind: "permission", delegable: true });
  assert.equal(approvalOwner(team1, "s-api", p), "coordinator");
  assert.equal(approvalOwner(team1, "s-api", { ...p, multiSelect: true }), "person");
});

test("the host's own answer says who holds a prompt, for a member, a coordinator and a solo session", () => {
  const states = (owner: string | undefined) => {
    const asks = attention("needs-you", { prompt: prompt(7, { kind: "permission", delegable: true, ...(owner ? { owner } : {}) }) });
    const model = buildSwarm(input({
      sessions: [session("s-api", { attention: asks }), session("s-coord", { attention: asks }), session("s-solo", { attention: asks })],
      teams: [team("checkout-v2", { ...DELEGATED, status: "paused", members: [member("api", { sessionId: "s-api" })] })],
      missions: [mission("m-1", { coordinator: { memberId: "c", sessionId: "s-coord", status: "running" } })],
    }));
    return [...["api", "s-coord", "s-solo"].map(id => findAgent(model, id)?.state), model.totals.waitingOnPerson];
  };
  assert.deepEqual(states("user"), ["needs-you", "needs-you", "needs-you", 3]);
  assert.deepEqual(states("coordinator"), ["in-review", "in-review", "in-review", 0]);
  assert.deepEqual(states("undecided"), ["in-review", "in-review", "in-review", 0]);
  assert.deepEqual(states(undefined), ["in-review", "needs-you", "needs-you", 2], "an older host sends no answer");
});

test("waiting on a person", () => {
  const model = buildSwarm(input({
    sessions: [
      session("s-pm", { attention: attention("needs-you", { prompt: prompt(3) }) }),
      session("s-b", { attention: attention("working") }),
      session("s-coord", { attention: attention("working") }),
    ],
    teams: [
      team("checkout-v2", { members: [member("pm", { sessionId: "s-pm", role: "project-manager" })], decisions: [{ id: "d1", revision: 1 }] }),
      team("api", { missionId: "m-1", members: [member("b", { sessionId: "s-b" })], decisions: [{ id: "d2", revision: 1 }] }),
    ],
    missions: [mission("m-1", { coordinator: { memberId: "c", sessionId: "s-coord", status: "running" }, decisions: [{ id: "md1" }] })],
  }));
  const standalone = model.live.find(swarm => swarm.id === "checkout-v2");
  const mine = model.live.find(swarm => swarm.id === "m-1");
  assert.equal(standalone?.waiting, 2);
  assert.equal(findUnit(model, "api")?.waiting, 0);
  assert.equal(mine?.waiting, 1);
  assert.equal(model.totals.waitingOnPerson, 3);
});

test("stages", () => {
  const expected: [string, string | undefined, string][] = [
    ["planning", "plan", "plan"],
    ["discovering", "scout", "scout"],
    ["implementing", "build", "build"],
    ["integrating", "integrate", "integrate"],
    ["verifying", "check", "check"],
    ["reviewing", "review", "review"],
    ["delivering", "ship", "ship"],
    ["needs-input", undefined, "plan"],
    ["paused", undefined, "plan"],
    ["blocked", undefined, "plan"],
    ["ready-for-review", undefined, "plan"],
    ["merged", undefined, "plan"],
    ["no-change", undefined, "plan"],
    ["cancelled", undefined, "plan"],
  ];
  const model = buildSwarm(input({
    teams: expected.map(([status]) => team(`run-${status}`, { status })),
  }));
  for (const [status, active, reached] of expected) {
    const unit = findUnit(model, `run-${status}`);
    assert.equal(unit?.active, active, `active for ${status}`);
    assert.equal(unit?.reached, reached, `reached for ${status}`);
  }

  const withChecks = buildSwarm(input({
    teams: [team("checkout-v2", { status: "blocked", checks: [{ status: "passed", revision: 1 }] })],
  }));
  assert.equal(findUnit(withChecks, "checkout-v2")?.reached, "check");

  const steered = buildSwarm(input({
    teams: [team("checkout-v2", {
      status: "planning",
      revision: 2,
      members: [member("old-integrator", { role: "integrator", revision: 1, status: "stopped" })],
      tasks: [{ id: "t1", title: "t", status: "integrated", dependsOn: [], paths: [], memberId: "old-integrator" }],
      checks: [{ status: "passed", revision: 1 }],
      review: { revision: 1 },
      discovery: { revision: 1 },
    })],
  }));
  assert.equal(findUnit(steered, "checkout-v2")?.reached, "plan");

  const scouted = buildSwarm(input({ teams: [team("checkout-v2", { status: "paused", revision: 2, discovery: { revision: 2 } })] }));
  assert.equal(findUnit(scouted, "checkout-v2")?.reached, "scout");
});

test("live and quiet", () => {
  const reason = "Waiting on a provider permission that only the owner can answer.";
  const blocked = (status: string) => team("checkout-v2", { status, reason: `  ${reason}  `, members: [member("stopped-a", { status: "stopped" })] });
  const merged = team("api", { status: "merged", createdAt: iso(90 * HOUR), members: [member("old", { status: "stopped", lastActivityAt: iso(80 * HOUR) })] });
  const model = buildSwarm(input({ teams: [blocked("blocked"), merged] }));
  assert.deepEqual(model.live.map(swarm => [swarm.id, swarm.kind, swarm.waiting]), [["checkout-v2", "team", 1]]);
  assert.ok(!model.quiet.some(unit => unit.id === "checkout-v2"));
  const unit = findUnit(model, "checkout-v2");
  assert.equal(unit?.live, true);
  assert.equal(unit?.hold, "blocked");
  assert.equal(unit?.active, undefined);
  assert.equal(unit?.waiting, 1);
  assert.equal(unit?.blockReason, reason);
  assert.deepEqual(unit?.agents.map(agent => agent.state), ["stopped"]);
  assert.equal(model.totals.waitingOnPerson, 1);
  assert.equal(model.quietOlder, 1);

  for (const status of ["cancelled", "merged", "ready-for-review", "no-change"]) {
    const quiet = buildSwarm(input({ teams: [blocked(status), merged] }));
    assert.equal(quiet.live.length, 0, status);
    assert.equal(quiet.totals.waitingOnPerson, 0, status);
    assert.equal(findUnit(quiet, "checkout-v2")?.blockReason, undefined, status);
  }

  const many = buildSwarm(input({
    teams: Array.from({ length: 14 }, (_, index) => team(`run-${index}`, { status: "cancelled", createdAt: iso(HOUR + index * 60_000) })),
  }));
  assert.equal(many.quiet.length, 12);
  assert.equal(many.quietOlder, 2);

  const mission14 = buildSwarm(input({
    teams: [
      ...Array.from({ length: 14 }, (_, index) => team(`sub-${index}`, { missionId: "M-1", status: "merged", createdAt: iso(HOUR + index * 60_000) })),
      team("sub-old", { missionId: "M-1", status: "merged", createdAt: iso(80 * HOUR) }),
    ],
    missions: [mission("M-1", { status: "ready-for-review", updatedAt: iso(1_000), coordinator: { memberId: "c", sessionId: "s-gone", status: "stopped" } })],
  }));
  assert.equal(mission14.live.length, 0);
  assert.equal(mission14.quiet.length, 12);
  assert.ok(!mission14.quiet.some(unit => unit.id === "sub-old"), "an old run does not ride on its mission's newer timestamp");
  assert.equal(mission14.quietOlder, 3);

  const churned = buildSwarm(input({
    teams: [
      team("weeks-old", { status: "merged", createdAt: iso(500 * HOUR), updatedAt: iso(2_000),
        members: [member("w", { status: "stopped", startedAt: iso(499 * HOUR), lastActivityAt: iso(498 * HOUR), reportedAt: iso(497 * HOUR) })] }),
      team("yesterday", { status: "merged", createdAt: iso(40 * HOUR), updatedAt: iso(2_000),
        members: [member("y1", { status: "stopped", lastActivityAt: iso(30 * HOUR) }), member("y2", { status: "stopped", revision: 0, reportedAt: iso(26 * HOUR) })] }),
      team("no-members", { status: "cancelled", createdAt: iso(10 * HOUR), updatedAt: iso(2_000) }),
    ],
  }));
  assert.deepEqual(churned.quiet.map(unit => unit.id), ["no-members", "yesterday"]);
  assert.equal(churned.quietOlder, 1);
  assert.equal(findUnit(churned, "yesterday")?.lastActivityAt, iso(26 * HOUR), "the latest activity of any member counts, whatever its revision");
  assert.equal(findUnit(churned, "no-members")?.lastActivityAt, iso(10 * HOUR), "a run without members ages from its creation");
});

test("a blocked run waits on the owner only outside a mission or goal, and counts each owner action once", () => {
  const reason = "Waiting on a provider permission.";
  const stopped = (id: string) => member(id, { status: "stopped", sessionId: `s-${id}` });
  const blocked = (id: string, over: Record<string, unknown> = {}) =>
    team(id, { status: "blocked", reason, members: [stopped(`${id}-m`)], ...over });

  const decisions = (...items: { id: string; revision: number; answer?: string }[]) => ({ decisions: items });
  const one = buildSwarm(input({ teams: [blocked("run", decisions({ id: "d1", revision: 1 }))] }));
  assert.equal(findUnit(one, "run")?.waiting, 1);
  assert.equal(one.totals.waitingOnPerson, 1);
  const two = buildSwarm(input({ teams: [blocked("run", decisions({ id: "d1", revision: 1 }, { id: "d2", revision: 1 }))] }));
  assert.equal(findUnit(two, "run")?.waiting, 2);
  assert.equal(two.totals.waitingOnPerson, 2);
  const settled = buildSwarm(input({ teams: [blocked("run", { revision: 2, ...decisions(
    { id: "d1", revision: 1 }, { id: "d2", revision: 2, answer: "yes" }, { id: "d3", revision: 2 },
  ) })] }));
  assert.equal(findUnit(settled, "run")?.waiting, 1);
  assert.equal(settled.totals.waitingOnPerson, 1);

  const held = buildSwarm(input({
    sessions: [session("s-held", { attention: attention("needs-you", { prompt: prompt(1) }) })],
    teams: [blocked("run", { members: [member("held", { sessionId: "s-held", status: "running" })] })],
  }));
  assert.equal(findAgent(held, "held")?.state, "needs-you");
  assert.equal(findUnit(held, "run")?.waiting, 0);
  assert.equal(held.live[0].waiting, 1);
  assert.equal(held.totals.waitingOnPerson, 1);

  const goal = buildSwarm(input({ teams: [blocked("run", { goal: { id: "g1", cycle: 2 } })] }));
  assert.equal(goal.live.length, 0);
  assert.equal(goal.totals.waitingOnPerson, 0);
  const goalUnit = findUnit(goal, "run");
  assert.equal(goalUnit?.live, false);
  assert.equal(goalUnit?.blockReason, reason);

  const heldMission = buildSwarm(input({
    teams: [blocked("sub", { missionId: "M-held" })],
    missions: [mission("M-held", { status: "blocked", coordinator: { memberId: "c", sessionId: "s-coord", status: "stopped" } })],
  }));
  assert.ok(!heldMission.live.some(swarm => swarm.id === "M-held"));
  assert.deepEqual(heldMission.held.map(item => item.id), ["M-held"]);
  const heldSub = heldMission.quiet.find(unit => unit.id === "sub");
  assert.equal(heldSub?.waiting, 0);
  assert.equal(heldSub?.blockReason, reason);
  assert.equal(heldMission.totals.waitingOnPerson, 0);

  const liveMission = buildSwarm(input({
    sessions: [session("s-coord", { attention: attention("working") })],
    teams: [blocked("sub", { missionId: "M-live" })],
    missions: [mission("M-live", { status: "working", coordinator: { memberId: "c", sessionId: "s-coord", status: "running" } })],
  }));
  const liveSwarm = liveMission.live.find(swarm => swarm.id === "M-live");
  assert.equal(liveSwarm?.kind, "mission");
  assert.equal(liveSwarm?.waiting, 0);
  const liveSub = findUnit(liveMission, "sub");
  assert.equal(liveSub?.live, false);
  assert.equal(liveSub?.blockReason, reason);

  const gone = buildSwarm(input({ teams: [blocked("run", { missionId: "M-gone" })] }));
  assert.deepEqual([gone.live, gone.totals.waitingOnPerson], [[], 0], "the owner cannot answer a team of a mission, also before its mission arrives");
  assert.equal(findUnit(gone, "run")?.blockReason, reason);

  const lost = buildSwarm(input({ teams: [team("run", { missionId: "M-gone", decisions: [{ id: "d1", revision: 1 }] })] }));
  const lostUnit = findUnit(lost, "run");
  assert.deepEqual([lost.live.length, lost.totals.waitingOnPerson, lostUnit?.waiting, lostUnit?.live && lostUnit.hold], [1, 0, 0, undefined], "its mission holds the decision, also before the mission arrives");

  const blank = buildSwarm(input({ teams: [blocked("run", { reason: "   " })] }));
  assert.equal(findUnit(blank, "run")?.blockReason, undefined);
  assert.ok(!Object.hasOwn(findUnit(blank, "run") ?? {}, "blockReason"));
});

test("stable order", () => {
  const build = (olderUpdate: string, newerUpdate: string) => buildSwarm(input({
    sessions: [session("s-a", { attention: attention("working") }), session("s-b", { attention: attention("working") })],
    teams: [
      team("checkout-v2", { createdAt: iso(5 * HOUR), updatedAt: olderUpdate, members: [member("a", { sessionId: "s-a" })] }),
      team("api", { createdAt: iso(1 * HOUR), updatedAt: newerUpdate, members: [member("b", { sessionId: "s-b" })] }),
    ],
  }));
  const first = build(iso(1_000), iso(2_000)).live.map(swarm => swarm.id);
  const second = build(iso(9_000), iso(100)).live.map(swarm => swarm.id);
  assert.deepEqual(first, ["api", "checkout-v2"]);
  assert.deepEqual(second, first);

  const waiting = buildSwarm(input({
    sessions: [session("s-a", { attention: attention("needs-you", { prompt: prompt(7) }) }), session("s-b", { attention: attention("working") })],
    teams: [
      team("checkout-v2", { createdAt: iso(5 * HOUR), members: [member("a", { sessionId: "s-a" })] }),
      team("api", { createdAt: iso(1 * HOUR), members: [member("b", { sessionId: "s-b" })] }),
    ],
  }));
  assert.equal(waiting.live.find(swarm => swarm.id === "checkout-v2")?.waiting, 1);
  assert.deepEqual(waiting.live.map(swarm => swarm.id), first);
});

test("missions", () => {
  const model = buildSwarm(input({
    sessions: [session("s-coord", { attention: attention("working") })],
    teams: [
      team("T-api", { missionId: "M-1", title: "API", status: "implementing", members: [member("b", { role: "implementer" })] }),
      team("T-schema", { missionId: "M-1", title: "Schema", status: "merged" }),
      team("T-orphan", { missionId: "M-gone", title: "Orphan", status: "implementing", members: [member("o", { role: "implementer" })] }),
    ],
    missions: [mission("M-1", {
      title: "checkout-v2",
      coordinator: { memberId: "c", sessionId: "s-coord", status: "running" },
      subtasks: [
        { id: "s1", repoProjectId: "api", title: "Schema", dependsOn: [], status: "done", teamId: "T-schema" },
        { id: "s2", repoProjectId: "api", title: "API", dependsOn: ["s1"], status: "running", teamId: "T-api" },
        { id: "s3", repoProjectId: "web", title: "Web", dependsOn: ["s2"], status: "queued" },
        { id: "s4", repoProjectId: "mobile", title: "Mobile", dependsOn: ["s1"], status: "blocked" },
      ],
    })],
  }));
  const swarm = model.live.find(item => item.id === "M-1");
  assert.equal(swarm?.kind, "mission");
  assert.deepEqual(swarm?.units.map(unit => unit.id), ["T-schema", "T-api"]);
  assert.deepEqual(findUnit(model, "T-api")?.dependsOn, ["T-schema"]);
  assert.deepEqual(swarm?.ghosts.map(ghost => [ghost.title, ghost.after]), [["Web", ["API"]], ["Mobile", ["Schema"]]]);
  assert.equal(model.live.find(item => item.id === "T-orphan")?.kind, "team");
  assert.equal(findAgent(model, "s-coord")?.role, "MC");
});

test("held missions stay reachable while live missions keep their lane", () => {
  const deadlineStopped = mission("M-deadline", {
    title: "Deadline mission", status: "blocked", stopReason: "deadline", repoProjectIds: ["api"], createdAt: iso(2 * HOUR),
    coordinator: { memberId: "c-deadline", sessionId: "s-deadline", status: "stopped" },
  });
  const paused = mission("M-paused", {
    status: "paused", createdAt: iso(3 * HOUR),
    coordinator: { memberId: "c-paused", sessionId: "s-paused", status: "stopped" },
  });
  const working = mission("M-working", {
    status: "working", createdAt: iso(4 * HOUR),
    coordinator: { memberId: "c-working", sessionId: "s-working", status: "running" },
  });
  const cancelled = mission("M-cancelled", {
    status: "cancelled", coordinator: { memberId: "c-cancelled", sessionId: "s-cancelled", status: "stopped" },
  });
  const ready = mission("M-ready", {
    status: "ready-for-review", coordinator: { memberId: "c-ready", sessionId: "s-ready", status: "stopped" },
  });
  const model = buildSwarm(input({ missions: [paused, deadlineStopped, working, cancelled, ready] }));
  const liveMissionIds = model.live.filter(swarm => swarm.kind === "mission").map(swarm => swarm.id);
  assert.deepEqual(model.held, [
    { id: "M-deadline", title: "Deadline mission", status: "blocked", repoProjectIds: ["api"], waiting: 0, costUsd: undefined, unmeasured: 0, stopReason: "deadline" },
    { id: "M-paused", title: "M-paused title", status: "paused", repoProjectIds: [], waiting: 0, costUsd: undefined, unmeasured: 0 },
  ]);
  assert.ok(!liveMissionIds.includes("M-deadline"), "a stopped coordinator without subtasks is not live");
  assert.ok(liveMissionIds.includes("M-working"), "a working coordinator remains live");
  assert.ok(!model.held.some(item => item.id === "M-working"));
  for (const id of ["M-cancelled", "M-ready"]) {
    assert.ok(!liveMissionIds.includes(id), id + " is not live");
    assert.ok(!model.held.some(item => item.id === id), id + " is not held");
  }
});

test("a mission counts the open decisions that the host takes an answer for, and a held mission keeps its waits and its cost", () => {
  const decisions = [{ id: "d1" }, { id: "d2", answer: "Yes" }], usage = { total: { cost: 2.25 }, unmeasuredMembers: 1 };
  const coordinator = (status: string) => ({ memberId: "c", sessionId: "s-coord", status });
  const read = (over: Record<string, unknown>) => buildSwarm(input({ missions: [mission("m-1", { decisions, usage, coordinator: coordinator("stopped"), ...over })] }));
  const halted = read({ status: "paused", canAnswerPaused: true });
  assert.deepEqual(halted.held, [{ id: "m-1", title: "m-1 title", status: "paused", repoProjectIds: [], waiting: 1, costUsd: 2.25, unmeasured: 1 }]);
  assert.deepEqual([halted.live, halted.totals.waitingOnPerson, halted.totals.costUsd, halted.totals.unmeasured], [[], 1, 2.25, 1]);
  for (const [over, waiting] of [[{ status: "paused" }, 0], [{ status: "blocked" }, 0], [{ status: "needs-input" }, 1], [{ status: "working" }, 1]] as const) {
    assert.equal(read(over).held[0]?.waiting, waiting, over.status);
    const live = read({ ...over, coordinator: coordinator("running") });
    assert.deepEqual([live.live[0]?.waiting, live.totals.waitingOnPerson], [waiting, waiting], `${over.status}, live`);
  }
});

test("only a paused team whose host refuses the answer leaves its open decision out of the count", () => {
  const waiting = (over: Record<string, unknown>) => {
    const model = buildSwarm(input({ teams: [team("checkout-v2", { decisions: [{ id: "d1", revision: 1 }], ...over })] }));
    return [findUnit(model, "checkout-v2")?.waiting, model.totals.waitingOnPerson];
  };
  assert.deepEqual(waiting({ status: "paused", held: false }), [0, 0]);
  assert.deepEqual(waiting({ status: "paused", held: true }), [1, 1]);
  assert.deepEqual(waiting({ status: "paused" }), [1, 1], "an older host sends no answer");
  assert.deepEqual(waiting({ status: "needs-input", held: false }), [1, 1], "the host sends false for a team that is not paused too");
});

test("the model says who the waiting work waits on for the role of the device", () => {
  assert.deepEqual([undefined, "owner", "controller", "viewer"].map(role => buildSwarm(input({ role })).waitsOn), ["you", "you", "the owner", "the owner"]);
});

test("solo", () => {
  const model = buildSwarm(input({
    sessions: [
      session("S-free", { attention: attention("working") }),
      session("s-b", { attention: attention("working") }),
      session("S-managed", { managedBy: { kind: "mission", missionId: "M-1" } }),
      session("S-archived", { archivedAt: iso(1_000) }),
    ],
    teams: [team("checkout-v2", { members: [member("b", { sessionId: "s-b" })] })],
  }));
  const solo = model.live.find(swarm => swarm.kind === "solo");
  assert.deepEqual(solo?.loose.map(agent => agent.id), ["S-free"]);
  assert.equal(findAgent(model, "S-free")?.role, "SO");
  assert.equal(findAgent(model, "S-free")?.projectId, input({ sessions: [session("S-free")] }).sessions[0].projectId);
  assert.ok(findAgent(model, "S-free")?.projectId);
  assert.equal(model.live[model.live.length - 1].kind, "solo");
});

test("earlier revision", () => {
  const model = buildSwarm(input({
    sessions: [
      session("s-old", { attention: attention("working") }),
      session("s-new", { attention: attention("working") }),
    ],
    teams: [team("checkout-v2", {
      revision: 2,
      members: [
        member("m-old", { sessionId: "s-old", revision: 1, status: "running" }),
        member("m-stopped", { sessionId: "s-gone", revision: 1, status: "stopped" }),
        member("m-new", { sessionId: "s-new", revision: 2, status: "running" }),
      ],
    })],
  }));
  const unit = findUnit(model, "checkout-v2");
  assert.deepEqual(allAgents(model.live[0]).map(agent => agent.id), ["m-old", "m-new"]);
  assert.equal(findAgent(model, "m-old")?.earlier, true);
  assert.equal(findAgent(model, "m-new")?.earlier, false);
  assert.equal(unit?.agents.length, 2);
  assert.equal(findAgent(model, "m-stopped"), undefined);
});

test("unmeasured agent counts reach every cost, and costs stay as measured", () => {
  const rollup = (cost: number, unmeasuredMembers?: number) => ({ total: { cost }, ...(unmeasuredMembers === undefined ? {} : { unmeasuredMembers }) });
  const model = buildSwarm(input({
    sessions: [session("s-solo-a", { usage: { cost: 0.4 } }), session("s-solo-b")],
    teams: [
      team("zero-run", { members: [member("z", { sessionId: "s-z" })], usage: rollup(0, 6) }),
      team("mixed-run", { members: [member("x", { sessionId: "s-x" })], usage: rollup(1.5, 2) }),
      team("mc-1", { missionId: "m-counted", members: [member("mc", { sessionId: "s-mc" })], usage: rollup(0, 1) }),
      team("ms-1", { missionId: "m-summed", members: [member("ms", { sessionId: "s-ms" })], usage: rollup(0.5, 4) }),
    ],
    missions: [
      mission("m-counted", { subtasks: [{ id: "st-1", repoProjectId: "api", title: "one", dependsOn: [], status: "running", teamId: "mc-1" }], usage: rollup(2, 3) }),
      mission("m-summed", { subtasks: [{ id: "st-2", repoProjectId: "api", title: "two", dependsOn: [], status: "running", teamId: "ms-1" }] }),
    ],
  }));
  const swarm = (id: string) => model.live.find(item => item.id === id);

  assert.equal(findUnit(model, "zero-run")?.costUsd, 0);
  assert.equal(findUnit(model, "zero-run")?.unmeasured, 6);
  assert.equal(swarm("zero-run")?.unmeasured, 6);
  assert.equal(swarm("mixed-run")?.costUsd, 1.5);
  assert.equal(swarm("mixed-run")?.unmeasured, 2);
  assert.equal(swarm("m-counted")?.costUsd, 2);
  assert.equal(swarm("m-counted")?.unmeasured, 3);
  assert.equal(swarm("m-summed")?.unmeasured, 4);
  assert.equal(swarm("solo")?.costUsd, 0.4);
  assert.equal(swarm("solo")?.unmeasured, 1);
  assert.equal(model.totals.costUsd, 0 + 1.5 + 2 + 0.4);
  assert.equal(model.totals.unmeasured, 6 + 2 + 3 + 4 + 1);
});

test("a usage without a price is not measured, a mixed total is a lower bound, and a real zero stays zero", () => {
  const usage = (cost: number, messages: number, unknown: number) => ({ cost, messages, pricing: { configured: messages - unknown, catalog: 0, provider: 0, unknown } });
  const run = (id: string, usages: (object | undefined)[], total: object, over: Record<string, unknown> = {}) =>
    team(id, { members: usages.map((item, index) => member(`${id}-${index}`, { usage: item })), usage: { total, unmeasuredMembers: usages.filter(item => !item).length }, ...over });
  const model = buildSwarm(input({
    sessions: [session("s-free", { usage: usage(0, 4, 0) }), session("s-unpriced", { usage: usage(0, 4, 4) }), session("s-coord", { usage: usage(0, 2, 2) })],
    teams: [
      run("free", [usage(0, 4, 0)], usage(0, 4, 0)),
      run("unpriced", [usage(0, 3, 3), usage(0, 2, 2)], usage(0, 5, 5)),
      run("mixed", [usage(1.5, 4, 0), usage(0.5, 4, 1), usage(0, 3, 3), undefined], usage(2, 11, 4)),
      run("sub", [usage(1, 4, 0), usage(0, 3, 3)], usage(1, 7, 3), { missionId: "m-1" }),
      run("old-host", [{ cost: 1.5 }, { cost: 0 }], { cost: 1.5 }),
      run("old-rows", [{ cost: 1.5 }, { cost: 0 }], usage(1.5, 7, 3)),
    ],
    missions: [mission("m-1", { coordinator: { memberId: "c", sessionId: "s-coord", status: "running" }, usage: { total: usage(1, 9, 5), unmeasuredMembers: 0 } })],
  }));
  const swarm = (id: string) => { const found = model.live.find(item => item.id === id); return [found?.costUsd, found?.unmeasured]; };
  const agents = (id: string) => ["0", "1", "2", "3"].flatMap(index => { const agent = findAgent(model, `${id}-${index}`); return agent ? [[agent.costUsd, agent.unmeasured]] : []; });
  assert.deepEqual([swarm("free"), agents("free")], [[0, 0], [[0, 0]]]);
  assert.deepEqual([swarm("unpriced"), agents("unpriced")], [[0, 2], [[undefined, 1], [undefined, 1]]]);
  assert.deepEqual([swarm("mixed"), agents("mixed")], [[2, 3], [[1.5, 0], [0.5, 1], [undefined, 1], [undefined, 1]]]);
  assert.deepEqual([swarm("m-1"), findUnit(model, "sub")?.unmeasured], [[1, 2], 1], "the mission counts the member of its team and its coordinator");
  assert.deepEqual([swarm("old-host"), agents("old-host")], [[1.5, 0], [[1.5, 0], [0, 0]]], "an older host sends no pricing");
  assert.deepEqual([swarm("old-rows"), agents("old-rows")], [[1.5, 1], [[1.5, 0], [0, 0]]], "an older host sends the pricing of the total only");
  assert.deepEqual([swarm("solo"), findAgent(model, "s-free")?.costUsd, findAgent(model, "s-unpriced")?.costUsd], [[0, 1], 0, undefined]);
  assert.deepEqual([model.totals.costUsd, model.totals.unmeasured], [6, 2 + 3 + 2 + 1 + 1]);
});

test("an evaluator member is drawn with its code in the review stage", () => {
  const model = buildSwarm(input({
    teams: [team("checkout-v2", { status: "reviewing", members: [member("m-eval", { role: "evaluator" })] })],
  }));
  const agent = findAgent(model, "m-eval");
  assert.equal(agent?.role, "EV");
  assert.equal(agent?.stage, "review");
});

test("an intent checker member is drawn with its code in the plan stage", () => {
  const model = buildSwarm(input({
    teams: [team("checkout-v2", { status: "planning", members: [member("m-intent", { role: "intent-checker" })] })],
  }));
  const agent = findAgent(model, "m-intent");
  assert.equal(agent?.role, "IC");
  assert.equal(agent?.stage, "plan");
});

test("tool-input observability follows host providerCapabilities with safe legacy default", () => {
  const capabilities = {
    claude: { observesToolInputs: false },
    "custom-hooks": { observesToolInputs: true },
    opencode: { observesToolInputs: false },
  };
  const model = buildSwarm(input({
    providerCapabilities: capabilities,
    sessions: [
      session("s-solo-custom", { provider: "custom-hooks", attention: attention("working") }),
      session("s-solo-off", { provider: "claude", attention: attention("working") }),
      session("s-coord", { provider: "custom-hooks", attention: attention("working") }),
    ],
    teams: [
      team("run-caps", {
        provider: "opencode",
        members: [
          member("m-custom", { provider: "custom-hooks" }),
          member("m-claude-off", { provider: "claude" }),
          member("m-opencode", { provider: "opencode" }),
          member("m-unknown", { provider: "unlisted" }),
        ],
      }),
    ],
    missions: [
      mission("m-1", { coordinator: { memberId: "c", sessionId: "s-coord", status: "running" } }),
    ],
  }));
  assert.equal(findAgent(model, "m-custom")?.observable, true);
  assert.equal(findAgent(model, "m-claude-off")?.observable, false);
  assert.equal(findAgent(model, "m-opencode")?.observable, false);
  assert.equal(findAgent(model, "m-unknown")?.observable, false);
  assert.equal(findAgent(model, "s-solo-custom")?.observable, true);
  assert.equal(findAgent(model, "s-solo-off")?.observable, false);
  assert.equal(findAgent(model, "s-coord")?.observable, true);

  const legacy = buildSwarm(input({
    sessions: [session("s-legacy", { provider: "custom-hooks", attention: attention("working") })],
    teams: [team("run-legacy", { members: [member("m-legacy", { provider: "opencode" })] })],
  }));
  assert.equal(findAgent(legacy, "s-legacy")?.observable, true);
  assert.equal(findAgent(legacy, "m-legacy")?.observable, true);
});

test("unit lastActivityAt prefers authoritative host value and falls back cleanly for legacy payloads", () => {
  const model = buildSwarm(input({
    teams: [
      team("host-recent", {
        status: "ready-for-review",
        createdAt: iso(90 * HOUR),
        updatedAt: iso(1_000),
        lastActivityAt: iso(6 * HOUR),
        members: [member("m1", { status: "stopped", startedAt: iso(89 * HOUR), lastActivityAt: iso(88 * HOUR) })],
      }),
      team("host-old", {
        status: "merged",
        createdAt: iso(200 * HOUR),
        updatedAt: iso(1_000),
        lastActivityAt: iso(80 * HOUR),
        members: [member("m2", { status: "stopped", lastActivityAt: iso(2 * HOUR) })],
      }),
      team("legacy-run", {
        status: "merged",
        createdAt: iso(30 * HOUR),
        updatedAt: iso(1_000),
        members: [member("m3", { status: "stopped", reportedAt: iso(12 * HOUR) })],
      }),
    ],
  }));
  assert.deepEqual(model.quiet.map(unit => unit.id), ["host-recent", "legacy-run"]);
  assert.equal(model.quietOlder, 1);
  assert.equal(findUnit(model, "host-recent")?.lastActivityAt, iso(6 * HOUR));
  assert.equal(findUnit(model, "legacy-run")?.lastActivityAt, iso(12 * HOUR));
});

test("buildSwarm maps spinnerOnly on agents and waitReasons on units", () => {
  const waitReasons = [
    { kind: "spinner-only", memberId: "m-spin-member", taskId: "t1", since: iso(120_000), summary: "Spinner-only screen." },
    { kind: "worker-slot", taskId: "t2", summary: "Waiting for worker slot." },
  ];
  const model = buildSwarm(input({
    sessions: [
      session("s-spin-member", { attention: attention("working") }),
      session("s-spin-att", { attention: attention("working", { spinnerOnlySince: iso(90_000) }) }),
      session("s-clear", { attention: attention("working") }),
    ],
    teams: [
      team("wait-run", {
        waitReasons,
        members: [
          member("m-spin-member", { sessionId: "s-spin-member", spinnerOnlySince: iso(120_000) }),
          member("m-spin-att", { sessionId: "s-spin-att" }),
          member("m-clear", { sessionId: "s-clear" }),
        ],
      }),
      team("quiet-run", {
        status: "ready-for-review",
        members: [member("m-done", { status: "reported" })],
      }),
    ],
  }));
  assert.equal(findAgent(model, "m-spin-member")?.spinnerOnly, true);
  assert.equal(findAgent(model, "m-spin-att")?.spinnerOnly, true);
  assert.equal(findAgent(model, "m-clear")?.spinnerOnly, false);
  assert.deepEqual(findUnit(model, "wait-run")?.waitReasons, waitReasons);
  assert.deepEqual(findUnit(model, "quiet-run")?.waitReasons, []);

  const unsortedReasons = [
    { kind: "linear-sync", summary: "Linear sync" },
    { kind: "worker-slot", summary: "Worker slot" },
    { kind: "custom-wait", summary: "Custom wait" },
    { kind: "stalled", summary: "Stalled" },
    { kind: "owner-decision", summary: "Owner decision" },
  ];
  const prioritizedModel = buildSwarm(input({
    teams: [team("unsorted-run", { waitReasons: unsortedReasons })],
  }));
  assert.deepEqual(
    findUnit(prioritizedModel, "unsorted-run")?.waitReasons.map(reason => reason.kind),
    ["owner-decision", "stalled", "worker-slot", "linear-sync", "custom-wait"],
  );
});
