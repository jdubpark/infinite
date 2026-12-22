import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeedArenaSpeed, FeedPost } from "@infinite/attention/feed";
import type { EntryHead } from "../packages/host/src/evidence/entry-types.js";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { FeedEngine, type FeedControls } from "../packages/host/src/feed-engine.js";
import { FeedProjector, type FeedPostOffer, type FeedPublisher } from "../packages/host/src/feed-projector.js";
import { sensitiveFeedText, type FeedAgentTurnRunner } from "../packages/host/src/feed-runner.js";
import { FeedStore } from "../packages/host/src/feed-store.js";
import { feedVoice } from "../packages/host/src/feed-voice.js";
import { FuseService } from "../packages/host/src/fuse/service.js";
import { HaltService } from "../packages/host/src/halt/service.js";
import type { TeamView } from "../packages/host/src/team-types.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import type { Config } from "../packages/host/src/types.js";
import { lineup } from "./mission-harness.js";
import { bump, rand, type Counts } from "./outcome-sim-script.js";

export const WRITER_OPS = [
  "turn", "work", "sensitive", "entry", "question", "result", "succeed", "fail", "timeout", "invalid", "halt", "fuse", "project-fuse",
  "own-billing", "release", "disable", "enable", "hour", "speed", "pause", "resume", "pause-team", "pause-shared", "resume-team",
  "withdraw", "fault", "delete-session", "delete-evidence", "remove-record", "restart",
] as const;
export const WRITER_EFFECTS = [
  "model-post", "local-after-fail", "local-after-timeout", "local-after-invalid", "sensitive-withheld",
  "local-while-halted", "local-while-fuse-held", "local-while-project-fuse-held", "local-while-disabled", "local-at-limit",
  "local-while-team-paused", "local-for-question", "answer-dropped-after-gate-change", "answer-dropped-after-team-pause",
  "answer-dropped-after-shared-pause", "local-after-shared-pause", "answer-dropped-after-own-billing",
  "deleted-while-pending", "record-removed-while-pending", "dropped-by-retention", "paused-while-pending", "stopped-while-pending",
  "withdrawn-while-queued", "withdrawn-while-pending", "rolled-back-offer", "rolled-back-while-slots-busy",
] as const;

type Operation = typeof WRITER_OPS[number];
type Outcome = "succeed" | "fail" | "timeout" | "invalid";
export type WriterInvariant = "one-post-per-source-key" | "no-model-call-while-fenced" | "sensitive-text-stays-out"
  | "paused-author-stays-silent" | "paused-author-gets-no-model-call" | "withdrawn-entry-gets-no-post"
  | "rolled-back-projection-queues-nothing" | "post-holds-only-agent-sentences" | "closed-gate-drops-the-answer"
  | "retention-change-drops-the-answer" | "current-draft-settles-once" | "deleted-evidence-gets-no-post"
  | "question-report-gets-no-model-call";
export type WriterSystem = { store: FeedStore; engine: FeedEngine; databasePath: string; withheld: (sourceKey?: string) => string | undefined };
export type WriterMutant = {
  name: string;
  invariant: WriterInvariant;
  detail: RegExp;
  bypass?: "halt" | "fuse" | "limit" | "disabled";
  advanceCursor?: true;
  mutate?: (system: WriterSystem) => void;
};
type Draft = {
  entity: string;
  kind: "turn" | "entry" | "work" | "result";
  said?: string;
  sentences: readonly string[];
  withheld: boolean;
  removed: boolean;
  withdrawn: boolean;
  question: boolean;
  picked: boolean;
  outdated: boolean;
  dropped?: string;
  key?: string;
  authorId?: string;
};
type Call = {
  draft: Draft;
  budget: number;
  epoch: number;
  deletions: number;
  open: boolean;
  own: boolean;
  resolve: (picks: number[]) => void;
  reject: (error: Error) => void;
};
type Session = { id: string; at: string; state: "working" | "turn-finished"; draft: Draft };

export class WriterViolation extends Error {
  constructor(readonly invariant: WriterInvariant, detail: string, cause?: unknown) {
    super(`${invariant} ${detail}`, { cause });
  }
}

function check(name: WriterInvariant, verify: () => void) {
  try {
    verify();
  } catch (cause) {
    throw new WriterViolation(name, String(cause), cause);
  }
}

const CREDENTIAL = "api_key=example-test-value";
const HOME = "/home/dev/projects/infinite";
const PRIVATE = [CREDENTIAL, HOME, "file:", "OPENCODE_SERVER_PASSWORD"];
const WORKING = ["Picking this up now.", "Working on this.", "Back at it."];
const BUDGET = { terse: 1, casual: 2, plain: 2, technical: 3 } as const;
const DROPPED = {
  "gate-change": "the gate closed",
  "team-pause": "its team was paused",
  "shared-pause": "its team was paused without a projection",
  "own-billing": "its own turn opened the spend fuse",
} as const;
const HOUR_MS = 3_600_000;
const WRITE_SLOTS = 2;
const EPOCH = Date.parse("2026-01-01T00:00:00.000Z");
const at = (second: number) => new Date(EPOCH + second * 1000).toISOString();
const chosen = (count: number, budget: number) => budget === 1 ? [count] : [count, 1];
const flush = async () => {
  for (let round = 0; round < 2; round++) await new Promise(resolve => setImmediate(resolve));
};

export async function simulateWriter(seed: number, counts: Counts, clock: { advance(ms: number): void }, mutant?: WriterMutant) {
  const random = rand(seed);
  const directory = mkdtempSync(join(tmpdir(), "infinite-feed-writer-"));
  const options = { databasePath: evidenceDatabasePath(directory), vaultKey: randomBytes(32) };
  const maxTurnsPerHour = random.int(3, 5);
  const feed = { enabled: true, speed: "paused" as FeedArenaSpeed, maxTurnsPerHour };
  const config: Config = {
    stateDir: directory, runDir: join(directory, "run"), keyFile: join(directory, "key"),
    port: 0, origin: "http://localhost", tokens: [], agents: {}, environment: "local", enableDemo: true, maxSessions: 4,
    projects: [{ id: "rehearsal", name: "Rehearsal", path: directory }, { id: "component", name: "Component", path: directory }],
    autonomy: { fuse: { host: { launchesPerHour: 1 } } },
    feed,
  };
  const sessions = new Map<string, Session>();
  const teams = new Map(["t1", "t2"].map(id => [id, [] as EntryHead[]]));
  const boards = new Map(teams);
  const teamPaused = new Set<string>();
  const drafts: Draft[] = [];
  const bySaid = new Map<string, Draft>();
  const byClean = new Map<string, Draft>();
  const calls: Call[] = [];
  const callTimes: number[] = [];
  const faults: { invariant: WriterInvariant; detail: string }[] = [];
  const authors = new Map<string, string>();
  const paused = new Map<string, number>();
  let queued = new Set<string>();
  let gate: "clear" | "halt" | "fuse" = "clear";
  let projectFuse = false;
  let armed = false;
  let spent = false;
  let own = false;
  let shared: string | undefined;
  let faulting: Draft | undefined;
  let missionId = "m1";
  let missions = 1;
  let lineage = 2;
  let result: { at: string; draft: Draft } | undefined;
  let speed: FeedArenaSpeed = "paused";
  let step = 0;
  let epoch = 0;
  let deletions = 0;
  let serial = 0;
  let spare = 2;
  let operation: Operation | "drain" = "turn";
  let evidence = new EvidenceStore(options);

  const used = () => callTimes.filter(time => time > Date.now() - HOUR_MS).length;
  const inFlight = () => calls.filter(call => call.open && call.epoch === epoch);
  const writing = (made: Draft) => inFlight().some(call => call.draft === made);
  const shut = (made?: Draft) => gate === "halt" ? "while-halted" : gate === "fuse" || spent ? "while-fuse-held"
    : made?.kind === "result" && projectFuse ? "while-project-fuse-held" : !feed.enabled ? "while-disabled" : undefined;
  const fence = (made?: Draft) => shut(made) ?? (used() >= maxTurnsPerHour ? "at-limit" : undefined);
  const held = (made: Draft) => made.kind === "entry" && teamPaused.has(made.entity);
  const withheld = (sourceKey?: string) => drafts.find(made => made.withheld && made.key === sourceKey)?.said;
  const gone = (kind: string) => new TeamError(404, `${kind}-not-found`, `This ${kind} does not exist.`);
  const team = (id: string) => ({
    id, projectId: "rehearsal", provider: "claude", title: `Team ${id}`, revision: 1, round: 0,
    status: teamPaused.has(id) ? "paused" : "implementing",
    createdAt: at(0), updatedAt: at(0), lastActivityAt: at(0), steering: [], waitReasons: [],
    members: [{ memberId: "builder", role: "implementer", sessionId: `${id}-builder`, status: "working", title: "Builder", startedAt: at(0) }],
  }) as unknown as TeamView;

  const host = {
    manager: {
      list: async () => [...sessions.values()].map(session => ({
        id: session.id, projectId: "rehearsal", provider: "claude", title: `Session ${session.id}`, status: "running", createdAt: at(0),
        attention: {
          state: session.state, since: session.at, now: session.at, lastActivityAt: session.at, source: "hook", hooks: "active",
          hookErrors: 0, sawTurnEnd: true, lastMessage: session.draft.said ?? "A message from the turn before.",
        },
      })),
      metaRevision: () => undefined,
      meta: (id: string) => {
        if (!sessions.has(id)) throw Object.assign(new Error("No session metadata"), { code: "ENOENT" });
        return { session: {} };
      },
    },
    cmux: undefined, permissions: { holder: () => "owner" }, missionManagedSession: () => false,
    teams: {
      list: () => [...teams.keys()].map(team),
      get: (id: string) => {
        if (!teams.has(id)) throw gone("team");
        return team(id);
      },
      hasRecordFile: (id: string) => teams.has(id),
      decisionQueueCandidates: () => [], decisionQueueSessionOrigin: () => undefined, promptOwner: () => "user",
    },
    missions: {
      list: () => [mission()], peek: (id: string) => id === missionId ? mission() : undefined,
      get: (id: string) => {
        if (id !== missionId) throw gone("mission");
        return mission();
      },
      hasRecordFile: (id: string) => id === missionId, decisionQueueCandidates: () => [],
    },
    goals: { decisionAnswerable: () => false, list: () => [], get: () => undefined },
    blackboard: {
      list: (teamId: string, query?: { since?: number }) => {
        const since = query?.since ?? 0;
        const entries = (boards.get(teamId) ?? []).filter(entry => entry.seq > since);
        return { entries, cursor: entries.at(-1)?.seq ?? since, more: false };
      },
      get: (teamId: string, entryId: string) => {
        const head = boards.get(teamId)?.find(entry => entry.entryId === entryId);
        return head && { head, body: "" };
      },
    },
  } as unknown as FeedControls;

  function mission() {
    return {
      id: missionId, title: "Mission across two projects", revision: 1, status: "working", lineup, createdAt: at(0), updatedAt: at(0),
      repoProjectIds: ["rehearsal", "component"],
      ...(result ? { result: { revision: 1, at: result.at, summary: result.draft.said } } : {}),
    };
  }

  const runner: FeedAgentTurnRunner = {
    runtime: "llm",
    async run() {
      throw new Error("The writer simulator starts no debate turn");
    },
    writePost(input, signal) {
      const made = byClean.get(input.sentences.join(" "));
      const tripped = own;
      own = false;
      const reason = tripped ? undefined : fence(made);
      if (reason) faults.push({ invariant: "no-model-call-while-fenced", detail: `the writer was called ${reason}` });
      callTimes.push(Date.now());
      if (!made || input.sentences.some(sentence => sensitiveFeedText(sentence) || PRIVATE.some(text => sentence.includes(text)))
          || input.budget !== BUDGET[input.voice]) {
        faults.push({ invariant: "sensitive-text-stays-out", detail: "the writer received text that no clean message produced" });
        return Promise.reject(new Error("Unknown writer input"));
      }
      if (held(made)) faults.push({ invariant: "paused-author-gets-no-model-call", detail: `the writer was called for paused team ${made.entity}` });
      if (made.withdrawn) faults.push({ invariant: "withdrawn-entry-gets-no-post", detail: `the writer received withdrawn entry ${made.said}` });
      if (made.question) faults.push({ invariant: "question-report-gets-no-model-call", detail: `the writer received question report ${made.said}` });
      made.outdated = false;
      return new Promise<number[]>((resolve, reject) => {
        const call: Call = { draft: made, budget: input.budget, epoch, deletions, open: true, own: tripped, resolve, reject };
        signal.addEventListener("abort", () => {
          call.open = false;
          reject(new Error("The engine stopped"));
        }, { once: true });
        calls.push(call);
      });
    },
  };

  function observe(offer: FeedPostOffer, publish: FeedPublisher) {
    const source = offer.draft;
    const made = source.kind === "entry" || source.kind === "plan-result" || source.kind === "session" && source.said
      ? bySaid.get(source.said ?? "")
      : source.kind === "session" ? [...sessions.values()].find(session =>
        session.id === offer.linkedEntity.id && session.at === offer.createdAt && session.draft.kind === "work")?.draft
        : undefined;
    if (faulting && made === faulting) {
      if (publish(offer) === "queued" && !queued.has(offer.sourceKey)) bump(counts, "rolled-back-offer");
      throw new Error("projection fault");
    }
    if (made) {
      made.key = offer.sourceKey;
      made.authorId = offer.authorId;
    }
    if (offer.linkedEntity.kind === "session") authors.set(offer.linkedEntity.id, offer.authorId);
    const outcome = publish(offer);
    if (outcome === "queued") queued.add(offer.sourceKey);
    else if (made?.said) bump(counts, made.withheld ? "sensitive-withheld" : made.question ? "local-for-question"
      : `local-${held(made) ? "while-team-paused" : fence(made) ?? "while-open"}`);
    return mutant?.advanceCursor && outcome === "queued" && source.kind === "entry" ? "created" : outcome;
  }

  function open() {
    const store = new FeedStore(evidence);
    const bill = store.recordModelTurn.bind(store);
    store.recordModelTurn = projectId => {
      bill(projectId);
      if (!armed) return;
      armed = false;
      spent = true;
      own = true;
    };
    const halt = new HaltService({ config, key: options.vaultKey });
    const fuse = new FuseService({
      config, key: options.vaultKey, store: evidence, sessionExists: () => false, now: () => 1_800_000_000_000 + step,
    });
    const projector = new FeedProjector(store, host);
    const bypass = mutant?.bypass;
    const engine = new FeedEngine({
      store, runner, host,
      config: bypass === "limit" ? { ...config, get feed() { return { ...feed, maxTurnsPerHour: 1_000_000 }; } }
        : bypass === "disabled" ? { ...config, get feed() { return { ...feed, enabled: true }; } } : config,
      projector: { sync: (signal, publish) => projector.sync(signal, publish && (offer => observe(offer, publish))) },
      halt: bypass === "halt" ? { check: () => ({ state: "clear" }) } : halt,
      fuse: bypass === "fuse" ? { check: () => ({ state: "closed" }) } : {
        check: scope => spent ? { state: "open", cause: "A feed model turn reached the spend limit." }
          : projectFuse && scope.projectId === "component"
            ? { state: "open", cause: "The component project reached its spend limit." } : fuse.check(scope),
      },
    } as ConstructorParameters<typeof FeedEngine>[0]);
    mutant?.mutate?.({ store, engine, databasePath: options.databasePath, withheld });
    return { store, engine, halt, fuse };
  }

  try {
    let { store, engine, halt, fuse } = open();
    store.setSpeed(speed);

    function draft(entity: string, kind: Draft["kind"], sensitive = false): Draft {
      const id = ++serial;
      const sentences = kind === "work" ? [] : [
        `Checked case ${id} in redirect.ts.`, "The loop came from a stale cookie.",
        "I moved the refresh ahead of the read.", `The suite for case ${id} is green.`,
      ];
      const raw = [`Checked **case ${id}** in \`redirect.ts\`.`, ...sentences.slice(1)];
      if (sensitive) {
        raw.splice(random.int(0, 1), 0, random.pick([
          `The key is ${CREDENTIAL}.`, `It lives in ${HOME}/case-${id}.`,
          `See file:///srv/app/case-${id}.log.`, `Set OPENCODE_SERVER_PASSWORD=opaque-${id} first.`,
        ]));
      }
      const said = kind === "work" ? undefined : raw.join(" ");
      const made: Draft = {
        entity, kind, said, sentences, withheld: sensitive, removed: false, withdrawn: false, question: false, picked: false, outdated: false,
      };
      drafts.push(made);
      if (said) bySaid.set(said, made);
      if (said && !sensitive) byClean.set(sentences.join(" "), made);
      return made;
    }

    function turn(kind: "turn" | "work", sensitive: boolean, id?: string) {
      const name = id ?? (sessions.size < 2 ? `s${++spare}` : random.pick([...sessions.keys()]));
      const made = draft(name, kind, sensitive);
      sessions.set(name, { id: name, at: at(serial), state: kind === "work" ? "working" : "turn-finished", draft: made });
      return made;
    }

    function entry(id?: string, question = false) {
      const teamId = id ?? random.pick([...teams.keys()]);
      const made = draft(teamId, "entry");
      made.question = question;
      teams.get(teamId)!.push({
        entryId: `entry-${serial}`, seq: serial, scope: "run", runId: teamId, revision: 1, at: at(serial), kind: question ? "report" : "finding",
        author: "member", authority: "claim", authorMemberId: "builder", authorRole: "implementer", paths: [],
        summary: question ? `question: ${made.said}` : made.said!, bodyBytes: 0, state: "active",
      });
      return made;
    }

    function forget(entity: string) {
      for (const made of drafts) if (made.entity === entity) made.removed = true;
    }

    function retire(id: string) {
      if (id === missionId) {
        result = undefined;
        missionId = `m${++missions}`;
      } else {
        const board: EntryHead[] = [];
        const next = `t${++lineage}`;
        teams.delete(id);
        teamPaused.delete(id);
        teams.set(next, board);
        boards.set(next, board);
      }
      forget(id);
    }

    function erase(id: string) {
      boards.delete(id);
      deletions++;
      assert.equal(evidence.deleteRun(id), true);
    }

    function pendingEntity(known: (entity: string) => boolean) {
      return inFlight().map(call => call.draft.entity).find(known);
    }

    async function setGate(next: typeof gate, requestId: string) {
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

    function silenced(made: Draft) {
      const author = made.authorId ?? authors.get(made.entity);
      return Boolean(author && paused.has(author));
    }

    async function settle(call: Call, outcome: Outcome) {
      const made = call.draft;
      const quiet = silenced(made);
      const stale = call.deletions !== deletions;
      const closed = shut(made) ? call.own && spent ? "own-billing" : "gate-change"
        : held(made) ? shared === made.entity ? "shared-pause" : "team-pause" : undefined;
      const count = made.sentences.length;
      call.open = false;
      if (outcome === "succeed" && !made.removed && stale) made.outdated = true;
      if (outcome === "succeed" && !made.removed && !stale && !quiet && !made.withdrawn) {
        if (closed) made.dropped = DROPPED[closed];
        else made.picked = true;
      }
      if (outcome === "succeed") call.resolve(chosen(count, call.budget));
      else if (outcome === "invalid") call.resolve(random.pick([
        [], [0], [count + 1], [1, 1], [1.5], Array.from({ length: call.budget + 1 }, (_, index) => index + 1),
      ]));
      else call.reject(outcome === "timeout" ? new DOMException("The operation timed out.", "TimeoutError") : new Error("Feed provider request failed"));
      bump(counts, made.removed ? "deleted-while-pending" : stale ? "dropped-by-retention" : quiet ? "paused-while-pending"
        : made.withdrawn ? "withdrawn-while-pending" : outcome !== "succeed" ? `local-after-${outcome}`
        : closed ? `answer-dropped-after-${closed}` : "model-post");
      await flush();
    }

    async function restart() {
      const pending = inFlight();
      await engine.stop();
      await flush();
      const rows = store.recentPosts(1000);
      assert.ok(pending.every(call => !call.open), "a stopped engine left a writer call open");
      assert.ok(!pending.some(call => rows.some(row => row.sourceKey && row.sourceKey === call.draft.key)), "a post appeared after the engine stopped");
      if (pending.length) bump(counts, "stopped-while-pending", pending.length);
      evidence.close();
      evidence = new EvidenceStore(options);
      epoch++;
      ({ store, engine, halt, fuse } = open());
    }

    function bodies(made: Draft) {
      if (made.kind === "work") return { local: WORKING, model: undefined, budget: 0, tag: "" };
      const voice = feedVoice(made.authorId!);
      const budget = BUDGET[voice];
      const tag = made.kind === "entry" && !made.question && voice === "technical" ? " #finding" : "";
      const text = (numbers: number[]) => numbers.map(number => made.sentences[number - 1]).join(" ") + tag;
      return {
        local: [text(Array.from({ length: budget }, (_, index) => index + 1))],
        model: text(chosen(made.sentences.length, budget).sort((a, b) => a - b)), budget, tag,
      };
    }

    function ownSentences(made: Draft, body: string) {
      const { budget, tag } = bodies(made);
      let rest = tag && body.endsWith(tag) ? body.slice(0, -tag.length) : body;
      let from = 0;
      let kept = 0;
      while (rest) {
        const index = made.sentences.findIndex((sentence, position) => position >= from && rest.startsWith(sentence));
        if (index < 0) return false;
        rest = rest.slice(made.sentences[index]!.length).trimStart();
        from = index + 1;
        kept++;
      }
      return kept > 0 && kept <= budget;
    }

    function verify() {
      const rows = store.recentPosts(1000);
      const byKey = new Map<string, FeedPost[]>();
      for (const row of rows) if (row.sourceKey) byKey.set(row.sourceKey, [...(byKey.get(row.sourceKey) ?? []), row]);
      const active = inFlight();
      const post = (made: Draft) => made.key ? byKey.get(made.key)?.[0] : undefined;
      const clean = (name: WriterInvariant) => {
        const fault = faults.find(item => item.invariant === name);
        assert.ok(!fault, fault?.detail);
      };
      check("one-post-per-source-key", () => {
        for (const [key, found] of byKey) assert.equal(found.length, 1, `source key ${key} has ${found.length} posts`);
        for (const made of new Set(active.map(call => call.draft))) {
          assert.equal(active.filter(call => call.draft === made).length, 1, `two writes are in flight for ${made.said}`);
        }
      });
      assert.ok(active.length <= WRITE_SLOTS, `${active.length} writes are in flight`);
      check("no-model-call-while-fenced", () => {
        clean("no-model-call-while-fenced");
        assert.equal(store.modelTurnsLastHour(), used(), "the hourly turn count differs from the writer calls");
      });
      check("sensitive-text-stays-out", () => {
        clean("sensitive-text-stays-out");
        for (const row of rows) {
          assert.ok(!sensitiveFeedText(row.body) && !PRIVATE.some(text => row.body.includes(text)), `post ${row.id} carries sensitive text`);
        }
      });
      check("paused-author-stays-silent", () => {
        for (const [author, seq] of paused) {
          assert.ok(!rows.some(row => row.authorId === author && row.seq > seq), `paused author ${author} posted`);
        }
      });
      check("paused-author-gets-no-model-call", () => clean("paused-author-gets-no-model-call"));
      check("question-report-gets-no-model-call", () => clean("question-report-gets-no-model-call"));
      check("withdrawn-entry-gets-no-post", () => {
        clean("withdrawn-entry-gets-no-post");
        for (const made of drafts) assert.ok(!made.withdrawn || !post(made), `withdrawn entry ${made.said} has a post`);
      });
      check("rolled-back-projection-queues-nothing", () => clean("rolled-back-projection-queues-nothing"));
      check("post-holds-only-agent-sentences", () => {
        for (const made of drafts) {
          const found = made.said && !made.removed ? post(made) : undefined;
          if (found) assert.ok(ownSentences(made, found.body), `draft ${made.said} became "${found.body}"`);
        }
      });
      check("closed-gate-drops-the-answer", () => {
        for (const made of drafts) {
          const found = made.dropped && !made.removed ? post(made) : undefined;
          if (found) assert.notEqual(found.body, bodies(made).model, `draft ${made.said} kept an answer that arrived after ${made.dropped}`);
        }
      });
      check("retention-change-drops-the-answer", () => {
        for (const made of drafts) {
          const found = made.outdated && !made.removed ? post(made) : undefined;
          if (found) assert.notEqual(found.body, bodies(made).model, `draft ${made.said} kept an answer that arrived after a retention change`);
        }
      });
      check("current-draft-settles-once", () => {
        for (const made of drafts) {
          if (made.removed || made.withdrawn) continue;
          const found = post(made);
          const live = made.kind === "entry" || (made.kind === "result" ? result?.draft === made : sessions.get(made.entity)?.draft === made);
          const pending = Boolean(made.key && queued.has(made.key)) || writing(made);
          if (found) {
            const { local, model } = bodies(made);
            assert.ok((made.picked ? [model] : local).includes(found.body), `draft ${made.said ?? made.kind} became "${found.body}"`);
            assert.equal(found.authority, made.kind === "work" ? "host-receipt" : "agent-claim");
          } else if (live) {
            assert.ok(pending || silenced(made), `draft ${made.said ?? made.kind} has no post and no pending write`);
          }
        }
      });
      check("deleted-evidence-gets-no-post", () => {
        clean("deleted-evidence-gets-no-post");
        for (const made of drafts) {
          if (!made.removed) continue;
          assert.ok(!post(made), `deleted draft ${made.said ?? made.kind} has a post`);
          if (made.said) assert.ok(!rows.some(row => row.body.includes(made.sentences[0]!)), `deleted draft ${made.said} has a post`);
        }
      });
      assert.equal(engine.runtime().speed, speed);
      assert.equal(Boolean(halt.view().host), gate === "halt");
      assert.equal(fuse.view().host.state, gate === "fuse" ? "open" : "closed");
      bump(counts, "verified");
    }

    async function sync() {
      queued = new Set();
      await engine.sync();
      await flush();
      verify();
    }

    async function apply(op: Operation, target?: string | Draft) {
      operation = op;
      step++;
      const requestId = `00000000-0000-4000-8000-${String(step).padStart(12, "0")}`;
      const name = typeof target === "string" ? target : undefined;
      switch (op) {
        case "turn": case "work": case "sensitive":
          turn(op === "work" ? "work" : "turn", op === "sensitive", name);
          break;
        case "entry": case "question":
          entry(name, op === "question");
          break;
        case "result":
          result = { draft: draft(missionId, "result"), at: at(serial) };
          break;
        case "succeed": case "fail": case "timeout": case "invalid": {
          if (!inFlight().length) {
            turn("turn", false);
            await sync();
          }
          const active = inFlight();
          const call = typeof target === "object" ? active.find(item => item.draft === target) : active.length ? random.pick(active) : undefined;
          if (call) await settle(call, op);
          else bump(counts, `${op}-idle`);
          break;
        }
        case "halt": case "fuse":
          await setGate(op, requestId);
          break;
        case "project-fuse":
          projectFuse = true;
          break;
        case "own-billing":
          armed = true;
          break;
        case "release":
          await setGate("clear", requestId);
          projectFuse = false;
          spent = false;
          break;
        case "disable": case "enable":
          feed.enabled = op === "enable";
          break;
        case "hour":
          clock.advance(HOUR_MS);
          break;
        case "speed":
          speed = speed === "paused" ? "normal" : "paused";
          await engine.updateArenaConfig("owner", { requestId, speed });
          break;
        case "pause": {
          const id = name ?? pendingEntity(entity => sessions.has(entity)) ?? [...sessions.keys()].find(entity => authors.has(entity));
          const author = id && sessions.has(id) ? authors.get(id) : undefined;
          if (!author || paused.has(author)) {
            bump(counts, "pause-idle");
            break;
          }
          await engine.profileAction("owner", author, { requestId, action: "pause" });
          paused.set(author, Math.max(0, ...store.recentPosts(1000).map(row => row.seq)));
          break;
        }
        case "resume":
          for (const [index, author] of [...paused.keys()].entries()) {
            await engine.profileAction("owner", author, { requestId: requestId.replace("-8000-", `-${8000 + index}-`), action: "resume" });
          }
          paused.clear();
          break;
        case "pause-team":
          teamPaused.add(name ?? pendingEntity(entity => teams.has(entity)) ?? random.pick([...teams.keys()]));
          break;
        case "pause-shared": {
          const id = name ?? pendingEntity(entity => teams.has(entity)) ?? random.pick([...teams.keys()]);
          const before = calls.length;
          const waiting = drafts.filter(made => made.entity === id && !made.removed && !made.withdrawn && made.key
            && queued.has(made.key) && !writing(made) && !store.postBySourceKey(made.key));
          if (!teamPaused.has(id)) shared = id;
          teamPaused.add(id);
          for (const call of inFlight().filter(item => item.draft.entity === id)) await settle(call, "succeed");
          for (const made of waiting) {
            if (store.postBySourceKey(made.key!) && !calls.slice(before).some(call => call.draft === made)) bump(counts, "local-after-shared-pause");
          }
          shared = undefined;
          break;
        }
        case "resume-team":
          teamPaused.clear();
          break;
        case "withdraw": {
          const waiting = (made: Draft) => made.kind === "entry" && !made.removed && !made.withdrawn
            && !(made.key && store.postBySourceKey(made.key)) && (writing(made) || Boolean(made.key && queued.has(made.key)));
          let made = typeof target === "object" ? target : drafts.find(waiting);
          if (!made) {
            made = entry();
            await sync();
          }
          if (!waiting(made)) {
            bump(counts, "withdraw-idle");
            break;
          }
          teams.get(made.entity)!.find(head => head.summary === made.said)!.state = "withdrawn";
          made.withdrawn = true;
          if (!writing(made)) bump(counts, "withdrawn-while-queued");
          break;
        }
        case "fault": {
          const made = turn("turn", false, name);
          const before = calls.length;
          const busy = inFlight().length === WRITE_SLOTS;
          faulting = made;
          const failed = await engine.sync().then(() => false, (cause: unknown) => {
            if (!String(cause).includes("projection fault")) throw cause;
            return true;
          }).finally(() => { faulting = undefined; });
          await flush();
          if (failed && busy) {
            await settle(inFlight()[0]!, "succeed");
            bump(counts, "rolled-back-while-slots-busy");
          }
          if (calls.slice(before).some(call => call.draft === made)) {
            faults.push({
              invariant: "rolled-back-projection-queues-nothing",
              detail: `a write started from a projection that rolled back${busy ? " while both slots were busy" : ""}`,
            });
          }
          if (!failed) bump(counts, "fault-idle");
          break;
        }
        case "delete-session": {
          const id = name ?? pendingEntity(entity => sessions.has(entity)) ?? [...sessions.keys()][0];
          if (!id || !sessions.delete(id)) {
            bump(counts, "delete-session-idle");
            break;
          }
          paused.delete(authors.get(id) ?? "");
          authors.delete(id);
          forget(id);
          deletions++;
          store.deleteSessions(new Set([id]));
          break;
        }
        case "delete-evidence": {
          const id = name ?? pendingEntity(entity => teams.has(entity) || entity === missionId) ?? random.pick([...teams.keys(), missionId]);
          retire(id);
          erase(id);
          break;
        }
        case "remove-record": {
          const id = name ?? pendingEntity(entity => teams.has(entity)) ?? random.pick([...teams.keys()]);
          const pending = inFlight().filter(call => call.draft.entity === id);
          retire(id);
          for (const call of pending) {
            await settle(call, "succeed");
            if (call.draft.key && store.postBySourceKey(call.draft.key)) {
              faults.push({ invariant: "deleted-evidence-gets-no-post", detail: `a write posted for team ${id} after its record was removed` });
            }
            bump(counts, "record-removed-while-pending");
          }
          erase(id);
          break;
        }
        case "restart":
          await restart();
          break;
      }
      await sync();
      bump(counts, op);
    }

    async function add(op: "turn" | "entry" | "result", name?: string) {
      await apply(op, name);
      return drafts.at(-1)!;
    }

    await apply("turn", "s1");
    await apply("speed");
    await apply("succeed");
    await apply("turn", "s1");
    await apply("fail");
    await apply("entry", "t1");
    await apply("timeout");
    await apply("hour");
    await apply("turn", "s1");
    await apply("invalid");
    await apply("sensitive", "s1");
    await apply("work", "s1");
    for (const [close, reopen] of [["halt", "release"], ["fuse", "release"], ["disable", "enable"]] as const) {
      await apply(close);
      await apply("turn", "s1");
      await apply(reopen);
    }
    await apply("result");
    await apply("succeed");
    await apply("project-fuse");
    await apply("result");
    await apply("release");
    await apply("result");
    await apply("delete-evidence", missionId);
    await apply("succeed");
    await apply("hour");
    await apply("question", "t2");
    await apply("entry", "t1");
    await apply("delete-evidence", "t1");
    await apply("succeed");
    await apply("entry", "t3");
    await apply("remove-record", "t3");
    await apply("hour");
    const leaving = await add("turn", "s2");
    const staying = await add("entry", "t2");
    await apply("delete-session", "s2");
    await apply("fail", leaving);
    await apply("succeed", staying);
    await apply("succeed", staying);
    await apply("hour");
    await apply("turn", "s1");
    await apply("restart");
    await apply("succeed");
    await apply("hour");
    for (let index = 0; index < maxTurnsPerHour; index++) {
      await apply("turn", "s1");
      await apply("succeed");
    }
    await apply("turn", "s1");
    await apply("hour");
    const hushed = await add("turn", "s1");
    await apply("pause", "s1");
    await apply("succeed", hushed);
    await apply("resume");
    await apply("succeed", hushed);
    await apply("hour");
    for (const [close, reopen] of [["halt", "release"], ["fuse", "release"], ["disable", "enable"]] as const) {
      const late = await add("turn", "s1");
      await apply(close);
      await apply("succeed", late);
      await apply(reopen);
    }
    await apply("hour");
    await apply("own-billing");
    const tripping = await add("turn", "s1");
    await apply("succeed", tripping);
    await apply("release");
    await apply("hour");
    for (let index = 1; index < maxTurnsPerHour; index++) {
      await apply("turn", "s1");
      await apply("succeed");
    }
    const last = await add("turn", "s1");
    await apply("fuse");
    await apply("succeed", last);
    await apply("release");
    await apply("hour");
    const benched = await add("entry", "t2");
    await apply("pause-team", "t2");
    await apply("entry", "t2");
    await apply("succeed", benched);
    await apply("resume-team");
    await apply("hour");
    await apply("entry", "t2");
    const other = await add("turn", "s1");
    await apply("entry", "t2");
    await apply("pause-shared", "t2");
    await apply("succeed", other);
    await apply("resume-team");
    await apply("hour");
    const first = await add("turn", "s1");
    const second = await add("result");
    const waiting = await add("entry", "t4");
    await apply("withdraw", waiting);
    await apply("succeed", first);
    await apply("succeed", second);
    const sent = await add("entry", "t4");
    await apply("withdraw", sent);
    await apply("succeed", sent);
    await apply("hour");
    await apply("result");
    await apply("entry", "t2");
    await apply("fault", "s1");
    await apply("succeed");
    await apply("succeed");
    await apply("hour");
    await apply("fault", "s1");
    await apply("succeed");
    await apply("hour");
    for (let cycle = 0; cycle < 2; cycle++) {
      const choices = [...WRITER_OPS];
      while (choices.length) await apply(choices.splice(random.int(0, choices.length - 1), 1)[0]!);
    }
    await apply("release");
    await apply("enable");
    await apply("resume");
    await apply("resume-team");
    operation = "drain";
    for (let round = 0; inFlight().length || queued.size; round++) {
      if (round === 20) throw new WriterViolation("current-draft-settles-once", "queued drafts never settled");
      for (const call of inFlight()) await settle(call, "succeed");
      await sync();
    }
    assert.deepEqual(store.auditInvariants(), []);
    await engine.stop();
  } catch (cause) {
    const context = `seed=${seed} step=${step} op=${operation}`;
    if (cause instanceof WriterViolation) throw new WriterViolation(cause.invariant, `${context} ${cause.message}`, cause);
    throw new Error(`${context} ${String(cause)}`, { cause });
  } finally {
    for (const call of calls) if (call.open) call.reject(new Error("The simulator ended"));
    evidence.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
