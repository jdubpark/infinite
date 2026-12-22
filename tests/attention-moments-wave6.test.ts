import test from "node:test";
import assert from "node:assert/strict";
import { deriveMoments } from "../packages/attention/src/moments.js";
import type { SignalData, SignalEvent } from "../packages/attention/src/types.js";

function makeEvent(seq: number, data: Partial<SignalData> & { kind: SignalData["kind"] }): SignalEvent {
  return {
    seq,
    at: `2026-12-01T00:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    type: "signal",
    data: { source: "hook", provider: "claude", ...data } as SignalData,
  };
}

test("basename edge cases on Edit and command fallback", () => {
  const events: SignalEvent[] = [
    makeEvent(1, { kind: "tool-start", tool: "Edit", toolUseId: "e0", input: { file_path: "" }, quiet: false }),
    makeEvent(2, { kind: "tool-start", tool: "Edit", toolUseId: "e1", input: { file_path: "/" }, quiet: false }),
    makeEvent(3, { kind: "tool-start", tool: "Edit", toolUseId: "e2", input: { file_path: "///" }, quiet: false }),
    makeEvent(4, { kind: "tool-start", tool: "Edit", toolUseId: "e3", input: { file_path: "/a/b/c.ts" }, quiet: false }),
    makeEvent(5, { kind: "tool-start", tool: "Edit", toolUseId: "e4", input: { file_path: "/a/b///" }, quiet: false }),
    makeEvent(6, { kind: "tool-start", tool: "Edit", toolUseId: "e5", input: { file_path: "bare.ts" }, quiet: false }),
  ];
  const actual = deriveMoments(events);
  assert.deepEqual(
    actual.map((m) => `${m.kind}:${m.title}`),
    ["edit:bare.ts", "edit:b", "edit:c.ts", "edit:///", "edit:/", "command:Edit"],
  );
});

test("multi-line turn-end messages with leading blank and CRLF lines", () => {
  const events: SignalEvent[] = [
    makeEvent(1, { kind: "turn-end", message: "\r\n   \r\n\t\n  First line  \r\nSecond line\n" }),
    makeEvent(2, { kind: "turn-end", message: "  \r\n \t \n  " }),
    makeEvent(3, { kind: "turn-end", message: "" }),
    makeEvent(4, { kind: "turn-end" }),
    makeEvent(5, { kind: "turn-end", message: "\n\nIgnored\n", failed: true }),
  ];
  const message = (text: string) => [{ label: "Message", text }];
  assert.deepEqual(deriveMoments(events).map((m) => [m.title, m.status, m.expanded]), [
    ["Turn failed", "failed", message("\n\nIgnored\n")],
    ["Finished a turn", undefined, []],
    ["Finished a turn", undefined, []],
    ["Finished a turn", undefined, message("  \r\n \t \n  ")],
    ["First line", undefined, message("\r\n   \r\n\t\n  First line  \r\nSecond line\n")],
  ]);
});

test("multi-line Bash commands and error messages truncate on first line at 200 chars", () => {
  const longFirst = "x".repeat(250);
  const events: SignalEvent[] = [
    makeEvent(1, { kind: "tool-start", tool: "Bash", toolUseId: "b1", input: { command: "echo one\necho two\n" + "y".repeat(300) }, quiet: false }),
    makeEvent(2, { kind: "tool-start", tool: "Bash", toolUseId: "b2", input: { command: `${longFirst}\nsecond line` }, quiet: false }),
    makeEvent(3, { kind: "tool-start", tool: "PowerShell", toolUseId: "p1", input: { command: "Write-Host hi\r\nWrite-Host bye" }, quiet: false }),
    makeEvent(4, { kind: "error", where: "provider", message: "first error line\nsecond error line" }),
    makeEvent(5, { kind: "error", where: "host", message: `${longFirst}\ntrailing` }),
    makeEvent(6, { kind: "error", where: "hooks", message: "" }),
  ];
  const actual = deriveMoments(events);
  assert.equal(actual[5]!.title, "echo one");
  assert.equal(actual[4]!.title, "x".repeat(200));
  assert.equal(actual[3]!.title, "Write-Host hi\r");
  assert.equal(actual[2]!.title, "first error line");
  assert.equal(actual[1]!.title, "x".repeat(200));
  assert.equal(actual[0]!.title, "");
  assert.deepEqual(actual.slice(0, 3).map((m) => [m.status, m.expanded]), [
    ["failed", [{ label: "Error", text: "" }]],
    ["failed", [{ label: "Error", text: `${longFirst}\ntrailing` }]],
    ["failed", [{ label: "Error", text: "first error line\nsecond error line" }]],
  ]);
});

test("coalesced Edit moments with multiple interleaved tool-end events", () => {
  const events: SignalEvent[] = [
    makeEvent(1, { kind: "tool-start", tool: "Edit", toolUseId: "e1", input: { file_path: "/workspace/app.ts", old_string: "a", new_string: "b" }, quiet: false }),
    makeEvent(2, { kind: "tool-start", tool: "Edit", toolUseId: "e2", input: { file_path: "/workspace/app.ts", old_string: "b", new_string: "c" }, quiet: false }),
    makeEvent(3, { kind: "tool-start", tool: "Bash", toolUseId: "b1", input: { command: "npm test" }, quiet: false }),
    makeEvent(4, { kind: "tool-end", tool: "Edit", toolUseId: "e1", ok: true, files: ["/workspace/app.ts"] }),
    makeEvent(5, { kind: "turn-start", prompt: "follow up" }),
    makeEvent(6, { kind: "tool-end", tool: "Edit", toolUseId: "e2", ok: false, error: "conflict" }),
    makeEvent(7, { kind: "tool-end", tool: "Bash", toolUseId: "b1", ok: true, durationMs: 1200, summary: "ok" }),
  ];
  const actual = deriveMoments(events);
  assert.deepEqual(
    actual.map((m) => `${m.kind}:${m.id}:${m.status ?? "none"}`),
    ["command:3:ok", "edit:1:failed", "turn:5:none"],
  );
  assert.equal(actual[0]!.detail, "ok · 1.2s");
  assert.equal(actual[1]!.count, 2);
  assert.deepEqual(actual[1]!.expanded, [
    { label: "Edit", text: "- a\n+ b" },
    { label: "Edit", text: "- b\n+ c" },
    { label: "Changed files", text: "/workspace/app.ts" },
    { label: "Error", text: "conflict" },
  ]);
});

test("a decision row says how its prompt ended", () => {
  const closed = (reason: string, label?: string) => ({ kind: "prompt-closed", promptId: 1, reason, label }) as Parameters<typeof makeEvent>[1];
  const answered = (result: string, text: boolean) => ({ kind: "answer", promptId: 1, requestId: "r", text, result }) as Parameters<typeof makeEvent>[1];
  for (const [ending, detail] of [
    [closed("vanished"), "Answered elsewhere"],
    [closed("vanished", "Yes"), "Yes elsewhere"],
    [closed("superseded"), "Replaced by another prompt"],
    [closed("resolved"), "Resolved"],
    [closed("resolved", "Yes"), "Yes"],
    [answered("refused", true), "Replied with text · answered through Infinite (refused)"],
    [answered("still-open", false), "Answered · answered through Infinite (still-open)"],
    [{ ...closed("vanished"), promptId: 9 }, "Waiting"],
  ] as const) {
    const [moment] = deriveMoments([
      makeEvent(1, { kind: "prompt-open", prompt: { id: 1, kind: "permission", title: "Proceed?", options: [], acceptsText: false, source: "hook", destructive: { pattern: "rm" } } }),
      makeEvent(2, ending as Parameters<typeof makeEvent>[1]),
    ]);
    assert.deepEqual([moment!.title, moment!.detail, moment!.destructive, moment!.expanded], ["Proceed?", detail, "rm", []]);
  }
});

test("only the session end, sign-in and denied-permission notices get a row", () => {
  const moments = deriveMoments([
    makeEvent(1, { kind: "notice", type: "session_end" }),
    makeEvent(2, { kind: "notice", type: "auth_success", title: "Signed in", message: "Account ready" }),
    makeEvent(3, { kind: "notice", type: "permission_denied", message: "Bash was denied" }),
    makeEvent(4, { kind: "notice", type: "other_notice", title: "Ignored" }),
  ]);
  assert.deepEqual(moments.map(m => [m.kind, m.title, m.detail]), [
    ["notice", "permission denied", "Bash was denied"],
    ["notice", "Signed in", "Account ready"],
    ["notice", "session end", undefined],
  ]);
});

test("tools are described by kind, and an end without an id closes the newest open tool of its name", () => {
  const start = (seq: number, tool: string, input: Record<string, unknown>, quiet = false) => makeEvent(seq, { kind: "tool-start", tool, input, quiet });
  const moments = deriveMoments([
    makeEvent(1, { kind: "turn-start" }),
    start(2, "Read", {}, true), start(3, "Read", {}, true), start(4, "WebSearch", {}, true), start(5, "Glob", {}, true), start(6, "ListDir", {}, true), start(7, "ListDir", {}, true),
    start(8, "Write", { file_path: "/w/new.ts", content: "abc" }),
    start(9, "NotebookEdit", { notebook_path: "/w/book.ipynb" }),
    start(10, "MultiEdit", { file_path: "/w/multi.ts" }),
    start(11, "AskUserQuestion", { arg: 1 }),
    start(12, "Bash", { command: "first" }), start(13, "Bash", { command: "second" }),
    makeEvent(14, { kind: "tool-end", tool: "Bash", ok: false, summary: "1 failed", durationMs: 1500, error: "exit 1" }),
    makeEvent(15, { kind: "tool-end", tool: "UnknownTool", toolUseId: "missing", ok: false, error: "stray" }),
  ]);
  assert.deepEqual(moments.map(m => [m.kind, m.title, m.status, m.expanded.map(item => item.text)]), [
    ["command", "second", "failed", ['{\n  "command": "second"\n}', "exit 1"]],
    ["command", "first", "running", ['{\n  "command": "first"\n}']],
    ["command", "Asked a question", "running", ['{\n  "arg": 1\n}']],
    ["edit", "multi.ts", "running", ['{\n  "file_path": "/w/multi.ts"\n}']],
    ["edit", "book.ipynb", "running", ['{\n  "notebook_path": "/w/book.ipynb"\n}']],
    ["edit", "new.ts", "running", ["wrote 3 chars"]],
    ["quiet", "Read 2 files, searched 2 times, 2 other tool calls", undefined, []],
    ["turn", "New turn", undefined, []],
  ]);
  assert.equal(moments[0]!.detail, "1 failed · 1.5s · exit 1");
});

test("a turn boundary ends the open quiet group and the open edit group", () => {
  const edit = (seq: number) => makeEvent(seq, { kind: "tool-start", tool: "Edit", toolUseId: `e${seq}`, input: { file_path: "/w/a.ts", old_string: "a", new_string: "b" }, quiet: false });
  const list = (seq: number) => makeEvent(seq, { kind: "tool-start", tool: "ListDir", input: {}, quiet: true });
  const moments = deriveMoments([edit(1), list(2), makeEvent(3, { kind: "turn-end" }), list(4), edit(5), makeEvent(6, { kind: "turn-start" }), edit(7), list(8)]);
  assert.deepEqual(moments.map(m => [m.id, m.title, m.count]), [
    ["8", "1 other tool call", undefined],
    ["7", "a.ts", 1],
    ["6", "New turn", undefined],
    ["5", "a.ts", 1],
    ["4", "1 other tool call", undefined],
    ["3", "Finished a turn", undefined],
    ["2", "1 other tool call", undefined],
    ["1", "a.ts", 1],
  ]);
});

test("a decision row shows the prompt's detail until a merge without a title or detail clears it", () => {
  const open = makeEvent(1, { kind: "prompt-open", prompt: { id: 1, kind: "permission", title: "Proceed?", detail: "rm -rf build", options: [], acceptsText: false, source: "hook" } });
  const row = (events: SignalEvent[]) => deriveMoments(events).map(m => [m.title, m.expanded]);
  assert.deepEqual(row([open]), [["Proceed?", [{ label: "Detail", text: "rm -rf build" }]]]);
  assert.deepEqual(row([open, makeEvent(2, { kind: "notice", type: "prompt-merged", promptId: 1 })]), [["Proceed?", []]]);
});

test("every kind of row keeps its event's source", () => {
  const moments = deriveMoments([
    makeEvent(1, { kind: "turn-start", source: "hook" }),
    makeEvent(2, { kind: "tool-start", tool: "Read", input: {}, quiet: true, source: "screen" }),
    makeEvent(3, { kind: "tool-start", tool: "Edit", input: { file_path: "/w/a.ts" }, quiet: false, source: "osc" }),
    makeEvent(4, { kind: "tool-start", tool: "Bash", input: { command: "ls" }, quiet: false, source: "host" }),
    makeEvent(5, { kind: "prompt-open", source: "screen", prompt: { id: 1, kind: "permission", title: "Proceed?", options: [], acceptsText: false, source: "screen" } }),
    makeEvent(6, { kind: "error", where: "host", message: "down", source: "osc" }),
    makeEvent(7, { kind: "notice", type: "session_end", source: "hook" }),
    makeEvent(8, { kind: "turn-end", source: "host" }),
  ]);
  assert.deepEqual(moments.map(m => [m.kind, m.source]), [
    ["turn", "host"], ["notice", "hook"], ["notice", "osc"], ["decision", "screen"], ["command", "host"], ["edit", "osc"], ["quiet", "screen"], ["turn", "hook"],
  ]);
});
