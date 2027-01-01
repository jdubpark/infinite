import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { FEED_OWNER_PROFILE_ID, type FeedTimelineResponse } from "@infinite/attention/feed";
import { OperationReconciler, prepareOperation } from "@infinite/remote";
import { OPERATION_RECEIPTS_MODULE, OperationReceiptStore } from "../packages/host/src/evidence/operation-receipts.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import type { MissionService } from "../packages/host/src/missions.js";
import { createApp } from "../packages/host/src/server.js";
import { apiClient, inProcessHost } from "./helpers.js";
import { saveMission } from "./mission-harness.js";

type Steer = MissionService["steer"];

async function steeredMission(t: TestContext) {
  const id = randomUUID();
  const first = await inProcessHost({ configure(config) {
    config.feed = { enabled: true, speed: "paused" };
    saveMission(config, id, randomUUID());
  } });
  let active: ReturnType<typeof createApp> = first;
  let fetchApi = first.fetchApi;
  const close = async () => {
    const closing = active.closeConnections();
    await new Promise<void>(resolve => active.server.close(() => resolve()));
    await closing;
    await active.missions.idle();
  };
  t.after(async () => {
    if (active !== first) await close();
    await first.stop();
  });

  const timeline = await fetchApi("/feed/timeline?tab=for-you");
  const post = (timeline.body as FeedTimelineResponse).items.find(item => item.linkedEntity?.id === id && item.kind === "post");
  assert.ok(post);

  function phoneRequest(action: string, path: string, body: Record<string, unknown>, target?: string) {
    const requestId = randomUUID(), targetId = target ?? requestId;
    const prepared = prepareOperation({
      operationId: requestId, action, method: "POST", path, target: { kind: "feed-post", id: targetId },
      body: { ...body, requestId, expectedTarget: { kind: "mission", id } },
    });
    const phone = new OperationReconciler(prepared);
    return {
      async send() {
        const answer = await fetchApi(path, "owner", JSON.parse(phone.beginDispatch()));
        phone.recordResponse({ status: "indeterminate", code: "delivery-unknown", message: "The answer was lost." });
        return answer;
      },
      async reconcile() {
        if (phone.state === "HeldUncertain") phone.beginReconcile();
        const lookup = await fetchApi(`/operations/feed-post/${encodeURIComponent(targetId)}/${requestId}?digest=${prepared.requestDigest}`);
        assert.equal(lookup.status, 200, JSON.stringify(lookup.body));
        return phone.applyReconciliation(lookup.body);
      },
    };
  }

  const change = (action: "pause" | "resume") =>
    active.missions[action](id, { requestId: randomUUID(), revision: active.missions.get(id).revision });

  return {
    change,
    direction: (text: string) => phoneRequest("create-post", "/feed/posts", { dispatchMode: "steer", replyToId: post.id, body: text }),
    pause: () => phoneRequest("profile-action", `/feed/profiles/${encodeURIComponent(post.authorId)}/action`, { action: "pause" }, post.authorId),
    status: () => active.missions.get(id).status,
    texts: () => active.missions.get(id).steering.map(item => item.text),
    posted: (text: string) => active.feed!.store.recentPosts(50)
      .filter(item => item.authorId === FEED_OWNER_PROFILE_ID && item.body === text).length,
    duringSteer(replace: (steer: Steer) => Steer) {
      const { missions } = active;
      const steer = missions.steer.bind(missions);
      missions.steer = (...args) => {
        missions.steer = steer;
        return replace(steer)(...args);
      };
    },
    async restart(receiptVersionStep = 0) {
      await close();
      const db = new DatabaseSync(evidenceDatabasePath(first.config.stateDir));
      const { changes } = db.prepare("UPDATE schema_modules SET version=version+? WHERE name=?").run(receiptVersionStep, OPERATION_RECEIPTS_MODULE);
      db.close();
      assert.equal(changes, 1);
      active = createApp(first.config, readFileSync(first.config.keyFile));
      await new Promise<void>(resolve => active.server.listen(0, "127.0.0.1", resolve));
      const address = active.server.address();
      assert.ok(address && typeof address === "object");
      fetchApi = apiClient(`http://127.0.0.1:${address.port}`, first.tokens);
    },
  };
}

test("The phone can send a refused direction again after it lost the refusal", { timeout: 60_000 }, async t => {
  const mission = await steeredMission(t);
  const text = "Use ten rows on the first page.";
  const direction = mission.direction(text);
  mission.duringSteer(steer => async (...args) => {
    await mission.change("pause");
    return steer(...args);
  });
  const refused = await direction.send();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "stale-target");
  assert.equal(await direction.reconcile(), "Replayable");

  const again = await direction.send();
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "stale-target");
  assert.equal(await direction.reconcile(), "Replayable");
  assert.deepEqual(mission.texts(), []);
  assert.equal(mission.posted(text), 0);

  await mission.change("resume");
  assert.equal((await direction.send()).status, 200);
  assert.equal(await direction.reconcile(), "Settled");
  assert.deepEqual(mission.texts(), [text]);
  assert.equal(mission.posted(text), 1);
});

test("The phone can send a refused pause again after it lost the refusal", { timeout: 60_000 }, async t => {
  const mission = await steeredMission(t);
  await mission.change("pause");
  const pause = mission.pause();
  const refused = await pause.send();
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "stale-target");
  assert.equal(await pause.reconcile(), "Replayable");
  await mission.change("resume");
  assert.equal((await pause.send()).status, 200);
  assert.equal(await pause.reconcile(), "Settled");
  assert.equal(mission.status(), "paused");
});

test("The host withdraws a pending receipt and keeps an applied one", t => {
  const directory = mkdtempSync(join(tmpdir(), "infinite-receipt-withdrawal-"));
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) });
  t.after(() => {
    evidence.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const receipts = new OperationReceiptStore(evidence);
  const withdraw = (state: "applied" | "intent-pending") => {
    const operationId = randomUUID();
    const scope = { kind: "feed-post", id: operationId } as const;
    evidence.write(tx => receipts.recordInTx(tx, {
      scope, operationId, requestDigest: "a".repeat(64), action: "create-post", state, response: null,
    }));
    evidence.write(tx => receipts.withdrawPendingInTx(tx, operationId));
    return receipts.lookup(scope, operationId).found;
  };
  assert.equal(withdraw("intent-pending"), false);
  assert.equal(withdraw("applied"), true);
});

test("A host start lets the phone send a direction again when the mission never recorded it", { timeout: 60_000 }, async t => {
  const mission = await steeredMission(t);
  const text = "Sort the rows by date.";
  const direction = mission.direction(text);
  mission.duringSteer(() => async () => { throw new Error("The host stopped before it closed the request."); });
  assert.equal((await direction.send()).status, 502);
  assert.equal(await direction.reconcile(), "HeldUncertain");
  await mission.restart();
  assert.equal(await direction.reconcile(), "Replayable");
  const sent = await direction.send();
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(await direction.reconcile(), "Settled");
  assert.deepEqual(mission.texts(), [text]);
});

test("A host without its receipt store closes no prepared request until the store is back", { timeout: 60_000 }, async t => {
  const mission = await steeredMission(t);
  const prepared = mission.direction("Sort the rows by name.");
  mission.duringSteer(() => async () => { throw new Error("The host stopped before it closed the request."); });
  assert.equal((await prepared.send()).status, 502);
  await mission.restart(1);
  await mission.change("pause");
  const unprepared = mission.direction("Add a total row.");
  assert.equal((await unprepared.send()).body.code, "stale-target");
  await mission.restart(-1);
  assert.equal(await prepared.reconcile(), "Replayable");
  assert.equal(await unprepared.reconcile(), "Replayable");
  assert.deepEqual(mission.texts(), []);
});

test("A host start keeps holding a direction that the mission recorded", { timeout: 60_000 }, async t => {
  const mission = await steeredMission(t);
  const text = "Add a page counter.";
  const direction = mission.direction(text);
  mission.duringSteer(steer => async (...args) => {
    await steer(...args);
    throw new Error("The host stopped before it completed the request.");
  });
  assert.equal((await direction.send()).status, 502);
  assert.equal(await direction.reconcile(), "HeldUncertain");
  await mission.restart();
  assert.equal(await direction.reconcile(), "HeldUncertain");
  assert.deepEqual(mission.texts(), [text]);
});
