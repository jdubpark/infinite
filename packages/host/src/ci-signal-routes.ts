import express, { type Express, type RequestHandler, type Response } from "express";
import type { CiSignalIngest } from "./signals/ci-ingest.js";
import { invalid, unavailable, type CiResponse } from "./signals/ci-report.js";

export const CI_OWNER_PATH = /^\/api\/projects\/[^/]+\/ci-signals(?:\/reset)?\/?$/i;
const path = "/api/projects/:id/ci-signals";

function reply(res: Response, result: CiResponse) {
  res.status(result.status).json(result.body);
}

function body(parser: RequestHandler): RequestHandler {
  return (req, res, next) => parser(req, res, (error?: unknown) => {
    if (!error) return next();
    if (typeof error === "object" && (error as { status?: number }).status === 413) return void res.status(413).end();
    reply(res, invalid);
  });
}

export function signedCiRoute(app: Express, ingest?: CiSignalIngest) {
  if (!ingest) {
    app.post("/ci/v1/report", (_req, res) => { res.status(404).end(); });
    return;
  }
  app.post("/ci/v1/report", body(express.raw({ type: () => true, limit: 8192, inflate: false })), (req, res) => {
    reply(res, ingest.report({
      raw: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      producer: req.get("X-Infinite-CI-Producer") ?? "",
      timestamp: req.get("X-Infinite-CI-Timestamp") ?? "",
      signature: req.get("X-Infinite-CI-Signature") ?? "",
      authorization: req.get("Authorization"),
    }));
  });
}

export function ownerCiRoutes(app: Express, ingest: CiSignalIngest, owner: RequestHandler) {
  const json = body(express.json({ limit: 8192, inflate: false }));
  app.post(path, owner, json, (req, res) => reply(res, ingest.report({ projectId: String(req.params.id), body: req.body })));
  app.post(path + "/reset", owner, json, (req, res) => reply(res, ingest.reset(String(req.params.id), req.body)));
  app.get(path, owner, (req, res) => {
    const view = ingest.view(String(req.params.id));
    if (!view) return reply(res, unavailable);
    res.json(view);
  });
}
