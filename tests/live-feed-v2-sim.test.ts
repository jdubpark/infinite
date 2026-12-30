import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { createRemoteClient } from "@infinite/remote";
import { MAX_EVENTS_EVENT_BYTES, MAX_EVENTS_STREAMS, type LiveCursorMap, type LiveTopicV2 } from "@infinite/remote/protocol";
import { hashToken } from "../packages/host/src/config.js";
import { Blackboard } from "../packages/host/src/evidence/blackboard.js";
import { EvidenceStore } from "../packages/host/src/evidence/store.js";
import { LiveFeed, type LiveEmitFrame, type LiveSource } from "../packages/host/src/live.js";
import { registerEventsRoute } from "../packages/host/src/live-routes.js";
import { connectRemoteAccess } from "../packages/host/src/remote-access.js";
import { WorkChangeBus } from "../packages/host/src/work-change-bus.js";
import { onboardingPermissions } from "../packages/host/src/permission-onboarding.js";
import type { Config } from "../packages/host/src/types.js";
import { aggregateTopicCursors, ConnectionLiveMultiplexer, type MultiplexerOpenOptions } from "../apps/mobile/src/api/liveMultiplexer.js";
import { hostEntryRun } from "./fixtures/host-entry-run.js";
import { loadMutatedModule } from "./helpers/red-mutant.js";
import { listen } from "./remote-fixture.js";
import { waitFor } from "./helpers.js";

function createPrng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
    },
    int(maxExclusive: number): number {
      return Math.floor(this.next() * maxExclusive);
    },
  };
}

function assertLF1Converged(observedVersion: number | undefined, authoritativeVersion: number, label: string): void {
  assert.equal(observedVersion, authoritativeVersion, `LF-1 missed transition (${label}): observed=${observedVersion} authoritative=${authoritativeVersion}`);
}

function assertLF2NoPostRevocationLeak(
  framesAfterRevoke: readonly { kind: string; revision: number }[],
  revokedAtVersion: number,
  label: string,
): void {
  const leaked = framesAfterRevoke.filter(frame => frame.kind === "update" && frame.revision >= revokedAtVersion);
  assert.equal(leaked.length, 0, `LF-2 leaked ${leaked.length} post-revocation update frame(s) (${label})`);
}

function assertLF3CursorIsolation(
  cursors: LiveCursorMap,
  sessionA: LiveTopicV2,
  expectedSessionA: number,
  missionTopic: LiveTopicV2,
  expectedMissionCursor: string,
  openStreams: number,
  label: string,
): void {
  assert.equal(cursors[sessionA], expectedSessionA, `LF-3 cursor rewound or corrupted on ${sessionA} (${label})`);
  assert.equal(cursors[missionTopic], expectedMissionCursor, `LF-3 string cursor corrupted on ${missionTopic} (${label})`);
  assert.ok(openStreams <= MAX_EVENTS_STREAMS, `LF-3 open streams ${openStreams} exceeded cap ${MAX_EVENTS_STREAMS} (${label})`);
}

test("seeded LiveFeed v2 simulator verifies LF-1..LF-4 across subscribe cut, blackboard durability, multiplexing, and bus safety", { timeout: 60000 }, async () => {
  const seed = Number(process.env.SIM_SEED ?? 0x51a70002);
  console.log(`[live-feed-v2-sim] seed=${seed}`);
  const rng = createPrng(seed);

  const sessionA = randomUUID();
  const sessionB = randomUUID();
  const missionId = randomUUID();
  const runId = randomUUID();

  let sessionsVersion = 1;
  let teamsVersion = 1;
  let goalsVersion = 1;
  let missionsVersion = 1;
  const sessionAEvents: { seq: number; text: string }[] = [];
  let missionProgressSeq = 1;
  let blackboardSeq = 1;
  const blackboardEpoch = "epoch-1";
  let visibilityGeneration = 1;
  let largeTeams = false;
  let pauseFirstSnapshot = true;
  let releaseSnapshot!: () => void;
  const snapshotEntered = new Promise<void>(resolve => { releaseSnapshot = resolve; });
  let continueSnapshot!: () => void;
  const snapshotGate = new Promise<void>(resolve => { continueSnapshot = resolve; });

  const root = mkdtempSync(join(tmpdir(), "inf-lf-sim-"));
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const bus = new WorkChangeBus({
    assertNoActiveTx: () => {
      if (store.hasActiveTx()) throw new Error("LF-4: WorkChangeBus.publish called inside active EvidenceStore tx");
    },
  });

  const source: LiveSource = {
    async sessions() {
      const capturedVersion = sessionsVersion;
      if (pauseFirstSnapshot) {
        pauseFirstSnapshot = false;
        releaseSnapshot();
        await snapshotGate;
      }
      return { sessions: [{ id: sessionA, status: "running", seq: capturedVersion }], version: `v${capturedVersion}` };
    },
    teams() {
      if (largeTeams) {
        return { teams: [{ id: runId, payload: "x".repeat(MAX_EVENTS_EVENT_BYTES + 2048) }] };
      }
      return { teams: [{ id: runId, revision: teamsVersion }] };
    },
    async session(id) {
      return { id, status: "running", seq: sessionAEvents.length };
    },
    async events(id, after) {
      const list = id === sessionA ? sessionAEvents.filter(item => item.seq > after) : [];
      return { events: list, cursor: list.length ? list[list.length - 1]!.seq : after, more: false };
    },
    goals() {
      return { goals: [{ id: "g1", revision: goalsVersion }] };
    },
    missions() {
      return { missions: [{ id: missionId, revision: missionsVersion }] };
    },
    async missionProgress(id, cursor) {
      const currentCursor = `mp1.gen1.${id}.inst1.${missionProgressSeq}`;
      const resyncRequired = !cursor;
      return {
        missionId: id,
        generation: "gen1",
        cursor: currentCursor,
        observedAt: new Date().toISOString(),
        resync: resyncRequired ? { required: true, reason: "initial" } : { required: false },
        observations: [{
          cursor: currentCursor,
          sequence: missionProgressSeq,
          observedAt: new Date().toISOString(),
          snapshot: { mission: { id, title: "M", status: "working", revision: missionsVersion }, subtasks: [] },
        }],
        snapshot: { mission: { id, title: "M", status: "working", revision: missionsVersion }, subtasks: [] },
      };
    },
    blackboard(id) {
      return {
        runId: id,
        journalEpoch: blackboardEpoch,
        headChangeSeq: blackboardSeq,
        visibilityGeneration,
      };
    },
  };

  const feed = new LiveFeed(source, 200, { changeBus: bus, reconciliationIntervalMs: 5_000, dirtyDebounceMs: 15 });

  try {
    let publishDepth = 0;
    let listenerSawSyncStack = false;
    let busOverflowObserved = false;
    const unsubProbe = bus.subscribe(batch => {
      if (publishDepth > 0) listenerSawSyncStack = true;
      if (batch.overflowed) busOverflowObserved = true;
      store.write(tx => { tx.get("SELECT 1"); });
    });

    assert.throws(() => {
      store.write(() => {
        bus.publish({ kind: "sessions" });
      });
    }, /LF-4/, "LF-4 must reject publish inside active SQLite tx");

    const sub1Frames: LiveEmitFrame[] = [];
    const topics: LiveTopicV2[] = [
      "sessions",
      "teams",
      `session/${sessionA}`,
      "goals",
      "missions",
      `mission/${missionId}/progress`,
      `blackboard/${runId}`,
    ];
    const unsub1 = feed.subscribeV2({
      version: 2,
      topics,
      emit: frame => { sub1Frames.push(frame); },
    });

    await snapshotEntered;
    sessionsVersion += 1;
    teamsVersion += 1;
    blackboardSeq += 1;
    publishDepth += 1;
    bus.publish({ kind: "sessions" });
    bus.publish({ kind: "team", runId, projectId: "p1", revision: teamsVersion, status: "implementing", missionId });
    bus.publish({ kind: "blackboard", runId, missionId, changeSeq: blackboardSeq });
    publishDepth -= 1;
    continueSnapshot();

    await delay(140);
    assert.equal(listenerSawSyncStack, false, "LF-4 bus listener ran synchronously on publisher stack");

    const sessionUpdates = sub1Frames.filter(f => f.kind === "update" && f.topic === "sessions");
    assert.ok(sessionUpdates.length >= 2, "LF-1 stale pre-pause snapshot v1 must be followed by v2 after subscribe cut");
    assert.equal((sessionUpdates[0]!.data as { version: string }).version, "v1");
    assertLF1Converged(
      Number((sessionUpdates[sessionUpdates.length - 1]!.data as { version: string }).version.slice(1)),
      sessionsVersion,
      "sessions-during-cut",
    );

    const lastTeams = [...sub1Frames].reverse().find(f => f.kind === "update" && f.topic === "teams");
    assert.ok(lastTeams && lastTeams.kind === "update");
    assertLF1Converged(
      (lastTeams.data as { teams: { revision: number }[] }).teams[0]!.revision,
      teamsVersion,
      "teams-during-cut",
    );

    for (let step = 0; step < 25; step += 1) {
      const pick = rng.int(5);
      if (pick === 0) {
        goalsVersion += 1;
        bus.publish({ kind: "goal", goalId: "g1", projectId: "p1", revision: goalsVersion, status: "running" });
      } else if (pick === 1) {
        missionsVersion += 1;
        missionProgressSeq += 1;
        bus.publish({ kind: "mission", missionId, groupId: "grp1", revision: missionsVersion, status: "working" });
      } else if (pick === 2) {
        sessionAEvents.push({ seq: sessionAEvents.length + 1, text: `line-${step}` });
        bus.publish({ kind: "session", sessionId: sessionA, seq: sessionAEvents.length });
      } else if (pick === 3) {
        blackboardSeq += 1;
        bus.publish({ kind: "blackboard", runId, changeSeq: blackboardSeq });
      } else {
        visibilityGeneration += 1;
        bus.publish({ kind: "authority", scope: "context-self", generation: visibilityGeneration });
      }
      assert.equal(listenerSawSyncStack, false, `LF-4 sync stack violated at step ${step}`);
      await delay(10);
      for (const frame of sub1Frames) {
        if (frame.kind === "update" && typeof frame.cursor === "number") {
          assert.ok(frame.cursor >= 0, `LF-3 negative cursor at step ${step}`);
        }
      }
    }

    largeTeams = true;
    teamsVersion += 1;
    bus.publish({ kind: "team", runId, projectId: "p1", revision: teamsVersion, status: "implementing" });
    await delay(80);
    assert.ok(
      sub1Frames.some(f => f.kind === "resync" && f.topic === "teams" && f.reason === "payload-too-large"),
      "v2 oversized teams update must emit payload-too-large resync",
    );
    largeTeams = false;
    teamsVersion += 1;
    bus.publish({ kind: "team", runId, projectId: "p1", revision: teamsVersion, status: "implementing" });

    for (let i = 0; i < 4_200; i += 1) {
      bus.publish({ kind: "session", sessionId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` });
    }
    await delay(30);
    assert.equal(busOverflowObserved, true, "WorkChangeBus overflow latch must trip past 4,096 keys");

    await delay(140);
    const finalGoal = [...sub1Frames].reverse().find(f => f.kind === "update" && f.topic === "goals");
    assert.ok(finalGoal && finalGoal.kind === "update");
    assertLF1Converged(
      (finalGoal.data as { goals: { revision: number }[] }).goals[0]!.revision,
      goalsVersion,
      "final-goals",
    );
    const finalBb = [...sub1Frames].reverse().find(f => f.kind === "update" && f.topic === `blackboard/${runId}`);
    assert.ok(finalBb && finalBb.kind === "update");
    assertLF1Converged(
      (finalBb.data as { headChangeSeq: number }).headChangeSeq,
      blackboardSeq,
      "final-blackboard",
    );

    const openedCalls: MultiplexerOpenOptions[] = [];
    const mux = new ConnectionLiveMultiplexer(
      async options => {
        openedCalls.push(options);
        return { close() {} };
      },
      { getVersion: () => 2, coalesceMs: 10 },
    );

    const topicA = `session/${sessionA}` as LiveTopicV2;
    const topicB = `session/${sessionB}` as LiveTopicV2;
    const missionTopic = `mission/${missionId}/progress` as LiveTopicV2;
    const missionCursor = `mp1.gen1.${missionId}.inst1.42`;
    const subA = mux.subscribe({
      id: "consumer-A",
      topics: [topicA, missionTopic, "teams"],
      cursors: () => ({ [topicA]: 500, [missionTopic]: missionCursor }),
      onEvent() {},
      onClose() {},
      onOpen() {},
      onRestart() {},
    });
    await subA.ready;

    const subB = mux.subscribe({
      id: "consumer-B",
      topics: [topicB],
      cursors: () => ({ [topicB]: 0 }),
      onEvent() {},
      onClose() {},
      onOpen() {},
      onRestart() {},
    });
    await subB.ready;
    const latestOpen = openedCalls[openedCalls.length - 1]!;
    assertLF3CursorIsolation(latestOpen.cursors ?? {}, topicA, 500, missionTopic, missionCursor, mux.openStreamCount, "mux-with-B");
    assert.equal(latestOpen.cursors?.[topicB], 0);

    const opensBeforeSnapshotJoin = openedCalls.length;
    const resyncsForLateSnapshot: { topic: string; reason: string }[] = [];
    const subLateSnapshot = mux.subscribe({
      id: "consumer-late-snapshot",
      topics: ["teams"],
      cursors: () => ({}),
      onEvent() {},
      onResync: event => resyncsForLateSnapshot.push(event),
      onClose() {},
      onOpen() {},
      onRestart() {},
    });
    await subLateSnapshot.ready;
    assert.equal(openedCalls.length, opensBeforeSnapshotJoin, "M2 snapshot-only join must reuse open stream");
    assert.ok(
      resyncsForLateSnapshot.some(item => item.topic === "teams" && item.reason === "initial"),
      "M2 late consumer joining existing snapshot topic must receive initial resync",
    );
    subLateSnapshot.close();

    const opensBeforeLowerJoin = openedCalls.length;
    const subLate = mux.subscribe({
      id: "consumer-late",
      topics: [topicA],
      cursors: () => ({ [topicA]: 0 }),
      onEvent() {},
      onClose() {},
      onOpen() {},
      onRestart() {},
    });
    await subLate.ready;
    assert.ok(openedCalls.length > opensBeforeLowerJoin, "M2 consumer joining existing topic at cursor 0 must trigger reopen");
    assert.equal(openedCalls[openedCalls.length - 1]!.cursors?.[topicA], 0, "M2 reopened cursor must rewind to min required cursor 0");
    subLate.close();

    const extraSubs = [];
    for (let i = 0; i < 25; i += 1) {
      const sid = randomUUID();
      extraSubs.push(mux.subscribe({
        id: `extra-${i}`,
        topics: [`session/${sid}`],
        cursors: () => ({ [`session/${sid}`]: i }),
        onEvent() {},
        onClose() {},
        onOpen() {},
        onRestart() {},
      }));
    }
    await Promise.all(extraSubs.map(item => item.ready));
    assert.ok(mux.openStreamCount <= MAX_EVENTS_STREAMS, "LF-3 open streams must never exceed MAX_EVENTS_STREAMS");
    for (const item of extraSubs) item.close();
    subB.close();
    subA.close();
    mux.closeAll();

    unsub1();
    unsubProbe();
  } finally {
    feed.close();
    bus.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("LF-2 production live authority revokes streams on token removal and role downgrade, and Blackboard H8 advances watermarks and preserves rollback honesty", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-lf2-prod-"));
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const bus = new WorkChangeBus();
  const bb = new Blackboard(store, { changeBus: bus });
  const bbRun = randomUUID();

  const tokenOwner = randomBytes(32).toString("base64url");
  const tokenOwnerHash = hashToken(tokenOwner);
  const tokenCtrl = randomBytes(32).toString("base64url");
  const tokenCtrlHash = hashToken(tokenCtrl);
  const machineId = randomUUID();
  let teamRev = 1;
  let authorityGeneration = 1;

  const config = {
    origin: "http://127.0.0.1",
    port: 0,
    environment: "local",
    machine: { id: machineId, label: "Auth test host" },
    remote: { enabled: true },
    tokens: [
      { id: "dev-owner", label: "owner", role: "owner" as const, hash: tokenOwnerHash },
      { id: "dev-ctrl", label: "ctrl", role: "controller" as const, hash: tokenCtrlHash },
    ],
  } as Config;

  const live = new LiveFeed(
    {
      sessions: async () => ({ sessions: [] }),
      teams: () => ({ teams: [{ id: bbRun, revision: teamRev }] }),
      session: async id => ({ id }),
      events: async (_id, after) => ({ events: [], cursor: after, more: false }),
      blackboard: id => bb.liveWatermark(id),
    },
    200,
    { changeBus: bus, dirtyDebounceMs: 10 },
  );

  const app = express();
  const eventStreamCounts = new Map<string, number>();
  const authenticate = (req: express.Request) => {
    const raw = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!raw) return undefined;
    const h = hashToken(raw);
    const match = config.tokens.find(entry => entry.hash === h);
    return match ? { id: match.id, role: match.role, hash: match.hash } : undefined;
  };
  app.use((req, res, next) => {
    const auth = authenticate(req);
    if (!auth) return void res.status(401).json({ error: "unauthorized" });
    res.locals.authCredentialHash = auth.hash;
    res.locals.deviceId = auth.id;
    res.locals.role = auth.role;
    next();
  });
  app.get("/api/me", (_req, res) => {
    res.json({ role: res.locals.role, machine: { id: machineId, label: "Auth test host" }, capabilities: { liveEvents: 2, operationCorrelation: 1 } });
  });
  const eventsRoute = registerEventsRoute(app, {
    live,
    eventStreamCounts,
    authenticateRequest: authenticate,
    currentAuthorityGeneration: () => authorityGeneration,
    checkAuthority: (_req, admitted, stillAuthenticated) => () => {
      if (!stillAuthenticated()) return { ok: false, reason: "policy-changed", revoke: true };
      const current = config.tokens.find(entry => entry.id === admitted.id && entry.hash === admitted.hash);
      if (!current || current.role !== admitted.role) return { ok: false, reason: "policy-changed", revoke: true };
      return { ok: true, visibilityGeneration: authorityGeneration };
    },
  });
  const server = createServer(app);
  const closeRemote = connectRemoteAccess(server, config);
  const url = await listen(server);
  const ownerClient = createRemoteClient({ url, token: tokenOwner });
  const ctrlClient = createRemoteClient({ url, token: tokenCtrl });

  try {
    const fixtureRun = { ...hostEntryRun(), id: bbRun };
    assert.equal(bb.mirror(fixtureRun), true);
    const mirroredEntries = bb.list(bbRun).entries;
    assert.ok(mirroredEntries.length > 0);
    const bbEntry = mirroredEntries[0]!;
    const beforeWithdraw = bb.liveWatermark(bbRun);
    assert.ok(beforeWithdraw.headChangeSeq >= 1);
    assert.equal(bb.withdraw(bbRun, bbEntry.entryId), "withdrawn");
    const afterWithdraw = bb.liveWatermark(bbRun);
    assert.ok(afterWithdraw.headChangeSeq > beforeWithdraw.headChangeSeq, "H8 withdraw must advance durable change_seq");
    assert.ok(afterWithdraw.visibilityGeneration > beforeWithdraw.visibilityGeneration, "H8 withdraw must advance visibilityGeneration");
    bb.noteVisibilityChange(bbRun);
    const afterVis = bb.liveWatermark(bbRun);
    assert.ok(afterVis.visibilityGeneration > afterWithdraw.visibilityGeneration, "H8 visibility change must advance visibilityGeneration");

    await delay(25);
    const deleteHints: unknown[] = [];
    const unsubHints = bus.subscribe(batch => {
      for (const change of batch.changes) {
        if (change.hint.kind === "blackboard" && change.hint.runId === bbRun) deleteHints.push(change.hint);
      }
    });
    store.write(tx => {
      tx.exec("CREATE TRIGGER fail_bb_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'simulated-delete-failure'); END;");
    });
    assert.equal(store.deleteRun(bbRun), false, "H8 trigger abort must cause deleteRun to return false");
    await delay(30);
    assert.equal(deleteHints.length, 0, "H8 rolled-back deleteRun must not publish blackboard hint");
    assert.notEqual(bb.liveWatermark(bbRun).deleted, true, "H8 rolled-back deleteRun must not mark deletedRuns");
    store.write(tx => { tx.exec("DROP TRIGGER fail_bb_delete;"); });
    unsubHints();

    const ownerFramesAfterRevoke: { kind: string; revision: number }[] = [];
    let ownerRevoked = false;
    let ownerClosed = false;
    const ownerEvents: number[] = [];
    const ownerStream = await ownerClient.openEvents({
      version: 2,
      topics: ["teams"],
      onEvent: e => {
        const rev = (e.data as { teams: { revision: number }[] }).teams[0]!.revision;
        ownerEvents.push(rev);
        if (ownerRevoked) ownerFramesAfterRevoke.push({ kind: "update", revision: rev });
      },
      onClose: () => { ownerClosed = true; },
    });

    const ctrlFramesAfterDowngrade: { kind: string; revision: number }[] = [];
    let ctrlDowngraded = false;
    let ctrlClosed = false;
    const ctrlEvents: number[] = [];
    const ctrlStream = await ctrlClient.openEvents({
      version: 2,
      topics: ["teams"],
      onEvent: e => {
        const rev = (e.data as { teams: { revision: number }[] }).teams[0]!.revision;
        ctrlEvents.push(rev);
        if (ctrlDowngraded) ctrlFramesAfterDowngrade.push({ kind: "update", revision: rev });
      },
      onClose: () => { ctrlClosed = true; },
    });

    await waitFor(async () => ownerEvents.length > 0 && ctrlEvents.length > 0, Boolean, 5000);

    ownerRevoked = true;
    config.tokens = config.tokens.filter(t => t.id !== "dev-owner");
    authorityGeneration += 1;
    teamRev = 2;
    bus.publish({ kind: "authority", scope: "device-auth", generation: authorityGeneration });
    bus.publish({ kind: "teams" });
    await waitFor(async () => ownerClosed, Boolean, 5000);
    assertLF2NoPostRevocationLeak(ownerFramesAfterRevoke, 2, "production-token-revoked");

    ctrlDowngraded = true;
    config.tokens = config.tokens.map(t => (t.id === "dev-ctrl" ? { ...t, role: "viewer" as const } : t));
    authorityGeneration += 1;
    teamRev = 3;
    bus.publish({ kind: "authority", scope: "device-auth", generation: authorityGeneration });
    bus.publish({ kind: "teams" });
    await waitFor(async () => ctrlClosed, Boolean, 5000);
    assertLF2NoPostRevocationLeak(ctrlFramesAfterDowngrade, 3, "production-role-downgraded");

    ownerStream.close();
    ctrlStream.close();
  } finally {
    ownerClient.close();
    ctrlClient.close();
    eventsRoute.closeAll();
    live.close();
    bus.close();
    closeRemote();
    server.closeAllConnections();
    server.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("H6/M5/M4 mid-read authority change discards stale snapshots, authoritative deletion clears topic state once, and delegation/search visibility changes trigger invalidation", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-lf-h6m5m4-"));
  const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
  const bus = new WorkChangeBus();
  let authGen = 1;
  let teamState = "pre-change";
  let pauseRead = true;
  let onReadEntered!: () => void;
  const readEntered = new Promise<void>(resolve => { onReadEntered = resolve; });
  let releaseRead!: () => void;
  const readGate = new Promise<void>(resolve => { releaseRead = resolve; });

  const sessDeleted = randomUUID();
  const sessTransient = randomUUID();
  const missionDeleted = randomUUID();
  let deleteSession = false;
  let failTransient = false;
  let deleteMission = false;

  const feed = new LiveFeed(
    {
      authorityGeneration: () => authGen,
      sessions: async () => ({ sessions: [] }),
      async teams() {
        const snap = teamState;
        if (pauseRead) {
          pauseRead = false;
          onReadEntered();
          await readGate;
        }
        return { teams: [{ id: "t1", marker: snap }] };
      },
      async session(id) {
        if (id === sessDeleted && deleteSession) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        if (id === sessTransient && failTransient) throw new Error("temporary-io-error");
        return { id, status: "running", seq: 1 };
      },
      async events(_id, after) {
        return { events: [], cursor: after, more: false };
      },
      async missionProgress(id, cursor) {
        if (id === missionDeleted && deleteMission) throw Object.assign(new Error("not found"), { status: 404 });
        const cur = `mp1.g.${id}.i.1`;
        return {
          missionId: id,
          generation: "g",
          cursor: cur,
          observedAt: new Date().toISOString(),
          resync: !cursor ? { required: true, reason: "initial" } : { required: false },
          observations: [],
          snapshot: { mission: { id, title: "M", status: "working", revision: 1 }, subtasks: [] },
        };
      },
    },
    200,
    { changeBus: bus, reconciliationIntervalMs: 5_000, dirtyDebounceMs: 10 },
  );

  try {
    const sub1Frames: LiveEmitFrame[] = [];
    const sub2Frames: LiveEmitFrame[] = [];
    const unsub1 = feed.subscribeV2({ version: 2, topics: ["teams"], emit: f => sub1Frames.push(f) });
    await readEntered;

    const unsub2 = feed.subscribeV2({ version: 2, topics: ["teams"], emit: f => sub2Frames.push(f) });
    authGen += 1;
    teamState = "post-change";
    releaseRead();
    await waitFor(
      async () => sub2Frames,
      frames => frames.some(f => f.kind === "update" && (f.data as { teams: { marker: string }[] }).teams[0]?.marker === "post-change"),
      5000,
    );
    await waitFor(
      async () => sub1Frames,
      frames => frames.some(f => f.kind === "update" && (f.data as { teams: { marker: string }[] }).teams[0]?.marker === "post-change"),
      5000,
    );
    assert.equal(
      sub1Frames.some(f => f.kind === "update" && (f.data as { teams: { marker: string }[] }).teams[0]?.marker === "pre-change"),
      false,
      "H6 stale pre-authority-change snapshot must be discarded",
    );
    assert.equal(
      sub2Frames.some(f => f.kind === "update" && (f.data as { teams: { marker: string }[] }).teams[0]?.marker === "pre-change"),
      false,
      "H6 mid-read joining listener must never receive pre-change snapshot",
    );
    unsub1();
    unsub2();

    const v2Frames: LiveEmitFrame[] = [];
    const v1Frames: LiveEmitFrame[] = [];
    const unsubV2 = feed.subscribeV2({
      version: 2,
      topics: [`session/${sessDeleted}`, `session/${sessTransient}`, `mission/${missionDeleted}/progress`],
      emit: f => v2Frames.push(f),
    });
    const unsubV1 = feed.subscribeV2({
      version: 1,
      topics: [`session/${sessDeleted}`],
      emit: f => v1Frames.push(f),
    });
    await waitFor(async () => v2Frames.filter(f => f.kind === "update").length >= 3, Boolean, 5000);

    deleteSession = true;
    failTransient = true;
    deleteMission = true;
    feed.notifyDirty([`session/${sessDeleted}`, `session/${sessTransient}`, `mission/${missionDeleted}/progress`]);
    await waitFor(
      async () => v2Frames.filter(f => f.kind === "resync" && f.reason === "entity-deleted").length,
      n => n === 2,
      5000,
    );
    feed.notifyDirty([`session/${sessDeleted}`, `mission/${missionDeleted}/progress`]);
    await delay(60);
    assert.equal(
      v2Frames.filter(f => f.kind === "resync" && f.reason === "entity-deleted").length,
      2,
      "M5 entity-deleted must emit once per deleted topic",
    );
    assert.equal(
      v2Frames.some(f => f.kind === "resync" && f.topic === `session/${sessTransient}`),
      false,
      "M5 transient read error must not emit entity-deleted",
    );
    assert.equal(v1Frames.some(f => f.kind === "resync"), false, "H5/M5 v1 must never receive resync");
    assert.ok(
      v1Frames.some(f => f.kind === "update" && f.topic === "refetch"),
      "M5 v1 receives refetch update for authoritative deletion",
    );
    unsubV2();
    unsubV1();

    const authDelFrames: LiveEmitFrame[] = [];
    const bbDelId = randomUUID();
    const unsubDelDedup = feed.subscribeV2({
      version: 2,
      topics: [`session/${sessDeleted}`, `blackboard/${bbDelId}`],
      checkAuthority: topic => topic === `session/${sessDeleted}` ? { ok: false, reason: "entity-deleted" } : { ok: true },
      emit: f => authDelFrames.push(f),
    });
    await waitFor(async () => authDelFrames.filter(f => f.kind === "resync" && f.reason === "entity-deleted").length, n => n >= 1, 5000);
    feed.notifyDirty([`session/${sessDeleted}`]);
    await delay(50);
    assert.equal(authDelFrames.filter(f => f.kind === "resync" && f.reason === "entity-deleted" && f.topic === `session/${sessDeleted}`).length, 1, "entity-deleted from checkAuthority must emit once");
    unsubDelDedup();

    let delegationChanges = 0;
    const mockDelegation = {
      coverProject: () => ({ covered: true as const, workspaceId: "ws-1" }),
      optOut: () => ({ covered: false as const, reason: "opt-out" as const }),
    };
    onboardingPermissions(mockDelegation, "proj-1", { requestId: randomUUID(), team: {}, permissionOptOut: true }, { deviceId: "owner-1" }, () => { delegationChanges += 1; }).beforeWrite?.();
    assert.equal(delegationChanges, 1, "M4 onboardingPermissions optOut must invoke authority change callback");
    onboardingPermissions(mockDelegation, "proj-1", { requestId: randomUUID(), team: { permissions: { mode: "delegated" } } }, { deviceId: "owner-1" }, () => { delegationChanges += 1; }).after(true);
    assert.equal(delegationChanges, 2, "M4 onboardingPermissions coverProject must invoke authority change callback");

    const bb = new Blackboard(store, { changeBus: bus });
    const runId = randomUUID();
    const baseRun = { ...hostEntryRun(), id: runId, searches: [{ id: "search-1", decisionKey: "t1", mode: "live" as const, contestants: [{ memberId: "m-hidden" }] }] };
    bb.mirror(baseRun as never);
    const visBefore = bb.liveWatermark(runId).visibilityGeneration;
    bb.mirror({ ...baseRun, searches: [] } as never);
    const visAfter = bb.liveWatermark(runId).visibilityGeneration;
    assert.ok(visAfter > visBefore, "M4 Blackboard.mirror must advance visibilityGeneration when privateSearchAuthors changes");
    const bbFeed = new LiveFeed({ sessions: async () => ({ sessions: [] }), teams: () => ({ teams: [] }), session: async id => ({ id }), events: async (_id, after) => ({ events: [], cursor: after, more: false }), blackboard: id => ({ runId: id, journalEpoch: "e1", headChangeSeq: 1, visibilityGeneration: 1, deleted: true }) }, 200, { changeBus: bus, dirtyDebounceMs: 10 });
    const bbDelFrames: LiveEmitFrame[] = [];
    const unsubBb = bbFeed.subscribeV2({ version: 2, topics: [`blackboard/${runId}`], emit: f => bbDelFrames.push(f) });
    await waitFor(async () => bbDelFrames.length, n => n >= 1, 5000);
    bbFeed.notifyDirty([`blackboard/${runId}`]);
    await delay(50);
    assert.equal(bbDelFrames.filter(f => f.kind === "resync" && f.reason === "entity-deleted").length, 1, "blackboard deleted invalidation must emit once");
    unsubBb();
    bbFeed.close();
  } finally {
    feed.close();
    bus.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("red mutants M-LF-1..M-LF-4 mutate real production code paths and fail their shared target invariants", { timeout: 60000 }, async () => {
  const cleanups: (() => void)[] = [];
  try {
    const mLf1Loaded = await loadMutatedModule<typeof import("../packages/host/src/live.js")>(
      "packages/host/src/live.ts",
      [{
        target: `  private onChangeBatch(batch: WorkChangeBatch): void {
    if (!this.listeners.size) return;`,
        replacement: `  private onChangeBatch(batch: WorkChangeBatch): void {
    if (!this.listeners.size || this.ticking) return;`,
      }],
    );
    cleanups.push(mLf1Loaded.cleanup);
    const m1Bus = new WorkChangeBus();
    let m1Version = 1;
    let m1Pause = true;
    let m1Entered!: () => void;
    const m1EnteredPromise = new Promise<void>(resolve => { m1Entered = resolve; });
    let m1Release!: () => void;
    const m1Gate = new Promise<void>(resolve => { m1Release = resolve; });
    const m1Feed = new mLf1Loaded.mod.LiveFeed(
      {
        async sessions() {
          const v = m1Version;
          if (m1Pause) { m1Pause = false; m1Entered(); await m1Gate; }
          return { sessions: [{ id: "s1", status: "running", seq: v }], version: `v${v}` };
        },
        teams: () => ({ teams: [] }),
        session: async id => ({ id }),
        events: async (_id, after) => ({ events: [], cursor: after, more: false }),
      },
      5000,
      { changeBus: m1Bus, reconciliationIntervalMs: 60_000, dirtyDebounceMs: 10 },
    );
    try {
      const observed: number[] = [];
      const unsub = m1Feed.subscribeV2({
        version: 2,
        topics: ["sessions"],
        emit: f => {
          if (f.kind === "update" && f.topic === "sessions") {
            observed.push(Number((f.data as { version: string }).version.slice(1)));
          }
        },
      });
      await m1EnteredPromise;
      m1Version = 2;
      m1Bus.publish({ kind: "sessions" });
      await delay(30);
      m1Release();
      await delay(80);
      unsub();
      assert.throws(
        () => assertLF1Converged(observed.at(-1), m1Version, "M-LF-1"),
        /LF-1 missed transition/,
        "M-LF-1 mutated production LiveFeed dropping in-tick changes must violate LF-1",
      );
    } finally {
      m1Feed.close();
      m1Bus.close();
    }

    const mLf2Loaded = await loadMutatedModule<typeof import("../packages/host/src/live-routes.js")>(
      "packages/host/src/live-routes.ts",
      [
        {
          target: 'if (!stillAuthenticated()) { terminate("auth-revoked"); return false; }',
          replacement: 'if (false && !stillAuthenticated()) { terminate("auth-revoked"); return false; }',
        },
        {
          target: `      authCheck = setInterval(() => {
        if (!stillAuthenticated()) terminate("auth-revoked");
      }, 1000);`,
          replacement: "      authCheck = setInterval(() => {}, 1000);",
        },
      ],
    );
    cleanups.push(mLf2Loaded.cleanup);
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);
    const m2Bus = new WorkChangeBus();
    let teamRev = 1;
    const m2Feed = new LiveFeed(
      {
        sessions: async () => ({ sessions: [] }),
        teams: () => ({ teams: [{ id: "t1", revision: teamRev }] }),
        session: async id => ({ id }),
        events: async (_id, after) => ({ events: [], cursor: after, more: false }),
      },
      200,
      { changeBus: m2Bus, dirtyDebounceMs: 10 },
    );
    const app = express();
    const counts = new Map<string, number>();
    let activeTokens = [{ id: "owner", role: "owner" as const, hash: tokenHash }];
    const authReq = (req: express.Request) => {
      const raw = req.headers.authorization?.replace(/^Bearer\s+/i, "");
      const match = raw ? activeTokens.find(t => t.hash === hashToken(raw)) : undefined;
      return match ? { id: match.id, role: match.role, hash: match.hash } : undefined;
    };
    app.use((req, res, next) => {
      const match = authReq(req);
      if (!match) return void res.status(401).json({ error: "unauthorized" });
      res.locals.authCredentialHash = match.hash;
      next();
    });
    const m2Route = mLf2Loaded.mod.registerEventsRoute(app, {
      live: m2Feed,
      eventStreamCounts: counts,
      authenticateRequest: authReq,
    });
    const server = createServer(app);
    const url = await listen(server);
    try {
      const controller = new AbortController();
      const response = await fetch(`${url}/api/events?v=2&topics=teams`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      assert.equal(response.status, 200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const postRevokeFrames: { kind: string; revision: number }[] = [];
      let tokenRevoked = false;
      let buf = "";
      const readLoop = (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let idx = buf.indexOf("\n\n");
            while (idx !== -1) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              const dataLine = block.split("\n").find(l => l.startsWith("data:"));
              if (dataLine && tokenRevoked) {
                const parsed = JSON.parse(dataLine.slice(5).trim()) as { data?: { teams?: { revision: number }[] } };
                const rev = parsed.data?.teams?.[0]?.revision ?? 0;
                if (rev > 0) postRevokeFrames.push({ kind: "update", revision: rev });
              }
              idx = buf.indexOf("\n\n");
            }
          }
        } catch {}
      })();
      await delay(60);
      tokenRevoked = true;
      activeTokens = [];
      teamRev = 2;
      m2Bus.publish({ kind: "teams" });
      await delay(80);
      controller.abort();
      await readLoop;
      assert.throws(
        () => assertLF2NoPostRevocationLeak(postRevokeFrames, 2, "M-LF-2"),
        /LF-2 leaked/,
        "M-LF-2 mutated production live-routes.ts skipping stillAuthenticated must violate LF-2",
      );
    } finally {
      m2Route.closeAll();
      m2Feed.close();
      m2Bus.close();
      server.closeAllConnections();
      server.close();
    }

    const mLf3Loaded = await loadMutatedModule<typeof import("../apps/mobile/src/api/liveMultiplexer.js")>(
      "apps/mobile/src/api/liveMultiplexer.ts",
      [{
        target: "      for (const consumer of matching) {",
        replacement: "      for (const consumer of consumers) {",
      }],
    );
    cleanups.push(mLf3Loaded.cleanup);
    const sessionA = `session/${randomUUID()}` as LiveTopicV2;
    const sessionB = `session/${randomUUID()}` as LiveTopicV2;
    const missionTopic = `mission/${randomUUID()}/progress` as LiveTopicV2;
    const m3Opens: MultiplexerOpenOptions[] = [];
    const m3Mux = new mLf3Loaded.mod.ConnectionLiveMultiplexer(
      async options => { m3Opens.push(options); return { close() {} }; },
      { getVersion: () => 2, coalesceMs: 10 },
    );
    const m3A = m3Mux.subscribe({
      id: "m3-A",
      topics: [sessionA, missionTopic],
      cursors: () => ({ [sessionA]: 500, [missionTopic]: "mp1.g.m.i.7" }),
      onEvent() {}, onClose() {}, onOpen() {}, onRestart() {},
    });
    const m3B = m3Mux.subscribe({
      id: "m3-B",
      topics: [sessionB],
      cursors: () => ({ [sessionB]: 0 }),
      onEvent() {}, onClose() {}, onOpen() {}, onRestart() {},
    });
    await Promise.all([m3A.ready, m3B.ready]);
    const m3Cursors = m3Opens[m3Opens.length - 1]!.cursors ?? {};
    m3A.close();
    m3B.close();
    m3Mux.closeAll();
    assert.throws(
      () => assertLF3CursorIsolation(m3Cursors, sessionA, 500, missionTopic, "mp1.g.m.i.7", 1, "M-LF-3"),
      /LF-3 cursor rewound/,
      "M-LF-3 mutated production liveMultiplexer.ts must violate LF-3",
    );

    const mLf4Loaded = await loadMutatedModule<typeof import("../packages/host/src/work-change-bus.js")>(
      "packages/host/src/work-change-bus.ts",
      [
        { target: "this.assertNoActiveTx?.();", replacement: "void 0;" },
        { target: "queueMicrotask(() => this.drain(0));", replacement: "this.drain(0);" },
      ],
    );
    cleanups.push(mLf4Loaded.cleanup);
    const root = mkdtempSync(join(tmpdir(), "inf-lf-m4-"));
    const store = new EvidenceStore({ databasePath: join(root, "evidence.sqlite3"), vaultKey: randomBytes(32) });
    const m4Bus = new mLf4Loaded.mod.WorkChangeBus({
      assertNoActiveTx: () => { if (store.hasActiveTx()) throw new Error("LF-4: active tx"); },
    });
    try {
      let depth = 0;
      let sawSync = false;
      let nestedError: unknown;
      m4Bus.subscribe(() => {
        if (depth > 0) sawSync = true;
        try { store.write(tx => { tx.get("SELECT 1"); }); } catch (error) { nestedError = error; }
      });
      depth += 1;
      m4Bus.publish({ kind: "sessions" });
      depth -= 1;
      assert.equal(sawSync, true, "M-LF-4 mutated production WorkChangeBus must deliver synchronously on publisher stack");
      store.write(() => { m4Bus.publish({ kind: "sessions" }); });
      assert.match(String(nestedError), /nested|already|transaction|write/i, "M-LF-4 mutated WorkChangeBus publishing inside tx causes nested-write failure instead of LF-4 guard");
    } finally {
      m4Bus.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    for (const cleanup of cleanups) cleanup();
  }
});
