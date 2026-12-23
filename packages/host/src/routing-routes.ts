import type express from "express";
import { z } from "zod";
import { startMode } from "./evaluator-profiles.js";
import type { EvidenceStore } from "./evidence/store.js";
import { EvidenceError } from "./evidence/types.js";
import { memberCodeModeExpected } from "./launch.js";
import { objectivePromptFor, objectivePromptsOn, objectiveRegisterOn } from "./objective-digest.js";
import { commandDigest } from "./objective-input.js";
import type { RelayRoleBlockers } from "./goal-relay-placement.js";
import { optimizationRelaySchema } from "./goal-relay-policy.js";
import type { ProviderLimit, ProviderLimitEvent } from "./provider-limits.js";
import type { ProviderHeadroomCache } from "./routing-headroom.js";
import { routingExplain, routingStatus } from "./routing-reads.js";
import { ROUTING_MODULE, setExplorePause } from "./routing-store.js";
import { fixedRuleFailure, teamActionSchema } from "./team-types.js";
import { familyOf } from "./permission-families.js";
import { allowanceMinutes, searchPolicy } from "./search-engine.js";
import { SearchProjects } from "./search-projects.js";
import { searchBackend, type SearchBackend } from "./team-search-backend.js";
import type { Config } from "./types.js";

const uuid = z.uuid();
const TASK_ID = /^[a-z][a-z0-9-]{0,39}$/;

export type RoutingRouteDeps = {
  evidence: EvidenceStore;
  config: () => Config;
  teams: {
    revokeRouting(id: string, input: unknown): Promise<unknown>;
    searchRuntime?: { readonly searchProjects?: SearchProjects; backendFor?(run: { projectId: string }): SearchBackend };
    relayReadiness?(projectId: string): { ready: boolean; reasons: string[]; roleBlockers?: RelayRoleBlockers };
    providerLimits?: () => ProviderLimit[];
    providerLimitHistory?: () => ProviderLimitEvent[];
  };
  headroomCache?: ProviderHeadroomCache;
};

function relayIsolation(teams: RoutingRouteDeps["teams"], projectId: string): { ready: boolean; reasons: string[]; roleBlockers?: RelayRoleBlockers } {
  try {
    const status = teams.relayReadiness?.(projectId);
    if (status && (status.ready || status.reasons.length)) return status;
  } catch {}
  return { ready: false, reasons: ["isolation-unavailable"] };
}

export function routingRoutes(app: express.Express, deps: RoutingRouteDeps, guard: express.RequestHandler, ownerGuard: express.RequestHandler): void {
  const unavailable = (error: unknown, res: express.Response) => {
    if (error instanceof EvidenceError && error.code === "unavailable") {
      return void res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
    }
    throw error;
  };
  const unknownProject = (res: express.Response) => res.status(404).json({ code: "unknown-project", error: "The project is not configured on this host." });

  const explore = (pause: boolean) => (req: express.Request, res: express.Response) => {
    const project = deps.config().projects.find(item => item.id === req.params.id);
    if (!project) return void unknownProject(res);
    try {
      if (deps.evidence.status().modules[ROUTING_MODULE] !== "ready") throw new EvidenceError("unavailable", "The evidence store is unavailable.");
      const now = new Date().toISOString();
      const explorePausedAt = deps.evidence.write(tx => setExplorePause(tx, project.id, pause ? now : null, now));
      res.json({ projectId: project.id, explorePausedAt });
    } catch (error) {
      unavailable(error, res);
    }
  };
  app.post("/api/routing/projects/:id/explore/pause", ownerGuard, explore(true));
  app.post("/api/routing/projects/:id/explore/resume", ownerGuard, explore(false));

  app.post("/api/teams/:id/routing/revoke", ownerGuard, async (req, res) => {
    const run = uuid.safeParse(String(req.params.id).toLowerCase());
    if (!run.success) return void res.status(400).json({ code: "invalid-routing-request", error: "The run ID is not valid." });
    res.json(await deps.teams.revokeRouting(run.data, teamActionSchema.parse(req.body)));
  });

  const readRouting = (config: Config, project: Config["projects"][number]) => routingStatus(deps.evidence, {
    projectId: project.id,
    saved: project.team?.routing,
    autonomy: startMode(project, config.teams?.lineup).mode,
    lineup: config.teams?.lineup,
    publishHeads: (config.teams as { publishHeads?: boolean } | undefined)?.publishHeads !== false,
    entryTools: config.teams?.blackboard?.tools === true,
    objectiveDigest: objectivePromptFor(project, startMode(project, config.teams?.lineup).mode),
    codeMode: memberCodeModeExpected(config),
    now: new Date().toISOString(),
    limited: new Set((deps.teams.providerLimits?.() ?? []).map(item => item.provider)),
    limitHistory: deps.teams.providerLimitHistory?.() ?? [],
    prices: config.usage?.prices,
    ...(deps.headroomCache ? { headroomCache: deps.headroomCache } : {}),
  });
  app.get("/api/routing/projects/:id", guard, (req, res) => {
    const config = deps.config();
    const project = config.projects.find(item => item.id === req.params.id);
    if (!project) return void unknownProject(res);
    try { res.json(readRouting(config, project)); }
    catch (error) { unavailable(error, res); }
  });

  const search = (pause?: boolean): express.RequestHandler => (req, res) => {
    const config = deps.config();
    const project = config.projects.find(item => item.id === req.params.id);
    if (!project) return void unknownProject(res);
    try {
      const routing = readRouting(config, project);
      const policies = deps.teams.searchRuntime?.searchProjects ?? new SearchProjects(deps.evidence);
      const policy = searchPolicy(project.team?.search);
      const lineup = config.teams?.lineup;
      const families = new Set(lineup?.implementers.filter(profile => !fixedRuleFailure(lineup,
        { allowContributor: routing.knobs?.allowContributor ?? false }, profile)).map(familyOf).filter(Boolean));
      if (pause !== undefined) policies.control(project.id, pause);
      const state = policies.status(project.id, policy.share);
      const selected = { projectId: project.id };
      const backend = deps.teams.searchRuntime?.backendFor?.(selected) ?? searchBackend(config, undefined, selected);
      const blockedBy = [
        policy.mode === "off" && "disabled",
        state.paused && (state.reason === "records-unavailable" ? state.reason : "paused"),
        routing.mode !== "auto" && "routing-" + routing.mode,
        !routing.covers.start && "start-unavailable",
        !objectivePromptsOn(project) && "objective-record",
        !project.team?.checks.length && "checks-unavailable",
        backend === "unavailable" && "sprite-checks",
        policy.mode === "live" && families.size < 2 && "family-unavailable",
        policy.mode === "live" && !state.shareAvailable && "share",
      ].filter(Boolean);
      const relay = project.team?.optimizationRelay;
      const parsedRelay = optimizationRelaySchema.safeParse(relay);
      const profile = parsedRelay.success ? parsedRelay.data.profile : undefined;
      const isolation = relay?.mode === "auto" ? relayIsolation(deps.teams, project.id) : undefined;
      const relayBlockedBy = [
        relay?.mode !== "auto" && "relay-" + (relay?.mode ?? "off"),
        !profile && "profile-unavailable",
        !objectivePromptsOn(project) && "objective-record",
        !objectiveRegisterOn(project) && "objective-register",
        profile && !profile.heldOutApproval && "approval-unavailable",
        profile && project.team?.checks.filter(check => commandDigest(check) === profile.command).length !== 1 && "metric-check-unavailable",
        ...(isolation?.reasons ?? []),
      ].filter((reason): reason is string => Boolean(reason));
      res.json({ projectId: project.id, policy, ...state, backend, routing: routing.mode, routingPeriod: routing.period, routingConfiguredMode: project.team?.routing?.mode ?? null,
        requiredMinutes: policy.mode === "live" ? allowanceMinutes(policy, true) : null,
        ready: blockedBy.length === 0, blockedBy, relay: { mode: relay?.mode ?? "off", profile: Boolean(relay?.profile) },
        relayReadiness: { staticEligible: relayBlockedBy.length === 0,
          blockedBy: [...new Set(relayBlockedBy)], goalEvidence: "required",
          ...(isolation?.roleBlockers ? { roleBlockers: isolation.roleBlockers } : {}) } });
    } catch (error) { unavailable(error, res); }
  };
  app.get("/api/search/projects/:id", guard, search());
  app.post("/api/search/projects/:id/pause", ownerGuard, search(true));
  app.post("/api/search/projects/:id/resume", ownerGuard, search(false));

  app.get("/api/teams/:id/routing/:taskId", guard, (req, res) => {
    const run = uuid.safeParse(String(req.params.id).toLowerCase());
    const task = TASK_ID.test(String(req.params.taskId));
    if (!run.success || !task) return void res.status(400).json({ code: "invalid-routing-request", error: "The run or task ID is not valid." });
    try {
      const explained = routingExplain(deps.evidence, run.data, String(req.params.taskId));
      if (!explained) return void res.status(404).json({ code: "routing-decision-not-found", error: "No routing decision exists for this run and task." });
      res.json(explained);
    } catch (error) {
      unavailable(error, res);
    }
  });
}
