import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { FuseConfig } from "../config.js";
import type { EvidenceStore } from "../evidence/store.js";
import type { EvidenceModule, EvidenceTx } from "../evidence/types.js";
import type { AuditChain } from "../evidence/audit-chain.js";
import type { Config } from "../types.js";
import { BASELINE_FILE, type FuseBaseline, mergeBaselines, pruneBaseline, readBaseline, writeBaseline } from "./baseline.js";
import { DEFAULT_LAUNCHES_PER_HOUR, EXEMPT_ROLES, HOUR_MS, projectLimit, rollingCount, scopeState, utcDay } from "./rules.js";
import { checkSpendScope, evaluateSpendScope, hasSpendCeilings, readSpendWindow, spendLimitsOf, type SpendOperation, spendWindowStart, WEEK_MS } from "./spend.js";
import type {
  FuseAdmission,
  FuseCause,
  FuseCheck,
  FuseGate,
  FuseLaunch,
  FuseLaunchRecord,
  FuseLimits,
  FuseOpen,
  FusePeriodReading,
  FuseScope,
  FuseSpendLimits,
  FuseSpendReader,
  FuseTripRecord,
  FuseWindow,
  LaunchRole,
} from "./types.js";

export type FuseServiceOptions = {
  config: Config;
  key: Buffer;
  store: EvidenceStore;
  sessionExists(sessionId: string): boolean;
  spend?: FuseSpendReader;
  audit?: AuditChain;
  now?: () => number;
};

export type FuseScopeView = {
  state: "open" | "closed";
  trip?: { tripId?: string; cause: FuseCause; window?: FuseWindow; openedAt?: string; ownerClose: boolean };
  hour: { launches: number; limit: number };
  day?: FusePeriodReading;
  week?: FusePeriodReading;
};

export type FuseView = {
  authoritative: boolean;
  writeFailedAt?: string;
  host: FuseScopeView;
  projects: (FuseScopeView & { projectId: string })[];
};

export type FuseInterrupt = {
  tripId: string;
  scope: FuseScope;
  projectId?: string;
  label: string;
  cause: FuseCause | "write-failed";
  window?: FuseWindow;
  ownerClose: boolean;
  openedAt: string;
};

const WRITE_FAILED_ID = "write-failed";
const CLOSABLE_CAUSES = new Set<FuseCause>(["launch-rate", "tokens", "list-usd", "spent-usd"]);

function spendScopeKey(scope: FuseScope, projectId?: string): string {
  return scope === "host" ? "host" : `project:${projectId!}`;
}

function spendHoldId(entry: FuseOpen): string {
  return `spend-${entry.cause}:${spendScopeKey(entry.scope, entry.projectId)}`;
}

const MODULE = "fuse";
const TICK_MS = 60_000;
const LAUNCH_RETENTION_MS = 48 * HOUR_MS;
const TRIP_RETENTION_MS = 30 * 24 * HOUR_MS;

const TABLES = `
CREATE TABLE fuse_launches (
  launch_id   TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  purpose     TEXT NOT NULL,
  role        TEXT NOT NULL,
  state       TEXT NOT NULL,
  admitted_at INTEGER NOT NULL,
  seq         INTEGER NOT NULL,
  sealed      TEXT NOT NULL
);
CREATE INDEX fuse_launches_by_admitted ON fuse_launches (admitted_at);
CREATE TABLE fuse_trips (
  trip_id      TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  project_key  TEXT,
  cause        TEXT NOT NULL,
  fuse_window  TEXT,
  opened_at    INTEGER NOT NULL,
  closed_at    INTEGER,
  closed_by    TEXT,
  owner_close  INTEGER NOT NULL,
  announced_at INTEGER,
  seq          INTEGER NOT NULL,
  sealed       TEXT NOT NULL
);
`;

const LAUNCH_UPSERT = "INSERT INTO fuse_launches (launch_id, project_key, purpose, role, state, admitted_at, seq, sealed) VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
  + "ON CONFLICT(launch_id) DO UPDATE SET state=excluded.state, admitted_at=excluded.admitted_at, seq=excluded.seq, sealed=excluded.sealed";
const TRIP_UPSERT = "INSERT INTO fuse_trips (trip_id, scope, project_key, cause, fuse_window, opened_at, closed_at, closed_by, owner_close, announced_at, seq, sealed) "
  + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
  + "ON CONFLICT(trip_id) DO UPDATE SET closed_at=excluded.closed_at, closed_by=excluded.closed_by, announced_at=excluded.announced_at, seq=excluded.seq, sealed=excluded.sealed";

const FUSE_MODULE: EvidenceModule = {
  name: MODULE,
  version: 1,
  readVersion: 1,
  migrate(tx: EvidenceTx) {
    tx.exec(TABLES);
  },
  counts(db) {
    return {
      launches: db.get<{ n: number }>("SELECT count(*) AS n FROM fuse_launches")?.n ?? 0,
      trips: db.get<{ n: number }>("SELECT count(*) AS n FROM fuse_trips")?.n ?? 0,
      openTrips: db.get<{ n: number }>("SELECT count(*) AS n FROM fuse_trips WHERE closed_at IS NULL")?.n ?? 0,
    };
  },
};

type LaunchPayload = { projectId: string; profileId: string; assignment?: FuseLaunchRecord["assignment"] };
type TripPayload = { projectId?: string; launches?: number };

function limitsOf(fuse: FuseConfig | undefined): FuseLimits {
  const projects: Record<string, number> = {};
  for (const [id, ceiling] of Object.entries(fuse?.projects ?? {})) {
    if (ceiling.launchesPerHour !== undefined) projects[id] = ceiling.launchesPerHour;
  }
  return {
    project: fuse?.project?.launchesPerHour ?? DEFAULT_LAUNCHES_PER_HOUR.project,
    host: fuse?.host?.launchesPerHour ?? DEFAULT_LAUNCHES_PER_HOUR.host,
    projects,
  };
}

function plainLabel(name: string): string {
  const line = name.replace(/[\p{C}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").replace(/\s+/g, " ").trim();
  return [...line].slice(0, 80).join("") || "a project";
}

function subjectOf(trip: FuseTripRecord): string {
  return trip.scope === "host" ? "host" : `project:${trip.projectId ?? ""}`;
}

export class FuseService implements FuseGate {
  private readonly key: Buffer;
  private readonly store: EvidenceStore;
  private readonly now: () => number;
  private readonly file: string;
  private readonly limits: FuseLimits;
  private readonly spendLimits: ReturnType<typeof spendLimitsOf>;
  private readonly config: Config;
  private readonly spend?: FuseSpendReader;
  private readonly audit?: AuditChain;
  private readonly sessionExistsOf: (sessionId: string) => boolean;
  private launches = new Map<string, FuseLaunchRecord>();
  private trips = new Map<string, FuseTripRecord>();
  private seq = 0;
  private authoritative = false;
  private unmeasurableId: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private writeFailedAt: number | undefined;
  private writeFailureAnnouncedDay: string | undefined;
  private spendHolds = new Map<string, FuseOpen & { openedAt: number }>();
  private spendHoldAnnouncedDay = new Map<string, string>();
  private readonly admissions = new Map<string, { prior?: FuseLaunchRecord; opened: string[] }>();

  constructor(options: FuseServiceOptions) {
    const config = options.config;
    this.key = options.key;
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.file = join(config.stateDir, BASELINE_FILE);
    this.limits = limitsOf(config.autonomy?.fuse);
    this.spendLimits = spendLimitsOf(config.autonomy?.fuse);
    this.config = options.config;
    this.spend = options.spend;
    this.audit = options.audit;
    this.sessionExistsOf = (sessionId) => {
      try {
        return options.sessionExists(sessionId);
      } catch {
        return true;
      }
    };
    this.store.register(FUSE_MODULE);
    if (!this.load()) this.holdUnmeasurable();
  }

  private operation(): SpendOperation {
    return { now: this.now(), reader: this.spend, samples: new Map() };
  }

  check(input: { projectId?: string; role?: LaunchRole }): FuseCheck {
    if (input.role !== undefined && EXEMPT_ROLES.has(input.role)) return { state: "closed", exempt: true };
    return this.checkAll([...this.launches.values()], [...this.trips.values()], input.projectId, this.operation());
  }

  admit(launch: FuseLaunch): FuseAdmission {
    const { launchId, projectId } = launch;
    if (EXEMPT_ROLES.has(launch.role)) return { ok: true, launchId, exempt: true };
    const prior = this.launches.get(launchId);
    if (prior !== undefined && (prior.state === "admitted" || prior.state === "started")) return { ok: true, launchId, repeat: true };

    const operation = this.operation();
    const { now } = operation;
    const launches = [...this.launches.values()];
    const trips = [...this.trips.values()];
    const check = this.checkAll(launches, trips, projectId, operation);
    if (check.state === "open") {
      if (!this.authoritative || check.tripId !== undefined || check.cause === "unmeasurable") return { ok: false, launchId, open: check };
      if (check.cause !== "launch-rate" && !check.ownerClose) {
        this.holdSpend(check, now);
        return { ok: false, launchId, open: check };
      }
      const seq = this.seq + 1;
      const tripBase = {
        tripId: randomUUID(),
        cause: check.cause,
        window: check.window ?? ("hour" as const),
        openedAt: now,
        ownerClose: check.ownerClose,
        ...(check.cause === "launch-rate" ? { launches: rollingCount(launches, trips, check.scope, check.projectId, now) } : {}),
        seq,
      };
      const trip: FuseTripRecord = check.scope === "host"
        ? { ...tripBase, scope: "host" }
        : { ...tripBase, scope: "project", projectId: check.projectId! };
      if (!this.persist(seq, [], [trip], operation)) return { ok: false, launchId, failure: "write-failed" };
      return { ok: false, launchId, open: { ...check, tripId: trip.tripId } };
    }

    const seq = this.seq + 1;
    const record: FuseLaunchRecord = {
      launchId,
      projectId,
      purpose: launch.purpose,
      role: launch.role,
      profileId: launch.profileId,
      ...(launch.assignment === undefined ? {} : { assignment: launch.assignment }),
      state: "admitted",
      admittedAt: this.admissionTime(prior, trips, projectId, now),
      seq,
    };
    const counted = [...launches.filter(item => item.launchId !== launchId), record];
    const changed = this.settle(launches, counted, trips, projectId, now, seq);
    if (!this.persist(seq, [record], changed, operation)) return { ok: false, launchId, failure: "write-failed" };
    const known = new Set(trips.map(trip => trip.tripId));
    this.admissions.delete(launchId);
    this.admissions.set(launchId, { ...(prior === undefined ? {} : { prior }), opened: changed.filter(trip => !known.has(trip.tripId)).map(trip => trip.tripId) });
    return { ok: true, launchId };
  }

  private admissionTime(prior: FuseLaunchRecord | undefined, trips: FuseTripRecord[], projectId: string, now: number): number {
    if (prior?.state !== "released" || prior.admittedAt <= now - HOUR_MS || prior.admittedAt > now) return now;
    for (const scope of ["host", "project"] as const) {
      const limits = this.scopeSpendLimits(scope, projectId);
      for (const window of ["day", "week"] as const) {
        if (limits[window] && prior.admittedAt < spendWindowStart(trips, scope, projectId, window, now)) return now;
      }
    }
    return prior.admittedAt;
  }

  refund(launchId: string): void {
    const admission = this.admissions.get(launchId);
    const launch = this.launches.get(launchId);
    if (!this.authoritative || admission === undefined || launch?.state !== "admitted") return;
    const seq = this.seq + 1;
    const launches = new Map(this.launches), trips = new Map(this.trips);
    if (admission.prior === undefined) launches.delete(launchId);
    else launches.set(launchId, { ...admission.prior, seq });
    const removed = admission.opened.filter(tripId => {
      const trip = trips.get(tripId);
      return trip !== undefined && trip.closedAt === undefined && trip.announcedAt === undefined && trips.delete(tripId);
    });
    const next = this.pruneForSpend({ version: 1, seq, launches: [...launches.values()], trips: [...trips.values()] }, this.operation());
    if (!writeBaseline(this.file, this.key, next)) {
      this.writeFailedAt = this.now();
      return;
    }
    this.admissions.delete(launchId);
    this.writeFailedAt = undefined;
    this.adopt(next);
    this.store.tryWrite(tx => {
      if (admission.prior === undefined) tx.run("DELETE FROM fuse_launches WHERE launch_id = ?", launchId);
      for (const tripId of removed) tx.run("DELETE FROM fuse_trips WHERE trip_id = ?", tripId);
    });
    if (admission.prior !== undefined) this.mirror([{ ...admission.prior, seq }], []);
  }

  release(launchId: string): void {
    this.transition(launchId, "released");
  }

  started(launchId: string): void {
    this.transition(launchId, "started");
  }

  close(input: { scope: "host" } | { scope: "project"; projectId: string }): "closed" | "not-open" | "unmeasurable" | "write-failed" {
    if (!this.authoritative) return "unmeasurable";
    const scope: FuseScope = input.scope;
    const projectId = input.scope === "project" ? input.projectId : undefined;
    const operation = this.operation();
    const { now } = operation;
    const seq = this.seq + 1;
    const closing: FuseTripRecord[] = [...this.trips.values()]
      .filter(trip => trip.closedAt === undefined && CLOSABLE_CAUSES.has(trip.cause) && trip.scope === scope && (scope === "host" || trip.projectId === projectId))
      .map((trip): FuseTripRecord => ({ ...trip, closedAt: now, closedBy: "owner", seq }));
    const closingMap = new Map(closing.map(trip => [trip.tripId, trip]));
    const workingTrips = [...this.trips.values()].map(trip => closingMap.get(trip.tripId) ?? trip);
    const launches = [...this.launches.values()];
    const limit = input.scope === "host" ? this.limits.host : projectLimit(this.limits, input.projectId);
    const rateState = scopeState(launches, workingTrips, scope, projectId, limit, now);
    if (rateState.state === "open" && rateState.cause === "launch-rate") {
      const closedBase = {
        tripId: randomUUID(),
        cause: "launch-rate" as const,
        window: "hour" as const,
        openedAt: now,
        closedAt: now,
        closedBy: "owner" as const,
        ownerClose: rateState.ownerClose,
        launches: rollingCount(launches, workingTrips, scope, projectId, now),
        seq,
      };
      const record: FuseTripRecord = input.scope === "host"
        ? { ...closedBase, scope: "host" }
        : { ...closedBase, scope: "project", projectId: input.projectId };
      closing.push(record);
      workingTrips.push(record);
    }
    const spendLimits = this.scopeSpendLimits(scope, projectId);
    if (hasSpendCeilings(spendLimits)) {
      for (let pass = 0; pass < 2; pass++) {
        const spendState = checkSpendScope(launches, workingTrips, scope, projectId, spendLimits, operation);
        if (spendState.state !== "open" || spendState.cause === "unmeasurable") break;
        const closedBase = {
          tripId: randomUUID(),
          cause: spendState.cause,
          window: spendState.window ?? ("day" as const),
          openedAt: now,
          closedAt: now,
          closedBy: "owner" as const,
          ownerClose: true,
          seq,
        };
        const record: FuseTripRecord = input.scope === "host"
          ? { ...closedBase, scope: "host" }
          : { ...closedBase, scope: "project", projectId: input.projectId };
        closing.push(record);
        workingTrips.push(record);
      }
    }
    if (closing.length === 0) return "not-open";
    const moved = [...this.launches.values()]
      .filter(launch => launch.admittedAt > now && (scope === "host" || launch.projectId === projectId))
      .map((launch): FuseLaunchRecord => ({ ...launch, admittedAt: now, seq }));
    const closedTripIds = closing.map(trip => trip.tripId);
    const onTx = this.audit
      ? (tx: EvidenceTx) => {
          this.audit!.appendInTx(tx, {
            action: "fuse.close",
            actor: { kind: "device", id: "owner" },
            object: { kind: "fuse-scope", id: projectId ?? "host" },
            detail: { v: 1, scope, ...(projectId ? { projectId } : {}), closedTripIds },
          });
        }
      : undefined;
    return this.persist(seq, moved, closing, operation, onTx) ? "closed" : "write-failed";
  }

  view(): FuseView {
    const operation = this.operation();
    const launches = [...this.launches.values()];
    const trips = [...this.trips.values()];
    return {
      authoritative: this.authoritative,
      ...(this.writeFailedAt === undefined ? {} : { writeFailedAt: new Date(this.writeFailedAt).toISOString() }),
      host: this.scopeView(launches, trips, "host", undefined, this.limits.host, operation),
      projects: this.config.projects.map(project => ({
        projectId: project.id,
        ...this.scopeView(launches, trips, "project", project.id, projectLimit(this.limits, project.id), operation),
      })),
    };
  }

  private scopeLabel(scope: FuseScope, projectId?: string): string {
    return scope === "host" ? "the host" : plainLabel(this.config.projects.find(project => project.id === projectId)?.name ?? projectId ?? "");
  }

  interrupts(): FuseInterrupt[] {
    const operation = this.operation();
    const { now } = operation;
    const today = utcDay(now);
    const trips = [...this.trips.values()];
    const announced = new Set(trips.filter(trip => trip.announcedAt !== undefined && utcDay(trip.announcedAt) === today).map(subjectOf));
    const needsAction = (trip: FuseTripRecord) => trip.ownerClose || trip.cause === "unmeasurable";
    const due: FuseInterrupt[] = trips
      .filter(trip => trip.closedAt === undefined && trip.announcedAt === undefined && (needsAction(trip) || !announced.has(subjectOf(trip))))
      .map(trip => ({
        tripId: trip.tripId,
        scope: trip.scope,
        ...(trip.scope === "project" ? { projectId: trip.projectId } : {}),
        label: this.scopeLabel(trip.scope, trip.projectId),
        cause: trip.cause,
        ...(trip.window === undefined ? {} : { window: trip.window }),
        ownerClose: trip.ownerClose,
        openedAt: new Date(trip.openedAt).toISOString(),
      }));
    if (this.writeFailedAt !== undefined && this.writeFailureAnnouncedDay !== today) {
      due.push({ tripId: WRITE_FAILED_ID, scope: "host", label: "the host", cause: "write-failed", ownerClose: false, openedAt: new Date(this.writeFailedAt).toISOString() });
    }
    if (this.writeFailedAt === undefined) {
      for (const entry of this.spendHolds.values()) {
        const tripId = spendHoldId(entry);
        if (this.spendHoldAnnouncedDay.get(tripId) === today) continue;
        const hasOpen = trips.some(
          trip => trip.closedAt === undefined && trip.scope === entry.scope && (entry.scope === "host" || trip.projectId === entry.projectId),
        );
        if (hasOpen) continue;
        const limits = this.scopeSpendLimits(entry.scope, entry.projectId);
        const current = checkSpendScope([...this.launches.values()], trips, entry.scope, entry.projectId, limits, operation);
        if (current.state !== "open" || current.ownerClose || current.cause !== entry.cause || current.window !== entry.window) continue;
        due.push({
          tripId,
          scope: entry.scope,
          ...(entry.projectId === undefined ? {} : { projectId: entry.projectId }),
          label: this.scopeLabel(entry.scope, entry.projectId),
          cause: entry.cause,
          window: entry.window,
          ownerClose: false,
          openedAt: new Date(entry.openedAt).toISOString(),
        });
      }
    }
    return due;
  }

  markAnnounced(tripIds: readonly string[]): void {
    const now = this.now();
    const today = utcDay(now);
    const ids = new Set(tripIds);
    if (ids.delete(WRITE_FAILED_ID)) this.writeFailureAnnouncedDay = today;
    for (const entry of this.spendHolds.values()) {
      const id = spendHoldId(entry);
      if (ids.delete(id)) this.spendHoldAnnouncedDay.set(id, today);
    }
    const targets = [...this.trips.values()].filter(trip => ids.has(trip.tripId) && trip.announcedAt === undefined);
    if (targets.length === 0) return;
    if (!this.authoritative) {
      for (const trip of targets) this.trips.set(trip.tripId, { ...trip, announcedAt: now });
      return;
    }
    const seq = this.seq + 1;
    if (this.persist(seq, [], targets.map((trip): FuseTripRecord => ({ ...trip, announcedAt: now, seq })))) return;
    for (const trip of targets) this.trips.set(trip.tripId, { ...trip, announcedAt: now });
  }

  tick(): boolean {
    const operation = this.operation();
    if (!this.authoritative) this.load(operation);
    else if (this.writeFailedAt !== undefined) this.persist(this.seq + 1, [], [], operation);
    if (this.authoritative) this.evaluateSpend(operation);
    this.prune();
    return this.authoritative;
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.tick();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }

  private transition(launchId: string, to: "released" | "started"): void {
    this.admissions.delete(launchId);
    if (!this.authoritative) return;
    const launch = this.launches.get(launchId);
    if (!launch || launch.state !== "admitted") return;
    const seq = this.seq + 1;
    this.persist(seq, [{ ...launch, state: to, seq }], []);
  }

  private settle(before: FuseLaunchRecord[], counted: FuseLaunchRecord[], trips: FuseTripRecord[], projectId: string, now: number, seq: number): FuseTripRecord[] {
    const scopes: [FuseScope, string | undefined, number][] = [
      ["host", undefined, this.limits.host],
      ["project", projectId, projectLimit(this.limits, projectId)],
    ];
    const working = [...trips];
    const changed = new Map<string, FuseTripRecord>();
    for (const [scope, id, limit] of scopes) {
      if (scopeState(before, working, scope, id, limit, now).state !== "closed") continue;
      for (let index = 0; index < working.length; index++) {
        const trip = working[index]!;
        const sameScope = trip.scope === scope && (scope === "host" || trip.projectId === id);
        if (trip.closedAt !== undefined || !sameScope || trip.cause !== "launch-rate" || trip.ownerClose) continue;
        const closed: FuseTripRecord = { ...trip, closedAt: now, closedBy: "rate", seq };
        working[index] = closed;
        changed.set(closed.tripId, closed);
      }
    }
    for (const [scope, id, limit] of scopes) {
      const state = scopeState(counted, working, scope, id, limit, now);
      if (state.state !== "open" || state.tripId !== undefined) continue;
      const tripBase = {
        tripId: randomUUID(),
        cause: "launch-rate" as const,
        window: "hour" as const,
        openedAt: now,
        ownerClose: state.ownerClose,
        launches: rollingCount(counted, working, scope, id, now),
        seq,
      };
      const trip: FuseTripRecord = scope === "host"
        ? { ...tripBase, scope: "host" }
        : { ...tripBase, scope: "project", projectId: id! };
      working.push(trip);
      changed.set(trip.tripId, trip);
    }
    return [...changed.values()];
  }

  private persist(seq: number, launches: FuseLaunchRecord[], trips: FuseTripRecord[], operation = this.operation(), onTx?: (tx: EvidenceTx) => void): boolean {
    const launchMap = new Map(this.launches);
    for (const launch of launches) launchMap.set(launch.launchId, launch);
    const tripMap = new Map(this.trips);
    for (const trip of trips) tripMap.set(trip.tripId, trip);
    const next = this.pruneForSpend({ version: 1, seq, launches: [...launchMap.values()], trips: [...tripMap.values()] }, operation);
    if (onTx) {
      if (!this.mirror(launches, trips, onTx)) {
        this.writeFailedAt = this.now();
        return false;
      }
      const wroteBaseline = writeBaseline(this.file, this.key, next);
      this.writeFailedAt = wroteBaseline ? undefined : this.now();
      this.adopt(next);
      return true;
    }
    if (!writeBaseline(this.file, this.key, next)) {
      this.writeFailedAt = this.now();
      return false;
    }
    this.writeFailedAt = undefined;
    this.adopt(next);
    this.mirror(launches, trips);
    return true;
  }

  private adopt(baseline: FuseBaseline): void {
    this.seq = baseline.seq;
    this.launches = new Map(baseline.launches.map(launch => [launch.launchId, launch]));
    this.trips = new Map(baseline.trips.map(trip => [trip.tripId, trip]));
  }

  private pruneForSpend(baseline: FuseBaseline, operation: SpendOperation): FuseBaseline {
    const { now } = operation;
    const next = pruneBaseline(baseline, now);
    if (next.launches.length === baseline.launches.length) return next;
    const windows = new Map<string, ReturnType<typeof readSpendWindow>[]>();
    const pending = (launch: FuseLaunchRecord, scope: FuseScope, projectId?: string) => {
      const key = spendScopeKey(scope, projectId);
      let periods = windows.get(key);
      if (!periods) {
        const limits = this.scopeSpendLimits(scope, projectId);
        periods = [];
        for (const window of ["day", "week"] as const) {
          if (limits[window]) periods.push(readSpendWindow(operation, next.trips, scope, projectId, window));
        }
        windows.set(key, periods);
      }
      return periods.some(period => period.reserves(launch));
    };
    for (const launch of baseline.launches) {
      if (launch.state !== "started" || launch.admittedAt > now - HOUR_MS || launch.admittedAt < now - WEEK_MS) continue;
      if (pending(launch, "host") || pending(launch, "project", launch.projectId)) next.launches.push(launch);
    }
    return next;
  }

  private load(operation = this.operation()): boolean {
    const { now } = operation;
    const file = readBaseline(this.file, this.key);
    const merged = mergeBaselines(file, this.readStore(), now - WEEK_MS);
    if (merged === undefined) return false;

    const seq = merged.seq + 1;
    const settling = merged.launches.filter(launch => launch.state === "admitted");
    const settled = new Set(settling.map(launch => launch.launchId));
    const launches = merged.launches.map((launch): FuseLaunchRecord =>
      launch.state === "admitted" ? { ...launch, state: this.sessionExistsOf(launch.launchId) ? "started" : "released", seq } : launch,
    );
    const held = this.unmeasurableId === undefined ? undefined : this.trips.get(this.unmeasurableId);
    const closedHeld: FuseTripRecord[] = held === undefined ? [] : [{ ...held, closedAt: now, closedBy: "baseline", seq }];
    const changed = settling.length > 0 || closedHeld.length > 0;
    const next = this.pruneForSpend({
      version: 1,
      seq: changed ? seq : merged.seq,
      launches,
      trips: [...merged.trips, ...closedHeld],
    }, operation);
    if ((changed || file === undefined) && !writeBaseline(this.file, this.key, next)) this.writeFailedAt = now;
    this.authoritative = true;
    this.unmeasurableId = undefined;
    this.adopt(next);
    this.mirror(launches.filter(launch => settled.has(launch.launchId)), file === undefined ? closedHeld : next.trips);
    return true;
  }

  private holdUnmeasurable(): void {
    const trip: FuseTripRecord = { tripId: randomUUID(), scope: "host", cause: "unmeasurable", openedAt: this.now(), ownerClose: false, seq: 0 };
    this.launches = new Map();
    this.trips = new Map([[trip.tripId, trip]]);
    this.seq = 0;
    this.authoritative = false;
    this.unmeasurableId = trip.tripId;
  }

  private readStore(): FuseBaseline | undefined {
    const status = this.store.status();
    if (status.state !== "ready" || status.modules[MODULE] !== "ready") return undefined;
    try {
      return this.store.read((db): FuseBaseline => {
        const launches = db.all<{ launch_id: string; purpose: FuseLaunchRecord["purpose"]; role: LaunchRole; state: FuseLaunchRecord["state"]; admitted_at: number; seq: number; sealed: string }>(
          "SELECT launch_id, purpose, role, state, admitted_at, seq, sealed FROM fuse_launches ORDER BY launch_id",
        ).map((row): FuseLaunchRecord => {
          const payload = db.open<LaunchPayload>("fuse_launches", row.launch_id, row.sealed);
          return {
            launchId: row.launch_id,
            projectId: payload.projectId,
            purpose: row.purpose,
            role: row.role,
            profileId: payload.profileId,
            ...(payload.assignment === undefined ? {} : { assignment: payload.assignment }),
            state: row.state,
            admittedAt: row.admitted_at,
            seq: row.seq,
          };
        });
        const trips = db.all<{ trip_id: string; scope: FuseScope; cause: FuseCause; fuse_window: FuseWindow | null; opened_at: number; closed_at: number | null; closed_by: "rate" | "owner" | "baseline" | null; owner_close: number; announced_at: number | null; seq: number; sealed: string }>(
          "SELECT trip_id, scope, cause, fuse_window, opened_at, closed_at, closed_by, owner_close, announced_at, seq, sealed FROM fuse_trips ORDER BY trip_id",
        ).map((row): FuseTripRecord => {
          const payload = db.open<TripPayload>("fuse_trips", row.trip_id, row.sealed);
          const base = {
            tripId: row.trip_id,
            cause: row.cause,
            ...(row.fuse_window === null ? {} : { window: row.fuse_window }),
            openedAt: row.opened_at,
            ownerClose: row.owner_close === 1,
            ...(row.announced_at === null ? {} : { announcedAt: row.announced_at }),
            ...(payload.launches === undefined ? {} : { launches: payload.launches }),
            seq: row.seq,
          };
          const scoped = row.scope === "host"
            ? { ...base, scope: "host" as const }
            : (() => {
              if (payload.projectId === undefined) throw new Error("Missing projectId for project fuse trip.");
              return { ...base, scope: "project" as const, projectId: payload.projectId };
            })();
          return row.closed_at !== null && row.closed_by !== null
            ? { ...scoped, closedAt: row.closed_at, closedBy: row.closed_by }
            : scoped;
        });
        let seq = 0;
        for (const launch of launches) seq = Math.max(seq, launch.seq);
        for (const trip of trips) seq = Math.max(seq, trip.seq);
        return { version: 1, seq, launches, trips };
      });
    } catch {
      return undefined;
    }
  }

  private mirror(launches: FuseLaunchRecord[], trips: FuseTripRecord[], onTx?: (tx: EvidenceTx) => void): boolean {
    if (launches.length === 0 && trips.length === 0 && !onTx) return true;
    return this.store.tryWrite(tx => {
      for (const launch of launches) {
        tx.run(
          LAUNCH_UPSERT,
          launch.launchId,
          tx.index("project", launch.projectId),
          launch.purpose,
          launch.role,
          launch.state,
          launch.admittedAt,
          launch.seq,
          tx.seal("fuse_launches", launch.launchId, {
            projectId: launch.projectId,
            profileId: launch.profileId,
            ...(launch.assignment === undefined ? {} : { assignment: launch.assignment }),
          } satisfies LaunchPayload),
        );
      }
      for (const trip of trips) {
        tx.run(
          TRIP_UPSERT,
          trip.tripId,
          trip.scope,
          trip.projectId === undefined ? null : tx.index("project", trip.projectId),
          trip.cause,
          trip.window ?? null,
          trip.openedAt,
          trip.closedAt ?? null,
          trip.closedBy ?? null,
          trip.ownerClose ? 1 : 0,
          trip.announcedAt ?? null,
          trip.seq,
          tx.seal("fuse_trips", trip.tripId, {
            ...(trip.projectId === undefined ? {} : { projectId: trip.projectId }),
            ...(trip.launches === undefined ? {} : { launches: trip.launches }),
          } satisfies TripPayload),
        );
      }
      onTx?.(tx);
    });
  }

  private prune(): void {
    const now = this.now();
    const weekly = this.spendLimits.host.week || this.config.projects.some(project => this.spendLimits.project(project.id).week);
    this.store.tryWrite(tx => {
      tx.run("DELETE FROM fuse_launches WHERE admitted_at < ?", now - (weekly ? WEEK_MS : LAUNCH_RETENTION_MS));
      tx.run("DELETE FROM fuse_trips WHERE closed_at IS NOT NULL AND closed_at < ?", now - TRIP_RETENTION_MS);
      if (!this.authoritative) return;
      const open = new Set([...this.trips.values()].filter(trip => trip.closedAt === undefined).map(trip => trip.tripId));
      for (const row of tx.all<{ trip_id: string }>("SELECT trip_id FROM fuse_trips WHERE closed_at IS NULL AND opened_at < ?", now - TRIP_RETENTION_MS)) {
        if (!open.has(row.trip_id)) tx.run("DELETE FROM fuse_trips WHERE trip_id=?", row.trip_id);
      }
    });
  }

  private scopeSpendLimits(scope: FuseScope, projectId: string | undefined): FuseSpendLimits {
    return scope === "host" ? this.spendLimits.host : this.spendLimits.project(projectId!);
  }

  private checkScopeState(
    launches: readonly FuseLaunchRecord[],
    trips: readonly FuseTripRecord[],
    scope: FuseScope,
    projectId: string | undefined,
    limit: number,
    operation: SpendOperation,
  ): FuseOpen | { state: "closed" } {
    const rateState = scopeState(launches, trips, scope, projectId, limit, operation.now);
    if (rateState.state === "open") return rateState;
    const spendLimits = this.scopeSpendLimits(scope, projectId);
    if (!hasSpendCeilings(spendLimits)) return rateState;
    return checkSpendScope(launches, trips, scope, projectId, spendLimits, operation);
  }

  private checkAll(
    launches: readonly FuseLaunchRecord[],
    trips: readonly FuseTripRecord[],
    projectId: string | undefined,
    operation: SpendOperation,
  ): FuseOpen | { state: "closed" } {
    const host = this.checkScopeState(launches, trips, "host", undefined, this.limits.host, operation);
    if (host.state === "open" || projectId === undefined) return host;
    return this.checkScopeState(launches, trips, "project", projectId, projectLimit(this.limits, projectId), operation);
  }

  private holdSpend(open: FuseOpen, now: number): void {
    const key = spendScopeKey(open.scope, open.projectId);
    const prior = this.spendHolds.get(key);
    if (prior?.cause !== open.cause || prior.window !== open.window) this.spendHolds.set(key, { ...open, openedAt: now });
  }

  private evaluateSpend(operation: SpendOperation): void {
    if (!this.authoritative) return;
    const { now } = operation;
    const scopes: [FuseScope, string | undefined][] = [
      ["host", undefined],
      ...this.config.projects.map((project): [FuseScope, string] => ["project", project.id]),
    ];
    const launches = [...this.launches.values()];
    const working = [...this.trips.values()];
    const opened: FuseTripRecord[] = [];
    const seq = this.seq + 1;
    for (const [scope, projectId] of scopes) {
      const limits = this.scopeSpendLimits(scope, projectId);
      const key = spendScopeKey(scope, projectId);
      if (!hasSpendCeilings(limits)) {
        this.spendHolds.delete(key);
        continue;
      }
      const state = checkSpendScope(launches, working, scope, projectId, limits, operation);
      if (state.state === "closed") {
        this.spendHolds.delete(key);
        continue;
      }
      const hasOpenScopeTrip = working.some(
        trip => trip.closedAt === undefined && trip.scope === scope && (scope === "host" || trip.projectId === projectId),
      );
      if (!state.ownerClose) {
        if (!hasOpenScopeTrip && this.writeFailedAt === undefined) {
          this.holdSpend(state, now);
        } else {
          this.spendHolds.delete(key);
        }
        continue;
      }
      this.spendHolds.delete(key);
      const hasOpenCauseTrip = working.some(
        trip =>
          trip.closedAt === undefined &&
          trip.scope === scope &&
          (scope === "host" || trip.projectId === projectId) &&
          trip.cause === state.cause,
      );
      if (!hasOpenCauseTrip) {
        const tripBase = {
          tripId: randomUUID(),
          cause: state.cause,
          window: state.window ?? ("day" as const),
          openedAt: now,
          ownerClose: true,
          seq,
        };
        const trip: FuseTripRecord = scope === "host"
          ? { ...tripBase, scope: "host" }
          : { ...tripBase, scope: "project", projectId: projectId! };
        working.push(trip);
        opened.push(trip);
      }
    }
    if (opened.length > 0) this.persist(seq, [], opened, operation);
  }

  private scopeView(launches: FuseLaunchRecord[], trips: FuseTripRecord[], scope: FuseScope, projectId: string | undefined, limit: number, operation: SpendOperation): FuseScopeView {
    const { now } = operation;
    const hour = { launches: rollingCount(launches, trips, scope, projectId, now), limit };
    const rateState = scopeState(launches, trips, scope, projectId, limit, now);
    const spendLimits = this.scopeSpendLimits(scope, projectId);
    const spend = hasSpendCeilings(spendLimits)
      ? evaluateSpendScope(launches, trips, scope, projectId, spendLimits, operation)
      : undefined;
    const state = rateState.state === "open" ? rateState : (spend?.state ?? rateState);
    const periods = spend?.readings ?? {};
    if (state.state === "closed") return { state: "closed", hour, ...periods };
    const trip = state.tripId === undefined ? undefined : trips.find(item => item.tripId === state.tripId);
    return {
      state: "open",
      trip: {
        tripId: state.tripId,
        cause: state.cause,
        window: state.window,
        openedAt: trip === undefined ? undefined : new Date(trip.openedAt).toISOString(),
        ownerClose: state.ownerClose,
      },
      hour,
      ...periods,
    };
  }
}
