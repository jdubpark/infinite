import test from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";

function loadOutbox() {
  if (typeof nodeModule.registerHooks !== "function") return undefined;
  const native = new URL("./fixtures/mobile-native.ts", import.meta.url).href;
  const hooks = new URL("./fixtures/react-hooks.ts", import.meta.url).href;
  const stubs: Record<string, string> = { "expo-crypto": native, "expo-secure-store": native, react: hooks };
  nodeModule.registerHooks({
    resolve: (specifier, context, next) => {
      if (Object.hasOwn(stubs, specifier)) return { url: stubs[specifier], shortCircuit: true };
      return next(specifier, context);
    },
  });
  const require = nodeModule.createRequire(import.meta.url);
  return require("../apps/mobile/src/store/outbox.ts") as typeof import("../apps/mobile/src/store/outbox.ts");
}

const outbox = loadOutbox();
const skip = !outbox && "module.registerHooks requires Node 22.15+";
const machineId = "machine-outbox";

type ServerItem = { requestId: string; status: "queued" | "dispatched" | "cancelled"; revision: number; text: string; mode: "queue" | "steer" };

async function flushAgainst(sessionId: string, local: { revision: number; text: string; mode: "queue" | "steer" }, server: (requestId: string) => ServerItem) {
  const { enqueueOfflineFollowUp, flushOfflineOutbox, listOfflineFollowUps } = outbox!;
  const item = await enqueueOfflineFollowUp({ machineId, sessionId, requestId: `req-${sessionId}`, ...local });
  const sentBodies: unknown[] = [];
  const result = await flushOfflineOutbox({
    machineId,
    sessionId,
    send: async (_path, body) => {
      sentBodies.push(body);
      return { items: [server(body.requestId)] };
    },
  });
  const stored = await listOfflineFollowUps({ machineId, sessionId });
  return { item, result, stored, sentBodies };
}

for (const status of ["dispatched", "cancelled"] as const) {
  test(`a revision-only offline edit conflicts with a ${status} item`, { skip }, async () => {
    const { result, stored } = await flushAgainst(`greater-${status}`, { revision: 2, text: "same words", mode: "queue" },
      requestId => ({ requestId, status, revision: 1, text: "same words", mode: "queue" }));
    assert.equal(result.sent.length, 0);
    assert.equal(result.failed.length, 1);
    assert.match(result.failed[0]!.error, new RegExp(`already ${status} at revision 1`));
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.revision, 2);
    assert.match(stored[0]!.lastError ?? "", new RegExp(status));
  });

  test(`offline edit at an equal revision with different text conflicts with a ${status} item`, { skip }, async () => {
    const { result, stored } = await flushAgainst(`equal-${status}`, { revision: 2, text: "phone edit", mode: "queue" },
      requestId => ({ requestId, status, revision: 2, text: "other device edit", mode: "queue" }));
    assert.equal(result.sent.length, 0);
    assert.equal(result.failed.length, 1);
    assert.deepEqual(stored.map(entry => [entry.revision, entry.text]), [[2, "phone edit"]]);
  });

  test(`mode-only offline edit conflicts with a ${status} item`, { skip }, async () => {
    const { result, stored } = await flushAgainst(`mode-${status}`, { revision: 2, text: "same words", mode: "steer" },
      requestId => ({ requestId, status, revision: 2, text: "same words", mode: "queue" }));
    assert.equal(result.sent.length, 0);
    assert.equal(result.failed.length, 1);
    assert.deepEqual(stored.map(entry => entry.mode), ["steer"]);
  });

  test(`an exact idempotent ${status} match leaves the outbox`, { skip }, async () => {
    const { result, stored, sentBodies } = await flushAgainst(`exact-${status}`, { revision: 2, text: "same words", mode: "steer" },
      requestId => ({ requestId, status, revision: 2, text: "same words", mode: "steer" }));
    assert.equal(sentBodies.length, 1);
    assert.equal(result.failed.length, 0);
    assert.equal(result.sent.length, 1);
    assert.deepEqual(stored, []);
  });
}

test("a queued server item with the flushed revision leaves the outbox", { skip }, async () => {
  const { result, stored } = await flushAgainst("queued-accept", { revision: 1, text: "fresh", mode: "queue" },
    requestId => ({ requestId, status: "queued", revision: 1, text: "fresh", mode: "queue" }));
  assert.equal(result.sent.length, 1);
  assert.deepEqual(stored, []);
});

test("a queued server item at equal revision with different text conflicts and stays in the outbox", { skip }, async () => {
  const { result, stored } = await flushAgainst("queued-equal-conflict", { revision: 2, text: "phone queued edit", mode: "queue" },
    requestId => ({ requestId, status: "queued", revision: 2, text: "other device queued edit", mode: "queue" }));
  assert.equal(result.sent.length, 0);
  assert.equal(result.failed.length, 1);
  assert.deepEqual(stored.map(entry => [entry.revision, entry.text]), [[2, "phone queued edit"]]);
});
