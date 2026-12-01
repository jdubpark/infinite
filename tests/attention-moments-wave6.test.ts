import test from "node:test";
import assert from "node:assert/strict";
import { deriveMoments, type Moment } from "../packages/attention/src/moments.js";
import type { PromptSource, SignalData, SignalEvent, SignalSource } from "../packages/attention/src/types.js";

const refBasename = (p: string) => p.split("/").filter(Boolean).at(-1) ?? p;
const refS = (v: unknown) => (typeof v === "string" ? v : "");

function referenceEditExpansion(tool: string, input: Record<string, unknown>) {
  if (tool === "Edit") return { label: "Edit", text: `- ${refS(input.old_string)}\n+ ${refS(input.new_string)}` };
  if (tool === "Write") return { label: "Write", text: `wrote ${refS(input.content).length} chars` };
  return { label: tool, text: JSON.stringify(input, null, 2) };
}

function referenceDeriveMoments(events: SignalEvent[]): Moment[] {
  const out: Moment[] = [];
  const openTools = new Map<string, Moment>();
  const openByName = new Map<string, Moment>();
  let quiet: { reads: number; searches: number; other: number; moment?: Moment } = { reads: 0, searches: 0, other: 0 };
  let lastEdit: Moment | undefined;
  const prompts = new Map<number, Moment>();

  const flushQuiet = () => { quiet = { reads: 0, searches: 0, other: 0 }; };
  const quietTitle = () => {
    const parts: string[] = [];
    if (quiet.reads) parts.push(`Read ${quiet.reads} file${quiet.reads === 1 ? "" : "s"}`);
    if (quiet.searches) parts.push(`searched ${quiet.searches} time${quiet.searches === 1 ? "" : "s"}`);
    if (quiet.other) parts.push(`${quiet.other} other tool call${quiet.other === 1 ? "" : "s"}`);
    return parts.join(", ");
  };

  for (const e of events) {
    const d = e.data;
    const id = String(e.seq);
    switch (d.kind) {
      case "turn-start":
        flushQuiet(); lastEdit = undefined;
        out.push({ id, at: e.at, kind: "turn", title: d.automatic ? "Continued after the answer" : d.prompt ?? "New turn", source: d.source, expanded: d.prompt ? [{ label: d.automatic ? "Provider's own prompt" : "Request", text: d.prompt }] : [] });
        break;
      case "turn-end":
        flushQuiet(); lastEdit = undefined;
        out.push({ id, at: e.at, kind: "turn", title: d.failed ? "Turn failed" : d.message?.split("\n").find((l) => l.trim())?.trim() ?? "Finished a turn", source: d.source, status: d.failed ? "failed" : undefined, expanded: d.message ? [{ label: "Message", text: d.message }] : [] });
        break;
      case "tool-start": {
        if (d.quiet) {
          if (d.tool === "Read") quiet.reads++; else if (d.tool === "Grep" || d.tool === "Glob" || d.tool === "WebSearch") quiet.searches++; else quiet.other++;
          if (!quiet.moment) { quiet.moment = { id, at: e.at, kind: "quiet", title: "", source: d.source, expanded: [] }; out.push(quiet.moment); }
          quiet.moment.title = quietTitle();
          break;
        }
        const path = refS(d.input.file_path) || refS(d.input.notebook_path);
        const isEdit = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(d.tool) && path !== "";
        if (!isEdit) lastEdit = undefined;
        if (isEdit && lastEdit && lastEdit.detail === path) {
          lastEdit.count = (lastEdit.count ?? 1) + 1;
          lastEdit.expanded.push(referenceEditExpansion(d.tool, d.input));
          openTools.set(d.toolUseId ?? id, lastEdit);
          break;
        }
        const m: Moment = isEdit
          ? { id, at: e.at, kind: "edit", title: refBasename(path) || d.tool, detail: path, status: "running", count: 1, source: d.source, expanded: [referenceEditExpansion(d.tool, d.input)] }
          : { id, at: e.at, kind: "command", title: d.tool === "Bash" || d.tool === "PowerShell" ? refS(d.input.command).split("\n")[0].slice(0, 200) : d.tool === "AskUserQuestion" ? "Asked a question" : d.tool, destructive: d.destructive?.pattern, status: "running", source: d.source, expanded: [{ label: "Input", text: JSON.stringify(d.input, null, 2) }] };
        if (isEdit) lastEdit = m;
        out.push(m);
        openTools.set(d.toolUseId ?? id, m);
        openByName.set(d.tool, m);
        break;
      }
      case "tool-end": {
        const m = (d.toolUseId && openTools.get(d.toolUseId)) || openByName.get(d.tool);
        if (!m) break;
        m.status = d.ok ? "ok" : "failed";
        const bits = [d.summary, d.durationMs !== undefined ? `${(d.durationMs / 1000).toFixed(1)}s` : undefined, d.error].filter(Boolean);
        if (m.kind === "command" && bits.length) m.detail = bits.join(" · ");
        if (d.files?.length) m.expanded.push({ label: "Changed files", text: d.files.join("\n") });
        if (d.error) m.expanded.push({ label: "Error", text: d.error });
        const at = out.lastIndexOf(m);
        if (at !== -1 && at !== out.length - 1) { out.splice(at, 1); out.push(m); }
        if (d.toolUseId) openTools.delete(d.toolUseId);
        openByName.delete(d.tool);
        break;
      }
      case "prompt-open": {
        const m: Moment = { id, at: e.at, kind: "decision", title: d.prompt.title, detail: "Waiting", destructive: d.prompt.destructive?.pattern, source: d.source, expanded: d.prompt.detail ? [{ label: "Detail", text: d.prompt.detail }] : [] };
        prompts.set(e.seq, m);
        out.push(m);
        break;
      }
      case "answer": {
        const m = prompts.get(d.promptId);
        if (m) m.detail = `${d.option?.label ?? (d.text ? "Replied with text" : "Answered")} · answered through Infinite${d.result === "closed" ? "" : ` (${d.result})`}`;
        break;
      }
      case "prompt-closed": {
        const m = prompts.get(d.promptId);
        if (m && (m.detail === "Waiting" || !m.detail)) m.detail = d.reason === "vanished" ? `${d.label ?? "Answered"} elsewhere` : d.reason === "superseded" ? "Replaced by another prompt" : d.label ?? "Resolved";
        break;
      }
      case "error":
        out.push({ id, at: e.at, kind: "notice", title: d.message.split("\n")[0].slice(0, 200), status: "failed", source: d.source, expanded: [{ label: "Error", text: d.message }] });
        break;
      case "notice":
        if (d.type === "prompt-merged" && d.promptId !== undefined) {
          const m = prompts.get(d.promptId);
          if (m) {
            if (d.title) m.title = d.title;
            m.expanded = d.detail ? [{ label: "Detail", text: d.detail }] : [];
          }
          break;
        }
        if (d.type === "session_end" || d.type === "auth_success" || d.type === "permission_denied")
          out.push({ id, at: e.at, kind: "notice", title: d.title ?? d.type.replace(/_/g, " "), detail: d.message, source: d.source, expanded: [] });
        break;
      default: break;
    }
  }
  return out.reverse();
}

function makeEvent(seq: number, data: Partial<SignalData> & { kind: SignalData["kind"] }): SignalEvent {
  return {
    seq,
    at: `2026-12-01T00:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    type: "signal",
    data: { source: "hook", provider: "claude", ...data } as SignalData,
  };
}

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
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
  const expected = referenceDeriveMoments(events);
  assert.deepEqual(actual, expected);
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
  const actual = deriveMoments(events);
  const expected = referenceDeriveMoments(events);
  assert.deepEqual(actual, expected);
  assert.deepEqual(
    actual.map((m) => m.title),
    ["Turn failed", "Finished a turn", "Finished a turn", "Finished a turn", "First line"],
  );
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
  const expected = referenceDeriveMoments(events);
  assert.deepEqual(actual, expected);
  assert.equal(actual[5]!.title, "echo one");
  assert.equal(actual[4]!.title, "x".repeat(200));
  assert.equal(actual[3]!.title, "Write-Host hi\r");
  assert.equal(actual[2]!.title, "first error line");
  assert.equal(actual[1]!.title, "x".repeat(200));
  assert.equal(actual[0]!.title, "");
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
  const expected = referenceDeriveMoments(events);
  assert.deepEqual(actual, expected);
  assert.deepEqual(
    actual.map((m) => `${m.kind}:${m.id}:${m.status ?? "none"}`),
    ["command:3:ok", "edit:1:failed", "turn:5:none"],
  );
  assert.equal(actual[1]!.count, 2);
});

test("100-case seeded differential test matches referenceDeriveMoments", () => {
  const sources: SignalSource[] = ["hook", "osc", "screen", "host", "protocol"];
  const promptSources: PromptSource[] = ["hook", "osc", "screen", "protocol"];
  const paths = ["", "/", "///", "/a/b/c.ts", "/a/b///", "bare.ts", "/workspace/src/main.ts"];
  const commands = ["ls -la", "echo a\necho b", "cmd\r\nnext", "z".repeat(240) + "\nrest", ""];
  const messages = [undefined, "", "  \n\t\r\n ", "\r\n\n  Done!  \nMore details", "Single line"];
  const editTools = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
  const quietTools = ["Read", "Grep", "Glob", "WebSearch", "ListDir"];
  const loudTools = ["Bash", "PowerShell", "AskUserQuestion", "CustomTool"];

  for (let seed = 1; seed <= 100; seed++) {
    const rng = createRng(seed * 7919 + 17);
    const len = 10 + Math.floor(rng() * 50);
    const events: SignalEvent[] = [];
    const activeTools: { tool: string; toolUseId?: string }[] = [];
    const promptIds: number[] = [];

    for (let seq = 1; seq <= len; seq++) {
      const source = pick(rng, sources);
      const roll = rng();

      if (roll < 0.08) {
        events.push(makeEvent(seq, {
          kind: "turn-start",
          source,
          automatic: rng() < 0.35 ? true : undefined,
          prompt: rng() < 0.75 ? `prompt ${seq}` : undefined,
        }));
      } else if (roll < 0.16) {
        events.push(makeEvent(seq, {
          kind: "turn-end",
          source,
          failed: rng() < 0.25 ? true : undefined,
          message: pick(rng, messages),
        }));
      } else if (roll < 0.28) {
        events.push(makeEvent(seq, {
          kind: "tool-start",
          source,
          tool: pick(rng, quietTools),
          input: { file_path: "/workspace/q.ts" },
          quiet: true,
        }));
      } else if (roll < 0.44) {
        const tool = pick(rng, editTools);
        const path = pick(rng, paths);
        const toolUseId = rng() < 0.7 ? `tu-${seq}` : undefined;
        const useNotebook = tool === "NotebookEdit" && rng() < 0.5;
        const input: Record<string, unknown> = useNotebook
          ? { notebook_path: path }
          : { file_path: path, old_string: `o${seq}`, new_string: `n${seq}`, content: "abc" };
        events.push(makeEvent(seq, { kind: "tool-start", source, tool, toolUseId, input, quiet: false }));
        activeTools.push({ tool, toolUseId });
      } else if (roll < 0.56) {
        const tool = pick(rng, loudTools);
        const toolUseId = rng() < 0.7 ? `tu-${seq}` : undefined;
        const input = tool === "Bash" || tool === "PowerShell" ? { command: pick(rng, commands) } : { arg: seq };
        events.push(makeEvent(seq, {
          kind: "tool-start",
          source,
          tool,
          toolUseId,
          input,
          quiet: false,
          destructive: rng() < 0.2 ? { pattern: "danger" } : undefined,
        }));
        activeTools.push({ tool, toolUseId });
      } else if (roll < 0.72) {
        if (activeTools.length > 0 && rng() < 0.85) {
          const idx = Math.floor(rng() * activeTools.length);
          const picked = activeTools[idx]!;
          if (rng() < 0.7) activeTools.splice(idx, 1);
          events.push(makeEvent(seq, {
            kind: "tool-end",
            source,
            tool: picked.tool,
            toolUseId: rng() < 0.8 ? picked.toolUseId : undefined,
            ok: rng() < 0.75,
            durationMs: rng() < 0.5 ? Math.floor(rng() * 5000) : undefined,
            summary: rng() < 0.5 ? `sum-${seq}` : undefined,
            files: rng() < 0.3 ? ["/workspace/a.ts", "/workspace/b.ts"] : undefined,
            error: rng() < 0.25 ? `err-${seq}` : undefined,
          }));
        } else {
          events.push(makeEvent(seq, {
            kind: "tool-end",
            source,
            tool: "UnknownTool",
            toolUseId: `missing-${seq}`,
            ok: false,
            error: "stray",
          }));
        }
      } else if (roll < 0.8) {
        events.push(makeEvent(seq, {
          kind: "prompt-open",
          source,
          prompt: {
            id: seq,
            kind: "permission",
            title: `Prompt ${seq}`,
            detail: rng() < 0.6 ? `Detail ${seq}` : undefined,
            options: [{ index: 0, label: "Allow", role: "accept" }],
            acceptsText: false,
            source: pick(rng, promptSources),
            destructive: rng() < 0.2 ? { pattern: "rm" } : undefined,
          },
        }));
        promptIds.push(seq);
      } else if (roll < 0.86 && promptIds.length > 0) {
        const promptId = rng() < 0.85 ? pick(rng, promptIds) : seq + 999;
        events.push(makeEvent(seq, {
          kind: "answer",
          source,
          promptId,
          requestId: `req-${seq}`,
          option: rng() < 0.5 ? { index: 0, label: "Allow" } : undefined,
          text: rng() < 0.5,
          result: pick(rng, ["closed", "still-open", "changed", "refused"] as const),
        }));
      } else if (roll < 0.91 && promptIds.length > 0) {
        const promptId = rng() < 0.85 ? pick(rng, promptIds) : seq + 999;
        events.push(makeEvent(seq, {
          kind: "prompt-closed",
          source,
          promptId,
          reason: pick(rng, ["answered-here", "resolved", "vanished", "superseded"] as const),
          label: rng() < 0.5 ? "Yes" : undefined,
        }));
      } else if (roll < 0.95) {
        events.push(makeEvent(seq, {
          kind: "error",
          source,
          where: pick(rng, ["provider", "hooks", "host"] as const),
          message: pick(rng, [
            "simple error",
            "line 1\nline 2",
            "e".repeat(250) + "\nmore",
            "",
          ]),
        }));
      } else {
        const type = pick(rng, ["prompt-merged", "session_end", "auth_success", "permission_denied", "other_notice"]);
        const promptId = promptIds.length > 0 && rng() < 0.8 ? pick(rng, promptIds) : seq + 500;
        events.push(makeEvent(seq, {
          kind: "notice",
          source,
          type,
          promptId: type === "prompt-merged" ? promptId : undefined,
          title: rng() < 0.6 ? `Notice ${seq}` : undefined,
          detail: rng() < 0.5 ? `Merged detail ${seq}` : undefined,
          message: rng() < 0.5 ? `Notice message ${seq}` : undefined,
        }));
      }
    }

    assert.deepEqual(deriveMoments(events), referenceDeriveMoments(events), `seed ${seed} mismatch`);
  }
});
