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
import type { QueueDecision } from "../packages/tui/src/state/types.js";
import { hostEntryRun } from "./fixtures/host-entry-run.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/swarm-data";
import { openPanels, type Handler } from "./fixtures/tui-panels.js";
import { makeMockApi, waitForCondition } from "./fixtures/tui-runtime.js";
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
  const select = async (key: string, title: string) => {
    while (ui.state().swarm.selectedUnitKey !== key) {
      const before = ui.state().swarm.selectedUnitKey;
      ui.send("j");
      await waitForCondition(() => ui.state().swarm.selectedUnitKey !== before);
    }
    await ui.shows(`INSPECT · ${title}`);
  };
  const enter = async () => {
    const before = ui.state().navigationStack;
    ui.send("\r");
    await waitForCondition(() => ui.state().navigationStack !== before).catch(() => {});
    const top = ui.state().navigationStack.at(-1);
    return top?.kind === "deep" ? top.view : top?.workspace;
  };
  const back = async () => {
    ui.send("\x1b[51;5u");
    await waitForCondition(() => ui.screen().includes("INSPECT · ") && !ui.screen().includes("INSPECT · Loading…"));
  };
  return { ...ui, tab, select, enter, back };
}

function heldMission(title = "held-rollout", repository = "shop-api"): SwarmFixture["missions"][number] {
  const at = new Date().toISOString();
  return { id: randomUUID(), title, status: "paused", repoProjectIds: [repository], createdAt: at, updatedAt: at, subtasks: [], decisions: [] };
}

const boardItem = (kind: "team" | "mission", { id, title }: { id: string; title: string }) => {
  const at = new Date().toISOString();
  return { kind, id, title, groupId: "proj-1", projectName: "Alpha", column: "needs-input", status: "waiting", detail: title, createdAt: at, updatedAt: at };
};

function openDecision(kind: "team" | "mission" | "session", { id, title }: { id: string; title: string }): QueueDecision {
  const since = new Date().toISOString(), shared = { key: `${kind}:${id}:1`, since, origin: { id, title }, answerPath: `/${kind}s/${id}/answer` };
  if (kind !== "session") return { ...shared, kind, revision: 1, decision: { id: "1", question: `Continue ${title}?`, options: ["Yes", "No"], createdAt: since } };
  return { ...shared, kind, prompt: { id: 1, kind: "question", title: `Continue ${title}?`, options: [{ index: 0, label: "Yes", role: "accept" }], acceptsText: true, source: "hook" } };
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
  const fixture = swarmFixture(Date.now());
  fixture.missions.push(heldMission());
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

test("a failed read of the swarm cancels the reads that still run beside it", async t => {
  const { api } = makeMockApi({ onGet: answer(smallSwarm()) }), running: AbortSignal[] = [];
  const json: typeof api.json = (path, body, signal, headers, method) => {
    if (path === LIST) return Promise.reject(refused);
    if (path !== "/missions") return api.json(path, body, signal, headers, method);
    running.push(signal!);
    return new Promise(() => {});
  };
  const ui = await openSwarm(t, () => undefined, { api: { ...api, json } });
  await ui.shows("Could not load the swarm: Host returned HTTP 503.");
  assert.equal(running[0]?.aborted, true);
});

test("the swarm is read only while its view is open", async t => {
  const fixture = smallSwarm();
  const ui = await openSwarm(t, answer(fixture));
  await ui.shows("search-index");
  await waitForCondition(() => ui.reads(LIST) >= 2, 5000);
  assert.deepEqual(["/goals", "/routines", "/machine/resources"].map(ui.reads), [0, 0, 0], "the view reads nothing that it does not draw");
  ui.send("\x1b[49;5u");
  await waitForCondition(() => ui.state().activeWorkspace === "board");
  const reads = ui.reads(LIST);
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(ui.reads(LIST), reads);
});

test("a selected run stays selected when a refresh moves it, and Enter opens the drawn selection", async t => {
  const fixture = swarmFixture(Date.now()), login = teamOf(fixture, "fix-login");
  const ui = await openSwarm(t, answer(fixture));
  await ui.shows("INSPECT · search-index");
  ui.send("j");
  await ui.shows("INSPECT · fix-login");
  fixture.teams = fixture.teams.filter(team => team.title !== "search-index");
  await waitForCondition(() => !ui.screen().includes("search-index"), 5000);
  await ui.shows("▸ fix-login", "INSPECT · fix-login");
  assert.deepEqual(await ui.enter(), { kind: "team", teamId: login.id, tab: "board" });
  await ui.back();
  ui.send("j");
  await ui.shows("INSPECT · checkout-v2", "next: emails (queued after api, payments)");
  ui.send("k");
  await ui.shows("INSPECT · fix-login");
  fixture.teams = fixture.teams.filter(team => team !== login);
  await waitForCondition(() => !ui.screen().includes("fix-login"), 5000);
  await ui.shows("▸ checkout-v2");
  assert.deepEqual(await ui.enter(), { kind: "mission", missionId: fixture.missions[0]!.id });
});

test("Enter opens the selected Swarm row, whatever the Board has selected, and the strip names what it opens", async t => {
  const fixture = swarmFixture(Date.now()), held = heldMission(), login = teamOf(fixture, "fix-login"), search = teamOf(fixture, "search-index");
  const [mission] = fixture.missions;
  fixture.missions.push(held);
  const ui = await openSwarm(t, path => path === "/board" ? { items: [boardItem("team", login)] } : answer(fixture)(path), { rows: 100, cols: 160 });
  await waitForCondition(() => ui.state().board.snapshot.items.length === 1);
  await ui.shows("INSPECT · search-index", "[Enter] Open Team   [v]");
  assert.deepEqual(await ui.enter(), { kind: "team", teamId: search.id, tab: "board" });
  for (const { id, title } of [mission!, held]) {
    await ui.back();
    await ui.select(`mission:${id}`, title);
    await ui.shows("[Enter] Open Mission   [v]");
    assert.deepEqual(await ui.enter(), { kind: "mission", missionId: id });
  }

  const small = smallSwarm(), alone = await openSwarm(t, answer(small));
  await alone.shows("INSPECT · search-index");
  await alone.select("solo", "Solo sessions");
  await alone.shows("[Enter] Open Session   [v]");
  assert.deepEqual(await alone.enter(), { kind: "session", sessionId: small.sessions.at(-1)!.id, tab: "chat" });
  small.teams = [];
  small.sessions = [];
  await alone.back();
  await alone.shows("INSPECT · No live swarms active");
  assert.ok(!alone.screen().includes("[Enter]"), alone.screen());
});

test("Enter on several solo sessions opens the Sessions list, which keeps the sessions of the shown project", async t => {
  const fixture = smallSwarm(), solo = fixture.sessions.at(-1)!;
  const session = (title: string, projectId: string) => ({ ...solo, id: randomUUID(), title, projectId });
  fixture.teams = [];
  fixture.sessions = [session("hidden one", "shop-web"), session("first note", "repo-1"), session("hidden two", "shop-web"), session("second note", "repo-1")];
  const ui = await openSwarm(t, answer(fixture), { project: "proj-1" });
  await ui.shows("INSPECT · Solo sessions (2 sessions)", "[Enter] Open Sessions List   [v]");
  assert.equal(await ui.enter(), "sessions");
  await ui.shows("SESSIONS (2/4)", "▸ first note", "second note");
  assert.ok(!ui.screen().includes("hidden"), ui.screen());
  ui.send("j");
  await ui.shows("▸ second note");
  assert.deepEqual(await ui.enter(), { kind: "session", sessionId: fixture.sessions[3]!.id, tab: "chat" });
});

test("the answer key takes the item that the shown panel has selected", async t => {
  const fixture = swarmFixture(Date.now()), none = "No open decision for the selected item.";
  const login = teamOf(fixture, "fix-login"), [mission] = fixture.missions, notes = fixture.sessions.find(session => session.title === "review notes")!;
  const decisions = [openDecision("team", login), openDecision("mission", mission!), openDecision("session", notes)];
  const ui = await openSwarm(t, path => path === "/board" ? { items: [boardItem("team", login)] } : path === "/decision-queue" ? { decisions } : answer(fixture)(path), { rows: 100, cols: 160 });
  await waitForCondition(() => ui.state().board.snapshot.items.length === 1 && ui.state().decisions.decisions.length === 3);
  const press = async (expected: string) => {
    const shown = () => { const top = ui.state().overlays.at(-1); return top?.kind === "decision-inline" ? top.decisionKey : ui.state().statusMessage; };
    ui.send("a");
    await waitForCondition(() => shown() === expected).catch(() => {});
    assert.equal(shown(), expected);
    if (expected !== none) ui.send("\x1b");
    await waitForCondition(() => ui.state().overlays.length === 0);
  };
  const ignored = async () => {
    ui.send("a");
    ui.send("?");
    await waitForCondition(() => ui.state().overlays.at(-1)?.kind === "help");
    assert.deepEqual(ui.state().overlays.map(overlay => overlay.kind), ["help"], ui.state().activeWorkspace);
    ui.send("?");
    await waitForCondition(() => ui.state().overlays.length === 0);
  };
  await ui.shows("INSPECT · search-index");
  await press(none);
  await ui.select(`mission:${mission!.id}`, "checkout-v2");
  await press(decisions[1]!.key);
  await ui.select("solo", "Solo sessions");
  await press(decisions[2]!.key);

  ui.send("\x1b[52;5u");
  await waitForCondition(() => ui.state().activeWorkspace === "sessions");
  await press(none);
  while (ui.state().sessions.selectedSessionId !== notes.id) {
    const before = ui.state().sessions.selectedSessionId;
    ui.send("j");
    await waitForCondition(() => ui.state().sessions.selectedSessionId !== before);
  }
  await press(decisions[2]!.key);
  for (const [key, workspace] of [["\x1b[53;5u", "system"], ["\x1b[50;5u", "decisions"]] as const) {
    ui.send(key);
    await waitForCondition(() => ui.state().activeWorkspace === workspace);
    await ignored();
  }
  ui.send("\x1b[49;5u");
  await waitForCondition(() => ui.state().activeWorkspace === "board");
  await press(decisions[0]!.key);
});

test("the project filter hides the runs, missions and sessions of other projects, also before the Board was read", async t => {
  const fixture = smallSwarm(), planning = (title: string, repository: string, seconds: number): SwarmFixture["missions"][number] => ({
    ...heldMission(title, repository), status: "planning", createdAt: new Date(Date.now() + seconds * 1000).toISOString(),
    coordinator: { memberId: randomUUID(), sessionId: randomUUID(), status: "running" },
  });
  const other = { ...teamOf(fixture, "search-index"), id: "33333333-3333-4333-8333-333333333333", title: "billing-export", projectId: "repo-1" };
  fixture.teams.push(other);
  fixture.missions = [heldMission("other-rollout"), heldMission("held-rollout", "repo-1"), planning("other-mission", "shop-api", 1), planning("new-mission", "repo-1", 0)];
  const ui = await openSwarm(t, answer(fixture), { project: "proj-1" });
  await ui.shows("INSPECT · new-mission", "billing-export", "held-rollout", "agents 5");
  assert.ok(!/search-index|Solo sessions|other-/.test(ui.screen()), ui.screen());
  assert.deepEqual(await ui.enter(), { kind: "mission", missionId: fixture.missions[3]!.id });
  await ui.back();
  ui.send("/board all\r");
  await waitForCondition(() => ui.state().board.projectFilterId === null);
  ui.send("\x1b[51;5u");
  await ui.shows("billing-export", "search-index", "Solo sessions", "other-rollout", "other-mission", "agents 11");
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

  const notes = fixture.sessions.find(session => session.title === "review notes")!, agents = agentsOf((await modelOf(fixture)).model).length;
  fixture.sessions.push({ ...notes, id: randomUUID(), title: "late helper" });
  await loaded.shows(`agents ${agents + 1}`, "reads and edits: Loading…");
  assert.ok(!loaded.screen().includes("late helper"), "an agent whose activity was not read yet is not an agent without a signal");
});

test("Areas counts two sessions with one title as two, and says how many lines it leaves out", async t => {
  const fixture = swarmFixture(Date.now()), notes = fixture.sessions.find(session => session.title === "review notes")!, twin = { ...notes, id: randomUUID() };
  const gone = { ...notes, id: randomUUID(), title: "older host" };
  Object.assign(fixture, { teams: [], missions: [], sessions: [notes, twin, gone] });
  fixture.sessionTouches[twin.id] = { ...fixture.sessionTouches[notes.id]!, sessionId: twin.id };
  const ui = await openSwarm(t, path => {
    if (path.includes(gone.id)) throw Object.assign(new Error("Host returned HTTP 404."), { status: 404 });
    return answer(fixture)(path);
  });
  await ui.tab("areas");
  await ui.shows("no signal: 1 · SO older host", "shop-web › app/checkout", "read:       SO review notes, SO review notes");
  assert.ok(!/more lines|reads and edits:/.test(ui.screen()), ui.screen());

  Object.assign(fixture, { sessions: [notes, twin], maps: {} });
  fixture.sessionTouches[notes.id]!.files = Array.from({ length: 40 }, (_, index) => ({ path: `area-${index}/file.ts`, reads: 1, edits: 0, lastAt: notes.createdAt }));
  fixture.sessionTouches[twin.id]!.complete = false;
  const long = await openSwarm(t, answer(fixture));
  await long.tab("areas");
  await long.shows("… ", " more lines", "reads and edits: Loading…");
  const shown = long.screen().match(/shop-web › /g)!.length + long.screen().match(/read: /g)!.length;
  assert.ok(long.screen().includes(`… ${82 - shown} more lines`), long.screen());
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
  await waitForCondition(() => ui.screen().includes("no signal:") && !ui.screen().includes("reads and edits:"), 5000);
  assert.ok(!ui.screen().includes("Could not"), ui.screen());
});
