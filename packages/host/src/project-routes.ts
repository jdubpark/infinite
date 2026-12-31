import { realpathSync } from "node:fs";
import type express from "express";
import { z } from "zod";
import { runtimeSecurity } from "./deployment.js";
import { DESKTOP_LIMITS, type DesktopFiles, type DesktopResources } from "./desktop.js";
import type { GoalService } from "./goals.js";
import type { MirroredProjects } from "./mirrored-projects.js";
import type { PermissionDelegationService } from "./permission-delegation.js";
import { onboardingPermissions } from "./permission-onboarding.js";
import type { ProjectSourceService } from "./project-source.js";
import { addProjectRoute, ProjectSetup, type SetupJournal } from "./project-setup.js";
import { autonomyChangeSchema, repoEnrollmentRequestSchema, type RepoEnrollmentRequest, type RepoEnrollmentService } from "./repo-enrollment.js";
import type { ProjectSync } from "./project-sync.js";
import { TeamError } from "./team-workspace.js";
import type { TeamService } from "./teams.js";
import type { Config, Role } from "./types.js";
import type { AuthorityRuntime } from "./authority/runtime.js";

export function registerProjectRoutes(
  app: express.Express,
  deps: {
    config: Config;
    requireRole: (roles: Role[]) => express.RequestHandler;
    desktopResources: DesktopResources;
    desktopFiles: DesktopFiles;
    mirroredProjects?: MirroredProjects;
    enrollment: RepoEnrollmentService;
    projectSchema: z.ZodType<string>;
    id: z.ZodType<string>;
    projectConfigChanges: Set<string>;
    projectFileChanges: Set<string>;
    projectSync: ProjectSync;
    assertNoHandoff: (projectId: string) => void;
    teams: TeamService;
    goals: GoalService;
    projectRunning: (projectId: string, includeHandoff?: boolean) => Promise<boolean>;
    authority: AuthorityRuntime;
    permissionDelegation?: PermissionDelegationService;
    permissionsUnavailable: (res: express.Response) => unknown;
    bumpAuthority: (kind: "delegation" | "enrollment", scopeId: string) => void;
    setupJournal?: SetupJournal;
    projectSource: ProjectSourceService;
    changeProjectFiles: <T>(projectId: string, action: () => Promise<T>) => Promise<T>;
  },
): void {
  const {
    config, requireRole, desktopResources, desktopFiles, mirroredProjects, enrollment, projectSchema, id,
    projectConfigChanges, projectFileChanges, projectSync, assertNoHandoff, teams, goals, projectRunning,
    authority, permissionDelegation, permissionsUnavailable, bumpAuthority, setupJournal, projectSource, changeProjectFiles,
  } = deps;
  app.get("/api/machine/resources", async (_req, res) => res.json(await desktopResources.sample()));
  app.post("/api/projects/resolve", requireRole(["owner"]), (req, res) => {
    if (!mirroredProjects) return void res.status(403).json({ error: "Folder mirroring requires a single-tenant host" });
    const { path } = z.object({ path: z.string().max(4096) }).strict().parse(req.body);
    const project = mirroredProjects.resolve(path);
    enrollment.restore(project.id);
    res.json(project);
  });
  app.delete("/api/projects/:id/mirror", requireRole(["owner"]), async (req, res) => {
    if (!mirroredProjects || runtimeSecurity(config.deployment).tenancy !== "single-tenant")
      return void res.status(403).json({ error: "Folder mirroring requires a single-tenant host" });
    const projectId = projectSchema.parse(req.params.id);
    if (!mirroredProjects.isMirrored(projectId)) throw new TeamError(409, "project-not-mirrored", "Only mirrored projects can be forgotten.");
    if (projectConfigChanges.has(projectId)) throw new TeamError(409, "project-config-changing", "Repository setup is being updated. Retry after it finishes.");
    projectConfigChanges.add(projectId);
    try {
      if (projectSync.applying(projectId)) throw new TeamError(409, "sync-applying", "A workspace sync is being applied to this project. Retry after it finishes.");
      if (projectFileChanges.has(projectId)) throw new TeamError(409, "project-files-changing", "Project files are being changed. Retry after the transfer finishes.");
      assertNoHandoff(projectId);
      if (teams.list().some(team => team.projectId === projectId && !["ready-for-review", "merged", "no-change", "cancelled"].includes(team.status)))
        throw new TeamError(409, "project-team-active", "A team run for this project is still active. Finish or cancel it before forgetting the mirror.");
      if (goals.list().some(goal => goal.projectId === projectId && ["running", "needs-input", "paused"].includes(goal.status)))
        throw new TeamError(409, "project-goal-active", "A goal for this project is still active. Finish or cancel it before forgetting the mirror.");
      if (await projectRunning(projectId, true)) throw new TeamError(409, "session-running", "A session is running or starting in this project. Stop it before forgetting the mirror.");
      const forgotten = await authority.effectGate.withExclusiveBarrier([{ kind: "enrollment", scopeId: projectId }], {
        mutate: () => {
          const targetProject = config.projects.find(item => item.id === projectId);
          const resolvedPath = targetProject ? (() => { try { return realpathSync(targetProject.path); } catch { return targetProject.path; } })() : undefined;
          enrollment.beginRetire(projectId, resolvedPath);
          const removed = mirroredProjects.forget(projectId);
          enrollment.completeRetire(projectId);
          return removed;
        },
        teardown: () => { authority.coordinator.publishChangedHint([{ kind: "enrollment", scopeId: projectId }]); },
      });
      res.json(forgotten);
    } finally { projectConfigChanges.delete(projectId); }
  });
  app.get("/api/projects/:id/team", requireRole(["owner"]), (req, res) => {
    res.json(enrollment.get(projectSchema.parse(req.params.id)));
  });
  app.put("/api/projects/:id/team", requireRole(["owner"]), async (req, res) => {
    const body = repoEnrollmentRequestSchema.parse(req.body);
    const view = await enrollRepository(projectSchema.parse(req.params.id), body, String(res.locals.deviceId));
    return view ? res.json(view) : permissionsUnavailable(res);
  });
  const holdProject = (projectId: string) => {
    if (projectConfigChanges.has(projectId) || projectFileChanges.has(projectId))
      throw new TeamError(409, "project-busy", "Repository setup or files are being updated. Retry after the operation finishes.");
    projectConfigChanges.add(projectId);
    return () => { projectConfigChanges.delete(projectId); };
  };
  const enrollRepository = async (projectId: string, body: RepoEnrollmentRequest, deviceId: string, guard?: () => void) => {
    if (runtimeSecurity(config.deployment).tenancy !== "single-tenant")
      throw new TeamError(403, "single-tenant-required", "Repository enrollment requires a single-tenant host.");
    if (!guard && projectConfigChanges.has(projectId) || projectFileChanges.has(projectId))
      throw new TeamError(409, "project-busy", "Repository setup or files are being updated. Retry after the operation finishes.");
    if (body.permissionOptOut && !permissionDelegation) return undefined;
    const onboarding = onboardingPermissions(permissionDelegation, projectId, body, { deviceId }, () => bumpAuthority("delegation", projectId));
    const release = guard ? undefined : holdProject(projectId);
    try {
      const { view, first } = await enrollment.enroll(projectId, body, { beforeWrite: guard ? () => { guard(); onboarding.beforeWrite?.(); } : onboarding.beforeWrite });
      bumpAuthority("enrollment", projectId);
      const coverage = onboarding.after(first);
      return { ...view, permissionAgent: coverage };
    } finally { release?.(); }
  };
  app.post("/api/projects", requireRole(["owner"]), addProjectRoute(mirroredProjects && setupJournal
    ? new ProjectSetup({ config, journal: setupJournal, projects: mirroredProjects, source: projectSource, enrollment, enroll: enrollRepository, hold: holdProject }) : undefined));
  app.put("/api/projects/:id/autonomy", requireRole(["owner"]), async (req, res) => {
    const projectId = projectSchema.parse(req.params.id);
    const body = autonomyChangeSchema.parse(req.body);
    if (runtimeSecurity(config.deployment).tenancy !== "single-tenant")
      throw new TeamError(403, "single-tenant-required", "Repository enrollment requires a single-tenant host.");
    const out = await enrollment.setAutonomy(projectId, body);
    bumpAuthority("enrollment", projectId);
    res.json(out);
  });
  app.get("/api/projects/:id/files", async (req, res) => {
    res.json(await desktopFiles.list(projectSchema.parse(req.params.id), z.string().max(4096).default("").parse(req.query.path),
      z.coerce.number().int().min(1).max(200).default(100).parse(req.query.limit), z.string().max(512).optional().parse(req.query.cursor)));
  });
  app.get("/api/projects/:id/file", async (req, res) => {
    res.json(await desktopFiles.download(projectSchema.parse(req.params.id), z.string().min(1).max(4096).parse(req.query.path),
      z.coerce.number().int().min(0).max(DESKTOP_LIMITS.maxFileBytes).default(0).parse(req.query.offset),
      z.coerce.number().int().min(0).max(DESKTOP_LIMITS.chunkBytes).default(DESKTOP_LIMITS.chunkBytes).parse(req.query.length),
      z.string().regex(/^[a-f0-9]{64}$/).optional().parse(req.query.sha256)));
  });
  app.post("/api/projects/:id/uploads", requireRole(["owner"]), async (req, res) => {
    const body = z.object({ path: z.string().min(1).max(4096), size: z.number().int().min(0).max(DESKTOP_LIMITS.maxFileBytes),
      sha256: z.string().regex(/^[a-f0-9]{64}$/), expectedHash: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict().parse(req.body);
    res.json(await desktopFiles.begin(projectSchema.parse(req.params.id), String(res.locals.deviceId), body));
  });
  app.put("/api/projects/:id/uploads/:upload", requireRole(["owner"]), async (req, res) => {
    const body = z.object({ offset: z.number().int().min(0).max(DESKTOP_LIMITS.maxFileBytes), base64: z.string().max(DESKTOP_LIMITS.chunkBytes / 3 * 4) }).strict().parse(req.body);
    res.json(await desktopFiles.chunk(projectSchema.parse(req.params.id), String(res.locals.deviceId), id.parse(req.params.upload), body.offset, body.base64));
  });
  app.post("/api/projects/:id/uploads/:upload/commit", requireRole(["owner"]), async (req, res) => {
    const project = projectSchema.parse(req.params.id);
    res.json(await changeProjectFiles(project, () => desktopFiles.commit(project, String(res.locals.deviceId), id.parse(req.params.upload))));
  });
  app.delete("/api/projects/:id/uploads/:upload", requireRole(["owner"]), async (req, res) => {
    res.json(await desktopFiles.abort(projectSchema.parse(req.params.id), String(res.locals.deviceId), id.parse(req.params.upload)));
  });
  app.delete("/api/projects/:id/file", requireRole(["owner"]), async (req, res) => {
    const project = projectSchema.parse(req.params.id), path = z.string().min(1).max(4096).parse(req.query.path);
    const { expectedHash } = z.object({ expectedHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(req.body);
    res.json(await changeProjectFiles(project, () => desktopFiles.remove(project, path, expectedHash)));
  });
  app.post("/api/projects/:id/directories", requireRole(["owner"]), async (req, res) => {
    const project = projectSchema.parse(req.params.id), { path } = z.object({ path: z.string().min(1).max(4096) }).strict().parse(req.body);
    res.json(await changeProjectFiles(project, () => desktopFiles.directory(project, path)));
  });
}
