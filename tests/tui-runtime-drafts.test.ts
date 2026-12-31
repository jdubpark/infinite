import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { runWorkbenchLoop } from "../packages/tui/src/runtime/runner.js";
import type { LocalDraftRecord } from "../packages/tui/src/state/composer.js";
import { ANSWERED_RESTORE_READ, DECISION_DRIFT_NOTICE, decisionTargetKey } from "../packages/tui/src/state/decision-queue.js";
import type { BoardSnapshot, PtyHandoffRequest, QueueDecision, WorkbenchState, WorkspaceId } from "../packages/tui/src/state/types.js";
import { makeDestructiveDecision, makeMockApi, MockTtyInput, MockTtyOutput, waitForCondition } from "./fixtures/tui-runtime.js";

const escape = "\x1b[27u";
const boardKey = "\x1b[49;5u";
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
  reply?: Record<string, unknown>;
  onPtyHandoff?: (request: PtyHandoffRequest) => Promise<void>;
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
  let failPoll = false;
  let elapsed = 0;
  const { api, requests, refetch } = makeMockApi({
    board,
    onGet: path => {
      if (path !== "/decision-queue") return;
      if (failPoll) throw new Error("Queue unavailable");
      return { decisions };
    },
    onPost: (_path, _body, attempt) => {
      if (options.failFirstPost && attempt === 1) throw new Error("Connection lost");
      return options.reply ?? { ok: true };
    },
  });
  let latest: WorkbenchState | undefined;
  const run = runWorkbenchLoop({
    api, stdin, stdout, role: "owner", activeProjectId: "project",
    projects: [{ id: "project", name: "Project", repoProjectIds: ["repo"] }],
    initialWorkspace: options.workspace ?? "decisions", frameIntervalMs: 60_000,
    now: () => Date.now() + elapsed,
    probeAppearance: false, installSignalHandlers: false, signal: abort.signal,
    onStateChange: next => { latest = next; },
    onPtyHandoff: options.onPtyHandoff,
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
  const receipt = () => stdout.vt.line(stdout.rows - 5).trim();
  const posts = () => requests.filter(r => r.method === "POST");
  const failAnswer = async (request: QueueDecision, keys = "1") => {
    send(keys + "\r");
    await waitForCondition(() => state().mutations.entries[decisionTargetKey(request.key)]?.state === "uncertain");
    paint();
    const post = posts().at(-1)!;
    const { requestId } = post.body as { requestId: string };
    return { post, prefix: `▲ Delivery unconfirmed (req ${requestId.slice(0, 8)}) · ` };
  };
  const stale = async () => {
    failPoll = true;
    refetch();
    await waitForCondition(() => !state().freshness.mutationsAllowed);
    elapsed += state().freshness.graceMs;
    refetch();
    await waitForCondition(() => state().freshness.phase === "stale");
    paint();
  };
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
  return { send, paint, resize, screen, stdout, state, requests, posts, choices, answers, update, review, receipt, failAnswer, stale };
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

for (const [name, open, overlay, close, leave] of [
  ["help", "?", "help", "?", ""],
  ["a mention popup", "c@", "mention", "\x7f", escape],
] as const) {
  test(`a revision that changes behind ${name} shows the notice when the card returns`, async t => {
    const revised = { ...a, revision: 2 };
    for (const early of [false, true]) {
      const ui = await openWorkbench(t, [a]);
      assert.ok(ui.screen().includes(a.decision.question));
      ui.send(open);
      assert.equal(ui.state().overlays.at(-1)?.kind, overlay);
      await ui.update(revised);
      ui.paint();
      assert.ok(!ui.screen().includes(DECISION_DRIFT_NOTICE));
      ui.send(early ? close + leave + "1\r" : close);
      assert.deepEqual(ui.state().overlays, []);
      assert.ok(ui.screen().includes(a.decision.question));
      assert.ok(ui.screen().includes(DECISION_DRIFT_NOTICE), "the first frame with the card shows the notice");
      assert.deepEqual(ui.posts(), []);
      if (early) continue;
      ui.send(leave + "1\r");
      assert.deepEqual(ui.answers(), [[a.answerPath, 2, "Yes"]]);
    }
  });
}

test("a revision that changes while another request is drawn shows the notice on return", async t => {
  for (const early of [false, true]) {
    const ui = await openWorkbench(t, [a, b]);
    assert.ok(ui.screen().includes(a.decision.question));
    ui.send("j");
    assert.equal(ui.state().decisions.activeKey, b.key);
    await ui.update({ ...a, revision: 2 }, b);
    ui.paint();
    assert.ok(!ui.screen().includes(DECISION_DRIFT_NOTICE));
    ui.send(early ? "k1\r" : "k");
    assert.equal(ui.state().decisions.activeKey, a.key);
    assert.ok(ui.screen().includes(DECISION_DRIFT_NOTICE), "the first frame with the card shows the notice");
    assert.deepEqual(ui.posts(), []);
    if (early) continue;
    ui.send("1\r");
    assert.deepEqual(ui.answers(), [[a.answerPath, 2, "Yes"]]);
  }
});

test("a request that left the queue and returned shows no notice", async t => {
  const ui = await openWorkbench(t, [a, b]);
  assert.ok(ui.screen().includes(a.decision.question));
  ui.send("j");
  await ui.update(b);
  ui.paint();
  await ui.update({ ...a, revision: 2 }, b);
  ui.paint();
  ui.send("k");
  assert.equal(ui.state().decisions.activeKey, a.key);
  assert.ok(ui.screen().includes(a.decision.question));
  assert.ok(!ui.screen().includes(DECISION_DRIFT_NOTICE));
  ui.send("1\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, 2, "Yes"]]);
});

test("a request first drawn after an overlay closes shows no notice", async t => {
  const ui = await openWorkbench(t, [b, a]);
  assert.ok(ui.screen().includes(b.decision.question));
  ui.send("?");
  await ui.update({ ...a, revision: 2 });
  ui.paint();
  ui.send("?");
  assert.ok(ui.screen().includes(a.decision.question));
  assert.ok(!ui.screen().includes(DECISION_DRIFT_NOTICE));
  ui.send("1\r");
  assert.deepEqual(ui.answers(), [[a.answerPath, 2, "Yes"]]);
});

test("destructive confirmation can displace an option row", async t => {
  const request = makeDestructiveDecision();
  assert.ok(request.kind === "session");
  request.prompt.detail = "Remove the build output.\nKeep the source files.";
  request.prompt.options.push({ index: 2, label: "Always allow", role: "accept-always" });
  const ui = await openWorkbench(t, [request]);
  ui.resize(80, 22);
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

const retryHere = "Enter retries exact request · Esc cancels after review";
const openRequest = "open its request on the Decisions page to retry or cancel";
const enlarge = "enlarge the terminal to retry · Esc cancels after review";
const leftHere = "its request left the queue · Esc discards after review";
const leftElsewhere = "its request left the queue · discard it on the Decisions page";

test("the board directs an unconfirmed answer to the decisions page", async t => {
  const ui = await openWorkbench(t, [a], { workspace: "board", failFirstPost: true });
  ui.send(decisionsKey);
  const { prefix, post } = await ui.failAnswer(a);
  ui.send(boardKey);
  assert.equal(ui.receipt(), prefix + openRequest);
  ui.send(escape);
  assert.equal(ui.state().mutations.entries[decisionTargetKey(a.key)]?.state, "uncertain");
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send(decisionsKey);
  assert.equal(ui.receipt(), prefix + retryHere);
  ui.resize(120, 10);
  assert.equal(ui.receipt(), prefix + enlarge);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.resize(120, 36);
  assert.equal(ui.receipt(), prefix + retryHere);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post, post]);
});

test("escape returns from the source before it cancels an unconfirmed answer", async t => {
  const ui = await openWorkbench(t, [a], { failFirstPost: true });
  const { prefix, post } = await ui.failAnswer(a);
  ui.send("o");
  assert.equal(ui.state().navigationStack.at(-1)?.kind, "deep");
  assert.equal(ui.receipt(), prefix + openRequest);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send(escape);
  assert.deepEqual(ui.state().navigationStack, [{ kind: "workspace", workspace: "decisions" }]);
  assert.equal(ui.state().mutations.entries[decisionTargetKey(a.key)]?.state, "uncertain");
  assert.equal(ui.receipt(), prefix + retryHere);
  ui.send(escape);
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
  assert.deepEqual(ui.posts(), [post]);
});

test("a departed decision takes priority over an older unconfirmed mission", async t => {
  const ui = await openWorkbench(t, [a], { failFirstPost: true });
  ui.send("/mission Review the build\r");
  await waitForCondition(() => Object.values(ui.state().mutations.entries).some(e => e.kind === "mission-create" && e.state === "uncertain"));
  const mission = ui.posts()[0]!;
  const { requestId } = mission.body as { requestId: string };
  const locked = `▲ Delivery unconfirmed (req ${requestId.slice(0, 8)}) · check its result before sending again`;
  const other = `${locked} · Ctrl+X in the composer releases it`;
  ui.send(escape);
  assert.equal(ui.receipt(), other);
  const { prefix, post } = await ui.failAnswer(a);
  await ui.update();
  ui.paint();
  assert.equal(ui.receipt(), prefix + leftHere);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [mission, post]);
  ui.send(escape);
  assert.equal(ui.receipt(), other);
  ui.send("\r" + escape + "\x12\x18");
  assert.deepEqual(Object.values(ui.state().mutations.entries).map(e => e.requestId), [requestId]);
  assert.equal(ui.receipt(), other);
  assert.deepEqual(ui.posts(), [mission, post]);
  ui.send("/mission Review the docs");
  ui.paint();
  assert.equal(ui.receipt(), locked);
  ui.send("\x18");
  assert.deepEqual(Object.values(ui.state().mutations.entries).map(e => e.requestId), [requestId]);
  ui.send("\x18");
  assert.deepEqual(ui.state().mutations.entries, {});
  ui.send("/mission Review the docs\r");
  await waitForCondition(() => ui.posts().length === 3);
  const next = ui.posts()[2]!.body as { requestId: string; objective: string };
  assert.deepEqual([next.objective, next.requestId === requestId], ["Review the docs", false]);
});

test("locked drafts offer mark unsent and discard only in composer focus", async t => {
  for (const key of ["\x12", "\x18"]) {
    const ui = await openWorkbench(t, [a], { failFirstPost: true });
    const { prefix, post } = await ui.failAnswer(a, "cHold this");
    const shortcuts = "Ctrl+R mark unsent · Ctrl+X discard";
    const focus = "focus the composer to mark unsent or discard";
    assert.equal(ui.receipt(), prefix + "read-only lock · Enter retries · " + shortcuts);
    ui.send(escape);
    assert.equal(ui.receipt(), prefix + "read-only lock · " + focus);
    assert.ok(!ui.screen().includes("Ctrl+R") && !ui.screen().includes("Ctrl+X"));
    ui.send("\x12\x18");
    assert.equal(ui.receipt(), prefix + "read-only lock · " + focus);
    await ui.update(changed);
    ui.paint();
    assert.equal(ui.receipt(), prefix + "not the request shown here · " + focus);
    ui.send("\r");
    assert.deepEqual(ui.posts(), [post]);
    ui.send("c");
    assert.equal(ui.receipt(), prefix + "not the request shown here · " + shortcuts);
    ui.send("\r");
    assert.deepEqual(ui.posts(), [post]);
    ui.send(key);
    assert.deepEqual(ui.state().mutations.entries, {});
    assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
    assert.equal(ui.screen().includes("Hold this"), key === "\x12");
    assert.deepEqual(ui.posts(), [post]);
  }
});

test("a locked reply names enter only where enter retries it", async t => {
  const hint = "[Enter] Retry exact request · [Esc] Cancel";
  const shortcuts = "Ctrl+R mark unsent · Ctrl+X discard";
  const typing = await openWorkbench(t, [a], { failFirstPost: true });
  typing.send("\x02");
  const typed = await typing.failAnswer(a, "cHold this");
  assert.equal(typing.state().focus, "composer");
  assert.equal(typing.receipt(), typed.prefix + "read-only lock · Enter retries · " + shortcuts);
  assert.ok(typing.screen().includes("see the line below") && !typing.screen().includes(hint));
  typing.send("\r");
  assert.deepEqual(typing.posts(), [typed.post, typed.post]);

  const page = await openWorkbench(t, [a], { failFirstPost: true });
  page.send("\x02");
  const paged = await page.failAnswer(a, "cHold this");
  page.send(escape);
  assert.equal(page.state().focus, "navigation");
  assert.ok(page.screen().includes(hint));
  page.send("\r");
  assert.deepEqual(page.posts(), [paged.post, paged.post]);

  const locked = await openWorkbench(t, [a], { failFirstPost: true });
  locked.send("\x02");
  const held = await locked.failAnswer(a, "cHold this");
  await locked.stale();
  assert.equal(locked.receipt(), held.prefix + "read-only lock · " + shortcuts);
  assert.ok(!locked.screen().includes(hint));
  locked.send("\r");
  assert.deepEqual(locked.posts(), [held.post]);
});

test("the card and receipt withhold retry while the composer has focus", async t => {
  const ui = await openWorkbench(t, [a], { failFirstPost: true });
  ui.send("\x02");
  const { prefix, post } = await ui.failAnswer(a);
  const hint = "[Enter] Retry exact request · [Esc] Cancel";
  assert.ok(ui.screen().includes(hint));
  ui.send("c");
  assert.equal(ui.receipt(), prefix + "Esc returns to the request");
  assert.ok(ui.screen().includes("see the line below") && !ui.screen().includes(hint));
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send(escape);
  assert.equal(ui.state().focus, "navigation");
  assert.equal(ui.receipt(), prefix + retryHere);
  assert.ok(ui.screen().includes(hint));
  ui.send("/");
  assert.equal(ui.state().overlays.at(-1)?.kind, "slash");
  ui.send(escape);
  assert.deepEqual(ui.state().overlays, []);
  assert.equal(ui.state().focus, "composer");
  assert.equal(ui.receipt(), prefix + "Esc returns to the request");
  ui.send(escape);
  assert.equal(ui.receipt(), prefix + retryHere);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post, post]);
});

test("escape can cancel an answer when a short terminal hides its question", async t => {
  const ui = await openWorkbench(t, [a], { failFirstPost: true });
  const { prefix, post } = await ui.failAnswer(a);
  ui.resize(100, 10);
  assert.equal(ui.receipt(), prefix + enlarge);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send(escape);
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
  assert.deepEqual(ui.posts(), [post]);
});

test("escape closes the inline request and enter retries it when reopened", async t => {
  const ui = await openWorkbench(t, [a, b], { workspace: "board", failFirstPost: true });
  ui.send("a");
  const { prefix, post } = await ui.failAnswer(a);
  const line = prefix + "Enter retries exact request · cancel on the Decisions page";
  assert.equal(ui.receipt(), line);
  ui.send("j");
  assert.equal(ui.receipt(), prefix + "open its request on the Decisions page to retry or cancel");
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send("k");
  assert.equal(ui.receipt(), line);
  ui.send(escape);
  assert.deepEqual(ui.state().overlays, []);
  assert.equal(ui.state().mutations.entries[decisionTargetKey(a.key)]?.state, "uncertain");
  assert.deepEqual(ui.posts(), [post]);
  ui.send("a");
  assert.equal(ui.receipt(), line);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post, post]);
});

test("losing terminal focus hides retry before the feed is marked stale", async t => {
  const ui = await openWorkbench(t, [a], { failFirstPost: true });
  const { prefix, post } = await ui.failAnswer(a);
  ui.send("\x1b[O");
  assert.equal(ui.state().freshness.phase, "degraded-grace");
  assert.equal(ui.receipt(), prefix + "retry locked until the feed refreshes · Esc cancels after review");
  assert.ok(ui.screen().includes("see the line below"));
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send(escape);
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
  assert.deepEqual(ui.posts(), [post]);
});

test("a stale feed locks retries and keeps cancellation on the decisions page", async t => {
  const ui = await openWorkbench(t, [a], { workspace: "board", failFirstPost: true });
  ui.send("a");
  const { prefix, post } = await ui.failAnswer(a);
  await ui.stale();
  const locked = prefix + "retry locked until the feed refreshes · ";
  assert.equal(ui.receipt(), locked + "cancel on the Decisions page");
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send(escape);
  assert.deepEqual(ui.state().overlays, []);
  ui.send(decisionsKey);
  assert.equal(ui.receipt(), locked + "Esc cancels after review");
  assert.ok(ui.screen().includes("see the line below"));
  ui.send("\r");
  assert.deepEqual(ui.posts(), [post]);
  ui.send(escape);
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
  assert.deepEqual(ui.posts(), [post]);
});

test("the receipt names and retries the visible request among two unconfirmed answers", async t => {
  const ui = await openWorkbench(t, [a, b], { failFirstPost: true });
  const first = await ui.failAnswer(a);
  ui.send("j");
  assert.equal(ui.receipt(), first.prefix + "not the request shown here · Esc on its Decisions page cancels");
  ui.send(escape);
  assert.equal(ui.state().mutations.entries[decisionTargetKey(a.key)]?.state, "uncertain");
  const second = await ui.failAnswer(b);
  assert.equal(ui.receipt(), second.prefix + retryHere);
  ui.send("\r");
  assert.deepEqual(ui.posts(), [first.post, second.post, second.post]);
  await waitForCondition(() => !ui.state().mutations.entries[decisionTargetKey(b.key)]);
  ui.paint();
  assert.equal(ui.receipt(), first.prefix + retryHere);
  ui.send(escape);
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
});

test("escape returns from a deep view before it discards a request that left the queue", async t => {
  const ui = await openWorkbench(t, [a], { failFirstPost: true });
  const { prefix, post } = await ui.failAnswer(a);
  ui.send("o");
  await ui.update();
  ui.paint();
  assert.equal(ui.state().navigationStack.at(-1)?.kind, "deep");
  assert.equal(ui.receipt(), prefix + leftElsewhere);
  ui.send(escape);
  assert.deepEqual(ui.state().navigationStack, [{ kind: "workspace", workspace: "decisions" }]);
  assert.equal(ui.state().mutations.entries[decisionTargetKey(a.key)]?.state, "uncertain");
  assert.equal(ui.receipt(), prefix + leftHere);
  ui.send("\r");
  ui.send("\x18");
  assert.equal(ui.receipt(), prefix + leftHere);
  const before = ui.requests.length;
  ui.send(escape);
  assert.equal(ui.requests.length, before);
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
  assert.deepEqual(ui.posts(), [post]);
});

test("escape discards only the displayed request when two requests leave the queue", async t => {
  const third = decision("c", 4, "Send the report?");
  const ui = await openWorkbench(t, [a, b, third], { failFirstPost: true });
  const first = await ui.failAnswer(a);
  ui.send("j");
  const second = await ui.failAnswer(b);
  ui.send("j");
  const active = await ui.failAnswer(third);
  await ui.update(third);
  ui.paint();
  assert.equal(ui.receipt(), active.prefix + retryHere);
  ui.send(escape);
  assert.deepEqual(Object.keys(ui.state().mutations.entries), [decisionTargetKey(a.key), decisionTargetKey(b.key)]);
  ui.send(boardKey);
  assert.equal(ui.receipt(), first.prefix + leftElsewhere);
  ui.send(escape);
  ui.send(decisionsKey);
  assert.equal(ui.receipt(), first.prefix + leftHere);
  ui.send(escape);
  assert.deepEqual(Object.keys(ui.state().mutations.entries), [decisionTargetKey(b.key)]);
  assert.equal(ui.receipt(), second.prefix + leftHere);
  ui.send(escape);
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.ok(!ui.receipt().includes("Delivery unconfirmed"));
  assert.deepEqual(ui.posts(), [first.post, second.post, active.post]);
});

test("escape handles confirmation and editing before discarding a missing request", async t => {
  const ui = await openWorkbench(t, [a], { failFirstPost: true });
  const { prefix, post } = await ui.failAnswer(a);
  await ui.update(makeDestructiveDecision());
  ui.paint();
  ui.send("A");
  assert.ok(ui.state().decisions.destructiveConfirm);
  assert.equal(ui.receipt(), prefix + leftElsewhere);
  ui.send(escape);
  assert.equal(ui.state().decisions.destructiveConfirm, null);
  assert.equal(ui.receipt(), prefix + leftHere);
  ui.send("?");
  assert.equal(ui.receipt(), prefix + leftElsewhere);
  ui.send(escape);
  assert.equal(ui.receipt(), prefix + leftHere);
  for (const [input, kind] of [["/", "slash"], [" @", "mention"]] as const) {
    ui.send(input);
    assert.equal(ui.state().overlays.at(-1)?.kind, kind);
    ui.send(escape);
    assert.deepEqual(ui.state().overlays, []);
    assert.equal(ui.receipt(), prefix + leftElsewhere);
  }
  ui.send(escape);
  assert.equal(ui.state().focus, "navigation");
  assert.equal(ui.receipt(), prefix + leftHere);
  ui.send("2");
  ui.send(escape);
  assert.deepEqual(ui.state().decisions.selectedAnswers, ["1"]);
  assert.ok(ui.screen().includes("/ @"));
  assert.deepEqual(ui.state().mutations.entries, {});
  assert.deepEqual(ui.posts(), [post]);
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

const requestRows = (count: number) => Array.from({ length: count }, (_, index) => `row-${index + 1};`);

test("a request card shows every row of the request when the terminal has room", async t => {
  const rows = requestRows(8);
  const request = sessionPrompt("Would you like to run the following command?", "r1", rows.join("\n"));
  for (const workspace of ["decisions", "board"] as const) {
    const ui = await openWorkbench(t, [request], { workspace });
    if (workspace === "board") ui.send("a");
    ui.paint();
    for (const row of rows) assert.ok(ui.screen().includes(row), `${workspace} shows ${row}`);
    assert.ok(!ui.screen().includes("more lines"));
  }
});

test("a request card counts the rows it leaves out and opens the terminal in one key", async t => {
  const rows = requestRows(60);
  const request = sessionPrompt("Would you like to run the following command?", "r1", rows.join("\n"));
  for (const workspace of ["decisions", "board"] as const) {
    const opened: string[] = [];
    const ui = await openWorkbench(t, [request], { workspace, onPtyHandoff: async ({ sessionId }) => { opened.push(sessionId); } });
    if (workspace === "board") ui.send("a");
    ui.paint();
    const shown = rows.filter(row => ui.screen().includes(row)).length;
    assert.ok(ui.screen().includes(`▲ ${rows.length - shown} more lines · [t] Read all in the terminal`), workspace);
    assert.ok(ui.screen().includes("[1] ○ Yes") && ui.screen().includes("[2] ○ No"), `${workspace} keeps both choices`);
    ui.send("t");
    await waitForCondition(() => opened.length === 1);
    assert.deepEqual(opened, [request.origin.id]);
  }
});

test("a request card that has no room for the choices takes no answer", async t => {
  const request = sessionPrompt("Would you like to run the following command?", "r1", requestRows(60).join("\n"));
  for (const workspace of ["decisions", "board"] as const) {
    const taken: boolean[] = [];
    for (let rows = 11; rows <= 35; rows += 1) {
      const ui = await openWorkbench(t, [request], { workspace });
      ui.resize(120, rows);
      if (workspace === "board") ui.send("a");
      ui.paint();
      const complete = ["[1] ○ Yes", "[2] ○ No", "more lines · [t]"].every(text => ui.screen().includes(text));
      ui.send("2");
      const selected = ui.state().decisions.selectedAnswers.length > 0;
      assert.equal(selected, complete, `${workspace} at ${rows} rows`);
      taken.push(selected);
    }
    assert.deepEqual([taken[0], taken.at(-1)], [false, true], workspace);
  }
});

test("the terminal key opens the session of the displayed request", async t => {
  const first = sessionPrompt("First request?", "r1", "one");
  const second: QueueDecision = { ...sessionPrompt("Second request?", "r2", "two"), key: "session:other:prompt:7", origin: { id: "other", title: "Other", projectId: "repo" }, answerPath: "/sessions/other/answer" } as QueueDecision;
  const opened: string[] = [];
  const ui = await openWorkbench(t, [first, second], { workspace: "board", onPtyHandoff: async ({ sessionId }) => { opened.push(sessionId); } });
  ui.send("a");
  ui.paint();
  assert.ok(ui.screen().includes("First request?"));
  ui.send("j");
  ui.send("t");
  await waitForCondition(() => opened.length === 1);
  assert.deepEqual(opened, ["worker"]);
  const mixed = await openWorkbench(t, [a, second], { workspace: "board", onPtyHandoff: async ({ sessionId }) => { opened.push(sessionId); } });
  mixed.send("a");
  mixed.paint();
  mixed.send("j");
  mixed.send("t");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(opened, ["worker"], "a team or mission card opens no session");
  const reasons: string[] = [];
  const native = await openWorkbench(t, [{ ...first, terminalOnly: true } as QueueDecision], { workspace: "board", onPtyHandoff: async ({ sessionId, reason }) => { reasons.push(`${sessionId} ${reason}`); } });
  native.send("a");
  native.paint();
  native.send("t");
  await waitForCondition(() => reasons.length === 1);
  assert.deepEqual(reasons, ["worker terminal-only"]);
});

test("a changed receipt keeps the owner's text and says nothing was selected", async t => {
  const request = sessionPrompt("Would you like to run the following command?", "r1", "$ npm test");
  const ui = await openWorkbench(t, [request], { reply: { state: "delivered", result: "changed", seq: 3 } });
  ui.send("cUse the staging host\r");
  await waitForCondition(() => ui.state().statusMessage?.includes("Nothing was selected") === true);
  ui.paint();
  assert.ok(ui.screen().includes("Use the staging host"));
  assert.deepEqual(ui.state().decisions.decisions.map(item => item.key), [request.key]);
  assert.deepEqual(ui.state().mutations.entries, {});
});

test("a still-open receipt keeps the request and the owner's text and says the request is open", async t => {
  const request = sessionPrompt("Would you like to run the following command?", "r1", "$ npm test");
  const ui = await openWorkbench(t, [request], { reply: { state: "delivered", result: "still-open", seq: 3 } });
  ui.send("cUse the staging host\r");
  await waitForCondition(() => ui.state().statusMessage === "The request is still open. Check the terminal.");
  ui.paint();
  assert.ok(ui.screen().includes("Use the staging host"));
  assert.deepEqual(ui.state().decisions.decisions.map(item => item.key), [request.key]);
  assert.deepEqual(ui.state().mutations.entries, {});
});

test("an uncertain receipt keeps the owner's text and does not claim delivery", async t => {
  const request = sessionPrompt("Would you like to run the following command?", "r1", "$ npm test");
  const ui = await openWorkbench(t, [request], { reply: { state: "uncertain", result: "closed", seq: 3 } });
  ui.send("cUse the staging host\r");
  await waitForCondition(() => ui.state().mutations.entries[decisionTargetKey(request.key)]?.state === "uncertain");
  ui.paint();
  assert.ok(ui.screen().includes("Use the staging host"));
  assert.ok(!ui.screen().includes("Answer submitted."));
});
