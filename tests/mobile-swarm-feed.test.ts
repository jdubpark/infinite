import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import type { Connection } from "../apps/mobile/src/api/client.ts";

function loadPhone() {
  if (typeof nodeModule.registerHooks !== "function") return undefined;
  const native = new URL("./fixtures/mobile-native.ts", import.meta.url).href;
  const hooks = new URL("./fixtures/react-hooks.ts", import.meta.url).href;
  const screen = new URL("./fixtures/mobile-swarm-hooks.ts", import.meta.url).href;
  const stubs: Record<string, string> = { "react-native": native, react: hooks, "expo-router": screen };
  nodeModule.registerHooks({
    resolve: (specifier, context, next) => {
      if (Object.hasOwn(stubs, specifier)) return { url: stubs[specifier], shortCircuit: true };
      if (specifier === "./client" && context.parentURL?.endsWith("/apps/mobile/src/api/useLive.ts"))
        return { url: native, shortCircuit: true };
      return next(specifier, context);
    },
  });
  const require = nodeModule.createRequire(import.meta.url);
  return {
    ...(require("../apps/mobile/src/features/swarm/useLiveFeed.ts") as typeof import("../apps/mobile/src/features/swarm/useLiveFeed.ts")),
    ...(require("./fixtures/mobile-native.ts") as typeof import("./fixtures/mobile-native.ts")),
    ...(require("./fixtures/mobile-swarm-hooks.ts") as typeof import("./fixtures/mobile-swarm-hooks.ts")),
  };
}

const phone = loadPhone();
const skip = !phone && "module.registerHooks requires Node 22.15+";
const connection: Connection = { url: "http://127.0.0.1", token: "test-token" };
const INTERVAL_MS = 4000;
const LIVE = { online: true, stale: false };
const BEHIND = { online: false, stale: true };
const flush = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); };

function mountFeed(t: TestContext) {
  const { renderHook, useLiveFeed, setFocused, setAppState, emitEvent, resetEventStreams } = phone!;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  const { setInterval: startInterval, clearInterval: stopInterval } = globalThis;
  const intervals = new Set<unknown>();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = startInterval(...args);
    intervals.add(timer);
    return timer;
  }) as typeof setInterval;
  globalThis.clearInterval = ((timer?: Parameters<typeof clearInterval>[0]) => {
    intervals.delete(timer);
    stopInterval(timer);
  }) as typeof clearInterval;
  resetEventStreams();
  setAppState("active");
  setFocused(true);
  const reads: { resolve(value: string): void; reject(error: Error): void }[] = [];
  const hook = renderHook(() => useLiveFeed<string>(connection, {
    topics: ["sessions"],
    intervalMs: INTERVAL_MS,
    deps: [],
    load: () => new Promise<string>((resolve, reject) => { reads.push({ resolve, reject }); }),
    select: () => undefined,
  }));
  return {
    reads,
    status: () => { const { online, stale } = hook.read(); return { online, stale }; },
    intervals: () => { hook.read(); return intervals.size; },
    answer: async (read: number, value: string) => { reads[read].resolve(value); await flush(); },
    fail: async (read: number) => { reads[read].reject(new Error("unreachable")); await flush(); },
    event: () => emitEvent(0, { topic: "sessions", data: {} }),
    focus: (next: boolean) => { setFocused(next); hook.read(); },
    app: (state: "active" | "background") => { setAppState(state); hook.read(); },
    close: () => {
      hook.unmount();
      globalThis.setInterval = startInterval;
      globalThis.clearInterval = stopInterval;
      t.mock.timers.reset();
      setFocused(true);
      setAppState("active");
    },
  };
}

test("a read started before blur cannot clear the failure of a newer read", { skip }, async t => {
  const feed = mountFeed(t);
  try {
    await feed.answer(0, "first");
    assert.deepEqual(feed.status(), LIVE);

    feed.event();
    assert.equal(feed.reads.length, 2, "the event starts a read before blur");
    feed.focus(false);
    feed.focus(true);
    assert.equal(feed.reads.length, 3, "refocus starts a newer read");
    await flush();
    await feed.fail(2);
    assert.deepEqual(feed.status(), BEHIND, "the newest read failed while the stream stayed connected");

    await feed.answer(1, "late");
    assert.deepEqual(feed.status(), BEHIND, "a read from before blur does not mark the feed live");

    t.mock.timers.tick(INTERVAL_MS);
    assert.equal(feed.reads.length, 4, "the retry interval reads again");
    await feed.answer(3, "fresh");
    assert.deepEqual(feed.status(), LIVE, "a read of the current lifecycle clears the failure");
  } finally { feed.close(); }
});

test("a read that spans an app switch cannot clear an earlier failure", { skip }, async t => {
  const feed = mountFeed(t);
  try {
    await feed.answer(0, "first");
    feed.event();
    await feed.fail(1);
    assert.deepEqual(feed.status(), BEHIND);

    feed.event();
    assert.equal(feed.reads.length, 3, "a read is in flight when the app leaves");
    feed.app("background");
    feed.app("active");
    await feed.answer(2, "late");
    assert.equal(feed.reads.length, 4, "the return discards that read and reads again");
    feed.event();
    assert.deepEqual(feed.status(), BEHIND, "the discarded read does not mark the feed live");

    await feed.answer(3, "fresh");
    assert.deepEqual(feed.status(), LIVE);
  } finally { feed.close(); }
});

test("the retry interval runs only while the feed is focused and the app is in the foreground", { skip }, async t => {
  const feed = mountFeed(t);
  try {
    await feed.answer(0, "first");
    assert.equal(feed.intervals(), 0, "a live feed has no retry interval");
    feed.event();
    await feed.fail(1);
    assert.deepEqual(feed.status(), BEHIND);
    assert.equal(feed.intervals(), 1, "a failed read on a connected stream starts the retry interval");
    t.mock.timers.tick(INTERVAL_MS);
    assert.equal(feed.reads.length, 3, "the interval retries the read");

    feed.focus(false);
    assert.equal(feed.intervals(), 0, "blur stops the retry interval");
    t.mock.timers.tick(INTERVAL_MS * 3);
    assert.equal(feed.reads.length, 3, "a blurred feed reads nothing");

    feed.focus(true);
    await flush();
    assert.equal(feed.reads.length, 4, "refocus reads once");
    assert.equal(feed.intervals(), 1, "refocus resumes the retry interval while the failure stands");

    feed.app("background");
    assert.equal(feed.intervals(), 0, "the background stops the retry interval");
    t.mock.timers.tick(INTERVAL_MS * 3);
    assert.equal(feed.reads.length, 4, "a backgrounded feed reads nothing");

    feed.app("active");
    await feed.answer(3, "discarded");
    assert.equal(feed.reads.length, 5, "the return reads again");
    await feed.answer(4, "fresh");
    assert.deepEqual(feed.status(), LIVE);
    assert.equal(feed.intervals(), 0, "a live feed has no retry interval");
  } finally { feed.close(); }
});
