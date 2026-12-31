import type { Express, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import type { Blackboard } from "./evidence/blackboard.js";
import {
  SyncLimitError,
  entryCurrentRequestSchema,
  entrySyncRequestSchema,
  runSyncResyncResponse,
} from "./evidence/blackboard-sync.js";
import { ENTRY_KINDS } from "./evidence/entry-types.js";
import type { OperationReceiptStore } from "./evidence/operation-receipts.js";
import { EvidenceError } from "./evidence/types.js";
import { currentOperationContext } from "./operation-context.js";
import { TeamError } from "./team-workspace.js";
import type { TeamService } from "./teams.js";
import type { Role } from "./types.js";

const uuidSchema = z.uuid();
const roleSchema = z.enum(["owner", "controller", "viewer"]);

const entryListQuerySchema = z.object({
  kind: z.union([z.enum(ENTRY_KINDS), z.array(z.enum(ENTRY_KINDS)).min(1).max(8)]).optional(),
  task: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional(),
  since: z.string().regex(/^\d{1,15}$/).transform(Number).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().int().min(1).max(100)).optional(),
  includePrivateSearch: z.enum(["0", "1"]).optional(),
}).strict();

const entryDetailQuerySchema = z.object({
  includePrivateSearch: z.enum(["0", "1"]).optional(),
}).strict();

const entryWithdrawBodySchema = z.object({ requestId: z.uuid() }).strict();

export type TeamEntryRouteDeps = {
  teams: Pick<TeamService, "hasRecordFile" | "readRunForEntries">;
  blackboard: Pick<
    Blackboard,
    "list" | "get" | "withdraw" | "contextUsage" | "verifyRunToken" | "syncRun" | "currentRunEntries"
  >;
  requireRole(roles: Role[]): RequestHandler;
  operationReceipts?: OperationReceiptStore;
};

function handleEntryError(res: Response, error: unknown): Response | undefined {
  if (error instanceof SyncLimitError) {
    return res.status(error.status).json({ code: error.code, error: error.message });
  }
  if (error instanceof EvidenceError && error.code === "unavailable") {
    return res.status(503).json({ code: "evidence-unavailable", error: "The evidence store is unavailable." });
  }
  return undefined;
}

export function registerTeamEntryRoutes(app: Pick<Express, "get" | "post">, deps: TeamEntryRouteDeps): void {
  const { teams, blackboard, requireRole } = deps;

  const entryRead = (req: Request, res: Response, read: (runId: string) => unknown) => {
    const runId = uuidSchema.parse(req.params.id);
    if (!teams.hasRecordFile(runId)) throw new TeamError(404, "team-not-found", "Team not found.");
    try {
      return res.json(read(runId));
    } catch (error) {
      const handled = handleEntryError(res, error);
      if (handled) return handled;
      throw error;
    }
  };

  app.get("/api/teams/:id/entries", (req, res) => {
    const query = entryListQuerySchema.parse(req.query);
    const role = roleSchema.parse(res.locals.role);
    const includePrivateSearch = query.includePrivateSearch === "1";
    if (includePrivateSearch && role !== "owner") {
      return res.status(403).json({ code: "forbidden", error: "Private search entries require an owner device key." });
    }
    const kinds = query.kind === undefined ? undefined : Array.isArray(query.kind) ? query.kind : [query.kind];
    return entryRead(req, res, runId => {
      const run = teams.readRunForEntries(runId);
      if (!run) throw new TeamError(404, "team-not-found", "Team not found.");
      return blackboard.list(
        run,
        {
          ...(kinds ? { kinds } : {}),
          ...(query.task ? { taskId: query.task } : {}),
          ...(query.since !== undefined ? { since: query.since } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        },
        { kind: "paired-client", role, includePrivateSearch },
      );
    });
  });

  app.post("/api/teams/:id/entries/sync", (req, res) => {
    const parsedId = uuidSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The team ID is invalid." });
    }
    const runId = parsedId.data;
    const parsedBody = entrySyncRequestSchema.safeParse(req.body ?? {});
    if (!parsedBody.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The entry sync request is invalid." });
    }
    const body = parsedBody.data;
    const role = roleSchema.parse(res.locals.role);
    const deviceId = String(res.locals.deviceId ?? "");
    if (body.filter?.includePrivateSearch === true && role !== "owner") {
      return res.status(403).json({ code: "forbidden", error: "Private search entries require an owner device key." });
    }

    try {
      const suppliedKind: "cursor" | "checkpoint" | undefined =
        body.cursor !== undefined ? "cursor" : body.checkpoint !== undefined ? "checkpoint" : undefined;
      const suppliedRaw = body.cursor ?? body.checkpoint;
      let hasValidToken = false;
      if (suppliedKind !== undefined && suppliedRaw !== undefined) {
        const verified = blackboard.verifyRunToken(runId, deviceId, suppliedRaw, suppliedKind);
        if (!verified) {
          if (!teams.hasRecordFile(runId)) throw new TeamError(404, "team-not-found", "Team not found.");
          return res.json(runSyncResyncResponse(runId, "invalid-cursor"));
        }
        hasValidToken = true;
      }

      const run = teams.readRunForEntries(runId);
      if (!run || !teams.hasRecordFile(runId)) {
        if (hasValidToken) return res.json(runSyncResyncResponse(runId, "run-deleted"));
        throw new TeamError(404, "team-not-found", "Team not found.");
      }

      return res.json(blackboard.syncRun(run, body, { kind: "paired-client", deviceId, role }));
    } catch (error) {
      const handled = handleEntryError(res, error);
      if (handled) return handled;
      throw error;
    }
  });

  app.post("/api/teams/:id/entries/current", (req, res) => {
    const parsedId = uuidSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The team ID is invalid." });
    }
    const runId = parsedId.data;
    const parsedBody = entryCurrentRequestSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return res.status(400).json({ code: "sync-invalid", error: "The entry current request is invalid." });
    }
    const body = parsedBody.data;
    const role = roleSchema.parse(res.locals.role);
    const deviceId = String(res.locals.deviceId ?? "");
    if (body.filter?.includePrivateSearch === true && role !== "owner") {
      return res.status(403).json({ code: "forbidden", error: "Private search entries require an owner device key." });
    }

    const run = teams.readRunForEntries(runId);
    if (!run || !teams.hasRecordFile(runId)) {
      throw new TeamError(404, "team-not-found", "Team not found.");
    }
    try {
      return res.json(blackboard.currentRunEntries(run, body, { kind: "paired-client", deviceId, role }));
    } catch (error) {
      const handled = handleEntryError(res, error);
      if (handled) return handled;
      throw error;
    }
  });

  app.get("/api/teams/:id/entries/:entryId", (req, res) => {
    const entryId = uuidSchema.parse(req.params.entryId);
    const query = entryDetailQuerySchema.parse(req.query);
    const role = roleSchema.parse(res.locals.role);
    const includePrivateSearch = query.includePrivateSearch === "1";
    if (includePrivateSearch && role !== "owner") {
      return res.status(403).json({ code: "forbidden", error: "Private search entries require an owner device key." });
    }
    return entryRead(req, res, runId => {
      const run = teams.readRunForEntries(runId);
      if (!run) throw new TeamError(404, "team-not-found", "Team not found.");
      const found = blackboard.get(run, entryId, { kind: "paired-client", role, includePrivateSearch });
      if (!found) throw new TeamError(404, "entry-not-found", "Entry not found.");
      return found;
    });
  });

  app.post("/api/teams/:id/entries/:entryId/withdraw", requireRole(["owner"]), (req, res) => {
    const entryId = uuidSchema.parse(req.params.entryId);
    return entryRead(req, res, runId => {
      if (!entryWithdrawBodySchema.safeParse(req.body).success) {
        throw new TeamError(400, "entry-withdraw-invalid", "The withdrawal request is invalid.");
      }
      const ctx = currentOperationContext();
      const responseBody = { entryId, state: "withdrawn", changed: false };
      const changed = blackboard.withdraw(runId, entryId, (tx, state) => {
        if (state === undefined) return;
        responseBody.changed = state === "withdrawn";
        if (ctx?.requestDigest && deps.operationReceipts?.available()) {
          const rec = deps.operationReceipts.recordInTx(tx, {
            scope: ctx.target,
            operationId: ctx.operationId,
            requestDigest: ctx.requestDigest,
            action: ctx.action,
            state: "applied",
            subject: ctx.subject,
            role: ctx.role,
            statusCode: 200,
            response: responseBody,
          });
          res.locals.operationRecordedInTx = true;
          if (rec.replayed) res.locals.operationReplayed = true;
        }
      });
      if (changed === undefined) throw new TeamError(404, "entry-not-found", "Entry not found.");
      return responseBody;
    });
  });

  app.get("/api/teams/:id/context-usage", (req, res) => entryRead(req, res, runId => ({ members: blackboard.contextUsage(runId) })));
}
