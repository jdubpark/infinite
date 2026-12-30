import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ProjectSyncError } from "./project-sync.js";
import { chmodDirectoryNoFollow } from "./team-workspace.js";
import { unsealWith, writeSealed } from "./vault.js";
import type { Config, Project } from "./types.js";

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const invalid = () => new ProjectSyncError("Choose a project below the home directory, or select a configured project with --project ID.", "invalid-manifest", 400);
const agentWritable = (dir: string) => new ProjectSyncError(`Agents can write to ${dir} on the host, so no project can be created in it. Set its mode to 2750, then try again.`, "invalid-manifest", 400);
type Entry = { path: string; id: string; forgotten?: true };
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function parseMirroredProjects(raw: unknown): Entry[] {
  if (Array.isArray(raw)) {
    return raw.map((path): Entry => {
      if (typeof path !== "string") throw invalid();
      return { path, id: `folder-${createHash("sha256").update(path).digest("hex").slice(0, 32)}` };
    });
  }
  if (isRecord(raw) && raw.version === 2 && Array.isArray(raw.entries)) {
    return raw.entries.map((entry): Entry => {
      if (
        !isRecord(entry)
        || typeof entry.path !== "string"
        || typeof entry.id !== "string"
        || (entry.forgotten !== undefined && entry.forgotten !== true)
      ) {
        throw invalid();
      }
      return { path: entry.path, id: entry.id, ...(entry.forgotten ? { forgotten: true as const } : {}) };
    });
  }
  throw invalid();
}
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/g, "") || "project";

export function homeRelativePath(path: string): boolean {
  return path.length > 0 && path.length <= 4096 && !path.startsWith(".") &&
    !/[\\\x00-\x1f\x7f-\x9f]/.test(path) && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

export function localProjectPath(root: string): string {
  const path = relative(realpathSync(homedir()), root).split(sep).join("/");
  if (!homeRelativePath(path) || isAbsolute(path)) throw invalid();
  return path;
}

export class MirroredProjects {
  private readonly entries: Entry[];
  private readonly file: string;
  private readonly added = new Set<Project>();
  constructor(private readonly config: Config, private readonly key: Buffer) {
    this.file = join(config.stateDir, "mirrored-projects.sealed");
    if (!existsSync(this.file)) this.entries = [];
    else this.entries = unsealWith(key, "mirrored-projects", readFileSync(this.file, "utf8"), parseMirroredProjects);
    for (const entry of this.entries) if (!entry.forgotten) this.register(entry.path, entry.id);
  }

  private persist() { writeSealed(this.file, this.key, "mirrored-projects", { version: 2, entries: this.entries }); }

  private canonical(path: string): string {
    try { return realpathSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
      return join(this.canonical(dirname(path)), basename(path));
    }
  }

  private destination(path: string): string {
    if (!homeRelativePath(path)) throw invalid();
    const home = this.home();
    const destination = resolve(home, ...path.split("/"));
    if (!inside(home, destination) || destination === home) throw invalid();
    for (let current = destination; current !== home; current = dirname(current)) {
      try { if (!lstatSync(current).isDirectory()) throw invalid(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const protectedPaths = [this.config.stateDir, this.config.runDir, this.config.socketDir, this.config.keyFile, this.config.teams?.workspaceDir,
      this.config.linear?.apiKeyFile, this.config.push?.accessTokenFile, this.config.remote?.relay?.tokenFile, this.config.summaries?.apiKeyFile, this.config.jev?.apiKeyFile]
      .filter((value): value is string => Boolean(value));
    if (protectedPaths.some(value => inside(destination, this.canonical(resolve(value))) || inside(this.canonical(resolve(value)), destination))) throw invalid();
    return destination;
  }

  private home() { return this.canonical(resolve(this.config.sync?.homeDir ?? homedir())); }

  private register(path: string, id?: string): Project {
    const destination = this.destination(path);
    const existing = this.config.projects.find(project => this.canonical(resolve(project.path)) === destination);
    if (existing) return existing;
    if (this.config.projects.some(project => inside(this.canonical(resolve(project.path)), destination) || inside(destination, this.canonical(resolve(project.path)))))
      throw new ProjectSyncError("This folder overlaps another cloud project. Select that project with --project ID.", "cloud-changed");
    if (this.config.projects.some(project => project.teamworkDir &&
      (inside(this.canonical(resolve(project.teamworkDir)), destination) || inside(destination, this.canonical(resolve(project.teamworkDir))))))
      throw new ProjectSyncError("This folder overlaps a project's teamwork folder.", "cloud-changed");
    if (!id) {
      const parts = path.split("/");
      let candidate = parts.length >= 3 ? `${slug(parts.at(-2)!)}-${slug(parts.at(-1)!)}` : slug(parts.at(-1)!);
      candidate = slug(candidate);
      const occupied = (candidate: string) => this.config.projects.some(project => project.id === candidate) || this.entries.some(entry => entry.id === candidate && entry.path !== path);
      if (occupied(candidate)) candidate = `${candidate}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
      if (occupied(candidate)) throw new ProjectSyncError("Could not allocate a unique mirrored project ID for this folder because the readable ID and its path suffix are already in use.", "cloud-changed");
      id = candidate;
    }
    if (this.config.projects.some(project => project.id === id)) throw new ProjectSyncError("The mirrored project ID is already configured for another folder.", "cloud-changed");
    const project = { id, name: path, path: destination };
    this.config.projects.push(project);
    this.added.add(project);
    return project;
  }

  resolve(path: string): Project {
    const count = this.config.projects.length;
    const entry = this.entries.find(value => value.path === path);
    const project = this.register(path, entry?.id);
    try {
      const shared = this.config.sync?.sharedGroup, parent = dirname(project.path), home = this.home();
      if (shared)
        for (let dir = parent; ; dir = dirname(dir)) {
          let exists = true;
          try { if (lstatSync(dir).mode & 0o022) throw agentWritable(dir); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; exists = false; }
          if ((exists && inside(dir, home)) || dirname(dir) === dir) break;
        }
      const firstParent = mkdirSync(parent, { recursive: true, mode: shared ? 0o2750 : 0o700 });
      const created = mkdirSync(project.path, { recursive: true, mode: shared ? 0o2770 : 0o700 });
      if (shared) {
        if (firstParent) for (let dir = parent; ; dir = dirname(dir)) { chmodDirectoryNoFollow(dir, 0o2750); if (dir === firstParent || dirname(dir) === dir) break; }
        if (created) chmodDirectoryNoFollow(project.path, 0o2770);
      }
      const wasForgotten = entry?.forgotten;
      if (wasForgotten && this.config.sync?.sharedGroup) {
        const info = lstatSync(project.path);
        if (!info.isDirectory() || info.isSymbolicLink()) throw invalid();
        chmodDirectoryNoFollow(project.path, 0o2770);
      }
      if (entry) delete entry.forgotten;
      else this.entries.push({ path, id: project.id });
      try { this.persist(); } catch (error) {
        if (entry && wasForgotten) entry.forgotten = true;
        else if (!entry) this.entries.pop();
        throw error;
      }
    } catch (error) { this.config.projects.splice(count); throw error; }
    return project;
  }

  registeredAt(path: string): Project | undefined {
    return this.config.projects.find(project => project.name === path && this.added.has(project) && this.isMirrored(project.id));
  }

  isMirrored(id: string): boolean { return this.entries.some(value => value.id === id && !value.forgotten); }

  forget(id: string): { id: string; name: string; path: string } {
    const entry = this.entries.find(value => value.id === id && !value.forgotten);
    if (!entry) throw new ProjectSyncError("Only a mirrored project can be forgotten.", "unknown-project");
    const project = this.config.projects.find(value => value.id === id);
    if (!project) throw new ProjectSyncError("The mirrored project is not currently configured.", "unknown-project");
    if (this.config.sync?.sharedGroup) {
      try {
        const info = lstatSync(project.path);
        if (info.isDirectory() && !info.isSymbolicLink()) chmodDirectoryNoFollow(project.path, 0o2750);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    entry.forgotten = true;
    try { this.persist(); } catch (error) { delete entry.forgotten; throw error; }
    this.config.projects.splice(this.config.projects.indexOf(project), 1);
    return { id: project.id, name: project.name, path: project.path };
  }

  ensureForgotten(id: string): boolean {
    const entry = this.entries.find(value => value.id === id);
    const projectIndex = this.config.projects.findIndex(value => value.id === id);
    if (!entry && projectIndex < 0) return false;
    if (projectIndex >= 0) {
      const project = this.config.projects[projectIndex]!;
      if (this.config.sync?.sharedGroup) {
        try {
          const info = lstatSync(project.path);
          if (info.isDirectory() && !info.isSymbolicLink()) chmodDirectoryNoFollow(project.path, 0o2750);
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    }
    let changed = false;
    if (entry && !entry.forgotten) {
      entry.forgotten = true;
      try { this.persist(); } catch (error) { delete entry.forgotten; throw error; }
      changed = true;
    }
    if (projectIndex >= 0) {
      this.config.projects.splice(projectIndex, 1);
      changed = true;
    }
    return changed;
  }
}
