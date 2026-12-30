import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { localDraftStore } from "../packages/host/src/client-draft-store.js";
import { runWorkbenchLoop } from "../packages/tui/src/runtime/runner.js";
import { decisionTargetKey } from "../packages/tui/src/state/decision-queue.js";
import type { QueueDecision, WorkbenchState } from "../packages/tui/src/state/types.js";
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
  const store = (scope: string) => localDraftStore(join(directory, "client.json"), { origin: "http://127.0.0.1", token: "fixture-token", sessionId: scope, projectId: "repo" }, () => {});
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

for (const [name, reply] of [
  ["left open", (ui: Workbench) => ui.replies[0]!.settle({ state: "delivered", result: "still-open", seq: 3 })],
  ["refused", (ui: Workbench) => ui.replies[0]!.refuse(Object.assign(new Error("The request changed."), { status: 409 }))],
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
