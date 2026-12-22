import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Mission } from "../../packages/host/src/mission-types.js";
import type { ProjectGroup, ProjectGroupRepo } from "../../packages/host/src/project-group-types.js";

export const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

export function initRepo(path: string, file: string, content: string): { head: string; key: string; identity: string } {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: path });
  git(path, "config", "user.email", "fixture@example.invalid");
  git(path, "config", "user.name", "Fixture");
  writeFileSync(join(path, file), content);
  git(path, "add", file);
  git(path, "commit", "-qm", "initial");
  const head = git(path, "rev-parse", "HEAD");
  const rootCommit = git(path, "rev-list", "--max-parents=0", "HEAD").split(/\s+/).sort()[0]!;
  const key = `root:${rootCommit}`;
  return { head, key, identity: sha256(key) };
}

export function commitFile(path: string, file: string, content: string, message: string): string {
  writeFileSync(join(path, file), content);
  git(path, "add", file);
  git(path, "commit", "-qm", message);
  return git(path, "rev-parse", "HEAD");
}

export function repoEntry(id: string, name: string, path: string, key: string): ProjectGroupRepo {
  const real = realpathSync(path);
  return { projectId: id, name, path: real, key, checkouts: [{ projectId: id, name, path: real, primary: true, teamReady: true }] };
}

export function makeGroup(id: string, repos: ProjectGroupRepo[]): ProjectGroup {
  return {
    id, name: `Workspace ${id}`, kind: "owner", hidden: false, implicit: false, revision: 1,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", repos,
  };
}

export function makeMission(id: string, groupId: string, repoProjectIds: string[]): Mission {
  const at = "2026-10-21T00:00:00.000Z";
  const strong = { id: "coord", label: "Coordinator", provider: "claude" as const, model: "claude-opus-5-5", tier: "strong" as const };
  return {
    id, groupId, groupName: `Workspace ${groupId}`, repoProjectIds, title: "Multi-repo mission",
    objective: "Coordinate changes across api and web", maxSubtasks: 8, maxMinutes: 60, deadlineAt: "2026-10-21T01:00:00.000Z",
    revision: 1, status: "working", createdAt: at, updatedAt: at,
    lineup: { coordinator: strong, integrator: strong, reviewer: strong, implementers: [] },
    subtasks: [], decisions: [], steering: [], events: [],
  };
}
