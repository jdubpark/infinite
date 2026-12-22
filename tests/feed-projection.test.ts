import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FEED_OWNER_PROFILE_ID as OWNER } from "@infinite/attention/feed";
import type { EntryHead } from "../packages/host/src/evidence/entry-types.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FeedProjector, type FeedHost } from "../packages/host/src/feed-projector.js";
import { FEED_ANSWER_KEY, FEED_QUESTION_KEY, feedKeyCheck } from "../packages/host/src/feed-runner.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import type { TeamView } from "../packages/host/src/team-types.js";

type Row = { state: string; since: string; source: string; lastMessage?: string; prompt?: unknown };

const STATE = ["Finished this turn.", "This turn is finished."];
const at = (second: number) => new Date(Date.parse("2026-01-01T00:00:00.000Z") + second * 1000).toISOString();

function open(t: TestContext, key?: string) {
  const directory = mkdtempSync(join(tmpdir(), "infinite-feed-projection-"));
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) });
  t.after(() => {
    evidence.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const sessions = new Map<string, Row>();
  const entries: EntryHead[] = [];
  const waitReasons: unknown[] = [];
  const host = {
    manager: {
      list: async () => [...sessions].map(([id, attention]) => ({
        id, projectId: "rehearsal", provider: "claude", title: `Session ${id}`, status: "running", createdAt: at(0),
        attention: { now: "", lastActivityAt: attention.since, hooks: "active", hookErrors: 0, sawTurnEnd: true, ...attention },
      })),
      metaRevision: () => undefined,
      meta: () => ({ session: {} }),
    },
    cmux: undefined, permissions: { holder: () => "owner" }, missionManagedSession: () => false,
    teams: {
      list: () => [{
        id: "t1", projectId: "rehearsal", provider: "claude", title: "Team one", revision: 1, round: 0, status: "implementing",
        createdAt: at(0), updatedAt: at(0), lastActivityAt: at(0), steering: [], waitReasons,
        members: [{ memberId: "builder", role: "implementer", sessionId: "t1-builder", status: "working", title: "Builder", startedAt: at(0) }],
      }] as unknown as TeamView[],
      decisionQueueCandidates: () => [], decisionQueueSessionOrigin: () => undefined, promptOwner: () => "user",
    },
    missions: { list: () => [], decisionQueueCandidates: () => [] },
    goals: { decisionAnswerable: () => false, list: () => [] },
    blackboard: {
      list: (_teamId: string, query?: { since?: number }) => {
        const since = query?.since ?? 0;
        const found = entries.filter(entry => entry.seq > since);
        return { entries: found, cursor: found.at(-1)?.seq ?? since, more: false };
      },
      get: () => undefined,
    },
  } as unknown as FeedHost;
  const store = new FeedStore(evidence);
  const keyFile = join(directory, "model-key");
  if (key) writeFileSync(keyFile, key, { mode: 0o600 });
  const projector = new FeedProjector(store, host, key ? feedKeyCheck({ enabled: false, apiKeyFile: keyFile }) : undefined);
  return {
    sessions, waitReasons,
    entry(kind: string, summary: string, fields: Partial<EntryHead> = {}) {
      const seq = entries.length + 1;
      entries.push({
        entryId: `entry-${seq}`, seq, scope: "run", runId: "t1", revision: 1, at: at(seq), kind, author: "member", authority: "claim",
        authorMemberId: "builder", authorRole: "implementer", paths: [], summary, bodyBytes: 0, state: "active", ...fields,
      } as EntryHead);
    },
    async rows(entity?: string) {
      await projector.sync();
      return store.recentPosts(100).filter(row => !entity || row.linkedEntity?.id === entity);
    },
  };
}

test("A session message is posted once under its own key when it arrives after the receipt for the same turn", async t => {
  const { sessions, rows } = open(t);
  const turn = { state: "turn-finished", since: at(10), source: "osc" };
  sessions.set("s1", turn);
  const [receipt, ...none] = await rows("s1");
  assert.deepEqual(none, []);
  assert.ok(STATE.includes(receipt.body), receipt.body);
  assert.equal(receipt.authority, "host-receipt");

  sessions.set("s1", { ...turn, lastMessage: "I moved the refresh ahead of the read." });
  const [claim, earlier, ...extra] = await rows("s1");
  assert.deepEqual(extra, []);
  assert.equal(earlier.id, receipt.id);
  assert.equal(claim.body, "I moved the refresh ahead of the read.");
  assert.equal(claim.authority, "agent-claim");
  assert.notEqual(claim.sourceKey, receipt.sourceKey);
  assert.equal((await rows("s1")).length, 2);

  const later = { state: "turn-finished", since: at(20), source: "hook" };
  sessions.set("s2", { ...later, lastMessage: "The suite ran 12 cases." });
  assert.deepEqual((await rows("s2")).map(row => [row.body, row.authority]), [["The suite ran 12 cases.", "agent-claim"]]);
  sessions.set("s2", later);
  assert.deepEqual((await rows("s2")).map(row => row.body), ["The suite ran 12 cases."]);
});

test("A completion that only the screen detector saw and a synthesised interrupt get the state receipt", async t => {
  const { sessions, rows } = open(t);
  const turn = { state: "turn-finished", since: at(10), lastMessage: "The suite ran 12 cases." };
  sessions.set("s1", { ...turn, source: "screen" });
  sessions.set("s2", { ...turn, source: "protocol", lastMessage: "Turn interrupted" });
  sessions.set("s3", { ...turn, source: "protocol" });
  for (const id of ["s1", "s2"]) {
    const [receipt, ...none] = await rows(id);
    assert.deepEqual(none, []);
    assert.ok(STATE.includes(receipt.body), `${id}: ${receipt.body}`);
    assert.equal(receipt.authority, "host-receipt");
  }
  assert.deepEqual((await rows("s3")).map(row => [row.body, row.authority]), [["The suite ran 12 cases.", "agent-claim"]]);
});

test("A message of only empty sentences gets the state receipt, and a message with one kept sentence stays an agent claim", async t => {
  const { sessions, rows } = open(t);
  const turn = { state: "turn-finished", since: at(10), source: "hook" };
  sessions.set("s1", { ...turn, lastMessage: "You're absolutely right! Happy to help. Let me know if you need anything else." });
  sessions.set("s2", { ...turn, lastMessage: "\u{1F389} Done! The migration ran on 3 tables. In summary, everything is complete." });
  const [receipt, ...none] = await rows("s1");
  assert.deepEqual(none, []);
  assert.ok(STATE.includes(receipt.body), receipt.body);
  assert.equal(receipt.authority, "host-receipt");
  assert.deepEqual((await rows("s2")).map(row => [row.body, row.authority]), [["The migration ran on 3 tables.", "agent-claim"]]);
});

test("A mirrored report loses its kind prefix, a question report is marked, and a fallback sentence is a host receipt", async t => {
  const { entry, rows } = open(t);
  entry("report", "result: The parser handles nested lists.");
  entry("report", "question: Which store should hold the index?");
  entry("report", "blocked: api_key=example-test-value");
  entry("direction", "owner steering: Use the smaller index.", { author: "owner", authority: "direction", authorMemberId: undefined });
  entry("direction", "owner answer: Keep the old index.", { author: "owner", authority: "direction", authorMemberId: undefined });
  entry("finding", "result: this prefix is the agent's own.");
  const found = await rows("t1");
  const by = (body: string) => found.find(row => row.body.startsWith(body));
  assert.equal(by("The parser handles nested lists.")?.authority, "agent-claim");
  assert.equal(by("The parser handles nested lists.")?.sourceKey?.startsWith(FEED_QUESTION_KEY), false);
  assert.equal(by("Which store should hold the index?")?.authority, "agent-claim");
  assert.equal(by("Which store should hold the index?")?.sourceKey?.startsWith(FEED_QUESTION_KEY), true);
  assert.equal(by("Recorded a report.")?.authority, "host-receipt");
  assert.equal(by("Use the smaller index.")?.authority, "owner-direction");
  assert.equal(by("Use the smaller index.")?.authorId, OWNER);
  assert.equal(by("Use the smaller index.")?.sourceKey?.startsWith(FEED_ANSWER_KEY), false);
  assert.equal(by("Keep the old index.")?.authority, "owner-direction");
  assert.equal(by("Keep the old index.")?.sourceKey?.startsWith(FEED_ANSWER_KEY), true);
  assert.equal(by("result: this prefix is the agent's own.")?.authority, "agent-claim");
  assert.doesNotMatch(JSON.stringify(found.map(row => row.body)), /question:|blocked:|owner steering|owner answer|example-test-value/);
});

test("A wait reason is a receipt built from its kind and reset time, without the member's title", async t => {
  const { waitReasons, rows } = open(t);
  waitReasons.push(
    { kind: "stalled", memberId: "builder", since: at(5), summary: "Builder passed every check and waits for review." },
    { kind: "provider-limit", memberId: "builder", since: at(6), resetsAt: "2026-01-01T14:30:00.000Z", summary: "Builder hit the provider limit." },
  );
  const found = await rows("t1");
  const by = (body: string) => found.find(row => row.body === body);
  assert.equal(by("Stalled.")?.authority, "host-receipt");
  assert.equal(by("Hit the provider limit. Waiting for it to reset. Resets at 14:30 UTC.")?.authority, "host-receipt");
  assert.doesNotMatch(JSON.stringify(found.map(row => row.body)), /Builder|every check/);
});

test("The configured feed key keeps a message, an entry and a decision question out of posts without the feed model", async t => {
  const key = randomBytes(24).toString("hex");
  const { sessions, entry, rows } = open(t, key);
  sessions.set("s1", { state: "turn-finished", since: at(10), source: "hook", lastMessage: `The key is ${key} now. The index is rebuilt.` });
  sessions.set("s2", {
    state: "needs-you", since: at(11), source: "hook",
    prompt: { id: 1, kind: "question", title: `Use ${key} for the index?`, options: [{ index: 0, label: "Yes" }], source: "hook", hash: "h1" },
  });
  entry("finding", `The key is ${key.slice(0, 8)}**${key.slice(8)}** now. The index is rebuilt.`);
  const found = await rows();
  const [receipt, ...none] = found.filter(row => row.linkedEntity?.id === "s1");
  assert.deepEqual(none, []);
  assert.ok(STATE.includes(receipt.body), receipt.body);
  assert.equal(receipt.authority, "host-receipt");
  assert.equal(found.find(row => row.body === "Recorded a finding.")?.authority, "host-receipt");
  const decision = found.find(row => row.decision)?.decision;
  assert.equal(decision?.question, "Sensitive text withheld. Answer in the original workspace.");
  assert.deepEqual(decision?.options, []);
  assert.ok(!JSON.stringify(found).includes(key), "the configured feed key reached a post");
  assert.doesNotMatch(JSON.stringify(found.map(row => row.body)), /index is rebuilt/);
});
