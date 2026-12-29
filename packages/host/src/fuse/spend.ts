import type { FuseConfig } from "../config.js";
import { EXEMPT_ROLES } from "./rules.js";
import type {
  FuseLaunchRecord,
  FuseOpen,
  FusePeriodCeilings,
  FusePeriodReading,
  FuseScope,
  FuseSpendLimits,
  FuseSpendReader,
  FuseSpendSample,
  FuseTripRecord,
} from "./types.js";

export const DEFAULT_UNMEASURED_TOKEN_ESTIMATE = 50_000;
export const DEFAULT_UNMEASURED_USD_ESTIMATE = 0.50;
const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;

export type SpendOperation = {
  now: number;
  reader: FuseSpendReader | undefined;
  samples: Map<string, FuseSpendSample>;
};

const SPEND_CAUSES = new Set(["tokens", "list-usd", "spent-usd"]);

const roundUsd = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

export function utcDayStart(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function hasPeriodCeiling(ceilings: FusePeriodCeilings | undefined): boolean {
  return ceilings !== undefined && (ceilings.tokens !== undefined || ceilings.listUsd !== undefined || ceilings.spentUsd !== undefined);
}

export function hasSpendCeilings(limits: FuseSpendLimits): boolean {
  return hasPeriodCeiling(limits.day) || hasPeriodCeiling(limits.week);
}

export function spendLimitsOf(fuse: FuseConfig | undefined): {
  host: FuseSpendLimits;
  project(projectId: string): FuseSpendLimits;
} {
  const hostCfg = fuse?.host;
  const baseProjectCfg = fuse?.project;
  const host: FuseSpendLimits = {
    ...(hasPeriodCeiling(hostCfg?.day) ? { day: hostCfg!.day } : {}),
    ...(hasPeriodCeiling(hostCfg?.week) ? { week: hostCfg!.week } : {}),
    unmeasuredTokenEstimate: hostCfg?.unmeasuredTokenEstimate ?? DEFAULT_UNMEASURED_TOKEN_ESTIMATE,
    unmeasuredUsdEstimate: hostCfg?.unmeasuredUsdEstimate ?? DEFAULT_UNMEASURED_USD_ESTIMATE,
  };
  return {
    host,
    project(projectId: string): FuseSpendLimits {
      const override = fuse?.projects && Object.hasOwn(fuse.projects, projectId) ? fuse.projects[projectId] : undefined;
      const day = override?.day ?? baseProjectCfg?.day;
      const week = override?.week ?? baseProjectCfg?.week;
      return {
        ...(hasPeriodCeiling(day) ? { day } : {}),
        ...(hasPeriodCeiling(week) ? { week } : {}),
        unmeasuredTokenEstimate:
          override?.unmeasuredTokenEstimate ?? baseProjectCfg?.unmeasuredTokenEstimate ?? host.unmeasuredTokenEstimate,
        unmeasuredUsdEstimate:
          override?.unmeasuredUsdEstimate ?? baseProjectCfg?.unmeasuredUsdEstimate ?? host.unmeasuredUsdEstimate,
      };
    },
  };
}

function spendBoundary(
  trips: readonly FuseTripRecord[],
  scope: FuseScope,
  projectId: string | undefined,
  window: "day" | "week",
  now: number,
) {
  const baseStart = window === "day" ? utcDayStart(now) : now - WEEK_MS;
  let closedAt = Number.NEGATIVE_INFINITY, closedSeq = -1;
  for (const trip of trips) {
    if (
      trip.closedBy === "owner" &&
      trip.closedAt !== undefined &&
      trip.closedAt >= baseStart &&
      trip.closedAt <= now &&
      trip.scope === scope &&
      (scope === "host" || trip.projectId === projectId) &&
      trip.window === window &&
      SPEND_CAUSES.has(trip.cause) &&
      (trip.closedAt > closedAt || (trip.closedAt === closedAt && trip.seq > closedSeq))
    ) {
      closedAt = trip.closedAt;
      closedSeq = trip.seq;
    }
  }
  return { sinceMs: Math.max(baseStart, closedAt + 1), closedAt, closedSeq };
}

export function spendWindowStart(
  trips: readonly FuseTripRecord[],
  scope: FuseScope,
  projectId: string | undefined,
  window: "day" | "week",
  now: number,
): number {
  return spendBoundary(trips, scope, projectId, window, now).sinceMs;
}

export function readSpendWindow(
  { reader, samples, now }: SpendOperation,
  trips: readonly FuseTripRecord[],
  scope: FuseScope,
  projectId: string | undefined,
  window: "day" | "week",
) {
  const { sinceMs, closedAt, closedSeq } = spendBoundary(trips, scope, projectId, window, now);
  const key = `${scope}:${projectId ?? ""}:${window}:${sinceMs}`;
  let sample = samples.get(key);
  if (!sample) {
    try {
      sample = reader?.({ scope, ...(projectId === undefined ? {} : { projectId }), window, sinceMs, now });
    } catch {}
    if (!sample?.available || sinceMs > now) {
      sample = { tokens: 0, listUsd: 0, spentUsd: 0, unmeasuredSessions: 0, available: sample?.available === true };
    }
    samples.set(key, sample);
  }
  const recorded = sample.recordedSessionIds;
  const reserves = (launch: FuseLaunchRecord) => {
    if (scope === "project" && launch.projectId !== projectId) return false;
    if (launch.admittedAt > now || EXEMPT_ROLES.has(launch.role)) return false;
    const afterClose = launch.admittedAt === closedAt && launch.seq > closedSeq;
    if (launch.admittedAt < sinceMs && !afterClose) return false;
    return launch.state === "admitted" || (launch.state === "started" && !recorded?.has(launch.launchId));
  };
  return { sample, reserves };
}

function estimate(sample: FuseSpendSample, limits: FuseSpendLimits, reservations: number) {
  const unmeasuredSessions = sample.unmeasuredSessions + reservations;
  return {
    tokens: sample.tokens + unmeasuredSessions * limits.unmeasuredTokenEstimate,
    listUsd: roundUsd(sample.listUsd + (unmeasuredSessions + (sample.unmeasuredListSessions ?? 0)) * limits.unmeasuredUsdEstimate),
    spentUsd: roundUsd(sample.spentUsd + (unmeasuredSessions + (sample.unmeasuredSpentSessions ?? 0)) * limits.unmeasuredUsdEstimate),
    unmeasuredSessions,
  };
}

function ceilingCause(ceilings: FusePeriodCeilings, totals: ReturnType<typeof estimate>): FuseOpen["cause"] | undefined {
  if (ceilings.tokens !== undefined && totals.tokens >= ceilings.tokens) return "tokens";
  if (ceilings.listUsd !== undefined && totals.listUsd >= ceilings.listUsd) return "list-usd";
  if (ceilings.spentUsd !== undefined && totals.spentUsd >= ceilings.spentUsd) return "spent-usd";
  return undefined;
}

function readPeriodSample(
  operation: SpendOperation,
  launches: readonly FuseLaunchRecord[],
  trips: readonly FuseTripRecord[],
  scope: FuseScope,
  projectId: string | undefined,
  window: "day" | "week",
  limits: FuseSpendLimits,
): { reading: FusePeriodReading; open?: FuseOpen } {
  const ceilings = limits[window]!;
  const { sample, reserves } = readSpendWindow(operation, trips, scope, projectId, window);
  const { available } = sample;
  let reservations = 0;
  if (available) for (const launch of launches) if (reserves(launch)) reservations++;
  const totals = estimate(sample, limits, reservations);
  const reading: FusePeriodReading = {
    ...totals,
    ...(ceilings.tokens === undefined ? {} : { tokensLimit: ceilings.tokens }),
    ...(ceilings.listUsd === undefined ? {} : { listUsdLimit: ceilings.listUsd }),
    ...(ceilings.spentUsd === undefined ? {} : { spentUsdLimit: ceilings.spentUsd }),
    unmeasuredSessions: totals.unmeasuredSessions + Math.max(
      ceilings.listUsd !== undefined ? (sample.unmeasuredListSessions ?? 0) : 0,
      ceilings.spentUsd !== undefined ? (sample.unmeasuredSpentSessions ?? 0) : 0,
    ),
    available,
  };
  const cause = available ? ceilingCause(ceilings, totals) : "unmeasurable";
  if (!cause) return { reading };
  const ledgerCause = reservations ? ceilingCause(ceilings, estimate(sample, limits, 0)) : cause;
  return {
    reading,
    open: {
      state: "open",
      scope,
      ...(scope === "project" ? { projectId } : {}),
      window,
      cause: ledgerCause ?? cause,
      ownerClose: available && ledgerCause !== undefined,
    },
  };
}

export function checkSpendScope(...args: Parameters<typeof evaluateSpendScope>) {
  return evaluateSpendScope(...args).state;
}

export function evaluateSpendScope(
  launches: readonly FuseLaunchRecord[],
  trips: readonly FuseTripRecord[],
  scope: FuseScope,
  projectId: string | undefined,
  limits: FuseSpendLimits,
  operation: SpendOperation,
): { state: FuseOpen | { state: "closed" }; readings: { day?: FusePeriodReading; week?: FusePeriodReading } } {
  const readings: { day?: FusePeriodReading; week?: FusePeriodReading } = {};
  let openState: FuseOpen | undefined;
  for (const window of ["day", "week"] as const) {
    if (!hasPeriodCeiling(limits[window])) continue;
    const { reading, open } = readPeriodSample(operation, launches, trips, scope, projectId, window, limits);
    if (!openState || (open?.ownerClose && !openState.ownerClose && openState.cause !== "unmeasurable")) openState = open;
    readings[window] = reading;
  }
  return { state: openState ?? { state: "closed" }, readings };
}
