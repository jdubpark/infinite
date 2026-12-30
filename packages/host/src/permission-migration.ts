import express from "express";
import { z } from "zod";
import type { PermissionDelegationService } from "./permission-delegation.js";
import {
  permissionDelegationActorSchema,
  permissionDelegationDirectionSchema,
  type PermissionDelegationActor,
  type WorkspaceDelegationView,
} from "./permission-delegation-types.js";
import { TeamError } from "./team-workspace.js";
import type { Config } from "./types.js";

type MigrationConfig = Pick<Config, "projects" | "permissionAgent">;
type Delegation = Pick<PermissionDelegationService, "statusFor" | "delegateBatch">;

export interface LegacyPermissionAuditEntry {
  projectId: string;
  projectName: string;
  legacyMaxDecisions: number;
  capRemovedOnMigration: true;
  workspaceId?: string;
  workspaceName?: string;
  covered: boolean;
  optedOut: boolean;
  status: "migrated" | "opted-out" | "ready-to-migrate" | "agent-not-ready" | "unavailable";
}

function auditProjects(config: MigrationConfig, workspaces: WorkspaceDelegationView[], permissionAgentReady: boolean) {
  const memberships = new Map(workspaces.flatMap(workspace => workspace.projects.map(project =>
    [project.projectId, { workspaceId: workspace.workspaceId, workspaceName: workspace.name,
      covered: project.state === "covered", optedOut: project.state === "opt-out" }] as const)));
  const projects: LegacyPermissionAuditEntry[] = [];
  for (const project of config.projects) {
    if (project.team?.permissions === undefined) continue;
    const membership = memberships.get(project.id);
    projects.push({
      projectId: project.id,
      projectName: project.name,
      legacyMaxDecisions: project.team.permissions.maxDecisions,
      capRemovedOnMigration: true,
      ...(membership ?? { covered: false, optedOut: false }),
      status: !membership ? "unavailable" : membership.covered ? "migrated" : membership.optedOut ? "opted-out"
        : permissionAgentReady ? "ready-to-migrate" : "agent-not-ready",
    });
  }
  const totalLegacyProjects = projects.length;
  const migratedCount = projects.filter(project => project.covered).length;
  const optedOutCount = projects.filter(project => project.optedOut).length;
  const readyToMigrateCount = projects.filter(project => project.status === "ready-to-migrate").length;
  return {
    retired: config.permissionAgent?.retireLegacyCoordinator === true,
    permissionAgentReady,
    totalLegacyProjects,
    migratedCount,
    readyToMigrateCount,
    optedOutCount,
    blockedCount: totalLegacyProjects - migratedCount - optedOutCount - readyToMigrateCount,
    readyForCutover: permissionAgentReady && totalLegacyProjects === migratedCount + optedOutCount,
    projects,
  };
}

export function auditLegacyPermissionDelegations(input: {
  config: MigrationConfig;
  delegation: Pick<PermissionDelegationService, "statusFor"> | undefined;
  permissionAgentReady: boolean;
}) {
  return auditProjects(input.config, input.delegation?.statusFor("owner").workspaces ?? [], input.permissionAgentReady);
}

function workspaceDirection(scopes: Map<string, string>) {
  const directions = new Set(scopes.values());
  if (!directions.size) return undefined;
  const text = directions.size === 1 ? [...directions][0]
    : [...scopes].map(([id, scope]) => `Project ${id}\n${scope}`).join("\n\n");
  const direction = permissionDelegationDirectionSchema.safeParse(text);
  if (!direction.success)
    throw new TeamError(409, "permission-delegation-direction-conflict", "The legacy scopes exceed the workspace direction limit. Set the workspace direction explicitly.");
  return direction.data;
}

type MigrationInput = {
  config: MigrationConfig;
  delegation: Delegation;
  permissionAgentReady: boolean;
  actor: PermissionDelegationActor;
  requestId: string;
  projectIds?: readonly string[];
  replaceOptOuts?: boolean;
};

type MigrationReceipt = {
  migratedWorkspaceIds: string[];
  migratedProjectIds: string[];
  alreadyCoveredIds: string[];
  skippedOptOutIds: string[];
};

function prepareMigration(input: MigrationInput, selected: Set<string> | undefined, workspaces: WorkspaceDelegationView[]) {
  const { config, permissionAgentReady } = input;
  if (!permissionAgentReady)
    throw new TeamError(409, "permission-agent-not-ready", "The workspace permission agent must be ready before migration.");
  const configured = new Map(config.projects.map(project => [project.id, project]));
  for (const id of selected ?? []) {
    if (!configured.has(id)) throw new TeamError(404, "unknown-project", "The selected project is not configured on this host.");
  }

  const before = auditProjects(config, workspaces, permissionAgentReady);
  const targets = before.projects.filter(project => !selected || selected.has(project.projectId));
  const eligible = new Set(targets.filter(project => project.status === "ready-to-migrate" ||
    project.optedOut && input.replaceOptOuts === true).map(project => project.projectId));
  const migrating = new Set<string>();
  const requests: { workspaceId: string; direction?: string }[] = [];
  for (const workspace of workspaces) {
    const { workspaceId, projects } = workspace;
    if (!projects.length || projects.some(project => !eligible.has(project.projectId))) continue;
    const scopes = new Map<string, string>();
    for (const { projectId } of projects) {
      const scope = configured.get(projectId)?.team?.permissions?.scope?.trim();
      if (scope) scopes.set(projectId, scope);
      migrating.add(projectId);
    }
    requests.push({ workspaceId, direction: workspaceDirection(scopes) });
  }
  const migrated = targets.filter(project => migrating.has(project.projectId));
  return {
    workspaces: requests,
    metadata: {
      migratedWorkspaceIds: [...new Set(migrated.flatMap(project => project.workspaceId ?? []))],
      migratedProjectIds: migrated.map(project => project.projectId),
      alreadyCoveredIds: targets.filter(project => project.covered).map(project => project.projectId),
      skippedOptOutIds: targets.filter(project => project.optedOut && !migrating.has(project.projectId)).map(project => project.projectId),
    },
  };
}

export function migrateLegacyPermissionDelegations(input: MigrationInput) {
  const { requestId, delegation } = input;
  const actor = permissionDelegationActorSchema.parse(input.actor);
  const selected = input.projectIds ? new Set(input.projectIds) : undefined;
  const fingerprint = JSON.stringify([actor.deviceId, selected ? [...selected].sort() : null, input.replaceOptOuts === true]);
  const { metadata } = delegation.delegateBatch<MigrationReceipt>({
    requestId, fingerprint, prepare: workspaces => prepareMigration(input, selected, workspaces),
  }, actor);
  return { requestId, ...metadata, audit: auditLegacyPermissionDelegations(input) };
}

const migrationBody = z.strictObject({
  requestId: z.uuid(),
  projectIds: z.array(z.string().min(1).max(80)).max(128).optional(),
  replaceOptOuts: z.boolean().optional(),
});

export function registerPermissionMigrationRoutes(app: express.Express, deps: {
  requireRole: (roles: ("owner" | "controller" | "viewer")[]) => express.RequestHandler;
  config: MigrationConfig;
  delegation: Delegation | undefined;
  permissionAgentReady: () => boolean;
}) {
  const path = "/api/permissions/legacy-migration";
  app.get(path, deps.requireRole(["owner"]), (_req, res) => {
    return res.json(auditLegacyPermissionDelegations({
      config: deps.config, delegation: deps.delegation, permissionAgentReady: deps.permissionAgentReady(),
    }));
  });
  app.post(path, deps.requireRole(["owner"]), express.json(), (req, res) => {
    const parsed = migrationBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid request" });
    if (!deps.delegation) return res.status(503).json({ error: "Permission delegation is unavailable on this host." });
    return res.json(migrateLegacyPermissionDelegations({
      ...parsed.data, config: deps.config, delegation: deps.delegation, permissionAgentReady: deps.permissionAgentReady(),
      actor: { deviceId: res.locals.deviceId },
    }));
  });
}
