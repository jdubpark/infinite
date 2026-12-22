import { profileIdentityKey } from "./config-identity.js";
import type { UsageConfig } from "./config.js";
import { CONFIGURATIONS_MODULE, epochAt } from "./configuration-store.js";
import { type EvidenceIndexClass, canonicalJson } from "./evidence/crypto.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { EvidenceTx } from "./evidence/types.js";
import { attribution, recordedAssignments } from "./outcome-attribution.js";
import { applyOutcomeCost } from "./outcome-cost.js";
import { type Disposition, type Flag, type LinkState, exclusionOf, levels, replaces, reportDisposition, roundCounts } from "./outcome-rules.js";
import { ratingSignalId, recomputeRun, saveOutcomeRow } from "./outcome-signals.js";
import { OUTCOMES_MODULE, type OutcomePayload, type OutcomeRow, type RunSummaryPayload, type RunSummaryRow, readOutcome, readSummary, runSignals, writeOutcome, writeSignal, writeSummary } from "./outcome-store.js";
import { type FeatureMap, taskFeatures } from "./task-features.js";
import { profileIdentity, runEventKey, runSummaryCounts } from "./run-events.js";
import type { ReadStepFinding } from "./team-read-pool.js";
import type { TeamMember, TeamRun, TeamTask } from "./team-types.js";
import { usageModule } from "./usage-store.js";

const DEFAULT_LIMIT = 20;
const NO_ACTIVITY = "No activity for ";
const UNKNOWN = "(unknown)";
const UNKNOWN_FEATURE_MAP = "unknown";
const EVENT_UNKNOWN_PROJECT = "unknown";
const SETTLED: ReadonlySet<string> = new Set(["ready-for-review", "merged", "no-change", "cancelled"]);

type WriteOutcome = "written" | "unreadable";
class StoreFailure extends Error {}
let loggedUnreadable = false;
let loggedFailure = false;

type StoredRatingEntry = {
  result?: TeamTask["ownerRating"];
  target?: { kind: "task" | "scout" | "read"; revision: number; taskId: string; memberId?: string; findingKey?: string };
};

type BackfillContext = {
  map?: FeatureMap;
  readFindings?: Record<string, ReadStepFinding>;
  ratings?: Record<string, StoredRatingEntry>;
  epoch: (identity: string, at: string) => number;
  index: (cls: EvidenceIndexClass, value: string) => string;
};

type Snapshot = { revision: number; tasks: TeamTask[]; review?: TeamRun["review"] };

export function backfillRun(run: TeamRun, context: BackfillContext): { rows: OutcomeRow[]; summary: RunSummaryRow; skipped: number; rounds: number } {
  const snapshots: Snapshot[] = [
    { revision: run.revision, tasks: run.tasks, review: run.review },
    ...(run.continuations ?? []).map(continuation => ({ revision: continuation.revision, tasks: continuation.tasks, review: continuation.review })),
  ];
  const rounds = runRounds(run, snapshots);
  const goal = run.goal ? { id: run.goal.id, cycle: run.goal.cycle } : undefined;
  const rows: OutcomeRow[] = [];
  const searchAssignments = recordedAssignments(run);
  const source = "relayApplied" in run && run.relayApplied === true ? "relay" : "production";
  const payload: RunSummaryPayload = {
    projectId: run.projectId, ...(searchAssignments && { searchAssignments }), ...(goal ? { goal } : {}),
    ...(run.missionId ? { missionId: run.missionId } : {}), counts: runSummaryCounts(run), attempts: {},
    rounds: { total: rounds, attributed: 0, unattributed: 0, unknown: rounds },
    ...(run.baseCommit ? { currentBase: run.baseCommit } : {}),
  };
  const summary = { runId: run.id, source, payload };
  let skipped = 0;

  for (const [position, member] of run.members.entries()) {
    if (member.role !== "implementer" && member.role !== "scout") {
      skipped++;
      continue;
    }
    const snapshot = member.role === "implementer" ? snapshotOf(snapshots, member) : undefined;
    const task = snapshot?.tasks.find(item => item.id === member.taskId);
    const readStep = member.role === "scout" ? readStepForMember(run, member) : undefined;
    const findingRating = readStep ? context.readFindings?.[`${readStep.requestId}:${readStep.stepId}`]?.ownerRating : undefined;
    const scoutRating = member.role === "scout"
      ? scoutRatingForMember(context.ratings, member.memberId, findingRating)
      : undefined;
    const assignment = searchAssignments?.find(item => item.revision === member.revision && item.taskId === member.taskId);
    const contestant = assignment?.contestants.find(item => item.memberId === member.memberId);
    const disposition = endingOf(run, member, task) ?? contestant?.disposition;
    if (disposition === undefined) {
      skipped++;
      continue;
    }

    const group = run.members.slice(0, position).filter(earlier => earlier.revision === member.revision
      && earlier.role === member.role && earlier.taskId === member.taskId);
    const inherited = !contestant && member.role === "implementer" && group.some(earlier => earlier.cwd === member.cwd);
    const features = member.role === "scout"
      ? taskFeatures({ role: "scout", paths: [] }, context.map)
      : task
        ? taskFeatures({ role: "implementer", paths: task.paths, kind: task.kind, risk: task.risk, track: task.track }, context.map)
        : undefined;
    const sentinel = features === undefined;
    const area = features?.area ?? UNKNOWN;
    const identity = profileIdentity(member.modelProfile, member.provider ?? run.provider);
    const model = identity.model ?? "default";
    const effort = identity.effort ?? null;
    const epoch = context.epoch(profileIdentityKey({ provider: identity.provider, model: identity.model ?? null, effort }), member.startedAt ?? run.createdAt);

    const covering = snapshot !== undefined && snapshot.review !== undefined && snapshot.review.revision === snapshot.revision;
    const accepted = disposition === "integrated" && covering && snapshot.review?.verdict === "approved" ? 1 : null;
    const links: LinkState[] = Array.from({ length: rounds }, (): LinkState => "unknown");
    const lastReview = covering && snapshot.review?.verdict === "approved" ? "approved" as const : undefined;
    const counts = roundCounts(links);
    const integrated = disposition === "integrated";

    const payload: OutcomePayload = {
      projectId: run.projectId,
      taskId: member.taskId ?? UNKNOWN,
      area,
      featureMap: features?.featureMap ?? UNKNOWN_FEATURE_MAP,
      ...(goal ? { goal } : {}),
      ...(run.missionId ? { missionId: run.missionId } : {}),
      ...(lastReview ? { lastReview } : {}),
      rounds: counts,
      ...(integrated && task?.rubric ? { rubric: rubricOf(task.rubric) } : {}),
      ...(integrated && task?.ownerRating ? { ownerRating: { score: task.ownerRating.score, at: task.ownerRating.at } } : {}),
      ...(disposition === "completed" && scoutRating ? { ownerRating: { score: scoutRating.score, at: scoutRating.at } } : {}),
      ...(integrated && task?.diffStat ? { diff: { ...task.diffStat } } : {}),
      limitEvents: (task?.limitSwitches ?? []).filter(item => item.memberId === member.memberId).length,
      costCoverage: "none",
    };
    const flags: Flag[] = ["backfilled"];
    if (integrated && task?.commit === undefined) flags.push("empty-result");
    if (sentinel && member.role === "implementer") flags.push("gap");

    const lv = levels({ role: member.role, disposition, accepted, links });
    rows.push({
      outcomeId: `${run.id}:${member.memberId}`,
      ...attribution(summary, member.revision, member.taskId),
      projectRef: context.index("project", run.projectId),
      taskRef: context.index("task", payload.taskId),
      areaRef: context.index("area", area),
      runId: run.id,
      revision: member.revision,
      memberId: member.memberId,
      sessionId: member.sessionId,
      attemptIndex: contestant?.attemptIndex ?? group.length + 1,
      inherited,
      role: member.role,
      profileId: identity.profileId ?? "default",
      provider: identity.provider,
      model,
      effort,
      profileEpoch: epoch,
      configId: null,
      kind: features?.kind ?? null,
      ...(features?.track === undefined ? {} : { track: features.track }),
      risk: features?.risk ?? "unknown",
      featureVersion: features?.featureVersion ?? 0,
      disposition,
      exclusion: exclusionOf(disposition) ?? null,
      flags,
      integrated: lv.integrated,
      accepted: lv.accepted,
      firstPass: lv.firstPass,
      held: lv.held,
      startedAt: member.startedAt ?? null,
      endedAt: member.reportedAt ?? member.stalledAt ?? null,
      frozenAt: null,
      holdUntil: null,
      runDeletedAt: null,
      payload,
    });
  }

  for (const row of rows) payload.attempts[row.disposition] = (payload.attempts[row.disposition] ?? 0) + 1;
  const result: RunSummaryRow = {
    ...summary,
    projectRef: context.index("project", run.projectId),
    revision: run.revision,
    status: run.status,
    blockCode: run.blockCode ?? null,
    flags: ["backfilled"],
    createdAt: run.createdAt,
    settledAt: null,
    approvedAt: null,
    runDeletedAt: null,
  };
  return { rows, summary: result, skipped, rounds };
}

type StoredBackfillExtras = Pick<BackfillContext, "readFindings" | "ratings">;
type BackfillOptions = { mapOf: (projectId: string) => FeatureMap | undefined; storedOf?: (runId: string) => StoredBackfillExtras | undefined; limit?: number; now: () => string; prices?: UsageConfig["prices"] };

export function backfillTick(store: EvidenceStore, runs: () => TeamRun[], options: BackfillOptions, reconciled?: Set<string>): { written: number; remaining: number } {
  try {
    if (!ready(store)) return { written: 0, remaining: 0 };
    const limit = options.limit !== undefined && Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit)) : DEFAULT_LIMIT;
    const pending = runs().flatMap(run => {
      if (reconciled?.has(run.id) || store.hasEvent(runEventKey("run.created", run.id))) return [];
      const marked = hasBackfillRow(store, run.id);
      if (marked) {
        if (!reconciled) return [];
        const hasScout = Array.isArray(run.members) && run.members.some(member => member?.role === "scout");
        if (!hasScout && !store.read(db => db.get("SELECT 1 FROM outcomes WHERE run_id=? AND role='scout' LIMIT 1", run.id))) return [];
      }
      return [{ run, marked }];
    });
    const ordered = [...pending.filter(({ run }) => !SETTLED.has(run.status)), ...pending.filter(({ run }) => SETTLED.has(run.status)).slice(0, limit)];
    let written = 0;
    for (const { run, marked } of ordered) {
      const seen: { outcome?: WriteOutcome } = {};
      const done = store.tryWrite(tx => { seen.outcome = writeRun(store, tx, run, options, marked); });
      if (!done) continue;
      reconciled?.add(run.id);
      written++;
      if (seen.outcome === "unreadable" && !loggedUnreadable) {
        loggedUnreadable = true;
        console.warn("Outcome backfill marked a run record that could not be read.");
      }
    }
    return { written, remaining: pending.length - written };
  } catch {
    if (!loggedFailure) {
      loggedFailure = true;
      console.warn("Outcome backfill failed.");
    }
    return { written: 0, remaining: 0 };
  }
}

export function outcomeBackfill(store: EvidenceStore, runs: () => TeamRun[], options: BackfillOptions): () => void {
  let done = false;
  let first = true;
  const reconciled = new Set<string>();
  return () => {
    if (done) return;
    const tick = backfillTick(store, runs, first ? { ...options, limit: Number.MAX_SAFE_INTEGER } : options, reconciled);
    if (first && tick.written > 0) console.log(`Outcome backfill processed ${tick.written} run(s) at startup. ${tick.remaining} remain.`);
    first = false;
    if (tick.remaining === 0) { done = true; reconciled.clear(); }
  };
}

function ready(store: EvidenceStore): boolean {
  const status = store.status();
  return status.state === "ready" && status.modules[OUTCOMES_MODULE] === "ready" && status.modules[CONFIGURATIONS_MODULE] === "ready";
}

function writeRun(store: EvidenceStore, tx: EvidenceTx, run: TeamRun, options: BackfillOptions, scoutsOnly: boolean): WriteOutcome {
  const map = options.mapOf(run.projectId);
  const extras = options.storedOf?.(run.id);
  let result: ReturnType<typeof backfillRun>;
  try {
    result = backfillRun(run, {
      map,
      ...(extras?.readFindings ? { readFindings: extras.readFindings } : {}),
      ...(extras?.ratings ? { ratings: extras.ratings } : {}),
      epoch: (identity, at) => { const since = text(at); return storeCall(() => epochAt(tx, identity, since)); },
      index: (cls, value) => { const plain = text(value); return storeCall(() => tx.index(cls, plain)); },
    });
    if (!bindable(run, result)) throw new TypeError("The record lacks a field a row needs.");
  } catch (error) {
    if (error instanceof StoreFailure) throw error;
    tx.run("INSERT INTO backfill_runs (run_id, at, rows, skipped) VALUES (?, ?, 0, -1) ON CONFLICT(run_id) DO NOTHING", run.id, options.now());
    return "unreadable";
  }
  const usageReady = store.status().modules[usageModule.name] === "ready";
  const inserted: OutcomeRow[] = [];
  for (const row of result.rows) {
    if (scoutsOnly && row.role !== "scout") continue;
    if (readOutcome(tx, row.outcomeId) !== undefined) continue;
    if (usageReady) {
      try { applyOutcomeCost(tx, row, options.prices); } catch {}
    }
    writeOutcome(tx, row);
    inserted.push(row);
  }
  restoreScoutRatings(tx, run.id, result.rows, extras?.ratings);
  if (scoutsOnly && inserted.length === 0) return "written";
  const existing = readSummary(tx, run.id);
  if (existing === undefined) writeSummary(tx, result.summary);
  else if (!scoutsOnly && existing.payload.projectId === EVENT_UNKNOWN_PROJECT) {
    existing.payload.projectId = result.summary.payload.projectId;
    if (result.summary.payload.goal) existing.payload.goal = result.summary.payload.goal;
    if (result.summary.payload.missionId) existing.payload.missionId = result.summary.payload.missionId;
    existing.createdAt ??= result.summary.createdAt;
    const lost = store.eventsIn(tx, { runId: run.id, kinds: ["ledger.gap"], after: 0, limit: 1 }).events.length > 0;
    const flags = new Set<Flag>(existing.flags);
    flags.add("backfilled");
    if (!lost) flags.delete("gap");
    existing.flags = [...flags].sort();
    writeSummary(tx, existing);
  }
  for (let round = 1; round <= result.rounds; round++) {
    tx.run(
      "INSERT OR IGNORE INTO outcome_rounds (run_id, revision, round, cause, state, started_at, run_deleted_at) VALUES (?, 0, ?, 'unknown', 'unknown', ?, NULL)",
      run.id,
      round,
      run.createdAt,
    );
    for (const { outcomeId } of inserted) {
      tx.run(
        "INSERT OR IGNORE INTO outcome_round_links (outcome_id, run_id, revision, round, state) VALUES (?, ?, 0, ?, 'unknown')",
        outcomeId,
        run.id,
        round,
      );
    }
  }
  tx.run(
    "INSERT INTO backfill_runs (run_id, at, rows, skipped) VALUES (?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING",
    run.id,
    options.now(),
    inserted.length,
    result.skipped,
  );
  if (tx.get("SELECT 1 AS found FROM outcome_signals WHERE run_id=? AND kind!='rating' LIMIT 1", run.id) !== undefined) {
    if (scoutsOnly) {
      for (const row of inserted) saveOutcomeRow(tx, row);
    } else recomputeRun(tx, run.id);
  }
  return "written";
}

function restoreScoutRatings(tx: EvidenceTx, runId: string, generated: OutcomeRow[], ratings: StoredBackfillExtras["ratings"]) {
  const scouts = new Map<string, OutcomeRow>();
  for (const { outcome_id } of tx.all<{ outcome_id: string }>("SELECT outcome_id FROM outcomes WHERE run_id=? AND role='scout' AND disposition='completed'", runId)) {
    const row = readOutcome(tx, outcome_id)!;
    scouts.set(row.memberId, row);
  }
  if (!scouts.size) return;
  const snapshots = new Map(generated.filter(row => row.role === "scout").map(row => [row.memberId, row.payload.ownerRating]));
  const writeMissing = (eventKey: string, row: OutcomeRow, rating: NonNullable<OutcomePayload["ownerRating"]>) => {
    const signalId = ratingSignalId(eventKey);
    if (tx.get("SELECT 1 AS found FROM outcome_signals WHERE signal_id=?", signalId)) return;
    writeSignal(tx, {
      signalId, runId, outcomeId: row.outcomeId, kind: "rating", author: "owner", authority: "claim", state: "active",
      at: rating.at, payload: { kind: "rating", score: rating.score },
    });
  };
  for (const [requestId, { target, result }] of Object.entries(ratings ?? {})) {
    if (!result || !target?.memberId || (target.kind !== "scout" && target.kind !== "read")) continue;
    const row = scouts.get(target.memberId);
    if (!row || row.revision !== target.revision) continue;
    writeMissing(runEventKey("rating.recorded", runId, [requestId]), row, result);
    const latest = snapshots.get(row.memberId);
    if (!latest || latest.at <= result.at) snapshots.set(row.memberId, { score: result.score, at: result.at });
  }
  const signals = runSignals(tx, runId);
  for (const row of scouts.values()) {
    const snapshot = snapshots.get(row.memberId);
    if (!row.payload.ownerRating && snapshot) {
      row.payload.ownerRating = snapshot;
      writeOutcome(tx, row);
    }
    const rating = row.payload.ownerRating;
    if (!rating || signals.some(signal => signal.outcomeId === row.outcomeId && signal.payload.kind === "rating" && signal.payload.score === rating.score)) continue;
    writeMissing(runEventKey("rating.backfilled", runId, [row.memberId, rating.at]), row, rating);
  }
}

function text(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("The record lacks a text field.");
  return value;
}

function bindable(run: TeamRun, result: ReturnType<typeof backfillRun>): boolean {
  const plain = (value: unknown) => value === null || typeof value === "string" || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value));
  const columns = (row: OutcomeRow | RunSummaryRow) => Object.entries(row)
    .every(([name, value]) => name === "payload" || name === "flags" || plain(value));
  const sealable = (payload: unknown) => { canonicalJson(payload); return true; };
  return typeof run.id === "string" && typeof run.createdAt === "string"
    && columns(result.summary) && typeof result.summary.payload.projectId === "string" && sealable(result.summary.payload)
    && result.rows.every(row => columns(row) && typeof row.payload.projectId === "string"
      && typeof row.payload.taskId === "string" && typeof row.payload.area === "string" && sealable(row.payload));
}

function storeCall<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    throw new StoreFailure(error instanceof Error ? error.message : "store call failed");
  }
}

function hasBackfillRow(store: EvidenceStore, runId: string): boolean {
  return store.read(db => db.get("SELECT 1 AS found FROM backfill_runs WHERE run_id=?", runId) !== undefined);
}

function snapshotOf(snapshots: readonly Snapshot[], member: TeamMember): Snapshot | undefined {
  return snapshots.find(snapshot => snapshot.revision === member.revision
    && snapshot.tasks.some(item => item.id === member.taskId));
}

function scoutRatingForMember(
  ratings: Record<string, StoredRatingEntry> | undefined,
  memberId: string,
  findingRating: TeamTask["ownerRating"],
): TeamTask["ownerRating"] {
  let latest = findingRating;
  for (const entry of Object.values(ratings ?? {})) {
    if ((entry.target?.kind !== "scout" && entry.target?.kind !== "read") || entry.target.memberId !== memberId || !entry.result) continue;
    if (!latest || entry.result.at >= latest.at) latest = entry.result;
  }
  return latest;
}

function readStepForMember(run: TeamRun, member: TeamMember): { requestId: string; stepId: string; status: string } | undefined {
  for (const request of run.reads?.requests ?? []) {
    if (request.revision !== member.revision) continue;
    for (const phase of request.phases) {
      for (const step of phase.steps) {
        if (!step.join && step.memberIds.at(-1) === member.memberId) {
          return { requestId: request.id, stepId: step.id, status: step.status };
        }
      }
    }
  }
  return undefined;
}

function endingOf(run: TeamRun, member: TeamMember, task: TeamTask | undefined): Disposition | undefined {
  const candidates: (Disposition | undefined)[] = [];
  if (member.role === "scout") {
    const discovery = run.discovery;
    const discoveryDone = discovery?.revision === member.revision && discovery.tasks.some(item => item.memberId === member.memberId && item.status === "complete");
    const readStep = readStepForMember(run, member);
    const readDone = readStep !== undefined && (readStep.status === "complete" || readStep.status === "partial");
    candidates.push(discoveryDone || readDone ? "completed" : undefined);
  } else {
    candidates.push(task?.status === "integrated" && task.memberId === member.memberId ? "integrated" : undefined);
    candidates.push(task?.escalation?.memberId === member.memberId ? "escalated" : undefined);
    candidates.push(task?.limitSwitches?.some(item => item.memberId === member.memberId) ? "limit" : undefined);
  }
  candidates.push(member.stalledAt !== undefined || member.stoppedReason?.startsWith(NO_ACTIVITY) ? "stalled" : undefined);
  candidates.push(member.report ? reportDisposition(member.report.kind) : undefined);

  let current: Disposition = "open";
  for (const next of candidates) {
    if (next !== undefined && replaces(current, next)) current = next;
  }
  return current === "open" ? undefined : current;
}

function runRounds(run: TeamRun, snapshots: readonly Snapshot[]): number {
  let rounds = 0;
  for (const snapshot of snapshots) {
    for (const item of snapshot.tasks) rounds = Math.max(rounds, item.reviewRounds ?? 0);
  }
  if (run.checks.some(check => (check.round ?? 0) > 0)) rounds = Math.max(rounds, 1);
  return rounds;
}

function rubricOf(rubric: NonNullable<TeamTask["rubric"]>): NonNullable<OutcomePayload["rubric"]> {
  return {
    version: 1,
    correctness: rubric.correctness.score,
    cleanliness: rubric.cleanliness.score,
    extensibility: rubric.extensibility.score,
    docs: rubric.docs.score,
    reviewerProfileId: rubric.reviewerProfileId,
  };
}
