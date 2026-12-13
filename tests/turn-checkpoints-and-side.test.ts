import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ContentError } from "../packages/host/src/session-content.js";
import { SideChatService } from "../packages/host/src/side-chats.js";
import { TeamError } from "../packages/host/src/team-workspace.js";
import { TurnCheckpointService } from "../packages/host/src/turn-checkpoints.js";

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "infinite-wave-p2-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [
    "--no-optional-locks",
    "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=/dev/null",
    ...args,
  ], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      LC_ALL: "C",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
}

function initRepo(dir: string, files: Record<string, string> = { "app.txt": "v0\n", "keep.txt": "keep\n" }): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  writeFileSync(join(dir, ".gitignore"), "ignored.log\n");
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "Initial commit");
}

function initTwoRepos(root: string): { origin: string; upstream: string; work: string } {
  const origin = join(root, "origin.git");
  const upstream = join(root, "upstream");
  const work = join(root, "work");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "--bare", "-b", "main");
  initRepo(upstream, {
    "app.txt": "base\n",
    "shared.txt": "line-1\nline-2\n",
    "upstream-doc.txt": "doc-v0\n",
  });
  git(upstream, "remote", "add", "origin", origin);
  git(upstream, "push", "-u", "origin", "main");
  git(root, "clone", "--no-local", origin, work);
  git(work, "checkout", "main");
  return { origin, upstream, work };
}

test("hidden-ref checkpoints leave HEAD, index, and branch log untouched while capturing full turn diffs", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  const key = randomBytes(32);
  initRepo(repo, { "a.txt": "base-a\n", "b.txt": "base-b\n", "remove-me.txt": "bye\n" });

  writeFileSync(join(repo, "a.txt"), "staged-a\n");
  git(repo, "add", "a.txt");
  writeFileSync(join(repo, "b.txt"), "unstaged-b\n");
  writeFileSync(join(repo, "pre-untracked.txt"), "pre-turn\n");
  writeFileSync(join(repo, "ignored.log"), "secret-ignored\n");

  const headBefore = git(repo, "rev-parse", "HEAD").trim();
  const logBefore = git(repo, "log", "--format=%H").trim();
  const indexBefore = readFileSync(join(repo, ".git", "index"));
  const statusBefore = git(repo, "status", "--porcelain");

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const threadId = randomUUID();
  const baseline = await checkpoints.captureBaseline({
    threadId,
    sessionId: "sess-1",
    projectId: "proj-1",
    cwd: repo,
    turnIndex: 0,
  });

  assert.equal(baseline.headCommitBefore, headBefore);
  assert.equal(baseline.baselineRef, `refs/infinite/checkpoints/${threadId}/turn-0-baseline`);
  assert.equal(git(repo, "rev-parse", "HEAD").trim(), headBefore);
  assert.equal(git(repo, "log", "--format=%H").trim(), logBefore);
  assert.deepEqual(readFileSync(join(repo, ".git", "index")), indexBefore);
  assert.equal(git(repo, "status", "--porcelain"), statusBefore);
  assert.equal(git(repo, "rev-parse", baseline.baselineRef).trim(), baseline.baselineCommit);
  assert.equal(git(repo, "show", `${baseline.baselineCommit}:pre-untracked.txt`), "pre-turn\n");
  assert.throws(() => git(repo, "show", `${baseline.baselineCommit}:ignored.log`));

  writeFileSync(join(repo, "b.txt"), "turn-edited-b\n");
  writeFileSync(join(repo, "new-turn.txt"), "created-in-turn\n");
  rmSync(join(repo, "remove-me.txt"));
  writeFileSync(join(repo, "ignored.log"), "updated-ignored\n");

  const indexBeforePost = readFileSync(join(repo, ".git", "index"));
  const completed = await checkpoints.capturePostTurn({
    threadId,
    sessionId: "sess-1",
    turnIndex: 0,
    cwd: repo,
  });

  assert.equal(git(repo, "rev-parse", "HEAD").trim(), headBefore);
  assert.equal(git(repo, "log", "--format=%H").trim(), logBefore);
  assert.deepEqual(readFileSync(join(repo, ".git", "index")), indexBeforePost);
  assert.equal(completed.postTurnRef, `refs/infinite/checkpoints/${threadId}/turn-0-post`);
  assert.equal(git(repo, "rev-parse", completed.postTurnRef!).trim(), completed.postTurnCommit);
  assert.deepEqual(completed.excludedExternalPaths, []);
  assert.deepEqual(
    completed.turnFiles.map(entry => `${entry.status}:${entry.path}`),
    ["modified:b.txt", "added:new-turn.txt", "deleted:remove-me.txt"],
  );

  const diff = await checkpoints.diffTurn(threadId, 0);
  assert.equal(diff.stale, false);
  assert.deepEqual(diff.excludedExternalPaths, []);
  assert.deepEqual(
    diff.files.map(file => `${file.status}:${file.path}`),
    ["modified:b.txt", "added:new-turn.txt", "deleted:remove-me.txt"],
  );
  assert.match(diff.files.find(file => file.path === "b.txt")!.patch, /\+turn-edited-b/);
  assert.match(diff.files.find(file => file.path === "new-turn.txt")!.patch, /\+created-in-turn/);
});

test("diffTurn excludes upstream files from real two-repo git pull --rebase while preserving agent edits and commits", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const key = randomBytes(32);
  const { upstream, work } = initTwoRepos(root);

  writeFileSync(join(work, "local-pre.txt"), "local-commit-before-turn\n");
  git(work, "add", "local-pre.txt");
  git(work, "commit", "-m", "Local pre-turn work");

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const threadId = randomUUID();
  await checkpoints.captureBaseline({
    threadId,
    sessionId: "sess-rebase",
    projectId: "proj-rebase",
    cwd: work,
    turnIndex: 1,
  });

  writeFileSync(join(upstream, "upstream-added.txt"), "from-upstream\n");
  writeFileSync(join(upstream, "upstream-doc.txt"), "doc-v1-upstream\n");
  writeFileSync(join(upstream, "shared.txt"), "line-1-upstream\nline-2\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-m", "Upstream changes during turn");
  git(upstream, "push", "origin", "main");

  git(work, "pull", "--rebase", "origin", "main");

  writeFileSync(join(work, "agent-committed.txt"), "committed-by-agent\n");
  git(work, "add", "agent-committed.txt");
  git(work, "commit", "-m", "Agent local commit");

  writeFileSync(join(work, "agent-working.txt"), "unstaged-by-agent\n");
  writeFileSync(join(work, "shared.txt"), "line-1-upstream\nline-2-agent\n");

  const completed = await checkpoints.capturePostTurn({
    threadId,
    sessionId: "sess-rebase",
    turnIndex: 1,
    cwd: work,
  });

  assert.notEqual(completed.headCommitAfter, completed.headCommitBefore);
  assert.deepEqual(completed.excludedExternalPaths, ["upstream-added.txt", "upstream-doc.txt"]);
  assert.deepEqual(
    completed.turnFiles.map(entry => entry.path),
    ["agent-committed.txt", "agent-working.txt", "shared.txt"],
  );

  const diff = await checkpoints.diffTurn(threadId, 1);
  assert.deepEqual(diff.excludedExternalPaths, ["upstream-added.txt", "upstream-doc.txt"]);
  assert.deepEqual(
    diff.files.map(file => file.path),
    ["agent-committed.txt", "agent-working.txt", "shared.txt"],
  );
  assert.match(diff.files.find(file => file.path === "agent-committed.txt")!.patch, /\+committed-by-agent/);
  assert.match(diff.files.find(file => file.path === "shared.txt")!.patch, /\+line-2-agent/);

  git(work, "config", "core.logAllRefUpdates", "false");
  rmSync(join(work, ".git", "logs"), { recursive: true, force: true });
  await checkpoints.captureBaseline({
    threadId,
    sessionId: "sess-rebase",
    projectId: "proj-rebase",
    cwd: work,
    turnIndex: 2,
  });

  writeFileSync(join(upstream, "upstream-noreflog.txt"), "upstream-2\n");
  git(upstream, "add", "upstream-noreflog.txt");
  git(upstream, "commit", "-m", "Second upstream commit");
  git(upstream, "push", "origin", "main");

  git(work, "pull", "--rebase", "--autostash", "origin", "main");
  writeFileSync(join(work, "agent-after-noreflog.txt"), "kept\n");

  const completedNoReflog = await checkpoints.capturePostTurn({
    threadId,
    sessionId: "sess-rebase",
    turnIndex: 2,
    cwd: work,
  });
  assert.deepEqual(completedNoReflog.excludedExternalPaths, ["upstream-noreflog.txt"]);
  assert.deepEqual(completedNoReflog.turnFiles.map(entry => entry.path), ["agent-after-noreflog.txt"]);
});

test("diffTurn excludes upstream files from real two-repo git merge while keeping turn edits", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const key = randomBytes(32);
  const { upstream, work } = initTwoRepos(root);

  writeFileSync(join(work, "local-branch.txt"), "diverged-local\n");
  git(work, "add", "local-branch.txt");
  git(work, "commit", "-m", "Local diverged commit");

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const threadId = randomUUID();
  await checkpoints.captureBaseline({
    threadId,
    sessionId: "sess-merge",
    projectId: "proj-merge",
    cwd: work,
    turnIndex: 0,
  });

  writeFileSync(join(upstream, "merged-upstream.txt"), "upstream-merge-file\n");
  writeFileSync(join(upstream, "upstream-doc.txt"), "doc-v2-merged\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-m", "Upstream commit to merge");
  git(upstream, "push", "origin", "main");

  git(work, "fetch", "origin");
  git(work, "merge", "--no-edit", "origin/main");
  writeFileSync(join(work, "turn-only.txt"), "agent-output\n");

  const completed = await checkpoints.capturePostTurn({
    threadId,
    sessionId: "sess-merge",
    turnIndex: 0,
    cwd: work,
  });

  assert.deepEqual(completed.excludedExternalPaths, ["merged-upstream.txt", "upstream-doc.txt"]);
  assert.deepEqual(completed.turnFiles.map(entry => entry.path), ["turn-only.txt"]);

  const diff = await checkpoints.diffTurn(threadId, 0);
  assert.deepEqual(diff.excludedExternalPaths, ["merged-upstream.txt", "upstream-doc.txt"]);
  assert.deepEqual(diff.files.map(file => file.path), ["turn-only.txt"]);
  assert.match(diff.files[0]!.patch, /\+agent-output/);
});

test("rewind enforces conversation rollback, checkout isolation, rollback-on-error, idempotency, and stale receipts", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  const key = randomBytes(32);
  initRepo(repo, { "app.txt": "v0\n", "keep.txt": "keep-v0\n" });
  writeFileSync(join(repo, "ignored.log"), "preserve-me\n");

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const threadId = randomUUID();

  const cp0 = await checkpoints.captureBaseline({
    threadId,
    sessionId: "sess-rw",
    projectId: "proj-rw",
    cwd: repo,
    turnIndex: 0,
  });
  writeFileSync(join(repo, "app.txt"), "v1\n");
  writeFileSync(join(repo, "added-t0.txt"), "turn-0-file\n");
  await checkpoints.capturePostTurn({ threadId, sessionId: "sess-rw", turnIndex: 0, cwd: repo });

  await checkpoints.captureBaseline({
    threadId,
    sessionId: "sess-rw",
    projectId: "proj-rw",
    cwd: repo,
    turnIndex: 1,
  });
  writeFileSync(join(repo, "app.txt"), "v2\n");
  writeFileSync(join(repo, "staged-t1.txt"), "staged\n");
  git(repo, "add", "staged-t1.txt");
  writeFileSync(join(repo, "untracked-t1.txt"), "untracked\n");
  rmSync(join(repo, "keep.txt"));
  await checkpoints.capturePostTurn({ threadId, sessionId: "sess-rw", turnIndex: 1, cwd: repo });

  let isolationCalls = 0;
  let rollbackCalls = 0;
  await assert.rejects(
    checkpoints.rewind(threadId, {
      requestId: randomUUID(),
      turnIndex: 0,
      mode: "conversation-and-files",
    }, {
      canRollbackConversation: () => false,
      checkCheckoutIsolation: () => {
        isolationCalls += 1;
        return { isolated: true };
      },
      rollbackConversation: () => {
        rollbackCalls += 1;
      },
    }),
    error => error instanceof ContentError && error.status === 409 && /cannot be rolled back/i.test(error.message),
  );
  assert.equal(isolationCalls, 0);
  assert.equal(rollbackCalls, 0);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "v2\n");

  await assert.rejects(
    checkpoints.rewind(threadId, {
      requestId: randomUUID(),
      turnIndex: 0,
      mode: "conversation-and-files",
    }, {
      canRollbackConversation: () => true,
      checkCheckoutIsolation: () => ({ isolated: false, reason: "Active team run owns this checkout." }),
      rollbackConversation: () => {
        rollbackCalls += 1;
      },
    }),
    error => error instanceof ContentError && error.status === 409 && error.message === "Active team run owns this checkout.",
  );
  assert.equal(rollbackCalls, 0);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "v2\n");

  await assert.rejects(
    checkpoints.rewind(threadId, {
      requestId: randomUUID(),
      turnIndex: 0,
      mode: "conversation-and-files",
    }, {
      canRollbackConversation: () => true,
      checkCheckoutIsolation: () => ({ isolated: true }),
      rollbackConversation: () => {
        throw new Error("provider rollback failed");
      },
    }),
    /provider rollback failed/,
  );
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "v2\n");
  assert.equal(readFileSync(join(repo, "untracked-t1.txt"), "utf8"), "untracked\n");
  assert.equal(git(repo, "show", ":staged-t1.txt"), "staged\n");
  assert.equal(existsSync(join(repo, "keep.txt")), false);
  assert.equal(checkpoints.list(threadId).checkpoints.every(item => !item.stale), true);

  const convOnlyReqId = randomUUID();
  let convOnlyRollbacks = 0;
  const convOnlyReceipt = await checkpoints.rewind(threadId, {
    requestId: convOnlyReqId,
    turnIndex: 1,
    mode: "conversation-only",
  }, {
    canRollbackConversation: () => true,
    checkCheckoutIsolation: () => {
      throw new Error("conversation-only must not check checkout isolation");
    },
    rollbackConversation: () => {
      convOnlyRollbacks += 1;
    },
    invalidateAfterTurn: () => ["check-receipt-1"],
  });
  assert.equal(convOnlyRollbacks, 1);
  assert.equal(convOnlyReceipt.mode, "conversation-only");
  assert.equal(convOnlyReceipt.restoredCommit, undefined);
  assert.deepEqual(convOnlyReceipt.invalidatedCheckReceiptIds, ["check-receipt-1"]);
  assert.match(convOnlyReceipt.summary, /^\[host receipt\]/);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "v2\n");

  const convOnlyReplay = await checkpoints.rewind(threadId, {
    requestId: convOnlyReqId,
    turnIndex: 1,
    mode: "conversation-only",
  }, {
    canRollbackConversation: () => false,
    checkCheckoutIsolation: () => ({ isolated: false }),
    rollbackConversation: () => {
      convOnlyRollbacks += 1;
    },
  });
  assert.deepEqual(convOnlyReplay, convOnlyReceipt);
  assert.equal(convOnlyRollbacks, 1);

  await assert.rejects(
    checkpoints.rewind(threadId, {
      requestId: convOnlyReqId,
      turnIndex: 0,
      mode: "conversation-only",
    }, {
      canRollbackConversation: () => true,
      checkCheckoutIsolation: () => ({ isolated: true }),
      rollbackConversation: () => {},
    }),
    error => error instanceof ContentError && error.status === 409,
  );

  const filesReqId = randomUUID();
  let filesRollbacks = 0;
  const filesReceipt = await checkpoints.rewind(threadId, {
    requestId: filesReqId,
    turnIndex: 0,
    mode: "conversation-and-files",
  }, {
    canRollbackConversation: () => true,
    checkCheckoutIsolation: () => ({ isolated: true }),
    rollbackConversation: () => {
      filesRollbacks += 1;
    },
    invalidateAfterTurn: () => ["check-receipt-0", "check-receipt-1"],
  });

  assert.equal(filesRollbacks, 1);
  assert.equal(filesReceipt.mode, "conversation-and-files");
  assert.equal(filesReceipt.restoredCommit, cp0.baselineCommit);
  assert.deepEqual(filesReceipt.invalidatedCheckReceiptIds, ["check-receipt-0", "check-receipt-1"]);
  assert.match(filesReceipt.summary, /^\[host receipt\]/);
  assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "v0\n");
  assert.equal(readFileSync(join(repo, "keep.txt"), "utf8"), "keep-v0\n");
  assert.equal(existsSync(join(repo, "added-t0.txt")), false);
  assert.equal(existsSync(join(repo, "staged-t1.txt")), false);
  assert.equal(existsSync(join(repo, "untracked-t1.txt")), false);
  assert.equal(readFileSync(join(repo, "ignored.log"), "utf8"), "preserve-me\n");
  assert.equal(existsSync(join(repo, ".git")), true);

  const listed = checkpoints.list(threadId);
  assert.equal(listed.checkpoints.every(item => item.stale === true), true);
  assert.deepEqual(listed.staleCheckReceiptIds, ["check-receipt-1", "check-receipt-0"]);
  assert.equal(listed.rewindReceipts.length, 2);
  assert.equal((await checkpoints.diffTurn(threadId, 0)).stale, true);

  const filesReplay = await checkpoints.rewind(threadId, {
    requestId: filesReqId,
    turnIndex: 0,
    mode: "conversation-and-files",
  }, {
    canRollbackConversation: () => false,
    checkCheckoutIsolation: () => ({ isolated: false }),
    rollbackConversation: () => {
      filesRollbacks += 1;
    },
  });
  assert.deepEqual(filesReplay, filesReceipt);
  assert.equal(filesRollbacks, 1);
});

test("side chat runs in clean detached worktree over dirty parent cwd, rejects mutations via assertMemberReadOnly, and promotes idempotently", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  const key = randomBytes(32);
  initRepo(repo, { "app.txt": "committed\n", "other.txt": "untouched\n" });

  writeFileSync(join(repo, "app.txt"), "staged-dirty\n");
  git(repo, "add", "app.txt");
  writeFileSync(join(repo, "app.txt"), "unstaged-dirty\n");
  writeFileSync(join(repo, "dirty-untracked.txt"), "uncommitted-idea\n");
  writeFileSync(join(repo, "ignored.log"), "local-ignored\n");

  const parentHeadBefore = git(repo, "rev-parse", "HEAD").trim();
  const parentIndexBefore = readFileSync(join(repo, ".git", "index"));
  const parentStatusBefore = git(repo, "status", "--porcelain");

  const sideChats = new SideChatService(stateDir, key);
  const threadId = randomUUID();
  assert.equal(sideChats.get(threadId), null);

  let observedSideCwd = "";
  let askCalls = 0;
  const askReq1 = randomUUID();
  const first = await sideChats.ask({
    threadId,
    sessionId: "sess-side",
    projectId: "proj-side",
    cwd: repo,
    request: {
      requestId: askReq1,
      question: "What does app.txt say right now?",
      provider: "claude",
      model: "claude-sonnet",
    },
  }, async ({ cwd, question, provider, model, history }) => {
    askCalls += 1;
    observedSideCwd = cwd;
    assert.notEqual(cwd, repo);
    assert.equal(provider, "claude");
    assert.equal(model, "claude-sonnet");
    assert.deepEqual(history, []);
    assert.equal(readFileSync(join(cwd, "app.txt"), "utf8"), "unstaged-dirty\n");
    assert.equal(readFileSync(join(cwd, "dirty-untracked.txt"), "utf8"), "uncommitted-idea\n");
    assert.equal(git(cwd, "status", "--porcelain"), "");
    return `Checked (${question}): app.txt contains unstaged-dirty.`;
  });

  assert.equal(askCalls, 1);
  assert.equal(first.sideChat.readOnlyVerified, true);
  assert.equal(first.sideChat.turns.length, 2);
  assert.equal(first.turn.role, "assistant");
  assert.equal(git(repo, "rev-parse", "HEAD").trim(), parentHeadBefore);
  assert.deepEqual(readFileSync(join(repo, ".git", "index")), parentIndexBefore);
  assert.equal(git(repo, "status", "--porcelain"), parentStatusBefore);
  assert.equal(readFileSync(join(repo, "ignored.log"), "utf8"), "local-ignored\n");

  const replayFirst = await sideChats.ask({
    threadId,
    sessionId: "sess-side",
    projectId: "proj-side",
    cwd: repo,
    request: {
      requestId: askReq1,
      question: "What does app.txt say right now?",
      provider: "claude",
      model: "claude-sonnet",
    },
  }, () => {
    askCalls += 1;
    return "should not run";
  });
  assert.equal(askCalls, 1);
  assert.deepEqual(replayFirst, first);

  await assert.rejects(
    sideChats.ask({
      threadId,
      sessionId: "sess-side",
      projectId: "proj-side",
      cwd: repo,
      request: {
        requestId: askReq1,
        question: "Different question with same requestId",
        provider: "claude",
        model: "claude-sonnet",
      },
    }, () => "should not run"),
    error => error instanceof ContentError && error.status === 409,
  );

  const mutators: { label: string; mutate: (cwd: string) => void }[] = [
    {
      label: "modify tracked file",
      mutate: cwd => writeFileSync(join(cwd, "app.txt"), "tampered\n"),
    },
    {
      label: "add untracked file",
      mutate: cwd => writeFileSync(join(cwd, "leaked.txt"), "nope\n"),
    },
    {
      label: "delete tracked file",
      mutate: cwd => rmSync(join(cwd, "other.txt")),
    },
    {
      label: "advance HEAD with git commit",
      mutate: cwd => {
        writeFileSync(join(cwd, "committed-by-side.txt"), "sneaky\n");
        git(cwd, "add", "committed-by-side.txt");
        git(cwd, "commit", "-m", "Unauthorized side commit");
      },
    },
  ];

  for (const scenario of mutators) {
    await assert.rejects(
      sideChats.ask({
        threadId,
        sessionId: "sess-side",
        projectId: "proj-side",
        cwd: repo,
        request: {
          requestId: randomUUID(),
          question: `Try to ${scenario.label}`,
        },
      }, ({ cwd }) => {
        scenario.mutate(cwd);
        return "pretending nothing happened";
      }),
      error => error instanceof TeamError && error.status === 409 && error.code === "read-only-role-changed-files",
    );
    assert.equal(sideChats.get(threadId)!.turns.length, 2);
    assert.equal(git(observedSideCwd, "status", "--porcelain"), "");
    assert.equal(readFileSync(join(observedSideCwd, "app.txt"), "utf8"), "unstaged-dirty\n");
    assert.equal(existsSync(join(observedSideCwd, "other.txt")), true);
    assert.equal(existsSync(join(observedSideCwd, "leaked.txt")), false);
    assert.equal(existsSync(join(observedSideCwd, "committed-by-side.txt")), false);
    assert.equal(git(repo, "rev-parse", "HEAD").trim(), parentHeadBefore);
    assert.deepEqual(readFileSync(join(repo, ".git", "index")), parentIndexBefore);
    assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "unstaged-dirty\n");
    assert.equal(readFileSync(join(repo, "dirty-untracked.txt"), "utf8"), "uncommitted-idea\n");
  }

  const followUp = await sideChats.ask({
    threadId,
    sessionId: "sess-side",
    projectId: "proj-side",
    cwd: repo,
    request: {
      requestId: randomUUID(),
      question: "Confirm history stayed clean after rejected writes.",
    },
  }, ({ history }) => {
    assert.equal(history.length, 2);
    return "History still has only the verified turn.";
  });
  assert.equal(followUp.sideChat.turns.length, 4);

  const promotedEvents: { mode: string; requestId: string; text: string }[] = [];
  const promoteReq = randomUUID();
  const promoted = await sideChats.promote({
    threadId,
    request: {
      requestId: promoteReq,
      sideTurnId: first.turn.id,
      mode: "queue",
      note: "Apply this insight to the main thread.",
    },
  }, ctx => {
    promotedEvents.push({ mode: ctx.mode, requestId: ctx.requestId, text: ctx.text });
  });

  assert.equal(promotedEvents.length, 1);
  assert.equal(promoted.promoted.mode, "queue");
  assert.equal(promoted.promoted.requestId, promoteReq);
  assert.match(promotedEvents[0]!.text, /unstaged-dirty/);
  assert.match(promotedEvents[0]!.text, /Apply this insight/);
  assert.equal(
    promoted.sideChat.turns.find(item => item.id === first.turn.id)?.promotedRequestId,
    promoteReq,
  );

  const promotedReplay = await sideChats.promote({
    threadId,
    request: {
      requestId: promoteReq,
      sideTurnId: first.turn.id,
      mode: "queue",
      note: "Apply this insight to the main thread.",
    },
  }, () => {
    promotedEvents.push({ mode: "unexpected", requestId: "", text: "" });
  });
  assert.equal(promotedEvents.length, 1);
  assert.deepEqual(promotedReplay, promoted);

  await assert.rejects(
    sideChats.promote({
      threadId,
      request: {
        requestId: promoteReq,
        sideTurnId: first.turn.id,
        mode: "steer",
      },
    }, () => {}),
    error => error instanceof ContentError && error.status === 409,
  );

  await sideChats.removeWorktree(threadId, repo);
  assert.equal(existsSync(observedSideCwd), false);
});

test("sealed checkpoint and side-chat stores fail closed on direct corrupt reads and skip corrupt files on scans", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  const key = randomBytes(32);
  initRepo(repo);

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const sideChats = new SideChatService(stateDir, key);
  const validThread = randomUUID();
  await checkpoints.captureBaseline({
    threadId: validThread,
    sessionId: "sess-ok",
    projectId: "proj-ok",
    cwd: repo,
    turnIndex: 0,
  });
  await sideChats.ask({
    threadId: validThread,
    sessionId: "sess-ok",
    projectId: "proj-ok",
    cwd: repo,
    request: { requestId: randomUUID(), question: "Quick check" },
  }, () => "All clear.");

  writeFileSync(join(stateDir, "turn-checkpoints", "corrupt-thread.sealed"), "{bad-json");
  writeFileSync(join(stateDir, "side-chats", "corrupt-side.sealed"), "{bad-json");

  assert.throws(() => checkpoints.list("corrupt-thread"));
  assert.throws(() => sideChats.get("corrupt-side"));
  assert.deepEqual(checkpoints.listThreadIds(), [validThread]);
  assert.deepEqual(sideChats.listThreadIds(), [validThread]);
});

test("conversation-and-files rewind preserves unrelated dirty, subdirectory untracked, staged index, and non-conflicting edits", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  const key = randomBytes(32);
  initRepo(repo, {
    "app.txt": "line-1\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8\n",
    "other.txt": "other-base\n",
  });

  mkdirSync(join(repo, "sub"), { recursive: true });
  writeFileSync(join(repo, "sub", "owner-draft.txt"), "owner-untracked\n");
  writeFileSync(join(repo, "unrelated-staged.txt"), "staged-unrelated\n");
  git(repo, "add", "unrelated-staged.txt");
  writeFileSync(join(repo, "other.txt"), "owner-dirty\n");

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const threadId = randomUUID();
  await checkpoints.captureBaseline({ threadId, sessionId: "sess-sc", projectId: "proj-sc", cwd: repo, turnIndex: 0 });

  writeFileSync(join(repo, "app.txt"), "line-1-turn0\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8\n");
  writeFileSync(join(repo, "turn0-file.txt"), "from-turn0\n");
  await checkpoints.capturePostTurn({ threadId, sessionId: "sess-sc", turnIndex: 0, cwd: repo });

  mkdirSync(join(repo, "nested"), { recursive: true });
  writeFileSync(join(repo, "nested", "post-owner.txt"), "post-turn-untracked\n");
  writeFileSync(join(repo, "post-staged.txt"), "post-turn-staged\n");
  git(repo, "add", "post-staged.txt");
  writeFileSync(join(repo, "app.txt"), "line-1-turn0\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8-owner\n");

  await checkpoints.rewind(threadId, { requestId: randomUUID(), turnIndex: 0, mode: "conversation-and-files" }, {
    canRollbackConversation: () => true,
    checkCheckoutIsolation: () => ({ isolated: true }),
    rollbackConversation: () => {},
  });

  assert.equal(readFileSync(join(repo, "app.txt"), "utf8"), "line-1\nline-2\nline-3\nline-4\nline-5\nline-6\nline-7\nline-8-owner\n");
  assert.equal(existsSync(join(repo, "turn0-file.txt")), false);
  assert.equal(readFileSync(join(repo, "sub", "owner-draft.txt"), "utf8"), "owner-untracked\n");
  assert.equal(readFileSync(join(repo, "nested", "post-owner.txt"), "utf8"), "post-turn-untracked\n");
  assert.equal(readFileSync(join(repo, "other.txt"), "utf8"), "owner-dirty\n");
  assert.equal(readFileSync(join(repo, "unrelated-staged.txt"), "utf8"), "staged-unrelated\n");
  assert.equal(git(repo, "show", ":unrelated-staged.txt"), "staged-unrelated\n");
  assert.equal(readFileSync(join(repo, "post-staged.txt"), "utf8"), "post-turn-staged\n");
  assert.equal(git(repo, "show", ":post-staged.txt"), "post-turn-staged\n");
});

test("conversation-and-files rewind keeps excludedExternalPaths from git pull intact without reverse diffs", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const key = randomBytes(32);
  const { upstream, work } = initTwoRepos(root);

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const threadId = randomUUID();
  await checkpoints.captureBaseline({ threadId, sessionId: "sess-pull-rw", projectId: "proj-pull-rw", cwd: work, turnIndex: 0 });
  writeFileSync(join(work, "app.txt"), "turn0-app\n");
  writeFileSync(join(work, "turn0-only.txt"), "t0\n");
  await checkpoints.capturePostTurn({ threadId, sessionId: "sess-pull-rw", turnIndex: 0, cwd: work });

  await checkpoints.captureBaseline({ threadId, sessionId: "sess-pull-rw", projectId: "proj-pull-rw", cwd: work, turnIndex: 1 });
  writeFileSync(join(upstream, "upstream-doc.txt"), "doc-v1-pulled\n");
  writeFileSync(join(upstream, "upstream-new.txt"), "pulled-new\n");
  git(upstream, "add", ".");
  git(upstream, "commit", "-m", "Upstream pull during turn 1");
  git(upstream, "push", "origin", "main");

  git(work, "pull", "--rebase", "--autostash", "origin", "main");
  writeFileSync(join(work, "app.txt"), "turn1-app\n");
  const cp1 = await checkpoints.capturePostTurn({ threadId, sessionId: "sess-pull-rw", turnIndex: 1, cwd: work });
  assert.deepEqual(cp1.excludedExternalPaths, ["upstream-doc.txt", "upstream-new.txt"]);
  assert.deepEqual(cp1.turnFiles.map(entry => entry.path), ["app.txt"]);

  await checkpoints.rewind(threadId, { requestId: randomUUID(), turnIndex: 0, mode: "conversation-and-files" }, {
    canRollbackConversation: () => true,
    checkCheckoutIsolation: () => ({ isolated: true }),
    rollbackConversation: () => {},
  });

  assert.equal(readFileSync(join(work, "app.txt"), "utf8"), "base\n");
  assert.equal(existsSync(join(work, "turn0-only.txt")), false);
  assert.equal(readFileSync(join(work, "upstream-doc.txt"), "utf8"), "doc-v1-pulled\n");
  assert.equal(readFileSync(join(work, "upstream-new.txt"), "utf8"), "pulled-new\n");
  assert.equal(git(work, "status", "--porcelain"), "");
});

test("mid-flight rewind conflict restores both working tree and staged index atomically from preRewind", async t => {
  const root = scratch(t);
  const stateDir = join(root, "state");
  const repo = join(root, "repo");
  const key = randomBytes(32);
  initRepo(repo, { "a.txt": "a-v0\n", "b.txt": "b-v0\n" });

  const checkpoints = new TurnCheckpointService(stateDir, key);
  const threadId = randomUUID();
  await checkpoints.captureBaseline({ threadId, sessionId: "sess-mid", projectId: "proj-mid", cwd: repo, turnIndex: 0 });
  writeFileSync(join(repo, "a.txt"), "a-v1\n");
  await checkpoints.capturePostTurn({ threadId, sessionId: "sess-mid", turnIndex: 0, cwd: repo });

  await checkpoints.captureBaseline({ threadId, sessionId: "sess-mid", projectId: "proj-mid", cwd: repo, turnIndex: 1 });
  writeFileSync(join(repo, "b.txt"), "b-v1\n");
  writeFileSync(join(repo, "staged-t1.txt"), "staged-turn1\n");
  git(repo, "add", "staged-t1.txt");
  await checkpoints.capturePostTurn({ threadId, sessionId: "sess-mid", turnIndex: 1, cwd: repo });

  mkdirSync(join(repo, "sub"), { recursive: true });
  writeFileSync(join(repo, "sub", "owner.txt"), "owner-sub\n");
  writeFileSync(join(repo, "owner-staged.txt"), "owner-staged\n");
  git(repo, "add", "owner-staged.txt");
  writeFileSync(join(repo, "a.txt"), "a-owner-conflict\n");

  let rollbackCalls = 0;
  await assert.rejects(
    checkpoints.rewind(threadId, { requestId: randomUUID(), turnIndex: 0, mode: "conversation-and-files" }, {
      canRollbackConversation: () => true,
      checkCheckoutIsolation: () => ({ isolated: true }),
      rollbackConversation: () => { rollbackCalls += 1; },
    }),
    error => error instanceof ContentError && error.status === 409 && /conflict with the turn diff/i.test(error.message),
  );

  assert.equal(rollbackCalls, 0);
  assert.equal(readFileSync(join(repo, "a.txt"), "utf8"), "a-owner-conflict\n");
  assert.equal(readFileSync(join(repo, "b.txt"), "utf8"), "b-v1\n");
  assert.equal(readFileSync(join(repo, "staged-t1.txt"), "utf8"), "staged-turn1\n");
  assert.equal(git(repo, "show", ":staged-t1.txt"), "staged-turn1\n");
  assert.equal(readFileSync(join(repo, "owner-staged.txt"), "utf8"), "owner-staged\n");
  assert.equal(git(repo, "show", ":owner-staged.txt"), "owner-staged\n");
  assert.equal(readFileSync(join(repo, "sub", "owner.txt"), "utf8"), "owner-sub\n");
  assert.equal(git(repo, "ls-files", "-u"), "");
  assert.equal(checkpoints.list(threadId).checkpoints.every(item => !item.stale), true);
});
