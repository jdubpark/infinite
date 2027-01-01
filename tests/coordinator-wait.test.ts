import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { FeedArenaConfigResponse, FeedTimelineResponse } from "@infinite/attention/feed";
import { ProvenanceFlowState } from "../packages/host/src/authority/provenance.js";
import { evidenceDatabasePath, EvidenceStore } from "../packages/host/src/evidence/store.js";
import { openAuthorityLedger } from "../packages/host/src/authority/ledger.js";
import { HOST_LOAD_REASON_PREFIX } from "../packages/host/src/host-load.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { parseStoredSession } from "../packages/host/src/session-listing.js";
import type { Config } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { feedProvider } from "./fixtures/feed-provider.js";
import { inProcessHost, waitFor } from "./helpers.js";
import { lineup, seedFixtureProvenance } from "./mission-harness.js";

type Earlier = "allowed record" | "unknown record" | "unreadable record" | "no record" | "unreadable" | "started and lost" | "never launched";
type Seed = { name: string; id: string; answer: string; open: string; projects: string[]; earlier: Earlier[]; team?: "recorded" | "no record" };

const seed = (name: string, earlier: Earlier[] = [], projects = ["rehearsal"]): Seed =>
  ({ name, id: randomUUID(), answer: randomUUID(), open: randomUUID(), projects, earlier });
const question = (item: Seed) => `Which page size fits ${item.name}?`;

function saveUnknownProvenance(config: Config, sessionId: string) {
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: readFileSync(config.keyFile) });
  try { assert.ok(openAuthorityLedger(evidence)?.saveProvenance("session", sessionId, new ProvenanceFlowState({ unresolvedInput: true }).toPersisted())); }
  finally { evidence.close(); }
}

function damageProvenance(config: Config, sessionId: string) {
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: readFileSync(config.keyFile) });
  try {
    assert.ok(openAuthorityLedger(evidence));
    assert.equal(evidence.write(tx => tx.run("UPDATE context_provenance SET encrypted_detail='unreadable' WHERE entity_key_hmac=?",
      tx.index("provenance-entity", `session:${sessionId}`)).changes), 1);
  } finally { evidence.close(); }
}

function saveEarlier(config: Config, item: Seed, earlier: Earlier, index: number) {
  const sessionId = randomUUID(), memberId = randomUUID(), at = new Date().toISOString();
  if (earlier === "allowed record" || earlier === "unreadable record") seedFixtureProvenance(config, "session", sessionId, item.projects);
  if (earlier === "unreadable record") damageProvenance(config, sessionId);
  if (earlier === "unknown record") saveUnknownProvenance(config, sessionId);
  if (earlier === "no record" || earlier === "unreadable") {
    const directory = join(config.stateDir, "sessions", sessionId), file = join(directory, "meta.sealed");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (earlier === "unreadable") writeFileSync(file, "unreadable", { mode: 0o600 });
    else writeSealed(file, readFileSync(config.keyFile), `${sessionId}:meta`, parseStoredSession(sessionId)({ fingerprint: "fixture", session: {
      id: sessionId, provider: "claude", title: "Mission coordinator", projectId: item.projects[0], cwd: config.projects[0]!.path, createdAt: at, status: "exited",
      contextVersion: 0, context: "", initialPrompt: "", team: { runId: item.id, memberId, revision: index + 1, role: "mission-coordinator" },
    } }));
  }
  return { memberId, sessionId, revision: index + 1, prompt: "Earlier", cursor: 0, stopRequestId: randomUUID(), status: "stopped",
    ...(earlier === "started and lost" ? { startedAt: at } : {}), endedAt: at };
}

function saveMission(config: Config, item: Seed) {
  const at = new Date().toISOString(), teamId = randomUUID();
  if (item.team === "recorded") seedFixtureProvenance(config, "team-run", teamId, item.projects);
  const mission: Mission = {
    id: item.id, groupId: "rehearsal", groupName: "Rehearsal", repoProjectIds: item.projects,
    title: `Review ${item.name}`, objective: "Decide the page size", maxSubtasks: 1, maxMinutes: 60,
    deadlineAt: new Date(Date.now() + 3_600_000).toISOString(), revision: 1, status: "needs-input",
    createdAt: at, updatedAt: at, lineup, steering: [], events: [],
    subtasks: item.team ? [{ id: "pages", repoProjectId: item.projects[0]!, title: "Add pages", objective: "Add pages to the list", size: "solo",
      parallelism: 1, dependsOn: [], status: "done", teamId }] : [],
    decisions: [{ id: item.answer, question: `Should ${item.name} have pages?`, answerMode: "single", options: ["Yes", "No"], createdAt: at },
      { id: item.open, question: question(item), answerMode: "single", options: ["Ten", "Twenty"], createdAt: at }],
  };
  const directory = join(config.stateDir, "missions"), folder = join(config.teams!.workspaceDir, item.id);
  for (const path of [directory, folder]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const attempts = item.earlier.map((earlier, index) => saveEarlier(config, item, earlier, index)), latest = attempts.at(-1);
  if (latest) mission.coordinator = { memberId: latest.memberId, sessionId: latest.sessionId, status: "waiting" };
  writeSealed(join(directory, `${item.id}.sealed`), readFileSync(config.keyFile), `mission:${item.id}`, {
    mission, fingerprint: "fixture", receipts: {}, folder, repos: [], attempts,
    inbox: [], notes: [], notified: [], launches: {}, ops: [], refusals: 0,
  });
  seedFixtureProvenance(config, "mission", item.id, item.projects);
}

async function openHost(t: TestContext, seeds: Seed[], coordinator: "waits" | "cannot start") {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const host = await inProcessHost({ configure(config) {
    const root = dirname(config.keyFile), component = join(root, "component"), agent = join(root, "agent.mjs");
    mkdirSync(component);
    config.projects.push({ id: "component", name: "Component", path: component });
    config.teams = { workspaceDir: join(root, "teams"), lineup };
    if (coordinator === "waits") {
      writeFileSync(agent, "process.stdin.resume();\n");
      config.agents.claude = { command: process.execPath, args: [agent] };
      config.hostLoad = { minAvailableMemoryGiB: 4096, maxLoadPerCpu: 64 };
    }
    for (const item of seeds) saveMission(config, item);
    const apiKeyFile = join(root, "model-key");
    writeFileSync(apiKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    config.feed = { enabled: true, speed: "paused", apiKeyFile, baseUrl: provider.baseUrl };
  } });
  t.after(() => host.stop());
  const mission = (item: Seed) => host.missions.peek(item.id)!;
  return {
    host, mission,
    answer: (item: Seed) => host.missions.answer(item.id, item.answer, { requestId: randomUUID(), revision: mission(item).revision, text: "Yes" }),
    waits: (item: Seed) => waitFor(async () => mission(item), found => found.reason?.startsWith(HOST_LOAD_REASON_PREFIX) === true),
    async asks(item: Seed) {
      await host.feed!.sync();
      const { status, body } = await host.fetchApi("/feed/timeline?tab=decisions", "viewer");
      assert.equal(status, 200);
      return (body as FeedTimelineResponse).items.some(post => post.decision?.question === question(item) && !post.decision.resolved);
    },
    async debate() {
      const { status, body } = await host.fetchApi("/feed/arena/config", "owner", { requestId: randomUUID(), triggerBurst: true });
      assert.equal(status, 200);
      return (body as FeedArenaConfigResponse).burstPosts.map(post => post.linkedEntity?.id);
    },
  };
}

test("The Feed keeps decisions and debates of a mission whose next coordinator waits for capacity", { timeout: 60_000 }, async t => {
  const answered = seed("the answered list"), halted = seed("the halted list", [], ["rehearsal", "component"]);
  const { host, mission, answer, waits, asks, debate } = await openHost(t, [answered, halted], "waits");
  const both = [answered, halted], ids = both.map(item => item.id);
  const shown = async (when: string) => {
    for (const item of both) assert.equal(await asks(item), true, `${when}: the Feed asks for ${item.name}`);
    const posts = await debate();
    assert.ok(posts.length > 0 && posts.every(id => id && ids.includes(id)), `${when}: the debate has posts about the missions, got ${posts.length}`);
  };
  await shown("before");

  const component = { scope: "project" as const, projectId: "component" }, actor = { deviceId: "owner", label: "Owner" };
  await answer(answered);
  await host.halt.engage(component, { requestId: randomUUID() }, actor);
  await host.halt.release(component, { requestId: randomUUID() }, actor);
  for (const item of both) await waits(item);
  await shown("during the wait");

  host.config.hostLoad!.minAvailableMemoryGiB = 0;
  for (const item of both) await waitFor(async () => mission(item), found => found.reason === undefined);
  for (const item of both) assert.equal(host.manager.meta(mission(item).coordinator!.sessionId).session.team?.runId, item.id);
  await shown("after the start");
});

test("A waiting coordinator leaves the Feed's answer about the earlier coordinator unchanged", { timeout: 60_000 }, async t => {
  const damaged = seed("an unreadable session after an allowed record", ["allowed record", "unreadable"]);
  const cases: [Seed, boolean][] = [
    [seed("an allowed record", ["allowed record"]), true],
    [seed("an unknown record", ["unknown record"]), false],
    [seed("a session without a record", ["no record"]), false],
    [seed("an unreadable session", ["unreadable"]), false],
    [damaged, false],
    [seed("a started coordinator without files after an allowed record", ["allowed record", "started and lost"]), false],
    [seed("no launch", ["never launched"]), true],
    [seed("no launch after an allowed record", ["allowed record", "never launched"]), true],
    [seed("no launch after an unknown record", ["unknown record", "never launched"]), false],
    [seed("no launch after a session without a record", ["no record", "never launched"]), false],
    [seed("an allowed record after an unknown one", ["unknown record", "allowed record"]), true],
  ];
  const { host, mission, answer, waits, asks } = await openHost(t, cases.map(([item]) => item), "waits");
  assert.throws(() => host.manager.meta(mission(damaged).coordinator!.sessionId), (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
  const answers = async () => {
    const found: Record<string, boolean> = {};
    for (const [item] of cases) found[item.name] = await asks(item);
    return found;
  };
  const expected = Object.fromEntries(cases.map(([item, shown]) => [item.name, shown]));
  assert.deepEqual(await answers(), expected, "before the wake");
  for (const [item] of cases) await answer(item);
  for (const [item] of cases) {
    await waits(item);
    assert.equal(mission(item).coordinator?.status, "running");
  }
  assert.deepEqual(await answers(), expected, "during the wait");
});

test("An earlier record that the host cannot read refuses its mission and leaves the rest of the Feed", { timeout: 60_000 }, async t => {
  const readable = seed("the readable list", ["allowed record", "never launched"]), damaged = seed("the damaged list", ["unreadable record", "never launched"]);
  const { asks } = await openHost(t, [readable, damaged], "waits");
  assert.deepEqual([await asks(readable), await asks(damaged)], [true, false]);
});

test("The Feed refuses a mission whose subteam has no record, before and during the wait", { timeout: 60_000 }, async t => {
  const recorded: Seed = { ...seed("the recorded subteam"), team: "recorded" }, missing: Seed = { ...seed("the missing subteam"), team: "no record" };
  const { host, mission, answer, waits, asks } = await openHost(t, [recorded, missing], "waits");
  const shown = async (item: Seed) => {
    const asked = await asks(item), { revision } = mission(item);
    const posts = host.feed!.store.recentPosts(50).filter(post => post.linkedEntity?.id === item.id);
    return { asked, posts: posts.length > 0, current: posts.some(post => post.linkedEntity?.revision === revision) };
  };
  const all = { asked: true, posts: true, current: true }, none = { asked: false, posts: false, current: false };
  assert.deepEqual([await shown(recorded), await shown(missing)], [all, none], "before the wake");
  for (const item of [recorded, missing]) await answer(item);
  for (const item of [recorded, missing]) await waits(item);
  assert.deepEqual([await shown(recorded), await shown(missing)], [all, none], "during the wait");
});

test("The Feed still debates a mission whose coordinator cannot start",{ timeout: 60_000 }, async t => {
  const item = seed("the blocked list");
  const { mission, answer, debate } = await openHost(t, [item], "cannot start");
  await answer(item);
  await waitFor(async () => mission(item), found => found.status === "blocked" && found.coordinator?.status === "stopped");
  const posts = await debate();
  assert.ok(posts.length > 0 && posts.every(id => id === item.id), `The debate has posts about the mission, got ${posts.length}`);
});
