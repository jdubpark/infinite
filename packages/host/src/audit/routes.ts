import type express from "express";
import { z } from "zod";
import type { Role } from "../types.js";
import type { AuditService } from "./service.js";
import {
  holdsResolveRequestSchema,
  restoreAckRequestSchema,
  restoreDeclareRequestSchema,
  witnessRequestSchema,
} from "./types.js";

const proofQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
}).strict();

export function registerAuditRoutes(
  app: express.Express,
  deps: {
    audit: AuditService;
    requireRole: (roles: Role[]) => express.RequestHandler;
  },
): void {
  const { audit, requireRole } = deps;

  app.get("/api/audit/checkpoint", (_req, res) => {
    const signed = audit.checkpoint();
    if (!signed) {
      return void res.status(503).json({ code: "audit-unavailable", error: "The audit checkpoint is not available." });
    }
    return void res.json(signed);
  });

  app.get("/api/audit/proof", (req, res) => {
    const parsed = proofQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return void res.status(400).json({ code: "invalid-proof-query", error: "Invalid audit proof query parameters." });
    }
    return void res.json(audit.proof(parsed.data.after, parsed.data.limit));
  });

  app.post("/api/audit/witness", (req, res) => {
    const parsed = witnessRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return void res.status(400).json({ code: "witness-invalid", error: "Invalid audit witness request." });
    }
    return void res.json(audit.handleWitness(parsed.data, { deviceId: String(res.locals.deviceId) }));
  });

  app.get("/api/audit/status", requireRole(["owner"]), (_req, res) => {
    return void res.json(audit.status());
  });

  app.get("/api/audit/restore/current", (_req, res) => {
    const current = audit.restoreCurrent();
    return void res.json({ restore: current ?? null });
  });

  app.post("/api/audit/restore/declare", requireRole(["owner"]), async (req, res) => {
    const parsed = restoreDeclareRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return void res.status(400).json({ code: "invalid-restore-request", error: "Invalid restore declaration request." });
    }
    const actor = {
      deviceId: String(res.locals.deviceId),
      label: String(res.locals.actor?.label ?? "Owner device"),
    };
    return void res.json(await audit.declareRestore(parsed.data, actor));
  });

  app.post("/api/audit/restore/ack", requireRole(["owner"]), (req, res) => {
    const parsed = restoreAckRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return void res.status(400).json({ code: "invalid-restore-request", error: "Invalid restore acknowledgment request." });
    }
    return void res.json(audit.ackRestore(parsed.data, { deviceId: String(res.locals.deviceId) }));
  });

  app.post("/api/audit/holds/resolve", requireRole(["owner"]), (req, res) => {
    const parsed = holdsResolveRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return void res.status(400).json({ code: "invalid-resolve-request", error: "Invalid audit hold resolution request." });
    }
    return void res.json(audit.resolveHolds(parsed.data, { deviceId: String(res.locals.deviceId) }));
  });
}
