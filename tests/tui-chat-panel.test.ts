import assert from "node:assert/strict";
import test from "node:test";
import { openPanels, SESSION, type Handler } from "./fixtures/tui-panels.js";
import { waitForCondition } from "./fixtures/tui-runtime.js";

const view = { kind: "session", sessionId: SESSION.id, tab: "chat" } as const;
const base = `/sessions/${SESSION.id}/messages?limit=`;
const older = "Earlier messages may exist. They are not loaded here.", newer = "Newer messages are still loading.";
const busy = Object.assign(new Error("Host returned HTTP 503. The host is busy."), { status: 503 });
const pad = (index: number) => String(index).padStart(2, "0");
const rested = () => new Promise(resolve => setTimeout(resolve, 2300));
const say = (id: string, text: string, role = "assistant") => ({ id, role, text });

function session(messages: Handler, seq: number, extra: object = {}): Handler {
  return path => path === `/sessions/${SESSION.id}` ? { ...SESSION, seq, ...extra } : path.startsWith(base) ? messages(path) : undefined;
}

function journal(total: () => number, texts: Record<number, string>, step = Infinity): Handler {
  return path => {
    const query = new URLSearchParams(path.split("?")[1]), after = Number(query.get("after") ?? 0);
    const cursor = Math.min(total(), after + Math.min(step, Number(query.get("limit"))));
    const messages = Object.entries(texts).filter(([seq]) => Number(seq) > after && Number(seq) <= cursor).map(([seq, text]) => say(`reply:${seq}`, text));
    return { messages, cursor: String(cursor), more: cursor < total(), source: "recording" };
  };
}

const chatReads = (ui: Awaited<ReturnType<typeof openPanels>>) => ui.requests.filter(request => request.path.startsWith(base)).map(request => request.path.slice(base.length));

test("a long recording opens at its end and says that earlier messages are missing until it has read them", async t => {
  const ui = await openPanels(t, { view, get: session(journal(() => 2500, { 10: "The first reply", 600: "The middle reply", 2490: "The last reply" }), 2500) });
  await ui.shows("[RECORDING]", older, "The middle reply", "The last reply");
  assert.equal(chatReads(ui)[0], "200&after=1500");
  assert.ok(!ui.screen().includes("The first reply"));
  await ui.shows("The first reply", "The middle reply", "The last reply");
  assert.ok(!ui.screen().includes(older), ui.screen());
});

test("the chat follows new messages at its end and stays where the owner scrolled", async t => {
  let total = 60;
  const texts = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [index + 1, `Reply ${String(index + 1).padStart(3, "0")}`]));
  const ui = await openPanels(t, { view, rows: 24, get: session(journal(() => total, texts), 60) });
  await ui.shows("Reply 060");
  total = 61;
  await ui.shows("Reply 061");
  ui.send("\x1b[27u");
  ui.send("\x1b[5~");
  await waitForCondition(() => !ui.screen().includes("Reply 061"));
  total = 62;
  await ui.shows("62 messages");
  assert.ok(!ui.screen().includes("Reply 062"), ui.screen());
  ui.send("\x1b[F");
  await ui.shows("Reply 062");
});

test("one load reads at most ten pages and says that newer messages are still loading", async t => {
  const ui = await openPanels(t, { view, get: session(journal(() => 10_000, { 3: "An early reply" }, 5), 100) });
  await ui.shows("An early reply", newer);
  assert.equal(chatReads(ui).length, 10);
});

test("one load shares its ten pages between new and earlier messages", async t => {
  const ui = await openPanels(t, { view, get: session(journal(() => 2500, { 10: "The first reply", 2490: "The last reply" }, 120), 2500) });
  await ui.shows("The last reply", older);
  const reads = chatReads(ui);
  assert.equal(reads.length, 10);
  assert.deepEqual([reads[0], reads[8], reads[9]], ["200&after=1500", "200&after=2460", "200&after=500"], "new messages come first");
});

test("an earlier part that needs more than one load is kept, and marked as missing until it is whole", async t => {
  const [slow, fast] = [16, 200].map(step => journal(() => 1200, { 5: "An early reply", 190: "A middle reply", 1190: "The last reply" }, step));
  const ui = await openPanels(t, { view, get: session(path => (Number(new URLSearchParams(path.split("?")[1]).get("after")) < 200 ? slow! : fast!)(path), 1200) });
  await ui.shows("The last reply", older);
  assert.ok(!ui.screen().includes("An early reply"), "a part with a hole in it is not shown");
  await ui.shows("An early reply", "A middle reply", "The last reply");
  assert.ok(!ui.screen().includes(older), ui.screen());
  assert.equal(chatReads(ui).filter(read => read.endsWith("&after=0")).length, 1, "no page is read twice");
});

test("a chat that starts again uses the length that the session has now", async t => {
  let seq = 100, source = "recording";
  const ui = await openPanels(t, {
    view, get: path => path === `/sessions/${SESSION.id}` ? { ...SESSION, seq }
      : path.startsWith(base) ? { messages: [say(`${source}:1`, `A reply from the ${source}`)], cursor: String(seq), more: false, source } : undefined,
  });
  await ui.shows("A reply from the recording");
  seq = 30_000;
  const reads = ui.reads(`/sessions/${SESSION.id}`);
  ui.emit({ topic: "sessions", data: [] });
  await waitForCondition(() => ui.reads(`/sessions/${SESSION.id}`) > reads, 5000);
  await new Promise(resolve => setTimeout(resolve, 100));
  source = "transcript";
  await ui.shows("A reply from the transcript");
  assert.equal(chatReads(ui).filter(read => read.endsWith("&after=0")).length, 1);
  assert.ok(chatReads(ui).includes("200&after=29000"), chatReads(ui).join(" "));
});

for (const [name, key] of [["the terminal is handed over", "\x1b[103;5u"], ["the pager is open", "\x1b[121;5u"]] as const) {
  test(`the chat reads nothing while ${name}, and reads once on return`, async t => {
    let back: (() => void) | undefined;
    const away = () => new Promise<void>(resolve => { back = resolve; });
    const ui = await openPanels(t, { view, onPtyHandoff: away, onOpenPager: away, get: session(journal(() => 5, { 3: "A reply" }), 5) });
    await ui.shows("A reply");
    ui.send(key);
    await waitForCondition(() => back !== undefined);
    const reads = chatReads(ui).length;
    await rested();
    assert.equal(chatReads(ui).length, reads);
    back!();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(chatReads(ui).length, reads + 1);
  });
}

test("a cmux chat starts at its tail, keeps the host's cursor, and reloads when the host refuses it", async t => {
  let rewritten = false;
  const ui = await openPanels(t, {
    view, get: session(path => {
      if (path === `${base}200`) return { messages: [say("a", rewritten ? "The rewritten reply" : "The tail reply")], cursor: rewritten ? "9:0" : "12345:0", more: false };
      if (path !== `${base}200&after=12345%3A0`) return { messages: [], cursor: "9:0", more: false };
      if (rewritten) throw Object.assign(new Error("Transcript changed; reload the conversation"), { status: 400, code: "invalid-cursor" });
      return { messages: [say("b", "The later reply")], cursor: "12345:0", more: false };
    }, 9000, { backend: "cmux" }),
  });
  await ui.shows("[TRANSCRIPT]", older, "The tail reply");
  await ui.shows("The tail reply", "The later reply");
  rewritten = true;
  await ui.shows("The rewritten reply");
  assert.ok(!ui.screen().includes("The later reply"));
});

test("a chat whose source changes is read again and shows no message twice", async t => {
  let source = "recording";
  const ui = await openPanels(t, { view, get: session(() => ({ messages: [say(`${source}:1`, "Fix the parser", "user")], cursor: "5", more: false, source }), 5) });
  await ui.shows("[RECORDING]", "Fix the parser");
  source = "transcript";
  await ui.shows("[TRANSCRIPT]");
  assert.equal(ui.screen().split("Fix the parser").length, 2, ui.screen());
});

test("a chat that cannot be read keeps its messages and never reads as empty", async t => {
  let down = true;
  const ui = await openPanels(t, {
    view, get: session(() => {
      if (down) throw busy;
      return { messages: [{ ...say("tool:1", "npm test", "tool"), toolName: "Bash" }], cursor: "5", more: false, source: "transcript" };
    }, 5),
  });
  await ui.shows("Could not load the chat: Host returned HTTP 503.", "Not loaded.");
  assert.ok(!ui.screen().includes("No chat messages"));
  down = false;
  await ui.shows("● Bash", "Ctrl+O expand");
  down = true;
  await ui.shows("Could not refresh the chat. The last loaded data is shown.", "● Bash");
  assert.ok(!ui.screen().includes("npm test"));
  ui.send("\x1b[111;5u");
  await ui.shows("npm test");
});

test("a tool call is named as a call, and a long one says how many lines are left out", async t => {
  const text = Array.from({ length: 30 }, (_, index) => `step ${pad(index + 1)}`).join("\n");
  const ui = await openPanels(t, { view, rows: 60, get: session(() => ({ messages: [{ ...say("tool:1", text, "tool"), toolName: "Bash" }], cursor: "5", more: false, source: "transcript" }), 5) });
  await ui.shows("Ctrl+O tool calls", "● Bash", "30 lines · Ctrl+O expand");
  ui.send("\x1b[111;5u");
  await ui.shows("step 24", "6 more lines are not shown.");
  assert.ok(!ui.screen().includes("step 25"));
});
