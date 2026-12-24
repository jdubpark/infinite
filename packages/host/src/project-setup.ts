import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RequestHandler } from "express";
import { z } from "zod";
import { homeRelativePath, type MirroredProjects } from "./mirrored-projects.js";
import type { ProjectSourceService, ProjectSourceStatus } from "./project-source.js";
import type { RepoEnrollmentRequest, RepoEnrollmentService, RepoEnrollmentView } from "./repo-enrollment.js";
import { detectedProjectConfig } from "./repo-init-config.js";
import { DEFAULT_PERMISSION_LIMIT, DEFAULT_PERMISSION_SCOPE, gitBranchSchema, githubRepositorySchema, teamDeliverySchema, teamPermissionsSchema } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Config, Project } from "./types.js";
import { unsealWith, writeSealed } from "./vault.js";

export const addProjectSchema = z.object({
  repository: githubRepositorySchema,
  baseBranch: gitBranchSchema.optional(),
  path: z.string().refine(value => homeRelativePath(value) && !value.toLowerCase().split("/").includes(".git")).optional(),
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

const journalSchema = z.array(z.string());

export class SetupJournal {
  private readonly file: string;
  private paths: string[];
  constructor(config: Config, private readonly key: Buffer, private readonly projects: MirroredProjects) {
    this.file = join(config.stateDir, "project-setup.sealed");
    this.paths = existsSync(this.file) ? unsealWith(key, "project-setup", readFileSync(this.file, "utf8"), raw => journalSchema.parse(raw)) : [];
  }
  recover(): void {
    for (const path of this.paths) {
      const project = this.projects.registeredAt(path);
      if (project && !(project.team && project.source && existsSync(join(project.path, ".git")))) this.projects.forget(project.id);
    }
    if (this.paths.length) this.save([]);
  }
  begin(path: string): void { this.save([...this.paths.filter(value => value !== path), path]); }
  end(path: string): void {
    if (!this.paths.includes(path)) return;
    try { this.save(this.paths.filter(value => value !== path)); } catch { return; }
  }
  private save(paths: string[]) {
    writeSealed(this.file, this.key, "project-setup", paths);
    this.paths = paths;
  }
}

type Dependencies = {
  config: Config;
  journal: SetupJournal;
  projects: MirroredProjects;
  source: ProjectSourceService;
  enrollment: RepoEnrollmentService;
  hold: (projectId: string) => () => void;
  enroll: (projectId: string, body: RepoEnrollmentRequest, deviceId: string, beforeWrite: () => void) => Promise<unknown>;
};

export class ProjectSetup {
  private readonly adding = new Map<string, Promise<AddedProject>>();
  private readonly last = new Map<string, Promise<unknown>>();
  constructor(private readonly host: Dependencies) {}

  async add(request: AddProjectRequest, deviceId: string, answerWithinMs = ANSWER_WITHIN_MS): Promise<AddProjectReply> {
    const key = request.repository.toLowerCase();
    const { baseBranch, path, delivery, linear } = request;
    const asked = JSON.stringify([baseBranch, path, delivery, linear?.teamId, linear?.projectId]);
    const job = `${key}\n${asked}`;
    let work = this.adding.get(job);
    if (!work) {
      const started = (this.last.get(key) ?? Promise.resolve()).then(() => this.run(request, deviceId));
      const settled = started.then(() => {}, () => {}).then(() => {
        this.adding.delete(job);
        if (this.last.get(key) === settled) this.last.delete(key);
      });
      this.adding.set(job, work = started);
      this.last.set(key, settled);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiting = new Promise<AddProjectReply>(resolve => {
      timer = setTimeout(() => resolve({ state: "adding", repository: request.repository }), answerWithinMs);
    });
    try { return await Promise.race([work, waiting]); }
    finally { clearTimeout(timer); }
  }

  private following(repository: string): Project | undefined {
    return this.host.config.projects.find(project => project.source?.mode === "github" && project.source.repository.toLowerCase() === repository.toLowerCase());
  }

  private answer(project: Project, created: boolean, request: AddProjectRequest): AddedProject {
    const { source, team } = project;
    if (source?.mode !== "github" || !team) throw new TeamError(409, "project-changed", "The project changed while it was being added. Try again.");
    if (!created && request.baseBranch && request.baseBranch !== source.baseBranch)
      throw new TeamError(409, "project-follows-other-branch", `${source.repository} is already added and follows ${source.baseBranch}.`);
    return { state: "ready", created, id: project.id, name: project.name, path: project.path, repository: source.repository, baseBranch: source.baseBranch, team, source: this.host.source.status(project.id) };
  }

  private async run(request: AddProjectRequest, deviceId: string): Promise<AddedProject> {
    const { projects, journal, source, enrollment, enroll, hold } = this.host;
    const known = this.following(request.repository);
    if (known?.team) {
      journal.end(known.name);
      return this.answer(known, false, request);
    }

    const path = request.path ?? request.repository;
    const fresh = !known && !projects.registeredAt(path);
    if (fresh) journal.begin(path);
    let project: Project | undefined = known;
    let revision: number | undefined, clone: string | undefined, release: (() => void) | undefined;
    try {
      project ??= projects.resolve(path);
      release = hold(project.id);
      enrollment.restore(project.id);
      const current = enrollment.get(project.id);
      revision = current.revision;
      if (!current.hostSetup.ready)
        throw new TeamError(409, "teams-not-configured", `Host team configuration is incomplete: ${current.hostSetup.missing.join(", ")}.`);
      const followed = project.source?.mode === "github" ? project.source : undefined;
      if (followed && followed.repository.toLowerCase() !== request.repository.toLowerCase())
        throw new TeamError(409, "project-path-in-use", `The host folder ${project.path} already follows ${followed.repository}.`);
      const { cloned, ...target } = await source.adopt(project.id, { repository: request.repository, baseBranch: request.baseBranch ?? followed?.baseBranch });
      clone = cloned;
      const only = () => {
        const other = this.following(request.repository);
        if (other && other !== project) throw new TeamError(409, "project-changed", `${request.repository} was added as ${other.id} meanwhile. Try again.`);
      };
      const team = project.team ?? {
        ...detectedProjectConfig(project.path),
        handoff: "auto" as const,
        permissions: teamPermissionsSchema.parse({ mode: "coordinator", scope: DEFAULT_PERMISSION_SCOPE, maxDecisions: DEFAULT_PERMISSION_LIMIT }),
      };
      const saved = team.delivery;
      const delivery = request.delivery && request.delivery !== "review" ? teamDeliverySchema.parse({ mode: request.delivery, ...target })
        : request.delivery ? undefined
          : saved && saved.repository.toLowerCase() === target.repository.toLowerCase() ? { ...saved, baseBranch: target.baseBranch } : saved;
      const { delivery: _previous, ...rest } = team;
      await enroll(project.id, {
        requestId: randomUUID(),
        revision: current.revision,
        team: { ...rest, ...(delivery ? { delivery } : {}) },
        source: { mode: "github", ...target },
        ...(request.linear && !project.linear ? { linear: request.linear } : {}),
      }, deviceId, only);
    } catch (error) {
      if (fresh) {
        const left = projects.registeredAt(path);
        if (left && (revision === undefined || enrollment.get(left.id).revision === revision)) {
          if (clone) await source.discardClone(left.id, clone).catch(() => {});
          projects.forget(left.id);
        }
        journal.end(path);
      }
      throw error;
    } finally { release?.(); }
    if (fresh) journal.end(path);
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
