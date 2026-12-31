import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  BLACKBOARD_READ_VERSION,
  MAX_MEMBER_ENTRIES,
  type MemberPostRecord,
} from "../packages/host/src/evidence/blackboard.js";
import {
  MissionProjectionError,
  type MissionEntryHead,
  type MissionEntrySyncResponse,
} from "../packages/host/src/evidence/blackboard-mission.js";
import {
  SYNC_TOKEN_DOMAIN,
  type EntrySyncResponse,
  type RunSyncTokenPayload,
} from "../packages/host/src/evidence/blackboard-sync.js";
import type { EntryHead } from "../packages/host/src/evidence/entry-types.js";
import { buildEntryVisibility } from "../packages/host/src/evidence/entry-visibility.js";
import { EvidenceReader } from "../packages/host/src/evidence/reader.js";
import type { EvidenceDb } from "../packages/host/src/evidence/types.js";
import { HookPayloadError } from "../packages/host/src/hooks.js";
import type { Mission } from "../packages/host/src/mission-types.js";
import { createEntryRoute } from "../packages/host/src/team-entry-route.js";
import type { TeamMember, TeamRun } from "../packages/host/src/team-types.js";
import {
  assertB1JournalExactness,
  assertB5VisibilityParity,
  buildContract,
  buildFinding,
  buildHandoff,
  createSimEnvironment,
  decodeMissionCursorSeq,
  decodeRunCursorSeq,
  envelopeFor,
  makeSimRun,
  readJournalSnapshot,
  referenceMissionEntries,
  referenceRunEntries,
  verifyV2Migration,
  type MissionClientState,
  type MutantKind,
  type RunClientState,
  type SimRunSlot,
} from "./blackboard-sim-harness.js";

const DEFAULT_SEEDS = 30;
const ONLY = process.env.BLACKBOARD_SIM_SEED;
const COUNT = Number(process.env.BLACKBOARD_SIM_SEEDS ?? DEFAULT_SEEDS);
const BASE_SEED = Number(process.env.BLACKBOARD_SIM_BASE ?? 1);
const SEEDS = ONLY === undefined ? Array.from({ length: COUNT }, (_, index) => BASE_SEED + index) : [Number(ONLY)];
assert.ok(SEEDS.length > 0 && SEEDS.every(Number.isSafeInteger), "BLACKBOARD_SIM_SEED, BLACKBOARD_SIM_SEEDS and BLACKBOARD_SIM_BASE take integers");

function runSeed(seed: number, mutant: MutantKind = "none"): void {
  const tag = `seed=${seed} mutant=${mutant}`;
  verifyV2Migration(tag, seed, mutant);

  const env = createSimEnvironment(seed, mutant);
  const { r } = env;
  const missionId = r.uuid();
  const missionRunCount = r.int(2, 3);
  const projectOrder = ["proj-a", "proj-b", "proj-c"].slice(0, missionRunCount);
  const slots: SimRunSlot[] = [];

  const makeCheck = (run: TeamRun, label: string) => ({
    command: { command: "sim-check", args: [label] },
    status: "passed" as const,
    headCommit: run.baseCommit,
    startedAt: env.nowIso(),
    finishedAt: env.nowIso(),
    exitCode: 0,
    output: `${label}\n`,
    revision: run.revision,
    round: 0,
  });

  const createSlot = (projectId: string, mId: string | undefined, subtaskId?: string): SimRunSlot => {
    const run = makeSimRun(r, projectId, mId, env.nowIso());
    run.checks.push(makeCheck(run, `init-${projectId}`));
    assert.equal(env.board.mirror(run), true, `${tag}: initial mirror failed`);
    const implA = run.members.find(m => m.role === "implementer" && m.taskId === "a")!;
    const implB = run.members.find(m => m.role === "implementer" && m.taskId === "b")!;
    assert.equal(env.board.recordLaunch(run, implA, { launchSeq: 0, promptBytes: 500, contextBytes: 1000 }), true);
    assert.equal(env.board.recordLaunch(run, implB, { launchSeq: 0, promptBytes: 500, contextBytes: 1000 }), true);
    const reader = new EvidenceReader({
      databasePath: env.dbPath,
      vaultKey: env.key,
      modules: { blackboard: BLACKBOARD_READ_VERSION },
    });
    const routeReader = mutant === "M6-pending-bypass-withdraw"
      ? ({
          read: <T>(fn: (db: EvidenceDb) => T): T => reader.read(db => fn({
            ...db,
            get: <R>(sql: string, ...params: unknown[]) => {
              const row = db.get<R>(sql, ...(params as never[]));
              if (row && typeof row === "object" && "state" in row
                && (row as { state?: unknown }).state === "withdrawn"
                && sql.includes("FROM entries WHERE run_id=? AND scope='run' AND entry_id=?")) {
                return undefined;
              }
              return row;
            },
          })),
        } as unknown as EvidenceReader)
      : reader;
    const slot: SimRunSlot = {
      run,
      repoProjectId: projectId,
      subtaskId,
      deleted: false,
      postedIds: [],
      handoffCount: 0,
      searchArmed: false,
      searchIntegrated: false,
      workerPending: [],
      workerCursor: 0,
      workerSeq: 0,
      reader,
      route: createEntryRoute({
        team: {
          runId: run.id,
          memberId: implA.memberId,
          revision: implA.revision,
          role: implA.role,
          taskId: implA.taskId,
          entryTools: true,
        },
        own: () => ({ token: "sim-tok", url: "http://127.0.0.1:1/h" }),
        reader: () => routeReader,
        readRun: () => (slot.deleted ? undefined : slot.run),
        running: () => !slot.deleted,
        reported: () => false,
        append: (type, data) => {
          if (type === "team-entry") {
            slot.workerSeq += 1;
            slot.workerPending.push({
              seq: slot.workerSeq,
              at: env.nowIso(),
              envelope: data as MemberPostRecord["envelope"],
            });
          }
        },
      }),
    };
    return slot;
  };

  try {
    for (let i = 0; i < projectOrder.length; i += 1) {
      slots.push(createSlot(projectOrder[i]!, missionId, `sub-${i}`));
    }
    const soloSlot = createSlot("proj-a", undefined);
    slots.push(soloSlot);

    const mission: Mission = {
      id: missionId,
      groupId: "g-sim",
      groupName: "Sim",
      repoProjectIds: projectOrder,
      title: "Sim mission",
      objective: "Sim",
      maxSubtasks: 8,
      maxMinutes: 120,
      deadlineAt: env.nowIso(),
      revision: 1,
      status: "working",
      createdAt: env.nowIso(),
      updatedAt: env.nowIso(),
      lineup: {} as Mission["lineup"],
      subtasks: slots
        .filter(s => s.subtaskId !== undefined)
        .map(s => ({
          id: s.subtaskId!,
          title: s.subtaskId!,
          repoProjectId: s.repoProjectId,
          objective: "sub",
          size: "solo",
          parallelism: 1,
          dependsOn: [],
          status: "running",
          teamId: s.run.id,
        })),
      decisions: [],
      steering: [],
      events: [],
    };

    const initialEpoch = env.store.read(db =>
      db.get<{ value: string }>("SELECT value FROM blackboard_sync_meta WHERE key='journal_epoch'")?.value ?? "",
    );
    let expectedFloorSeq = 0;
    const liveTombstones: { changeSeq: number; atMs: number }[] = [];
    let retentionGapObserved = 0;

    const runsById = () => new Map(slots.filter(s => !s.deleted).map(s => [s.run.id, s.run]));

    let linkAB = true;
    const linkBC = projectOrder.includes("proj-c");
    const saveLocalLinks = () => {
      env.projectContexts.setLinks("proj-a", {
        expectedVersion: env.projectContexts.links("proj-a").version,
        links: linkAB ? [{ projectId: "proj-b", relationship: "uses B" }] : [],
      });
      if (linkBC) {
        env.projectContexts.setLinks("proj-b", {
          expectedVersion: env.projectContexts.links("proj-b").version,
          links: [{ projectId: "proj-c", relationship: "uses C" }],
        });
      }
    };
    saveLocalLinks();

    const runClients: RunClientState[] = [];
    for (const slot of slots) {
      runClients.push(
        {
          id: `c-owner-${slot.run.id.slice(0, 6)}`,
          runId: slot.run.id,
          deviceId: "dev-owner",
          role: "owner",
          entries: new Map(),
          checkpoint: null,
          cursor: null,
          lastScannedCursorSeq: 0,
          lastVisGen: null,
          lastEpoch: null,
          lastFloorCheck: 0,
          inFlight: false,
          inFlightEntries: new Map(),
          inFlightIsInitial: false,
          deleted: false,
          pagesThisPass: 0,
        },
        {
          id: `c-viewer-active-${slot.run.id.slice(0, 6)}`,
          runId: slot.run.id,
          deviceId: "dev-viewer",
          role: "viewer",
          filter: { kinds: ["finding", "contract"], states: ["active"] },
          entries: new Map(),
          checkpoint: null,
          cursor: null,
          lastScannedCursorSeq: 0,
          lastVisGen: null,
          lastEpoch: null,
          lastFloorCheck: 0,
          inFlight: false,
          inFlightEntries: new Map(),
          inFlightIsInitial: false,
          deleted: false,
          pagesThisPass: 0,
        },
        {
          id: `c-owner-priv-${slot.run.id.slice(0, 6)}`,
          runId: slot.run.id,
          deviceId: "dev-owner-priv",
          role: "owner",
          filter: { taskId: "a", includePrivateSearch: true },
          entries: new Map(),
          checkpoint: null,
          cursor: null,
          lastScannedCursorSeq: 0,
          lastVisGen: null,
          lastEpoch: null,
          lastFloorCheck: 0,
          inFlight: false,
          inFlightEntries: new Map(),
          inFlightIsInitial: false,
          deleted: false,
          pagesThisPass: 0,
        },
      );
    }

    const missionClients: MissionClientState[] = [
      {
        id: "mc-overview",
        deviceId: "dev-owner",
        role: "owner",
        entries: new Map(),
        checkpoint: null,
        cursor: null,
        lastScannedCursorSeq: 0,
        lastPolicyDigest: null,
        lastVisGen: null,
        inFlight: false,
        inFlightEntries: new Map(),
        inFlightIsInitial: false,
        pagesThisPass: 0,
      },
      {
        id: "mc-target-a",
        deviceId: "dev-viewer",
        role: "viewer",
        filter: { targetProjectId: "proj-a", states: ["active"] },
        entries: new Map(),
        checkpoint: null,
        cursor: null,
        lastScannedCursorSeq: 0,
        lastPolicyDigest: null,
        lastVisGen: null,
        inFlight: false,
        inFlightEntries: new Map(),
        inFlightIsInitial: false,
        pagesThisPass: 0,
      },
    ];

    const callRunSync = (
      slot: SimRunSlot,
      client: RunClientState,
      req: { checkpoint?: string; cursor?: string },
    ): EntrySyncResponse => {
      let effectiveReq = { ...req, ...(client.filter ? { filter: client.filter } : {}), limit: r.int(1, 4) };
      if (mutant === "M4-ignore-vis-gen" && (req.checkpoint || req.cursor)) {
        const raw = req.checkpoint ?? req.cursor!;
        const payload = env.store.verifyToken<RunSyncTokenPayload>(SYNC_TOKEN_DOMAIN, raw);
        const allowPriv = client.role === "owner" && client.filter?.includePrivateSearch === true;
        const liveVis = buildEntryVisibility(slot.run, { kind: "paired-client", role: client.role, includePrivateSearch: allowPriv }).visibilityGeneration;
        if (payload && payload.visibilityGeneration !== liveVis) {
          const forged = env.store.signToken(SYNC_TOKEN_DOMAIN, { ...payload, visibilityGeneration: liveVis });
          effectiveReq = {
            ...effectiveReq,
            ...(req.checkpoint ? { checkpoint: forged } : { cursor: forged }),
          };
        }
      }
      const res = env.board.syncRun(
        slot.run,
        effectiveReq,
        { kind: "paired-client", deviceId: client.deviceId, role: client.role },
      );
      if (mutant === "M2b-drop-delta-change" && !res.resync.required && !res.more && req.checkpoint) {
        const dropIdx = res.changes.findIndex(c => c.type === "upsert" || client.entries.has(c.entryId));
        if (dropIdx >= 0) {
          return { ...res, changes: res.changes.filter((_, idx) => idx !== dropIdx) };
        }
      }
      if (mutant === "M3-stall-empty-page" && res.more && res.nextCursor && res.changes.length === 0) {
        const payload = env.store.verifyToken<RunSyncTokenPayload>(SYNC_TOKEN_DOMAIN, res.nextCursor)!;
        const stalled = env.store.signToken(SYNC_TOKEN_DOMAIN, {
          ...payload,
          scannedEntrySeq: payload.phase === "initial" ? client.lastScannedCursorSeq : payload.scannedEntrySeq,
          scannedChangeSeq: payload.phase === "delta" ? client.lastScannedCursorSeq : payload.scannedChangeSeq,
        });
        return { ...res, nextCursor: stalled };
      }
      if (mutant === "M5-leak-search-remove" && !res.resync.required && slot.searchArmed && !slot.searchIntegrated && slot.challengerId) {
        const allowPriv = client.role === "owner" && client.filter?.includePrivateSearch === true;
        if (!allowPriv) {
          const hidden = env.store.read(db => db.get<{ entry_id: string }>(
            "SELECT entry_id FROM entries WHERE run_id=? AND author_member_id=? LIMIT 1",
            slot.run.id,
            slot.challengerId!,
          ));
          if (hidden) {
            return {
              ...res,
              changes: [...res.changes, { type: "remove", entryId: hidden.entry_id, changeSeq: res.headChangeSeq }],
            };
          }
        }
      }
      return res;
    };

    const advanceRunClient = (client: RunClientState, fullPass: boolean, stepTag: string) => {
      const slot = slots.find(s => s.run.id === client.runId)!;
      if (slot.deleted) {
        if (client.checkpoint && !client.deleted) {
          const res = env.board.syncRun(
            slot.run,
            { checkpoint: client.checkpoint, ...(client.filter ? { filter: client.filter } : {}) },
            { kind: "paired-client", deviceId: client.deviceId, role: client.role },
          );
          env.assertExpectedResync(`${stepTag} ${client.id}`, res.resync, "run-deleted");
          client.entries.clear();
          client.checkpoint = null;
          client.cursor = null;
          client.deleted = true;
        }
        return;
      }
      const allowPriv = client.role === "owner" && client.filter?.includePrivateSearch === true;
      const hiddenAuthors = new Set(
        allowPriv
          ? []
          : buildEntryVisibility(slot.run, { kind: "paired-client", role: client.role, includePrivateSearch: false }).privateAuthors.map(a => a.memberId),
      );
      const hiddenEntryIds = new Set(
        hiddenAuthors.size === 0
          ? []
          : env.store.read(db => db.all<{ entry_id: string; author_member_id: string | null }>(
              "SELECT entry_id, author_member_id FROM entries WHERE run_id=?",
              slot.run.id,
            )).filter(row => row.author_member_id !== null && hiddenAuthors.has(row.author_member_id)).map(row => row.entry_id),
      );

      const maxPages = 150;
      for (;;) {
        const sendingToken = client.inFlight ? client.cursor : client.checkpoint;
        const liveVis = buildEntryVisibility(slot.run, { kind: "paired-client", role: client.role, includePrivateSearch: allowPriv }).visibilityGeneration;
        const expectVisChanged = sendingToken !== null && client.lastVisGen !== null && client.lastVisGen !== liveVis;
        const expectRetentionGap = !expectVisChanged && sendingToken !== null
          && ((client.lastEpoch !== null && client.lastEpoch !== initialEpoch) || client.lastFloorCheck < expectedFloorSeq);

        const res = callRunSync(
          slot,
          client,
          client.inFlight ? { cursor: client.cursor! } : client.checkpoint ? { checkpoint: client.checkpoint } : {},
        );
        for (const change of res.changes) {
          if (hiddenEntryIds.has(change.entryId)) {
            assert.fail(`${stepTag} ${client.id}: B5: leaked hidden Search Mode entry ${change.entryId} via ${change.type}`);
          }
        }
        if (expectVisChanged) {
          env.assertExpectedResync(`${stepTag} ${client.id}`, res.resync, "visibility-changed");
          assert.equal(res.checkpoint, null, `${stepTag} ${client.id}: B4: resync must not emit checkpoint`);
        } else if (expectRetentionGap) {
          env.assertExpectedResync(`${stepTag} ${client.id}`, res.resync, "retention-gap");
          assert.equal(res.checkpoint, null, `${stepTag} ${client.id}: B4: retention-gap must not emit checkpoint`);
          retentionGapObserved += 1;
        }

        if (res.resync.required && res.resync.reason !== "initial") {
          const prevIds = [...client.entries.keys()];
          client.inFlight = false;
          client.cursor = null;
          client.checkpoint = null;
          client.lastScannedCursorSeq = 0;
          client.pagesThisPass = 0;
          if (res.resync.reason === "run-deleted") {
            client.entries.clear();
            client.deleted = true;
            return;
          }
          const fresh = new Map<string, EntryHead>();
          let cur: string | null = null;
          let lastSeq = 0;
          let pages = 0;
          let committed: string | null = null;
          for (;;) {
            pages += 1;
            if (pages > maxPages) assert.fail(`${stepTag} ${client.id}: B3: resync pass exceeded ${maxPages} pages`);
            const p = callRunSync(slot, client, cur ? { cursor: cur } : {});
            if (p.resync.required && p.resync.reason !== "initial") return;
            for (const c of p.changes) {
              if (hiddenEntryIds.has(c.entryId)) assert.fail(`${stepTag} ${client.id}: B5: leaked hidden entry on resync`);
              if (c.type === "upsert") fresh.set(c.entryId, c.head);
              else fresh.delete(c.entryId);
            }
            if (!p.more) {
              committed = p.checkpoint;
              break;
            }
            const nextSeq = decodeRunCursorSeq(env.store, p.nextCursor!);
            if (nextSeq <= lastSeq) assert.fail(`${stepTag} ${client.id}: B3: non-increasing cursor (${lastSeq} -> ${nextSeq})`);
            lastSeq = nextSeq;
            cur = p.nextCursor;
          }
          const unseen = prevIds.filter(id => !fresh.has(id));
          for (let i = 0; i < unseen.length; i += 100) {
            const curRes = env.board.currentRunEntries(
              slot.run,
              { ...(client.filter ? { filter: client.filter } : {}), entryIds: unseen.slice(i, i + 100) },
              { kind: "paired-client", deviceId: client.deviceId, role: client.role },
            );
            for (const item of curRes.results) {
              if (item.type === "upsert") {
                if (hiddenEntryIds.has(item.entryId)) assert.fail(`${stepTag} ${client.id}: B5: /current leaked hidden entry`);
                fresh.set(item.entryId, item.head);
              } else {
                fresh.delete(item.entryId);
              }
            }
          }
          client.entries = fresh;
          client.checkpoint = committed;
          client.lastVisGen = liveVis;
          client.lastEpoch = initialEpoch;
          client.lastFloorCheck = committed
            ? (env.store.verifyToken<RunSyncTokenPayload>(SYNC_TOKEN_DOMAIN, committed)?.scannedChangeSeq ?? 0)
            : 0;
          const truth = referenceRunEntries(env.board, slot.run, client.role, client.filter);
          assert.deepEqual(client.entries, truth, `${stepTag} ${client.id}: B2: client diverged after resync`);
          return;
        }

        if (!client.inFlight) {
          client.inFlight = true;
          client.inFlightIsInitial = client.checkpoint === null || (res.resync.required && res.resync.reason === "initial");
          client.inFlightEntries = client.inFlightIsInitial ? new Map() : new Map(client.entries);
          client.lastScannedCursorSeq = client.inFlightIsInitial
            ? 0
            : (env.store.verifyToken<RunSyncTokenPayload>(SYNC_TOKEN_DOMAIN, client.checkpoint!)?.scannedChangeSeq ?? 0);
          client.lastVisGen = res.visibilityGeneration;
          client.lastEpoch = initialEpoch;
          client.pagesThisPass = 0;
        }
        client.pagesThisPass += 1;
        if (client.pagesThisPass > maxPages) {
          assert.fail(`${stepTag} ${client.id}: B3: sync pass exceeded ${maxPages} pages`);
        }
        for (const change of res.changes) {
          if (change.type === "upsert") client.inFlightEntries.set(change.entryId, change.head);
          else client.inFlightEntries.delete(change.entryId);
        }
        if (!res.more) {
          assert.ok(res.checkpoint, `${stepTag} ${client.id}: B4: final page missing checkpoint`);
          const cp = env.store.verifyToken<RunSyncTokenPayload>(SYNC_TOKEN_DOMAIN, res.checkpoint)!;
          client.entries = client.inFlightEntries;
          client.checkpoint = res.checkpoint;
          client.cursor = null;
          client.inFlight = false;
          client.lastVisGen = res.visibilityGeneration;
          client.lastEpoch = initialEpoch;
          client.lastFloorCheck = cp.scannedChangeSeq;
          const liveHeadChangeSeq = env.store.read(db => db.get<{ seq: number }>(
            "SELECT COALESCE(MAX(change_seq), 0) AS seq FROM entry_changes WHERE run_id=?",
            slot.run.id,
          )?.seq ?? 0);
          if (cp.scannedChangeSeq >= liveHeadChangeSeq) {
            const truth = referenceRunEntries(env.board, slot.run, client.role, client.filter);
            assert.deepEqual(client.entries, truth, `${stepTag} ${client.id}: B2: client diverged from reference`);
          }
          return;
        }
        assert.equal(res.checkpoint, null, `${stepTag} ${client.id}: B4: intermediate page emitted checkpoint`);
        assert.ok(res.nextCursor, `${stepTag} ${client.id}: B3: more=true missing nextCursor`);
        const nextSeq = decodeRunCursorSeq(env.store, res.nextCursor);
        if (nextSeq <= client.lastScannedCursorSeq) {
          assert.fail(`${stepTag} ${client.id}: B3: cursor stalled (${client.lastScannedCursorSeq} -> ${nextSeq})`);
        }
        const curPayload = env.store.verifyToken<RunSyncTokenPayload>(SYNC_TOKEN_DOMAIN, res.nextCursor)!;
        client.lastFloorCheck = curPayload.phase === "initial" ? curPayload.snapshotHeadChangeSeq : curPayload.scannedChangeSeq;
        client.lastScannedCursorSeq = nextSeq;
        client.cursor = res.nextCursor;
        if (!fullPass) return;
      }
    };

    const advanceMissionClient = (client: MissionClientState, fullPass: boolean, stepTag: string) => {
      const targetProjectId = client.filter?.targetProjectId;
      if (targetProjectId && (env.enrolledDisabled.has(targetProjectId) || env.isSlackEnabled())) {
        assert.throws(
          () => env.buildMissionContext(mission, runsById(), targetProjectId),
          (err: unknown) => err instanceof MissionProjectionError && (err.status === 403 || err.status === 409),
          `${stepTag} ${client.id}: B7: unverified target project must fail closed`,
        );
        return;
      }
      const context = env.buildMissionContext(mission, runsById(), targetProjectId);
      const livePolicyDigest = context.policyDigestFor(client.role);
      const liveVisGen = context.visibilityGeneration;

      const checkB7Heads = (heads: Iterable<MissionEntryHead>) => {
        for (const head of heads) {
          if (env.enrolledDisabled.has(head.repoProjectId)) {
            assert.fail(`${stepTag} ${client.id}: B7: surfaced entry from unverified enrollment ${head.repoProjectId}`);
          }
          if (env.isSlackEnabled() && head.repoProjectId === "proj-c") {
            assert.fail(`${stepTag} ${client.id}: B7: surfaced Slack audience-excluded project proj-c`);
          }
          if (targetProjectId === "proj-a") {
            if (head.repoProjectId === "proj-c") {
              assert.fail(`${stepTag} ${client.id}: B7: surfaced transitive project proj-c into proj-a`);
            }
            if (head.repoProjectId === "proj-b" && !linkAB) {
              assert.fail(`${stepTag} ${client.id}: B7: surfaced unlinked project proj-b into proj-a`);
            }
          }
        }
      };

      const finishFresh = () => {
        const prevIds = [...client.entries.keys()];
        const fresh = new Map<string, MissionEntryHead>();
        let cur: string | null = null;
        let lastSeq = 0;
        let committed: string | null = null;
        for (let pages = 0; pages < 150; pages += 1) {
          const p = env.board.syncMission(
            context,
            { ...(client.filter ? { filter: client.filter } : {}), ...(cur ? { cursor: cur } : {}), limit: r.int(1, 4) },
            { deviceId: client.deviceId, role: client.role },
          );
          for (const c of p.changes) {
            if (c.type === "upsert") fresh.set(c.entryId, c.head);
            else fresh.delete(c.entryId);
          }
          if (!p.more) {
            committed = p.checkpoint;
            break;
          }
          const nextSeq = decodeMissionCursorSeq(env.store, p.nextCursor!);
          if (nextSeq <= lastSeq) assert.fail(`${stepTag} ${client.id}: B3: mission cursor stalled`);
          lastSeq = nextSeq;
          cur = p.nextCursor;
        }
        const unseen = prevIds.filter(id => !fresh.has(id));
        for (let i = 0; i < unseen.length; i += 100) {
          const curRes = env.board.currentMissionEntries(context, {
            ...(client.filter ? { filter: client.filter } : {}),
            entryIds: unseen.slice(i, i + 100),
          });
          for (const item of curRes.results) {
            if (item.type === "upsert") fresh.set(item.entryId, item.head);
            else fresh.delete(item.entryId);
          }
        }
        checkB7Heads(fresh.values());
        client.entries = fresh;
        client.checkpoint = committed;
        client.cursor = null;
        client.inFlight = false;
        client.lastPolicyDigest = livePolicyDigest;
        client.lastVisGen = liveVisGen;
        const truth = referenceMissionEntries(env.board, context, client.filter);
        assert.deepEqual(client.entries, truth, `${stepTag} ${client.id}: B2: mission client diverged`);
      };

      const maxPages = 150;
      for (;;) {
        const sendingToken = client.inFlight ? client.cursor : client.checkpoint;
        const expectPolicy = sendingToken !== null && client.lastPolicyDigest !== null && client.lastPolicyDigest !== livePolicyDigest;
        const expectVis = !expectPolicy && sendingToken !== null && client.lastVisGen !== null && client.lastVisGen !== liveVisGen;

        const res: MissionEntrySyncResponse = env.board.syncMission(
          context,
          {
            ...(client.filter ? { filter: client.filter } : {}),
            ...(client.inFlight ? { cursor: client.cursor! } : client.checkpoint ? { checkpoint: client.checkpoint } : {}),
            limit: r.int(1, 4),
          },
          { deviceId: client.deviceId, role: client.role },
        );

        if (expectPolicy) env.assertExpectedResync(`${stepTag} ${client.id}`, res.resync, "policy-changed");
        if (expectVis) env.assertExpectedResync(`${stepTag} ${client.id}`, res.resync, "visibility-changed");

        if (res.resync.required && res.resync.reason !== "initial") {
          finishFresh();
          return;
        }

        if (!client.inFlight) {
          client.inFlight = true;
          client.inFlightIsInitial = client.checkpoint === null || (res.resync.required && res.resync.reason === "initial");
          client.inFlightEntries = client.inFlightIsInitial ? new Map() : new Map(client.entries);
          client.lastPolicyDigest = livePolicyDigest;
          client.lastVisGen = liveVisGen;
          client.lastScannedCursorSeq = client.inFlightIsInitial
            ? 0
            : decodeMissionCursorSeq(env.store, client.checkpoint!);
          client.pagesThisPass = 0;
        }
        client.pagesThisPass += 1;
        if (client.pagesThisPass > maxPages) {
          assert.fail(`${stepTag} ${client.id}: B3: mission sync pass exceeded ${maxPages} pages`);
        }
        for (const change of res.changes) {
          if (change.type === "upsert") client.inFlightEntries.set(change.entryId, change.head);
          else client.inFlightEntries.delete(change.entryId);
        }
        if (!res.more) {
          assert.ok(res.checkpoint, `${stepTag} ${client.id}: B4: final mission page missing checkpoint`);
          checkB7Heads(client.inFlightEntries.values());
          const cpSeq = decodeMissionCursorSeq(env.store, res.checkpoint);
          client.entries = client.inFlightEntries;
          client.checkpoint = res.checkpoint;
          client.cursor = null;
          client.inFlight = false;
          client.lastPolicyDigest = livePolicyDigest;
          client.lastVisGen = liveVisGen;
          const liveMissionHead = env.store.read(db => db.get<{ seq: number }>(
            "SELECT COALESCE(MAX(change_seq), 0) AS seq FROM entry_changes WHERE mission_id=?",
            missionId,
          )?.seq ?? 0);
          if (cpSeq >= liveMissionHead) {
            const truth = referenceMissionEntries(env.board, context, client.filter);
            assert.deepEqual(client.entries, truth, `${stepTag} ${client.id}: B2: mission client diverged`);
          }
          return;
        }
        const nextSeq = decodeMissionCursorSeq(env.store, res.nextCursor!);
        if (nextSeq <= client.lastScannedCursorSeq) assert.fail(`${stepTag} ${client.id}: B3: mission cursor stalled`);
        client.lastScannedCursorSeq = nextSeq;
        client.cursor = res.nextCursor;
        if (!fullPass) return;
      }
    };

    const steps = r.int(150, 180);
    for (let step = 0; step < steps; step += 1) {
      env.advanceClock(r.int(50, 1000));
      const stepTag = `${tag} step=${step}`;
      const liveSlots = slots.filter(s => !s.deleted);
      const slot = r.pick(liveSlots);
      const implA = slot.run.members.find(m => m.role === "implementer" && m.taskId === "a")!;
      const implB = slot.run.members.find(m => m.role === "implementer" && m.taskId === "b")!;
      const prevSnap = readJournalSnapshot(env.store);
      const opRoll = r.next();

      if (opRoll < 0.14) {
        if (slot.run.missionId !== undefined) {
          slot.run.checks.push(makeCheck(slot.run, `check-${step}`));
        } else {
          slot.run.steering.push({ text: `steer-${step}`, revision: slot.run.revision, at: env.nowIso() });
        }
        assert.equal(env.board.mirror(slot.run), true);
        if (r.chance(0.5)) {
          assert.equal(env.board.mirror(slot.run), true);
        }
        assertB1JournalExactness(stepTag, prevSnap, readJournalSnapshot(env.store), { runId: slot.run.id, expectedNewOps: 1 });
      } else if (opRoll < 0.34) {
        const poster = r.chance(0.6) ? implA : implB;
        let post: MemberPostRecord;
        if (r.chance(0.3)) {
          slot.handoffCount += 1;
          post = { seq: step + 1, at: env.nowIso(), envelope: envelopeFor(poster, buildHandoff(`h-${step}`, poster.taskId!)) };
        } else {
          const prevTarget = slot.postedIds.length > 0 && r.chance(0.35) ? r.pick(slot.postedIds) : undefined;
          const entry = r.chance(0.5)
            ? buildContract(`c-${step}`, prevTarget ? { supersedes: prevTarget } : {})
            : buildFinding(`f-${step}`, prevTarget ? { supersedes: prevTarget } : {});
          post = { seq: step + 1, at: env.nowIso(), envelope: envelopeFor(poster, entry) };
        }
        const out = env.board.ingest(slot.run, poster, [post], []);
        assert.equal(out.result, "stored");
        if (out.stored === 1) slot.postedIds.push(post.envelope.requestId);
        if (r.chance(0.4)) {
          assert.equal(env.board.ingest(slot.run, poster, [post], []).stored, 1);
          if (mutant === "M1-no-changes-guard") {
            env.store.write(tx => {
              tx.run(
                "INSERT INTO entry_changes (run_id, mission_id, entry_id, op, at) VALUES (?, ?, ?, 'insert', ?)",
                slot.run.id,
                slot.run.missionId ?? null,
                post.envelope.requestId,
                env.nowIso(),
              );
            });
          }
        }
        assertB1JournalExactness(stepTag, prevSnap, readJournalSnapshot(env.store), { runId: slot.run.id, expectedNewOps: 1 });
      } else if (opRoll < 0.44 && slot.workerPending.length <= 16) {
        const e1 = envelopeFor(implA, buildContract(`pending-1-${step}`));
        slot.route.handle(e1);
        const e2 = envelopeFor(implA, buildContract(`pending-2-${step}`, { supersedes: e1.requestId }));
        slot.route.handle(e2);
        const batch = slot.workerPending.slice(slot.workerCursor);
        const out = env.board.ingest(slot.run, implA, batch, []);
        assert.equal(out.result, "stored");
        slot.workerCursor = slot.workerPending.length;
        slot.postedIds.push(e1.requestId, e2.requestId);
        assert.equal(
          env.board.get(slot.run, e1.requestId, { kind: "paired-client", role: "owner", includePrivateSearch: true })?.head.state,
          "superseded",
          `${stepTag}: B6: same-attempt pending supersedes did not settle target`,
        );
        const postIngestSnap = readJournalSnapshot(env.store);
        assertB1JournalExactness(`${stepTag} pending-ingest`, prevSnap, postIngestSnap, { runId: slot.run.id, expectedNewOps: 3 });
        assert.equal(env.board.withdraw(slot.run.id, e2.requestId), "withdrawn");
        assertB1JournalExactness(`${stepTag} pending-withdraw`, postIngestSnap, readJournalSnapshot(env.store), { runId: slot.run.id, expectedNewOps: 1 });
        const e3 = envelopeFor(implA, buildContract(`pending-after-withdraw-${step}`, { supersedes: e2.requestId }));
        let refusedWithdrawn = false;
        try {
          slot.route.handle(e3);
        } catch (error) {
          if (error instanceof HookPayloadError && error.status === 404) refusedWithdrawn = true;
        }
        assert.equal(refusedWithdrawn, true, `${stepTag}: B6: owner-withdrawn target bypassed via pending map`);
      } else if (opRoll < 0.54 && slot.postedIds.length > 0) {
        const targetId = r.pick(slot.postedIds);
        if (mutant === "M2-skip-withdraw-journal") {
          env.store.write(tx => {
            tx.run("UPDATE entries SET state='withdrawn' WHERE run_id=? AND entry_id=?", slot.run.id, targetId);
          });
        } else {
          env.board.withdraw(slot.run.id, targetId);
        }
        assertB1JournalExactness(stepTag, prevSnap, readJournalSnapshot(env.store), { runId: slot.run.id, expectedNewOps: 1 });
      } else if (opRoll < 0.64) {
        if (!slot.searchArmed) {
          const task = slot.run.tasks.find(t => t.id === "a")!;
          const challenger: TeamMember = {
            ...implA,
            memberId: r.uuid(),
            sessionId: r.uuid(),
            entryTools: true,
          };
          slot.run.members.push(challenger);
          slot.challengerId = challenger.memberId;
          slot.searchArmed = true;
          slot.run.searches = [{
            id: `search-${step}`,
            mode: "live",
            start: "together",
            state: "wide",
            decisionKey: task.id,
            criterionId: "c0",
            command: "check",
            baseCommit: implA.baseCommit,
            armedAt: env.nowIso(),
            contestants: [
              { memberId: implA.memberId, profileId: "p1" },
              { memberId: challenger.memberId, profileId: "p2" },
            ],
          }];
          const cPost = { seq: step + 1, at: env.nowIso(), envelope: envelopeFor(challenger, buildFinding(`secret-c-${step}`, { taskId: task.id })) };
          assert.equal(env.board.ingest(slot.run, challenger, [cPost], []).stored, 1);
          assertB1JournalExactness(stepTag, prevSnap, readJournalSnapshot(env.store), { runId: slot.run.id, expectedNewOps: 1 });
        } else if (!slot.searchIntegrated && r.chance(0.45)) {
          const task = slot.run.tasks.find(t => t.id === "a")!;
          slot.run.searches![0]!.state = "resolved";
          slot.run.searches![0]!.winner = slot.challengerId;
          task.memberId = slot.challengerId;
          task.status = "integrated";
          task.commit = "e".repeat(40);
          slot.searchIntegrated = true;
        }
      } else if (opRoll < 0.84) {
        const client = r.pick(runClients);
        advanceRunClient(client, r.chance(0.6), stepTag);
      } else if (opRoll < 0.92) {
        if (r.chance(0.35) && !env.isSlackEnabled()) {
          linkAB = !linkAB;
          env.projectContexts.setLinks("proj-a", {
            expectedVersion: env.projectContexts.links("proj-a").version,
            links: linkAB ? [{ projectId: "proj-b", relationship: "uses B" }] : [],
          });
        } else if (r.chance(0.25)) {
          if (env.enrolledDisabled.has("proj-b")) env.enrolledDisabled.delete("proj-b");
          else env.enrolledDisabled.add("proj-b");
        } else if (r.chance(0.2)) {
          const nextSlack = !env.isSlackEnabled();
          env.toggleSlack(nextSlack);
          if (!nextSlack) saveLocalLinks();
        }
        for (const mc of missionClients) advanceMissionClient(mc, r.chance(0.5), stepTag);
      } else {
        env.reopen();
      }

      if (step % 15 === 0) {
        for (const live of liveSlots) assertB5VisibilityParity(stepTag, env.store, live.run);
      }
    }

    for (const client of runClients) {
      advanceRunClient(client, true, `${tag} final-run-sync-1`);
      advanceRunClient(client, true, `${tag} final-run-sync-2`);
    }
    env.enrolledDisabled.clear();
    if (env.isSlackEnabled()) {
      env.toggleSlack(false);
      saveLocalLinks();
    }
    for (const mc of missionClients) {
      advanceMissionClient(mc, true, `${tag} final-mission-sync-1`);
      advanceMissionClient(mc, true, `${tag} final-mission-sync-2`);
    }

    const capRun = makeSimRun(r, "proj-a", undefined, env.nowIso());
    const capMember = capRun.members.find(m => m.role === "implementer" && m.taskId === "a")!;
    const fill399: MemberPostRecord[] = Array.from({ length: MAX_MEMBER_ENTRIES - 1 }, (_, i) => ({
      seq: i + 1,
      at: env.nowIso(),
      envelope: envelopeFor(capMember, buildContract(`cap-fill-${i}`)),
    }));
    assert.equal(env.board.ingest(capRun, capMember, fill399, []).stored, MAX_MEMBER_ENTRIES - 1);
    const lateTarget = envelopeFor(capMember, buildContract("cap-late-target"));
    const dependent = envelopeFor(capMember, buildContract("cap-dep", { supersedes: lateTarget.requestId }));
    assert.equal(env.board.ingest(capRun, capMember, [{ seq: 400, at: env.nowIso(), envelope: dependent }], []).stored, 1);
    const capRes = env.board.ingest(capRun, capMember, [{ seq: 401, at: env.nowIso(), envelope: lateTarget }], []);
    assert.equal(capRes.dropped, 1);
    assert.equal(capRes.unresolvedSupersedes, 1, `${tag}: B6: 400-cap unresolved supersedes not recorded`);

    const preDelSnap = readJournalSnapshot(env.store);
    assert.equal(env.store.deleteRun(soloSlot.run.id), true);
    soloSlot.deleted = true;
    const postDelSnap = readJournalSnapshot(env.store);
    assertB1JournalExactness(`${tag} delete-solo`, preDelSnap, postDelSnap, {
      runId: soloSlot.run.id,
      expectedNewOps: 1,
      deletedRunId: soloSlot.run.id,
    });
    liveTombstones.push({ changeSeq: postDelSnap.changeSeqs.at(-1)!, atMs: env.clockMs });
    for (const client of runClients.filter(c => c.runId === soloSlot.run.id)) {
      advanceRunClient(client, true, `${tag} post-delete`);
      assert.equal(client.deleted, true, `${tag}: B4: client did not observe run-deleted`);
    }

    const prePruneSnap = readJournalSnapshot(env.store);
    const pruneMaxAgeMs = 4 * 24 * 60 * 60 * 1000;
    env.advanceClock(5 * 24 * 60 * 60 * 1000);
    const pruneCutoffMs = env.clockMs - pruneMaxAgeMs;
    const expiredTombstones = liveTombstones.filter(item => item.atMs < pruneCutoffMs);
    const retainedTombstones = liveTombstones.filter(item => item.atMs >= pruneCutoffMs);
    liveTombstones.length = 0;
    liveTombstones.push(...retainedTombstones);
    for (const item of expiredTombstones) {
      if (item.changeSeq > expectedFloorSeq) expectedFloorSeq = item.changeSeq;
    }
    const pruned = env.board.pruneTombstones(pruneMaxAgeMs);
    assert.equal(pruned, expiredTombstones.length, `${tag}: tombstone pruning count disagreed with oracle`);
    assert.ok(pruned >= 1, `${tag}: tombstone pruning removed 0 expired tombstones`);
    assertB1JournalExactness(`${tag} prune`, prePruneSnap, readJournalSnapshot(env.store), {
      runId: soloSlot.run.id,
      expectedNewOps: 0,
      prunedTombstones: pruned,
    });
    for (const client of runClients.filter(c => !c.deleted)) {
      advanceRunClient(client, true, `${tag} post-prune-recovery`);
    }
    assert.ok(retentionGapObserved >= 1, `${tag}: B4: post-prune recovery never verified retention-gap against independent oracle`);

    const rawLock = new DatabaseSync(env.dbPath);
    try {
      slots[0]!.run.checks.push(makeCheck(slots[0]!.run, "lock-fault-probe"));
      rawLock.exec("BEGIN IMMEDIATE");
      assert.equal(env.board.mirror(slots[0]!.run), false);
    } finally {
      rawLock.exec("ROLLBACK");
      rawLock.close();
    }
  } finally {
    for (const slot of slots) slot.reader.close();
    env.close();
  }
}

test(`blackboard sync seeded simulator (${SEEDS.length} seeds, base ${SEEDS[0]}) verifies B1..B8`, { timeout: 600_000 }, () => {
  for (const seed of SEEDS) {
    runSeed(seed, "none");
  }
});

const RED_MUTANTS: readonly [MutantKind, RegExp][] = [
  ["M1-no-changes-guard", /B1/],
  ["M2-skip-withdraw-journal", /B1/],
  ["M2b-drop-delta-change", /B2/],
  ["M3-stall-empty-page", /B3/],
  ["M4-ignore-vis-gen", /B4/],
  ["M5-leak-search-remove", /B5/],
  ["M6-pending-bypass-withdraw", /B6/],
  ["M7-transitive-mission-link", /B7/],
  ["M8-bump-read-version", /B8/],
];

for (const [mutant, pattern] of RED_MUTANTS) {
  test(`red mutant ${mutant} is caught by simulator invariant ${pattern.source}`, { timeout: 120_000 }, () => {
    let caught = false;
    for (const seed of [1, 2, 3, 4, 5]) {
      try {
        runSeed(seed, mutant);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (pattern.test(message)) {
          caught = true;
          break;
        }
        throw error;
      }
    }
    assert.equal(caught, true, `Red mutant ${mutant} escaped detection!`);
  });
}
