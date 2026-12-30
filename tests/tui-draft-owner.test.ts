import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { localDraftStore } from "../packages/host/src/client-draft-store.js";
import { runWorkbenchLoop } from "../packages/tui/src/runtime/runner.js";
import { decisionTargetKey } from "../packages/tui/src/state/decision-queue.js";
import type { QueueDecision, WorkbenchState } from "../packages/tui/src/state/types.js";
import { openPanels, SESSION, team, TEAM_A } from "./fixtures/tui-panels.js";
import { makeMockApi, MockTtyInput, MockTtyOutput, waitForCondition } from "./fixtures/tui-runtime.js";

const escape = "\x1b[27u";

function question(id: string, title: string): QueueDecision {
  return {
    kind: "session", key: `session:${id}:prompt:7`, since: "2026-12-16T00:00:00Z", origin: { id, title: id, projectId: "repo" }, answerPath: `/sessions/${id}/answer`,
    prompt: { id: 7, kind: "question", title, detail: "", source: "hook", revision: "r1", acceptsText: true, options: [{ index: 0, label: "Yes", role: "accept" }, { index: 1, label: "No", role: "reject" }] },
  };
}

const first = question("first", "Which host?");
const second = question("second", "Which day?");

async function answerFirstThenDraftSecond(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "draft-owner-"));
  let projectId = "repo";
  const store = (scope: string) => localDraftStore(join(directory, "client.json"), { origin: "http://127.0.0.1", token: "fixture-token", sessionId: scope, projectId }, () => {});
  const [stdin, stdout, abort] = [new MockTtyInput(), new MockTtyOutput(120, 36), new AbortController()];
  const replies: { settle: (value: unknown) => void; refuse: (error: Error) => void }[] = [];
  const mock = makeMockApi({
    onGet: path => path === "/decision-queue" ? { decisions: [first, second] } : undefined,
    onPost: () => new Promise((settle, refuse) => { replies.push({ settle, refuse }); }),
  });
  let state: WorkbenchState | null = null;
  const run = runWorkbenchLoop({
    api: mock.api, stdin, stdout, role: "owner", activeProjectId: "project", projects: [{ id: "project", name: "Project", repoProjectIds: ["repo"] }],
    initialWorkspace: "decisions", probeAppearance: false, installSignalHandlers: false, signal: abort.signal, env: {},
    onStateChange: next => { state = next; }, draftStoreFactory: store,
  });
  const close = async () => { abort.abort(); await run; };
  t.after(async () => { await close(); rmSync(directory, { recursive: true, force: true }); });
  const shows = (text: string) => waitForCondition(() => stdout.vt.text().includes(text)).catch(() => assert.fail(`The screen does not show ${text}:\n${stdout.vt.text()}`));
  const send = (text: string) => stdin.send(text);
  const move = async (key: "j" | "k", text: string) => { send(escape); send(key); await shows(text); };
  await waitForCondition(() => Boolean(state?.freshness.mutationsAllowed && state.decisions.decisions.length === 2));
  await shows("Which host?");
  send("cUse the staging host\r");
  await waitForCondition(() => replies.length === 1);
  await move("j", "Which day?");
  send("cWait for Monday");
  await shows("Wait for Monday");
  return {
    replies, close, shows, send, move,
    useProject: (id: string) => { projectId = id; },
    state: () => state!,
    posts: () => mock.requests.filter(request => request.method === "POST").map(request => ({ path: request.path, ...request.body as { requestId: string; text: string } })),
    stored: (decision: QueueDecision) => {
      const draft = store(decisionTargetKey(decision.key)).restore();
      return draft && [draft.state, draft.text];
    },
  };
}

type Workbench = Awaited<ReturnType<typeof answerFirstThenDraftSecond>>;

test("a delivered answer clears its own draft and leaves the draft the owner is writing", async t => {
  const ui = await answerFirstThenDraftSecond(t);
  ui.replies[0]!.settle({ state: "delivered", result: "closed", seq: 3 });
  await waitForCondition(() => ui.state().statusMessage === "Answer submitted.");
  await ui.shows("Wait for Monday");
  await ui.close();
  assert.equal(ui.stored(first), undefined);
  assert.deepEqual(ui.stored(second), ["draft", "Wait for Monday"]);
});

test("a delivered answer clears its draft where it was saved, also when the project of its session has changed", async t => {
  const ui = await answerFirstThenDraftSecond(t);
  ui.useProject("other");
  ui.replies[0]!.settle({ state: "delivered", result: "closed", seq: 3 });
  await waitForCondition(() => ui.state().statusMessage === "Answer submitted.");
  await ui.close();
  ui.useProject("repo");
  assert.equal(ui.stored(first), undefined);
  assert.deepEqual(ui.stored(second), ["draft", "Wait for Monday"]);
});

for (const [name, reply] of [
  ["left open", (ui: Workbench) => ui.replies[0]!.settle({ state: "delivered", result: "still-open", seq: 3 })],
  ["refused", (ui: Workbench) => ui.replies[0]!.refuse(Object.assign(new Error("Control changed or expired. This input was not sent."), { status: 409, code: "control-lost" }))],
] as const) {
  test(`an answer ${name} after the owner moved on can be edited and sent again`, async t => {
    const ui = await answerFirstThenDraftSecond(t);
    reply(ui);
    await waitForCondition(() => Object.keys(ui.state().mutations.entries).length === 0);
    await ui.shows("Wait for Monday");
    await ui.move("k", "Use the staging host");
    ui.send("c, please\r");
    await waitForCondition(() => ui.posts().length === 2);
    const [sent, again] = ui.posts();
    assert.deepEqual([again!.path, again!.text], [first.answerPath, "Use the staging host, please"]);
    assert.notEqual(again!.requestId, sent!.requestId);
  });
}

test("an unconfirmed answer stays locked until its retry is confirmed, also when the owner leaves again", async t => {
  const ui = await answerFirstThenDraftSecond(t);
  ui.replies[0]!.refuse(new Error("Connection lost"));
  await waitForCondition(() => ui.state().mutations.entries[decisionTargetKey(first.key)]?.state === "uncertain");
  await ui.move("k", "Use the staging host");
  ui.send("\r");
  await waitForCondition(() => ui.posts().length === 2);
  assert.equal(ui.posts()[1]!.requestId, ui.posts()[0]!.requestId);
  await ui.move("j", "Wait for Monday");
  assert.deepEqual(ui.stored(first), ["uncertain", "Use the staging host"]);
  ui.replies[1]!.settle({ state: "delivered", result: "closed", seq: 3 });
  await waitForCondition(() => ui.state().statusMessage === "Answer submitted.");
  await ui.close();
  assert.equal(ui.stored(first), undefined);
  assert.deepEqual(ui.stored(second), ["draft", "Wait for Monday"]);
});

for (const [key, name] of [["\x18", "discarded"], ["\x12", "marked unsent"]] as const) {
  test(`a steer that is ${name} before the team's revision is known is never sent`, async t => {
    const lookups: (() => void)[] = [];
    let steering = false;
    const run = team(TEAM_A, "Draft the parser", "running");
    const ui = await openPanels(t, {
      view: { kind: "team", teamId: TEAM_A, tab: "overview" },
      get: path => path !== `/teams/${TEAM_A}` ? undefined : steering ? new Promise(resolve => { lookups.push(() => resolve(run)); }) : run,
    });
    await ui.shows("Draft the parser");
    ui.send("iKeep the API stable");
    steering = true;
    ui.send("\r");
    await waitForCondition(() => lookups.length === 1);
    ui.send(key);
    lookups[0]!();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(ui.requests.filter(request => request.method === "POST"), []);
  });

  test(`a message cannot be ${name} while its request is on the way`, async t => {
    let refuse: (error: Error) => void = () => {};
    const ui = await openPanels(t, {
      view: { kind: "session", sessionId: SESSION.id, tab: "chat" }, get: path => path === `/sessions/${SESSION.id}` ? SESSION : undefined,
      post: () => new Promise((_, reject) => { refuse = reject; }),
    });
    const posts = () => ui.requests.filter(request => request.method === "POST").map(request => (request.body as { requestId: string }).requestId);
    ui.send("Run the checks\r");
    await waitForCondition(() => posts().length === 1);
    ui.send(key);
    assert.equal(ui.state().statusMessage, "The host has not answered yet. This message stays locked until it does.");
    refuse(new Error("Connection lost"));
    await waitForCondition(() => Object.values(ui.state().mutations.entries)[0]?.state === "uncertain");
    ui.send("\r");
    await waitForCondition(() => posts().length === 2);
    assert.equal(posts()[1], posts()[0]);
  });
}
