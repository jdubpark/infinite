import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectIntegrationData } from "../packages/host/src/team-consumer.js";
import { diffStat } from "../packages/host/src/team-changes.js";
import {
  assertMemberReadOnly,
  assertMemberScope,
  captureMemberResult,
  memberChangedPaths,
  prepareTeamWorkspace,
  snapshotMemberWork,
  TeamError,
} from "../packages/host/src/team-workspace.js";
import type { TeamCommand } from "../packages/host/src/team-types.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commit(cwd: string, message: string) {
  git(cwd, "-c", "user.name=Placeholder", "-c", "user.email=placeholder@example.invalid", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function repoWithGitlink() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-submodule-diff-")));
  git(root, "init", "-q", "--initial-branch=main");
  writeFileSync(join(root, "allowed.txt"), "one\n");
  git(root, "add", "allowed.txt");
  const first = commit(root, "first");
  writeFileSync(join(root, "allowed.txt"), "two\n");
  git(root, "add", "allowed.txt");
  const second = commit(root, "second");
  mkdirSync(join(root, "sub"), { recursive: true });
  git(root, "update-index", "--add", "--cacheinfo", `160000,${first},sub`);
  const base = commit(root, "add gitlink");
  return { root, first, second, base };
}

const passthroughPrefix: TeamCommand = {
  command: process.execPath,
  args: ["-e", "const {spawnSync}=require('node:child_process');const r=spawnSync(process.argv[1],process.argv.slice(2),{stdio:'inherit'});process.exit(r.status??1)"],
};

test("memberChangedPaths, assertMemberScope, and captureMemberResult detect gitlink changes even under diff.ignoreSubmodules=all", async () => {
  const { root, second, base } = repoWithGitlink();
  try {
    git(root, "config", "diff.ignoreSubmodules", "all");
    git(root, "update-index", "--cacheinfo", `160000,${second},sub`);

    assert.deepEqual(await memberChangedPaths(root, base), ["sub"]);
    assert.deepEqual(await memberChangedPaths(root, base, passthroughPrefix), ["sub"]);

    await assert.rejects(
      assertMemberScope(root, base, { allowed: ["allowed.txt"] }),
      (error: unknown) => error instanceof TeamError && error.code === "task-scope-violation",
    );
    await assert.rejects(
      assertMemberScope(root, base, { allowed: ["allowed.txt"] }, passthroughPrefix),
      (error: unknown) => error instanceof TeamError && error.code === "task-scope-violation",
    );
    await assert.rejects(
      captureMemberResult(root, base, { allowed: ["allowed.txt"] }),
      (error: unknown) => error instanceof TeamError && error.code === "task-scope-violation",
    );

    const movedHead = commit(root, "bump gitlink");
    assert.deepEqual(await memberChangedPaths(root, base), ["sub"]);
    assert.deepEqual(await memberChangedPaths(root, base, passthroughPrefix), ["sub"]);
    await assert.rejects(
      assertMemberScope(root, base, { allowed: ["allowed.txt"] }),
      (error: unknown) => error instanceof TeamError && error.code === "task-scope-violation",
    );

    const captured = await captureMemberResult(root, base, { allowed: ["sub"] });
    assert.ok(captured && /^[a-f0-9]{40,64}$/.test(captured));
    assert.equal(git(root, "ls-tree", captured, "sub"), `160000 commit ${second}\tsub`);
    assert.equal(git(root, "rev-parse", `${captured}^{tree}`), git(root, "rev-parse", `${movedHead}^{tree}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("assertMemberReadOnly and prepareTeamWorkspace reject submodule changes under diff.ignoreSubmodules=all", async () => {
  const { root, second, base } = repoWithGitlink();
  const teamRoot = realpathSync(mkdtempSync(join(tmpdir(), "team-submodule-root-")));
  try {
    git(root, "config", "diff.ignoreSubmodules", "all");
    git(root, "update-index", "--cacheinfo", `160000,${second},sub`);

    await assert.rejects(
      assertMemberReadOnly(root, base),
      (error: unknown) => error instanceof TeamError && error.code === "read-only-role-changed-files" && error.message.includes("sub"),
    );
    await assert.rejects(
      prepareTeamWorkspace(root, teamRoot, "run-staged", "infinite/run-staged"),
      (error: unknown) => error instanceof TeamError && error.code === "project-dirty",
    );

    const nested = join(root, "sub");
    mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q", "--initial-branch=main");
    writeFileSync(join(nested, "item.txt"), "v1\n");
    git(nested, "add", "item.txt");
    const subFirst = commit(nested, "sub first");
    git(root, "update-index", "--cacheinfo", `160000,${subFirst},sub`);
    const pinnedBase = commit(root, "pin nested submodule");

    writeFileSync(join(nested, "item.txt"), "v2\n");
    await assert.rejects(
      assertMemberReadOnly(root, pinnedBase),
      (error: unknown) => error instanceof TeamError && error.code === "read-only-role-changed-files" && error.message.includes("sub"),
    );
    await assert.rejects(
      prepareTeamWorkspace(root, teamRoot, "run-dirty", "infinite/run-dirty"),
      (error: unknown) => error instanceof TeamError && error.code === "project-dirty",
    );

    git(nested, "add", "item.txt");
    commit(nested, "sub second");
    await assert.rejects(
      assertMemberReadOnly(root, pinnedBase),
      (error: unknown) => error instanceof TeamError && error.code === "read-only-role-changed-files" && error.message.includes("sub"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(teamRoot, { recursive: true, force: true });
  }
});

test("registered submodule with submodule.sub.ignore=all cannot bypass scope, read-only, integration, or snapshot gitlink checks", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-submodule-registered-")));
  try {
    git(root, "init", "-q", "--initial-branch=main");
    writeFileSync(join(root, "allowed.txt"), "base\n");
    const nested = join(root, "sub");
    mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q", "--initial-branch=main");
    writeFileSync(join(nested, "lib.txt"), "v1\n");
    git(nested, "add", "lib.txt");
    const subFirst = commit(nested, "sub v1");
    writeFileSync(join(root, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = https://example.invalid/sub.git\n\tignore = all\n');
    git(root, "add", "allowed.txt", ".gitmodules");
    git(root, "update-index", "--add", "--cacheinfo", `160000,${subFirst},sub`);
    const base = commit(root, "register submodule");
    git(root, "config", "submodule.sub.ignore", "all");

    writeFileSync(join(nested, "lib.txt"), "v2\n");
    git(nested, "add", "lib.txt");
    const subSecond = commit(nested, "sub v2");

    await assert.rejects(
      assertMemberReadOnly(root, base),
      (error: unknown) => error instanceof TeamError && error.code === "read-only-role-changed-files" && error.message.includes("sub"),
    );
    assert.deepEqual(await memberChangedPaths(root, base), ["sub"]);
    await assert.rejects(
      assertMemberScope(root, base, { allowed: ["allowed.txt"] }),
      (error: unknown) => error instanceof TeamError && error.code === "task-scope-violation",
    );

    const snapshot = await snapshotMemberWork(root, base, {});
    assert.ok(snapshot?.commit, "snapshot saves the updated gitlink commit");
    assert.equal(snapshot?.nestedRepository, true, "snapshot flags an unpublished submodule commit even under submodule.sub.ignore=all");
    assert.equal(git(root, "ls-tree", snapshot!.tree, "sub"), `160000 commit ${subSecond}\tsub`);

    const integrated = await collectIntegrationData(
      { workspace: root, baseCommit: base, headCommit: base },
      { cwd: root, baseCommit: base },
      snapshot!.commit,
      snapshot!.commit!,
      { hasTask: true, at: "2026-12-07T00:00:00.000Z" },
    );
    assert.deepEqual(integrated.changedPaths, { paths: ["sub"], truncated: false });
    assert.deepEqual(integrated.changes?.files, [{ path: "sub", status: "modified", added: 1, removed: 1 }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectIntegrationData includes gitlink paths in changedPaths, diffStat, and run changes under diff.ignoreSubmodules=all", async () => {
  const { root, first, second, base } = repoWithGitlink();
  try {
    git(root, "config", "diff.ignoreSubmodules", "all");
    git(root, "update-index", "--cacheinfo", `160000,${second},sub`);
    const modified = commit(root, "move gitlink");

    const updated = await collectIntegrationData(
      { workspace: root, baseCommit: base, headCommit: base },
      { cwd: root, baseCommit: base },
      modified,
      modified,
      { hasTask: true, at: "2026-12-07T00:00:00.000Z" },
    );
    assert.deepEqual(updated.changedPaths, { paths: ["sub"], truncated: false });
    assert.deepEqual(updated.changes?.files, [{ path: "sub", status: "modified", added: 1, removed: 1 }]);
    assert.equal(diffStat(updated.diff)?.files, 1);

    const added = await collectIntegrationData(
      { workspace: root, baseCommit: first, headCommit: first },
      { cwd: root, baseCommit: first },
      base,
      base,
      { hasTask: true, at: "2026-12-07T00:00:00.000Z" },
    );
    assert.deepEqual(added.changedPaths, { paths: ["allowed.txt", "sub"], truncated: false });
    assert.deepEqual(
      added.changes?.files.find(entry => entry.path === "sub"),
      { path: "sub", status: "added", added: 1, removed: 0 },
    );
    assert.equal(diffStat(added.diff)?.files, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
