import assert from "node:assert/strict";
import test from "node:test";
import { clearFeedRequestIds, composeRequestKey, decisionRequestKey, feedRequestIds } from "../apps/mobile/src/features/feed/requestIds.ts";

test("Feed retries survive navigation, stay on the selected machine and expire on forget", () => {
  let next = 0;
  const newId = () => String(++next);
  const timeline = feedRequestIds("first", newId);
  const thread = feedRequestIds("first", newId);
  const other = feedRequestIds("first:second", newId);
  const answer = decisionRequestKey("post", { revision: 1, text: "Go ahead" });
  const pending = timeline.acquire(answer);
  assert.equal(thread.acquire(answer), pending);
  assert.notEqual(thread.acquire(decisionRequestKey("post", { revision: 2, text: "Go ahead" })), pending);
  const separate = other.acquire(answer);
  assert.notEqual(separate, pending);
  clearFeedRequestIds("first");
  assert.equal(other.acquire(answer), separate);
  const replacement = timeline.acquire(answer);
  assert.notEqual(replacement, pending);
  thread.release(answer, pending);
  assert.equal(timeline.acquire(answer), replacement);
  timeline.release(answer, replacement);
  assert.notEqual(thread.acquire(answer), replacement);
  clearFeedRequestIds("first");
  clearFeedRequestIds("first:second");
});

test("identical direction text for a new control target starts a separate Feed request", () => {
  let next = 0;
  const ids = feedRequestIds("phone", () => String(++next));
  const reply = { body: "Stop after review", dispatchMode: "steer", replyToId: "post" } as const;
  const team = composeRequestKey({ ...reply, expectedTarget: { kind: "team", id: "one" } });
  const pending = ids.acquire(team);
  assert.notEqual(ids.acquire(composeRequestKey({ ...reply, expectedTarget: { kind: "mission", id: "one" } })), pending);
  assert.notEqual(ids.acquire(composeRequestKey({ ...reply, expectedTarget: { kind: "team", id: "two" } })), pending);
  assert.equal(ids.acquire(team), pending);
  clearFeedRequestIds("phone");
});

test("A changed opportunity needs a new compose receipt even with identical text", () => {
  const body = { dispatchMode: "goal", projectId: "rehearsal", body: "Test a preview" } as const;
  assert.notEqual(composeRequestKey({ ...body, opportunityId: "first" }), composeRequestKey({ ...body, opportunityId: "second" }));
  assert.notEqual(composeRequestKey(body), composeRequestKey({ ...body, opportunityId: "first" }));
});
