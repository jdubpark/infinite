import express from "express";
import { z } from "zod";
import type { PermissionAgentCoreService } from "./permission-core.js";
import type { PermissionMeasurements } from "./evidence/permission-measurements.js";
import { REPLAY_SET_BYTES, replaySetSchema, type PermissionReplayJobs, type ReplayJob } from "./permission-replay.js";
import type { PermissionReadiness } from "./permission-agent-types.js";
import type { DecisionMonitor } from "./permission-decision-monitor.js";
import { registerPermissionMigrationRoutes } from "./permission-migration.js";
import { decisionProfile } from "./permission-decision-review.js";
import { PILOT_CASES, requiresPilot, type PermissionPilotReport } from "./permission-pilot.js";

export const PERMISSION_REPLAY_PATH = /^\/api\/permissions\/replays$/;

const replayBodySchema = z.union([
  z.strictObject({ requestId: z.uuid(), set: replaySetSchema }),
  z.strictObject({ requestId: z.uuid(), pilot: z.literal(true) }),
]);

const jobView = (job: ReplayJob) => ({
  id: job.id, requestId: job.requestId, state: job.state, done: job.done, total: job.total, startedAt: job.startedAt,
  ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}), ...(job.error ? { error: job.error } : {}),
  ...(job.result ? { result: { id: job.result.id, binding: job.result.binding, cases: job.result.cases, finishedAt: job.result.finishedAt,
    set: job.result.set, byClass: job.result.byClass, byTier: job.result.byTier,
    ...(job.result.decisionReview ? { decisionReview: job.result.decisionReview } : {}),
    ...(job.result.pilot ? { pilot: job.result.pilot, mismatches: job.result.mismatches, issues: job.result.issues } : {}) } } : {}),
});

export interface PermissionAgentStatus {
  decisionReview?: typeof decisionProfile | (Omit<typeof decisionProfile, "mode"> & {
    mode: "live"; monitor?: ReturnType<DecisionMonitor["snapshot"]>;
  });
  readiness: PermissionReadiness;
  replay: {
    pilot?: { cases: number };
    latest: { id: string; finishedAt: string; cases: number; missRate: { count: number; relevant: number; rate: number | null; lower: number; upper: number }; pilot?: PermissionPilotReport; aborted?: string } | null;
    running: { id: string; done: number; total: number } | null;
  };
}

export function permissionAgentStatus(core: PermissionAgentCoreService | undefined, measurements: PermissionMeasurements | undefined,
  jobs: PermissionReplayJobs | undefined, monitor?: DecisionMonitor): PermissionAgentStatus {
  if (!core) return { readiness: { ready: false, reasons: ["The permission agent's decision core is unavailable on this host."] }, replay: { latest: null, running: null } };
  let readiness: PermissionReadiness;
  let latest: PermissionAgentStatus["replay"]["latest"] = null;
  let paired = false;
  let decisionReview: PermissionAgentStatus["decisionReview"];
  try {
    const settings = core.settings();
    paired = requiresPilot(settings);
    if (settings.decisionReview) decisionReview = settings.decisionReview.mode === "live"
      ? { ...decisionProfile, mode: "live", ...(monitor && { monitor: monitor.snapshot() }) }
      : decisionProfile;
    const snapshot = core.readinessSnapshot();
    readiness = snapshot.readiness;
    const stored = snapshot.hasResults ? snapshot.latest : measurements?.latest(snapshot.binding);
    if (stored) latest = { id: stored.id, finishedAt: stored.finishedAt, cases: stored.cases, missRate: stored.missRate,
      ...(stored.pilot ? { pilot: stored.pilot } : {}),
      ...(stored.aborted ? { aborted: stored.aborted } : {}) };
  } catch {
    readiness = { ready: false, reasons: ["The replay results cannot be read on this host."] };
  }
  const running = jobs?.current();
  return { readiness, ...(decisionReview && { decisionReview }), replay: { latest, running: running ? { id: running.id, done: running.done, total: running.total } : null,
    ...(paired ? { pilot: { cases: PILOT_CASES } } : {}) } };
}

export function registerPermissionAgentRoutes(app: express.Express, deps: {
  requireRole: (roles: ("owner" | "controller" | "viewer")[]) => express.RequestHandler;
  jobs: PermissionReplayJobs | undefined;
  migration?: Parameters<typeof registerPermissionMigrationRoutes>[1];
}) {
  if (deps.migration) registerPermissionMigrationRoutes(app, deps.migration);
  const unavailable = (res: express.Response) => res.status(503).json({ code: "permission-replay-unavailable", error: "Permission replays are unavailable on this host." });
  app.post("/api/permissions/replays", deps.requireRole(["owner"]), express.json({ limit: REPLAY_SET_BYTES }), async (req, res) => {
    if (!deps.jobs) return unavailable(res);
    const body = replayBodySchema.parse(req.body);
    const started = await deps.jobs.start(body.requestId, "pilot" in body ? "pilot" : body.set);
    if ("error" in started) {
      if (started.error === "blocked") return res.status(409).json({ code: "permission-pilot-blocked", error: started.reasons.join(" ") });
      if (started.error === "conflict") return res.status(409).json({ code: "permission-replay-conflict", error: "This request ID already started a replay of another set." });
      if (started.error === "busy") return res.status(409).json({ code: "permission-replay-busy", error: "A replay is already running on this host." });
      return unavailable(res);
    }
    return res.status(202).json({ job: jobView(started.job) });
  });
  app.get("/api/permissions/replays/:id", deps.requireRole(["owner"]), (req, res) => {
    if (!deps.jobs) return unavailable(res);
    const job = deps.jobs.get(z.uuid().parse(req.params.id));
    if (!job) return res.status(404).json({ code: "permission-replay-not-found", error: "No replay with this ID runs or is retained on this host." });
    return res.json({ job: jobView(job) });
  });
}
