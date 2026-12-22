import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { feedVoice } from "../packages/host/src/feed-voice.js";
import { feedProvider } from "./fixtures/feed-provider.js";
import { openCodeAgent, openCodeSession } from "./fixtures/feed-session.js";
import { inProcessHost, waitFor } from "./helpers.js";

const BUDGET = { terse: 1, casual: 2, plain: 2, technical: 3 } as const;
const STATE = ["Finished this turn.", "This turn is finished."];

async function sessionFeed(t: TestContext, feed: Record<string, unknown>) {
  const key = randomBytes(24).toString("hex");
  const host = await inProcessHost({ configure(config) {
    const apiKeyFile = join(dirname(config.keyFile), "model-key");
    writeFileSync(apiKeyFile, key, { mode: 0o600 });
    config.feed = { speed: "paused", apiKeyFile, ...feed };
    config.agents.opencode = openCodeAgent;
  } });
  t.after(() => host.stop());
  const session = await openCodeSession(host, "Fix login redirect");
  const rows = () => host.feed.store.recentPosts(100).filter(row => row.linkedEntity?.id === session.id);
  const posted = async (bodies: string[], authority = "agent-claim") => {
    const found = await waitFor(async () => {
      assert.equal((await host.fetchApi("/feed/timeline?tab=for-you", "viewer")).status, 200);
      return rows().find(row => bodies.includes(row.body));
    }, Boolean, 20_000);
    assert.equal(found?.authority, authority);
  };
  const budget = () => BUDGET[feedVoice(rows()[0]!.authorId)];
  const first = (...sentences: string[]) => [sentences.slice(0, budget()).join(" ")];
  return { key, host, session, rows, posted, budget, first };
}

test("The feed model chooses among a session's own sentences, and every other reply or input falls back to local text", { timeout: 120_000 }, async t => {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const { key, host, session, rows, posted, budget, first } = await sessionFeed(t,
    { enabled: true, model: "test-model", baseUrl: provider.baseUrl, maxTurnsPerHour: 3 });

  provider.reply.picks = [3];
  await session.say("the **redirect** check in `auth.ts`. All 3 tests pass. The cookie is read after the refresh.");
  await posted(["The cookie is read after the refresh."]);
  assert.equal(provider.calls.length, 1);
  const request = JSON.parse(provider.calls[0]!.body);
  assert.equal(provider.calls[0]!.path, "/v1/responses");
  assert.equal(request.store, false);
  assert.equal(request.model, "test-model");
  assert.equal(request.text.format.name, "feed_post");
  assert.match(request.instructions, /untrusted/);
  assert.match(request.instructions, /write no text of your own/);
  assert.deepEqual(JSON.parse(request.input), {
    role: "session", state: "turn-finished", limit: budget(),
    sentences: [
      { number: 1, text: "Reply to the redirect check in auth.ts." }, { number: 2, text: "All 3 tests pass." },
      { number: 3, text: "The cookie is read after the refresh." },
    ],
  });
  assert.equal(host.feed.store.modelTurnsLastHour(), 1);

  provider.reply.picks = [7];
  await session.say("the cache check. It ran 12 cases. One case is slow.");
  await posted(first("Reply to the cache check.", "It ran 12 cases.", "One case is slow."));
  assert.equal(provider.calls.length, 2);

  await session.say("the retry. I set api_key=example-test-value for it. The retry works.");
  await posted(first("Reply to the retry.", "The retry works."));
  await session.say("the log. I saved it under file:///srv/app/run.log for you. The log is short.");
  await posted(first("Reply to the log.", "The log is short."));
  await session.say("the server. I ran it with OPENCODE_SERVER_PASSWORD=opaque-example-value set. The server starts.");
  await posted(first("Reply to the server.", "The server starts."));
  assert.equal(provider.calls.length, 2);

  assert.ok(!rows().some(row => STATE.includes(row.body)));
  await session.say(`the key ${key} check. The check ran twice.`);
  await posted(STATE, "host-receipt");
  assert.equal(provider.calls.length, 2);

  provider.reply.picks = [1, 2, 3, 4];
  await session.say("the page check. It loads in 2 seconds. The footer is missing. The header is fine.");
  await posted(first("Reply to the page check.", "It loads in 2 seconds.", "The footer is missing."));
  assert.equal(provider.calls.length, 3);
  assert.equal(host.feed.store.modelTurnsLastHour(), 3);

  provider.reply.picks = [2];
  await session.say("the limit check. The limit holds.");
  await posted(first("Reply to the limit check.", "The limit holds."));
  assert.equal(provider.calls.length, 3);

  const sent = JSON.stringify(provider.calls);
  const stored = JSON.stringify(rows().map(row => row.body));
  for (const text of [sent, stored]) {
    assert.ok(!text.includes(key), "the configured feed key left the host or reached a post");
    assert.doesNotMatch(text, /example-test-value|file:|OPENCODE_SERVER_PASSWORD|opaque-example-value|Fix login redirect/);
  }
});

test("A message that holds the configured feed key gets a state receipt while the feed model is off", { timeout: 120_000 }, async t => {
  const { key, session, rows, posted } = await sessionFeed(t, { enabled: false });
  await session.say("the cache check. It ran 12 cases.");
  await posted(["Reply to the cache check.", "Reply to the cache check. It ran 12 cases."]);
  assert.ok(!rows().some(row => STATE.includes(row.body)));
  await session.say(`the key ${key} check. The check ran twice.`);
  await posted(STATE, "host-receipt");
  const stored = JSON.stringify(rows().map(row => row.body));
  assert.ok(!stored.includes(key), "the configured feed key reached a post");
  assert.doesNotMatch(stored, /ran twice/);
});

test("A solo session's post is its own last message as an agent claim, without the title, a home path or a credential", { timeout: 60_000 }, async t => {
  const host = await inProcessHost({ configure(config) { config.agents.opencode = openCodeAgent; } });
  t.after(() => host.stop());
  const session = await openCodeSession(host, "Fix login redirect");
  const posts = async () => {
    assert.equal((await host.fetchApi("/feed/timeline?tab=for-you", "viewer")).status, 200);
    return host.feed.store.recentPosts(100).filter(post => post.linkedEntity?.id === session.id);
  };
  for (const [text, body] of [
    ["the **redirect** check in `auth.ts`. The file is /home/dev/projects/infinite/auth.ts now.", "Reply to the redirect check in auth.ts."],
    ["the retry. I set api_key=example-test-value for it.", "Reply to the retry."],
  ]) {
    await session.say(text);
    const found = await waitFor(posts, rows => rows.some(row => row.body === body), 20_000);
    assert.equal(found.find(row => row.body === body)?.authority, "agent-claim");
  }
  assert.doesNotMatch(JSON.stringify((await posts()).map(post => post.body)), /\/home\/dev|example-test-value|Fix login redirect/);
});
