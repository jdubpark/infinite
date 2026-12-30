import type express from "express";
import { z } from "zod";
import { ProviderRegistry, type HostDriverVerifier } from "./provider-registry.js";
import type { SwarmResult, SwarmRunService } from "./swarm-service.js";
import type { Config, Role } from "./types.js";

type Auth = { requireRole: (roles: Role[]) => express.RequestHandler };
export type ProviderConfig = Config & { customDrivers?: ConstructorParameters<typeof ProviderRegistry>[0] };

export function registerProviderRoutes(app: express.Express, deps: Auth & {
  config: ProviderConfig;
  providers?: ProviderRegistry;
  hostVerifier?: HostDriverVerifier;
}) {
  const { config, requireRole, hostVerifier } = deps;
  const registry = deps.providers ?? new ProviderRegistry(config.customDrivers, hostVerifier);
  app.get("/api/providers", requireRole(["owner", "controller", "viewer"]), (_req, res) => {
    const providers = registry.list().filter(d => d.id !== "demo" || config.enableDemo).map(d => ({
      id: d.id, label: d.label, builtIn: d.builtIn,
      configured: !d.builtIn || Object.hasOwn(config.agents, d.id) || (d.id === "nanocode" && Boolean(config.permissionAgent?.nanocode)),
      launchable: d.builtIn && d.id !== "nanocode" && Object.hasOwn(config.agents, d.id) && (d.id !== "demo" || config.enableDemo),
      executionClass: d.executionClass, supportsHooks: d.supportsHooks, supportsStructuredStream: d.supportsStructuredStream,
      supportsResume: d.supportsResume, observesToolInputs: d.observesToolInputs,
      headlessPermissionChannel: d.headlessPermissionChannel, ownerOnlyPrompts: d.ownerOnlyPrompts, trust: d.trust,
    }));
    res.json({ providers });
  });
  return registry;
}

const control = z.strictObject({ requestId: z.uuid() });
const response = ({ view, actions }: SwarmResult) => ({ swarm: view, actions });

export function registerSwarmRoutes(app: express.Express, { requireRole, swarms }: Auth & { swarms: SwarmRunService }) {
  const read = requireRole(["owner", "controller", "viewer"]);
  const write = requireRole(["owner"]);
  app.get("/api/swarms", read, (_req, res) => res.json({ swarms: swarms.list(), unreadable: swarms.unreadable() }));
  app.get("/api/swarms/:id", read, (req, res) => res.json(swarms.get(z.uuid().parse(req.params.id))));
  app.post("/api/swarms", write, async (req, res) => {
    res.status(201).json(response(await swarms.create(req.body)));
  });
  app.post("/api/swarms/:id/events", write, async (req, res) => {
    res.json(response(await swarms.step(z.uuid().parse(req.params.id), req.body)));
  });
  for (const action of ["pause", "resume", "stop"] as const) {
    app.post(`/api/swarms/:id/${action}`, write, async (req, res) => {
      const { requestId } = control.parse(req.body);
      res.json(response(await swarms[action](z.uuid().parse(req.params.id), requestId)));
    });
  }
}
