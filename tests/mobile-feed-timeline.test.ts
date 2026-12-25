import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inProcessHost, waitFor } from "./helpers.js";
import { httpRunner } from "./remote-fixture.js";
import { loadPhone } from "./fixtures/mobile-connection-hooks.ts";

const phone = loadPhone();
const skip = !phone && "module.registerHooks requires Node 22.15+";

test("Feed announces the first post on an empty phone timeline and refreshes cached tabs after a burst", { skip, timeout: 30000 }, async () => {
  const { closeConnection, renderHook, setAppState, useFeedTimeline } = phone!;
  const host = await inProcessHost({ configure(config) {
    config.remote = { enabled: true };
    config.feed = { enabled: true, speed: "paused" };
  } });
  const connection = { url: host.origin, token: host.tokens.owner };
  setAppState("active");
  let tab: "fights" | "for-you" = "fights";
  const view = renderHook(() => useFeedTimeline(connection, tab));
  const ready = () => waitFor(async () => {
    const feed = view.read();
    return feed.online && !feed.loading && feed.role === "owner";
  }, Boolean);
  try {
    await ready();
    tab = "for-you";
    await ready();
    assert.equal(view.read().latestSeq, 0);
    const result = await host.fetchApi("/feed/posts", "owner", { requestId: randomUUID(), body: "Review the next page." });
    assert.equal(result.status, 200);
    await waitFor(async () => view.read().newPosts.count, count => count === 1);
    assert.deepEqual(view.read().items, []);
    await view.read().loadNewPosts();
    assert.deepEqual(view.read().items.map(post => post.id), [result.body.post.id]);
    assert.equal(view.read().newPosts.count, 0);
    const { burstPosts } = await view.read().updateArena({ triggerBurst: true, topic: "Review pagination." });
    assert.ok(burstPosts.length > 0);
    await waitFor(async () => view.read().items.some(post => post.id === burstPosts[0].id), Boolean);
    tab = "fights";
    await waitFor(async () => view.read().latestSeq, seq => seq >= burstPosts[0].seq);
  } finally {
    view.unmount();
    closeConnection(connection);
    await host.stop();
  }
});

test("a different Feed tab cannot restore actions on a failed timeline", { skip, timeout: 20000 }, async () => {
  const { closeConnection, renderHook, setAppState, useFeedTimeline } = phone!;
  let failForYou = false;
  const runner = await httpRunner(({ path }) => {
    if (path === "/api/me") return { role: "owner", capabilities: { feed: 1 } };
    if (path === "/api/feed/profiles") return { topAgents: [], swarmAgents: [] };
    if (path.startsWith("/api/feed/status")) return { engine: null };
    if (path.startsWith("/api/feed/timeline?")) {
      const forYou = path.includes("tab=for-you");
      if (forYou && failForYou) runner.oversized();
      return { items: [], nextCursor: null, latestSeq: forYou ? 1 : 2 };
    }
  });
  const connection = { url: runner.url, token: runner.token };
  setAppState("active");
  let tab: "for-you" | "following" = "for-you";
  const view = renderHook(() => useFeedTimeline(connection, tab));
  try {
    await waitFor(async () => view.read(), feed => feed.online && !feed.loading && feed.role === "owner");
    failForYou = true;
    await view.read().loadNewPosts();
    assert.equal(view.read().online, false);
    tab = "following";
    await waitFor(async () => view.read(), feed => feed.online && feed.latestSeq === 2);
    tab = "for-you";
    await view.read().loadNewPosts("following");
    assert.equal(view.read().latestSeq, 1);
    assert.equal(view.read().online, false, "only reloading For You can restore its actions");
    failForYou = false;
    await view.read().loadNewPosts();
    assert.equal(view.read().online, true);
  } finally {
    view.unmount();
    closeConnection(connection);
    runner.close();
  }
});
