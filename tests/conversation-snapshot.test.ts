import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attention, Prompt } from "@infinite/attention";
import { readTranscript } from "../packages/host/src/cmux/transcripts.js";
import { CommandOutputHub } from "../packages/host/src/command-output-hub.js";
import {
  ConversationSnapshotCache,
  DELTA_MAX_BYTES,
  DELTA_MAX_MESSAGES,
  EVENT_DRAIN_MAX_PAGES,
  MAX_CACHED_SESSIONS,
  MAX_SNAPSHOT_BYTES,
  buildCmuxConversationSnapshot,
  buildConversationSnapshot,
  extractActiveTurn,
  extractPendingRequests,
  parseAfterSequence,
  parseSnapshotLimit,
} from "../packages/host/src/conversation-snapshot.js";
import { loadCmuxConversationMessages } from "../packages/host/src/server-wave-p0.js";
import { ContentError } from "../packages/host/src/session-content.js";
import type { Event, Session, WorkerState } from "../packages/host/src/types.js";
import { Journal, readEvents } from "../packages/host/src/vault.js";

type MakeAttentionInput =
  | {
      state: "idle" | "turn-finished" | "exited" | "unavailable" | "recording-error";
      now?: string;
      since?: string;
    }
  | {
      state: "working";
      now?: string;
      since?: string;
      lastTool?: { tool: string; summary: string; at: string };
    }
  | {
      state: "needs-you";
      now?: string;
      since?: string;
      source?: "hook" | "lifecycle";
      prompt?: Prompt;
      lastTool?: { tool: string; summary: string; at: string };
    };

function makeAttention(input: MakeAttentionInput): Attention {
  const base = {
    since: input.since ?? "2026-12-12T10:00:00.000Z",
    now: input.now ?? "Working on task",
    lastActivityAt: "2026-12-12T10:01:00.000Z",
    hooks: "active" as const,
    hookErrors: 0,
    sawTurnEnd: false,
  };
  if (input.state === "needs-you") {
    if (input.source === "lifecycle" && !input.prompt) {
      return {
        ...base,
        state: "needs-you",
        source: "lifecycle",
        prompt: undefined,
        ...(input.lastTool ? { lastTool: input.lastTool } : {}),
      };
    }
    const prompt: Prompt = input.prompt ?? {
      id: 42,
      kind: "permission",
      title: "Run shell command?",
      options: [
        { index: 0, label: "Allow once", role: "accept" },
        { index: 1, label: "Deny", role: "reject" },
      ],
      acceptsText: false,
      source: "hook",
    };
    return {
      ...base,
      state: "needs-you",
      source: input.source ?? "hook",
      prompt,
      ...(input.lastTool ? { lastTool: input.lastTool } : {}),
    };
  }
  if (input.state === "working") {
    return {
      ...base,
      state: "working",
      source: "hook",
      prompt: undefined,
      ...(input.lastTool ? { lastTool: input.lastTool } : {}),
    };
  }
  return {
    ...base,
    state: input.state,
    source: "hook",
    prompt: undefined,
    lastTool: undefined,
  };
}

test("buildConversationSnapshot drains across >500 raw output journal events without stranding chat messages", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-snapshot-journal-"));
  try {
    const key = randomBytes(32);
    const sessionId = randomUUID();
    const journal = new Journal(dir, key, sessionId);

    const outputNoise = "x".repeat(1200);
    for (let i = 0; i < 200; i += 1) {
      journal.append("output", { text: outputNoise });
    }
    const inputEv = journal.append("input-result", {
      state: "delivered",
      message: "Follow-up instruction",
    });
    for (let i = 0; i < 220; i += 1) {
      journal.append("output", { text: outputNoise });
    }
    const toolEv = journal.append("signal", {
      kind: "tool-start",
      tool: "Bash",
      input: { command: "ls" },
      quiet: false,
    });
    for (let i = 0; i < 180; i += 1) {
      journal.append("output", { text: outputNoise });
    }
    const replyEv = journal.append("signal", {
      kind: "turn-end",
      message: "Completed command after noisy output.",
    });
    journal.append("signal", { kind: "turn-end", message: "   " });
    const msgEv = journal.append("message", {
      id: "m-final",
      role: "assistant",
      text: "Structured transcript note",
      ts: "2026-12-12T10:02:00.000Z",
    });
    for (let i = 0; i < 50; i += 1) {
      journal.append("output", { text: outputNoise });
    }

    const eventsSource = {
      events(id: string, after: number, limit: number, types?: Set<string>) {
        assert.equal(id, sessionId);
        return readEvents(dir, key, sessionId, after, limit, types);
      },
    };
    const session: Pick<Session, "id" | "initialPrompt" | "createdAt" | "runtime"> = {
      id: sessionId,
      initialPrompt: "Initial request",
      createdAt: "2026-12-12T10:00:00.000Z",
      runtime: { id: "rt-1", location: "cloud", transport: "pty" },
    };
    const state: Pick<WorkerState, "seq" | "attention" | "capabilities" | "runtime"> = {
      seq: journal.seq,
      attention: makeAttention({ state: "idle", now: "Waiting" }),
      capabilities: {},
      runtime: { id: "rt-1", location: "cloud", transport: "pty" },
    };

    const snapshot = buildConversationSnapshot(eventsSource, session, state);
    assert.equal(snapshot.mode, "snapshot");
    assert.equal(snapshot.synchronized, true);
    assert.equal(snapshot.source, "recording");
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.runtimeId, "rt-1");
    assert.equal(snapshot.snapshotSequence, journal.seq);
    assert.equal(snapshot.historyCursor, null);
    assert.deepEqual(
      snapshot.messages.map((m) => [m.id, m.role, m.text, m.seq]),
      [
        ["initial", "user", "Initial request", undefined],
        [`input:${inputEv.seq}`, "user", "Follow-up instruction", inputEv.seq],
        [`tool:${toolEv.seq}`, "tool", "Bash", toolEv.seq],
        [`reply:${replyEv.seq}`, "assistant", "Completed command after noisy output.", replyEv.seq],
        [`message:m-final`, "assistant", "Structured transcript note", msgEv.seq],
      ],
    );

    const transcriptSnapshot = buildConversationSnapshot(
      eventsSource,
      session,
      { ...state, capabilities: { transcript: 1 } },
    );
    assert.equal(transcriptSnapshot.source, "transcript");
    assert.deepEqual(
      transcriptSnapshot.messages.map((m) => [m.id, m.role, m.text, m.seq]),
      [["message:m-final", "assistant", "Structured transcript note", msgEv.seq]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildConversationSnapshot returns delta on reconnect within budget", () => {
  const events: Event[] = [];
  for (let i = 1; i <= 10; i += 1) {
    events.push({
      seq: i * 10,
      at: `2026-12-12T10:00:${String(i).padStart(2, "0")}.000Z`,
      type: "message",
      data: { id: `m-${i}`, role: i % 2 === 1 ? "user" : "assistant", text: `msg ${i}` },
    });
  }
  const source = {
    events(_id: string, after: number, limit: number, types?: Set<string>) {
      const filtered = events.filter((e) => e.seq > after && (!types || types.has(e.type)));
      const page = filtered.slice(0, limit);
      const cursor = page.length > 0 ? page[page.length - 1]!.seq : after;
      return { events: page, cursor, more: filtered.length > page.length };
    },
  };
  const session = {
    id: "sess-delta",
    initialPrompt: "Initial prompt",
    createdAt: "2026-12-12T10:00:00.000Z",
    runtime: { id: "rt-delta", location: "cloud" as const, transport: "pty" as const },
  };
  const state = {
    seq: 105,
    attention: makeAttention({
      state: "working",
      lastTool: { tool: "Read", summary: "Read file", at: "2026-12-12T10:00:11.000Z" },
    }),
    capabilities: { transcript: 1 as const },
  };

  const delta = buildConversationSnapshot(source, session, state, { afterSequence: 80 });
  assert.equal(delta.mode, "delta");
  assert.equal(delta.synchronized, true);
  assert.equal(delta.snapshotSequence, 105);
  assert.equal(delta.historyCursor, null);
  assert.equal(delta.available, true);
  assert.equal(delta.activeTurn?.working, true);
  assert.deepEqual(delta.activeTurn?.lastTool, {
    tool: "Read",
    summary: "Read file",
    at: "2026-12-12T10:00:11.000Z",
  });
  assert.deepEqual(
    delta.messages.map((m) => m.seq),
    [90, 100],
  );

  const upToDate = buildConversationSnapshot(source, session, state, { afterSequence: 105 });
  assert.equal(upToDate.mode, "delta");
  assert.equal(upToDate.messages.length, 0);
  assert.equal(upToDate.available, true);
});

test("buildConversationSnapshot falls back to snapshot when delta exceeds count or byte budget or cursor is ahead", () => {
  const makeSequentialSource = (rows: Event[]) => ({
    events(_id: string, after: number, limit: number, types?: Set<string>) {
      const filtered = rows.filter((e) => e.seq > after && (!types || types.has(e.type)));
      const page = filtered.slice(0, limit);
      const cursor = page.length > 0 ? page[page.length - 1]!.seq : after;
      return { events: page, cursor, more: filtered.length > page.length };
    },
  });

  const manyEvents: Event[] = [];
  for (let i = 1; i <= DELTA_MAX_MESSAGES + 5; i += 1) {
    manyEvents.push({
      seq: i + 10,
      at: "2026-12-12T10:00:00.000Z",
      type: "message",
      data: { id: `m-${i}`, role: "assistant", text: `line ${i}` },
    });
  }
  const session = {
    id: "sess-fallback",
    initialPrompt: "Start",
    createdAt: "2026-12-12T09:59:00.000Z",
    runtime: { id: "rt-fb", location: "cloud" as const, transport: "pty" as const },
  };
  const state = {
    seq: manyEvents[manyEvents.length - 1]!.seq,
    attention: makeAttention({ state: "turn-finished" }),
    capabilities: {},
  };

  const exactAtMaxDelta = buildConversationSnapshot(
    makeSequentialSource(manyEvents),
    session,
    state,
    { afterSequence: 15 },
  );
  assert.equal(exactAtMaxDelta.mode, "delta");
  assert.equal(exactAtMaxDelta.messages.length, DELTA_MAX_MESSAGES);

  const overCount = buildConversationSnapshot(
    makeSequentialSource(manyEvents),
    session,
    state,
    { afterSequence: 14, limit: 50 },
  );
  assert.equal(overCount.mode, "snapshot");
  assert.equal(overCount.synchronized, true);
  assert.equal(overCount.messages.length, 50);
  assert.equal(overCount.messages[0]!.seq, manyEvents[manyEvents.length - 50]!.seq);
  assert.equal(overCount.historyCursor, String(manyEvents[manyEvents.length - 50]!.seq - 1));

  const aheadCursor = buildConversationSnapshot(
    makeSequentialSource(manyEvents),
    session,
    state,
    { afterSequence: 999_999, limit: 20 },
  );
  assert.equal(aheadCursor.mode, "snapshot");
  assert.equal(aheadCursor.synchronized, true);
  assert.equal(aheadCursor.messages.length, 20);
  assert.equal(aheadCursor.historyCursor, String(aheadCursor.messages[0]!.seq! - 1));

  const byteHeavyEvents: Event[] = [
    {
      seq: 2,
      at: "2026-12-12T10:00:00.000Z",
      type: "message",
      data: { id: "big-1", role: "assistant", text: "a".repeat(DELTA_MAX_BYTES) },
    },
    {
      seq: 3,
      at: "2026-12-12T10:00:01.000Z",
      type: "message",
      data: { id: "big-2", role: "assistant", text: "b".repeat(1024) },
    },
  ];
  const overBytes = buildConversationSnapshot(
    makeSequentialSource(byteHeavyEvents),
    session,
    { seq: 3, attention: makeAttention({ state: "idle" }), capabilities: { transcript: 1 } },
    { afterSequence: 1, limit: 10 },
  );
  assert.equal(overBytes.mode, "snapshot");
  assert.equal(overBytes.messages.length, 2);
  assert.equal(overBytes.historyCursor, null);

  const initialOnlyTrimmed = buildConversationSnapshot(
    makeSequentialSource([
      {
        seq: 1,
        at: "2026-12-12T10:00:00.000Z",
        type: "message",
        data: { id: "one", role: "assistant", text: "reply 1" },
      },
      {
        seq: 2,
        at: "2026-12-12T10:00:01.000Z",
        type: "message",
        data: { id: "two", role: "assistant", text: "reply 2" },
      },
    ]),
    session,
    { seq: 2, attention: makeAttention({ state: "idle" }), capabilities: {} },
    { limit: 2 },
  );
  assert.equal(initialOnlyTrimmed.messages.length, 2);
  assert.equal(initialOnlyTrimmed.messages[0]!.seq, 1);
  assert.equal(initialOnlyTrimmed.historyCursor, "0");
});

test("buildConversationSnapshot preserves pinned pendingRequests when limit trims early messages", () => {
  const events: Event[] = [];
  for (let i = 1; i <= 40; i += 1) {
    events.push({
      seq: i,
      at: "2026-12-12T10:00:00.000Z",
      type: "message",
      data: { id: `m-${i}`, role: i === 1 ? "tool" : "assistant", text: `turn ${i}` },
    });
  }
  const source = {
    events(_id: string, after: number, limit: number) {
      const page = events.filter((e) => e.seq > after).slice(0, limit);
      return {
        events: page,
        cursor: page.length > 0 ? page[page.length - 1]!.seq : after,
        more: false,
      };
    },
  };
  const prompt: Prompt = {
    id: 77,
    kind: "permission",
    title: "Delete build artifacts?",
    detail: "rm -rf dist",
    options: [
      { index: 0, label: "Allow once", role: "accept" },
      { index: 1, label: "Deny", role: "reject" },
    ],
    acceptsText: true,
    destructive: { pattern: "rm -rf" },
    tool: { name: "Bash", input: { command: "rm -rf dist" } },
    source: "hook",
  };
  const attention = makeAttention({
    state: "needs-you",
    since: "2026-12-12T10:00:01.000Z",
    prompt,
  });

  const snapshot = buildConversationSnapshot(
    source,
    {
      id: "sess-pinned",
      initialPrompt: "clean up",
      createdAt: "2026-12-12T09:59:59.000Z",
      runtime: { id: "rt-p", location: "cloud", transport: "pty" },
    },
    { seq: 40, attention, capabilities: { transcript: 1 } },
    { limit: 5 },
  );

  assert.equal(snapshot.messages.length, 5);
  assert.equal(snapshot.messages[0]!.seq, 36);
  assert.equal(snapshot.historyCursor, "35");
  assert.equal(snapshot.activeTurn?.working, false);
  assert.equal(snapshot.activeTurn?.state, "needs-you");
  assert.deepEqual(snapshot.pendingRequests, [
    {
      promptId: 77,
      kind: "permission",
      title: "Delete build artifacts?",
      detail: "rm -rf dist",
      options: prompt.options,
      acceptsText: true,
      destructive: true,
      tool: "Bash",
      since: "2026-12-12T10:00:01.000Z",
    },
  ]);

  assert.deepEqual(
    extractPendingRequests(makeAttention({ state: "needs-you", source: "lifecycle" })),
    [],
  );
  assert.equal(extractActiveTurn(undefined), null);
});

test("parseAfterSequence, parseSnapshotLimit, and buildCmuxConversationSnapshot contracts", () => {
  assert.equal(parseAfterSequence(undefined), 0);
  assert.equal(parseAfterSequence(null), 0);
  assert.equal(parseAfterSequence("0"), 0);
  assert.equal(parseAfterSequence("42"), 42);

  for (const invalid of ["", "-1", "1.5", "abc", " 10", "99999999999999999"]) {
    assert.throws(
      () => parseAfterSequence(invalid),
      (err: unknown) => err instanceof ContentError && err.status === 400,
    );
  }

  assert.equal(parseSnapshotLimit(undefined), 100);
  assert.equal(parseSnapshotLimit(null, 50), 50);
  assert.equal(parseSnapshotLimit("1"), 1);
  assert.equal(parseSnapshotLimit("200"), 200);

  for (const invalid of ["", "0", "-5", "201", "1.2", "nope"]) {
    assert.throws(
      () => parseSnapshotLimit(invalid),
      (err: unknown) => err instanceof ContentError && err.status === 400,
    );
  }

  const cmuxMessages = [
    { id: "c1", role: "user" as const, text: "Hello cmux", ts: "2026-12-12T10:00:00.000Z" },
    { id: "c2", role: "assistant" as const, text: "Working on it", ts: "2026-12-12T10:00:05.000Z" },
    { id: "c3", role: "tool" as const, toolName: "Read", text: "src/index.ts" },
  ];
  const cmuxSnapshot = buildCmuxConversationSnapshot({
    session: {
      id: "cmux-1",
      runtime: { id: "rt-cmux", location: "local", transport: "cmux" },
    },
    messages: cmuxMessages,
    cursor: "2048",
    more: false,
    state: {
      seq: 3,
      attention: makeAttention({ state: "working" }),
      runtime: { id: "rt-cmux", location: "local", transport: "cmux" },
    },
    afterSequence: 5,
    limit: 2,
    commandOutput: {
      latestFrameSeq: 4,
      bufferedBytes: 120,
      frameCount: 1,
      truncated: false,
      updatedAt: "2026-12-12T10:00:06.000Z",
    },
  });

  assert.equal(cmuxSnapshot.sessionId, "cmux-1");
  assert.equal(cmuxSnapshot.runtimeId, "rt-cmux");
  assert.equal(cmuxSnapshot.mode, "snapshot");
  assert.equal(cmuxSnapshot.synchronized, true);
  assert.equal(cmuxSnapshot.source, "transcript");
  assert.equal(cmuxSnapshot.available, true);
  assert.equal(cmuxSnapshot.snapshotSequence, 2048);
  assert.equal(cmuxSnapshot.historyCursor, "0");
  assert.equal(cmuxSnapshot.commandOutput?.latestFrameSeq, 4);
  assert.deepEqual(cmuxSnapshot.messages, [
    { id: "c2", role: "assistant", text: "Working on it", ts: "2026-12-12T10:00:05.000Z" },
    { id: "c3", role: "tool", toolName: "Read", text: "src/index.ts", ts: "" },
  ]);
});

test("CommandOutputHub coalescing, 16 KiB UTF-8 safe cap, 64 KiB ring eviction, and 500 ms flood marker", async () => {
  const hub = new CommandOutputHub();
  try {
    hub.append("s1", "hello ", 1000);
    hub.append("s1", "world", 1050);
    assert.equal(hub.summary("s1").frameCount, 0);

    hub.append("s1", "!", 1120);
    assert.equal(hub.summary("s1").frameCount, 1);

    const page1 = hub.read("s1");
    assert.equal(page1.frames.length, 2);
    assert.equal(page1.frames[0]!.data, "hello world");
    assert.equal(page1.frames[0]!.frameSeq, 1);
    assert.equal(page1.frames[1]!.data, "!");
    assert.equal(page1.frames[1]!.frameSeq, 2);
    assert.equal(page1.latestFrameSeq, 2);
    assert.equal(page1.truncated, false);
    assert.equal(page1.more, false);

    const delta = hub.read("s1", { afterFrame: 1 });
    assert.equal(delta.frames.length, 1);
    assert.equal(delta.frames[0]!.frameSeq, 2);
    assert.equal(delta.frames[0]!.data, "!");

    const paged = hub.read("s1", { afterFrame: 0, limit: 1 });
    assert.equal(paged.frames.length, 1);
    assert.equal(paged.more, true);

    assert.throws(
      () => hub.read("s1", { afterFrame: -1 }),
      (err: unknown) => err instanceof ContentError && err.status === 400,
    );

    const emojiPayload = "a".repeat(3) + "🚀".repeat(5000);
    hub.append("s-utf8", emojiPayload, 2000);
    const utf8Page = hub.read("s-utf8");
    assert.equal(utf8Page.frames.length, 1);
    assert.equal(utf8Page.truncated, true);
    assert.equal(utf8Page.frames[0]!.truncated, true);
    assert.ok(utf8Page.frames[0]!.byteLength <= 16 * 1024);
    assert.equal(
      Buffer.byteLength(utf8Page.frames[0]!.data, "utf8"),
      utf8Page.frames[0]!.byteLength,
    );
    assert.ok(!utf8Page.frames[0]!.data.includes("\uFFFD"));
    assert.ok(utf8Page.frames[0]!.data.endsWith("🚀"));

    const slowChunk = "s".repeat(16 * 1024);
    for (let i = 0; i < 5; i += 1) {
      hub.append("s-ring", slowChunk, 10_000 + i * 600);
      hub.flush("s-ring");
    }
    const ringSummary = hub.summary("s-ring");
    assert.equal(ringSummary.frameCount, 4);
    assert.equal(ringSummary.bufferedBytes, 64 * 1024);
    assert.equal(ringSummary.truncated, true);
    assert.equal(ringSummary.latestFrameSeq, 5);
    const ringPage = hub.read("s-ring", { afterFrame: 0 });
    assert.deepEqual(
      ringPage.frames.map((f) => f.frameSeq),
      [2, 3, 4, 5],
    );
    assert.equal(ringPage.frames[3]!.truncated, undefined);

    for (let i = 0; i < 5; i += 1) {
      const marker = `FRAME-${i}-` + "z".repeat(16 * 1024 - 16);
      hub.append("s-flood", marker, 20_000 + i * 50);
    }
    const floodPage = hub.read("s-flood");
    assert.equal(floodPage.truncated, true);
    assert.equal(floodPage.frames.length, 1);
    assert.equal(floodPage.frames[0]!.truncated, true);
    assert.equal(floodPage.frames[0]!.frameSeq, 5);
    assert.ok(floodPage.frames[0]!.data.startsWith("FRAME-4-"));
    assert.ok(floodPage.bufferedBytes <= 16 * 1024);

    hub.clear("s-flood");
    assert.equal(hub.summary("s-flood").frameCount, 0);
    assert.equal(hub.summary("s-flood").latestFrameSeq, 0);
    assert.equal(hub.summary("s-flood").updatedAt, null);
  } finally {
    hub.close();
  }

  const timerHub = new CommandOutputHub({ coalesceMs: 25 });
  try {
    timerHub.append("s-timer", "part-a+");
    timerHub.append("s-timer", "part-b");
    await new Promise((resolve) => setTimeout(resolve, 75));
    const summary = timerHub.summary("s-timer");
    assert.equal(summary.frameCount, 1);
    assert.equal(summary.latestFrameSeq, 1);
    assert.equal(timerHub.read("s-timer").frames[0]!.data, "part-a+part-b");
  } finally {
    timerHub.close();
  }
});

test("CommandOutputHub enforces 64-session LRU slot cap", () => {
  const hub = new CommandOutputHub();
  try {
    for (let i = 0; i < 64; i += 1) {
      hub.append(`sess-${i}`, `out-${i}`, 1000 + i);
      hub.flush(`sess-${i}`);
    }
    hub.append("sess-0", "more-0", 2000);
    hub.flush("sess-0");
    hub.append("sess-64", "out-64", 2001);

    assert.equal(hub.summary("sess-1").frameCount, 0);
    assert.equal(hub.summary("sess-0").frameCount, 2);
    assert.equal(hub.read("sess-64").frames.length, 1);

    hub.append("sess-65", "out-65", 2002);
    assert.equal(hub.summary("sess-2").frameCount, 0);
  } finally {
    hub.close();
  }
});

test("buildConversationSnapshot drains 20,000 raw output chunks, uses O(delta) cursor + LRU cache, and never acknowledges unexamined records", () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-snapshot-20k-"));
  try {
    const key = randomBytes(32);
    const sessionId = randomUUID();
    const journal = new Journal(dir, key, sessionId);
    const chunk = { text: "x".repeat(5500) };
    const batch = Array.from({ length: 1000 }, () => chunk);
    for (let i = 0; i < 20; i += 1) journal.appendAll("output", batch);
    const reply1 = journal.append("signal", { kind: "turn-end", message: "Reply after 20k outputs" });

    const requestedAfters: number[] = [];
    const source = {
      events(id: string, after: number, limit: number, types?: Set<string>) {
        assert.equal(id, sessionId);
        requestedAfters.push(after);
        return readEvents(dir, key, sessionId, after, limit, types);
      },
    };
    const session = {
      id: sessionId,
      initialPrompt: "Run big command",
      createdAt: "2026-12-12T10:00:00.000Z",
      runtime: { id: "rt-20k", location: "cloud" as const, transport: "pty" as const },
    };
    const cache = new ConversationSnapshotCache();

    const firstSnap = buildConversationSnapshot(
      source,
      session,
      { seq: journal.seq, attention: makeAttention({ state: "idle" }), capabilities: {} },
      { cache },
    );
    assert.equal(firstSnap.mode, "snapshot");
    assert.equal(firstSnap.snapshotSequence, journal.seq);
    assert.ok(requestedAfters.length > 256);
    assert.deepEqual(firstSnap.messages.map((m) => m.text), ["Run big command", "Reply after 20k outputs"]);

    for (let i = 0; i < 10; i += 1) journal.append("output", chunk);
    const reply2 = journal.append("signal", { kind: "turn-end", message: "Follow-up reply" });

    requestedAfters.length = 0;
    const delta = buildConversationSnapshot(
      source,
      session,
      { seq: journal.seq, attention: makeAttention({ state: "idle" }), capabilities: {} },
      { afterSequence: firstSnap.snapshotSequence, cache },
    );
    assert.equal(delta.mode, "delta");
    assert.deepEqual(requestedAfters, [firstSnap.snapshotSequence]);
    assert.equal(delta.snapshotSequence, journal.seq);
    assert.deepEqual(delta.messages.map((m) => [m.id, m.text]), [[`reply:${reply2.seq}`, "Follow-up reply"]]);

    const reply3 = journal.append("signal", { kind: "turn-end", message: "Cached snapshot tip" });
    requestedAfters.length = 0;
    const cachedFull = buildConversationSnapshot(
      source,
      session,
      { seq: journal.seq, attention: makeAttention({ state: "idle" }), capabilities: {} },
      { cache },
    );
    assert.equal(requestedAfters[0], delta.snapshotSequence);
    assert.equal(cachedFull.messages[cachedFull.messages.length - 1]!.id, `reply:${reply3.seq}`);
    assert.equal(cachedFull.messages[0]!.id, "initial");

    const coldRequestedAfters: number[] = [];
    const coldDelta = buildConversationSnapshot(
      { events(id, after, limit, types) { coldRequestedAfters.push(after); return readEvents(dir, key, id, after, limit, types); } },
      session,
      { seq: journal.seq, attention: makeAttention({ state: "idle" }), capabilities: {} },
      { afterSequence: reply1.seq, cache: new ConversationSnapshotCache() },
    );
    assert.equal(coldRequestedAfters[0], reply1.seq);
    assert.equal(coldDelta.mode, "delta");
    assert.deepEqual(coldDelta.messages.map((m) => m.id), [`reply:${reply2.seq}`, `reply:${reply3.seq}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  let pagesServed = 0;
  const infiniteSource = {
    events(_id: string, after: number) {
      pagesServed += 1;
      const next = after + 10;
      return {
        events: [{ seq: next, at: "2026-12-12T10:00:00.000Z", type: "message" as const, data: { id: `m-${next}`, role: "assistant", text: `msg ${next}` } }],
        cursor: next,
        more: true,
      };
    },
  };
  const cappedCache = new ConversationSnapshotCache();
  const capped = buildConversationSnapshot(
    infiniteSource,
    { id: "sess-capped", initialPrompt: "", createdAt: "2026-12-12T10:00:00.000Z", runtime: { id: "rt-cap", location: "cloud", transport: "pty" } },
    { seq: 1_000_000, attention: makeAttention({ state: "working" }), capabilities: { transcript: 1 } },
    { cache: cappedCache },
  );
  assert.equal(pagesServed, EVENT_DRAIN_MAX_PAGES);
  assert.equal(capped.synchronized, false);
  assert.equal(capped.snapshotSequence, EVENT_DRAIN_MAX_PAGES * 10);
  assert.ok(capped.snapshotSequence < 1_000_000);

  const shrunkSnap = buildConversationSnapshot(
    {
      events: (_id, after) => ({
        events: after < 2 ? [{ seq: 2, at: "2026-12-12T10:00:00.000Z", type: "message", data: { id: "fresh", role: "assistant", text: "recreated" } }] : [],
        cursor: 2,
        more: false,
      }),
    },
    { id: "sess-capped", initialPrompt: "", createdAt: "2026-12-12T10:00:00.000Z", runtime: { id: "rt-cap", location: "cloud", transport: "pty" } },
    { seq: 2, attention: makeAttention({ state: "idle" }), capabilities: { transcript: 1 } },
    { cache: cappedCache },
  );
  assert.deepEqual(shrunkSnap.messages.map((m) => m.text), ["recreated"]);

  for (let i = 0; i < MAX_CACHED_SESSIONS + 5; i += 1) {
    buildConversationSnapshot(
      { events: (_id, after) => ({ events: [], cursor: after, more: false }) },
      { id: `lru-${i}`, initialPrompt: "", createdAt: "2026-12-12T10:00:00.000Z" },
      { seq: 1, attention: makeAttention({ state: "idle" }), capabilities: { transcript: 1 } },
      { cache: cappedCache },
    );
  }
  assert.equal(cappedCache.size, MAX_CACHED_SESSIONS);
});

test("cmux snapshots return newest messages past message 200", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inf-cmux-tail-"));
  try {
    const transcriptPath = join(dir, "claude.jsonl");
    const lines = Array.from({ length: 250 }, (_, idx) => JSON.stringify({
      type: "assistant",
      uuid: `cmux-${idx + 1}`,
      timestamp: "2026-12-12T10:00:00.000Z",
      message: { content: [{ type: "text", text: `cmux message ${idx + 1}` }] },
    }));
    writeFileSync(transcriptPath, `${lines.join("\n")}\n`, "utf8");

    const requestedAfters: (string | undefined)[] = [];
    const page = await loadCmuxConversationMessages(
      { async messages(_id, after, limit) { requestedAfters.push(after); return readTranscript(transcriptPath, "claude", after, limit); } },
      "cmux-250",
      100,
    );
    assert.deepEqual(requestedAfters, [undefined]);
    const cmuxSession = { id: "cmux-250", runtime: { id: "rt-c", location: "local" as const, transport: "cmux" as const } };
    const cmuxState = { seq: 10, attention: makeAttention({ state: "idle" }) };
    const snap100 = buildCmuxConversationSnapshot({ session: cmuxSession, messages: page.messages, cursor: page.cursor, more: page.more, state: cmuxState, limit: 100 });
    assert.equal(snap100.messages.length, 100);
    assert.equal(snap100.messages[0]!.text, "cmux message 151");
    assert.equal(snap100.messages[99]!.text, "cmux message 250");
    assert.equal(snap100.historyCursor, "0");

    const snap200 = buildCmuxConversationSnapshot({ session: cmuxSession, messages: page.messages, cursor: page.cursor, more: page.more, state: cmuxState, limit: 200 });
    assert.equal(snap200.messages.length, 200);
    assert.equal(snap200.messages[0]!.text, "cmux message 51");
    assert.equal(snap200.messages[199]!.text, "cmux message 250");

    const paginated = await loadCmuxConversationMessages(
      {
        async messages(_id, after) {
          const offset = after ? Number(after) : 0;
          const batch = Array.from({ length: 100 }, (_, idx) => ({ id: `p-${offset + idx + 1}`, role: "assistant" as const, text: `paged ${offset + idx + 1}` }));
          return { messages: batch, cursor: String(offset + 100), more: offset + 100 < 300 };
        },
      },
      "cmux-paged",
      200,
    );
    assert.equal(paginated.messages.length, 300);
    assert.equal(paginated.messages[299]!.text, "paged 300");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildConversationSnapshot and buildCmuxConversationSnapshot bound snapshot responses to 1 MiB while preserving pendingRequests and activeTurn", () => {
  const chunkText = "🚀".repeat(60_000);
  const events: Event[] = Array.from({ length: 8 }, (_, idx) => ({
    seq: idx + 1,
    at: "2026-12-12T10:00:00.000Z",
    type: "message",
    data: { id: `heavy-${idx + 1}`, role: "assistant", text: `${idx + 1}:${chunkText}` },
  }));
  const source = {
    events(_id: string, after: number, limit: number) {
      const page = events.filter((e) => e.seq > after).slice(0, limit);
      return { events: page, cursor: page.length > 0 ? page[page.length - 1]!.seq : after, more: false };
    },
  };
  const attention = makeAttention({
    state: "needs-you",
    lastTool: { tool: "Bash", summary: "Verify output", at: "2026-12-12T10:00:10.000Z" },
  });

  const boundedSnap = buildConversationSnapshot(
    source,
    { id: "sess-1mib", initialPrompt: "", createdAt: "2026-12-12T10:00:00.000Z" },
    { seq: 8, attention, capabilities: { transcript: 1 } },
    { limit: 100, cache: new ConversationSnapshotCache() },
  );
  assert.ok(Buffer.byteLength(JSON.stringify(boundedSnap), "utf8") <= MAX_SNAPSHOT_BYTES);
  assert.ok(boundedSnap.messages.length < 8 && boundedSnap.messages.length >= 1);
  assert.equal(boundedSnap.messages[boundedSnap.messages.length - 1]!.seq, 8);
  assert.equal(boundedSnap.historyCursor, String(boundedSnap.messages[0]!.seq! - 1));
  assert.equal(boundedSnap.pendingRequests.length, 1);
  assert.equal(boundedSnap.activeTurn?.state, "needs-you");

  const cmuxBounded = buildCmuxConversationSnapshot({
    session: { id: "cmux-1mib" },
    messages: events.map((e) => ({ id: String(e.data.id), role: "assistant" as const, text: String(e.data.text) })),
    cursor: "8000",
    more: false,
    state: { seq: 8, attention },
    limit: 100,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(cmuxBounded), "utf8") <= MAX_SNAPSHOT_BYTES);
  assert.ok(cmuxBounded.messages.length < 8 && cmuxBounded.messages.length >= 1);
  assert.equal(cmuxBounded.historyCursor, "0");
  assert.equal(cmuxBounded.pendingRequests.length, 1);

  const hugeText = "🦊".repeat(400_000);
  const singleSnap = buildConversationSnapshot(
    { events: (_id, after) => ({ events: after === 0 ? [{ seq: 1, at: "2026-12-12T10:00:00.000Z", type: "message", data: { id: "huge", role: "assistant", text: hugeText } }] : [], cursor: 1, more: false }) },
    { id: "sess-single-1mib", initialPrompt: "", createdAt: "2026-12-12T10:00:00.000Z" },
    { seq: 1, attention, capabilities: { transcript: 1 } },
    { cache: new ConversationSnapshotCache() },
  );
  assert.ok(Buffer.byteLength(JSON.stringify(singleSnap), "utf8") <= MAX_SNAPSHOT_BYTES);
  assert.equal(singleSnap.messages.length, 1);
  assert.ok(singleSnap.messages[0]!.text.length < hugeText.length);
  assert.ok(!singleSnap.messages[0]!.text.includes("\uFFFD"));
  const lastCode = singleSnap.messages[0]!.text.charCodeAt(singleSnap.messages[0]!.text.length - 1);
  assert.ok(lastCode < 0xd800 || lastCode > 0xdbff);
  assert.equal(singleSnap.pendingRequests.length, 1);
  assert.equal(singleSnap.activeTurn?.state, "needs-you");

  const cmuxSingle = buildCmuxConversationSnapshot({
    session: { id: "cmux-single-1mib" },
    messages: [{ id: "huge", role: "assistant", text: hugeText }],
    cursor: "1",
    more: false,
    state: { seq: 1, attention },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(cmuxSingle), "utf8") <= MAX_SNAPSHOT_BYTES);
  assert.equal(cmuxSingle.messages.length, 1);
  assert.ok(!cmuxSingle.messages[0]!.text.includes("\uFFFD"));
  assert.equal(cmuxSingle.pendingRequests.length, 1);
});

test("CommandOutputHub heals UTF-16 surrogate pairs split across 8192-char worker chunks and maintains monotonic frameSeq across LRU eviction", () => {
  const hub = new CommandOutputHub();
  try {
    const full = "a".repeat(8191) + "🚀" + "b".repeat(100);
    const chunk1 = full.slice(0, 8192);
    const chunk2 = full.slice(8192);
    assert.equal(chunk1.charCodeAt(8191), 0xd83d);
    assert.equal(chunk2.charCodeAt(0), 0xde80);
    hub.append("s-surrogate", chunk1, 1000);
    hub.append("s-surrogate", chunk2, 1005);
    const page = hub.read("s-surrogate");
    assert.equal(page.frames.length, 1);
    assert.equal(page.frames[0]!.data, full);
    assert.ok(!page.frames[0]!.data.includes("\uFFFD"));

    hub.append("s-lone", "head\uD83D", 1000);
    hub.flush("s-lone", 1005);
    assert.equal(hub.read("s-lone").frames[0]!.data, "head\uFFFD");
  } finally {
    hub.close();
  }

  const zeroHub = new CommandOutputHub({ coalesceMs: 0 });
  try {
    const full = "x".repeat(8191) + "🚀" + "y".repeat(20);
    zeroHub.append("s-zero", full.slice(0, 8192), 1000);
    zeroHub.append("s-zero", full.slice(8192), 1001);
    const combined = zeroHub.read("s-zero").frames.map((f) => f.data).join("");
    assert.equal(combined, full);
    assert.ok(!combined.includes("\uFFFD"));
  } finally {
    zeroHub.close();
  }

  const evictHub = new CommandOutputHub();
  try {
    for (let i = 1; i <= 10; i += 1) {
      evictHub.append("sess-evicted", `frame-${i}`, 1000 + i * 200);
      evictHub.flush("sess-evicted");
    }
    assert.equal(evictHub.summary("sess-evicted").latestFrameSeq, 10);
    for (let i = 0; i < 64; i += 1) {
      evictHub.append(`sess-fill-${i}`, `fill-${i}`, 5000 + i);
      evictHub.flush(`sess-fill-${i}`);
    }
    assert.equal(evictHub.summary("sess-evicted").frameCount, 0);
    evictHub.append("sess-evicted", "after-evict", 9000);
    evictHub.flush("sess-evicted");
    const afterPage = evictHub.read("sess-evicted", { afterFrame: 10 });
    assert.equal(afterPage.frames.length, 1);
    assert.equal(afterPage.frames[0]!.data, "after-evict");
    assert.ok(afterPage.frames[0]!.frameSeq > 10);
    assert.equal(afterPage.truncated, true);
    assert.equal(afterPage.frames[0]!.truncated, true);
  } finally {
    evictHub.close();
  }
});

test("buildConversationSnapshot converges across multiple passes past EVENT_DRAIN_MAX_PAGES until synchronized is true", () => {
  const finalSeq = EVENT_DRAIN_MAX_PAGES * 2 + 3;
  const requestedAfters: number[] = [];
  const source = {
    events(_id: string, after: number) {
      requestedAfters.push(after);
      const next = Math.min(finalSeq, after + 1);
      const events: Event[] = next === finalSeq ? [{ seq: finalSeq, at: "2026-12-12T10:00:00.000Z", type: "signal", data: { kind: "turn-end", message: "Final converged reply" } }] : [];
      return { events, cursor: next, more: next < finalSeq };
    },
  };
  const session = { id: "sess-converge", initialPrompt: "Start", createdAt: "2026-12-12T09:59:00.000Z", runtime: { id: "rt-conv", location: "cloud" as const, transport: "pty" as const } };
  const state = { seq: finalSeq, attention: makeAttention({ state: "idle" }), capabilities: {} };
  const cache = new ConversationSnapshotCache();
  const pass1 = buildConversationSnapshot(source, session, state, { cache });
  assert.equal(pass1.synchronized, false);
  assert.equal(pass1.snapshotSequence, EVENT_DRAIN_MAX_PAGES);
  requestedAfters.length = 0;
  const pass2 = buildConversationSnapshot(source, session, state, { afterSequence: pass1.snapshotSequence, cache });
  assert.equal(requestedAfters[0], pass1.snapshotSequence);
  assert.equal(pass2.synchronized, false);
  assert.equal(pass2.snapshotSequence, EVENT_DRAIN_MAX_PAGES * 2);
  requestedAfters.length = 0;
  const pass3 = buildConversationSnapshot(source, session, state, { afterSequence: pass2.snapshotSequence, cache });
  assert.equal(requestedAfters[0], pass2.snapshotSequence);
  assert.equal(pass3.synchronized, true);
  assert.equal(pass3.mode, "delta");
  assert.equal(pass3.snapshotSequence, finalSeq);
  assert.deepEqual(pass3.messages.map((m) => m.text), ["Final converged reply"]);
  requestedAfters.length = 0;
  const coldMid = buildConversationSnapshot(source, session, state, { afterSequence: EVENT_DRAIN_MAX_PAGES + 1, cache: new ConversationSnapshotCache() });
  assert.equal(requestedAfters[0], EVENT_DRAIN_MAX_PAGES + 1);
  assert.equal(coldMid.synchronized, false);
  assert.equal(coldMid.snapshotSequence, EVENT_DRAIN_MAX_PAGES * 2 + 1);
});
