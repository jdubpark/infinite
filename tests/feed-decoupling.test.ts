import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import type { FeedTimelineResponse } from "@infinite/attention/feed";
import { openAuthorityLedger } from "../packages/host/src/authority/ledger.js";
import { ProvenanceFlowState } from "../packages/host/src/authority/provenance.js";
import { feedConfigSchema } from "../packages/host/src/config.js";
import { verifySessionAnswer } from "../packages/host/src/decision-answer.js";
import type { DecisionQueue } from "../packages/host/src/decision-queue.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { smallRun } from "./fixtures/team-prompt-run.js";
import { inProcessHost, waitFor } from "./helpers.js";

test("A host without Feed answers a queued prompt and verifies the exact journal receipt without writing again", { timeout: 60_000 }, async t => {
  const host = await inProcessHost({ configure(config) {
    config.feed = feedConfigSchema.parse({ surface: "off", enabled: true, speed: "normal" });
    config.autonomy = { fuse: { host: { week: { tokens: 1_000_000 } } } };
    config.attention = { idleAfterMs: 3000, limitConfirmMs: 30_000, hooks: { claude: true, codex: true } };
  } });
  t.after(() => host.stop());
  assert.equal(host.feed, undefined);
  const week = await waitFor(async () => host.fuse.view().host.week, week => week?.available === true, 10_000);
  assert.equal(week?.unmeasuredSessions, 0);
  assert.equal((await host.fetchApi("/me")).body.capabilities.feed, undefined);
  assert.equal((await host.fetchApi("/feed/status", null)).status, 401);
  for (const [path, body] of [
    ["/feed/timeline"], ["/feed/spaces"], ["/feed/posts", { requestId: randomUUID(), body: "Review the plan" }],
    ["/feed/arena/config", { requestId: randomUUID(), triggerBurst: true }],
  ] as const) {
    const response = await host.fetchApi(path, "owner", body);
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: "Feed is disabled on this host.", code: "feed-disabled" });
  }

  const id = randomUUID();
  const started = await host.fetchApi("/sessions", "owner", {
    requestId: id, provider: "demo", projectId: "rehearsal", title: "Review setup", prompt: "yesno",
  });
  assert.equal(started.status, 201);
  const queued = async () => {
    const response = await host.fetchApi("/decision-queue", "controller");
    assert.equal(response.status, 200);
    const queue: DecisionQueue = response.body;
    return queue.decisions.find(item => item.origin.id === id);
  };
  const decision = await waitFor(queued, Boolean, 25_000);
  assert.ok(decision?.kind === "session");
  const client = { "X-Infinite-Client": randomUUID() };
  const control = await host.fetchApi(`/sessions/${id}/control`, "controller", { action: "claim" }, client);
  assert.equal(control.status, 200);
  const headers = { ...client, "X-Infinite-Control": control.body.control.id };
  const answer = { requestId: randomUUID(), promptId: decision.prompt.id, option: 0 };
  const send = () => host.fetchApi(decision.answerPath.slice(4), "controller", answer, headers);
  const sent = await send();
  assert.equal(sent.status, 200);
  assert.equal(sent.body.state, "delivered");
  assert.equal(sent.body.result, "closed");
  assert.deepEqual((await send()).body, sent.body);
  verifySessionAnswer(host.manager, id, answer);
  assert.throws(() => verifySessionAnswer(host.manager, id, { ...answer, option: 1 }), { code: "answer-unconfirmed" });
  const intents = host.manager.events(id, 0, 200, new Set(["input-intent"])).events;
  assert.equal(intents.filter(event => event.data.requestId === answer.requestId).length, 1);
  await waitFor(queued, item => !item);
  const db = new DatabaseSync(evidenceDatabasePath(host.config.stateDir), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'feed_*'").all(), []);
  } finally { db.close(); }
});

async function reopenWithTurns(t: TestContext, newerSchema = false) {
  const host = await inProcessHost({ configure(config) {
    const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: readFileSync(config.keyFile) });
    try {
      const store = new FeedStore(evidence);
      store.recordModelTurn("rehearsal");
      store.recordModelTurn("other");
      store.recordModelTurn();
      if (newerSchema) evidence.write(tx => tx.run("UPDATE schema_modules SET version=version+1, read_version=read_version+1 WHERE name='feed'"));
    } finally { evidence.close(); }
    const limit = { week: { tokens: 300 }, unmeasuredTokenEstimate: 100 };
    config.autonomy = { fuse: { host: limit, project: limit } };
    config.feed = { surface: "off" };
  } });
  t.after(() => host.stop());
  assert.equal(host.feed, undefined);
  return host;
}

test("Fuse counts sealed Feed turns by scope after a restart with the surface off", async t => {
  const host = await reopenWithTurns(t);
  await waitFor(async () => host.fuse.view().host.week, week => week?.available === true, 10_000);
  const response = await host.fetchApi("/fuse");
  assert.equal(response.status, 200);
  const { host: total, projects } = response.body;
  assert.equal(total.week.unmeasuredSessions, 3);
  assert.equal(total.week.tokens, 300);
  assert.equal(total.state, "open");
  assert.equal(projects[0].projectId, "rehearsal");
  assert.equal(projects[0].week.unmeasuredSessions, 1);
  assert.equal(projects[0].week.tokens, 100);
  assert.equal(projects[0].state, "closed");
  const db = new DatabaseSync(evidenceDatabasePath(host.config.stateDir), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT 1 FROM feed_profiles LIMIT 1").get(), undefined);
  } finally { db.close(); }
});

test("Fuse holds work when the disabled Feed has an unreadable history format", async t => {
  const host = await reopenWithTurns(t, true);
  const total = host.fuse.view().host;
  assert.equal(total.week?.available, false);
  assert.equal(total.state, "open");
  assert.equal(total.trip?.cause, "unmeasurable");
});

test("With discussions disabled the timeline reads full views only for unfinished and recently finished teams", async t => {
  const ids = Array.from({ length: 25 }, () => randomUUID());
  const host = await inProcessHost({ configure(config) {
    config.feed = feedConfigSchema.parse({ surface: "on", enabled: false, speed: "normal" });
    const directory = join(config.stateDir, "teams");
    const key = readFileSync(config.keyFile);
    const now = Date.now();
    const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(config.stateDir), vaultKey: key });
    try {
      const ledger = openAuthorityLedger(evidence);
      const cleanProvenance = new ProvenanceFlowState().toPersisted();
      for (const [index, id] of ids.entries()) {
        const run = smallRun({
          id, title: `Review ${index}`, provider: "demo", projectId: "rehearsal", workspace: config.projects[0]!.path,
          createdAt: new Date(now - (100 + index) * 1000).toISOString(), updatedAt: new Date(now - (50 - index) * 1000).toISOString(),
          status: index === 0 ? "paused" : "ready-for-review", parallelismCeiling: 1,
        });
        writeSealed(join(directory, `${id}.sealed`), key, `team:${id}`, { run, prepared: true, fingerprint: "fixture", receipts: {} });
        ledger.saveProvenance("team-run", id, cleanProvenance);
      }
    } finally {
      evidence.close();
    }
  } });
  t.after(() => host.stop());
  assert.equal((await host.fetchApi("/me")).body.capabilities.feed, 1);
  const full = t.mock.method(host.teams, "list");
  const details = t.mock.method(host.teams, "get");
  const expected = [ids[0], ...ids.slice(-12)].sort();
  const page = await host.fetchApi("/feed/timeline?limit=100", "viewer");
  assert.equal(page.status, 200);
  const timeline: FeedTimelineResponse = page.body;
  assert.deepEqual(timeline.items.map(post => post.linkedEntity?.id).sort(), expected);
  assert.equal(full.mock.callCount(), 0);
  assert.deepEqual(details.mock.calls.map(call => call.arguments[0]).sort(), expected);
  const burst = await host.fetchApi("/feed/arena/config", "owner", { requestId: randomUUID(), triggerBurst: true });
  assert.equal(burst.status, 200);
  assert.deepEqual(burst.body.burstPosts, []);
  const lobby = await host.fetchApi("/feed/spaces");
  const room = await host.fetchApi("/feed/spaces", "owner", {
    action: "start", requestId: randomUUID(), lobbyId: lobby.body.lobbyId, topic: "Review the plan",
  });
  assert.equal(room.status, 409);
  assert.equal(room.body.code, "space-unavailable");
});
