import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative } from "node:path";
import { realHostPath } from "./permission-shell.js";
import type { Config } from "./types.js";
import type { DecisionReviewConfig } from "./permission-agent-config.js";

const invalid = () => new Error("Use two private decision keys in a dedicated host directory outside projects, home and runtime state.");

function inside(parent: string, path: string) {
  const local = relative(parent, path);
  return !isAbsolute(local) && local !== ".." && !local.startsWith("../");
}

export function validateDecisionDirectory(config: Config) {
  const agent = config.permissionAgent;
  const settings = agent?.decisionReview;
  if (!settings) return;
  const root = dirname(settings.googleKeyFile);
  const other = [homedir(), config.sync?.homeDir, config.stateDir, config.runDir, config.socketDir, config.teams?.workspaceDir,
    agent?.nanocode && dirname(agent.nanocode.authFile), agent?.nanocode?.binaryPath, agent?.isolation?.workRoot, agent?.isolation?.launcherDir,
    config.keyFile, ...config.projects.flatMap(project => [project.path, project.teamworkDir])];
  try {
    if (!isAbsolute(root) || realpathSync(root) !== root || dirname(settings.jevKeyFile) !== root
      || settings.googleKeyFile === settings.jevKeyFile) throw invalid();
    const info = lstatSync(root);
    if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700) throw invalid();
    for (const path of other) {
      if (!path) continue;
      const actual = realHostPath(path);
      if (!actual || inside(root, actual) || inside(actual, root) || inside(root, path) || inside(path, root)) throw invalid();
    }
  } catch { throw invalid(); }
}

export function decisionKeys(settings: DecisionReviewConfig) {
  const read = (path: string) => {
    const parent = lstatSync(dirname(path));
    if (!parent.isDirectory() || (parent.mode & 0o7777) !== 0o700 || parent.uid !== process.getuid?.() || realpathSync(path) !== path)
      throw invalid();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== parent.uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 4097)
        throw invalid();
      const value = readFileSync(fd, "utf8").replace(/\n$/, "");
      if (!/^[!-~]{1,4096}$/.test(value)) throw invalid();
      return value;
    } finally { closeSync(fd); }
  };
  try {
    const google = read(settings.googleKeyFile);
    const jev = read(settings.jevKeyFile);
    if (google === jev) throw invalid();
    return { google, jev };
  } catch { throw invalid(); }
}
