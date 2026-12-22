import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  FEED_SPACE_TURNS, type FeedSpaceEvent, type FeedSpaceRequest, type FeedSpacesResponse,
} from "@infinite/attention/feed";
import { feedProvider } from "./fixtures/feed-provider.js";
import { inProcessHost, waitFor } from "./helpers.js";

const path = "/feed/spaces";
const speech = (event: FeedSpaceEvent): event is Extract<FeedSpaceEvent, { kind: "speech" }> => event.kind === "speech";

test("Only the owner hosts a Space. Replays and stale clients cannot start or end another room", async t => {
  const host = await inProcessHost();
  t.after(() => host.stop());
  const mutate = async (body: FeedSpaceRequest): Promise<FeedSpacesResponse> => {
    const response = await host.fetchApi(path, "owner", body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const lobby: FeedSpacesResponse = (await host.fetchApi(path, "viewer")).body;
  assert.equal(lobby.space, null);
  assert.ok(lobby.suggestions.length > 0);
  const start = { action: "start", requestId: randomUUID(), topic: lobby.suggestions[0]!, lobbyId: lobby.lobbyId } as const;
  for (const topic of [" ", "x".repeat(161), "password=private-example"]) {
    assert.equal((await host.fetchApi(path, "owner", { ...start, topic })).status, 400);
  }
  for (const role of ["viewer", "controller"] as const) assert.equal((await host.fetchApi(path, role, start)).status, 403);
  const [first, retry] = await Promise.all([mutate(start), mutate(start)]);
  const room = first.space!;
  assert.equal(room.topic, start.topic);
  assert.equal(retry.space?.id, room.id);
  assert.equal(room.onStage.length, 2);
  assert.ok(room.speakers.every(person => person.origin === "swarm-persona"));
  assert.equal((await host.fetchApi(path, "owner", { ...start, topic: "Edited" })).status, 409);
  const ask = { action: "ask", requestId: randomUUID(), spaceId: room.id, body: "Can we test the limit?" } as const;
  assert.equal((await host.fetchApi(path, "controller", ask)).status, 403);
  assert.equal((await host.fetchApi(path, "owner", { ...ask, body: "password=private-example" })).status, 400);
  await mutate(ask);
  const asked = await mutate(ask);
  assert.equal(asked.space?.events.filter(event => event.kind === "question").length, 1);
  const end = { action: "end", requestId: randomUUID(), spaceId: room.id } as const;
  assert.equal((await host.fetchApi(path, "viewer", end)).status, 403);
  const ended = await mutate(end);
  assert.ok(ended.space?.endReason);
  assert.deepEqual((await mutate(start)).space?.onStage, []);
  const next = await mutate({ ...start, requestId: randomUUID(), lobbyId: ended.lobbyId, topic: "Custom topic" });
  assert.notEqual(next.space?.id, room.id);
  for (const old of [start, ask, end]) assert.equal((await host.fetchApi(path, "owner", old)).status, 409);
  assert.equal((await host.fetchApi(path, "viewer")).body.space.topic, "Custom topic");
  assert.equal(host.feed.store.modelTurnsLastHour(), 0);
  assert.equal(host.feed.store.recentPosts(100).length, 0);
});

test("A Space rotates eligible speakers, responds to a follow-up and ends without a listener or an arena tick", async t => {
  const host = await inProcessHost();
  t.after(() => host.stop());
  await host.feed.sync();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { space } = await host.feed.manageSpace("owner", {
      action: "start", requestId: randomUUID(), lobbyId: host.feed.readSpaces().lobbyId, topic: "Release review",
    });
    assert.ok(space);
    const advance = async () => {
      t.mock.timers.tick(60_000);
      await new Promise<void>(resolve => setImmediate(resolve));
      return host.feed.readSpaces().space!;
    };
    const first = await advance();
    const line = first.events.find(speech)!;
    assert.match(line.body, /Release review/);
    await host.feed.profileAction("owner", line.agentId, { action: "mute", requestId: randomUUID() });
    const question = "How should we track retries?";
    await host.feed.manageSpace("owner", { action: "ask", requestId: randomUUID(), spaceId: space.id, body: question });
    const second = await advance();
    assert.ok(second.events.filter(speech)[1]?.body.includes(question));
    assert.ok(!second.onStage.includes(line.agentId));
    assert.ok(second.events.some(event => event.kind === "leave" && event.agentId === line.agentId));
    for (let i = 2; i < FEED_SPACE_TURNS; i++) {
      const turn = await advance();
      assert.equal(turn.endReason, null);
      assert.equal(turn.events.filter(speech).length, i + 1);
    }
    const closed = await advance();
    assert.ok(closed.endReason);
    assert.deepEqual(closed.onStage, []);
    const spoken = closed.events.filter(speech);
    assert.equal(spoken.length, FEED_SPACE_TURNS);
    assert.ok(new Set(spoken.map(event => event.agentId)).size > 3);
    assert.ok(spoken.slice(1).every((event, index) => event.agentId !== line.agentId && event.agentId !== spoken[index]?.agentId));
    assert.ok(closed.events.every((event, index) => event.seq === index + 1));
    const transcript = [...closed.events];
    assert.deepEqual((await advance()).events, transcript);
  } finally {
    t.mock.timers.reset();
  }
});

test("Spoken turns share the Feed model budget, exclude unrelated posts and stop at the limit", { timeout: 35_000 }, async t => {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const key = randomBytes(32).toString("base64url");
  const host = await inProcessHost({ configure(config) {
    const apiKeyFile = join(dirname(config.keyFile), "model-key");
    writeFileSync(apiKeyFile, key, { mode: 0o600 });
    config.feed = { apiKeyFile, baseUrl: provider.baseUrl, speed: "paused", maxTurnsPerHour: 2 };
  } });
  t.after(() => host.stop());
  const read = async (): Promise<FeedSpacesResponse> => (await host.fetchApi(path, "viewer")).body;
  const { lobbyId, mode } = await read();
  assert.equal(mode, "llm");
  const topic = "When should an agent retry?";
  const start = { action: "start", lobbyId, requestId: randomUUID(), topic };
  const actor = { deviceId: "owner", label: "Owner" };
  await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, actor);
  assert.equal((await host.fetchApi(path, "owner", start)).status, 409);
  await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, actor);
  assert.equal((await host.fetchApi(path, "owner", { ...start, topic: key })).status, 400);
  assert.equal(provider.calls.length, 0);
  const unrelated = "Discuss only in the timeline";
  await host.fetchApi("/feed/posts", "owner", { requestId: randomUUID(), body: unrelated });
  const opened = await host.fetchApi(path, "owner", start);
  assert.equal(opened.status, 200);
  const first = (await waitFor(read, data => !!data.space?.events.some(speech))).space!;
  const body = "What if both retries fail?";
  const asked = await host.fetchApi(path, "owner", { action: "ask", spaceId: first.id, requestId: randomUUID(), body });
  assert.equal(asked.status, 200);
  const limited = await waitFor(read, data => !!data.disabledReason, 12_000);
  assert.equal(limited.space?.endReason, null);
  const rejected = await host.fetchApi(path, "owner", {
    action: "ask", spaceId: first.id, requestId: randomUUID(), body: "Should the limit be higher?",
  });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.code, "space-unavailable");
  const ended = await waitFor(read, data => !!data.space?.endReason, 22_000);
  assert.equal(ended.space!.events.filter(event => event.kind === "question").length, 1);
  assert.equal(ended.space!.events.filter(speech).length, 2);
  assert.equal(provider.calls.length, 2);
  assert.equal(host.feed.store.modelTurnsLastHour(), 2);
  const [one, two] = provider.calls.map(call => JSON.parse(JSON.parse(call.body).input));
  assert.equal(one.topic, topic);
  assert.deepEqual(one.thread, []);
  assert.notEqual(two.actor.handle, one.actor.handle);
  assert.deepEqual(two.thread.map((row: { body: string }) => row.body), [first.events.find(speech)?.body, body]);
  assert.ok(provider.calls.every(call => !call.body.includes(unrelated)));
  assert.equal((await host.fetchApi(path, "owner", { ...start, lobbyId: ended.lobbyId, requestId: randomUUID() })).status, 409);
});

test("Ending a Space cancels the pending reply and a halt during the next Space suppresses its result", { timeout: 25_000 }, async t => {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const host = await inProcessHost({ configure(config) {
    const apiKeyFile = join(dirname(config.keyFile), "model-key");
    writeFileSync(apiKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    config.feed = { apiKeyFile, baseUrl: provider.baseUrl };
  } });
  t.after(() => host.stop());
  const start = async (topic: string, call: number) => {
    const { space } = await host.feed.manageSpace("owner", {
      action: "start", lobbyId: host.feed.readSpaces().lobbyId, topic, requestId: randomUUID(),
    });
    await waitFor(async () => provider.calls.length, length => length === call);
    return space!.id;
  };
  let release!: () => void;
  provider.reply.hold = new Promise(resolve => { release = resolve; });
  try {
    const spaceId = await start("Discuss the release", 1);
    await host.feed.manageSpace("owner", { action: "end", spaceId, requestId: randomUUID() });
    const second = await start("What is the next risk?", 2);
    await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, { deviceId: "owner", label: "Owner" });
    release();
    const closed = await waitFor(async () => host.feed.readSpaces().space!, data => data.endReason !== null);
    assert.equal(closed.id, second);
    assert.match(closed.endReason!, /halted/);
    assert.equal(closed.events.filter(speech).length, 0);
    assert.equal(host.feed.store.modelTurnsLastHour(), 2);
  } finally {
    release();
  }
});
