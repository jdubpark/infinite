import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";

type ChatMessage = { id: string; role: string; text: string; toolName?: string; ts?: string };
type PendingConversationRequest = {
  promptId: number;
  kind: "permission" | "question" | "elicitation" | "yes-no" | "menu";
  title: string;
  detail?: string;
  options: { index: number; label: string }[];
  acceptsText: boolean;
  destructive?: boolean;
  tool?: string;
  since: string;
};
type ConversationSnapshot = {
  sessionId: string;
  snapshotSequence: number;
  mode: "snapshot" | "delta";
  synchronized: boolean;
  messages: ChatMessage[];
  activeTurn: null;
  pendingRequests: PendingConversationRequest[];
  historyCursor: string | null;
  source: "transcript" | "recording";
  available: boolean;
};
type MessagesPage = { messages: ChatMessage[]; cursor: string | number; more?: boolean; source?: string; available?: boolean };
type ConversationSyncState = {
  sessionKey: string;
  snapshotSeq: number;
  historyCursor: string | number;
  eventCursor: number;
  messages: ChatMessage[];
  pendingRequests: PendingConversationRequest[];
  activeTurn: null;
  source: "transcript" | "recording" | "";
  available: boolean;
  lastSyncedSeq: number;
  observedSeq: number;
  behindSinceMs: number | null;
  fallbackMore: boolean;
};

type ConversationExports = {
  CONVERSATION_MESSAGE_LIMIT: number;
  FALLBACK_MAX_BATCHES: number;
  CONVERSATION_FRESHNESS_GRACE_MS: number;
  conversationSessionKey: (connection: { id?: string; url: string; relay?: { machineId: string } }, id: string) => string;
  createConversationState: (sessionKey: string) => ConversationSyncState;
  ensureConversationState: (state: ConversationSyncState, sessionKey: string) => ConversationSyncState;
  applyConversationSnapshot: (state: ConversationSyncState, snapshot: ConversationSnapshot, expectedKey: string) => ConversationSyncState;
  applyFallbackMessagesPage: (state: ConversationSyncState, page: MessagesPage, expectedKey: string) => ConversationSyncState;
  markObservedSessionSeq: (state: ConversationSyncState, seq: number, expectedKey: string, nowMs?: number) => ConversationSyncState;
  isConversationBehind: (state: Pick<ConversationSyncState, "lastSyncedSeq" | "observedSeq">) => boolean;
  isConversationFreshnessStale: (state: Pick<ConversationSyncState, "lastSyncedSeq" | "observedSeq" | "behindSinceMs">, nowMs: number, graceMs?: number) => boolean;
  isSnapshotUnsupportedError: (error: unknown) => boolean;
  commitConversationLoad: (params: {
    current: ConversationSyncState;
    next: ConversationSyncState;
    targetKey: string;
    loadGen: number;
    applied: { sessionKey: string; gen: number };
    nowMs?: number;
  }) => { applied: boolean; state: ConversationSyncState; behind: boolean };
  loadConversationWithFallback: (params: {
    state: ConversationSyncState;
    sessionKey: string;
    fetchSnapshot: (afterSequence: number, limit: number) => Promise<ConversationSnapshot>;
    fetchMessages: (cursor: string | number, limit: number) => Promise<MessagesPage>;
    limit?: number;
    maxFallbackBatches?: number;
    getCurrentSessionKey?: () => string;
    isLoadCurrent?: () => boolean;
  }) => Promise<ConversationSyncState>;
};

const conversationPath = fileURLToPath(new URL("../apps/mobile/src/features/session/Conversation.tsx", import.meta.url));
const clientPath = fileURLToPath(new URL("../apps/mobile/src/api/client.ts", import.meta.url));

function createStubPlugin(): Plugin {
  const stubs = new Map<string, string>([
    ["react", "export function useEffect() {} export function useRef(v) { return { current: v }; } export function useState(v) { return [typeof v === 'function' ? v() : v, () => {}]; }"],
    ["react/jsx-runtime", "export function jsx() { return null; } export function jsxs() { return null; } export const Fragment = 'Fragment';"],
    ["react-native", "export const StyleSheet = { create(s) { return s; } }; export function Text() { return null; } export function View() { return null; }"],
    ["../../api/client", "export function connectionKey(c) { return c.id ?? `${c.url}/${c.relay?.machineId ?? 'direct'}`; } export async function api() { throw new Error('stub'); } export async function conversationSnapshot() { throw new Error('stub'); }"],
    ["../../api/useLive", "export function useLive() { return { data: null, loading: false, stale: false, online: true, refreshing: false, seen: '', refresh() {} }; }"],
    ["../../theme", "export const theme = { colors: { mutedInk: '#000', warningSurface: '#000', fieldRule: '#000', error: '#000', warningInk: '#000', ink: '#000', secondaryInk: '#000', secondarySurface: '#000', selectedRow: '#000' }, radius: { card: 16 }, mono: 'monospace' };"],
  ]);
  return {
    name: "mobile-conversation-stubs",
    setup(buildApi) {
      buildApi.onResolve({ filter: /.*/ }, args => {
        if (stubs.has(args.path)) {
          return { path: args.path, namespace: "stub" };
        }
        return undefined;
      });
      buildApi.onLoad({ filter: /.*/, namespace: "stub" }, args => ({
        contents: stubs.get(args.path) ?? "",
        loader: "js",
      }));
    },
  };
}

describe("mobile conversation sync and scoping", () => {
  let mod: ConversationExports;

  before(async () => {
    const built = await build({
      entryPoints: [conversationPath],
      bundle: true,
      write: false,
      format: "esm",
      jsx: "automatic",
      logLevel: "silent",
      plugins: [createStubPlugin()],
    });
    const code = built.outputFiles[0].text;
    mod = await import(`data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`) as ConversationExports;
  });

  after(() => {});

  test("session and host switches isolate state keys and discard stale responses", async () => {
    const keyA1 = mod.conversationSessionKey({ id: "host-a", url: "https://a.example" }, "s1");
    const keyA2 = mod.conversationSessionKey({ id: "host-a", url: "https://a.example" }, "s2");
    const keyB1 = mod.conversationSessionKey({ id: "host-b", url: "https://b.example" }, "s1");
    assert.notEqual(keyA1, keyA2);
    assert.notEqual(keyA1, keyB1);

    let state = mod.createConversationState(keyA1);
    state = mod.applyConversationSnapshot(state, {
      sessionId: "s1",
      snapshotSequence: 12,
      mode: "snapshot",
      synchronized: true,
      messages: [{ id: "m1", role: "assistant", text: "from host A s1" }],
      activeTurn: null,
      pendingRequests: [{ promptId: 9, kind: "permission", title: "Run tool?", options: [], acceptsText: false, since: "2026-01-01T00:00:00Z" }],
      historyCursor: "cur-12",
      source: "transcript",
      available: true,
    }, keyA1);
    assert.equal(state.messages.length, 1);
    assert.equal(state.snapshotSeq, 12);
    assert.equal(state.pendingRequests.length, 1);

    const switched = mod.ensureConversationState(state, keyB1);
    assert.equal(switched.sessionKey, keyB1);
    assert.equal(switched.snapshotSeq, 0);
    assert.equal(switched.historyCursor, "");
    assert.equal(switched.eventCursor, 0);
    assert.deepEqual(switched.messages, []);
    assert.deepEqual(switched.pendingRequests, []);

    const ignoredStale = mod.applyConversationSnapshot(switched, {
      sessionId: "s1",
      snapshotSequence: 99,
      mode: "snapshot",
      synchronized: true,
      messages: [{ id: "old", role: "assistant", text: "stale response" }],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: "cur-99",
      source: "transcript",
      available: true,
    }, keyA1);
    assert.deepEqual(ignoredStale, switched);

    let activeKey = keyA1;
    const discarded = await mod.loadConversationWithFallback({
      state: mod.createConversationState(keyA1),
      sessionKey: keyA1,
      fetchSnapshot: async () => {
        activeKey = keyA2;
        return {
          sessionId: "s1",
          snapshotSequence: 5,
          mode: "snapshot",
          synchronized: true,
          messages: [{ id: "m-late", role: "assistant", text: "late" }],
          activeTurn: null,
          pendingRequests: [],
          historyCursor: null,
          source: "transcript",
          available: true,
        };
      },
      fetchMessages: async () => ({ messages: [], cursor: 0, more: false }),
      getCurrentSessionKey: () => activeKey,
    });
    assert.deepEqual(discarded.messages, []);
    assert.equal(discarded.snapshotSeq, 0);
  });

  test("snapshot replaces window and delta deduplicates messages and updates pendingRequests", () => {
    const key = "host-a:s1";
    let state = mod.createConversationState(key);
    state = mod.applyConversationSnapshot(state, {
      sessionId: "s1",
      snapshotSequence: 10,
      mode: "snapshot",
      synchronized: true,
      messages: [
        { id: "m1", role: "user", text: "hello" },
        { id: "m2", role: "assistant", text: "working" },
      ],
      activeTurn: null,
      pendingRequests: [{ promptId: 1, kind: "permission", title: "Approve edit", options: [{ index: 0, label: "Allow" }], acceptsText: false, since: "2026-01-01T00:00:00Z" }],
      historyCursor: "c10",
      source: "transcript",
      available: true,
    }, key);
    assert.equal(state.messages.length, 2);
    assert.equal(state.pendingRequests.length, 1);

    state = mod.applyConversationSnapshot(state, {
      sessionId: "s1",
      snapshotSequence: 14,
      mode: "delta",
      synchronized: true,
      messages: [
        { id: "m2", role: "assistant", text: "working updated" },
        { id: "m3", role: "assistant", text: "done" },
      ],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: "c14",
      source: "transcript",
      available: true,
    }, key);
    assert.equal(state.snapshotSeq, 14);
    assert.equal(state.lastSyncedSeq, 14);
    assert.deepEqual(state.messages.map(m => [m.id, m.text]), [
      ["m1", "hello"],
      ["m2", "working updated"],
      ["m3", "done"],
    ]);
    assert.deepEqual(state.pendingRequests, []);

    state = mod.applyConversationSnapshot(state, {
      sessionId: "s1",
      snapshotSequence: 3,
      mode: "snapshot",
      synchronized: true,
      messages: [{ id: "m-fresh", role: "user", text: "reset" }],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: "c3",
      source: "recording",
      available: true,
    }, key);
    assert.equal(state.snapshotSeq, 3);
    assert.deepEqual(state.messages.map(m => m.id), ["m-fresh"]);
    assert.equal(state.source, "recording");
  });

  test("404 fallback drains multiple empty pages past >300 non-chat events and bounds batches", async () => {
    const key = "host-a:s1";
    const cursors: (string | number)[] = [];
    const drained = await mod.loadConversationWithFallback({
      state: mod.createConversationState(key),
      sessionKey: key,
      fetchSnapshot: async () => {
        const error = new Error("Not Found") as Error & { status: number };
        error.status = 404;
        throw error;
      },
      fetchMessages: async cursor => {
        cursors.push(cursor);
        const step = cursors.length;
        if (step < 5) {
          return { messages: [], cursor: step * 100, more: true, source: "transcript", available: true };
        }
        return {
          messages: [{ id: "m-after-events", role: "assistant", text: "visible after 400 non-chat events" }],
          cursor: 500,
          more: false,
          source: "transcript",
          available: true,
        };
      },
    });
    assert.deepEqual(cursors, ["", 100, 200, 300, 400]);
    assert.equal(drained.historyCursor, 500);
    assert.equal(drained.messages.length, 1);
    assert.equal(drained.messages[0].id, "m-after-events");

    let calls = 0;
    const bounded = await mod.loadConversationWithFallback({
      state: mod.createConversationState(key),
      sessionKey: key,
      fetchSnapshot: async () => {
        const error = new Error("Not Found") as Error & { status: number };
        error.status = 404;
        throw error;
      },
      fetchMessages: async () => {
        calls += 1;
        return { messages: [], cursor: calls * 100, more: true };
      },
    });
    assert.equal(calls, mod.FALLBACK_MAX_BATCHES);
    assert.equal(bounded.historyCursor, mod.FALLBACK_MAX_BATCHES * 100);

    await assert.rejects(
      () => mod.loadConversationWithFallback({
        state: mod.createConversationState(key),
        sessionKey: key,
        fetchSnapshot: async () => {
          const error = new Error("Server Error") as Error & { status: number };
          error.status = 500;
          throw error;
        },
        fetchMessages: async () => ({ messages: [], cursor: 0, more: false }),
      }),
      /Server Error/,
    );
  });

  test("tracks conversation freshness independently of WebSocket state", () => {
    const key = "host-a:s1";
    let state = mod.createConversationState(key);
    state = mod.markObservedSessionSeq(state, 10, key, 1000);
    assert.equal(mod.isConversationBehind(state), true);
    assert.equal(mod.isConversationFreshnessStale(state, 1000 + mod.CONVERSATION_FRESHNESS_GRACE_MS - 1), false);
    assert.equal(mod.isConversationFreshnessStale(state, 1000 + mod.CONVERSATION_FRESHNESS_GRACE_MS), true);

    state = mod.applyConversationSnapshot(state, {
      sessionId: "s1",
      snapshotSequence: 10,
      mode: "delta",
      synchronized: true,
      messages: [],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: null,
      source: "transcript",
      available: true,
    }, key);
    assert.equal(mod.isConversationBehind(state), false);
    assert.equal(mod.isConversationFreshnessStale(state, 10000), false);
  });

  test("403 remote-endpoint-denied triggers fallback, fallbackMore continues after 12 batches, and out-of-order loads cannot overwrite newer state", async () => {
    const key = "host-a:s1";
    assert.equal(mod.isSnapshotUnsupportedError(Object.assign(new Error("Forbidden"), { status: 403, code: "remote-endpoint-denied" })), true);
    assert.equal(mod.isSnapshotUnsupportedError(Object.assign(new Error("This action is not available remotely"), { status: 403 })), true);
    assert.equal(mod.isSnapshotUnsupportedError(new Error("Unexpected request: GET /sessions/s1/conversation-snapshot")), true);
    assert.equal(mod.isSnapshotUnsupportedError(Object.assign(new Error("Owner key required"), { status: 403, code: "forbidden" })), false);

    let state = mod.markObservedSessionSeq(mod.createConversationState(key), 25, key, 1000);
    let pageCalls = 0;
    state = await mod.loadConversationWithFallback({
      state,
      sessionKey: key,
      fetchSnapshot: async () => {
        throw Object.assign(new Error("This action is not available remotely"), { status: 403, code: "remote-endpoint-denied" });
      },
      fetchMessages: async cursor => {
        pageCalls += 1;
        const nextCursor = (typeof cursor === "number" ? cursor : 0) + 100;
        const hasMore = pageCalls < mod.FALLBACK_MAX_BATCHES + 2;
        return {
          messages: [{ id: `m-${pageCalls}`, role: "assistant", text: `msg ${pageCalls}` }],
          cursor: nextCursor,
          more: hasMore,
          source: "transcript",
          available: true,
        };
      },
    });
    assert.equal(pageCalls, mod.FALLBACK_MAX_BATCHES);
    assert.equal(state.fallbackMore, true);
    assert.equal(state.lastSyncedSeq, 0);
    assert.equal(state.messages.length, mod.FALLBACK_MAX_BATCHES);

    state = await mod.loadConversationWithFallback({
      state,
      sessionKey: key,
      fetchSnapshot: async () => {
        throw Object.assign(new Error("This action is not available remotely"), { status: 403, code: "remote-endpoint-denied" });
      },
      fetchMessages: async cursor => {
        pageCalls += 1;
        const nextCursor = (typeof cursor === "number" ? cursor : 0) + 100;
        const hasMore = pageCalls < mod.FALLBACK_MAX_BATCHES + 2;
        return {
          messages: [{ id: `m-${pageCalls}`, role: "assistant", text: `msg ${pageCalls}` }],
          cursor: nextCursor,
          more: hasMore,
          source: "transcript",
          available: true,
        };
      },
    });
    assert.equal(pageCalls, mod.FALLBACK_MAX_BATCHES + 2);
    assert.equal(state.fallbackMore, false);
    assert.equal(state.lastSyncedSeq, 25);
    assert.equal(state.messages.length, mod.FALLBACK_MAX_BATCHES + 2);

    const applied = { sessionKey: key, gen: 0 };
    let current = mod.createConversationState(key);
    let resolveSlow!: (snap: ConversationSnapshot) => void;
    const slowPromise = mod.loadConversationWithFallback({
      state: current,
      sessionKey: key,
      fetchSnapshot: () => new Promise<ConversationSnapshot>(resolve => { resolveSlow = resolve; }),
      fetchMessages: async () => ({ messages: [], cursor: 0, more: false }),
      isLoadCurrent: () => !(applied.sessionKey === key && 1 <= applied.gen),
    });
    const fastNext = await mod.loadConversationWithFallback({
      state: current,
      sessionKey: key,
      fetchSnapshot: async () => ({
        sessionId: "s1",
        snapshotSequence: 20,
        mode: "snapshot",
        synchronized: true,
        messages: [{ id: "m-new", role: "assistant", text: "newer load" }],
        activeTurn: null,
        pendingRequests: [],
        historyCursor: null,
        source: "transcript",
        available: true,
      }),
      fetchMessages: async () => ({ messages: [], cursor: 0, more: false }),
    });
    const fastCommit = mod.commitConversationLoad({ current, next: fastNext, targetKey: key, loadGen: 2, applied });
    assert.equal(fastCommit.applied, true);
    current = fastCommit.state;
    assert.equal(applied.gen, 2);

    resolveSlow({
      sessionId: "s1",
      snapshotSequence: 5,
      mode: "snapshot",
      synchronized: true,
      messages: [{ id: "m-old", role: "assistant", text: "obsolete delayed load" }],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: null,
      source: "transcript",
      available: true,
    });
    const slowNext = await slowPromise;
    const slowCommit = mod.commitConversationLoad({ current, next: slowNext, targetKey: key, loadGen: 1, applied });
    assert.equal(slowCommit.applied, false);
    assert.deepEqual(slowCommit.state.messages.map(m => m.id), ["m-new"]);
    assert.equal(slowCommit.state.snapshotSeq, 20);
  });

  test("applyConversationSnapshot sets fallbackMore while synchronized is false and clears it once synchronized is true", () => {
    const key = "host-a:s-conv";
    let state = mod.markObservedSessionSeq(mod.createConversationState(key), 100, key, 1000);
    state = mod.applyConversationSnapshot(state, {
      sessionId: "s-conv",
      snapshotSequence: 40,
      mode: "snapshot",
      synchronized: false,
      messages: [{ id: "m1", role: "user", text: "first" }],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: null,
      source: "recording",
      available: true,
    }, key);
    assert.equal(state.fallbackMore, true);
    assert.equal(state.snapshotSeq, 40);
    assert.equal(mod.isConversationBehind(state), true);

    state = mod.applyConversationSnapshot(state, {
      sessionId: "s-conv",
      snapshotSequence: 80,
      mode: "snapshot",
      synchronized: false,
      messages: [{ id: "m1", role: "user", text: "first" }],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: null,
      source: "recording",
      available: true,
    }, key);
    assert.equal(state.fallbackMore, true);
    assert.equal(state.snapshotSeq, 80);

    state = mod.applyConversationSnapshot(state, {
      sessionId: "s-conv",
      snapshotSequence: 100,
      mode: "delta",
      synchronized: true,
      messages: [{ id: "m2", role: "assistant", text: "done" }],
      activeTurn: null,
      pendingRequests: [],
      historyCursor: null,
      source: "recording",
      available: true,
    }, key);
    assert.equal(state.fallbackMore, false);
    assert.equal(state.snapshotSeq, 100);
    assert.equal(mod.isConversationBehind(state), false);
    assert.deepEqual(state.messages.map(m => m.id), ["m1", "m2"]);
  });

  test("source contracts expose snapshot, provider accounts, and quota refresh APIs", () => {
    const conversationSource = readFileSync(conversationPath, "utf8");
    const clientSource = readFileSync(clientPath, "utf8");
    assert.match(conversationSource, /deps:\s*\[sessionKey\]/);
    assert.match(conversationSource, /conversationSnapshot\(/);
    assert.match(conversationSource, /pendingRequests/);
    assert.match(conversationSource, /fallbackMore/);
    assert.match(conversationSource, /fallbackSeq/);
    assert.match(conversationSource, /snapshot\.synchronized === false/);
    assert.match(conversationSource, /loadGenerationRef/);
    assert.match(clientSource, /export function conversationSnapshot\(/);
    assert.match(clientSource, /export function providerAccounts\(/);
    assert.match(clientSource, /export function refreshQuotaPools\(/);
    assert.match(clientSource, /export function createSession\(/);
  });
});
