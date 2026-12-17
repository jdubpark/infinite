import assert from "node:assert/strict";
import test from "node:test";
import { HttpError } from "../packages/host/src/client-api.js";
import { swarmFixture } from "./fixtures/web-swarm-data";
import { HOME_ANSWER_KEYS, HOME_KEYS, LEAVE_SCREEN, SENT_WARNING, STALE, hostApi, teamOf, waitUntil, withScreen, withoutPrompt } from "./swarm-harness.js";

type Post = { requestId: string; text: string };
type Panel = "locked" | "open" | "done";
const refusal = (status: number, code?: string) =>
  new HttpError(status, `Host returned HTTP ${status}${code ? ` (${code})` : ""}. Inspect the current state before retrying a mutation.`, code);
const LOST = refusal(413, "response-too-large"), TOO_LARGE = refusal(413, "request-too-large");
const RELAY_BUSY = refusal(429, "busy"), HOST_BUSY = refusal(429), OUTAGE = refusal(503);
const AGAIN = "Press Enter to try again.", RETRY = "by this retry. Press Enter to retry the same answer, or Esc to stop.";
const RELAY = "The relay is busy. Nothing was sent", HOST = "The host is busy. Nothing was recorded", LARGE = "The answer is too large. Nothing was recorded";
const LOST_NOTE = "Answer not confirmed: Host returned HTTP 413 (response-too-large)";
const LEFT_UNCONFIRMED = "The answer for fix-login was not confirmed. Check the decision before answering again.";
const PANEL: Record<Panel, string[]> = {
  locked: ["enter retry the same answer · esc stop", "❯ Ship\n"], open: ["enter send · esc cancel", "❯ Ship▏"], done: ["Answer submitted."],
};
const letters = (posts: Post[]) => posts.map(post => String.fromCharCode(97 + posts.findIndex(item => item.requestId === post.requestId))).join("");

test("a reply the relay dropped leaves a sent answer unconfirmed, and a busy relay or host or an oversized answer sends nothing", async () => {
  const scenarios: { replies: (HttpError | "ok")[]; shown: [string, Panel][]; ids: string; warned: number }[] = [
    { replies: [LOST, LOST], shown: [[LOST_NOTE, "locked"], [LOST_NOTE, "locked"]], ids: "aa", warned: 1 },
    { replies: [RELAY_BUSY], shown: [[`${RELAY}. ${AGAIN}`, "open"]], ids: "a", warned: 0 },
    { replies: [RELAY_BUSY, HOST_BUSY, "ok"], shown: [[`${RELAY}. ${AGAIN}`, "open"], [`${HOST}. ${AGAIN}`, "open"], ["", "done"]], ids: "abc", warned: 0 },
    { replies: [OUTAGE, RELAY_BUSY, "ok"], shown: [["Answer not confirmed: Host returned HTTP 503", "locked"], [`${RELAY} ${RETRY}`, "locked"], ["", "done"]], ids: "aaa", warned: 0 },
    { replies: [OUTAGE, HOST_BUSY], shown: [["Answer not confirmed: Host returned HTTP 503", "locked"], [`${HOST} ${RETRY}`, "locked"]], ids: "aa", warned: 1 },
    { replies: [TOO_LARGE, "ok"], shown: [[`${LARGE}. ${AGAIN}`, "open"], ["", "done"]], ids: "ab", warned: 0 },
  ];
  for (const { replies, shown, ids, warned } of scenarios) {
    const name = replies.map(reply => (reply === "ok" ? reply : `${reply.status} ${reply.code ?? "uncoded"}`)).join(", ");
    const posts: Post[] = [];
    const { api } = hostApi(withoutPrompt(swarmFixture(Date.now())), (_path, body) => {
      if (body === undefined) return undefined;
      const reply = replies[posts.length]!;
      posts.push(body as Post);
      if (reply === "ok") return {};
      throw reply;
    });
    await withScreen(api, {}, async ({ raw, latest, press, screen }) => {
      await waitUntil(() => latest().includes(HOME_ANSWER_KEYS), "the selected row offers an answer");
      press("aShip");
      for (const [index, [text, panel]] of shown.entries()) {
        press("\r");
        await waitUntil(() => posts.length === index + 1 && [text, ...PANEL[panel]].every(part => latest().includes(part)), `reply ${index + 1} of ${name}`);
        assert.ok(!latest().includes(STALE), `reply ${index + 1} of ${name} is not shown as answered elsewhere`);
      }
      assert.deepEqual([letters(posts), posts.map(post => post.text).join()], [ids, posts.map(() => "Ship").join()], `request IDs of ${name}`);
      press("\x1b");
      if (shown.at(-1)![1] === "locked") await waitUntil(() => latest().includes(LEFT_UNCONFIRMED) && !latest().includes(PANEL.locked[0]!), `the notice after leaving ${name}`);
      press("q");
      assert.equal(await screen, undefined);
      assert.deepEqual(raw.slice(raw.lastIndexOf(LEAVE_SCREEN) + 1), Array.from({ length: warned }, () => SENT_WARNING), `warnings after ${name}`);
    });
  }
});

test("a refusal of the check before an answer sends nothing and keeps the draft open", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  const team = teamOf(fixture, "fix-login");
  const checks: [HttpError, string][] = [
    [RELAY_BUSY, `${RELAY}. ${AGAIN}`],
    [HOST_BUSY, `${HOST}. ${AGAIN}`],
    [LOST, "The decision could not be checked: Host returned HTTP 413 (response-too-large)"],
    [TOO_LARGE, "The decision could not be checked: Host returned HTTP 413 (request-too-large)"],
  ];
  const posts: Post[] = [];
  let checked = 0;
  const { api } = hostApi(fixture, (path, body) => {
    if (body !== undefined) { posts.push(body as Post); return {}; }
    if (path !== `/teams/${team.id}`) return undefined;
    const refused = checks[checked++];
    if (refused) throw refused[0];
    return undefined;
  });
  await withScreen(api, {}, async ({ raw, latest, press, screen }) => {
    await waitUntil(() => latest().includes(HOME_ANSWER_KEYS), "the selected row offers an answer");
    press("aShip");
    for (const [index, [, text]] of checks.entries()) {
      press("\r");
      await waitUntil(() => checked === index + 1 && [text, ...PANEL.open].every(part => latest().includes(part)), `check ${index + 1} refused`);
      assert.ok(!latest().includes(STALE));
    }
    assert.deepEqual(posts, []);
    press("\r");
    await waitUntil(() => latest().includes("Answer submitted."), "the answer sent once the check passes");
    assert.deepEqual(posts.map(post => post.text), ["Ship"]);
    press("q");
    assert.equal(await screen, undefined);
    assert.ok(!raw.includes(SENT_WARNING));
  });
});

test("a key downgraded while another read fails stops offering the answer", async () => {
  const fixture = withoutPrompt(swarmFixture(Date.now()));
  let role = "owner", failing = false;
  const { api } = hostApi(fixture, path => {
    if (path === "/me") return { role };
    if (failing && path === "/sessions") throw Object.assign(new Error("Service Unavailable"), { status: 503 });
    return undefined;
  });
  const failed = "Update failed: Service Unavailable. Showing the last received swarm.";
  await withScreen(api, {}, async ({ latest, press, screen }) => {
    await waitUntil(() => latest().includes(HOME_ANSWER_KEYS), "an owner is offered the answer");
    press("aHold");
    await waitUntil(() => latest().includes("❯ Hold▏"), "a draft");
    failing = true;
    role = "viewer";
    await waitUntil(() => latest().includes("This key can no longer answer the decision.") && latest().includes("esc close"), "the downgrade closes the draft while the swarm read fails");
    press("\x1b");
    await waitUntil(() => latest().includes(failed) && latest().includes(HOME_KEYS) && latest().includes("▌ ┃ fix-login"), "the last swarm without the answer key");
    press("a");
    await waitUntil(() => latest().includes("The selected row has no decision you can answer here."), "a viewer cannot start an answer");
    role = "owner";
    await waitUntil(() => latest().includes(failed) && latest().includes(HOME_ANSWER_KEYS), "a restored role offers the answer again while the swarm read still fails");
    press("q");
    assert.equal(await screen, undefined);
  });
});
