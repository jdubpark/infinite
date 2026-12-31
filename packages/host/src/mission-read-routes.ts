import type { Express, Response } from "express";
import { z } from "zod";
import type { Blackboard } from "./evidence/blackboard.js";
import {
  MissionProjectionError,
  buildMissionProjectionContext,
  missionEntryCurrentRequestSchema,
  missionEntryListQuerySchema,
  missionEntrySyncRequestSchema,
  missionSyncResyncResponse,
  type MissionProjectionSources,
} from "./evidence/blackboard-mission.js";
import { SyncLimitError } from "./evidence/blackboard-sync.js";
import { EvidenceError } from "./evidence/types.js";
import { MissionProgressService, missionProgressQuerySchema, type MissionProgressSources } from "./mission-progress.js";
import type { MissionService } from "./missions.js";
import type { ProjectContexts } from "./project-context.js";
import type { RepoEnrollmentService } from "./repo-enrollment.js";
import type { TeamService } from "./teams.js";
import { TeamError } from "./team-workspace.js";
import type { Config } from "./types.js";

const uuidSchema = z.uuid();
const roleSchema = z.enum(["owner", "controller", "viewer"]);

function handleMissionEntryError(res: Response, error: unknown): Response | undefined {
  if (error instanceof MissionProjectionError) {
    return res.status(error.status).json({ code: error.code, error: error.message });
  }
  if (error instanceof SyncLimitError) {
    return res.status(error.status).json({ code: error.code, error: error.message });
  }
  if (error instanceof EvidenceError && error.code === "unavailable") {
    return res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
  }
  return undefined;
}

export type MissionReadRouteSources = MissionProgressSources & {
  missions: Pick<MissionService, "list" | "get" | "peek" | "hasRecordFile">;
  teams: MissionProgressSources["teams"] & Pick<TeamService, "readRunForEntries">;
  blackboard?: Pick<Blackboard, "listMission" | "syncMission" | "currentMissionEntries" | "verifyMissionToken">;
  config?: Pick<Config, "intake" | "projects">;
  enrollment?: Pick<RepoEnrollmentService, "verifyBinding">;
  projectContexts?: Pick<ProjectContexts, "bindingSnapshot" | "links">;
};

export function registerMissionReadRoutes(app: Pick<Express, "get" | "post">, sources: MissionReadRouteSources) {
  const progress = new MissionProgressService(sources);
  app.get("/api/missions", (_req, res) => res.json({ missions: sources.missions.list() }));
  app.get("/api/missions/:id", (req, res) => res.json(sources.missions.get(uuidSchema.parse(req.params.id))));
  app.get("/api/missions/:id/progress", async (req, res) => {
    const query = missionProgressQuerySchema.parse(req.query);
    return res.json(await progress.read(uuidSchema.parse(req.params.id), query.cursor));
  });

  if (!sources.blackboard || !sources.config || !sources.enrollment || !sources.projectContexts) return progress;
  const { blackboard } = sources;
  const projectionSources: MissionProjectionSources = {
    config: sources.config,
    readRunForEntries: runId => sources.teams.readRunForEntries(runId),
    enrollment: sources.enrollment,
    projectContexts: sources.projectContexts,
  };

  app.get("/api/missions/:id/entries", (req, res) => {
    const missionId = uuidSchema.parse(req.params.id);
    const query = missionEntryListQuerySchema.parse(req.query);
    const mission = sources.missions.hasRecordFile(missionId) ? sources.missions.peek(missionId) : undefined;
    if (!mission) throw new TeamError(404, "mission-not-found", "This mission does not exist.");
    const kinds = query.kind === undefined ? undefined : Array.isArray(query.kind) ? query.kind : [query.kind];
    try {
      const context = buildMissionProjectionContext(mission, projectionSources, {
        ...(query.targetProjectId === undefined ? {} : { targetProjectId: query.targetProjectId }),
      });
      return res.json(blackboard.listMission(context, {
        ...(kinds ? { kinds } : {}),
        ...(query.subtask === undefined ? {} : { subtaskId: query.subtask }),
        ...(query.projectId === undefined ? {} : { repoProjectId: query.projectId }),
        ...(query.since === undefined ? {} : { since: query.since }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
      }));
    } catch (error) {
      const handled = handleMissionEntryError(res, error);
      if (handled) return handled;
      throw error;
    }
  });

  app.post("/api/missions/:id/entries/sync", (req, res) => {
    const parsedId = uuidSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The mission ID is invalid." });
    }
    const missionId = parsedId.data;
    const parsedBody = missionEntrySyncRequestSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The mission entry sync request is invalid." });
    }
    const body = parsedBody.data;
    const role = roleSchema.parse(res.locals.role);
    const deviceId = String(res.locals.deviceId ?? "");

    try {
      const suppliedKind: "cursor" | "checkpoint" | undefined =
        body.cursor !== undefined ? "cursor" : body.checkpoint !== undefined ? "checkpoint" : undefined;
      const suppliedRaw = body.cursor ?? body.checkpoint;
      let hasValidToken = false;
      if (suppliedKind !== undefined && suppliedRaw !== undefined) {
        const verified = blackboard.verifyMissionToken(missionId, deviceId, suppliedRaw, suppliedKind);
        if (!verified) {
          if (!sources.missions.hasRecordFile(missionId)) {
            throw new TeamError(404, "mission-not-found", "This mission does not exist.");
          }
          return res.json(missionSyncResyncResponse(missionId, "invalid-cursor"));
        }
        hasValidToken = true;
      }

      const mission = sources.missions.hasRecordFile(missionId) ? sources.missions.peek(missionId) : undefined;
      if (!mission) {
        if (hasValidToken) return res.json(missionSyncResyncResponse(missionId, "run-deleted"));
        throw new TeamError(404, "mission-not-found", "This mission does not exist.");
      }

      const context = buildMissionProjectionContext(mission, projectionSources, {
        ...(body.filter?.targetProjectId === undefined ? {} : { targetProjectId: body.filter.targetProjectId }),
      });
      return res.json(blackboard.syncMission(context, body, { deviceId, role }));
    } catch (error) {
      const handled = handleMissionEntryError(res, error);
      if (handled) return handled;
      throw error;
    }
  });

  app.post("/api/missions/:id/entries/current", (req, res) => {
    const parsedId = uuidSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The mission ID is invalid." });
    }
    const missionId = parsedId.data;
    const parsedBody = missionEntryCurrentRequestSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The mission entry current request is invalid." });
    }
    const body = parsedBody.data;
    const mission = sources.missions.hasRecordFile(missionId) ? sources.missions.peek(missionId) : undefined;
    if (!mission) throw new TeamError(404, "mission-not-found", "This mission does not exist.");
    try {
      const context = buildMissionProjectionContext(mission, projectionSources, {
        ...(body.filter?.targetProjectId === undefined ? {} : { targetProjectId: body.filter.targetProjectId }),
      });
      return res.json(blackboard.currentMissionEntries(context, body));
    } catch (error) {
      const handled = handleMissionEntryError(res, error);
      if (handled) return handled;
      throw error;
    }
  });
  return progress;
}
