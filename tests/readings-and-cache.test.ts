import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Attention } from "@infinite/attention";
import type { Config, Session } from "../packages/host/src/types.js";
import { Readings, messageHash, type JevTransport, type ReadingRow } from "../packages/host/src/readings.js";
import { SETTLED_MS, SealedFileCache } from "../packages/host/src/session-listing.js";
import { writeSealed } from "../packages/host/src/vault.js";

function makeAttention(lastMessage: string): Attention {
  return {
    state: "turn-finished",
    since: "2026-11-30T00:00:00.000Z",
    source: "hook",
    now: "Done.",
    lastMessage,
    lastActivityAt: "2026-11-30T00:00:00.000Z",
    hooks: "active",
    hookErrors: 0,
    sawTurnEnd: true,
  };
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "inf-readings-cache-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const apiKeyFile = join(root, "jev.key");
  writeFileSync(apiKeyFile, "test-key", { mode: 0o600 });
  const key = randomBytes(32);
  const config = { stateDir, jev: { apiKeyFile, model: "jev-latest", baseUrl: "https://api.typesafe.ai" } } as Config;
  return {
    root,
    stateDir,
    key,
    config,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("Readings startup handles non-array sealed payloads without throwing", () => {
  const f = makeFixture();
  try {
    writeSealed(join(f.stateDir, "reading-evaluations.sealed"), f.key, "reading-evaluations", { bad: true });
    writeSealed(join(f.stateDir, "readings.sealed"), f.key, "readings", "not-an-array");
    const id = randomUUID();
    const row: ReadingRow = { id, title: "Demo", provider: "claude", attention: makeAttention("Short.") };
    const session: Session = {
      id,
      provider: "claude",
      title: "Demo",
      projectId: "proj",
      cwd: "/home/dev/projects/infinite",
      createdAt: "2026-11-30T00:00:00.000Z",
      status: "exited",
      contextVersion: 0,
      context: "",
      initialPrompt: "",
    };
    const manager = { list: async () => [row], meta: () => ({ session }), metaRevision: () => "rev-1" } as any;
    const readings = new Readings(f.config, f.key, manager);
    const state = readings as unknown as { entries: Map<string, unknown>; evaluations: Map<string, unknown> };
    assert.equal(state.entries.size, 0);
    assert.equal(state.evaluations.size, 0);
    assert.equal(readings.merge([row])[0]?.reading, undefined);
  } finally {
    f.dispose();
  }
});

test("Readings startup restores valid sealed entries cleanly and drops malformed items", async () => {
  const f = makeFixture();
  try {
    const evalNowId = randomUUID();
    const evalTitleId = randomUUID();
    const activeFailureId = randomUUID();
    const expiredFailureId = randomUUID();
    const entryNowId = randomUUID();
    const entryTitleId = randomUUID();
    const entryFailureId = randomUUID();

    const longLine = "Investigate the database read path and compare consistency guarantees across clients before changing behavior.";
    const evalNowMsg = `## Summary\nUpdated the session list to keep cached rows responsive while background readings are generated. ${"The rule-based attention state remains unchanged and the cached fallback still appears immediately. ".repeat(2)}Need your input on rollout.`;
    const entryNowMsg = `## Summary\nRefactored the sealed file cache to avoid cloning unsettled reads unnecessarily. ${"All existing warm-cache invariants remain intact across restarts and reloads. ".repeat(2)}Choose whether to enable next.`;
    const expiredMsg = `## Summary\nChecked the worker lifecycle hooks after reconnect and verified state persistence. ${"The retry backoff timer suppresses duplicate provider calls while errors persist. ".repeat(2)}Confirm if ready.`;

    const evalNowHash = messageHash(evalNowMsg);
    const evalTitlePrompt = `${longLine} with enough detail to exceed sixty characters`;
    const evalTitleHash = messageHash(evalTitlePrompt);
    const activeFailHash = messageHash(evalNowMsg);
    const expiredFailHash = messageHash(expiredMsg);
    const entryNowHash = messageHash(entryNowMsg);
    const entryTitlePrompt = `${longLine} in the host readings module`;
    const entryTitleHash = messageHash(entryTitlePrompt);
    const entryFailHash = messageHash(evalNowMsg);

    const future = Date.now() + 60_000;
    const past = Date.now() - 10_000;

    const evaluationsPayload = [
      null,
      "bad-item",
      { sessionId: 123, type: "now", hash: evalNowHash, outcome: { kind: "failure", failedUntil: future } },
      { sessionId: evalNowId, type: "other", hash: evalNowHash, outcome: { kind: "failure", failedUntil: future } },
      { sessionId: evalNowId, type: "now", hash: evalNowHash, outcome: { kind: "bogus" } },
      {
        sessionId: evalNowId,
        type: "now",
        hash: evalNowHash,
        outcome: {
          kind: "result",
          value: {
            now: { text: "Restored eval now", source: "rule", for: evalNowHash.slice(0, 16), at: "2026-11-30T00:00:00.000Z" },
          },
        },
      },
      {
        sessionId: evalNowId,
        type: "now",
        hash: evalNowHash,
        outcome: {
          kind: "result",
          value: {
            title: { text: 999, source: "writer" },
          },
        },
      },
      {
        sessionId: evalNowId,
        type: "title",
        hash: evalTitleHash,
        outcome: {
          kind: "result",
          value: {
            title: { text: "Bad source", source: "other" },
          },
        },
      },
      {
        sessionId: evalNowId,
        type: "title",
        hash: evalTitleHash,
        outcome: {
          kind: "result",
          value: {
            title: { text: "Bad model", source: "writer", model: 42 },
          },
        },
      },
      {
        sessionId: evalNowId,
        type: "now",
        hash: evalNowHash,
        outcome: {
          kind: "result",
          value: {
            waitingOnYou: "yes",
          },
        },
      },
      { sessionId: expiredFailureId, type: "now", hash: expiredFailHash, outcome: { kind: "failure", failedUntil: Number.NaN } },
      { sessionId: expiredFailureId, type: "now", hash: expiredFailHash, outcome: { kind: "failure", failedUntil: "later" } },
      { sessionId: expiredFailureId, type: "now", hash: expiredFailHash, outcome: { kind: "failure", failedUntil: past } },
      {
        sessionId: evalNowId,
        type: "now",
        hash: evalNowHash,
        extraEval: "drop-me",
        outcome: {
          kind: "result",
          extraOutcome: "drop-me",
          value: {
            now: {
              text: "Updated the session list to keep cached rows responsive.",
              source: "jev",
              for: evalNowHash.slice(0, 16),
              at: "2026-11-30T00:00:00.000Z",
              extraNow: "drop-me",
            },
            waitingOnYou: true,
            extraValue: "drop-me",
          },
        },
      },
      {
        sessionId: evalTitleId,
        type: "title",
        hash: evalTitleHash,
        outcome: {
          kind: "result",
          value: {
            title: { text: "Database read consistency", source: "writer", model: "writer-model", extraTitle: "drop-me" },
            strayField: 123,
          },
        },
      },
      {
        sessionId: activeFailureId,
        type: "now",
        hash: activeFailHash,
        outcome: { kind: "failure", failedUntil: future, extraFailure: true },
      },
    ];

    const pollutedEntry = JSON.parse(
      `{"key":"${entryNowId}:now:${entryNowHash}","extraEntry":true,"value":{"now":{"text":"Refactored the sealed file cache cleanly.","source":"jev","for":"${entryNowHash.slice(0, 16)}","at":"2026-11-30T00:00:00.000Z","extraNow":1},"waitingOnYou":false,"__proto__":{"polluted":true},"extraValue":"strip"}}`,
    );

    const entriesPayload = [
      null,
      42,
      { key: "invalid-key-format", value: { waitingOnYou: false } },
      { key: `${entryNowId}:now:${"a".repeat(64)}`, value: { now: { text: "Bad source", source: "rule", for: "1234", at: "2026-11-30T00:00:00.000Z" } } },
      { key: `${entryTitleId}:title:${"b".repeat(64)}`, value: { title: { text: 123, source: "jev-first-line" } } },
      { key: `${expiredFailureId}:now:${expiredFailHash}`, failedUntil: "not-a-number" },
      { key: `${expiredFailureId}:now:${expiredFailHash}`, failedUntil: Number.NaN },
      { key: `${expiredFailureId}:now:${expiredFailHash}`, failedUntil: past },
      pollutedEntry,
      {
        key: `${entryTitleId}:title:${entryTitleHash}`,
        extra: "strip",
        value: {
          title: { text: "Investigate the database read path", source: "jev-first-line", extraTitle: true },
          extraValue: true,
        },
      },
      {
        key: `${entryFailureId}:now:${entryFailHash}`,
        failedUntil: future,
        extra: "strip",
      },
    ];

    writeSealed(join(f.stateDir, "reading-evaluations.sealed"), f.key, "reading-evaluations", evaluationsPayload);
    writeSealed(join(f.stateDir, "readings.sealed"), f.key, "readings", entriesPayload);

    const sessions = new Map<string, Session>([
      [evalNowId, { id: evalNowId, provider: "claude", title: "Demo", projectId: "p", cwd: "/home/dev/projects/infinite", createdAt: "2026-11-30T00:00:00.000Z", status: "exited", contextVersion: 0, context: "", initialPrompt: "" }],
      [evalTitleId, { id: evalTitleId, provider: "claude", title: "", generatedTitle: true, projectId: "p", cwd: "/home/dev/projects/infinite", createdAt: "2026-11-30T00:00:00.000Z", status: "exited", contextVersion: 0, context: "", initialPrompt: evalTitlePrompt }],
      [activeFailureId, { id: activeFailureId, provider: "claude", title: "Demo", projectId: "p", cwd: "/home/dev/projects/infinite", createdAt: "2026-11-30T00:00:00.000Z", status: "exited", contextVersion: 0, context: "", initialPrompt: "" }],
      [expiredFailureId, { id: expiredFailureId, provider: "claude", title: "Demo", projectId: "p", cwd: "/home/dev/projects/infinite", createdAt: "2026-11-30T00:00:00.000Z", status: "exited", contextVersion: 0, context: "", initialPrompt: "" }],
      [entryNowId, { id: entryNowId, provider: "claude", title: "Demo", projectId: "p", cwd: "/home/dev/projects/infinite", createdAt: "2026-11-30T00:00:00.000Z", status: "exited", contextVersion: 0, context: "", initialPrompt: "" }],
      [entryTitleId, { id: entryTitleId, provider: "claude", title: "", generatedTitle: true, projectId: "p", cwd: "/home/dev/projects/infinite", createdAt: "2026-11-30T00:00:00.000Z", status: "exited", contextVersion: 0, context: "", initialPrompt: entryTitlePrompt }],
      [entryFailureId, { id: entryFailureId, provider: "claude", title: "Demo", projectId: "p", cwd: "/home/dev/projects/infinite", createdAt: "2026-11-30T00:00:00.000Z", status: "exited", contextVersion: 0, context: "", initialPrompt: "" }],
    ]);

    const rows: ReadingRow[] = [
      { id: evalNowId, title: "Demo", provider: "claude", backend: "infinite", attention: makeAttention(evalNowMsg) },
      { id: evalTitleId, title: "", provider: "claude", backend: "infinite", attention: makeAttention("Short.") },
      { id: activeFailureId, title: "Demo", provider: "claude", backend: "infinite", attention: makeAttention(evalNowMsg) },
      { id: expiredFailureId, title: "Demo", provider: "claude", backend: "infinite", attention: makeAttention(expiredMsg) },
      { id: entryNowId, title: "Demo", provider: "claude", backend: "infinite", attention: makeAttention(entryNowMsg) },
      { id: entryTitleId, title: "", provider: "claude", backend: "infinite", attention: makeAttention("Short.") },
      { id: entryFailureId, title: "Demo", provider: "claude", backend: "infinite", attention: makeAttention(evalNowMsg) },
    ];

    const calls: unknown[] = [];
    const transport = {
      systemOne: async (request: unknown) => {
        calls.push(request);
        return {
          model: "jev-latest",
          answers: {
            best: { type: "choice", choice: "candidate0", confidence: 0.9, probabilities: {} },
            waiting: { type: "noul", noul: 0.2 },
          },
        };
      },
    } as unknown as JevTransport;

    const manager = {
      list: async () => rows,
      meta: (id: string) => ({ session: sessions.get(id)! }),
      metaRevision: () => "rev-1",
    } as any;

    const readings = new Readings(f.config, f.key, manager, undefined, transport);
    assert.equal(Object.getOwnPropertyDescriptor(Object.prototype, "polluted"), undefined);

    const internal = readings as unknown as {
      entries: Map<string, { key: string; value?: Record<string, unknown>; failedUntil?: number }>;
      evaluations: Map<string, Record<string, { hash: string; outcome: Record<string, unknown> }>>;
    };
    assert.equal(internal.entries.size, 2);
    assert.equal(internal.evaluations.size, 6);
    assert.equal(internal.evaluations.has(expiredFailureId), false);

    const restoredEntryNow = internal.entries.get(`${entryNowId}:now:${entryNowHash}`);
    assert.deepEqual(Object.keys(restoredEntryNow!), ["key", "value"]);
    assert.deepEqual(Object.keys(restoredEntryNow!.value!), ["now", "waitingOnYou"]);
    assert.deepEqual(Object.keys(restoredEntryNow!.value!.now as object), ["text", "source", "for", "at"]);

    const restoredEvalTitle = internal.evaluations.get(evalTitleId)!.title!;
    assert.deepEqual(Object.keys(restoredEvalTitle.outcome), ["kind", "value"]);
    assert.deepEqual(Object.keys(restoredEvalTitle.outcome.value as object), ["title"]);
    assert.deepEqual(Object.keys((restoredEvalTitle.outcome.value as { title: object }).title), ["text", "source", "model"]);

    const merged = readings.merge(rows);
    assert.deepEqual(merged[0]?.reading, {
      now: {
        text: "Updated the session list to keep cached rows responsive.",
        source: "jev",
        for: evalNowHash.slice(0, 16),
        at: "2026-11-30T00:00:00.000Z",
      },
      waitingOnYou: true,
    });
    assert.deepEqual(merged[1]?.reading, {
      title: { text: "Database read consistency", source: "writer", model: "writer-model" },
    });
    assert.equal(merged[2]?.reading, undefined);
    assert.equal(merged[3]?.reading, undefined);
    assert.deepEqual(merged[4]?.reading, {
      now: {
        text: "Refactored the sealed file cache cleanly.",
        source: "jev",
        for: entryNowHash.slice(0, 16),
        at: "2026-11-30T00:00:00.000Z",
      },
      waitingOnYou: false,
    });
    assert.deepEqual(merged[5]?.reading, {
      title: { text: "Investigate the database read path", source: "jev-first-line" },
    });
    assert.equal(merged[6]?.reading, undefined);

    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(calls.length, 1, "only the expired failure triggers a new Jev call");
    await readings.tick();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(calls.length, 1, "subsequent tick keeps restored cache hits and active failures suppressed");
  } finally {
    f.dispose();
  }
});

test("SealedFileCache.read skips caching unsettled files, clones settled reads, and evicts missing files", () => {
  const root = mkdtempSync(join(tmpdir(), "inf-cache-"));
  try {
    const file = join(root, "item.json");
    writeFileSync(file, JSON.stringify({ title: "initial", nested: { count: 1 }, items: ["a"] }));
    const info = statSync(file);
    const stamp = Math.max(info.mtimeMs, info.ctimeMs);

    let parseCalls = 0;
    const cache = new SealedFileCache<{ title: string; nested: { count: number }; items: string[] }>((_id, raw) => {
      parseCalls += 1;
      return JSON.parse(raw) as { title: string; nested: { count: number }; items: string[] };
    });

    const unsettledNow = stamp + SETTLED_MS - 1;
    const firstUnsettled = cache.read("s1", file, unsettledNow);
    assert.ok(firstUnsettled);
    assert.equal(parseCalls, 1);
    assert.equal(cache.revision("s1"), undefined);
    firstUnsettled.title = "mutated";
    firstUnsettled.nested.count = 99;
    firstUnsettled.items.push("x");

    const secondUnsettled = cache.read("s1", file, unsettledNow);
    assert.deepEqual(secondUnsettled, { title: "initial", nested: { count: 1 }, items: ["a"] });
    assert.equal(parseCalls, 2, "unsettled file is re-parsed on every read");
    assert.equal(cache.revision("s1"), undefined);

    const settledNow = stamp + SETTLED_MS;
    const firstSettled = cache.read("s1", file, settledNow);
    assert.deepEqual(firstSettled, { title: "initial", nested: { count: 1 }, items: ["a"] });
    assert.equal(parseCalls, 3);
    assert.ok(cache.revision("s1"));
    firstSettled!.title = "corrupted";
    firstSettled!.nested.count = 42;
    firstSettled!.items.push("bad");

    const secondSettled = cache.read("s1", file, settledNow);
    assert.deepEqual(secondSettled, { title: "initial", nested: { count: 1 }, items: ["a"] });
    assert.equal(parseCalls, 3, "settled file uses the cached entry on the second read");
    secondSettled!.nested.count = 77;
    assert.deepEqual(cache.read("s1", file, settledNow), { title: "initial", nested: { count: 1 }, items: ["a"] });
    assert.equal(parseCalls, 3);

    rmSync(file);
    assert.equal(cache.read("s1", file, settledNow), undefined);
    assert.equal(cache.revision("s1"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
