import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { FEED_OWNER_PROFILE_ID as OWNER, type FeedTimelineResponse } from "@infinite/attention/feed";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FeedProjector, type FeedHost } from "../packages/host/src/feed-projector.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import { claimControl, startHost, waitFor } from "./helpers.js";

test("A removed run leaves no projected material or replayable response after reopening Feed", async t => {
  const directory = mkdtempSync(join(tmpdir(), "feed-retention-"));
  const options = { databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) };
  let evidence = new EvidenceStore(options);
  t.after(() => { evidence.close(); rmSync(directory, { recursive: true, force: true }); });
  let store = new FeedStore(evidence);
  new FeedProjector(store, {} as FeedHost);
  const [agent, other] = store.listProfiles().filter(p => p.origin === "swarm-persona");
  const label = "Retired material";
  const linkedEntity = { kind: "team", id: randomUUID(), label } as const;
  const profile = store.upsertProfile({ ...agent, origin: "host-entity", id: randomUUID(), displayName: label,
    handle: "coordinator", linkedEntity, controlTarget: linkedEntity });
  const runtime = { runtime: "paused", speed: "paused", tickSeq: 0, lastTickAt: null } as const;
  const draft = { authorId: OWNER, authority: "owner-direction", kind: "post", stance: "neutral", body: "Keep my note" } as const;
  const independent = store.createPost(draft);
  const decision = { kind: "team", targetId: linkedEntity.id, decisionId: "choice", question: label,
    options: [], requiresOwner: true, resolved: false } as const;
  const retired = store.createPost({ ...draft, authorId: profile.id, kind: "decision", linkedEntity, body: label,
    authority: "host-receipt", decision: { ...decision, options: [] } });
  const reply = store.createPost({ ...draft, linkedEntity, parentId: retired.id, kind: "reply", sourceKey: "compose:reply" });
  const quoted = store.createPost({ ...draft, quotePostId: retired.id, kind: "quote", sourceKey: "compose:quote" });
  store.createPost({ ...draft, authorId: other.id, parentId: reply.id, linkedEntity, body: label, authority: "swarm-debate" });
  store.setFollow(OWNER, profile.id, true);
  store.setFollow(profile.id, OWNER, true);
  store.setEngagement(independent.id, profile.id, "like", true);
  store.setProfileFlags(other.id, { muted: true });
  store.recordModelTurn("rehearsal");
  store.completeRequest("receipt", {}, () => ({ post: store.getPost(quoted.id) }));
  store.completeRequest("other", {}, () => independent.id);
  store.prepareRequest("pending", {}, () => ({ live: decision }));
  const revision = store.retentionRevision;
  assert.equal(evidence.sweep(id => id !== linkedEntity.id), 1);
  assert.ok(store.retentionRevision > revision);
  evidence.close();
  evidence = new EvidenceStore(options);
  store = new FeedStore(evidence);
  assert.equal(evidence.sweep(() => false), 0);
  assert.deepEqual(store.auditInvariants(), []);
  assert.equal(store.getPost(independent.id).metrics.likes, 0);
  assert.equal(store.getProfile(other.id).mutedByOwner, true);
  assert.equal(store.modelTurnsLastHour(), 1);
  assert.equal(store.getPost(reply.id).rootId, reply.id);
  assert.equal(store.getPost(quoted.id).quotedPost, undefined);
  assert.equal(store.getPost(quoted.id).quotePostId, null);
  assert.deepEqual(store.openDecisions(), []);
  assert.deepEqual(store.listNotifications(100, runtime).items, []);
  assert.deepEqual((await store.search(label, runtime)).posts, []);
  assert.throws(() => store.getProfile(profile.id), { code: "profile-not-found" });
  assert.equal(store.completeRequest("other", {}, () => assert.fail()), independent.id);
  for (const id of ["pending", "receipt"]) {
    await assert.rejects(store.runIdempotent(id, {}, () => assert.fail()), { code: "request-removed" });
    await assert.rejects(store.runIdempotent(id, { changed: true }, () => assert.fail()), { code: "request-id-conflict" });
  }
  evidence.read(db => {
    for (const [table, key] of [["feed_posts", "post_id"], ["feed_profiles", "profile_id"],
      ["feed_notifications", "notification_id"], ["feed_meta", "meta_key"], ["feed_requests", "request_id"]]) {
      for (const row of db.all<{ id: string; sealed: string }>(`SELECT ${key} AS id, sealed FROM ${table}`)) {
        assert.ok(!JSON.stringify(db.open(table, row.id, row.sealed)).includes(label), table);
      }
    }
  });
});

test("Session deletion scrubs Feed immediately and replays verified deletion receipts on startup", { timeout: 60000 }, async t => {
  const host = await startHost({ config: { feed: { speed: "paused" } } });
  t.after(() => host.stop());
  const id = randomUUID();
  const title = "Retired session";
  const response = await host.fetchApi("/sessions", "owner", {
    requestId: id, provider: "demo", projectId: "rehearsal", title, prompt: "Review a test",
  });
  assert.equal(response.status, 201);
  const posts = async () => {
    const page = await host.fetchApi("/feed/timeline?limit=100");
    assert.equal(page.status, 200);
    return (page.body as FeedTimelineResponse).items.filter(item => item.linkedEntity?.id === id);
  };
  assert.ok((await posts()).length);
  const control = await claimControl(host, id, "owner");
  const path = `/sessions/${id}`;
  assert.equal((await host.fetchApi(`${path}/stop`, "owner", { requestId: randomUUID() }, control.headers)).status, 200);
  await waitFor(() => host.fetchApi(path), result => result.body.status === "exited");
  await waitFor(() => host.fetchApi(path, "owner", undefined, {}, "DELETE"), result => result.status === 200);
  assert.deepEqual(await posts(), []);
  await host.stopApi();
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(host.config.stateDir), vaultKey: readFileSync(host.config.keyFile) });
  try {
    const store = new FeedStore(evidence);
    store.createPost({ authorId: OWNER, authority: "owner-direction", kind: "post", stance: "neutral",
      linkedEntity: { kind: "session", id, label: title }, sourceKey: "projected-direction", body: title });
  } finally { evidence.close(); }
  await host.start();
  assert.deepEqual(await posts(), []);
});
