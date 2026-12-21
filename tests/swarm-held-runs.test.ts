import assert from "node:assert/strict";
import test from "node:test";
import { swarmBoard, swarmHome, type SwarmBranch } from "../packages/host/src/swarm-view.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/web-swarm-data";
import { NOW, QUESTION, blockOf, homeOf, snapshotOf, teamOf } from "./swarm-harness.js";

const R1 = "Waiting on the owner to approve a provider permission.";
const R2 = "The merge check failed twice.";
const R3 = "Payments is blocked on the staging database.";
const R4 = "Paused until the rate limit window resets.";
const R5 = "Search index is blocked on a failed check.";
const RM = "Mission stopped after its coordinator exited.";

type Edit = Record<string, unknown>;
const waitingLine = (lines: string[]) => Number(/^(\d+) waiting on you/.exec(lines[1]!)?.[1]);

function fixtureWith(edits: Record<string, Edit>): SwarmFixture {
  const fixture = swarmFixture(NOW);
  for (const [title, edit] of Object.entries(edits)) Object.assign(teamOf(fixture, title), edit);
  return fixture;
}

function ownerWait(reason?: string): Record<string, Edit> {
  const probe = swarmFixture(NOW);
  const revision = teamOf(probe, "legacy-cleanup").revision;
  return { "legacy-cleanup": { status: "blocked", reason, decisions: [{ id: "held-decision", revision }] } };
}

function stopOf(fixture: SwarmFixture, title: string): SwarmBranch {
  const stop = swarmHome(snapshotOf(fixture), NOW).stops.find((item): item is SwarmBranch => item.key === `team:${teamOf(fixture, title).id}`);
  assert.ok(stop, `no stop for ${title}`);
  return stop;
}

function missionFixture(): SwarmFixture {
  const fixture = fixtureWith({ api: { status: "merged" }, web: { status: "merged" }, payments: { status: "blocked", reason: R3 } });
  for (const member of teamOf(fixture, "payments").members) member.status = "stopped";
  Object.assign(fixture.missions[0]!, { status: "blocked", reason: RM });
  fixture.missions[0]!.coordinator!.status = "stopped";
  return fixture;
}

test("a blocked run with every member stopped and an open decision shows as needing the owner with the host reason", () => {
  const fixture = fixtureWith(ownerWait(R1));
  const snapshot = snapshotOf(fixture);
  const stop = stopOf(fixture, "legacy-cleanup");
  assert.equal(stop.urgency, 0);
  assert.equal(stop.note, R1);
  assert.ok(stop.decision);
  assert.equal(stop.decision.owner, "team");
  const block = blockOf(homeOf(snapshot), "legacy-cleanup");
  assert.match(block, /· blocked · needs you/);
  assert.match(block, /■ 1 stopped/);
  assert.match(block, /▸ Waiting on the owner to approve/);
  assert.match(homeOf(snapshot, { interactive: true, selected: stop.key }).join("\n"), /\[a\] answer/);
});

test("held runs that wait on the owner sort before every run that does not", () => {
  const { stops } = swarmHome(snapshotOf(fixtureWith({ ...ownerWait(R1), "docs-refresh": { status: "blocked", reason: R2 } })), NOW);
  const urgencies = stops.map(stop => stop.urgency);
  const firstCalm = urgencies.findIndex(urgency => urgency > 0);
  assert.ok(urgencies.slice(0, firstCalm).every(urgency => urgency === 0));
  assert.ok(urgencies.slice(firstCalm).every(urgency => urgency > 0));
  const held = stops.filter(stop => stop.title === "legacy-cleanup" || stop.title === "docs-refresh");
  assert.deepEqual(held.map(stop => stop.urgency), [0, 1]);
});

test("the owner wait adds one to the number of people the header says it waits on", () => {
  const without = waitingLine(homeOf(snapshotOf(fixtureWith({ "legacy-cleanup": { status: "blocked", reason: R1 } }))));
  const withDecision = waitingLine(homeOf(snapshotOf(fixtureWith(ownerWait(R1)))));
  assert.equal(withDecision, without + 1);
});

test("a blocked run with every member stopped and no decision shows as held with its reason", () => {
  const fixture = fixtureWith({ "docs-refresh": { status: "blocked", reason: R2 } });
  const stop = stopOf(fixture, "docs-refresh");
  assert.equal(stop.urgency, 1);
  assert.equal(stop.note, R2);
  assert.equal(stop.decision, undefined);
  const block = blockOf(homeOf(snapshotOf(fixture)), "docs-refresh");
  assert.match(block, /· blocked/);
  assert.doesNotMatch(block, /needs you/);
  assert.match(block, /▸ The merge check failed twice/);
});

test("a paused run with every member stopped shows as paused with its reason", () => {
  const fixture = fixtureWith({ "rate-limits": { status: "paused", reason: R4 } });
  const stop = stopOf(fixture, "rate-limits");
  assert.equal(stop.urgency, 2);
  assert.equal(stop.note, R4);
  const block = blockOf(homeOf(snapshotOf(fixture)), "rate-limits");
  assert.match(block, /· paused/);
  assert.doesNotMatch(block, /needs you|needs input/);
});

test("a blocked run with a member waiting on the owner keeps the host reason and leaves the cue to that member's seat", () => {
  const fixture = fixtureWith({ "search-index": { status: "blocked", reason: R5 } });
  const stop = stopOf(fixture, "search-index");
  assert.equal(stop.urgency, 0);
  assert.equal(stop.note, R5);
  const block = blockOf(homeOf(snapshotOf(fixture)), "search-index");
  assert.match(block, /· blocked\b/);
  assert.doesNotMatch(block, /blocked · needs you/);
});

test("a mission with a blocked team and every other team closed shows once, with the mission reason, and keeps its blocked team", () => {
  const fixture = missionFixture();
  const snapshot = snapshotOf(fixture);
  const home = swarmHome(snapshot, NOW);
  const key = `mission:${fixture.missions[0]!.id}`;
  const missionStops = home.stops.filter(stop => stop.key === key);
  assert.equal(missionStops.length, 1);
  assert.equal(missionStops[0]!.urgency, 1);
  assert.equal(missionStops[0]!.note, RM);
  const payments = home.stops.find((stop): stop is SwarmBranch => stop.key === `team:${teamOf(fixture, "payments").id}`);
  assert.ok(payments);
  assert.equal(payments.urgency, 1);
  assert.equal(payments.note, R3);
  assert.equal(payments.rest, "blocked");
  const block = blockOf(homeOf(snapshot), "checkout-v2");
  assert.match(block, /blocked/);
  assert.equal(homeOf(snapshot).join("\n").split("checkout-v2").length - 1, 1);
});

test("a held run without a host reason falls back to the decision question or to the blocked word", () => {
  assert.equal(stopOf(fixtureWith(ownerWait()), "legacy-cleanup").note, QUESTION);
  assert.equal(stopOf(fixtureWith({ "docs-refresh": { status: "blocked" } }), "docs-refresh").note, "Blocked.");
});

test("runs in a closed state stay off the swarm home", () => {
  const fixture = fixtureWith({ "rate-limits": { status: "cancelled" }, "docs-refresh": { status: "ready-for-review" }, "legacy-cleanup": { status: "merged" } });
  const keys = new Set(swarmHome(snapshotOf(fixture), NOW).stops.map(stop => stop.key));
  for (const title of ["rate-limits", "docs-refresh", "legacy-cleanup"]) assert.equal(keys.has(`team:${teamOf(fixture, title).id}`), false, title);
  const noChange = fixtureWith({ "rate-limits": { status: "no-change" } });
  assert.equal(swarmHome(snapshotOf(noChange), NOW).stops.some(stop => stop.key === `team:${teamOf(noChange, "rate-limits").id}`), false);
});

test("the board for a held run that waits on the owner shows the cue and the host reason", () => {
  const snapshot = snapshotOf(fixtureWith(ownerWait(R1)));
  const team = snapshot.teams.find(item => item.title === "legacy-cleanup")!;
  const board = swarmBoard(snapshot, swarmHome(snapshot, NOW), team, [], NOW);
  assert.equal(board.rest, "blocked · needs you");
  assert.equal(board.stop.note, R1);
});
