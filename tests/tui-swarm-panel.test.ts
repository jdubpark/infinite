import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { STAGE_LABEL, STAGES, STATE_LABEL, STATE_MARK, type Agent, type SwarmModel } from "@infinite/attention/swarm";
import { createClientApi } from "../packages/host/src/client-api.js";
import { readSwarm } from "../packages/host/src/swarm-cli.js";
import { boardFrame } from "../packages/host/src/swarm-render.js";
import { swarmBoard, swarmHome } from "../packages/host/src/swarm-view.js";
import { adaptClientApiToWorkbenchApi } from "../packages/host/src/tui-bridge.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { hostEntryRun } from "./fixtures/host-entry-run.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/swarm-data";
import { openPanels, type Handler } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";
import { inProcessHost } from "./helpers.js";
import { entriesOf, hostApi, hostReply, teamOf } from "./swarm-harness.js";

const refused = Object.assign(new Error("Host returned HTTP 503. The host is busy."), { status: 503 });
const LIST = "/teams?view=list";
const swarmRoutes = ["/me", "/sessions", LIST, "/missions", "/goals", "/routines", "/machine/resources"];
const answer = (fixture: SwarmFixture): Handler => path => {
  const [, kind, id] = /^\/(projects|teams|sessions)\/([^/]+)\/(?:graph\/map|context)$/.exec(path) ?? [];
  if (kind) return { projects: fixture.maps, teams: fixture.touches, sessions: fixture.sessionTouches }[kind]?.[id!];
  return swarmRoutes.includes(path) ? hostReply(fixture, path) : undefined;
};

function smallSwarm(): SwarmFixture {
  const fixture = swarmFixture(Date.now());
  const team = teamOf(fixture, "search-index"), solo = fixture.sessions.find(session => session.title === "explore flaky test")!;
  const members = team.members.slice(0, 4);
  ["project-manager", "implementer", "reviewer", "scout"].forEach((role, index) => Object.assign(members[index]!, { role }));
  Object.assign(team, { members });
  solo.title = "flaky test";
  return { ...fixture, teams: [team], missions: [], sessions: [...fixture.sessions.filter(session => members.some(member => member.sessionId === session.id)), solo] };
}

const modelOf = async (fixture: SwarmFixture) => readSwarm(hostApi(fixture).api, { role: "owner" } as never);

async function openSwarm(t: Parameters<typeof openPanels>[0], get: Handler, options: Partial<Parameters<typeof openPanels>[1]> = {}) {
  const ui = await openPanels(t, { get, project: null, ...options });
  ui.send("\x1b[51;5u");
  await waitForCondition(() => ui.state().activeWorkspace === "swarm");
  const tab = async (subView: "lanes" | "wall" | "areas") => {
    while (ui.state().swarm.subView !== subView) {
      const before = ui.state().swarm.subView;
      ui.send("v");
      await waitForCondition(() => ui.state().swarm.subView !== before);
    }
  };
  return { ...ui, tab };
}

function tiles(screen: string): string[][] {
  const lines = screen.split("\n").map(line => [...line]);
  return lines.flatMap((line, y) => line.flatMap((char, x) => {
    const end = line.indexOf("┐", x);
    if (char !== "┌" || end < 0) return [];
    return [[0, 1, 2, 3].map(row => lines[y + row]!.slice(x + 1, end).join("").replace(/[─▸>]+/g, " ").replace(/\s+/g, " ").trim())];
  })).filter(tile => tile[3]!.startsWith("tool:"));
}

const tileOf = (agent: Agent) => [
  [agent.role, agent.provider, agent.model].filter(Boolean).join(" · "),
  `${STATE_MARK[agent.state].mark} ${STATE_LABEL[agent.state]}`,
  `${agent.title} ${agent.costUsd === undefined ? "not measured" : `$${agent.costUsd.toFixed(2)}`}`,
  `tool: ${agent.tool ?? "—"}${agent.stage ? ` ${STAGE_LABEL[agent.stage]}` : ""}`,
];

const agentsOf = (model: SwarmModel) => model.live.flatMap(swarm => swarm.kind === "solo" ? swarm.loose
  : [...(swarm.kind === "mission" && swarm.coordinator ? [swarm.coordinator] : []), ...swarm.units.flatMap(unit => [...unit.agents, ...unit.side])]);

test("the Swarm view draws the same agents, roles, states and stages that infinite swarm prints", async t => {
  const fixture = smallSwarm(), snapshot = await modelOf(fixture), now = Date.now();
  const [team, solo] = snapshot.model.live;
  assert.ok(team?.kind === "team" && solo?.kind === "solo");
  const agents = [...team.units[0]!.agents, ...team.units[0]!.side];
  assert.deepEqual(agents.map(agent => [agent.role, agent.provider, agent.state]), [
    ["PM", "claude", "working"], ["SC", "opencode", "fault"], ["IM", "codex", "working"], ["RV", "claude", "needs-you"],
  ]);
  const record = snapshot.teams[0]!;
  const printed = boardFrame(swarmBoard(snapshot, swarmHome(snapshot, now, "owner"), record, entriesOf(record), now, "owner"), { width: 100, color: "none", now }).join("\n");
  for (const agent of agents) assert.ok(printed.includes(`[${agent.role} ${STATE_MARK[agent.state].mark} ${STATE_LABEL[agent.state]}] ${agent.title}`), printed);

  const ui = await openSwarm(t, answer(fixture));
  await ui.shows("search-index", "Solo sessions", "agents 5", "1 waiting on you");
  const lines = ui.screen().split("\n"), header = lines.find(line => line.includes("UNIT"))!, row = lines.find(line => line.includes("search-index"))!;
  for (const stage of STAGES) {
    const x = header.indexOf(STAGE_LABEL[stage].toUpperCase());
    assert.ok(x > 0, header);
    const marks = agents.filter(agent => agent.stage === stage).map(agent => STATE_MARK[agent.state].mark).join("");
    assert.equal(row.slice(x, x + 6).trim(), marks || (team.units[0]!.active === stage ? "-" : ""), `${stage}\n${ui.screen()}`);
  }
  await ui.tab("wall");
  await ui.shows("tool: Edit");
  assert.deepEqual(tiles(ui.screen()), [...agents, ...solo.loose].map(tileOf));
});

test("the whole fixture's missions, teams and solo sessions keep the model's agents and counts", async t => {
  const fixture = swarmFixture(Date.now()), at = new Date().toISOString();
  fixture.missions.push({ id: "44444444-4444-4444-8444-444444444444", title: "held-rollout", status: "paused", createdAt: at, updatedAt: at, subtasks: [], decisions: [] });
  const { model } = await modelOf(fixture);
  const ui = await openSwarm(t, answer(fixture), { rows: 100, cols: 160 });
  const agents = agentsOf(model);
  await ui.shows("checkout-v2", `agents ${agents.length}`, `${model.totals.waitingOnPerson} waiting on you`, "Quiet (3 runs collapsed)");
  assert.match(ui.screen(), /held-rollout.*— paused/);
  await ui.tab("wall");
  await ui.shows("tool: Edit");
  assert.deepEqual(tiles(ui.screen()).map(tile => tile[0]), agents.map(agent => tileOf(agent)[0]));
});

test("the Swarm view says that it loads, shows the host's reason, and keeps the last swarm after a failed read", async t => {
  const fixture = smallSwarm();
  let list: () => unknown = () => new Promise(() => {});
  const ui = await openSwarm(t, path => path === LIST ? list() : answer(fixture)(path));
  await ui.shows("INSPECT · Loading…");
  assert.ok(!/search-index|agents \d|No live swarms|No active swarms|\$/.test(ui.screen()), "a swarm that is still loading claims no agent, count or cost");

  list = () => { throw refused; };
  const failing = await openSwarm(t, path => path === LIST ? list() : answer(fixture)(path));
  await failing.shows("Could not load the swarm: Host returned HTTP 503. The host is busy.", "INSPECT · Not loaded.");
  list = () => ({ teams: fixture.teams });
  await failing.shows("search-index", "agents 5");
  list = () => { throw refused; };
  await failing.shows("Could not refresh the swarm. The last loaded data is shown. Host returned HTTP 503", "search-index", "agents 5");
});

test("the swarm is read only while its view is open", async t => {
  const fixture = smallSwarm();
  const ui = await openSwarm(t, answer(fixture));
  await ui.shows("search-index");
  await waitForCondition(() => ui.reads(LIST) >= 2, 5000);
  ui.send("\x1b[49;5u");
  await waitForCondition(() => ui.state().activeWorkspace === "board");
  const reads = ui.reads(LIST);
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(ui.reads(LIST), reads);
});

test("a selected run stays selected when a refresh moves it", async t => {
  const fixture = swarmFixture(Date.now());
  const ui = await openSwarm(t, answer(fixture));
  await ui.shows("INSPECT · search-index");
  ui.send("j");
  await ui.shows("INSPECT · fix-login");
  fixture.teams = fixture.teams.filter(team => team.title !== "search-index");
  await waitForCondition(() => !ui.screen().includes("search-index"), 5000);
  await ui.shows("▸ fix-login", "INSPECT · fix-login");
  ui.send("j");
  await ui.shows("INSPECT · checkout-v2", "next: emails (queued after api, payments)");
});

test("the project filter hides the runs and sessions of other projects", async t => {
  const fixture = smallSwarm();
  const other = { ...teamOf(fixture, "search-index"), id: "33333333-3333-4333-8333-333333333333", title: "billing-export", projectId: "repo-1" };
  fixture.teams.push(other);
  const ui = await openSwarm(t, answer(fixture), { project: "proj-1" });
  await ui.shows("billing-export", "agents 4");
  assert.ok(!/search-index|Solo sessions/.test(ui.screen()), ui.screen());
  ui.send("/board all\r");
  await waitForCondition(() => ui.state().board.projectFilterId === null);
  ui.send("\x1b[51;5u");
  await ui.shows("billing-export", "search-index", "Solo sessions", "agents 9");
});

test("Areas shows the paths that the plan, the recorded tool calls and Git name, and who sent no signal", async t => {
  const fixture = swarmFixture(Date.now());
  Object.assign(teamOf(fixture, "search-index").tasks[0]!, { changedPaths: { paths: ["src/search/indexer/build.ts"], truncated: false } });
  let context: (path: string) => unknown = () => new Promise(() => {});
  const get: Handler = path => path.endsWith("/context") ? context(path) : answer(fixture)(path);
  const ui = await openSwarm(t, get, { rows: 100, cols: 160 });
  await ui.shows("search-index");
  await ui.tab("areas");
  await ui.shows("reads and edits: Loading…", "shop-api › src/search ", "planned:    IM implementer 2 (search-index), IM implementer 4 (search-index)");
  assert.ok(!/read: |edit: /.test(ui.screen()), ui.screen());
  context = path => answer(fixture)(path);
  const loaded = await openSwarm(t, get, { rows: 100, cols: 160 });
  await loaded.tab("areas");
  await loaded.shows(
    "read:       IM implementer 2 (search-index), IM implementer 3 (search-index)", "edit:       IM implementer 2 (search-index)",
    "integrated: IM implementer 2 (search-index)", "no signal:", "IM implementer 4 (search-index)", "shop-web › app/checkout", "SO review notes",
  );
  assert.match(loaded.screen(), /shop-api › src\/domain\/cart\s/);
});

test("the Swarm view shows what a real host answers, and its blocked run waits on the owner", { timeout: 120_000 }, async t => {
  const host = await inProcessHost({
    configure: config => {
      const run = hostEntryRun(), at = new Date().toISOString();
      Object.assign(run, { projectId: "rehearsal", status: "blocked", reason: "The base branch is protected.", createdAt: at, updatedAt: at });
      for (const member of run.members) Object.assign(member, { revision: run.revision, ...(member.status === "running" ? { status: "stopped" } : {}) });
      mkdirSync(join(config.stateDir, "teams"), { recursive: true });
      writeSealed(join(config.stateDir, "teams", `${run.id}.sealed`), readFileSync(config.keyFile), `team:${run.id}`, { run, fingerprint: "fixture", receipts: {}, prepared: true });
    },
  });
  t.after(() => host.stop());
  await host.fetchApi("/sessions", "owner", { requestId: randomUUID(), provider: "demo", projectId: "rehearsal", title: "Release notes", prompt: "Initial request" });
  const client = createClientApi({ origin: host.origin, token: host.tokens.owner });
  const ui = await openSwarm(t, () => undefined, { api: adaptClientApiToWorkbenchApi(client), rows: 60 });
  await ui.shows("Host entry run", "INSPECT · Host entry run (blocked) · 1 waiting on you · The base branch is protected.", "Solo sessions");
  await ui.tab("wall");
  await ui.shows("SO · demo");
  const { model } = await readSwarm(client, client.json("/me"));
  assert.deepEqual(agentsOf(model).map(agent => agent.role).sort(), ["IM", "IM", "PM", "PR", "RV", "SO"]);
  assert.deepEqual(tiles(ui.screen()).map(([name, , title]) => [name, title]), agentsOf(model).map(agent => [tileOf(agent)[0], tileOf(agent)[2]]));
  await ui.tab("areas");
  await ui.shows("no signal:");
  assert.ok(!ui.screen().includes("Could not"), ui.screen());
});
