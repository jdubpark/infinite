import type express from "express";
import { z } from "zod";
import type { Role } from "../types.js";
import type { AuthorityCoordinator } from "./coordinator.js";
import { AuthorityFenceError, type AuthorityScopeKind } from "./types.js";

const SCOPE_KINDS: readonly [AuthorityScopeKind, ...AuthorityScopeKind[]] = [
  "host-halt",
  "project-halt",
  "enrollment",
  "context-self",
  "context-link",
  "context-graph",
  "delegation",
  "audience-slack",
  "connector",
  "device-auth",
];

const recoverRollbackSchema = z.object({
  kind: z.enum(SCOPE_KINDS),
  scopeId: z.string().trim().min(1).max(200),
}).strict();

export function registerAuthorityRoutes(
  app: express.Express,
  deps: {
    requireRole: (roles: Role[]) => express.RequestHandler;
    coordinator: AuthorityCoordinator;
    actorId: (res: express.Response) => string;
  },
): void {
  app.get("/api/authority/rollback", deps.requireRole(["owner"]), (_req, res) => {
    res.json(deps.coordinator.rollbackStatus());
  });

  app.post("/api/authority/rollback/recover", deps.requireRole(["owner"]), (req, res) => {
    const parsed = recoverRollbackSchema.safeParse(req.body);
    if (!parsed.success) {
      return void res.status(400).json({ code: "invalid-request", error: "Invalid authority rollback recovery request." });
    }
    try {
      const recovered = deps.coordinator.recoverRollbackHold(parsed.data, deps.actorId(res));
      if (!recovered.recovered) {
        return void res.status(404).json({ code: "rollback-hold-not-found", error: "No rollback hold is active for that scope." });
      }
      return void res.json(recovered);
    } catch (error) {
      if (error instanceof AuthorityFenceError) {
        const status = error.code === "authority-unavailable" ? 503 : 409;
        return void res.status(status).json({ code: error.code, retryable: error.retryable, error: error.message });
      }
      throw error;
    }
  });
}
