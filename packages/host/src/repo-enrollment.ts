import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { validateLinearConfig } from "./config.js";
import { missingTeamExecutionIdentity, type Config, type Project } from "./types.js";
import { projectSourceSchema, teamProjectSchema, type ProjectSource, type TeamCommand } from "./team-types.js";
import { TeamError, teamCommand } from "./team-workspace.js";
import { unsealWith, writeSealed } from "./vault.js";
import { homeRelativePath } from "./mirrored-projects.js";
import { autonomyReady, evaluatorOverlaps, type NotReady } from "./evaluator-profiles.js";
import { autonomyModeSchema, autonomyOf, enrollmentAutonomy, type AutonomyMode, type AutonomySource } from "./autonomy.js";
import { ACCOUNT_ID_REGEX } from "./wave-p0-types.js";

const enrollmentTeamSchema = teamProjectSchema;
const enrollmentLinearSchema = z.object({ teamId: z.uuid(), projectId: z.uuid().optional() }).strict();
export const repoEnrollmentRequestSchema = z.object({
  requestId: z.uuid(),
  revision: z.number().int().min(0),
  team: enrollmentTeamSchema,
  linear: z.union([enrollmentLinearSchema, z.null()]).optional(),
  teamwork: z.union([z.string().refine(homeRelativePath), z.null()]).optional(),
  source: projectSourceSchema.optional(),
  autonomy: autonomyModeSchema.optional(),
  authorizedAccounts: z.union([z.array(z.string().regex(ACCOUNT_ID_REGEX)).max(64), z.null()]).optional(),
  permissionOptOut: z.literal(true).optional(),
}).strict().refine(request => !(request.permissionOptOut && request.team.permissions), {
  path: ["permissionOptOut"], message: "An opt-out cannot carry a permission policy.",
});
export type RepoEnrollmentRequest = z.infer<typeof repoEnrollmentRequestSchema>;
export type RepoEnrollmentHooks = { beforeWrite?: () => void };

export const autonomyChangeSchema = z.object({ requestId: z.uuid(), revision: z.number().int().min(1), mode: autonomyModeSchema }).strict();
export type AutonomyChange = z.infer<typeof autonomyChangeSchema>;

export interface RepoEnrollmentView {
  id: string;
  name: string;
  path: string;
  team?: z.infer<typeof enrollmentTeamSchema>;
  linear?: z.infer<typeof enrollmentLinearSchema>;
  teamwork?: string | null;
  source?: ProjectSource;
  authorizedAccounts?: string[];
  revision: number;
  execution: "cloud" | "local";
  hostSetup: { ready: boolean; missing: string[] };
  autonomy: AutonomyMode;
  autonomySource: AutonomySource;
  autonomyReady: boolean; autonomyReason?: NotReady;
  evaluatorOverlaps: string[];
}

interface StoredEnrollment {
  path: string;
  team: z.infer<typeof enrollmentTeamSchema>;
  linear?: z.infer<typeof enrollmentLinearSchema> | null;
  teamwork?: string | null;
  source?: ProjectSource;
  autonomy?: AutonomyMode;
  authorizedAccounts?: string[] | null;
  revision: number;
}
interface Receipt { fingerprint: string; projectId: string; path: string; response: RepoEnrollmentView; created?: true }
interface EnrollmentStore { version: 1; projects: Record<string, StoredEnrollment>; requests: Record<string, Receipt> }
interface Options { isBusy?: (projectId: string) => boolean | Promise<boolean> }

const emptyStore = (): EnrollmentStore => ({ version: 1, projects: {}, requests: {} });
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isSafeKey = (key: string) => key !== "__proto__" && key !== "constructor" && key !== "prototype" && !(key in Object.prototype);

function parseEnrollmentStore(value: unknown): EnrollmentStore {
  if (!isPlainRecord(value) || value.version !== 1 || !isPlainRecord(value.projects) || !isPlainRecord(value.requests)) {
    throw new Error("Unsupported repository enrollment store");
  }
  const projects: Record<string, StoredEnrollment> = {};
  for (const [id, entry] of Object.entries(value.projects)) {
    if (!isSafeKey(id)) throw new Error("Unsupported repository enrollment store");
    if (
      !isPlainRecord(entry)
      || typeof entry.path !== "string"
      || !isPlainRecord(entry.team)
      || typeof entry.revision !== "number"
      || !Number.isInteger(entry.revision)
      || entry.revision < 0
      || (entry.linear !== undefined && entry.linear !== null && (!isPlainRecord(entry.linear) || typeof entry.linear.teamId !== "string" || (entry.linear.projectId !== undefined && typeof entry.linear.projectId !== "string")))
      || (entry.source !== undefined && !isPlainRecord(entry.source))
      || (entry.authorizedAccounts !== undefined && entry.authorizedAccounts !== null && (!Array.isArray(entry.authorizedAccounts) || entry.authorizedAccounts.some(item => typeof item !== "string")))
    ) {
      throw new Error("Unsupported repository enrollment store");
    }
    const stored: StoredEnrollment = {
      path: entry.path,
      team: entry.team as StoredEnrollment["team"],
      revision: entry.revision,
    };
    if (Object.hasOwn(entry, "linear")) stored.linear = entry.linear as StoredEnrollment["linear"];
    if (Object.hasOwn(entry, "teamwork")) stored.teamwork = entry.teamwork as StoredEnrollment["teamwork"];
    if (Object.hasOwn(entry, "source")) stored.source = entry.source as StoredEnrollment["source"];
    if (Object.hasOwn(entry, "autonomy")) stored.autonomy = entry.autonomy as StoredEnrollment["autonomy"];
    if (Object.hasOwn(entry, "authorizedAccounts")) stored.authorizedAccounts = entry.authorizedAccounts as StoredEnrollment["authorizedAccounts"];
    projects[id] = stored;
  }
  const requests: Record<string, Receipt> = {};
  for (const [requestId, receipt] of Object.entries(value.requests)) {
    if (!isSafeKey(requestId)) throw new Error("Unsupported repository enrollment store");
    if (
      !isPlainRecord(receipt)
      || typeof receipt.fingerprint !== "string"
      || typeof receipt.projectId !== "string"
      || typeof receipt.path !== "string"
      || !isPlainRecord(receipt.response)
      || (receipt.created !== undefined && receipt.created !== true)
    ) {
      throw new Error("Unsupported repository enrollment store");
    }
    const storedReceipt: Receipt = {
      fingerprint: receipt.fingerprint,
      projectId: receipt.projectId,
      path: receipt.path,
      response: receipt.response as unknown as RepoEnrollmentView,
    };
    if (receipt.created === true) storedReceipt.created = true;
    requests[requestId] = storedReceipt;
  }
  return { version: 1, projects, requests };
}
const canonicalPath = (path: string) => realpathSync(resolve(path));
const fingerprint = (value: RepoEnrollmentRequest) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function assertTeamworkPath(config: Config, path: string) {
  const home = canonicalMissing(resolve(config.sync?.homeDir ?? homedir()));
  const target = resolve(path);
  if (target === home || !target.startsWith(home.endsWith(sep) ? home : `${home}${sep}`))
    throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder must be below the sync home directory.");
  let current = home;
  for (const part of relative(home, target).split(sep)) {
    current = join(current, part);
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) throw new TeamError(409, "teamwork-path-symlink", "The teamwork folder cannot contain a symbolic link.");
      if (!info.isDirectory()) throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder path contains a non-directory component.");
    } catch (error) {
      if (error instanceof TeamError || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const comparable = (value: string) => { try { return canonicalMissing(resolve(value)); } catch { return resolve(value); } };
  const conflicts = [...config.projects.map(project => project.path), config.stateDir, config.runDir, config.socketDir, config.keyFile,
    config.teams?.workspaceDir, config.linear?.apiKeyFile, config.push?.accessTokenFile,
    config.remote?.relay?.tokenFile, config.summaries?.apiKeyFile, config.jev?.apiKeyFile].filter((value): value is string => Boolean(value));
  const overlaps = (left: string, right: string) => {
    const rel = relative(left, right);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  if (conflicts.some(value => { const other = comparable(value); return overlaps(target, other) || overlaps(other, target); }))
    throw new TeamError(409, "teamwork-path-conflict", "The teamwork folder overlaps a project or protected host path.");
}

function canonicalMissing(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(canonicalMissing(dirname(path)), basename(path));
  }
}

export class RepoEnrollmentService {
  private readonly file: string;
  private store: EnrollmentStore;
  private readonly projectLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly config: Config, private readonly key: Buffer, private readonly options: Options = {}) {
    this.file = join(config.stateDir, "repo-enrollments.sealed");
    this.store = existsSync(this.file) ? unsealWith(key, "repo-enrollments", readFileSync(this.file, "utf8"), parseEnrollmentStore) : emptyStore();
    this.applyOverlays();
  }

  get(projectId: string): RepoEnrollmentView {
    const project = this.project(projectId);
    const saved = this.store.projects[projectId];
    this.assertPathBinding(project, saved);
    this.assertProjectPathAllowed(this.projectPath(project));
    return this.view(project, saved?.revision ?? 0, saved);
  }

  async put(projectId: string, input: RepoEnrollmentRequest): Promise<RepoEnrollmentView> {
    return (await this.enroll(projectId, input)).view;
  }

  async enroll(projectId: string, input: RepoEnrollmentRequest, hooks: RepoEnrollmentHooks = {}): Promise<{ view: RepoEnrollmentView; first: boolean }> {
    return this.serialized(projectId, () => this.putLocked(projectId, input, hooks));
  }

  async setAutonomy(projectId: string, input: AutonomyChange): Promise<RepoEnrollmentView> {
    return this.serialized(projectId, () => this.setAutonomyLocked(projectId, input));
  }

  private serialized<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.projectLocks.get(projectId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const settled = next.catch(() => {});
    this.projectLocks.set(projectId, settled);
    void settled.finally(() => {
      if (this.projectLocks.get(projectId) === settled) this.projectLocks.delete(projectId);
    });
    return next;
  }

  private persistUpdate(projectId: string, entry: StoredEnrollment, requestId: string, receipt: Receipt, beforeWrite?: () => void): void {
    const prior = this.store.requests[requestId];
    if (prior) {
      if (prior.fingerprint !== receipt.fingerprint || prior.projectId !== projectId)
        throw new TeamError(409, "request-conflict", "This request ID belongs to a different repository enrollment request.");
    }
    const next: EnrollmentStore = {
      version: 1,
      projects: { ...this.store.projects, [projectId]: entry },
      requests: { ...this.store.requests, [requestId]: receipt },
    };
    beforeWrite?.();
    writeSealed(this.file, this.key, "repo-enrollments", next);
    this.store = next;
  }

  private async setAutonomyLocked(projectId: string, input: AutonomyChange): Promise<RepoEnrollmentView> {
    const change = autonomyChangeSchema.parse(input);
    const project = this.project(projectId);
    const path = this.projectPath(project);
    const requestFingerprint = createHash("sha256").update(JSON.stringify({ action: "autonomy", ...change })).digest("hex");
    const prior = this.store.requests[change.requestId];
    if (prior) {
      if (prior.fingerprint !== requestFingerprint || prior.projectId !== projectId)
        throw new TeamError(409, "request-conflict", "This request ID belongs to a different repository enrollment request.");
      if (prior.path !== path) throw this.pathMismatch();
      return structuredClone(prior.response);
    }

    const current = this.store.projects[projectId];
    if (!current) throw new TeamError(409, "autonomy-requires-enrollment", "Only a repository enrolled with infinite repo init has an autonomy mode. Other projects stay supervised.");
    this.assertPathBinding(project, current);
    if (project.autonomy === undefined) throw new TeamError(409, "autonomy-requires-enrollment", "Only a repository enrolled with infinite repo init has an autonomy mode. Other projects stay supervised.");
    if (change.revision !== current.revision) throw new TeamError(409, "stale-enrollment-revision", "The repository enrollment changed. Refresh it before saving.");

    const entry: StoredEnrollment = { ...current, autonomy: change.mode, revision: current.revision + 1 };
    const applied = enrollmentAutonomy(entry, this.config).mode;
    const response = this.view({ ...project, autonomy: applied }, entry.revision, entry);
    this.persistUpdate(projectId, entry, change.requestId, { fingerprint: requestFingerprint, projectId, path, response });
    project.autonomy = applied;
    return structuredClone(response);
  }

  private async putLocked(projectId: string, input: RepoEnrollmentRequest, hooks: RepoEnrollmentHooks): Promise<{ view: RepoEnrollmentView; first: boolean }> {
    const request = repoEnrollmentRequestSchema.parse(input);
    const project = this.project(projectId);
    const path = this.projectPath(project);
    const requestFingerprint = fingerprint(request);
    const prior = this.store.requests[request.requestId];
    if (prior) {
      if (prior.fingerprint !== requestFingerprint || prior.projectId !== projectId)
        throw new TeamError(409, "request-conflict", "This request ID belongs to a different repository enrollment request.");
      if (prior.path !== path) throw this.pathMismatch();
      return { view: structuredClone(prior.response), first: prior.created === true };
    }

    const current = this.store.projects[projectId];
    this.assertPathBinding(project, current);
    const revision = current?.revision ?? 0;
    if (request.revision !== revision) throw new TeamError(409, "stale-enrollment-revision", "The repository enrollment changed. Refresh it before saving.");
    if (!this.config.teams) throw new TeamError(409, "teams-not-configured", "Configure the host team workspace before enrolling a repository.");
    if (missingTeamExecutionIdentity(this.config))
      throw new TeamError(409, "team-execution-identity-required", "Configure a team command prefix for the provider execution identity before enrolling this repository.");
    if (await this.options.isBusy?.(projectId)) throw new TeamError(409, "project-busy", "Repository enrollment cannot change while a team run or project synchronization is active.");

    this.assertProjectPathAllowed(path);
    const teamworkPath = request.teamwork === undefined ? (current?.teamwork ? this.teamworkPath(current.teamwork) : project.teamworkDir) : request.teamwork === null ? undefined : this.teamworkPath(request.teamwork);
    this.assertTeamworkPathAllowed(teamworkPath);
    const commit = await this.assertCleanGitRoot(project.path, this.config.teams?.commandPrefix);
    if (!commit) throw new TeamError(409, "project-git-head-required", "Commit the repository before enrolling it for team work.");

    const nextRevision = revision + 1;
    const inheritedLinear = current && Object.hasOwn(current, "linear") ? current.linear : project.linear ?? null;
    const entry: StoredEnrollment = {
      path,
      team: structuredClone(request.team),
      linear: request.linear === undefined ? inheritedLinear : request.linear,
      ...(request.teamwork !== undefined ? { teamwork: request.teamwork === null ? null : this.relativeTeamworkPath(teamworkPath!) } : current?.teamwork !== undefined ? { teamwork: current.teamwork } : project.teamworkDir ? { teamwork: this.relativeTeamworkPath(teamworkPath!) } : {}),
      ...(request.source ? { source: structuredClone(request.source) } : current?.source ? { source: current.source } : {}),
      ...(request.autonomy !== undefined ? { autonomy: request.autonomy } : current?.autonomy !== undefined ? { autonomy: current.autonomy } : {}),
      ...(request.authorizedAccounts !== undefined ? { authorizedAccounts: request.authorizedAccounts === null ? null : [...request.authorizedAccounts] } : current?.authorizedAccounts !== undefined ? { authorizedAccounts: current.authorizedAccounts } : {}),
      revision: nextRevision,
    };
    const applied = enrollmentAutonomy(entry, this.config).mode;
    const prospective: Config = { ...this.config, projects: this.config.projects.map(item => item.id === projectId ? { ...item, team: entry.team, ...(entry.teamwork ? { teamworkDir: teamworkPath } : {}), ...(entry.linear === null ? { linear: undefined } : entry.linear ? { linear: entry.linear } : {}) } : item) };
    try { validateLinearConfig(prospective); }
    catch { throw new TeamError(409, "linear-configuration-invalid", "The requested Linear mapping conflicts with the host credential or protected workspace paths."); }
    if (await this.options.isBusy?.(projectId)) throw new TeamError(409, "project-busy", "Repository enrollment cannot change while a team run or project synchronization is active.");
    if (this.projectPath(project) !== path || await this.assertCleanGitRoot(project.path, this.config.teams.commandPrefix) !== commit)
      throw new TeamError(409, "project-changed", "The repository changed during enrollment validation. Refresh it before saving.");

    const responseProject: Project = { ...project, team: entry.team as Project["team"] };
    if (entry.source) responseProject.source = entry.source; else delete responseProject.source;
    responseProject.autonomy = applied;
    if (entry.teamwork) responseProject.teamworkDir = teamworkPath;
    else delete responseProject.teamworkDir;
    if (entry.linear) responseProject.linear = entry.linear;
    else delete responseProject.linear;
    if (entry.authorizedAccounts === null) delete responseProject.authorizedAccounts;
    else if (entry.authorizedAccounts) responseProject.authorizedAccounts = [...entry.authorizedAccounts];
    const response = this.view(responseProject, nextRevision, entry);
    this.persistUpdate(
      projectId,
      entry,
      request.requestId,
      { fingerprint: requestFingerprint, projectId, path, response, ...(nextRevision === 1 ? { created: true as const } : {}) },
      hooks.beforeWrite,
    );
    Object.assign(project, { team: entry.team });
    if (entry.source) project.source = entry.source; else delete project.source;
    project.autonomy = applied;
    if (entry.teamwork) project.teamworkDir = teamworkPath;
    else delete project.teamworkDir;
    if (entry.linear === null) delete project.linear;
    else if (entry.linear) project.linear = entry.linear;
    if (entry.authorizedAccounts === null) delete project.authorizedAccounts;
    else if (entry.authorizedAccounts) project.authorizedAccounts = [...entry.authorizedAccounts];
    return { view: structuredClone(response), first: nextRevision === 1 };
  }

  private project(projectId: string): Project {
    const project = this.config.projects.find(item => item.id === projectId);
    if (!project) throw new TeamError(404, "unknown-project", "The selected project is not configured or mirrored on this host.");
    return project;
  }

  private projectPath(project: Project): string {
    try { return canonicalPath(project.path); }
    catch { throw this.pathMismatch(); }
  }

  private assertPathBinding(project: Project, saved?: StoredEnrollment) {
    if (saved && saved.path !== this.projectPath(project)) throw this.pathMismatch();
  }

  private pathMismatch() { return new TeamError(409, "project-path-mismatch", "The configured repository path no longer matches its saved enrollment."); }

  private syncHome() { return canonicalMissing(resolve(this.config.sync?.homeDir ?? homedir())); }

  private teamworkPath(path: string): string {
    if (!homeRelativePath(path)) throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder must be a valid home-relative path.");
    const home = this.syncHome();
    const target = resolve(home, ...path.split("/"));
    if (target === home || !target.startsWith(home.endsWith(sep) ? home : `${home}${sep}`))
      throw new TeamError(409, "teamwork-path-invalid", "The teamwork folder must be below the sync home directory.");
    return target;
  }

  private relativeTeamworkPath(path: string) { return relative(this.syncHome(), path).split(sep).join("/"); }

  private assertTeamworkPathAllowed(path?: string) {
    if (!path) return;
    assertTeamworkPath(this.config, path);
  }

  private assertProjectPathAllowed(path: string) {
    const protectedPaths = [
      this.config.stateDir, this.config.runDir, this.config.socketDir, this.config.keyFile, this.config.teams?.workspaceDir,
      this.config.linear?.apiKeyFile, this.config.push?.accessTokenFile, this.config.remote?.relay?.tokenFile,
      this.config.summaries?.apiKeyFile,
      this.config.jev?.apiKeyFile,
    ].filter((value): value is string => Boolean(value));
    const overlaps = (left: string, right: string) => {
      const rel = relative(left, right);
      return rel === "" || (rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel));
    };
    for (const protectedPath of protectedPaths) {
      let protectedRoot: string;
      try { protectedRoot = realpathSync(resolve(protectedPath)); }
      catch { protectedRoot = resolve(protectedPath); }
      if (overlaps(path, protectedRoot) || overlaps(protectedRoot, path))
        throw new TeamError(409, "protected-project-path", "The repository overlaps host runtime, team workspace, or credential storage.");
    }
  }

  private view(project: Project, revision: number, saved?: StoredEnrollment): RepoEnrollmentView {
    const missing: string[] = [];
    if (!this.config.teams?.workspaceDir) missing.push("teams.workspaceDir");
    if (missingTeamExecutionIdentity(this.config))
      missing.push("teams.commandPrefix");
    return {
      id: project.id,
      name: project.name,
      path: project.path,
      ...(project.team ? { team: structuredClone(project.team) as RepoEnrollmentView["team"] } : {}),
      ...(project.linear ? { linear: { ...project.linear } } : {}),
      ...(saved && Object.hasOwn(saved, "teamwork") ? { teamwork: saved.teamwork ?? null } : Object.hasOwn(project, "teamworkDir") ? { teamwork: project.teamworkDir ? this.relativeTeamworkPath(project.teamworkDir) : null } : {}),
      ...(project.source ? { source: structuredClone(project.source) } : {}),
      ...(project.authorizedAccounts ? { authorizedAccounts: [...project.authorizedAccounts] } : {}),
      revision,
      execution: this.config.environment === "cloud" ? "cloud" : "local",
      hostSetup: { ready: missing.length === 0, missing },
      autonomy: autonomyOf(project),
      autonomySource: project.autonomy === undefined ? "not-enrolled" : saved?.autonomy !== undefined ? "saved" : "host-default",
      ...((readiness) => readiness.ready ? { autonomyReady: true } : { autonomyReady: false, autonomyReason: readiness.reason })(autonomyReady(this.config.teams?.lineup)),
      evaluatorOverlaps: this.config.teams?.lineup ? evaluatorOverlaps(this.config.teams.lineup) : [],
    };
  }

  private applyOverlays() {
    for (const projectId of Object.keys(this.store.projects)) this.restore(projectId);
  }

  restore(projectId: string) {
    const enrollment = this.store.projects[projectId];
    const project = this.config.projects.find(item => item.id === projectId);
    if (!project || !enrollment) return;
    try {
      if (this.projectPath(project) !== enrollment.path) return;
      this.assertProjectPathAllowed(enrollment.path);
      if (enrollment.teamwork) project.teamworkDir = this.teamworkPath(enrollment.teamwork);
      else if (Object.hasOwn(enrollment, "teamwork")) delete project.teamworkDir;
    } catch { return; }
    project.team = enrollment.team as Project["team"];
    if (enrollment.source) project.source = enrollment.source; else delete project.source;
    project.autonomy = enrollmentAutonomy(enrollment, this.config).mode;
    if (Object.hasOwn(enrollment, "linear")) {
      if (enrollment.linear) project.linear = enrollment.linear;
      else delete project.linear;
    }
    if (Object.hasOwn(enrollment, "authorizedAccounts")) {
      if (enrollment.authorizedAccounts) project.authorizedAccounts = [...enrollment.authorizedAccounts];
      else delete project.authorizedAccounts;
    }
  }

  private async assertCleanGitRoot(path: string, prefix?: TeamCommand): Promise<string> {
    let root: string;
    try { root = canonicalPath(path); }
    catch { throw new TeamError(409, "project-not-git-root", "The configured repository must be an accessible Git root with a committed HEAD."); }
    const run = async (args: string[]) => {
      const result = await teamCommand({ command: "git", args: ["-c", `safe.directory=${root}`, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "user.name=Infinite", "-c", "user.email=agent@example.invalid", ...args] }, root, undefined, 30000, prefix);
      if (result.exitCode !== 0 || result.interrupted || result.truncated) throw new TeamError(409, "project-git-check-failed", "The repository Git check failed. Verify the configured command prefix and repository access.");
      return result.stdout.trim();
    };
    let top: string;
    try { top = await run(["rev-parse", "--show-toplevel"]); }
    catch (error) { if (error instanceof TeamError) throw error; throw new TeamError(409, "project-not-git-root", "The configured repository must be an accessible Git root with a committed HEAD."); }
    if (canonicalPath(top) !== root) throw new TeamError(409, "project-not-git-root", "The configured project must be the Git repository root.");
    if (await run(["status", "--porcelain=v1", "--untracked-files=all"])) throw new TeamError(409, "project-dirty", "Commit or separately preserve repository changes before enrolling it for team work.");
    const head = await run(["rev-parse", "HEAD"]);
    if (!/^[a-f0-9]{40,64}$/i.test(head)) throw new TeamError(409, "project-git-head-required", "Commit the repository before enrolling it for team work.");
    return head;
  }
}
