import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { HttpError, NoAnswerError, type ClientApi, type ClientConfig } from "./client-api.js";
import { localProjectPath } from "./mirrored-projects.js";
import type { AddedProject, AddProjectReply, AddProjectRequest } from "./project-setup.js";
import { addedProjectLines } from "./repo-init-config.js";
import { bindTeamProject, directoryLinear, git, gitHubRepositoryFromUrl, gitRootOrNonGit, handleTeamClientCommand, inferBaseBranch, inferGitHubRepository, inspectSourceHead, stopLaptopSync } from "./team-cli.js";
import { gitBranchSchema, githubRepositorySchema } from "./team-types.js";

type Options = Record<string, string | boolean>;
const ADD_USAGE = "Usage: infinite add [DIRECTORY | OWNER/REPO | GITHUB_URL] [--base-branch BRANCH] [--delivery review|pr|merge] [--json]";
const NEW_USAGE = "Usage: infinite new NAME | OWNER/NAME | DIRECTORY [--public] [--yes] [--delivery review|pr|merge] [--json]";
const ADD_WITHIN_MS = 15 * 60_000, ACCESS_RETRY_MS = 10_000, REQUEST_MS = 40_000;
const PRIVATE_FILE = /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)(?:\..+)?|\.netrc|credentials(?:\.(?:json|txt|csv|ya?ml))?|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx|keystore))$/i;
const SHOWN_FILES = 30;
const printable = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
const note = (text: string) => { process.stderr.write(`[Infinite] ${text}\n`); };
const attempt = <T>(read: () => T): T | undefined => { try { return read(); } catch { return undefined; } };
const isDirectory = (path: string) => attempt(() => statSync(path).isDirectory()) === true;

function allowOnly(options: Options, allowed: string[], usage: string) {
  const extra = Object.keys(options).filter(name => !["--client-config", "--json", "--delivery", ...allowed].includes(name));
  if (extra.length) throw new Error(`${extra.join(", ")} cannot be used here. ${usage}`);
  if (options["--delivery"] !== undefined && !["review", "pr", "merge"].includes(String(options["--delivery"]))) throw new Error("--delivery must be review, pr, or merge.");
}

export async function addOnHost(api: Pick<ClientApi, "json">, request: AddProjectRequest, waitForAccess: boolean): Promise<AddedProject> {
  const deadline = Date.now() + ADD_WITHIN_MS;
  let told = false;
  const tell = (text: string) => { if (!told) note(text); told = true; };
  for (;;) {
    let pause = 1000;
    try {
      const reply = await api.json<AddProjectReply>("/projects", request, undefined, undefined, "POST", REQUEST_MS);
      if (reply.state === "ready") return reply;
      tell(`The host is cloning ${request.repository}.`);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      if (waitForAccess && error instanceof HttpError && error.code === "github-access-required") {
        tell(`${error.message} Waiting for access. Press Ctrl+C to stop; the same command continues later.`);
        pause = ACCESS_RETRY_MS;
      } else if (!(error instanceof NoAnswerError)) throw error;
    }
    if (Date.now() >= deadline) throw new Error(`The host is still adding ${request.repository}. Run the same command again to check it.`);
    await sleep(pause);
  }
}

type Host = { config: ClientConfig; api: ClientApi; configPath: string; rawArgs: string[]; options: Options; supportsAdd: boolean };

async function addRepository(host: Host, repository: string, root?: string, baseBranch?: string) {
  const { config, api, configPath, options } = host;
  if (!host.supportsAdd) throw new Error("Upgrade the host to add a GitHub repository this way.");
  const path = root && attempt(() => localProjectPath(root));
  const linear = root ? directoryLinear(config, configPath, root) : undefined;
  const added = await addOnHost(api, {
    repository,
    ...(baseBranch ? { baseBranch } : {}),
    ...(path ? { path } : {}),
    ...(options["--delivery"] ? { delivery: String(options["--delivery"]) as AddProjectRequest["delivery"] } : {}),
    ...(linear ? { linear: { teamId: linear.teamId, ...(linear.projectId ? { projectId: linear.projectId } : {}) } } : {}),
  }, process.stderr.isTTY === true && !options["--json"]);
  if (root) bindTeamProject(config, configPath, root, added.id);
  if (!added.created && options["--delivery"] && options["--delivery"] !== (added.team?.delivery?.mode ?? "review"))
    note("The project was already added, so its delivery setting did not change. Change it with infinite repo init --delivery.");
  stopLaptopSync(config, configPath, added.id);
  if (options["--json"]) console.log(JSON.stringify(added, null, 2));
  else console.log(addedProjectLines({ ...added, origin: `${added.repository}, branch ${added.baseBranch}, on GitHub` }).join("\n"));
}

async function addDirectory(host: Host, directory: string) {
  const found = gitRootOrNonGit(realpathSync(directory));
  if ("nonGit" in found) throw new Error(`${directory} is not a Git repository. Run infinite new ${directory} to create one with a private GitHub repository.`);
  const { root } = found;
  const { options } = host;
  const repository = attempt(() => inferGitHubRepository(root));
  if (repository && host.supportsAdd) {
    const branch = options["--base-branch"] === undefined ? attempt(() => inferBaseBranch(root)) : gitBranchSchema.parse(options["--base-branch"]);
    const unpushed = Number(attempt(() => git(root, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"])) ?? 0);
    if (unpushed) note(`${unpushed} local ${unpushed === 1 ? "commit is" : "commits are"} not on GitHub. The host sees them after you push.`);
    if (attempt(() => git(root, ["status", "--porcelain"]))) note("Uncommitted changes stay on this laptop.");
    return addRepository(host, repository, root, branch);
  }
  if (host.config.relay) throw new Error(`${root} has no GitHub origin, and this device reaches the host through the relay, which carries no uploads. Run infinite new ${directory} to publish it to a private GitHub repository, or use a direct pairing.`);
  if (!inspectSourceHead(root).commit) throw new Error(`${root} has no commits yet. Commit first, or run infinite new ${directory} to publish it to GitHub.`);
  if (attempt(() => git(root, ["status", "--porcelain"]))) note("Uncommitted changes stay on this laptop.");
  await handleTeamClientCommand("repo", ["init", root], options, host.config, host.api, host.configPath, host.rawArgs, true);
}

function ownGit(cwd: string, args: string[], input?: string): string {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, GIT_INDEX_FILE: _index, ...env } = process.env;
  return execFileSync("git", args, { cwd, env, input: input ?? "", encoding: "utf8", timeout: 60_000, maxBuffer: 256 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
}

function gh(args: string[], cwd?: string): string {
  try { return execFileSync("gh", args, { cwd, encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GH_PROMPT_DISABLED: "1" } }).trim(); }
  catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === "ENOENT") throw new Error("infinite new creates the repository with the GitHub CLI. Install gh, run gh auth login, then try again.");
    throw new Error(`GitHub CLI: ${String(failure.stderr || failure.message).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim()}`);
  }
}

function refusePrivate(files: string[], advice: string) {
  const secrets = [...new Set(files.filter(file => PRIVATE_FILE.test(file)))];
  if (secrets.length) throw new Error(`These files look private: ${secrets.slice(0, 5).join(", ")}. ${advice}`);
}

async function confirm(question: string, files: string[], yes: boolean) {
  for (const file of files.slice(0, SHOWN_FILES)) process.stderr.write(`  ${printable(file)}\n`);
  if (files.length > SHOWN_FILES) process.stderr.write(`  and ${files.length - SHOWN_FILES} more\n`);
  if (yes) return;
  if (!process.stdin.isTTY) throw new Error(`${question} Pass --yes to confirm.`);
  const input = createInterface({ input: process.stdin, output: process.stderr });
  try { if (!/^(y|yes)$/i.test((await input.question(`${question} [y/N] `)).trim())) throw new Error("Cancelled. Nothing was committed or published."); }
  finally { input.close(); }
}

function enclosingRepository(directory: string): string | undefined {
  let existing = directory;
  while (!existsSync(existing)) existing = dirname(existing);
  const found = attempt(() => gitRootOrNonGit(realpathSync(existing)));
  return found && "root" in found ? found.root : undefined;
}

async function prepareCommit(directory: string, name: string, enclosing: string | undefined, visibility: string, yes: boolean): Promise<string> {
  mkdirSync(directory, { recursive: true });
  const root = realpathSync(directory);
  if (enclosing && inspectSourceHead(root).commit) {
    const history = [...new Set(ownGit(root, ["-c", "core.quotePath=false", "rev-list", "--objects", "HEAD"]).split("\n").map(line => line.slice(line.indexOf(" ") + 1 || line.length)).filter(Boolean))];
    refusePrivate(history, "They are in the commit history, which would be published. Nothing was published.");
    const commits = Number(ownGit(root, ["rev-list", "--count", "HEAD"]));
    await confirm(`Push ${commits} existing ${commits === 1 ? "commit" : "commits"} from ${directory} to a new ${visibility} GitHub repository?`, ownGit(root, ["ls-tree", "-r", "-z", "--name-only", "HEAD"]).split("\0").filter(Boolean), yes);
    return root;
  }
  const created = !readdirSync(root).some(entry => entry !== ".git");
  if (created) writeFileSync(join(root, "README.md"), `# ${name}\n`);
  const files = listedFiles(root, Boolean(enclosing));
  if (!files.length) throw new Error(`${directory} has no files to commit. Check .gitignore, then try again.`);
  refusePrivate(files, "Add them to .gitignore, then try again. Nothing was committed.");
  const nested = files.find(file => file.endsWith("/"));
  if (nested) throw new Error(`${nested} is another Git repository inside ${directory}. Move it or add it to .gitignore, then try again.`);
  if (!created) await confirm(`Commit ${files.length === 1 ? "this file" : `these ${files.length} files`} from ${directory} and push to a new ${visibility} GitHub repository?`, files, yes);
  if (!enclosing) ownGit(root, ["init", "--quiet", "--initial-branch=main"]);
  ownGit(root, ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"], files.join("\0"));
  if (ownGit(root, ["ls-files", "-z", "--cached"]).split("\0").filter(Boolean).sort().join("\0") !== [...files].sort().join("\0"))
    throw new Error(`The files in ${directory} changed during setup. Nothing was committed. Run the command again.`);
  try { ownGit(root, ["commit", "--quiet", "-m", "Initial commit"]); }
  catch { throw new Error(`Git could not create the first commit in ${directory}. Check git config user.name, user.email and any commit hook, then try again.`); }
  return root;
}

function listedFiles(root: string, repository: boolean): string[] {
  const scratch = repository ? undefined : mkdtempSync(join(tmpdir(), "infinite-new-"));
  try {
    if (scratch) ownGit(scratch, ["init", "--quiet"]);
    return ownGit(root, [...(scratch ? ["--git-dir", join(scratch, ".git"), "--work-tree", root] : []), "ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  } finally { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
}

async function createProject(host: Host, target: string) {
  const { options } = host;
  const named = isDirectory(resolve(target)) ? undefined : githubRepositorySchema.safeParse(target).data;
  const directory = resolve(named ? named.split("/")[1]! : target);
  const name = basename(directory), enclosing = enclosingRepository(directory);
  if (enclosing && !(existsSync(directory) && realpathSync(directory) === enclosing))
    throw new Error(`${directory} is inside the Git repository ${enclosing}. Choose a folder outside it.`);
  if (enclosing && attempt(() => git(enclosing, ["config", "--get", "remote.origin.url"]))) {
    const existing = attempt(() => inferGitHubRepository(enclosing));
    if (!existing) throw new Error(`${directory} already has an origin that is not on GitHub. Run infinite add ${directory} instead.`);
    if (named && named.toLowerCase() !== existing.toLowerCase()) throw new Error(`${directory} is a checkout of ${existing}, so it cannot become ${named}. Choose another name.`);
    return addDirectory(host, directory);
  }
  const repository = githubRepositorySchema.safeParse(named ?? `${gh(["api", "user", "--jq", ".login"])}/${name}`);
  if (!repository.success) throw new Error(`${name} is not a valid GitHub repository name.`);
  if (named) gh(["auth", "status", "--hostname", "github.com"]);
  const visibility = options["--public"] ? "public" : "private";
  const root = await prepareCommit(directory, name, enclosing, visibility, Boolean(options["--yes"]));
  gh(["repo", "create", repository.data, `--${visibility}`, "--source", root, "--remote", "origin", "--push"], root);
  note(`Created the ${visibility} repository https://github.com/${repository.data}.`);
  try { await addRepository(host, repository.data, root, git(root, ["symbolic-ref", "--short", "HEAD"])); }
  catch (error) { throw new Error(`${(error as Error).message} The repository exists on GitHub. Run infinite add ${directory} to finish.`); }
}

export async function handleProjectClientCommand(command: "add" | "new", positional: string[], options: Options, config: ClientConfig, api: ClientApi, configPath: string, rawArgs: string[]): Promise<boolean> {
  const usage = command === "add" ? ADD_USAGE : NEW_USAGE;
  if (positional.length > 1 || (command === "new" && !positional[0])) throw new Error(usage);
  allowOnly(options, command === "add" ? ["--base-branch"] : ["--public", "--yes"], usage);
  const me = await api.json<{ role: string; capabilities?: { projectSetup?: number } }>("/me");
  if (me.role !== "owner") throw new Error("Adding a project requires an owner device key.");
  const host: Host = { config, api, configPath, rawArgs, options, supportsAdd: me.capabilities?.projectSetup === 1 };
  const target = positional[0] ?? ".";
  if (command === "new") {
    if (!host.supportsAdd) throw new Error("Upgrade the host before creating a project.");
    await createProject(host, target);
    return true;
  }
  if (isDirectory(resolve(target))) { await addDirectory(host, resolve(target)); return true; }
  const repository = gitHubRepositoryFromUrl(target) ?? githubRepositorySchema.safeParse(target).data;
  if (!repository) throw new Error(`${target} is neither a folder here nor a GitHub repository. ${ADD_USAGE}`);
  await addRepository(host, repository, undefined, options["--base-branch"] === undefined ? undefined : gitBranchSchema.parse(options["--base-branch"]));
  return true;
}
