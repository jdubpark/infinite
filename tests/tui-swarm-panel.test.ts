import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { STAGE_LABEL, STAGES, STATE_LABEL, STATE_MARK, buildSwarm, type Agent, type SwarmModel } from "@infinite/attention/swarm";
import { buildLanes } from "../apps/mobile/src/features/swarm/lanes.ts";
import { buildTrees, heldRows, heroLine, monkeyFacts } from "../apps/mobile/src/features/swarm/model.ts";
import { createClientApi } from "../packages/host/src/client-api.js";
import { readSwarm } from "../packages/host/src/swarm-cli.js";
import { boardFrame, homeFrame } from "../packages/host/src/swarm-render.js";
import { swarmBoard, swarmHome } from "../packages/host/src/swarm-view.js";
import { adaptClientApiToWorkbenchApi } from "../packages/host/src/tui-bridge.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { extractCopyableText } from "../packages/tui/src/runtime/runner-helpers.js";
import type { QueueDecision } from "../packages/tui/src/state/types.js";
import { hostEntryRun } from "./fixtures/host-entry-run.js";
import { swarmFixture, type SwarmFixture } from "./fixtures/swarm-data";
import { openPanels, type Handler } from "./fixtures/tui-panels.js";
import { makeMockApi, waitForCondition } from "./fixtures/tui-runtime.js";
import { inProcessHost, waitFor } from "./helpers.js";
import { entriesOf, hostApi, hostReply, teamOf, withoutPrompt } from "./swarm-harness.js";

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
    ui.send("k".repeat(30));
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

const boardItem = (kind: "team" | "mission" | "goal", { id, title }: { id: string; title: string }) => {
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

const priced = (cost: number, messages: number, unknown = 0) => ({ cost, messages, pricing: { configured: messages - unknown, catalog: 0, provider: 0, unknown } });

async function everyClient(t: Parameters<typeof openPanels>[0], role: "owner" | "viewer" = "owner") {
  const fixture = smallSwarm(), now = Date.now(), run = fixture.teams[0]!, solo = fixture.sessions.find(session => session.title === "flaky test")!;
  const asking = fixture.sessions.find(session => session.id === run.members[2]!.sessionId)!;
  Object.assign(asking.attention!.prompt!, { kind: "permission", delegable: true, owner: "user" });
  [priced(1.5, 4), priced(0.25, 4, 1), priced(0, 3, 3), priced(0, 4)].forEach((usage, index) => Object.assign(run.members[index]!, { usage }));
  Object.assign(run, { status: "paused", usage: { total: priced(1.75, 15, 4), unmeasuredMembers: 0 } });
  Object.assign(solo, { usage: priced(0, 2) });
  const question = { question: "Proceed?", options: [], createdAt: new Date(now).toISOString() };
  fixture.teams.push({ ...run, id: randomUUID(), title: "lost-subteam", missionId: randomUUID(), status: "implementing", members: [], decisions: [{ ...question, id: "d-sub", revision: run.revision }], usage: { total: priced(0, 0) } });
  fixture.missions.push({ ...heldMission(), createdAt: new Date(now - 60_000).toISOString(), canAnswerPaused: true, decisions: [{ ...question, id: "d-held" }], usage: { total: priced(2.25, 4), unmeasuredMembers: 0 } });
  fixture.missions.push({ ...heldMission("parked-rollout"), decisions: [{ ...question, id: "d-parked" }] });

  const snapshot = await readSwarm(hostApi(fixture).api, { role } as never);
  const command = homeFrame(snapshot, swarmHome(snapshot, now, role), { width: 160, color: "none", now }).join("\n");
  const model = buildSwarm({ sessions: fixture.sessions, teams: fixture.teams, missions: fixture.missions, role, now });
  const context = { teams: fixture.teams, projectName: (id: string) => id, now };
  const routes = answer(fixture), ui = await openSwarm(t, path => path === "/me" ? { role } : routes(path), { role, rows: 60, cols: 160 });
  const phone = { hero: heroLine("current", model), held: heldRows(model), tree: buildTrees(model, context).find(tree => tree.id === run.id)!, lanes: buildLanes(model, context) };
  return { command, ui, phone, run, missions: fixture.missions };
}

test("a prompt that the host leaves to the owner of a paused run needs you in every client", async t => {
  const { command, ui, phone } = await everyClient(t);
  assert.match(command, /^2 waiting on you {3}◆ 1 needs you /m);
  assert.ok(command.includes("[RV ◆ needs you]"), command);
  await ui.shows("· 2 waiting on you ·");
  await ui.tab("wall");
  await ui.shows("tool: Edit");
  assert.equal(tiles(ui.screen()).find(tile => tile[0]!.startsWith("RV"))?.[1], "◆ needs you");
  assert.match(phone.hero, / · 2 waiting on you$/);
  assert.deepEqual([phone.tree.waiting, phone.tree.branches[0]!.monkeys.find(monkey => monkey.agent.role === "RV")?.status], [1, "needs you"]);
});

test("a usage without a price is not measured, and its totals are a lower bound, in every client", async t => {
  const { command, ui, phone, run } = await everyClient(t);
  assert.ok(command.includes("cost $4.00+ (2 not measured)"), command);
  assert.match(command, /search-index.*\$1\.75\+/);
  await ui.shows("$4.00+ (2 not measured)");
  await ui.select(`team:${run.id}`, "search-index");
  await ui.shows("$1.75+ (2 not measured)");
  await ui.tab("wall");
  await ui.shows("tool: Edit");
  const costs = (role: string) => tiles(ui.screen()).find(tile => tile[0]!.startsWith(role))![2]!;
  for (const [role, cost] of [["PM", " $1.50"], ["IM", " $0.25+"], ["RV", " not measured"], ["SC", " $0.00"], ["SO", " $0.00"]] as const) assert.ok(costs(role).endsWith(cost), `${role}\n${ui.screen()}`);
  assert.equal(phone.tree.cost?.text, "≥ $1.75");
  const facts = phone.tree.branches[0]!.monkeys.map(monkey => [monkey.agent.role, monkeyFacts(monkey).find(fact => fact.label === "Cost")?.value]);
  assert.deepEqual(Object.fromEntries(facts), { PM: "$1.50", IM: "≥ $0.25", RV: "not measured", SC: "$0.00" });
});

test("a held mission and a team of an unread mission count only the decisions that the owner can answer, in every client", async t => {
  const { command, ui, phone, missions } = await everyClient(t), [held, parked] = missions;
  const lines = command.split("\n"), line = (title: string) => lines.findIndex(text => text.includes(title));
  assert.match(lines[line("held-rollout")]!, /\$2\.25/);
  assert.ok(line("held-rollout") < line("lost-subteam") && line("held-rollout") < line("parked-rollout"), command);
  assert.equal(command.split("Proceed?").length, 2, "only the question that takes an answer is shown");
  await ui.shows("· 2 waiting on you ·", "parked-rollout");
  const drawn = ui.screen().split("\n"), row = (title: string) => drawn.findIndex(text => text.includes(title) && text.trimEnd().endsWith("paused"));
  assert.ok(row("held-rollout") >= 0 && row("held-rollout") < row("parked-rollout"), ui.screen());
  await ui.select(`mission:${held!.id}`, "held-rollout (mission, paused) · 1 waiting on you · $2.25");
  await ui.select(`mission:${parked!.id}`, "parked-rollout (mission, paused) · cost not measured");
  assert.deepEqual(phone.held.map(row => row.detail), ["Paused", "Paused · 1 waiting on you · $2.25"]);
  assert.equal(phone.lanes.sections.flatMap(section => section.units).find(unit => unit.title === "lost-subteam")?.waiting, 0);
});

test("a device that is not the owner's reads that the work waits on the owner, in every client", async t => {
  const { command, ui, phone, run, missions } = await everyClient(t, "viewer");
  assert.match(command, /^2 waiting on the owner {3}/m);
  assert.match(command, /is waiting for the owner in its session\./);
  await ui.shows("· 2 waiting on the owner ·");
  await ui.select(`team:${run.id}`, "search-index (paused) · 1 waiting on the owner");
  await ui.select(`mission:${missions[0]!.id}`, "held-rollout (mission, paused) · 1 waiting on the owner · $2.25");
  assert.match(phone.hero, / · 2 waiting on the owner$/);
  assert.deepEqual(phone.held.map(row => row.detail), ["Paused", "Paused · 1 waiting on the owner · $2.25"]);
  assert.ok(![command, ui.screen(), phone.hero, ...phone.held.map(row => row.detail)].some(text => /waiting (on|for) you/i.test(text)), command);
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
  const end = (run: SwarmFixture["teams"][number]) => {
    fixture.teams = fixture.teams.filter(team => team !== run);
    fixture.sessions = fixture.sessions.filter(session => !run.members.some(member => member.sessionId === session.id));
  };
  const ui = await openSwarm(t, answer(fixture));
  await ui.shows("INSPECT · search-index");
  ui.send("j");
  await ui.shows("INSPECT · fix-login");
  end(teamOf(fixture, "search-index"));
  await waitForCondition(() => !ui.screen().includes("search-index"), 5000);
  await ui.shows("▸ fix-login", "INSPECT · fix-login");
  assert.deepEqual(await ui.enter(), { kind: "team", teamId: login.id, tab: "board" });
  await ui.back();
  ui.send("j");
  await ui.shows("INSPECT · checkout-v2", "next: emails (queued after api, payments)");
  ui.send("k");
  await ui.shows("INSPECT · fix-login");
  end(login);
  await waitForCondition(() => !ui.screen().includes("fix-login"), 5000);
  await ui.shows("▸ checkout-v2");
  assert.deepEqual(await ui.enter(), { kind: "mission", missionId: fixture.missions[0]!.id });
});

test("the rows have the order of infinite swarm, and a new order keeps the selection for Enter", async t => {
  const fixture = withoutPrompt(swarmFixture(Date.now())), login = teamOf(fixture, "fix-login"), asked = { status: login.status, decisions: login.decisions };
  Object.assign(login, { status: "implementing", decisions: [] });
  fixture.missions.push(heldMission("held-paused"), { ...heldMission("held-blocked"), status: "blocked" }, { ...heldMission("held-input"), status: "needs-input" });
  const ui = await openSwarm(t, answer(fixture), { rows: 100, cols: 160 });
  const order = async () => {
    const now = Date.now(), { trees } = swarmHome(await readSwarm(hostApi(fixture).api, { role: "owner" } as never), now);
    return trees.flatMap(tree => tree.kind === "mission" ? [tree.stop.title, ...tree.branches.map(branch => branch.title)] : [tree.kind === "team" ? tree.branch.title : tree.stop.title]);
  };
  const drawn = (titles: string[]) => {
    const lines = ui.screen().split("\n"), from = lines.findIndex(line => line.includes("UNIT"));
    return lines.slice(from + 1).flatMap(line => titles.find(title => line.split("│").at(-1)!.replace(/[▸>]/g, " ").trim().startsWith(`${title} `)) ?? []).slice(0, titles.length);
  };
  const before = await order();
  assert.deepEqual([before[0], before.at(-1)], ["held-input", "held-paused"]);
  await ui.shows("INSPECT · held-input", "held-paused");
  assert.deepEqual(drawn(before), before, ui.screen());

  Object.assign(login, asked);
  const after = await order();
  assert.deepEqual(after.slice(0, 2), ["fix-login", "held-input"]);
  await waitForCondition(() => drawn(after)[0] === "fix-login", 5000);
  assert.deepEqual(drawn(after), after, ui.screen());
  await ui.shows("▸ held-input", "INSPECT · held-input");
  assert.deepEqual(await ui.enter(), { kind: "mission", missionId: fixture.missions.at(-1)!.id });
});

test("Enter opens nothing when the selected row is gone and no frame has shown the next selection", async t => {
  const fixture = swarmFixture(Date.now()), login = teamOf(fixture, "fix-login");
  const ui = await openSwarm(t, answer(fixture), { frameIntervalMs: 600_000 });
  const repaint = (text: string) => waitForCondition(() => { ui.send("z"); return ui.screen().includes(text); }, 5000);
  await repaint("INSPECT · search-index");
  fixture.teams = fixture.teams.filter(team => team.title !== "search-index");
  const reads = ui.reads(LIST);
  await waitForCondition(() => ui.reads(LIST) >= reads + 2, 8000);
  assert.ok(ui.screen().includes("▸ search-index"), "the last frame still shows the row that is gone");
  assert.equal(await ui.enter(), "swarm");
  assert.ok(ui.screen().includes("▸ fix-login"), ui.screen());
  assert.deepEqual(await ui.enter(), { kind: "team", teamId: login.id, tab: "board" });
});

test("Enter and the answer key do nothing when the drawn solo session was replaced, or when its group became one session", async t => {
  const results = await Promise.all([1, 2].flatMap(size => ["\r", "a"].map(async key => {
    const fixture = smallSwarm(), solo = fixture.sessions.at(-1)!;
    const notes = ["first note", "second note"].map(title => ({ ...solo, id: randomUUID(), title }));
    const decisions = [openDecision("session", notes[1]!)], drawn = `INSPECT · Solo sessions (${size} session`;
    Object.assign(fixture, { teams: [], sessions: notes.slice(0, size) });
    const ui = await openSwarm(t, path => path === "/decision-queue" ? { decisions } : answer(fixture)(path), { frameIntervalMs: 600_000 });
    await waitForCondition(() => { ui.send("z"); return ui.screen().includes(drawn); }, 5000);
    await waitForCondition(() => ui.state().decisions.decisions.length === 1);
    fixture.sessions = [notes[1]!];
    const reads = ui.reads(LIST), stack = ui.state().navigationStack;
    await waitForCondition(() => ui.reads(LIST) >= reads + 2, 8000);
    assert.ok(ui.screen().includes(drawn), "the last frame still shows the earlier sessions");
    ui.send(key);
    ui.send("?");
    await waitForCondition(() => ui.state().overlays.at(-1)?.kind === "help").catch(() => {});
    return [size, key, ui.state().navigationStack === stack ? "stayed" : "opened a session", ...ui.state().overlays.map(overlay => overlay.kind)];
  })));
  assert.deepEqual(results, [1, 2].flatMap(size => ["\r", "a"].map(key => [size, key, "stayed", "help"])));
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
  await alone.select(`session:${small.sessions.at(-1)!.id}`, "Solo sessions");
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
  const attached: string[] = [], shown = fixture.sessions[1]!.id;
  const ui = await openSwarm(t, answer(fixture), { project: "proj-1", onPtyHandoff: async ({ sessionId }) => { attached.push(sessionId); } });
  await ui.shows("INSPECT · Solo sessions (2 sessions)", "[Enter] Open Sessions List   [v]");
  assert.equal(await ui.enter(), "sessions");
  await ui.shows("SESSIONS (2/4)", "▸ first note", "second note");
  assert.ok(!ui.screen().includes("hidden"), ui.screen());
  const status = (text: string) => waitForCondition(() => ui.state().statusMessage?.startsWith(text) === true);
  ui.send("\x1b[103;5u");
  await status("Returned from session");
  assert.equal(extractCopyableText(ui.state()), shown);
  ui.send("y");
  await status("Copied to clipboard.");
  ui.send("/attach\r");
  await status("Returned from session");
  assert.deepEqual(attached, [shown, shown], "Ctrl+G and /attach take the session that the list shows as selected");
  ui.send("\x1b");
  await waitForCondition(() => ui.state().focus === "navigation");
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
    ui.send("y");
    await waitForCondition(() => /cop(y|ied)/i.test(shown() ?? ""));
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
  await ui.shows("SESSIONS (", `▸ ${fixture.sessions[0]!.title.slice(0, 12)}`);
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
  await ui.shows("INSPECT · billing-export", "new-mission", "held-rollout", "agents 5");
  assert.ok(!/search-index|Solo sessions|other-/.test(ui.screen()), ui.screen());
  await ui.select(`mission:${fixture.missions[3]!.id}`, "new-mission");
  assert.deepEqual(await ui.enter(), { kind: "mission", missionId: fixture.missions[3]!.id });
  await ui.back();
  ui.send("/board all\r");
  await waitForCondition(() => ui.state().board.projectFilterId === null);
  ui.send("\x1b[51;5u");
  await ui.shows("billing-export", "search-index", "Solo sessions", "other-rollout", "other-mission", "agents 11");
});

test("a live goal of the shown project has a row that opens it, and its open question is counted on its run", async t => {
  const fixture = smallSwarm(), run = teamOf(fixture, "search-index"), decision = openDecision("team", run);
  run.projectId = "repo-1";
  const goal = (title: string, changes: object = {}) => ({ ...boardItem("goal", { id: randomUUID(), title }), status: "needs-input", detail: "Cycle 7 asks.", ...changes });
  const items = [
    goal("faster-start"), goal("steady-tests", { column: "working", status: "running", detail: "" }), goal("other-goal", { groupId: "shop-api" }),
    goal("ended-goal", { column: "ended", status: "cancelled" }), goal("a-run", { kind: "team" }),
  ];
  const ui = await openSwarm(t, path => path === "/board" ? { items } : path === "/decision-queue" ? { decisions: [decision] } : answer(fixture)(path), { project: "proj-1", cols: 160 });
  await waitForCondition(() => ui.state().board.snapshot.items.length === items.length);
  await ui.shows("faster-start", "steady-tests", "agents 4", "· 1 waiting on you ·");
  assert.ok(!/other-goal|ended-goal|a-run/.test(ui.screen()), ui.screen());
  await ui.select(`goal:${items[0]!.id}`, "faster-start (goal, needs input) · Cycle 7 asks.");
  await ui.shows("[Enter] Open Goal   [v]");
  assert.ok(!/INSPECT[^\n]*(?:waiting|\$|cost)/.test(ui.screen()), ui.screen());
  assert.deepEqual(await ui.enter(), { kind: "goal", goalId: items[0]!.id });
  await ui.back();
  await ui.shows("INSPECT · faster-start");
  ui.send("/board all\r");
  await waitForCondition(() => ui.state().board.projectFilterId === null);
  ui.send("\x1b[51;5u");
  await ui.shows("other-goal", "agents 5");
  assert.ok(!ui.screen().includes("ended-goal"), ui.screen());
});

test("a workbench that opens in the Swarm view follows a goal that starts and is cancelled", async t => {
  const fixture = smallSwarm(), goal = { ...boardItem("goal", { id: randomUUID(), title: "faster-start" }), column: "working", status: "running" };
  let items: object[] = [];
  const ui = await openPanels(t, { workspace: "swarm", project: null, get: path => path === "/board" ? { items } : answer(fixture)(path) });
  await ui.shows("search-index");
  assert.ok(!ui.screen().includes("faster-start"));
  items = [goal];
  await ui.shows("faster-start");
  items = [{ ...goal, column: "ended", status: "cancelled" }];
  await waitForCondition(() => !ui.screen().includes("faster-start"), 5000);
  assert.deepEqual(ui.state().navigationStack, [{ kind: "workspace", workspace: "swarm" }]);
});

test("Areas shows the paths that the plan, the recorded tool calls and Git name, and who sent no signal", async t => {
  const fixture = swarmFixture(Date.now());
  Object.assign(teamOf(fixture, "search-index").tasks[0]!, { changedPaths: { paths: ["src/search/indexer/build.ts"], truncated: false } });
  let context: (path: string) => unknown = () => new Promise(() => {});
  const get: Handler = path => path.endsWith("/context") ? context(path) : answer(fixture)(path);
  const ui = await openSwarm(t, get, { rows: 100, cols: 160 });
  await ui.shows("search-index");
  await ui.tab("areas");
  await ui.shows("not fully read: ", "shop-api › src/search ", "planned:    IM implementer 2 (search-index), IM implementer 4 (search-index)");
  assert.ok(!/· read: |─ edit: |no signal|No planned/.test(ui.screen()), ui.screen());
  context = path => answer(fixture)(path);
  const loaded = await openSwarm(t, get, { rows: 100, cols: 160 });
  await loaded.tab("areas");
  await loaded.shows(
    "read:       IM implementer 2 (search-index), IM implementer 3 (search-index)", "edit:       IM implementer 2 (search-index)",
    "integrated: IM implementer 2 (search-index)", "no signal:", "IM implementer 4 (search-index)", "shop-web › app/checkout", "SO review notes",
  );
  assert.match(loaded.screen(), /shop-api › src\/domain\/cart\s/);
  assert.ok(!/not fully read|Could not/.test(loaded.screen()), loaded.screen());

  const notes = fixture.sessions.find(session => session.title === "review notes")!, agents = agentsOf((await modelOf(fixture)).model).length;
  fixture.sessions.push({ ...notes, id: randomUUID(), title: "late helper" });
  await loaded.shows(`agents ${agents + 1}`, "not fully read: 1 · SO late helper");
});

test("Areas tells an agent without a signal from one that was not fully read, and a failed read does not stop the others", async t => {
  const fixture = swarmFixture(Date.now()), notes = fixture.sessions.find(session => session.title === "review notes")!, seen = fixture.sessionTouches[notes.id]!;
  const add = (title: string, touches: Partial<typeof seen> = {}) => {
    const session = { ...notes, id: randomUUID(), title };
    fixture.sessionTouches[session.id] = { ...seen, sessionId: session.id, ...touches };
    return session;
  };
  const busy = add("busy"), denied = add("denied"), partial = add("partial", { observable: false, complete: false, files: [] });
  const silent = add("silent", { observable: false, files: [] }), twin = add(notes.title);
  Object.assign(fixture, { teams: [], missions: [], sessions: [busy, denied, partial, silent, notes, twin] });
  const ui = await openSwarm(t, path => {
    if (path.includes(busy.id)) throw refused;
    if (path.includes(denied.id)) throw Object.assign(new Error("Host returned HTTP 403."), { status: 403 });
    return answer(fixture)(path);
  });
  await ui.tab("areas");
  await ui.shows(
    "Could not read every source: Host returned HTTP 503. The host is busy.", "not fully read: 3 · SO busy, SO denied, SO partial", "no signal: 1 · SO silent",
    "shop-web › app/checkout", "read:       SO review notes, SO review notes",
  );

  const none = "No planned or observed file activity yet.", again = async () => { await ui.tab("lanes"); await ui.tab("areas"); };
  fixture.sessions = [partial];
  await ui.shows("agents 1");
  await again();
  await ui.shows("not fully read: 1 · SO partial");
  assert.ok(!ui.screen().includes(none), ui.screen());
  Object.assign(fixture.sessionTouches[partial.id]!, { observable: true, complete: true });
  await again();
  await ui.shows(none);
  assert.ok(!/not fully read|no signal|Could not/.test(ui.screen()), ui.screen());
});

test("Areas counts an agent as not fully read when a later read fails or leaves it out", async t => {
  const fixture = smallSwarm(), run = teamOf(fixture, "search-index"), solo = fixture.sessions.at(-1)!, touches = fixture.touches[run.id]!;
  let failing = false;
  const ui = await openSwarm(t, path => {
    if (failing && path.includes(solo.id)) throw refused;
    return answer(fixture)(path);
  }, { onOpenPager: async () => {} });
  await ui.tab("areas");
  await ui.shows("· read: ", "SO flaky test");
  assert.ok(!ui.screen().includes("not fully read"), ui.screen());
  failing = true;
  fixture.touches[run.id] = { ...touches, members: touches.members.filter(member => member.sessionId !== run.members[0]!.sessionId) };
  ui.send("\x1b[121;5u");
  await ui.shows("Could not read every source: Host returned HTTP 503.", "not fully read: 2 · PM project-manager 1 (search-index), SO flaky test");
});

test("Areas reads at most four sources at a time, stops when the tab closes, and reads no coordinator without a project", async t => {
  const fixture = swarmFixture(Date.now()), notes = fixture.sessions.find(session => session.title === "review notes")!, [mission] = fixture.missions;
  fixture.teams = [];
  fixture.sessions = [fixture.sessions.find(session => session.id === mission!.coordinator!.sessionId)!, ...Array.from({ length: 9 }, () => ({ ...notes, id: randomUUID() }))];
  const asked: string[] = [], release: (() => void)[] = [];
  const get: Handler = path => {
    if (!/\/(?:graph\/map|context)$/.test(path)) return answer(fixture)(path);
    asked.push(path);
    return new Promise(resolve => release.push(() => resolve(answer(fixture)(path))));
  };
  const left = await openSwarm(t, get);
  await left.shows("agents 10");
  await left.tab("areas");
  await waitForCondition(() => asked.length === 4);
  await left.tab("lanes");
  release.splice(0).forEach(resolve => resolve());
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(asked.splice(0).length, 4, "a closed tab asks for nothing more");

  const ui = await openSwarm(t, get);
  await ui.shows("agents 10");
  await ui.tab("areas");
  await waitForCondition(() => asked.length >= 4);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(asked.length, 4);
  for (let released = 1; released <= 10; released += 1) {
    release.shift()!();
    await waitForCondition(() => asked.length === Math.min(10, 4 + released));
  }
  assert.equal(new Set(asked).size, 10, "one code map and nine sessions");
  assert.ok(!asked.some(path => path.includes(mission!.coordinator!.sessionId)), asked.join("\n"));
});

test("the page keys reach every code area and every tile, and the view says how much is out of sight", async t => {
  const fixture = smallSwarm(), solo = fixture.sessions.at(-1)!;
  const files = Array.from({ length: 40 }, (_, index) => ({ path: `area-${index}/file.ts`, reads: 1, edits: 0, lastAt: solo.createdAt }));
  const many = { ...fixture, teams: [], maps: {}, sessions: [solo], sessionTouches: { [solo.id]: { ...fixture.sessionTouches[solo.id]!, files } } };
  const page = { up: "\x1b[5~", down: "\x1b[6~", home: "\x1b[H", end: "\x1b[F" };
  const hidden = (screen: string) => ["above", "below"].map(side => Number(new RegExp(`(\\d+) \\w+ ${side}`).exec(screen)?.[1] ?? 0)) as [number, number];

  const areas = await openSwarm(t, answer(many));
  await areas.tab("areas");
  await areas.shows("› area-0 ", " lines below");
  const all = () => { const [above, below] = hidden(areas.screen()); return above + areas.screen().match(/› area-|· read: {2}/g)!.length + below; };
  assert.deepEqual([hidden(areas.screen())[0], all()], [0, 80], areas.screen());
  areas.send(page.down);
  await areas.shows(" lines above");
  assert.equal(all(), 80, areas.screen());
  areas.send(page.end);
  await areas.shows("› area-9 ");
  assert.deepEqual([hidden(areas.screen())[1], all()], [0, 80], areas.screen());
  many.sessions.push({ ...solo, id: randomUUID(), title: "late note" });
  await areas.shows("1 not fully read · ", " lines above", "› area-9 ");
  areas.send(page.home);
  await areas.shows("› area-0 ", "not fully read: 1 · SO late note");

  fixture.sessions.push(...Array.from({ length: 29 }, (_, index) => ({ ...solo, id: randomUUID(), title: `note ${index + 2}` })));
  const wall = await openSwarm(t, answer(fixture));
  await wall.shows("agents 34");
  await wall.tab("wall");
  const total = () => { const [above, below] = hidden(wall.screen()); return above + tiles(wall.screen()).length + below; };
  await wall.shows("project-manager 1", " agents below");
  assert.equal(total(), 34, wall.screen());
  await wall.select("solo", "Solo sessions");
  await wall.shows("▸SO");
  assert.equal(total(), 34, wall.screen());
  wall.send(page.end);
  await wall.shows("note 30 ");
  assert.deepEqual([hidden(wall.screen())[1], total()], [0, 34], wall.screen());
  wall.send(page.up);
  await wall.shows(" agents below");
  wall.send("k");
  await wall.shows("project-manager 1");

  for (const [rows, drawn] of [[16, 3], [15, 0]] as const) {
    const short = await openSwarm(t, answer(fixture), { rows, cols: 120 });
    await short.shows("INSPECT · search-index");
    await short.tab("wall");
    await waitForCondition(() => !short.screen().includes("UNIT"));
    assert.deepEqual([tiles(short.screen()).length, hidden(short.screen())], [drawn, [0, 0]], short.screen());
    if (drawn === 0) continue;
    assert.match(short.screen().split("\n").find(line => line.includes("└"))!, /│ (?:└─+┘ ?){3} *$/, "no text shows between the lower borders of the tiles");
    short.send(page.end);
    await short.shows("note 30 ");
  }
});

test("the Swarm view shows what a real host answers, and its blocked run waits on the owner", { timeout: 120_000 }, async t => {
  const host = await inProcessHost({
    configure: config => {
      config.agents.claude = { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/touch-agent.mjs", import.meta.url))] };
      config.attention = { idleAfterMs: 3000, hooks: { claude: true, codex: true } };
      const run = hostEntryRun(), at = new Date().toISOString();
      Object.assign(run, { projectId: "rehearsal", status: "blocked", reason: "The base branch is protected.", createdAt: at, updatedAt: at });
      for (const member of run.members) Object.assign(member, { revision: run.revision, ...(member.status === "running" ? { status: "stopped" } : {}) });
      mkdirSync(join(config.stateDir, "teams"), { recursive: true });
      writeSealed(join(config.stateDir, "teams", `${run.id}.sealed`), readFileSync(config.keyFile), `team:${run.id}`, { run, fingerprint: "fixture", receipts: {}, prepared: true });
    },
  });
  t.after(() => host.stop());
  await host.fetchApi("/sessions", "owner", { requestId: randomUUID(), provider: "demo", projectId: "rehearsal", title: "Release notes", prompt: "Initial request" });
  const editor = randomUUID();
  await host.fetchApi("/sessions", "owner", { requestId: editor, provider: "claude", projectId: "rehearsal", title: "Editor", prompt: "touch" });
  await waitFor(async () => (await host.fetchApi(`/sessions/${editor}/context`)).body as { graphQueries?: number }, seen => seen.graphQueries === 1, 20_000);
  const client = createClientApi({ origin: host.origin, token: host.tokens.owner });
  const ui = await openSwarm(t, () => undefined, { api: adaptClientApiToWorkbenchApi(client), rows: 60 });
  await ui.shows("Host entry run", "INSPECT · Host entry run (blocked) · 1 waiting on you · The base branch is protected.", "Solo sessions");
  await ui.tab("wall");
  await ui.shows("SO · demo");
  const { model } = await readSwarm(client, client.json("/me"));
  assert.deepEqual(agentsOf(model).map(agent => agent.role).sort(), ["IM", "IM", "PM", "PR", "RV", "SO", "SO"]);
  assert.deepEqual(tiles(ui.screen()).map(([name, , title]) => [name, title]), agentsOf(model).map(agent => [tileOf(agent)[0], tileOf(agent)[2]]));
  await ui.tab("areas");
  await ui.shows("rehearsal › src/lib ", "edit:       SO Editor", "read:       SO Editor", "no signal: 6 · PM Project manager (Host entry run)");
  assert.ok(!/not fully read|Could not/.test(ui.screen()), ui.screen());
});
