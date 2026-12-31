import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { localDraftStore } from "../packages/host/src/client-draft-store.js";
import { runWorkbenchLoop } from "../packages/tui/src/runtime/runner.js";
import type { LocalDraftRecord } from "../packages/tui/src/state/composer.js";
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
  let stdin: MockTtyInput, stdout: MockTtyOutput, close: () => Promise<void>;
  const replies: { settle: (value: unknown) => void; refuse: (error: Error) => void }[] = [];
  const mock = makeMockApi({
    onGet: path => path === "/decision-queue" ? { decisions: [first, second] } : undefined,
    onPost: () => new Promise((settle, refuse) => { replies.push({ settle, refuse }); }),
  });
  let state: WorkbenchState | null = null;
  const shows = (text: string) => waitForCondition(() => stdout.vt.text().includes(text)).catch(() => assert.fail(`The screen does not show ${text}:\n${stdout.vt.text()}`));
  const start = async () => {
    const abort = new AbortController();
    [stdin, stdout, state] = [new MockTtyInput(), new MockTtyOutput(120, 36), null];
    const run = runWorkbenchLoop({
      api: mock.api, stdin, stdout, role: "owner", activeProjectId: "project", projects: [{ id: "project", name: "Project", repoProjectIds: ["repo"] }],
      initialWorkspace: "decisions", probeAppearance: false, installSignalHandlers: false, signal: abort.signal, env: {},
      onStateChange: next => { state = next; }, draftStoreFactory: store,
    });
    close = async () => { abort.abort(); await run; };
    await waitForCondition(() => Boolean(state?.freshness.mutationsAllowed && state.decisions.decisions.length === 2));
    await shows("Which host?");
  };
  t.after(async () => { await close(); rmSync(directory, { recursive: true, force: true }); });
  const send = (text: string) => stdin.send(text);
  const move = async (key: "j" | "k", text: string) => { send(escape); send(key); await shows(text); };
  await start();
  send("cUse the staging host\r");
  await waitForCondition(() => replies.length === 1);
  await move("j", "Which day?");
  send("cWait for Monday");
  await shows("Wait for Monday");
  return {
    replies, shows, send, move,
    screen: () => stdout.vt.text(),
    close: () => close(),
    restart: async () => { await close(); await start(); },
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

async function retryUnconfirmedAnswer(t: TestContext) {
  const ui = await answerFirstThenDraftSecond(t);
  ui.replies[0]!.refuse(Object.assign(new Error("Input delivery may be uncertain."), { status: 502, code: "delivery-unknown" }));
  await waitForCondition(() => ui.state().mutations.entries[decisionTargetKey(first.key)]?.state === "uncertain");
  await ui.move("k", "Use the staging host");
  ui.send("\r");
  await waitForCondition(() => ui.replies.length === 2);
  return ui;
}

for (const refusal of [
  Object.assign(new Error("Control changed or expired."), { status: 409, code: "control-lost" }),
  Object.assign(new Error("This device may not answer."), { status: 403 }),
]) {
  test(`a retry refused with HTTP ${refusal.status} keeps the unconfirmed answer locked, also after a restart`, async t => {
    const ui = await retryUnconfirmedAnswer(t);
    const { requestId } = ui.posts()[0]!;
    ui.replies[1]!.refuse(refusal);
    await ui.shows(`retry refused: ${refusal.message}`);
    ui.send("\r");
    await waitForCondition(() => ui.replies.length === 3);
    assert.deepEqual(ui.posts().map(post => post.requestId), [requestId, requestId, requestId]);
    ui.replies[2]!.refuse(new Error("Connection lost"));
    ui.send("c");
    await waitForCondition(() => ui.screen().includes("Enter retries") && !ui.screen().includes("retry refused"));
    await ui.restart();
    await ui.shows(`Delivery unconfirmed (req ${requestId.slice(0, 8)})`);
    ui.send("c\r");
    assert.equal(ui.state().statusMessage, "Draft send is unconfirmed. Press Ctrl+R to mark unsent or Ctrl+X to discard.");
    assert.equal(ui.posts().length, 3);
  });
}

test("only a receipt that knows what happened settles a retried answer", async t => {
  const ui = await retryUnconfirmedAnswer(t);
  ui.replies[1]!.settle({ state: "uncertain", result: "refused", seq: 3 });
  await waitForCondition(() => ui.state().mutations.entries[decisionTargetKey(first.key)]?.state === "uncertain");
  ui.send("\r");
  await waitForCondition(() => ui.replies.length === 3);
  ui.replies[2]!.settle({ state: "delivered", result: "still-open", seq: 3 });
  await waitForCondition(() => Object.keys(ui.state().mutations.entries).length === 0);
  ui.send("c, please\r");
  await waitForCondition(() => ui.replies.length === 4);
  const ids = ui.posts().map(post => post.requestId);
  assert.deepEqual([ids[1], ids[2], ids[3] === ids[0]], [ids[0], ids[0], false]);
  assert.equal(ui.posts()[3]!.text, "Use the staging host, please");
});

test("Ctrl+X in another session clears the text there and keeps the unconfirmed message of the first session", async t => {
  const sessions = [SESSION, { ...SESSION, id: "sess-2", title: "Docs worker" }], drafts = new Map<string, LocalDraftRecord>();
  const ui = await openPanels(t, {
    view: { kind: "session", sessionId: SESSION.id, tab: "chat" },
    get: path => path === "/sessions" ? { sessions } : sessions.find(item => path === `/sessions/${item.id}`),
    post: () => { throw new Error("Connection lost"); },
    draftStoreFactory: scope => ({
      restore: () => drafts.get(scope),
      save: next => { drafts.set(scope, next); return true; },
      clear: () => { drafts.delete(scope); return true; },
    }),
  });
  const posts = () => ui.requests.filter(request => request.method === "POST").map(request => (request.body as { requestId: string }).requestId);
  const held = () => Object.values(ui.state().mutations.entries).map(entry => [entry.state, entry.requestId]);
  const open = async (sessionId: string, key: "j" | "k") => {
    ui.send(`${escape}\x1b[52;5u`);
    await waitForCondition(() => ui.state().activeWorkspace === "sessions" && ui.state().sessions.items.length === 2);
    ui.send(`${key}\r`);
    await waitForCondition(() => {
      const top = ui.state().navigationStack.at(-1);
      return top?.kind === "deep" && top.view.kind === "session" && top.view.sessionId === sessionId;
    });
  };
  ui.send("Run the checks\r");
  await waitForCondition(() => held()[0]?.[0] === "uncertain");
  const [requestId] = posts();
  await open("sess-2", "j");
  ui.send("iUpdate the docs");
  await ui.shows("Update the docs", "check its result before sending again");
  ui.send("\x18");
  await waitForCondition(() => !ui.screen().includes("Update the docs"));
  assert.ok(!ui.screen().includes("Ctrl+X in the composer releases it"), ui.screen());
  ui.send("\x18");
  assert.deepEqual(held(), [["uncertain", requestId]]);
  await open(SESSION.id, "k");
  ui.send("i\r");
  await waitForCondition(() => posts().length === 2);
  assert.deepEqual(posts(), [requestId, requestId]);
});

for (const [name, view] of [
  ["session", { kind: "session", sessionId: SESSION.id, tab: "chat" }],
  ["team", { kind: "team", teamId: TEAM_A, tab: "overview" }],
] as const) {
  test(`a message to a ${name} is called unconfirmed only after its answer is lost`, async t => {
    const run = team(TEAM_A, "Draft the parser", "running"), lookups: (() => void)[] = [];
    const replies: { settle: (value: unknown) => void; refuse: (error: Error) => void }[] = [];
    let looking = false;
    const ui = await openPanels(t, {
      view, post: () => new Promise((settle, refuse) => { replies.push({ settle, refuse }); }),
      get: path => path === `/sessions/${SESSION.id}` ? SESSION : path !== `/teams/${TEAM_A}` ? undefined
        : looking ? new Promise(resolve => { lookups.push(() => resolve(run)); }) : run,
    });
    const waits = async () => {
      await ui.shows("Sending (req ");
      assert.doesNotMatch(ui.screen(), /unconfirmed|uncertain|Ctrl\+[RX]/);
    };
    await ui.shows(name === "team" ? "Draft the parser" : SESSION.title);
    ui.send("iKeep the API stable");
    looking = name === "team";
    ui.send("\r");
    if (looking) {
      await waitForCondition(() => lookups.length > 0);
      await waits();
      looking = false;
      for (const resolve of lookups) resolve();
    }
    await waitForCondition(() => replies.length === 1);
    await waits();
    replies[0]!.refuse(new Error("Connection lost"));
    await ui.shows("Delivery unconfirmed (req ", "Enter retries · Ctrl+R mark unsent · Ctrl+X discard");
    ui.send("\r");
    await waitForCondition(() => replies.length === 2);
    await waits();
    replies[1]!.settle({ ok: true });
    await waitForCondition(() => Object.keys(ui.state().mutations.entries).length === 0 && !ui.screen().includes("Sending (req "));
  });
}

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
