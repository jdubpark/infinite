import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { keptSource } from "../packages/host/src/repo-init-config.js";
import { hostEntryArgs, startHost } from "./helpers.js";

const exec = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
const commit = (cwd: string) => {
  git(cwd, "add", "--all");
  git(cwd, "-c", "user.name=Example", "-c", "user.email=dev@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Fixture");
};
const command = (...args: string[]) => ({ command: "node", args: ["-e", ...args] });
const changes = (stderr: string) => stderr.split("\n").filter(line => line.includes("Changed "));

test("repo init keeps each saved setting that it does not name and prints each one that it changes", { timeout: 180000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "infinite-init-keeps-")), fresh = mkdtempSync(join(homedir(), "infinite-init-fresh-"));
  const repo = join(root, "sample"), cloudHome = join(root, "cloud-home"), apiKeyFile = join(root, "linear-key");
  mkdirSync(repo); mkdirSync(cloudHome);
  writeFileSync(apiKeyFile, "fixture-key", { mode: 0o600 });
  git(repo, "init", "--initial-branch=main");
  git(repo, "remote", "add", "origin", "https://github.com/Example/sample.git");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { check: "node -e 0" } }));
  writeFileSync(join(repo, "package-lock.json"), "{}\n");
  commit(repo);
  const configured = join(root, "configured"), pilot = join(root, "pilot"), unborn = join(root, "unborn");
  for (const copy of [configured, pilot]) cpSync(repo, copy, { recursive: true });
  mkdirSync(unborn);
  const host = await startHost({ config: {
    projects: [{ id: "sample", name: "Sample", path: repo },
      ...[configured, pilot].map(path => ({ id: basename(path), name: basename(path), path, team: { checks: [command("configured")] } }))],
    teams: { workspaceDir: join(root, "team-workspaces") }, linear: { apiKeyFile }, sync: { homeDir: cloudHome },
  } });
  const clientFile = join(host.root, "client.json");
  writeFileSync(clientFile, JSON.stringify({ origin: host.origin, token: host.tokens.owner }), { mode: 0o600 });
  const init = (directory: string, ...args: string[]) => exec(process.execPath, [...hostEntryArgs("client-entry"), "--client-config", clientFile, "repo", "init", directory, ...args]);
  const rerun = (...args: string[]) => init(repo, "--project", "sample", ...args, "--json");
  const saved = async () => (await host.fetchApi("/projects/sample/team", "owner")).body;
  const service = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--sync-service"], { stdio: "ignore" });
  const syncFile = join(host.root, "sync", "sample.json");
  const syncing = () => existsSync(syncFile) && service.exitCode === null && service.signalCode === null;
  try {
    const inferred = { setup: { command: "npm", args: ["ci"] }, checks: [{ command: "npm", args: ["run", "check"] }] };
    const first = await rerun("--source", "laptop");
    const enrolled = await saved();
    assert.deepEqual([enrolled.team.setup, enrolled.team.checks, enrolled.team.handoff, enrolled.source], [inferred.setup, inferred.checks, "auto", { mode: "laptop" }]);
    assert.deepEqual(changes(first.stderr), [], "a first enrollment changes no saved setting");

    mkdirSync(join(host.root, "sync"), { recursive: true });
    writeFileSync(syncFile, JSON.stringify({ pid: service.pid, projectId: "sample", root: repo, origin: host.origin, startedAt: new Date().toISOString() }));
    const line = (name: string, old: unknown, next: unknown) => `[Infinite] Changed ${name}: ${old ? JSON.stringify(old) : "none"} -> ${next ? JSON.stringify(next) : "none"}`;
    const fixed = [command("fixed")];
    const correction = await rerun("--check-json", JSON.stringify(fixed));
    const corrected = await saved();
    assert.deepEqual([corrected.source, syncing()], [{ mode: "laptop" }, true], "a correction of the checks leaves the laptop source and its sync alone");
    assert.deepEqual(corrected, { ...enrolled, revision: enrolled.revision + 1, team: { ...enrolled.team, checks: fixed } });
    assert.deepEqual(changes(correction.stderr), [line("team.checks", inferred.checks, fixed)]);
    await init(root, "--linear-team", "11111111-1111-4111-8111-111111111111");

    const own = { setup: command("1"), checks: [command("2")] };
    const named = await rerun("--handoff", "off", "--setup-json", JSON.stringify([own.setup]), "--check-json", JSON.stringify(own.checks),
      "--permissions", "off", "--delivery", "pr", "--repository", "Example/sample", "--base-branch", "release");
    await rerun("--frozen", "docs");
    const before = await saved();
    const plain = await rerun();
    assert.deepEqual(await saved(), { ...before, revision: before.revision + 1 });
    const delivery = { mode: "pr", repository: "Example/sample", baseBranch: "release" };
    assert.deepEqual(before.team, { ...own, handoff: "off", delivery, frozen: ["docs"] });
    assert.deepEqual([before.source, syncing(), before.linear], [{ mode: "laptop" }, true, undefined], "the delivery base and a directory default leave the source, the sync and Linear alone");
    assert.deepEqual(JSON.parse(plain.stdout).projectSource, { mode: "laptop" });

    assert.deepEqual(changes(named.stderr).sort(), [
      line("team.checks", fixed, own.checks), line("team.delivery", undefined, delivery), line("team.handoff", "auto", "off"),
      line("team.permissions", enrolled.team.permissions, undefined), line("team.setup", inferred.setup, own.setup),
    ]);
    assert.deepEqual(changes(plain.stderr), []);
    assert.doesNotMatch(named.stderr + plain.stderr, /source refresh/, "a project that is saved as laptop is not refreshed from GitHub");

    git(repo, "rm", "--quiet", "package.json", "package-lock.json");
    writeFileSync(join(repo, "Makefile"), "test:\n");
    commit(repo);
    const removed = await rerun("--setup-json", "[]");
    assert.deepEqual(changes(removed.stderr), [line("team.setup", own.setup, undefined)]);
    const { setup: _setup, ...rest } = before.team;
    assert.deepEqual((await saved()).team, rest, "a saved check needs no package script");

    const projects = async () => (await host.fetchApi("/me", "owner")).body.projects.length;
    const known = await projects();
    git(fresh, "init", "--initial-branch=main");
    writeFileSync(join(fresh, "tracked.txt"), "committed\n");
    commit(fresh);
    await assert.rejects(init(fresh), (error: { stderr?: string }) => /No package check script was found/.test(String(error.stderr)));
    assert.equal(await projects(), known, "a first enrollment without checks is refused before the host creates a project");

    git(unborn, "init", "--initial-branch=main");
    writeFileSync(join(unborn, ".git", "info", "exclude"), "package.json\n");
    writeFileSync(join(unborn, "package.json"), JSON.stringify({ scripts: { check: "node -e 0" } }));
    await init(pilot, "--project", "pilot", "--frozen", "docs", "--delivery", "pr", "--repository", "Example/sample", "--base-branch", "main");
    const piloted = (await host.fetchApi("/projects/pilot/team", "owner")).body;
    assert.deepEqual([piloted.revision, piloted.source], [1, { mode: "github", repository: "Example/sample", baseBranch: "main" }], "a first enrollment with a pilot option takes the source from origin");
    await init(unborn, "--project", "configured");
    assert.deepEqual((await host.fetchApi("/projects/configured/team", "owner")).body.team.checks, inferred.checks, "a first enrollment prefers the check script to the checks of the host's config");
  } finally {
    service.kill();
    await host.stop();
    rmSync(root, { recursive: true, force: true }); rmSync(fresh, { recursive: true, force: true });
  }
});

test("only --source and --base-branch replace a saved project source", () => {
  const laptop = { mode: "laptop" as const }, saved = { mode: "github" as const, repository: "Example/fork", baseBranch: "main" };
  const inferred = { mode: "github" as const, repository: "Example/sample", baseBranch: "release" };
  const delivery = { "--base-branch": "release", "--delivery": "pr" };
  assert.deepEqual(keptSource({}, saved, inferred), saved);
  assert.deepEqual(keptSource({}, undefined, inferred), undefined, "an enrollment from before source modes stays as it is");
  assert.deepEqual(keptSource({ "--source": "github" }, laptop, inferred), inferred);
  assert.deepEqual(keptSource({ "--base-branch": "release" }, saved, laptop), { ...saved, baseBranch: "release" });
  assert.deepEqual(keptSource({ "--base-branch": "release" }, laptop, inferred), inferred);
  assert.deepEqual(keptSource({ "--base-branch": "release" }, undefined, inferred), inferred);
  assert.deepEqual(keptSource(delivery, undefined, inferred), undefined, "the delivery base leaves an enrollment from before source modes as it is");
  assert.deepEqual(keptSource(delivery, laptop, inferred), laptop);
  assert.deepEqual(keptSource(delivery, saved, inferred), { ...saved, baseBranch: "release" });
});
