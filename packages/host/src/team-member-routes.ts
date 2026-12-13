import type { Express, RequestHandler } from "express";
import { z } from "zod";
import { teamMemberRetireSchema } from "./team-types.js";
import type { TeamService } from "./teams.js";

export function registerTeamMemberRoutes(
  app: Pick<Express, "get" | "post">, owner: RequestHandler,
  teams: Pick<TeamService, "inspectMemberRuntime" | "retireMember" | "retireSprite">,
  standaloneTeam: (id: unknown) => string,
) {
  const id = z.uuid();
  app.get("/api/teams/:id/members/:memberId/runtime", owner, async (req, res) =>
    res.json(await teams.inspectMemberRuntime(standaloneTeam(req.params.id), id.parse(req.params.memberId))));
  app.post("/api/teams/:id/members/:memberId/retire", owner, async (req, res) =>
    res.json(await teams.retireMember(standaloneTeam(req.params.id), id.parse(req.params.memberId), teamMemberRetireSchema.parse(req.body))));
  app.post("/api/teams/:id/members/:memberId/retire-sprite", owner, async (req, res) =>
    res.json(await teams.retireSprite(id.parse(req.params.id), id.parse(req.params.memberId), req.body)));
}
