import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { homeRelativePath, type MirroredProjects } from "./mirrored-projects.js";
import type { ProjectSourceService, ProjectSourceStatus } from "./project-source.js";
import type { RepoEnrollmentRequest, RepoEnrollmentService, RepoEnrollmentView } from "./repo-enrollment.js";
import { detectedProjectConfig } from "./repo-init-config.js";
import { DEFAULT_PERMISSION_LIMIT, DEFAULT_PERMISSION_SCOPE, gitBranchSchema, githubRepositorySchema, teamDeliverySchema, teamPermissionsSchema } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Config, Project } from "./types.js";

export const addProjectSchema = z.object({
  repository: githubRepositorySchema,
  baseBranch: gitBranchSchema.optional(),
  path: z.string().refine(homeRelativePath).optional(),
  delivery: z.enum(["review", "pr", "merge"]).optional(),
  linear: z.object({ teamId: z.uuid(), projectId: z.uuid().optional() }).strict().optional(),
}).strict();
export type AddProjectRequest = z.infer<typeof addProjectSchema>;
export type AddedProject = {
  state: "ready"; created: boolean; id: string; name: string; path: string;
  repository: string; baseBranch: string; team: RepoEnrollmentView["team"]; source: ProjectSourceStatus;
};
export type AddProjectReply = AddedProject | { state: "adding"; repository: string };

const ANSWER_WITHIN_MS = 20_000;

type Dependencies = {
  config: Config;
  projects: MirroredProjects;
  source: ProjectSourceService;
  enrollment: RepoEnrollmentService;
  enroll: (projectId: string, body: RepoEnrollmentRequest, deviceId: string) => Promise<unknown>;
};

export class ProjectSetup {
  private readonly adding = new Map<string, Promise<AddedProject>>();
  constructor(private readonly host: Dependencies) {}

  async add(request: AddProjectRequest, deviceId: string, answerWithinMs = ANSWER_WITHIN_MS): Promise<AddProjectReply> {
    const key = request.repository.toLowerCase();
    let work = this.adding.get(key);
    if (!work) {
      work = this.run(request, deviceId).finally(() => this.adding.delete(key));
      work.catch(() => {});
      this.adding.set(key, work);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiting = new Promise<AddProjectReply>(resolve => {
      timer = setTimeout(() => resolve({ state: "adding", repository: request.repository }), answerWithinMs);
    });
    try { return await Promise.race([work, waiting]); }
    finally { clearTimeout(timer); }
  }

  private following(repository: string): Project | undefined {
    return this.host.config.projects.find(project => project.team && project.source?.mode === "github" && project.source.repository.toLowerCase() === repository.toLowerCase());
  }

  private answer(project: Project, created: boolean, request: AddProjectRequest): AddedProject {
    const { source, team } = project;
    if (source?.mode !== "github" || !team) throw new TeamError(409, "project-changed", "The project changed while it was being added. Try again.");
    if (!created && request.baseBranch && request.baseBranch !== source.baseBranch)
      throw new TeamError(409, "project-follows-other-branch", `${source.repository} is already added and follows ${source.baseBranch}.`);
    return { state: "ready", created, id: project.id, name: project.name, path: project.path, repository: source.repository, baseBranch: source.baseBranch, team, source: this.host.source.status(project.id) };
  }

  private async run(request: AddProjectRequest, deviceId: string): Promise<AddedProject> {
    const { config, projects, source, enrollment, enroll } = this.host;
    const known = this.following(request.repository);
    if (known) return this.answer(known, false, request);

    const before = config.projects.length;
    const project = projects.resolve(request.path ?? request.repository);
    const registered = config.projects.length > before;
    try {
      enrollment.restore(project.id);
      const current = enrollment.get(project.id);
      if (!current.hostSetup.ready)
        throw new TeamError(409, "teams-not-configured", `Host team configuration is incomplete: ${current.hostSetup.missing.join(", ")}.`);
      if (project.source?.mode === "github" && project.team) {
        if (this.following(request.repository) === project) return this.answer(project, false, request);
        throw new TeamError(409, "project-path-in-use", `The host folder ${project.path} already follows ${project.source.repository}.`);
      }
      const followed = await source.adopt(project.id, request);
      const team = project.team ?? {
        ...detectedProjectConfig(project.path),
        handoff: "auto" as const,
        permissions: teamPermissionsSchema.parse({ mode: "coordinator", scope: DEFAULT_PERMISSION_SCOPE, maxDecisions: DEFAULT_PERMISSION_LIMIT }),
      };
      const delivery = request.delivery && request.delivery !== "review" ? teamDeliverySchema.parse({ mode: request.delivery, ...followed }) : undefined;
      await enroll(project.id, {
        requestId: randomUUID(),
        revision: current.revision,
        team: { ...team, ...(delivery ? { delivery } : {}) },
        source: { mode: "github", ...followed },
        ...(request.linear && !project.linear ? { linear: request.linear } : {}),
      }, deviceId);
    } catch (error) {
      if (registered && projects.isMirrored(project.id)) projects.forget(project.id);
      throw error;
    }
    await source.refresh(project.id).catch(() => {});
    return this.answer(project, true, request);
  }
}

export function addProjectRoute(setup: ProjectSetup | undefined): RequestHandler {
  return async (req, res) => {
    if (!setup) throw new TeamError(403, "single-tenant-required", "Adding a project requires a single-tenant host.");
    const reply = await setup.add(addProjectSchema.parse(req.body), String(res.locals.deviceId));
    res.status(reply.state === "adding" ? 202 : 200).json(reply);
  };
}
