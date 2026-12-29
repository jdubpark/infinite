import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import type { Page } from "playwright";
import type { FusePeriodReading, FuseView } from "../apps/mobile/src/features/halt/FuseBanner.tsx";
import type { TeamMember, TeamView } from "../apps/mobile/src/features/teams/model.ts";
import type { CreateGoal } from "../packages/host/src/goal-types.js";
import { parseGoalCreateBody } from "../packages/host/src/objective-input.js";
import { searchStateSchema } from "../packages/host/src/search-engine.js";
import { TeamError } from "../packages/host/src/teams.js";
import { observedAt, origin, pollUntil, setupWorkspacePhone } from "./fixtures/mobile-workspace-harness.ts";
import { lineup, standing, stubFixture, until } from "./fixtures/verdict-goals.ts";

const me = {
  role: "owner", goals: { enabled: true }, usage: { enabled: false }, teams: { enabled: true, lineup, evaluatorOverlaps: [] },
  projects: [{ id: "fixture", name: "Fixture", team: { checks: [{ command: "npm", args: ["test"] }] } }],
};
const closed = { state: "closed" as const, hour: { launches: 0, limit: 60 } };
const spending = (day?: Partial<FusePeriodReading>): FuseView => ({
  authoritative: true, host: closed,
  projects: [{ ...closed, projectId: "fixture", ...(day ? { day: { tokens: 0, listUsd: 0, spentUsd: 0, unmeasuredSessions: 0, available: true, ...day } } : {}) }],
});
const objective = "Keep cold start under one second.";
const finiteBody = {
  projectId: "fixture", title: objective, objective, successCriteria: "The benchmark passes.", nonGoals: [], allowedPaths: ["."], evidence: [],
  maxRuns: 3, maxMinutes: 60, extendMinutes: 0, maxTotalMinutes: 60, maxMembers: 24,
};
const { maxRuns: _maxRuns, ...eachCycle } = finiteBody;
const standingBody = { ...eachCycle, standing: { shape: "objective", cadenceMinutes: 360 } };
const unavailable = "The host did not report its current spending limits. A new goal that keeps going can start once it does.";

describe("standing goals on the phone", () => {
  const open = setupWorkspacePhone();

  function hostAtCurrentTime(t: TestContext, mode?: "supervised") {
    const host = stubFixture(t, mode);
    t.mock.timers.reset();
    return host;
  }
  async function phone(t: TestContext, path: string, host: ReturnType<typeof stubFixture>, fuse: () => unknown = spending) {
    const network = { fuse, losesReply: false };
    const sent: CreateGoal[] = [];
    const view = await open(path, me, "/api/project-groups", async page => {
      await page.route(`${origin}/api/fuse`, async route => {
        const reply = await network.fuse();
        await route.fulfill(reply ? { json: reply } : { status: 503, json: { error: "Unavailable" } });
      });
      await page.route(`${origin}/api/goals/*`, route => route.fulfill({ json: host.goals.get(new URL(route.request().url()).pathname.split("/").pop()!) }));
      await page.route(`${origin}/api/goals`, async route => {
        const body = route.request().postDataJSON();
        sent.push(body);
        try {
          const { goal, criteria, promote } = parseGoalCreateBody(body);
          const created = await host.goals.create(goal, undefined, criteria, promote);
          await (network.losesReply ? route.abort() : route.fulfill({ json: created }));
        } catch (error) {
          if (!(error instanceof TeamError)) throw error;
          await route.fulfill({ status: error.status, json: { error: error.message, code: error.code } });
        }
      });
    });
    t.after(() => view.page.close());
    return { ...view, sent, network, start: view.button("Start goal"), keepGoing: view.page.getByRole("checkbox", { name: "Keep going" }) };
  }
  async function describeGoal(page: Page) {
    await page.getByLabel("Desired outcome").fill(objective);
    await page.getByLabel("Success criteria").fill("The benchmark passes.");
  }
  async function repeatEverySixHours(page: Page) {
    await page.getByRole("checkbox", { name: "Keep going" }).click();
    await page.getByLabel("Minutes between cycle starts").fill("360");
  }
  const bodies = (sent: CreateGoal[]) => sent.map(({ requestId: _requestId, ...body }) => body);

  test("a finite goal sends its cycle limit and starts without the spending limits", async t => {
    const host = hostAtCurrentTime(t);
    const { page, start, sent } = await phone(t, "/goals/new", host, () => null);
    await describeGoal(page);
    await start.click();
    await page.getByRole("heading", { name: objective }).waitFor();
    assert.deepEqual(bodies(sent), [finiteBody]);
    assert.equal(host.goals.list()[0]!.maxRuns, 3);
  });

  test("a standing goal cannot start until the spending limits are on screen, then sends its schedule and no cycle limit", async t => {
    const host = hostAtCurrentTime(t);
    const answer = Promise.withResolvers<FuseView>();
    const { page, start, sent } = await phone(t, "/goals/new", host, () => answer.promise);
    await describeGoal(page);
    await repeatEverySixHours(page);
    await page.getByText("Reading the spending limits…").waitFor();
    assert.equal(await start.isDisabled(), true);
    answer.resolve(spending({ listUsdLimit: 25, spentUsdLimit: 0.004 }));
    await page.getByText("This workspace: $25.00 at list price or $0.0040 metered per day").waitFor();
    await page.getByText("A new cycle starts every 6 h until you pause or cancel the goal.").waitFor();
    await start.click();
    await page.getByRole("heading", { name: objective }).waitFor();
    assert.deepEqual(bodies(sent), [standingBody]);
    assert.deepEqual(host.goals.list()[0]!.standing, standingBody.standing);
  });

  test("no limit, a limit and an unreadable limit are told apart, and an old limit is never shown as current", async t => {
    const { page, network, start, keepGoing } = await phone(t, "/goals/new", hostAtCurrentTime(t), () => null);
    const limit = page.getByText("This workspace: $25.00 at list price per day");
    const none = page.getByText("No daily or weekly spending limit is set for this workspace or the host.");
    await describeGoal(page);
    await keepGoing.click();
    await pollUntil(page.getByText(unavailable));
    assert.equal(await start.isDisabled(), true);
    network.fuse = () => spending({ listUsdLimit: 25 });
    await pollUntil(limit);
    assert.equal(await start.isEnabled(), true);
    network.fuse = () => null;
    await pollUntil(page.getByText(unavailable));
    assert.equal(await limit.count(), 0);
    assert.equal(await start.isDisabled(), true);
    network.fuse = () => spending();
    await pollUntil(none);
    assert.equal(await start.isEnabled(), true);
  });

  test("a supervised workspace refuses a standing goal with a readable reason and still takes the finite one", async t => {
    const host = hostAtCurrentTime(t, "supervised");
    const { page, start, sent, keepGoing } = await phone(t, "/goals/new", host);
    await describeGoal(page);
    await repeatEverySixHours(page);
    await start.click();
    await page.getByRole("alert").filter({ hasText: "A standing goal needs an autonomous project. Start a finite goal, or make the project autonomous first." }).waitFor();
    assert.equal(host.goals.list().length, 0);
    await keepGoing.click();
    await start.click();
    await page.getByRole("heading", { name: objective }).waitFor();
    assert.deepEqual(bodies(sent), [standingBody, finiteBody]);
  });

  test("retrying an unconfirmed standing goal resends the same request, even when the spending limits cannot be read", async t => {
    const host = hostAtCurrentTime(t);
    const { page, button, network, start, sent } = await phone(t, "/goals/new", host);
    await describeGoal(page);
    await repeatEverySixHours(page);
    network.losesReply = true;
    await start.click();
    await page.getByRole("alert").filter({ hasText: "Delivery is unconfirmed" }).waitFor();
    network.losesReply = false;
    network.fuse = () => null;
    await pollUntil(page.getByText(unavailable));
    await button("Retry same request").click();
    await page.getByRole("heading", { name: objective }).waitFor();
    assert.deepEqual(bodies(sent), [standingBody, standingBody]);
    assert.equal(sent[1]!.requestId, sent[0]!.requestId);
    assert.equal(host.goals.list().length, 1);
  });

  test("a standing goal shows its schedule, an early start after new direction, and the limits the host applies", async t => {
    const host = hostAtCurrentTime(t);
    const goal = await host.goals.create({ ...standing(360), maxMembers: 200 });
    host.goals.start();
    const { request } = await until(() => host.teams.launches[0]!, Boolean, "the first cycle");
    host.teams.settle(request.requestId, "ready-for-review", {}, 4);
    await until(() => host.goals.get(goal.id), value => !value.activeTeamId, "the end of the first cycle");
    const { page, button } = await phone(t, `/goal/${goal.id}`, host);
    await page.getByText("1 cycle · standing · 4 agent attempts, readers not counted").first().waitFor();
    const schedule = page.getByText(/^Repeats every 6 h · Next cycle scheduled /);
    await schedule.waitFor();
    assert.doesNotMatch(await schedule.innerText(), /sooner/);
    await button("Work limits").click();
    await page.getByText("Each cycle gets 5 minutes and at most 60 agents. The goal has no cycle limit.").waitFor();
    await page.getByText(/^Readers are read-only agents with a separate allowance\./).waitFor();
    await host.goals.steer(goal.id, { requestId: crypto.randomUUID(), revision: goal.revision, text: "Look at the flaky check first" });
    await pollUntil(page.getByText(/^Repeats every 6 h · Next cycle scheduled .* · New input can start it sooner$/));
  });

  test("a run shows each search with its own plan's task, what every attempt is doing, and where each agent runs", async t => {
    const [light, strong] = [lineup.implementers[0]!, lineup.escalations[0]!];
    const member = (memberId: string, revision: number, status: string, over: Partial<TeamMember> = {}) => ({
      memberId, sessionId: `session-${memberId}`, role: "implementer", revision, title: "implementer", status, provider: "codex", taskId: "task-1", startedAt: observedAt, modelProfile: light, ...over,
    }) as TeamMember;
    const task = (title: string) => ({ id: "task-1", title, instructions: "Do it.", paths: ["src"], dependsOn: [], status: "running", memberId: "third" });
    const search = (over: object) => searchStateSchema.parse({
      id: "first-search", mode: "live", start: "after-fail", state: "wide", criterionId: "c1", command: "parser-test", decisionKey: "task-1", baseCommit: "b".repeat(40), ...over });
    const gate = (result: string) => ({ result, ms: 10, at: observedAt });
    const team = {
      id: "run", projectId: "fixture", provider: "codex", title: "Read the export", objective: "Read every export.", parallelism: 3, revision: 2, status: "implementing", round: 0,
      createdAt: observedAt, updatedAt: observedAt, workspace: "/work/run", branch: "infinite/run", baseCommit: "b".repeat(40), lineup,
      tasks: [task("Update exporter")], continuations: [{ revision: 1, tasks: [task("Repair parser")] }], decisions: [], checks: [], steering: [], events: [],
      members: [member("first", 1, "stopped", { modelProfile: { ...light, id: "backup", label: "Backup worker" } }), member("second", 1, "stopped", { modelProfile: strong }),
        member("third", 2, "running", { sprite: {} }), member("fourth", 2, "queued", { startedAt: undefined, modelProfile: strong }), member("fifth", 2, "running")],
      searches: [
        search({ revision: 1, state: "resolved", winner: "second", contestants: [{ memberId: "first", profileId: "light", gate: gate("fail-check") }, { memberId: "second", profileId: "strong", gate: gate("pass") }] }),
        search({ id: "second-search", revision: 2, contestants: [{ memberId: "third", profileId: "light" }, { memberId: "fourth", profileId: "strong" }] }),
      ],
    } as unknown as TeamView;
    const { page, button } = await open("/team/run", me, "/api/project-groups", async view => {
      await view.route(`${origin}/api/teams/run`, route => route.fulfill({ json: team }));
    });
    t.after(() => page.close());
    await page.getByRole("tab", { name: /^Tasks/ }).click();
    await button("Search attempts (4)").click();
    for (const lines of [
      ["Repair parser · revision 1", "Attempt 2 won", "Attempt 1 · Light worker · check failed", "Attempt 2 · Strong worker · check passed, winner"],
      ["Update exporter", "In progress", "Attempt 1 · Light worker · working", "Attempt 2 · Strong worker · queued"],
    ]) {
      const last = page.getByText(lines[3]!, { exact: true });
      await last.waitFor();
      assert.deepEqual(await last.locator("..").locator("span").allInnerTexts(), lines);
    }
    await page.getByRole("tab", { name: /^Agents/ }).click();
    await page.getByRole("button", { name: /Working\. Runs in a Sprite\./ }).waitFor();
    await page.getByRole("button", { name: /Working\. Runs on the host\./ }).waitFor();
    assert.doesNotMatch(await page.getByRole("button", { name: /Queued\./ }).getAttribute("aria-label") ?? "", /Runs /);
  });
});
