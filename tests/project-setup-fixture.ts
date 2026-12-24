import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { MirroredProjects } from "../packages/host/src/mirrored-projects.js";
import { ProjectSetup, SetupJournal } from "../packages/host/src/project-setup.js";
import { ProjectSourceService } from "../packages/host/src/project-source.js";
import { RepoEnrollmentService, type RepoEnrollmentRequest } from "../packages/host/src/repo-enrollment.js";
import type { Config } from "../packages/host/src/types.js";

export const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function setupFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "infinite-project-setup-")));
  const home = join(root, "home"), stateDir = join(root, "state"), seeds = join(root, "seeds");
  for (const directory of [home, stateDir, seeds]) mkdirSync(directory);
  const key = randomBytes(32);
  const remoteOverrides: Record<string, string> = {};
  const originOf = (repository: string) => join(root, "github", `${repository}.git`);
  const configured: Config["projects"] = [];
  const freshConfig = (): Config => ({
    port: 0, origin: "http://localhost", stateDir, runDir: join(root, "runs"), keyFile: join(root, "key"), tokens: [],
    projects: configured.map(project => ({ ...project })), agents: {}, environment: "local", enableDemo: false, maxSessions: 1,
    teams: { workspaceDir: join(root, "team-workspaces") },
    sync: { homeDir: home }, source: { mirrorDir: join(root, "mirrors"), remoteOverrides },
  });
  const boot = (recover = true) => {
    const config = freshConfig();
    const projects = new MirroredProjects(config, key);
    const enrollment = new RepoEnrollmentService(config, key);
    const journal = new SetupJournal(config, key, projects);
    if (recover) journal.recover();
    const source = new ProjectSourceService(config, { running: async () => false });
    const enroll = async (projectId: string, body: RepoEnrollmentRequest, _device: string, beforeWrite?: () => void) => (await enrollment.enroll(projectId, body, { beforeWrite })).view;
    const held = new Set<string>();
    const hold = (id: string) => { held.add(id); return () => { held.delete(id); }; };
    const host = { config, held, hold, journal, projects, enrollment, source, enroll };
    return { ...host, setup: (changes: Partial<typeof host> = {}) => new ProjectSetup({ ...host, ...changes }) };
  };
  return {
    root, home, boot, configured, originOf, remoteOverrides,
    publish(repository: string, files: Record<string, string>, branch = "main") {
      const origin = originOf(repository), seed = join(seeds, repository);
      mkdirSync(dirname(origin), { recursive: true });
      git(root, "init", "--bare", `--initial-branch=${branch}`, origin);
      mkdirSync(seed, { recursive: true });
      git(seed, "init", `--initial-branch=${branch}`);
      for (const [name, text] of Object.entries(files)) writeFileSync(join(seed, name), text);
      git(seed, "add", "--all");
      git(seed, "commit", "--allow-empty", "-m", "First");
      git(seed, "push", origin, branch);
      return git(seed, "rev-parse", "HEAD");
    },
    advance(repository: string, branch = "main") {
      const seed = join(seeds, repository);
      git(seed, "commit", "--allow-empty", "-m", "Next");
      git(seed, "push", originOf(repository), branch);
      return git(seed, "rev-parse", "HEAD");
    },
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}
