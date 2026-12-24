import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { createClientApi } from "../packages/host/src/client-api.js";
import { parseClientArgs } from "../packages/host/src/client.js";
import { handleProjectClientCommand } from "../packages/host/src/project-cli.js";
import { boundTeamProject } from "../packages/host/src/team-cli.js";
import { inProcessHost } from "./helpers.js";
import { git, setupFixture } from "./project-setup-fixture.js";

async function cliFixture() {
  const github = setupFixture();
  const laptop = realpathSync(mkdtempSync(join(homedir(), "infinite-project-cli-")));
  const host = await inProcessHost({ configure: config => {
    config.projects = [];
    config.teams = { workspaceDir: join(github.root, "team-workspaces") };
    config.sync = { homeDir: github.home };
    config.source = { mirrorDir: join(github.root, "mirrors"), remoteOverrides: github.remoteOverrides };
  } });
  const bin = join(github.root, "bin"), calls = join(github.root, "gh-calls");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$1 $2" in
  "api user") echo example ;;
  "repo create")
    mkdir -p '${github.root}/github/example'
    git init --quiet --bare --initial-branch=main '${github.root}/github/'"$3.git"
    git push --quiet '${github.root}/github/'"$3.git" HEAD:refs/heads/main
    git remote add origin "https://github.com/$3.git"
    git update-ref refs/remotes/origin/main HEAD ;;
esac
`, { mode: 0o755 });
  const gitConfig = join(github.root, "gitconfig"), saved = { ...process.env };
  writeFileSync(gitConfig, "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n");
  Object.assign(process.env, { PATH: `${bin}${delimiter}${process.env.PATH}`, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" });
  const config = { origin: host.origin, token: host.tokens.owner }, api = createClientApi(config), configPath = join(github.root, "client.json");
  return {
    ...github, host, laptop, calls: () => existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
    bound: (directory: string) => boundTeamProject(config, configPath, directory),
    async run(...argv: string[]) {
      const { command, args, options } = parseClientArgs(argv), printed: string[] = [], log = console.log;
      console.log = (...values: unknown[]) => { printed.push(values.join(" ")); };
      try { await handleProjectClientCommand(command as "add" | "new", args, options, { ...config }, api, configPath, argv); }
      finally { console.log = log; }
      return printed.join("\n");
    },
    async close() {
      for (const name of ["PATH", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"])
        if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
      await host.stop();
      rmSync(laptop, { recursive: true, force: true });
      github.close();
    },
  };
}

test("infinite new makes a private repository and a project, and infinite add links an existing dirty checkout without touching it", { timeout: 90000 }, async () => {
  const f = await cliFixture();
  try {
    const fresh = join(f.laptop, "fresh");
    f.remoteOverrides.fresh = f.originOf("example/fresh");
    const made = await f.run("new", fresh);
    assert.match(made, /^Added .*fresh \(fresh\)\n {2}Source {2}example\/fresh, branch main, on GitHub\n {2}Checks {2}none found/);
    assert.ok(f.calls().includes(`repo create example/fresh --private --source ${fresh} --remote origin --push`), f.calls().join("\n"));
    assert.equal(f.bound(fresh), "fresh");
    const hostCopy = join(f.home, basename(f.laptop), "fresh");
    assert.equal(git(hostCopy, "rev-parse", "HEAD"), git(fresh, "rev-parse", "HEAD"));

    f.publish("example/product", { "Makefile": "check:\n\ttrue\n" });
    f.remoteOverrides.product = f.originOf("example/product");
    const product = join(f.laptop, "product");
    git(f.laptop, "clone", "--quiet", f.originOf("example/product"), product);
    git(product, "remote", "set-url", "origin", "git@github.com:example/product.git");
    writeFileSync(join(product, "draft.txt"), "unfinished\n");
    assert.match(await f.run("add", product), /^Added .*product \(product\)[\s\S]*Checks {2}make check/);
    assert.equal(git(product, "status", "--porcelain"), "?? draft.txt");
    assert.equal(f.bound(product), "product");
    assert.match(await f.run("add", "https://github.com/example/product"), /^Already added /);
    assert.deepEqual(f.host.config.projects.map(project => project.id).sort(), ["fresh", "product"]);
  } finally { await f.close(); }
});

test("infinite add uploads the last commit of a repository without GitHub, and a repeat keeps its settings", { timeout: 90000 }, async () => {
  const f = await cliFixture();
  try {
    const local = join(f.laptop, "local");
    mkdirSync(local);
    git(local, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(local, "Makefile"), "test:\n\ttrue\n");
    git(local, "add", "--all");
    git(local, "commit", "--quiet", "-m", "First");
    writeFileSync(join(local, "draft.txt"), "unfinished\n");
    writeFileSync(join(local, "Makefile"), "check:\n\ttrue\n");
    assert.match(await f.run("add", local), /^Added .*\(local\)[\s\S]*Checks {2}make test/);
    const hostCopy = join(f.home, basename(f.laptop), "local");
    assert.equal(existsSync(join(hostCopy, "Makefile")), true);
    assert.equal(existsSync(join(hostCopy, "draft.txt")), false);
    const before = (await f.host.fetchApi("/projects/local/team")).body.team;
    writeFileSync(join(local, "Makefile"), "check:\n\ttrue\n");
    git(local, "commit", "--quiet", "--all", "-m", "Second");
    await f.run("add", local);
    assert.deepEqual((await f.host.fetchApi("/projects/local/team")).body.team, before);
  } finally { await f.close(); }
});

test("infinite new publishes nothing from a folder with private files or without confirmation", { timeout: 90000 }, async () => {
  const f = await cliFixture();
  try {
    const folder = join(f.laptop, "folder");
    mkdirSync(folder);
    writeFileSync(join(folder, ".env"), "TOKEN=placeholder\n");
    writeFileSync(join(folder, ".env.example"), "TOKEN=\n");
    await assert.rejects(f.run("new", folder, "--yes"), /look private: \.env\. /);
    writeFileSync(join(folder, ".gitignore"), ".env\n");
    await assert.rejects(f.run("new", folder), /Commit these 2 files .* Pass --yes/);
    assert.equal(existsSync(join(folder, ".git")), false);
    assert.equal(f.calls().some(call => call.startsWith("repo create")), false);
    f.remoteOverrides.folder = f.originOf("example/folder");
    await f.run("new", folder, "--yes");
    assert.deepEqual(git(folder, "ls-files").split("\n"), [".env.example", ".gitignore"]);

    const history = join(f.laptop, "history");
    mkdirSync(history);
    git(history, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(history, "server.pem"), "placeholder\n");
    git(history, "add", "--all");
    git(history, "commit", "--quiet", "-m", "First");
    git(history, "mv", "server.pem", "notes.txt");
    git(history, "commit", "--quiet", "-m", "Second");
    await assert.rejects(f.run("new", history, "--yes"), /look private: server\.pem\. .*commit history/);
    const plain = join(f.laptop, "plain");
    mkdirSync(join(plain, "nested"), { recursive: true });
    git(plain, "init", "--quiet", "--initial-branch=main");
    git(plain, "commit", "--quiet", "--allow-empty", "-m", "First");
    await assert.rejects(f.run("new", plain), /Push 1 existing commit .* Pass --yes/);
    for (const inside of ["nested", "missing/child"]) await assert.rejects(f.run("new", join(plain, inside)), /is inside the Git repository/);
    assert.deepEqual(f.calls().filter(call => call.startsWith("repo create")).length, 1);
  } finally { await f.close(); }
});
