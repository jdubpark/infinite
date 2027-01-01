import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import {
  FEED_OWNER_PROFILE_ID as OWNER,
  avatarInitials,
  type FeedArenaSpeed,
  type FeedEngageKind,
  type FeedProfile,
} from "@infinite/attention/feed";
import { OperationReceiptStore } from "../packages/host/src/evidence/operation-receipts.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FeedEngine, type FeedControls } from "../packages/host/src/feed-engine.js";
import { FeedProjector, type FeedHost } from "../packages/host/src/feed-projector.js";
import { FeedError, FeedStore, withFeedSpend } from "../packages/host/src/feed-store.js";
import { FuseService } from "../packages/host/src/fuse/service.js";
import { HaltService } from "../packages/host/src/halt/service.js";
import type { Config } from "../packages/host/src/types.js";
import { DIRECTION_FAULTS, DIRECTION_MUTANTS, DirectedGoals, stopsHost, type DirectionInvariant } from "./feed-direction-sim.js";
import { WRITER_MUTANTS } from "./feed-writer-sim-mutants.js";
import { WRITER_EFFECTS, WRITER_OPS, WriterViolation, simulateWriter } from "./feed-writer-sim-script.js";
import { lineup } from "./mission-harness.js";
import { bump, rand, type Counts } from "./outcome-sim-script.js";

const OPS = [
  "upsert", "top", "project", "duplicate", "reply", "fight", "quote", "like", "unlike", "repost",
  "unrepost", "bookmark", "unbookmark", "view", "follow", "unfollow", "agent-follow", "agent-unfollow",
  "self", "mute", "unmute", "pause",
  "resume", "request", "retry", "conflict", "speed", "halt", "fuse", "release", "restart", "rollback",
  "later-opportunity", "dismiss-opportunity", "restore-opportunity", "launch-opportunity", "reserve-opportunity", "rollback-opportunity",
] as const;
const DIRECTION_OPS = ["direct-goal", "retry-direction", "crowd-goal"] as const;
const DIRECTED_SEEDS = 10;
type Operation = typeof OPS[number] | typeof DIRECTION_OPS[number];
type Invariant = "seq-monotonic" | "counter-parity" | "projection-idempotency" | "request-idempotency"
  | "follow-self-forbid" | "honesty-provenance" | "halt-and-fuse-fence" | "opportunity-state-parity" | DirectionInvariant;
type Draft = Parameters<FeedStore["createPost"]>[0];
type Expected = {
  draft: Draft;
  id: string;
  seq: number;
  actors: Record<FeedEngageKind, Set<string>>;
};
type Request = { requestId: string; body: string; postId: string };
type Gate = "halt" | "fuse" | "clear";
type OpportunityState = "later" | "dismissed" | "launched" | undefined;
const OPPORTUNITY_IDS = ["a", "b", "c"].map(character => character.repeat(64));
type Mutant = {
  name: string;
  invariant: Invariant;
  mutate?: (store: FeedStore, databasePath: string) => void;
  controls?: (host: FeedControls) => void;
  goal?: (goal: DirectedGoals["current"]) => void;
  bypass?: "halt" | "fuse";
};

class Violation extends Error {
  constructor(readonly invariant: Invariant, detail: string, cause?: unknown) {
    super(`${invariant} ${detail}`, { cause });
  }
}

function check(name: Invariant, verify: () => void) {
  try {
    verify();
  } catch (cause) {
    throw new Violation(name, String(cause), cause);
  }
}

const TOP = "top:lead";
const PERSONAS = ["swarm:critic", "swarm:builder", "swarm:reviewer"];
const MEMBERS = [TOP, ...PERSONAS];
const ACTORS = [OWNER, ...MEMBERS];

function profile(id: string): FeedProfile {
  const handle = id.split(":")[1]!;
  const joinedAt = "2026-01-01T00:00:00.000Z";
  return {
    id, handle, displayName: handle, bio: "Test profile", avatarInitials: avatarInitials(handle),
    tier: id === OWNER ? "owner" : id === TOP ? "top" : "swarm",
    badge: id === OWNER ? "owner" : id === TOP ? "lead" : "worker",
    origin: id === OWNER ? "owner" : id === TOP ? "host-entity" : "swarm-persona",
    role: handle, accentColor: "#225577", bannerColor: "#117733", status: "working",
    paused: false, mutedByOwner: false, followedByOwner: false, followerCount: 0, followingCount: 0,
    postCount: 0, heatScore: 0, joinedAt, lastActiveAt: joinedAt,
    ...(id === TOP ? { linkedEntity: { kind: "project", id: "rehearsal" } as const } : {}),
  };
}

function toggle(set: Set<string>, key: string, active: boolean) {
  if (active) set.add(key);
  else set.delete(key);
}

function projectedGoal(seed: number, title = "Review the changes"): FeedHost {
  const at = "2026-01-01T00:00:00.000Z";
  return {
    manager: {
      list: async () => [], metaRevision: () => undefined,
      meta: () => { throw new Error("No session metadata"); },
    },
    cmux: undefined, permissions: { holder: () => "owner" }, missionManagedSession: () => false,
    teams: {
      list: () => [], decisionQueueCandidates: () => [], decisionQueueSessionOrigin: () => undefined,
      promptOwner: () => "user",
    },
    missions: { list: () => [], decisionQueueCandidates: () => [] },
    goals: {
      decisionAnswerable: () => false,
      list: () => [{
        id: "review", projectId: "rehearsal", title, objective: "Review", successCriteria: "Verified",
        nonGoals: [], allowedPaths: ["."], evidence: [], maxMinutes: 60, maxMembers: 4, parallelism: 1,
        createdAt: at, updatedAt: at, deadlineAt: "2026-01-01T01:00:00.000Z", revision: seed, status: "running",
        lineup, cycles: [], memberCount: 0, steering: [], events: [], outcomes: [], tasks: [],
      }],
    },
    blackboard: { list: () => ({ entries: [], cursor: 0, more: false }), get: () => undefined },
  };
}

async function simulate(seed: number, counts: Counts, mutant?: Mutant) {
  const random = rand(seed);
  const directory = mkdtempSync(join(tmpdir(), "infinite-feed-"));
  const options = { databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) };
  const posts: Expected[] = [];
  const requests: Request[] = [];
  const opportunities = new Map<string, OpportunityState>(OPPORTUNITY_IDS.map(id => [id, undefined]));
  const reservations = new Map<string, { kind: "team" | "goal"; requestId: string }>();
  const versions = new Map<string, string>();
  const sequence: { id: string; seq: number }[] = [];
  const following = new Map(ACTORS.map(id => [id, new Set<string>()]));
  const muted = new Set<string>();
  const paused = new Set<string>();
  const profiles = ACTORS.map(profile);
  let speed: FeedArenaSpeed = "normal";
  let gate: Gate = "clear";
  let turns = 0;
  let step = 0;
  const directed = new DirectedGoals();
  const faults = [...DIRECTION_FAULTS];
  let operation: Operation | "projected-arena" = "top";
  const requestAt = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
  let evidence = new EvidenceStore(options);
  const maxTurnsPerHour = random.int(1, 2);
  const config: Config = {
    stateDir: directory, runDir: join(directory, "run"), keyFile: join(directory, "key"),
    port: 0, origin: "http://localhost", tokens: [], agents: {}, environment: "local", enableDemo: true, maxSessions: 4,
    projects: [{ id: "rehearsal", name: "Rehearsal", path: directory }],
    autonomy: { fuse: { host: { launchesPerHour: 1 } } },
    feed: { enabled: true, speed: "normal", maxTurnsPerHour },
  };

  function open(host?: FeedHost) {
    const receipts = new OperationReceiptStore(evidence);
    const store = new FeedStore(evidence);
    store.useOperationReceipts(receipts);
    mutant?.mutate?.(store, options.databasePath);
    const controls = directed.host();
    mutant?.controls?.(controls);
    const halt = new HaltService({ config, key: options.vaultKey });
    const fuse = new FuseService({
      config, key: options.vaultKey, store: evidence, sessionExists: () => false, now: () => 1_800_000_000_000 + step,
    });
    const engine = new FeedEngine({
      store, config, host: host ? undefined : controls,
      projector: host ? new FeedProjector(store, host) : { async sync() {} },
      halt: mutant?.bypass === "halt" ? { check: () => ({ state: "clear" }) } : halt,
      fuse: mutant?.bypass === "fuse" ? { check: () => ({ state: "closed" }) } : fuse,
      runner: {
        runtime: "llm",
        async run({ stance }) {
          turns++;
          return { body: `Review the new proposal, turn ${turns}.`, stance, likes: [], follows: [] };
        },
      },
    });
    return { store, engine, halt, fuse, receipts };
  }

  try {
    let { store, engine, halt, fuse, receipts } = open();
    for (const actor of profiles) store.upsertProfile(actor);
    store.setSpeed(speed);

    async function restart(host?: FeedHost) {
      await engine.stop();
      evidence.close();
      evidence = new EvidenceStore(options);
      ({ store, engine, halt, fuse, receipts } = open(host));
      directed.restarted();
    }

    function addGoal() {
      const id = `30000000-0000-4000-8000-${String(directed.goals.length).padStart(12, "0")}`;
      const link = { kind: "goal", id, projectId: "rehearsal", label: "Directed goal" } as const;
      const postId = publish({ authorId: TOP, kind: "post", authority: "agent-claim", stance: "neutral", body: `Goal ${id}`, linkedEntity: link });
      directed.add(link, postId, () => evidence.close());
      mutant?.goal?.(directed.current);
    }

    async function direct(write: (index: number) => DirectedGoals["sent"][number], count = 1) {
      await engine.updateArenaConfig("owner", { requestId: requestAt(10_000 + step), speed: "paused" });
      for (let index = 0; index < count; index++) {
        const direction = write(index);
        const fault = faults.shift() ?? random.pick(DIRECTION_FAULTS);
        const post = await directed.send(direction, fault, { engine, evidence, receipts });
        if (post) track(directed.draft(direction), post);
        if (stopsHost(fault)) await restart();
        directed.verify({ engine, evidence, receipts }, check);
        bump(counts, `direction-${fault}`);
      }
      await engine.updateArenaConfig("owner", { requestId: requestAt(20_000 + step), speed });
    }

    async function setGate(next: Gate, requestId: string) {
      if (gate === next) return;
      const by = { deviceId: "owner", label: "Owner" };
      if (gate === "halt") await halt.release({ scope: "host" }, { requestId }, by);
      if (gate === "fuse") assert.equal(fuse.close({ scope: "host" }), "closed");
      if (next === "halt") await halt.engage({ scope: "host" }, { requestId }, by);
      if (next === "fuse") {
        const admission = fuse.admit({
          launchId: requestId, projectId: "rehearsal", purpose: "work", role: "implementer", profileId: "worker",
        });
        assert.equal(admission.ok, true);
        fuse.started(requestId);
      }
      gate = next;
    }

    function track(draft: Draft, { id, seq }: { id: string; seq: number }) {
      posts.push({ draft, id, seq, actors: { like: new Set(), repost: new Set(), bookmark: new Set(), view: new Set() } });
      return id;
    }

    function publish(draft: Draft) {
      return track(draft, store.createPost(draft));
    }

    function engage(kind: FeedEngageKind, active: boolean) {
      const targets = posts.filter(post => post.actors[kind].size > 0);
      const post = random.pick(active || !targets.length ? posts : targets);
      const actor = active || !targets.length ? random.pick(ACTORS) : random.pick([...post.actors[kind]]);
      if (post.actors[kind].has(actor) !== active) bump(counts, `changed-${operation}`);
      store.setEngagement(post.id, actor, kind, active);
      toggle(post.actors[kind], actor, active);
    }

    async function replay(request: Request, conflict: boolean) {
      let executions = 0;
      const body = conflict ? `${request.body} changed` : request.body;
      const deliver = () => store.runIdempotent(request.requestId, { body }, () => {
        executions++;
        return store.createPost({ authorId: OWNER, kind: "post", authority: "owner-direction", stance: "neutral", body }).id;
      });
      try {
        if (conflict) await assert.rejects(deliver, { code: "request-conflict", status: 409 });
        else assert.equal(await deliver(), request.postId);
        assert.equal(executions, 0, "a replay ran the write again");
      } catch (cause) {
        throw new Violation("request-idempotency", String(cause), cause);
      }
    }

    async function verify() {
      const rows = store.recentPosts(500);
      const people = store.listProfiles();
      const projections = posts.filter(post => post.draft.sourceKey);
      check("projection-idempotency", () => {
        assert.equal(rows.filter(row => row.sourceKey).length, projections.length);
        for (const { draft, id } of projections) {
          assert.deepEqual(rows.filter(row => row.sourceKey === draft.sourceKey).map(row => row.id), [id]);
        }
      });
      check("seq-monotonic", () => {
        assert.equal(rows.length, posts.length);
        const alerts = store.listNotifications(500, engine.runtime());
        const events = [...alerts.items, ...rows].map(({ id, seq }) => ({ id, seq })).sort((a, b) => a.seq - b.seq);
        assert.deepEqual(events.slice(0, sequence.length), sequence);
        for (const event of events.slice(sequence.length)) {
          assert.ok(event.seq > (sequence.at(-1)?.seq ?? 0));
          sequence.push(event);
        }
        assert.equal(alerts.latestSeq, sequence.at(-1)?.seq);
        const ids = new Set<string>();
        let previous = 0;
        for (const [index, post] of posts.entries()) {
          const row = rows[rows.length - 1 - index]!;
          assert.ok(Number.isSafeInteger(row.seq) && row.seq > previous && !ids.has(row.id));
          assert.equal(row.id, post.id);
          assert.equal(row.seq, post.seq);
          ids.add(row.id);
          previous = row.seq;
        }
      });
      check("follow-self-forbid", () => {
        for (const actor of people) assert.equal(store.isFollowing(actor.id, actor.id), false);
      });
      check("counter-parity", () => {
        for (const { id, actors } of posts) {
          const row = rows.find(post => post.id === id)!;
          assert.deepEqual(row.metrics, {
            replies: posts.filter(post => post.draft.parentId === id).length,
            quotes: posts.filter(post => post.draft.quotePostId === id).length,
            likes: actors.like.size, reposts: actors.repost.size, bookmarks: actors.bookmark.size, views: actors.view.size,
          });
          assert.deepEqual(row.viewer, {
            liked: actors.like.has(OWNER), reposted: actors.repost.has(OWNER), bookmarked: actors.bookmark.has(OWNER),
          });
          assert.equal(row.priorityBoost, row.metrics.quotes * 2 + Number(actors.repost.has(OWNER)));
        }
        for (const profile of profiles) {
          const actor = people.find(person => person.id === profile.id)!;
          const targets = following.get(actor.id)!;
          const byOwner = following.get(OWNER)!.has(actor.id);
          assert.equal(actor.displayName, profile.displayName);
          assert.equal(actor.postCount, posts.filter(post => post.draft.authorId === actor.id).length);
          assert.equal(actor.followingCount, targets.size);
          assert.equal(actor.followerCount, ACTORS.filter(id => following.get(id)!.has(actor.id)).length);
          assert.equal(actor.followedByOwner, byOwner);
          assert.equal(store.isFollowing(OWNER, actor.id), byOwner);
          for (const id of targets) assert.equal(store.isFollowing(actor.id, id), true);
          assert.equal(actor.mutedByOwner, muted.has(actor.id));
          assert.equal(actor.paused, paused.has(actor.id));
        }
      });
      check("honesty-provenance", () => {
        for (const { draft, id } of posts) {
          const row = rows.find(post => post.id === id)!;
          assert.equal(row.authorId, draft.authorId);
          assert.equal(row.kind, draft.kind);
          assert.equal(row.authority, draft.authority);
          assert.equal(row.body, draft.body);
          assert.equal(row.parentId, draft.parentId ?? null);
          assert.equal(row.quotePostId, draft.quotePostId ?? null);
          if (row.authority === "host-receipt") {
            assert.ok(row.sourceKey && row.linkedEntity);
            assert.deepEqual(row.linkedEntity, draft.linkedEntity);
          }
          if (row.authority === "owner-direction") assert.equal(row.authorId, OWNER);
          if (PERSONAS.includes(row.authorId)) assert.equal(row.authority, "swarm-debate");
        }
      });
      for (const request of requests) await replay(request, false);
      check("request-idempotency", () => {
        for (const request of requests) {
          assert.deepEqual(rows.filter(row => row.body === request.body).map(row => row.id), [request.postId]);
        }
      });
      check("opportunity-state-parity", () => {
        for (const [id, expected] of opportunities) {
          const saved = store.opportunityState(id);
          assert.equal(saved.state, expected, id);
          assert.deepEqual(saved.pending, reservations.get(id));
          assert.equal(saved.version, versions.get(id));
        }
      });
      if (directed.restartedSinceCheck) directed.verify({ engine, evidence, receipts }, check);
      assert.equal(store.getSpeed(), speed);
      assert.equal(engine.runtime().speed, speed);
      assert.equal(Boolean(halt.view().host), gate === "halt");
      assert.equal(fuse.view().host.state, gate === "fuse" ? "open" : "closed");
      const before = turns;
      const produced = gate === "clear" ? [] : await engine.tick("review");
      check("halt-and-fuse-fence", () => {
        assert.equal(turns, before, `the ${gate} gate admitted a turn`);
        assert.equal(store.modelTurnsLastHour(), 0);
        assert.deepEqual(produced, []);
        assert.equal(engine.runtime().runtime, gate === "halt" ? "halted" : gate === "fuse" ? "fuse-held" : "llm");
        if (gate !== "clear") {
          assert.deepEqual(store.recentPosts(500), rows);
          assert.deepEqual(store.listProfiles(), people);
        }
      });
      assert.deepEqual(store.auditInvariants(), []);
      bump(counts, "verified");
    }

    async function apply(op: Operation) {
      operation = op;
      step++;
      const body = `Update ${seed} at step ${step}`;
      const requestId = requestAt(step);
      const member = random.pick(MEMBERS);
      const actor = random.pick(PERSONAS);
      switch (op) {
        case "upsert": {
          const target = random.pick(profiles);
          target.displayName = `Agent ${step}`;
          store.upsertProfile({ ...target });
          break;
        }
        case "top":
          publish({ authorId: TOP, kind: "post", authority: "agent-claim", stance: "neutral", body });
          break;
        case "project":
          publish({
            authorId: TOP, kind: "post", authority: "host-receipt", stance: "neutral", body,
            sourceKey: `project:rehearsal:${step}`, linkedEntity: { kind: "project", id: "rehearsal" },
          });
          break;
        case "duplicate": {
          const source = random.pick(posts.filter(post => post.draft.sourceKey));
          const replayed = store.createPost(source.draft);
          check("projection-idempotency", () => assert.equal(replayed.id, source.id));
          break;
        }
        case "reply":
        case "fight":
          publish({
            authorId: actor, parentId: random.pick(posts).id, kind: op, authority: "swarm-debate",
            stance: op === "fight" ? "challenge" : "support", heated: op === "fight", body,
          });
          break;
        case "quote":
          publish({ authorId: OWNER, quotePostId: random.pick(posts).id, kind: "quote", authority: "owner-direction", stance: "neutral", body });
          break;
        case "like": case "repost": case "view": case "bookmark": engage(op, true); break;
        case "unlike": engage("like", false); break;
        case "unrepost": engage("repost", false); break;
        case "unbookmark": engage("bookmark", false); break;
        case "follow": case "unfollow": case "agent-follow": case "agent-unfollow": {
          const active = op === "follow" || op === "agent-follow";
          const peers = MEMBERS.filter(id => following.get(id)!.size);
          const peer = !active && peers.length ? random.pick(peers) : actor;
          const follower = op.startsWith("agent-") ? peer : OWNER;
          const targets = following.get(follower)!;
          const id = !active && targets.size ? random.pick([...targets]) : random.pick(ACTORS.filter(id => id !== follower));
          if (follower === OWNER) await engine.profileAction("owner", id, { requestId, action: active ? "follow" : "unfollow" });
          else store.setFollow(follower, id, active);
          if (targets.has(id) !== active) bump(counts, `changed-${op}`);
          toggle(targets, id, active);
          break;
        }
        case "self": {
          const id = random.pick(ACTORS);
          let rejected = false;
          try {
            store.setFollow(id, id, true);
          } catch (error) {
            if (!(error instanceof FeedError && error.code === "self-follow" && error.status === 400)) throw error;
            rejected = true;
          }
          check("follow-self-forbid", () => {
            assert.equal(store.isFollowing(id, id), false);
            assert.equal(rejected, true);
          });
          break;
        }
        case "mute": case "unmute": {
          const id = op === "unmute" && muted.size ? random.pick([...muted]) : member;
          if (muted.has(id) !== (op === "mute")) bump(counts, `changed-${op}`);
          await engine.profileAction("owner", id, { requestId, action: op });
          toggle(muted, id, op === "mute");
          break;
        }
        case "pause": case "resume": {
          const id = op === "resume" && paused.size ? random.pick([...paused]) : actor;
          if (paused.has(id) !== (op === "pause")) bump(counts, `changed-${op}`);
          await engine.profileAction("owner", id, { requestId, action: op });
          toggle(paused, id, op === "pause");
          break;
        }
        case "request": {
          const postId = await store.runIdempotent(requestId, { body }, () =>
            publish({ authorId: OWNER, kind: "post", authority: "owner-direction", stance: "neutral", body }));
          requests.push({ requestId, body, postId });
          break;
        }
        case "retry": case "conflict":
          await replay(random.pick(requests), op === "conflict");
          break;
        case "speed":
          speed = speed === "normal" ? "fast" : "normal";
          await engine.updateArenaConfig("owner", { requestId, speed });
          break;
        case "halt": case "fuse": case "release":
          await setGate(op === "release" ? "clear" : op, requestId);
          break;
        case "rollback": {
          const draft = { authorId: OWNER, kind: "post", authority: "owner-direction", stance: "neutral", body } as const;
          const payload = { body };
          await assert.rejects(store.runIdempotent(requestId, payload, () => {
            store.prepareRequest(requestId, payload, () => ({ revision: step }));
            return store.completeRequest(requestId, payload, () => {
              store.createPost(draft);
              throw new Error("interrupted before receipt");
            });
          }), /interrupted before receipt/);
          await restart();
          check("request-idempotency", () => {
            assert.ok(!store.recentPosts(500).some(post => post.body === body));
            assert.equal(store.prepareRequest(requestId, payload, () => ({ revision: -1 })).revision, step);
          });
          await replay({ requestId, body, postId: "" }, true);
          const postId = await store.runIdempotentAtomic(requestId, payload, () => publish(draft));
          requests.push({ requestId, body, postId });
          break;
        }
        case "reserve-opportunity": {
          const id = random.pick(OPPORTUNITY_IDS);
          const pending = { kind: random.pick(["team", "goal"] as const), requestId: requestAt(step) };
          store.reserveOpportunity(id, pending.kind, pending.requestId);
          reservations.set(id, pending);
          break;
        }
        case "later-opportunity": case "dismiss-opportunity": case "restore-opportunity": case "launch-opportunity": {
          const id = random.pick(OPPORTUNITY_IDS);
          const state = { "later-opportunity": "later", "dismiss-opportunity": "dismissed",
            "restore-opportunity": undefined, "launch-opportunity": "launched" } as const;
          store.setOpportunityState(id, state[op], posts[0]?.id);
          reservations.delete(id);
          const saved = store.opportunityState(id);
          if (saved.version) versions.set(id, saved.version);
          opportunities.set(id, state[op]);
          break;
        }
        case "rollback-opportunity": {
          const id = random.pick(OPPORTUNITY_IDS);
          const interrupted = opportunities.get(id) === "later" ? "dismissed" : "later";
          assert.throws(() => store.runAtomic(() => {
            store.setOpportunityState(id, interrupted);
            throw new Error("interrupted opportunity write");
          }), /interrupted opportunity write/);
          await restart();
          break;
        }
        case "direct-goal":
          await direct(index => directed.write(requestAt(30_000 + step * 10 + index), `${body}, part ${index}`), faults.length || 1);
          break;
        case "retry-direction": {
          const closed = directed.sent.filter(item => item.closed);
          const direction = random.pick(closed.length ? closed : directed.sent);
          if (!directed.reconcile(direction, { engine, evidence, receipts })) break;
          await direct(() => direction);
          bump(counts, "direction-sent-again");
          break;
        }
        case "crowd-goal":
          directed.current.crowd(index => requestAt(1_000 * (100 + step) + index));
          await restart();
          addGoal();
          break;
        case "restart":
          await restart();
          break;
      }
      await verify();
      bump(counts, op);
    }

    await apply("top");
    await apply("project");
    await apply("halt");
    await apply("fuse");
    await apply("release");
    await apply("fight");
    await apply("request");
    await apply("later-opportunity");
    await apply("restart");
    const directs = seed <= DIRECTED_SEEDS;
    if (directs) {
      addGoal();
      await apply("direct-goal");
    }
    for (let cycle = 0; cycle < 2; cycle++) {
      const choices: Operation[] = directs ? [...OPS, ...DIRECTION_OPS] : [...OPS];
      while (choices.length) await apply(choices.splice(random.int(0, choices.length - 1), 1)[0]!);
    }
    await apply("restart");
    await apply("duplicate");
    await apply("conflict");
    await apply("release");
    directed.verify({ engine, evidence, receipts }, check);
    operation = "projected-arena";
    const host = projectedGoal(seed);
    await restart(host);
    await engine.sync();
    const projected = () => store.recentPosts(500).filter(p => p.linkedEntity?.kind === "goal" && p.authority === "host-receipt");
    const [receipt] = projected();
    assert.ok(receipt?.sourceKey);
    assert.equal(receipt.linkedEntity?.id, "review");
    assert.equal(store.getProfile(receipt.authorId).controlTarget?.id, "review");
    await engine.sync();
    check("projection-idempotency", () => assert.deepEqual(projected().map(row => row.id), [receipt.id]));
    await engine.updateArenaConfig("owner", { requestId: requestAt(++step), speed: "paused" });
    const compose = { requestId: requestAt(++step), replyToId: receipt.id, body: `Review revision ${seed}` };
    const { post } = await engine.createOwnerPost("owner", compose);
    assert.equal(post.parentId, receipt.id);
    assert.equal(post.authority, "owner-direction");
    const like = { requestId: requestAt(++step), kind: "like" } as const;
    await engine.engagePost("owner", post.id, like);
    assert.equal(store.getPost(post.id).metrics.likes, 1);
    assert.equal(turns, 0);
    await engine.updateArenaConfig("owner", { requestId: requestAt(++step), speed: "normal" });
    const generated = await engine.tick();
    assert.equal(turns, maxTurnsPerHour);
    assert.equal(generated.length, turns);
    assert.ok(generated.every(post => post.authority === "swarm-debate" && !paused.has(post.authorId)));
    assert.equal(fuse.view().host.hour.launches, 0);
    assert.equal(fuse.view().host.state, "closed");
    await restart(host);
    await engine.sync();
    assert.deepEqual(projected().map(row => row.id), [receipt.id]);
    assert.equal((await engine.createOwnerPost("owner", compose)).post.id, post.id);
    await engine.engagePost("owner", post.id, like);
    assert.equal(store.getPost(post.id).viewer.liked, true);
    assert.equal(store.recentPosts(500).filter(p => p.body === compose.body).length, 1);
    assert.equal(engine.runtime().runtime, "fuse-held");
    assert.deepEqual(await engine.tick(), []);
    assert.equal(turns, maxTurnsPerHour);
    const now = Date.now();
    assert.equal(store.modelTurnsLastHour(now), turns);
    assert.equal(store.modelTurnsLastHour(now + 3_600_001), 0);
    const spend = withFeedSpend(evidence, () => ({
      available: true, tokens: 10, listUsd: 0, spentUsd: 0, unmeasuredSessions: 2,
    }));
    const window = { now, sinceMs: now - 86_400_000, window: "day" } as const;
    assert.equal(spend({ ...window, scope: "host" }).unmeasuredSessions, 2 + turns);
    assert.equal(spend({ ...window, scope: "project", projectId: "rehearsal" }).unmeasuredSessions, 2 + turns);
    assert.equal(spend({ ...window, scope: "project", projectId: "other" }).unmeasuredSessions, 2);
    assert.deepEqual(store.auditInvariants(), []);
    const last = store.createPost({ authorId: receipt.authorId, linkedEntity: receipt.linkedEntity,
      kind: "post", authority: "agent-claim", stance: "neutral", body: `Last report ${seed}` });
    assert.equal(evidence.deleteRun("review"), true);
    await restart();
    check("seq-monotonic", () => {
      assert.equal(store.getStatus(undefined, engine.runtime()).latestSeq, last.seq);
      const next = store.createPost({ authorId: OWNER, kind: "post", authority: "owner-direction",
        stance: "neutral", body: "Continue the review" });
      assert.ok(next.seq > last.seq);
    });
    assert.throws(() => store.getPost(last.id), { code: "post-not-found" });
    assert.equal(store.getPost(post.id).body, compose.body);
    assert.equal(store.getPost(post.id).parentId, null);
    assert.equal(store.getPost(post.id).viewer.liked, true);
    assert.deepEqual(store.auditInvariants(), []);
    await engine.stop();
  } catch (cause) {
    const context = `seed=${seed} step=${step} op=${operation}`;
    if (cause instanceof Violation) throw new Violation(cause.invariant, `${context} ${cause.message}`, cause);
    throw new Error(`${context} ${String(cause)}`, { cause });
  } finally {
    evidence.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function discoveryFeed(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "infinite-feed-discovery-"));
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) });
  t.after(() => {
    evidence.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const store = new FeedStore(evidence);
  for (const id of ACTORS) store.upsertProfile(profile(id));
  const nowMs = Date.parse("2026-01-01T12:00:00Z");
  const hoursAgo = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString();
  const post = (authorId: string, body: string, fields: Partial<Draft> = {}) => store.createPost({
    authorId, body, createdAt: hoursAgo(0), kind: "post", authority: "swarm-debate", stance: "neutral", ...fields,
  });
  const timeline = (tab: "for-you" | "following" = "for-you") => store.getTimeline(
    { tab, limit: 100, nowMs }, { speed: "paused", runtime: "paused", tickSeq: 0, lastTickAt: null },
  ).items;
  return { store, post, timeline, hoursAgo };
}

test("The cursor reaches ranked posts after 1,001 pins without repeating a resolved decision", async t => {
  const { store, post } = discoveryFeed(t);
  const pins = store.runAtomic(() => Array.from({ length: 1001 }, (_, i) =>
    post(PERSONAS[0], "Choose a review", {
      kind: "decision", authority: "host-receipt",
      decision: { kind: "mission", targetId: "review", decisionId: String(i), question: "Review?",
        options: [], requiresOwner: true, resolved: false },
    })));
  const updates = store.runAtomic(() => Array.from({ length: 257 }, (_, i) => post(TOP, `Update ${i}`)));
  const runtime = { speed: "paused", runtime: "paused", tickSeq: 0, lastTickAt: null } as const;
  const query = { tab: "for-you", nowMs: Date.now(), limit: 100 } as const;
  const first = store.getTimeline(query, runtime);
  assert.equal(first.items.length, 100);
  assert.ok(first.nextCursor);
  store.updatePostDecision(first.items[0].id, decision => ({ ...decision, resolved: true }));
  const ids = first.items.map(p => p.id);
  let cursor: string | null = first.nextCursor;
  while (cursor) {
    assert.ok(cursor.length <= 6144);
    const next = store.getTimeline({ ...query, cursor }, runtime);
    ids.push(...next.items.map(p => p.id));
    assert.ok(next.items.length && ids.length <= pins.length + updates.length);
    cursor = next.nextCursor;
  }
  const newestPins = pins.map(p => p.id).reverse();
  assert.deepEqual(ids.slice(0, pins.length), newestPins);
  assert.deepEqual(ids.slice(pins.length).sort(), updates.map(p => p.id).sort());

  store.setProfileFlags(PERSONAS[0], { muted: true });
  assert.equal(store.getStatus(0, runtime, "decisions").newPosts?.count, pins.length - 1);
  assert.equal(store.getStatus(0, runtime, "for-you").newPosts?.count, pins.length - 1 + updates.length);
  const search = await store.search("Choose a review", runtime);
  assert.deepEqual(search.posts.map(p => p.id), newestPins.slice(1, 51));
});

test("For You learns from active owner choices and surfaces new replies in conversations the owner joined", t => {
  const { store, post, timeline, hoursAgo } = discoveryFeed(t);
  const [critic, builder, reviewer] = PERSONAS;
  const prior = post(critic, "Proposed a check", { createdAt: hoursAgo(4) });
  const update = post(critic, "Revised the check");
  const newer = post(builder, "Started another check");
  store.setEngagement(prior.id, OWNER, "view", true);
  store.setEngagement(prior.id, reviewer, "bookmark", true);
  assert.equal(timeline()[0].id, newer.id);
  for (const kind of ["like", "bookmark", "repost"] as const) {
    store.setEngagement(prior.id, OWNER, kind, true);
    const first = timeline()[0];
    assert.equal(first.id, update.id, kind);
    assert.equal(first.discoveryReason, "affinity");
    store.setEngagement(prior.id, OWNER, kind, false);
    assert.equal(timeline()[0].id, newer.id, `undo ${kind}`);
  }
  post(OWNER, "Please review", {
    kind: "reply", authority: "owner-direction", parentId: prior.id, createdAt: hoursAgo(3),
  });
  const reply = post(reviewer, "Found a missing case", { kind: "reply", parentId: prior.id });
  post(builder, "Another update");
  const first = timeline()[0];
  assert.equal(first.id, reply.id);
  assert.equal(first.discoveryReason, "conversation");
});

test("For You makes room for a new agent while Following stays chronological", t => {
  const { store, post, timeline, hoursAgo } = discoveryFeed(t);
  const stale = post(PERSONAS[1], "Old discussion", { createdAt: hoursAgo(24) });
  const fresh = post(PERSONAS[0], "A new perspective");
  const followed = Array.from({ length: 7 }, (_, index) => {
    const id = `swarm:worker${index}`;
    store.upsertProfile(profile(id));
    store.setFollow(OWNER, id, true);
    return post(id, `Progress on task ${index}`).id;
  });
  const items = timeline();
  assert.equal(items[0].discoveryReason, "following");
  assert.ok(items.slice(0, 4).some(item => item.id === fresh.id && item.discoveryReason === "discovery"));
  assert.equal(items.at(-1)?.id, stale.id);
  assert.deepEqual(timeline("following").map(item => item.id), followed.reverse());
});

test("For You puts recent host work ahead of a heated burst and diversifies authors and threads without losing posts", t => {
  const { store, post, timeline, hoursAgo } = discoveryFeed(t);
  const [critic, builder, reviewer] = PERSONAS;
  const receipt = post(TOP, "The integration check passed", {
    authority: "host-receipt", sourceKey: "check:integration", createdAt: hoursAgo(0.25),
    linkedEntity: { kind: "project", id: "rehearsal" },
  });
  const independent = post(reviewer, "Reviewing the release plan");
  store.setFollow(OWNER, critic, true);
  store.setFollow(OWNER, builder, true);
  const repeat = post(critic, "Review the schedule");
  const heated = post(critic, "Challenge the estimate", { heated: true });
  const replies = Array.from({ length: 12 }, (_, index) => post(builder, `Counterpoint ${index}`, {
    kind: "fight", stance: "challenge", parentId: heated.id,
  }));
  const items = timeline();
  assert.equal(items[0].id, receipt.id);
  assert.equal(items[0].discoveryReason, "project");
  assert.deepEqual(items.slice(1, 3).map(item => item.id), [heated.id, independent.id]);
  const expected = [receipt, independent, repeat, heated, ...replies];
  assert.deepEqual(items.map(item => item.id).sort(), expected.map(item => item.id).sort());
});

test("Feed retains the newest 1,000 keyed receipts and eight days of scoped turn records", t => {
  const directory = mkdtempSync(join(tmpdir(), "infinite-feed-retention-"));
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) });
  const start = Date.parse("2026-01-01T23:45:00Z");
  const day = 86_400_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  try {
    const store = new FeedStore(evidence);
    const sourceKey = "compose:replay";
    store.runAtomic(() => {
      store.upsertProfile(profile(OWNER));
      store.createPost({ authorId: OWNER, kind: "post", authority: "owner-direction", stance: "neutral", body: "Draft", sourceKey });
      for (let i = 0; i <= 1000; i++) store.completeRequest(String(i), { i }, () => i);
    });
    for (let i = 0; i <= 8; i++) {
      t.mock.timers.setTime(start + day * i);
      store.recordModelTurn("rehearsal");
    }
    const now = Date.now();
    assert.equal(store.modelTurnsLastHour(now + 3_599_999), 1);
    assert.equal(store.modelTurnsLastHour(now + 3_600_000), 0);
    evidence.read(db => {
      const rows = db.all<{ request_id: string; fingerprint: string }>("SELECT request_id, fingerprint FROM feed_requests ORDER BY rowid");
      assert.equal(rows.length, 1000);
      assert.equal(rows[0].request_id, db.index("feed-request", "1"));
      assert.equal(rows[999].request_id, db.index("feed-request", "1000"));
      assert.equal(rows[999].fingerprint, db.index("feed-fingerprint", JSON.stringify({ i: 1000 })));
      assert.equal(db.get("SELECT source_key_hash FROM feed_posts")?.source_key_hash, db.index("feed-source", sourceKey));
      assert.equal(db.all("SELECT meta_key FROM feed_meta WHERE meta_key LIKE 'model-turns:%'").length, 8);
    });
    const spend = withFeedSpend(evidence, () => ({ available: true, tokens: 0, listUsd: 0, spentUsd: 0, unmeasuredSessions: 0 }));
    assert.equal(spend({ scope: "host", sinceMs: now - 7 * day, now, window: "week" }).unmeasuredSessions, 8);
  } finally {
    evidence.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Host credentials stay out of projected posts and control labels", async () => {
  const directory = mkdtempSync(join(tmpdir(), "infinite-feed-projection-"));
  const evidence = new EvidenceStore({ databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) });
  try {
    const store = new FeedStore(evidence);
    for (const [index, prefix] of ["Bearer ", "api_key=", "password: ", "access_token=", "~/workspace/"].entries()) {
      const projector = new FeedProjector(store, projectedGoal(index + 1, prefix + "example-value"));
      await projector.sync();
      const post = store.recentPosts(1)[0];
      assert.equal(post.linkedEntity?.kind, "goal");
      assert.equal(post.linkedEntity?.label, "Sensitive text withheld");
      assert.match(post.body, /^(?:The goal is running|Working toward the goal)\.$/);
      assert.doesNotMatch(JSON.stringify([post, store.getPost(post.id)]), /example-value/);
    }
  } finally {
    evidence.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const SEEDS = 40;
test("Feed keeps twelve invariants after every operation and SQLite restart", { timeout: 120_000 }, async t => {
  const counts: Counts = {};
  const only = process.env.FEED_SIM_SEED;
  const seeds = only === undefined ? Array.from({ length: SEEDS }, (_, index) => index + 1) : [Number(only)];
  for (const seed of seeds) {
    assert.ok(Number.isSafeInteger(seed));
    await simulate(seed, counts);
  }
  t.diagnostic(`Feed simulator ran ${seeds.length} seeds from ${seeds[0]}. Coverage ${JSON.stringify(counts)}`);
  for (const op of OPS) assert.ok(counts[op] >= seeds.length * 2, `${op} coverage fell below two per seed`);
  assert.equal(counts.verified, [...OPS, ...DIRECTION_OPS].reduce((total, op) => total + (counts[op] ?? 0), 0));
  if (only === undefined) {
    for (const op of DIRECTION_OPS) assert.ok(counts[op] >= DIRECTED_SEEDS * 2, `${op} coverage fell below two per directed seed`);
    for (const op of ["like", "unlike", "repost", "unrepost", "bookmark", "unbookmark", "view", "follow", "unfollow",
      "agent-follow", "agent-unfollow", "mute", "unmute", "pause", "resume"]) {
      assert.ok(counts[`changed-${op}`] >= 15, `${op} changed fewer than 15 records`);
    }
    for (const event of [...DIRECTION_FAULTS, "sent-again"])
      assert.ok(counts[`direction-${event}`] >= DIRECTED_SEEDS, `${event} happened less than once per directed seed`);
  }
});

function mutateDatabase(path: string, write: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(path);
  try {
    write(db);
  } finally {
    db.close();
  }
}

const MUTANTS: Mutant[] = [
  {
    invariant: "seq-monotonic", name: "deletion forgets the last issued sequence",
    mutate: (_, path) => mutateDatabase(path, db => db.exec(`
      CREATE TRIGGER IF NOT EXISTS forget_deleted_seq BEFORE INSERT ON feed_meta
      WHEN NEW.meta_key='deleted-seq' BEGIN SELECT RAISE(IGNORE); END;
    `)),
  },
  {
    invariant: "seq-monotonic", name: "a post reuses the previous notification sequence",
    mutate: (_, path) => mutateDatabase(path, db => db.exec(`
      CREATE TRIGGER IF NOT EXISTS reuse_sequence AFTER INSERT ON feed_posts
      WHEN EXISTS (SELECT 1 FROM feed_notifications WHERE seq = NEW.seq - 1)
      BEGIN UPDATE feed_posts SET seq = NEW.seq - 1 WHERE post_id = NEW.post_id; END;
    `)),
  },
  {
    invariant: "counter-parity", name: "a like skips the counter update",
    mutate: (_, path) => mutateDatabase(path, db => db.exec(`
      CREATE TRIGGER IF NOT EXISTS skip_like BEFORE UPDATE OF like_count ON feed_posts
      WHEN NEW.like_count > OLD.like_count BEGIN SELECT RAISE(IGNORE); END;
    `)),
  },
  {
    invariant: "projection-idempotency", name: "a retry skips source deduplication",
    mutate(store) {
      const write = store.createPost.bind(store);
      store.createPost = draft => write(draft.sourceKey && store.postBySourceKey(draft.sourceKey)
        ? { ...draft, sourceKey: undefined } : draft);
    },
  },
  {
    invariant: "request-idempotency", name: "a replay repeats the write",
    mutate(store) {
      store.runIdempotent = async <T>(_id: string, _payload: unknown, fn: () => Promise<T> | T): Promise<T> => fn();
    },
  },
  {
    invariant: "follow-self-forbid", name: "a self follow bypasses both write guards",
    mutate(store, path) {
      const follow = store.setFollow.bind(store);
      store.setFollow = (actor, target, active) => {
        if (!active || actor !== target) return follow(actor, target, active);
        mutateDatabase(path, db => {
          db.exec("PRAGMA ignore_check_constraints=ON");
          db.prepare("INSERT INTO feed_follows VALUES (?, ?, ?)").run(actor, target, new Date().toISOString());
        });
        return store.getProfile(actor);
      };
    },
  },
  {
    invariant: "honesty-provenance", name: "a writer records an agent claim as a host receipt",
    mutate(store) {
      const write = store.createPost.bind(store);
      store.createPost = draft => write(draft.authority === "agent-claim" ? { ...draft, authority: "host-receipt" } : draft);
    },
  },
  {
    invariant: "opportunity-state-parity", name: "opportunity state exists only in memory",
    mutate(store) {
      const volatile = new Map<string, OpportunityState>();
      store.opportunityState = id => ({ state: volatile.get(id) });
      store.setOpportunityState = (id, state) => { volatile.set(id, state); };
    },
  },
  ...DIRECTION_MUTANTS,
  { invariant: "halt-and-fuse-fence", name: "the arena ignores a host halt", bypass: "halt" },
  { invariant: "halt-and-fuse-fence", name: "the arena ignores an open host fuse", bypass: "fuse" },
];

for (const mutant of MUTANTS) {
  test(`the Feed simulator catches ${mutant.invariant} when ${mutant.name}`, async () => {
    await assert.rejects(simulate(1, {}, mutant), (cause: unknown) => {
      assert.ok(cause instanceof Violation, String(cause));
      assert.equal(cause.invariant, mutant.invariant, cause.message);
      assert.match(cause.message, /seed=1 /);
      if (mutant.bypass) assert.ok(cause.message.includes(`the ${mutant.bypass} gate admitted a turn`), cause.message);
      return true;
    });
  });
}

const WRITER_SEEDS = 12;

function writerClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
  return { advance: (ms: number) => t.mock.timers.tick(ms) };
}

test("Feed post writing keeps thirteen invariants after every step, fault and restart", { timeout: 120_000 }, async t => {
  const counts: Counts = {};
  const clock = writerClock(t);
  const only = process.env.FEED_SIM_SEED;
  const seeds = only === undefined ? Array.from({ length: WRITER_SEEDS }, (_, index) => index + 1) : [Number(only)];
  for (const seed of seeds) {
    assert.ok(Number.isSafeInteger(seed));
    await simulateWriter(seed, counts, clock);
  }
  t.diagnostic(`Feed writer simulator ran ${seeds.length} seeds from ${seeds[0]}. Coverage ${JSON.stringify(counts)}`);
  for (const op of WRITER_OPS) assert.ok(counts[op] >= seeds.length * 2, `${op} coverage fell below two per seed`);
  for (const effect of WRITER_EFFECTS) assert.ok(counts[effect] >= seeds.length, `${effect} happened less than once per seed`);
});

for (const mutant of WRITER_MUTANTS) {
  test(`the Feed writer simulator catches ${mutant.invariant} when ${mutant.name}`, async t => {
    await assert.rejects(simulateWriter(1, {}, writerClock(t), mutant), (cause: unknown) => {
      assert.ok(cause instanceof WriterViolation, String(cause));
      assert.equal(cause.invariant, mutant.invariant, cause.message);
      assert.match(cause.message, /seed=1 /);
      assert.match(cause.message, mutant.detail);
      return true;
    });
  });
}
