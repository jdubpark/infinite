import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runWorkbenchLoop } from "../packages/tui/src/runtime/runner.js";
import type { LocalDraftRecord } from "../packages/tui/src/state/composer.js";
import { ANSWERED_RESTORE_READ, DECISION_DRIFT_NOTICE, decisionTargetKey } from "../packages/tui/src/state/decision-queue.js";
import type { BoardSnapshot, QueueDecision, WorkbenchState, WorkspaceId } from "../packages/tui/src/state/types.js";
import { makeDestructiveDecision, makeMockApi, MockTtyInput, MockTtyOutput, waitForCondition } from "./fixtures/tui-runtime.js";

const escape = "\x1b[27u";
const decisionsKey = "\x1b[50;5u";
const since = "2026-12-16T00:00:00Z";

function decision(id: string, revision: number, question: string): Extract<QueueDecision, { kind: "team" }> {
  return {
    kind: "team", key: `team:${id}:decision:q`, since, revision,
    origin: { id, title: id, projectId: "repo" },
    answerPath: `/teams/${id}/answer/q`,
    decision: { id: "q", question, options: ["Yes", "No"], createdAt: since },
  };
}

const a = decision("a", 1, "Ship from main?");
const changed = decision("a", 2, "Ship from staging?");
const b = decision("b", 3, "Start the build?");

function sessionPrompt(title: string, revision: string, detail: string): QueueDecision {
  return {
    kind: "session", key: "session:worker:prompt:7", since,
    origin: { id: "worker", title: "Worker", projectId: "repo" }, answerPath: "/sessions/worker/answer",
    prompt: {
      id: 7, kind: "question", title, detail, source: "hook", revision, acceptsText: true,
      options: [{ index: 0, label: "Yes", role: "accept" }, { index: 1, label: "No", role: "reject" }],
    },
  };
}

async function openWorkbench(t: TestContext, initial: QueueDecision[], options: {
  workspace?: WorkspaceId;
  restored?: string;
  failFirstPost?: boolean;
} = {}) {
  const stdin = new MockTtyInput();
  const stdout = new MockTtyOutput(120, 36);
  const abort = new AbortController();
  const drafts = new Map<string, LocalDraftRecord>();
  if (options.restored) drafts.set(decisionTargetKey(initial[0]!.key), { state: "draft", text: options.restored });
  const session = initial[0]?.kind === "session" ? initial[0] : undefined;
  const board: BoardSnapshot = {
    items: [{
      kind: session ? "session" : "team", id: session?.origin.id ?? a.origin.id, title: session?.origin.title ?? "Team A",
      groupId: "project", projectName: "Project",
      column: "needs-input", status: "waiting", detail: "Waiting", createdAt: since, updatedAt: since,
    }],
  };
  let decisions = initial;
  const { api, requests, refetch } = makeMockApi({
    board,
    onGet: path => path === "/decision-queue" ? { decisions } : undefined,
    onPost: (_path, _body, attempt) => {
      if (options.failFirstPost && attempt === 1) throw new Error("Connection lost");
      return { ok: true };
    },
  });
  let latest: WorkbenchState | undefined;
  const run = runWorkbenchLoop({
    api, stdin, stdout, role: "owner", activeProjectId: "project",
    projects: [{ id: "project", name: "Project", repoProjectIds: ["repo"] }],
    initialWorkspace: options.workspace ?? "decisions", frameIntervalMs: 60_000,
    probeAppearance: false, installSignalHandlers: false, signal: abort.signal,
    onStateChange: next => { latest = next; },
    draftStoreFactory: scope => ({
      restore: () => drafts.get(scope),
      save: next => { drafts.set(scope, next); return true; },
      clear: () => { drafts.delete(scope); return true; },
    }),
  });
  t.after(async () => { abort.abort(); await run; });
  await waitForCondition(() => Boolean(latest?.freshness.mutationsAllowed
    && latest.decisions.decisions.length === initial.length
    && (options.workspace !== "board" || latest.board.snapshot.items.length === 1)));
  const state = () => { assert.ok(latest); return latest; };
  const send = (chunk: string) => stdin.send(chunk);
  const paint = () => { stdout.emit("resize"); };
  const resize = (columns: number, rows: number) => {
    stdout.columns = columns;
    stdout.rows = rows;
    stdout.vt.resize(columns, rows);
    paint();
  };
  const screen = () => stdout.vt.text();
  const posts = () => requests.filter(r => r.method === "POST");
  const choices = () => posts().map(({ path, body }) => [path, (body as { option: number }).option]);
  const answers = () => posts().map(({ path, body }) => {
    const { revision, text } = body as Record<string, unknown>;
    return [path, revision, text];
  });
  const update = async (...next: QueueDecision[]) => {
    const before = state().decisions.readCount;
    decisions = next;
    refetch();
    await waitForCondition(() => state().decisions.readCount > before);
  };
  const review = (target: typeof a, text: string) => {
    assert.equal(state().statusMessage, DECISION_DRIFT_NOTICE);
    assert.ok(screen().includes(DECISION_DRIFT_NOTICE.slice(0, 28)));
    assert.ok(screen().includes(target.decision.question));
    assert.ok(screen().includes(text));
    send("\r");
    assert.deepEqual(answers(), [[target.answerPath, target.revision, text]]);
  };
  paint();
  return { send, paint, resize, screen, stdout, state, posts, choices, answers, update, review };
}

test("destructive confirmation requires the question row", async t => {
  const request = makeDestructiveDecision();
  const ui = await openWorkbench(t, [request]);
  ui.resize(100, 11);
  assert.ok(!ui.screen().includes("Shift+A"));
  ui.send("A");
  assert.equal(ui.state().decisions.destructiveConfirm, null);
  ui.resize(120, 36);
  assert.ok(ui.screen().includes('Press Shift+A and type "allow"'));
  assert.ok(ui.screen().includes('[Shift+A + "allow"]'));
  assert.ok(ui.screen().includes("[Shift+A] Allow destructive"));
  assert.ok(ui.screen().includes("Shift+A destructive"));
  ui.send("A");
  ui.send("allow\r");
  assert.deepEqual(ui.choices(), [[request.answerPath, 0]]);
});

test("inline destructive confirmation works as soon as the question is drawn", async t => {
  const request = makeDestructiveDecision();
  const ui = await openWorkbench(t, [request], { workspace: "board" });
  ui.resize(100, 12);
  ui.send("aA");
  assert.equal(ui.state().decisions.destructiveConfirm, null);
  assert.ok(ui.screen().includes('Shift+A + "allow"'));
  ui.send("Aallow\r");
  assert.deepEqual(ui.choices(), [[request.answerPath, 0]]);
});

test("the decisions card accepts answers from the first height that draws the question", async t => {
  for (const rows of [12, 30]) {
    const ui = await openWorkbench(t, [a]);
    ui.resize(100, 10);
    await ui.update(changed);
    ui.paint();
    assert.ok(ui.screen().includes("The terminal is too small"));
    ui.send("1\r");
    assert.deepEqual(ui.posts(), []);
    ui.resize(100, rows);
    ui.send("1\r");
    assert.deepEqual(ui.answers(), [[changed.answerPath, changed.revision, "Yes"]]);
  }
});

test("an inline question accepts a choice with a missing or clipped row", async t => {
  const label = "No, wait until the release branch is ready";
  const request = { ...a, decision: { ...a.decision, options: ["Yes", label] } };
  for (const [cols, rows] of [[100, 11], [40, 30]] as const) {
    const ui = await openWorkbench(t, [request], { workspace: "board" });
    ui.resize(cols, rows);
    ui.send("a2\r");
    assert.deepEqual(ui.posts(), []);
    if (rows === 11) assert.ok(ui.screen().includes("╰" + "─".repeat(78) + "╯"));
    else assert.ok(ui.screen().includes("[2] ○ No, wait") && !ui.screen().includes(label));
    ui.send("2\r");
    assert.deepEqual(ui.answers(), [[a.answerPath, a.revision, label]]);
  }
});

test("a text reply can answer a truncated question", async t => {
  const question = "Review the release plan. ".repeat(9) + "Ship now?";
  const request = { ...a, decision: { ...a.decision, question, options: [] } };
  const hidden = await openWorkbench(t, [request]);
  hidden.resize(100, 10);
  hidden.send("cWait\r");
  assert.deepEqual(hidden.posts(), []);

  const ui = await openWorkbench(t, [request]);
  ui.resize(100, 30);
  assert.ok(ui.screen().includes("Review the release plan.") && !ui.screen().includes("Ship now?"));
  ui.send("cWait\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, a.revision, "Wait"]]);
});

test("an inline revision notice survives repaints and the next key can answer", async t => {
  const title = "Start the build?";
  const revision = "b".repeat(64);
  const request = sessionPrompt(title, revision, "Build release");
  for (const early of [false, true]) {
    const ui = await openWorkbench(t, [sessionPrompt(title, "a".repeat(64), "Build main")], { workspace: "board" });
    ui.send("a");
    await ui.update(request);
    if (early) {
      ui.send("1\r");
      assert.deepEqual(ui.posts(), []);
    } else {
      ui.paint();
      assert.ok(ui.screen().includes(DECISION_DRIFT_NOTICE));
      ui.paint();
    }
    assert.equal(ui.screen().split(DECISION_DRIFT_NOTICE).length - 1, 1);
    ui.send(early ? "1" : "1\r");
    assert.ok(!ui.screen().includes(DECISION_DRIFT_NOTICE));
    if (early) ui.send("\r");
    assert.deepEqual(ui.posts().map(p => {
      const body = p.body as Record<string, unknown>;
      return [p.path, body.revision, body.option];
    }), [[request.answerPath, revision, 0]]);
  }
});

test("destructive confirmation can displace an option row", async t => {
  const request = makeDestructiveDecision();
  assert.ok(request.kind === "session");
  request.prompt.detail = "Remove the build output.\nKeep the source files.";
  request.prompt.options.push({ index: 2, label: "Always allow", role: "accept-always" });
  const ui = await openWorkbench(t, [request]);
  ui.resize(80, 23);
  ui.send("A");
  assert.ok(ui.screen().includes("Confirm destructive") && !ui.screen().includes("Always allow"));
  ui.send("allow\r");
  assert.deepEqual(ui.choices(), [[request.answerPath, 0]]);
});

test("the open rail preserves the decision at compact widths", async t => {
  const ui = await openWorkbench(t, [a]);
  ui.resize(72, 24);
  ui.send("1\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, a.revision, "Yes"]]);
});

test("a request with ten options accepts the first choice", async t => {
  const options = Array.from({ length: 10 }, (_, i) => `Choice ${i + 1}`);
  const ui = await openWorkbench(t, [{ ...a, decision: { ...a.decision, options } }]);
  ui.send("1\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, a.revision, options[0]]]);
});

test("an empty session title still occupies the question row", async t => {
  const request = sessionPrompt("", "a".repeat(64), "Start the build?");
  const ui = await openWorkbench(t, [request]);
  ui.send("1\r");
  assert.deepEqual(ui.choices(), [[request.answerPath, 0]]);
});

test("a mention popup preserves the decision draft", async t => {
  const request = { ...a, decision: { ...a.decision, options: [] } };
  const ui = await openWorkbench(t, [request]);
  ui.send("c");
  for (const ch of "ask @sam") ui.send(ch);
  ui.paint();
  assert.deepEqual(ui.state().overlays.map(o => o.kind), ["mention"]);
  for (const ch of " first") ui.send(ch);
  ui.send("\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, a.revision, "ask @sam first"]]);
});

test("an empty decisions queue keeps the full footer hints", async t => {
  const ui = await openWorkbench(t, []);
  ui.paint();
  assert.ok(ui.screen().includes("Shift+A destructive"));
});

test("a split paste belongs to its first frame", async t => {
  for (const [start, finish] of [
    ["\x1b[200~Approve", "\x1b[201~"],
    ["\x1b[2", "00~Approve\x1b[201~"],
  ] as const) {
    const ui = await openWorkbench(t, [a]);
    ui.send("c");
    assert.ok(ui.screen().includes(a.decision.question));
    ui.send(start);
    await ui.update(changed);
    ui.paint();
    assert.ok(ui.screen().includes(changed.decision.question));
    ui.send(finish + "\r");
    assert.deepEqual(ui.posts(), []);
    ui.review(changed, "Approve");
  }

  const stable = await openWorkbench(t, [a]);
  stable.send("cShip \x1b[200~from");
  stable.paint();
  stable.send("\x1b[201~\x1b[200~ main\x1b[201~\r");
  assert.deepEqual(stable.answers(), [[a.answerPath, 1, "Ship from main"]]);
});

test("clearing a stale draft preserves the next option key", async t => {
  const ui = await openWorkbench(t, [a]);
  ui.send("cDraft");
  await ui.update(changed);
  ui.paint();
  ui.send(escape + "1");
  assert.deepEqual(ui.state().decisions.selectedAnswers, ["Yes"]);
  ui.send("\x03" + "2");
  ui.send("\r");
  assert.deepEqual(ui.answers(), [[changed.answerPath, 2, "No"]]);
});

test("an inline retry requires the painted request", async t => {
  const ui = await openWorkbench(t, [a, b], { workspace: "board", failFirstPost: true });
  ui.send(decisionsKey);
  ui.send("j");
  ui.send("1\r");
  await waitForCondition(() => ui.state().mutations.entries[decisionTargetKey(b.key)]?.state === "uncertain");
  assert.deepEqual(ui.answers(), [[b.answerPath, 3, "Yes"]]);
  const original = ui.posts()[0]!;
  ui.send("\x1b[49;5u");
  ui.send("a");
  ui.send("j");
  ui.send("1");
  assert.equal(ui.state().decisions.activeKey, b.key);
  assert.ok(ui.screen().includes(a.decision.question));
  ui.send("\r");
  assert.deepEqual(ui.posts(), [original]);
  assert.equal(ui.state().statusMessage, DECISION_DRIFT_NOTICE);
  assert.ok(ui.screen().includes("not the request shown here"), "the line says why Enter does nothing");
  assert.ok(!ui.screen().includes("Enter retries"), "a refused retry is not offered");
  ui.send(escape + decisionsKey);
  await ui.update(a, decision("b", 4, "Cancel the build?"));
  ui.paint();
  assert.ok(ui.screen().includes("Cancel the build?"));
  assert.ok(!ui.screen().includes("Enter retries"), "a changed revision does not offer the retry");
  ui.send("\r");
  assert.deepEqual(ui.posts(), [original], "a new revision cannot authorize the previous request");
  await ui.update(a, b);
  ui.paint();
  assert.ok(ui.screen().includes(b.decision.question));
  assert.ok(ui.screen().includes("Enter retries exact request"), "the retry is offered again once its request is on screen");
  ui.send("\r");
  assert.deepEqual(ui.posts(), [original, original]);

  const inline = await openWorkbench(t, [a, b], { workspace: "board", failFirstPost: true });
  inline.send("a");
  inline.send("j1cTry again\r");
  assert.deepEqual(inline.posts(), [], "the refused option must paint before the composer can send");
  assert.equal(inline.state().statusMessage, DECISION_DRIFT_NOTICE);
  inline.send("\r");
  await waitForCondition(() => inline.state().mutations.entries[decisionTargetKey(a.key)]?.state === "uncertain");
  assert.equal(inline.state().decisions.activeKey, b.key);
  assert.ok(inline.screen().includes(a.decision.question));
  const answer = inline.posts()[0]!;
  inline.send("\r");
  assert.deepEqual(inline.posts(), [answer, answer], "the painted inline answer remains retriable");
});

test("edits for A cannot silently extend a restored draft for B", async t => {
  const ui = await openWorkbench(t, [a, b]);
  ui.send("j");
  ui.send("cFor B");
  ui.send(escape + "kc");
  await ui.update(b);
  assert.equal(ui.state().decisions.activeKey, b.key);
  assert.ok(ui.screen().includes(a.decision.question));
  ui.send(" for A");
  assert.ok(ui.screen().includes(b.decision.question));
  ui.send("\r");
  assert.deepEqual(ui.posts(), []);
  ui.review(b, "For B for A");

  const mixed = await openWorkbench(t, [a]);
  mixed.send("cFirst");
  await mixed.update(changed);
  mixed.paint();
  mixed.send(" second");
  await mixed.update(a);
  mixed.paint();
  mixed.send("\r");
  assert.deepEqual(mixed.posts(), [], "returning to the first revision cannot erase an intervening edit");
  mixed.review(a, "First second");
});

test("a restored draft waits for a frame after refusal", async t => {
  const ui = await openWorkbench(t, [changed], { restored: "Saved answer" });
  assert.ok(ui.screen().includes(changed.decision.question));
  assert.ok(ui.screen().includes("Saved answer"));
  t.mock.method(ui.stdout, "write", () => { throw new Error("Write failed"); }, { times: 1 });
  ui.send("c\r\r");
  assert.deepEqual(ui.posts(), []);
  assert.ok(!ui.screen().includes(DECISION_DRIFT_NOTICE.slice(0, 28)));
  ui.send("\r" + escape + "1\rc");
  assert.deepEqual(ui.posts(), [], "a failed frame cannot release the refusal");
  ui.review(changed, "Saved answer");
});

test("a returning decision key cannot inherit a departed draft binding", async t => {
  for (const split of [false, true]) {
    const ui = await openWorkbench(t, [a]);
    ui.send("c");
    ui.send(split ? "\x1b[200~Earlier answer" : "Earlier answer");
    await ui.update();
    assert.equal(ui.state().decisions.decisions.length, 0);
    ui.paint();
    await ui.update(a);
    ui.paint();
    if (split) ui.send("\x1b[201~");
    assert.ok(ui.screen().includes("Earlier answer"));
    ui.send("\r");
    assert.deepEqual(ui.posts(), []);
    ui.review(a, "Earlier answer");
  }

  const ui = await openWorkbench(t, [a]);
  ui.send("cUnused draft" + escape + "1\r");
  await waitForCondition(() => ui.state().decisions.decisions.length === 0);
  for (let read = 0; read < ANSWERED_RESTORE_READ; read++) await ui.update(a);
  ui.paint();
  assert.ok(ui.screen().includes("Unused draft"));
  ui.send("c\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, 1, "Yes"]], "confirming an option retires the draft binding");
  assert.equal(ui.state().statusMessage, DECISION_DRIFT_NOTICE);
  ui.send("\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, 1, "Yes"], [a.answerPath, 1, "Unused draft"]]);
});

test("a System frame cannot bind a Decisions draft", async t => {
  const ui = await openWorkbench(t, [a], { workspace: "system" });
  assert.ok(!ui.screen().includes(a.decision.question));
  ui.send(decisionsKey + "cUnseen answer");
  assert.ok(ui.screen().includes(a.decision.question));
  ui.send("\r");
  assert.deepEqual(ui.posts(), []);
  ui.review(a, "Unseen answer");

  const hidden = await openWorkbench(t, [makeDestructiveDecision()], { workspace: "system" });
  hidden.send("A");
  assert.equal(hidden.state().decisions.destructiveConfirm, null);
  assert.notEqual(hidden.state().statusMessage, DECISION_DRIFT_NOTICE, "a page that shows no decision reports no drift");
  hidden.send(decisionsKey);
  hidden.send("Aallow\r");
  assert.equal(hidden.posts().length, 1, "confirmation still works on the visible decision");
});
