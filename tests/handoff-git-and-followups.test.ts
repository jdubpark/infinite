import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { FollowUpQueueService, type FollowUpDrainContext } from "../packages/host/src/followup-queue.js";
import { captureWorkspaceGitBundle, materializeWorkspaceGitBundle } from "../packages/host/src/handoff-git.js";
import { deterministicUuid } from "../packages/host/src/intake-types.js";
import { ContentError } from "../packages/host/src/session-content.js";
import {
  threadMovePackageSchema, ThreadMoveService, type MoveContinuation, type ThreadMoveHost,
} from "../packages/host/src/thread-move.js";
import { ThreadService } from "../packages/host/src/threads.js";
import { HostUptimeTracker } from "../packages/host/src/uptime.js";
import type { FollowUpItem, Thread, ThreadMoveReceipt } from "../packages/host/src/wave-p1-types.js";
import { rand } from "./outcome-sim-script.js";

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "move-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", [
    "--no-optional-locks", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function repositories(t: TestContext) {
  const root = scratch(t);
  const source = join(root, "source"), destRepoDir = join(root, "destination");
  const worktreesRootDir = join(root, "worktrees");
  mkdirSync(source);
  git(source, "init", "-b", "feat/test");
  for (const name of ["a.txt", "b.txt", "staged-delete", "unstaged-delete"]) {
    writeFileSync(join(source, name), name + "\n");
  }
  writeFileSync(join(source, ".gitignore"), "ignored.txt\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "Base");
  git(root, "clone", "--no-local", source, destRepoDir);
  git(source, "remote", "add", "origin", destRepoDir);
  writeFileSync(join(source, "ahead.txt"), "unpushed\n");
  git(source, "add", "ahead.txt");
  git(source, "commit", "-m", "Unpushed commit");
  return { root, source, destRepoDir, worktreesRootDir };
}

function dirtyFiles(source: string) {
  writeFileSync(join(source, "a.txt"), "staged\n");
  git(source, "add", "a.txt");
  git(source, "rm", "staged-delete");
  rmSync(join(source, "unstaged-delete"));
  writeFileSync(join(source, "a.txt"), "unstaged\n");
  writeFileSync(join(source, "b.txt"), "also unstaged\n");
  writeFileSync(join(source, "c.txt"), "new\n");
  writeFileSync(join(source, "ignored.txt"), "local\n");
  const content = randomBytes(524_289);
  writeFileSync(join(source, "big.bin"), content);
  chmodSync(join(source, "big.bin"), 0o751);
  return content;
}

function snapshot(repo: string) {
  return {
    head: git(repo, "rev-parse", "HEAD"),
    status: git(repo, "status", "--porcelain"),
    index: git(repo, "ls-files", "--stage", "-z"),
    unstaged: git(repo, "diff", "--binary"),
  };
}

test("a dirty branch moves to a detached worktree with the exact index, files and unpushed HEAD", async t => {
  const { source, destRepoDir, worktreesRootDir } = repositories(t);
  git(source, "config", "core.splitIndex", "true");
  git(source, "update-index", "--split-index");
  const big = dirtyFiles(source);
  writeFileSync(join(destRepoDir, "a.txt"), "destination index\n");
  git(destRepoDir, "add", "a.txt");
  writeFileSync(join(destRepoDir, "a.txt"), "destination edits\n");
  writeFileSync(join(destRepoDir, "c.txt"), "destination untracked\n");
  const before = snapshot(source), destination = snapshot(destRepoDir);
  const index = (cwd: string) => readFileSync(join(cwd, ".git", "index"));
  const sourceIndex = index(source), destIndex = index(destRepoDir);
  const { payload, casBlobs } = await captureWorkspaceGitBundle(source);
  assert.deepEqual(index(source), sourceIndex);
  assert.deepEqual(snapshot(source), before);
  assert.equal(git(source, "symbolic-ref", "HEAD"), "refs/heads/feat/test\n");
  assert.equal(payload.headRef, "refs/heads/feat/test");
  assert.equal(payload.headCommit, before.head.trim());
  assert.notEqual(payload.stagedCommit, payload.headCommit);
  assert.ok(payload.stagedCommit && payload.worktreeCommit);
  assert.deepEqual([...payload.deletedPaths].sort(), ["staged-delete", "unstaged-delete"]);
  assert.deepEqual([...payload.untrackedPaths].sort(), ["big.bin", "c.txt"]);
  assert.ok(Buffer.from(payload.bundleBase64, "base64").length < big.length);
  const parts = payload.casChunks!.map(chunk => {
    assert.equal(chunk.path, "big.bin");
    const bytes = Buffer.from(casBlobs[chunk.sha256], "base64");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), chunk.sha256);
    assert.equal(bytes.length, chunk.size);
    return bytes;
  });
  assert.deepEqual(Buffer.concat(parts), big);

  const options = { transferId: "dirty", worktreesRootDir, casBlobs };
  const { targetCwd, detachedWorktree } = await materializeWorkspaceGitBundle(destRepoDir, payload, options);
  assert.equal(detachedWorktree, true);
  assert.notEqual(targetCwd, destRepoDir);
  assert.equal(git(targetCwd, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD\n");
  assert.deepEqual(snapshot(targetCwd), before);
  assert.equal(git(targetCwd, "show", ":a.txt"), "staged\n");
  assert.equal(readFileSync(join(targetCwd, "c.txt"), "utf8"), "new\n");
  assert.deepEqual(readFileSync(join(targetCwd, "big.bin")), big);
  assert.equal(statSync(join(targetCwd, "big.bin")).mode & 0o777, 0o751);
  assert.equal(existsSync(join(targetCwd, "ignored.txt")), false);
  assert.deepEqual(index(destRepoDir), destIndex);
  assert.deepEqual(snapshot(destRepoDir), destination);
  assert.equal(readFileSync(join(destRepoDir, "c.txt"), "utf8"), "destination untracked\n");
  assert.equal(git(destRepoDir, "symbolic-ref", "HEAD"), "refs/heads/feat/test\n");
  assert.deepEqual(await materializeWorkspaceGitBundle(destRepoDir, payload, options), { detachedWorktree, targetCwd });
  assert.equal(readdirSync(worktreesRootDir).length, 1);
  for (const repo of [source, destRepoDir]) assert.equal(git(repo, "for-each-ref", "refs/infinite-move"), "");
});

test("capture reports an unborn HEAD as a conflict", async t => {
  const root = scratch(t);
  git(root, "init", "-b", "main");
  await assert.rejects(captureWorkspaceGitBundle(root), {
    status: 409, message: "Cannot move a repository before its initial commit",
  });
});

test("retry replaces an incomplete detached checkout and preserves the destination", async t => {
  const { source, destRepoDir, worktreesRootDir } = repositories(t);
  dirtyFiles(source);
  const { payload, casBlobs } = await captureWorkspaceGitBundle(source);
  const before = snapshot(destRepoDir);
  git(destRepoDir, "fetch", source, payload.headCommit);
  const target = join(worktreesRootDir, "interrupted");
  git(destRepoDir, "worktree", "add", "--detach", target, payload.headCommit);
  const result = await materializeWorkspaceGitBundle(destRepoDir, payload, {
    transferId: "interrupted", worktreesRootDir, casBlobs, preferDetachedWorktree: true,
  });
  assert.equal(result.targetCwd, target);
  assert.deepEqual(snapshot(target), snapshot(source));
  assert.deepEqual(snapshot(destRepoDir), before);
  assert.deepEqual(readFileSync(join(target, "big.bin")), readFileSync(join(source, "big.bin")));
  writeFileSync(join(target, "unrelated"), "keep");
  await assert.rejects(materializeWorkspaceGitBundle(destRepoDir, payload, {
    transferId: "interrupted", worktreesRootDir, casBlobs, preferDetachedWorktree: true,
  }), /untracked files changed/);
  assert.equal(readFileSync(join(target, "unrelated"), "utf8"), "keep");
});

test("a retry restores an interrupted CAS copy and preserves later user truncation", async t => {
  t.diagnostic("partial CAS seed " + seed);
  const { source, destRepoDir, worktreesRootDir } = repositories(t);
  const content = randomBytes(512);
  writeFileSync(join(source, "asset"), content, { mode: 0o600 });
  const { payload, casBlobs } = await captureWorkspaceGitBundle(source, { casThresholdBytes: 1 });
  const options = { transferId: "partial", worktreesRootDir, preferDetachedWorktree: true, casBlobs };
  const target = join(worktreesRootDir, options.transferId);
  git(destRepoDir, "fetch", source, payload.headCommit);
  git(destRepoDir, "worktree", "add", "--detach", target, payload.headCommit);
  const path = join(target, "asset");
  const partial = content.subarray(0, rand(seed).int(1, 511));
  writeFileSync(path, partial, { mode: 0o600 });
  await materializeWorkspaceGitBundle(destRepoDir, payload, options);
  assert.deepEqual(readFileSync(path), content);
  writeFileSync(path, partial);
  await assert.rejects(materializeWorkspaceGitBundle(destRepoDir, payload, options), /CAS file changed/);
  assert.deepEqual(readFileSync(path), partial);
});

test("invalid bundle and CAS content fail before changing a clean checkout", async t => {
  const { source, destRepoDir, worktreesRootDir } = repositories(t);
  git(destRepoDir, "checkout", "-b", "other");
  writeFileSync(join(source, "asset"), "external data");
  const { payload, casBlobs } = await captureWorkspaceGitBundle(source, { casThresholdBytes: 2 });
  const original = snapshot(destRepoDir);
  const options = { transferId: "clean", worktreesRootDir, casBlobs };
  git(destRepoDir, "update-ref", "refs/infinite-move/blocked", "HEAD");
  await assert.rejects(materializeWorkspaceGitBundle(destRepoDir, payload, { ...options, transferId: "blocked" }),
    /Git fetch failed during workspace handoff/);
  assert.equal(git(destRepoDir, "rev-parse", "refs/infinite-move/blocked"), original.head);
  await assert.rejects(materializeWorkspaceGitBundle(destRepoDir, { ...payload, bundleSha256: "0".repeat(64) }, options));
  const key = payload.casChunks![0].sha256;
  await assert.rejects(materializeWorkspaceGitBundle(destRepoDir, payload, { ...options, casBlobs: { [key]: "YQ==" } }));
  assert.deepEqual(snapshot(destRepoDir), original);
  assert.equal(git(destRepoDir, "symbolic-ref", "HEAD"), "refs/heads/other\n");
  const result = await materializeWorkspaceGitBundle(destRepoDir, payload, options);
  assert.equal(result.detachedWorktree, false);
  assert.equal(result.targetCwd, destRepoDir);
  assert.deepEqual(snapshot(result.targetCwd), snapshot(source));
  assert.equal(readFileSync(join(destRepoDir, "asset"), "utf8"), "external data");
});

test("a clean linked checkout of the incoming branch also forces isolation", async t => {
  const { root, source, destRepoDir, worktreesRootDir } = repositories(t);
  git(destRepoDir, "checkout", "-b", "other");
  const linked = join(root, "linked");
  git(destRepoDir, "worktree", "add", linked, "feat/test");
  const before = snapshot(linked), primary = snapshot(destRepoDir);
  const { payload } = await captureWorkspaceGitBundle(source);
  const result = await materializeWorkspaceGitBundle(destRepoDir, payload, { transferId: "linked", worktreesRootDir });
  assert.equal(result.detachedWorktree, true);
  assert.deepEqual(snapshot(linked), before);
  assert.deepEqual(snapshot(destRepoDir), primary);
  assert.deepEqual(snapshot(result.targetCwd), snapshot(source));
});

test("follow-ups retain revisions and order, pause both modes and dispatch once per turn", async t => {
  const root = scratch(t), key = randomBytes(32);
  const open = () => new FollowUpQueueService(root, key);
  const queue = open(), thread = "thread", session = "original";
  const enqueue = (requestId: string, text: string, revision = 1) =>
    queue.enqueue(thread, session, { requestId, text, revision });
  const first = enqueue("first", "original message");
  assert.deepEqual(enqueue("first", "duplicate"), first);
  const revised = enqueue("first", "revised message", 2);
  assert.deepEqual(enqueue("first", "stale", 1), revised);
  assert.equal(revised.id, first.id);
  const second = enqueue("second", "queued work");
  const third = enqueue("third", "next work");
  const removed = enqueue("remove", "never deliver");
  queue.remove(thread, removed.id);
  assert.equal(enqueue("remove", "offline retry", 3).status, "cancelled");
  queue.update(thread, third.id, { position: 0, revision: 2 });
  queue.update(thread, second.id, { text: "steer now", mode: "steer", revision: 2 });
  assert.deepEqual(open().list(thread, session, {}).items.filter(item => item.status === "queued").map(item => item.text),
    ["next work", "revised message", "steer now"]);
  assert.ok(!readFileSync(join(root, "followups", "thread.sealed"), "utf8").includes("steer now"));

  const delivered: string[] = [];
  const context: FollowUpDrainContext = {
    sessionId: "replacement", status: "running", attentionState: "working",
    dispatch: item => { delivered.push(item.text); },
  };
  for (const [reason, safety] of [
    ["owner-halt", { haltEngaged: true }], ["spend-fuse", { fuseOpen: true }],
    ["needs-you", { attentionState: "needs-you" }], ["departing", { departing: true }],
  ] as const) {
    const state = queue.list(thread, session, safety);
    assert.equal(state.paused, true);
    assert.equal(state.pauseReason, reason);
    for (const attentionState of ["working", "idle"] as const) {
      assert.equal(await queue.tryDrain(thread, { ...context, attentionState, ...safety }), undefined);
    }
  }
  assert.deepEqual(delivered, []);
  await Promise.all([queue.tryDrain(thread, context), open().tryDrain(thread, context)]);
  assert.deepEqual(delivered, ["steer now"]);
  assert.equal(await open().tryDrain(thread, context), undefined);
  assert.equal(await queue.tryDrain(thread, { ...context, status: "exited", attentionState: "idle" }), undefined);
  const boundary = { ...context, attentionState: "turn-finished", attentionSince: "turn-1" } as const;
  await Promise.all([queue, open()].map(service => service.tryDrain(thread, boundary)));
  assert.equal(await open().tryDrain(thread, boundary), undefined);
  assert.deepEqual(delivered, ["steer now", "next work"]);
  const sent = enqueue("third", "offline resend", 3);
  assert.equal(sent.status, "dispatched");
  assert.equal(sent.dispatchedSessionId, "replacement");
  assert.ok(sent.dispatchedAt);
  await assert.rejects(queue.tryDrain(thread, {
    ...context, attentionState: "idle",
    dispatch() {
      enqueue("new", "during delivery");
      throw new Error("refused before delivery");
    },
  }), /refused before delivery/);
  await open().tryDrain(thread, { ...context, attentionState: "idle" });
  assert.deepEqual(delivered, ["steer now", "next work", "revised message"]);
  assert.deepEqual(open().list(thread, session, {}).items.filter(item => item.status === "queued").map(item => item.text),
    ["during delivery"]);
});

const slotMs = 900_000;

test("a local machine needs 88 active buckets, and a cloud machine loses its default after eight missed buckets", t => {
  const root = scratch(t), key = randomBytes(32);
  const open = () => new HostUptimeTracker(root, key);
  const tracker = open();
  assert.equal(tracker.view("local", 0).alwaysOn, false);
  assert.equal(tracker.view("cloud", 0).alwaysOn, true);
  for (let i = 0; i < 87; i++) {
    tracker.recordHeartbeat(i * slotMs);
    tracker.recordHeartbeat(i * slotMs + 1);
  }
  assert.equal(open().view("local", 86 * slotMs).alwaysOn, false);
  tracker.recordHeartbeat(87 * slotMs);
  const local = open().view("local", 95 * slotMs);
  assert.equal(local.observedHours24h, 24);
  assert.equal(local.activeHours24h, 22);
  assert.equal(local.alwaysOn, true);
  assert.equal(open().view("cloud", 94 * slotMs).alwaysOn, true);
  assert.equal(open().view("cloud", 95 * slotMs).alwaysOn, false);
  assert.equal(open().view("local", 96 * slotMs).alwaysOn, false);
  assert.equal(open().view("local", 184 * slotMs).activeHours24h, 0);
  assert.ok(!readFileSync(join(root, "uptime.sealed"), "utf8").includes("activeSlots"));
});

const seed = Number(process.env.MOVE_SIM_SEED ?? 584);
const milestones = ["workspace-installed", "conversation-imported", "continuation-dispatched", "continuation-observed"];

function checkMilestones(receipt: ThreadMoveReceipt, thread: Thread, launches: number, phase: number) {
  const observed = receipt.milestones.map(item => item.milestone);
  const timeline = thread.receipts.filter(item => item.transferKey === receipt.transferKey);
  assert.deepEqual(observed, milestones.slice(0, phase), "ordered move milestones");
  assert.deepEqual(timeline.map(item => [item.milestone, item.at]), receipt.milestones.map(item => [item.milestone, item.at]));
  assert.ok(timeline.every(item => item.summary.startsWith("[host receipt] ")));
  assert.equal(receipt.completed, phase === 4, "only observed moves complete");
  assert.equal(launches, 1, "single continuation");
}

test("a frozen move recovers from a lost launch reply and waits for worker evidence across restarts", async t => {
  t.diagnostic("move simulator seed " + seed);
  const rng = rand(seed);
  const { source, root, destRepoDir, worktreesRootDir } = repositories(t);
  const sourceDir = join(root, "from"), targetDir = join(root, "to");
  const key = randomBytes(32), otherKey = randomBytes(32);
  const sourceThreads = new ThreadService(sourceDir, key);
  const sourceThread = sourceThreads.ensureThreadForSession({
    id: "original", cwd: source, title: "Move the current task", provider: "codex", projectId: "sample",
    status: "running", contextVersion: 1, context: "", initialPrompt: "Inspect yesterday's edits",
    createdAt: new Date().toISOString(), executionLocation: "laptop", continuationId: "same",
  });
  sourceThreads.recordTurn("original", { role: "assistant", text: "The changes are ready." });
  sourceThreads.recordNativeSession("original", { id: "previous", source: "protocol" });
  let attention = "working", departing = false;
  const sourceHost: ThreadMoveHost = {
    machineId: "from", threads: sourceThreads,
    sessionState: () => ({ status: "running", attention: { state: attention } }),
    setSessionDeparting(id, frozen) { assert.equal(id, "original"); departing = frozen; },
    launchContinuation() { throw new Error("Unexpected launch at source"); },
  };
  const prepare = () => new ThreadMoveService(sourceDir, key, sourceHost);
  const input = {
    threadId: sourceThread.id, transferId: "retry", targetMachineId: "to",
    targetLocation: "cloud", resumePrompt: "Continue the review.",
  } as const;
  await assert.rejects(prepare().prepareOutgoingMove(input), { message: "turn-in-progress", status: 409 });
  assert.equal(departing, false);
  assert.equal(sourceThreads.getThread(sourceThread.id)!.departing, undefined);
  attention = "turn-finished";
  const pkg = await prepare().prepareOutgoingMove(input);
  assert.equal(pkg.transferKey, createHash("sha256").update("from:original:retry").digest("hex"));
  assert.equal(departing, true);
  assert.equal(new ThreadService(sourceDir, key).getThread("original")!.departing?.transferId, "retry");
  await assert.rejects(prepare().prepareOutgoingMove({ ...input, transferId: "another" }), /departing/);
  const replay = await prepare().prepareOutgoingMove(input);
  assert.equal(replay.gitPayload!.bundleSha256, pkg.gitPayload!.bundleSha256);

  const launches: MoveContinuation[] = [];
  let projectPath = join(root, "project-offline");
  const targetThreads = () => new ThreadService({
    stateDir: targetDir, projects: [{ id: "sample", name: "Sample", path: projectPath }],
  }, otherKey);
  const open = () => new ThreadMoveService(targetDir, otherKey, {
    machineId: "to", threads: targetThreads(),
    sessionState: id => launches.some(item => item.requestId === id) ? { status: "starting", seq: 0 } : undefined,
    setSessionDeparting() { throw new Error("Unexpected freeze at target"); },
    launchContinuation(request) {
      launches.push(request);
      throw new Error("Lost launch reply");
    },
  });
  const options = { destRepoDir, worktreesRootDir };
  const readThread = (receipt: ThreadMoveReceipt) => new ThreadService(targetDir, otherKey).getThread(receipt.targetThreadId)!;
  await assert.rejects(open().acceptIncomingMove(pkg, options), { code: "ENOENT" });
  const installed = open().getReceipt(pkg.transferKey)!;
  assert.deepEqual(installed.milestones.map(item => item.milestone), ["workspace-installed"]);
  assert.equal(launches.length, 0);
  projectPath = destRepoDir;
  await assert.rejects(open().acceptIncomingMove(pkg, options), /Lost launch reply/);
  const interrupted = open().getReceipt(pkg.transferKey)!;
  assert.equal(interrupted.targetCwd, installed.targetCwd);
  checkMilestones(interrupted, readThread(interrupted), launches.length, 2);
  assert.equal(launches[0].cwd, interrupted.targetCwd);
  assert.equal(launches[0].resumedMode, "context-handoff");
  assert.equal(launches[0].resumeNativeSession, undefined);
  assert.match(launches[0].prompt, /Inspect yesterday's edits/);
  assert.match(launches[0].prompt, /Continue the review\.$/);
  const edited = join(interrupted.targetCwd, "after-launch");
  writeFileSync(edited, "preserve");
  const resume = () => open().acceptIncomingMove(replay, options);
  const pending = await Promise.all(Array.from({ length: rng.int(2, 5) }, resume));
  for (const item of pending) checkMilestones(item, readThread(item), launches.length, 3);
  await assert.rejects(open().observeContinuation(pkg.transferKey, "wrong", { status: "running" }), /not found/);
  for (const status of ["exited", "starting", "paused"]) {
    const unobserved = await open().observeContinuation(pkg.transferKey, interrupted.targetSessionId, { status, seq: 1 });
    checkMilestones(unobserved, readThread(unobserved), launches.length, 3);
  }
  const evidence = rng.pick([{ status: "running", seq: 0 }, { status: "online", seq: 0 }]);
  const complete = await open().observeContinuation(pkg.transferKey, interrupted.targetSessionId, evidence);
  const thread = readThread(complete);
  checkMilestones(complete, thread, launches.length, 4);
  assert.equal(thread.departing, undefined);
  assert.equal(thread.currentSelection.executionLocation, "cloud");
  assert.deepEqual(thread.turns.map(turn => turn.text), ["Inspect yesterday's edits", "The changes are ready."]);
  assert.deepEqual(targetThreads().readHistory(thread.id, { projectId: "sample" })?.turns, thread.turns);
  assert.equal(thread.handoffs.at(-1)!.deliveryStatus, "injected");
  for (let i = rng.int(2, 6); i > 0; i--) {
    const receipt = await resume();
    assert.deepEqual(receipt, complete);
    checkMilestones(receipt, readThread(receipt), launches.length, 4);
  }
  assert.equal(readdirSync(worktreesRootDir).length, 1);
  assert.equal(new ThreadService(targetDir, otherKey).listThreads().length, 1);
  assert.equal(readFileSync(edited, "utf8"), "preserve");
  const file = join(targetDir, "thread-moves", pkg.transferKey + ".sealed");
  assert.ok(!readFileSync(file, "utf8").includes("continuation-observed"));
  await assert.rejects(open().acceptIncomingMove({ ...pkg, resumePrompt: "different" }, options), /changed/);
  assert.equal(launches.length, 1);
  assert.throws(() => checkMilestones({ ...complete, milestones: complete.milestones.slice(1) }, thread, 1, 4), /ordered move/);
  assert.throws(() => checkMilestones({ ...complete, completed: false }, thread, 1, 4), /only observed/);
  assert.throws(() => checkMilestones(complete, thread, 2, 4), /single continuation/);
});

test("supplied bundles share source fencing and rollback, and a fresh worker receives only the rebuilt packet", async t => {
  const { source, root, destRepoDir, worktreesRootDir } = repositories(t);
  const state = join(root, "state"), key = randomBytes(32);
  const threads = new ThreadService(state, key);
  const original = threads.ensureThreadForSession({
    id: "local", cwd: root, title: "Inspect", provider: "codex", projectId: "sample", executionLocation: "laptop",
    status: "running", contextVersion: 1, context: "", initialPrompt: "Read the actual history",
    createdAt: new Date().toISOString(), model: "reasoner", effort: "high",
  });
  writeFileSync(join(source, "asset"), "from laptop");
  const { payload, casBlobs } = await captureWorkspaceGitBundle(source, { casThresholdBytes: 1 });
  const freezes: boolean[] = [];
  const launches: MoveContinuation[] = [];
  let busy = true;
  const service = new ThreadMoveService(state, key, {
    machineId: "here", threads,
    setSessionDeparting(_, value) { freezes.push(value); },
    sessionState(id) {
      if (id !== original.activeSessionId) return;
      return busy && freezes.at(-1) ? { status: "running", attention: { state: "working" } } : { status: "paused" };
    },
    launchContinuation(request) {
      launches.push(request);
      return { id: request.requestId, status: "exited", seq: 1, executionLocation: "sprite", spriteName: "launched" };
    },
  });
  const request = {
    threadId: original.id, transferId: "supplied", targetLocation: "sprite", resumePrompt: "Review\nnext",
    gitPayload: payload, casBlobs,
  } as const;
  await assert.rejects(service.prepareOutgoingMove({ ...request, resumePrompt: "bad\rinput" }), { status: 400 });
  assert.deepEqual(freezes, []);
  await assert.rejects(service.prepareOutgoingMove(request), /turn-in-progress/);
  assert.deepEqual(freezes, [true, false]);
  assert.equal(threads.getThread(original.id)?.departing, undefined);
  busy = false;
  const [attempt, conflict] = await Promise.allSettled([
    service.prepareOutgoingMove(request), service.prepareOutgoingMove({ ...request, transferId: "conflict" }),
  ]);
  assert.equal(attempt.status, "fulfilled");
  assert.equal(conflict.status, "rejected");
  assert.match(conflict.reason.message, /departing/);
  const pkg = attempt.value;
  assert.equal(pkg.gitPayload?.bundleSha256, payload.bundleSha256);
  assert.deepEqual(pkg.casBlobs, casBlobs);
  assert.equal(threadMovePackageSchema.safeParse(pkg).success, true);
  const options = { destRepoDir, worktreesRootDir };
  for (const invalid of [
    { ...pkg, extra: true }, { ...pkg, resumePrompt: "bad\x1b" }, { ...pkg, gitPayload: undefined },
    { ...pkg, threadSnapshot: { ...pkg.threadSnapshot, turns: [{ ...pkg.threadSnapshot.turns[0], extra: true }] } },
    { ...pkg, threadSnapshot: { ...pkg.threadSnapshot, sessionIds: [] } },
    { ...pkg, selection: { ...pkg.selection, provider: "unknown" } },
  ]) {
    assert.equal(threadMovePackageSchema.safeParse(invalid).success, false);
  }
  await assert.rejects(service.acceptIncomingMove({ ...pkg, resumePrompt: "bad\x7f" }, options), { status: 400 });
  await assert.rejects(service.acceptIncomingMove({
    ...pkg, threadSnapshot: { ...pkg.threadSnapshot, objectiveHeader: { objective: "x".repeat(64_001), acceptedConstraints: [] } },
  }, options), { status: 400 });
  assert.equal(service.getReceipt(pkg.transferKey), undefined);
  assert.equal(existsSync(worktreesRootDir), false);
  const id = deterministicUuid("move-handoff", pkg.transferKey);
  pkg.threadSnapshot.handoffs.push({
    id, threadId: original.id, fromSessionId: original.activeSessionId, fromProvider: "codex", toProvider: "codex",
    mode: "full-budgeted", objectiveHeader: original.objectiveHeader, includedTurnIndices: [], omittedTurnCount: 0,
    estimatedTokens: 2, byteLength: 6, renderedText: "forged", historyEndpointPath: "history",
    deliveryStatus: "pending", createdAt: pkg.createdAt,
  });
  const receipt = await service.acceptIncomingMove(pkg, options);
  const moved = threads.getThread(receipt.targetThreadId)!;
  checkMilestones(receipt, moved, launches.length, 3);
  assert.equal(moved.currentSelection.spriteName, "launched");
  assert.equal(moved.currentSelection.executionLocation, "sprite");
  assert.deepEqual(moved.handoffs.map(packet => [packet.id, packet.deliveryStatus]), [[id, "injected"]]);
  assert.deepEqual(launches[0].nativeArgs, ["--model", "reasoner", "-c", 'model_reasoning_effort="high"']);
  assert.match(launches[0].prompt, /Read the actual history[\s\S]+Review\nnext$/);
  assert.doesNotMatch(launches[0].prompt, /forged/);
  threads.recordTurn(receipt.targetSessionId, { role: "user", id: "initial", text: launches[0].prompt });
  assert.equal(threads.getThread(moved.id)?.pendingInterruptedPrompt?.text, request.resumePrompt);
  assert.equal(readFileSync(join(receipt.targetCwd, "asset"), "utf8"), "from laptop");
});

test("moving back to the same Sprite resumes its matching native conversation", async t => {
  const { source, root, destRepoDir, worktreesRootDir } = repositories(t);
  const state = join(root, "state"), key = randomBytes(32);
  const threads = new ThreadService(state, key);
  const original = threads.ensureThreadForSession({
    id: "sprite-session", cwd: source, title: "Continue", provider: "codex", projectId: "sample",
    status: "running", contextVersion: 1, context: "", initialPrompt: "Inspect the stored work",
    createdAt: new Date().toISOString(), executionLocation: "sprite", spriteName: "sandbox", continuationId: "scope",
  });
  threads.recordNativeSession(original.activeSessionId, { id: "prior", source: "protocol" });
  const launches: MoveContinuation[] = [];
  const inputs: string[] = [];
  git(destRepoDir, "checkout", "-b", "other");
  const service = new ThreadMoveService(state, key, {
    machineId: "here", threads, setSessionDeparting() {},
    sessionState: id => id === original.activeSessionId ? { status: "paused" } : undefined,
    launchContinuation(input) {
      launches.push(input);
      return { id: input.requestId, status: "running" };
    },
    sendInput(sessionId, requestId, text) {
      assert.equal(sessionId, launches[0].requestId);
      inputs.push(text);
      return { requestId, state: "delivered", seq: 1 };
    },
  });
  const pkg = await service.prepareOutgoingMove({
    transferId: "native", threadId: original.id, targetLocation: "sprite", resumePrompt: "Next step",
  });
  const receive = () => service.acceptIncomingMove(pkg, { destRepoDir, worktreesRootDir });
  const [a, b] = await Promise.all([receive(), receive()]);
  assert.deepEqual(a, b);
  assert.equal(a.detachedWorktree, true);
  checkMilestones(a, threads.getThread(a.targetThreadId)!, launches.length, 4);
  assert.deepEqual(launches[0].nativeArgs, ["resume", "prior"]);
  assert.equal(launches[0].resumedMode, "native");
  assert.equal(launches[0].prompt, "");
  assert.deepEqual(inputs, ["Next step"]);
});

test("a long native delta and resume prompt use separate stable delivery IDs in order", async t => {
  const { root, source, destRepoDir, worktreesRootDir } = repositories(t);
  const key = randomBytes(32), threads = new ThreadService(root, key);
  const original = threads.ensureThreadForSession({
    id: "native", cwd: source, title: "Resume", provider: "codex", projectId: "sample",
    status: "running", contextVersion: 1, context: "", initialPrompt: "First request",
    createdAt: new Date().toISOString(), executionLocation: "cloud", continuationId: "scope",
  });
  threads.recordNativeSession(original.id, { id: "saved", source: "protocol" });
  const launches: MoveContinuation[] = [];
  const sent: { requestId: string; text: string }[] = [];
  const service = new ThreadMoveService(root, key, {
    machineId: "here", threads, setSessionDeparting() {},
    sessionState: id => id === original.id ? { status: "paused" } : launches.length ? { status: "running" } : undefined,
    launchContinuation(input) {
      launches.push(input);
      return { id: input.requestId, status: "running", executionLocation: "sprite", spriteName: "resumed" };
    },
    sendInput(_, requestId, text) {
      sent.push({ requestId, text });
      if (sent.length === 2) throw new Error("Lost second reply");
      return { requestId, state: "delivered", seq: sent.length };
    },
  });
  const resumePrompt = "p".repeat(24_000);
  const pkg = await service.prepareOutgoingMove({ threadId: original.id, transferId: "delta", targetLocation: "cloud", resumePrompt });
  pkg.threadSnapshot.objectiveHeader.objective = "o".repeat(8_000);
  const delta = "d".repeat(7_000);
  pkg.threadSnapshot.turns.push({
    turnIndex: 2, id: "intervening", sessionId: "other", provider: "claude", role: "assistant", text: delta, at: pkg.createdAt,
  });
  const receive = () => service.acceptIncomingMove(pkg, { destRepoDir, worktreesRootDir });
  await assert.rejects(receive(), /Lost second reply/);
  assert.equal(service.getReceipt(pkg.transferKey)?.milestones.length, 2);
  const receipt = await receive();
  const moved = threads.getThread(receipt.targetThreadId)!;
  checkMilestones(receipt, moved, launches.length, 4);
  assert.equal(launches[0].prompt, "");
  assert.equal(launches[0].resumedMode, "delta-handoff");
  assert.equal(moved.currentSelection.executionLocation, "sprite");
  assert.equal(moved.currentSelection.spriteName, "resumed");
  assert.equal(moved.handoffs.at(-1)?.deliveryStatus, "inline");
  assert.equal(sent[0].text, moved.handoffs.at(-1)?.renderedText);
  assert.ok(sent.every(input => input.text.length <= 32_000));
  assert.ok(sent[0].text.includes(delta));
  assert.equal(sent[1].text, resumePrompt);
  assert.notEqual(sent[0].requestId, sent[1].requestId);
  assert.deepEqual(sent.slice(2), sent.slice(0, 2));
});

test("an unconfirmed follow-up can only retry with its original worker and delivery ID", async t => {
  const root = scratch(t), key = randomBytes(32);
  const open = () => new FollowUpQueueService(root, key);
  const item = open().enqueue("work", "worker", { requestId: "mobile-request", text: "Check the diff" });
  const ids: string[] = [];
  const context: FollowUpDrainContext = {
    attentionState: "idle", status: "running", sessionId: "worker",
    dispatch(_, requestId) {
      ids.push(requestId);
      if (ids.length === 1) throw new Error("Lost delivery reply");
      return { requestId, state: "delivered", seq: 2 };
    },
  };
  await assert.rejects(open().tryDrain("work", context), /Lost delivery reply/);
  await assert.rejects(open().tryDrain("work", { ...context, sessionId: "different" }), /unconfirmed/);
  assert.throws(() => open().remove("work", item.id), /confirmation/);
  assert.equal(await open().tryDrain("work", { ...context, fuseOpen: true }), undefined);
  assert.equal((await open().tryDrain("work", context))?.status, "dispatched");
  assert.equal(await open().tryDrain("work", context), undefined);
  assert.deepEqual(ids, [item.id, item.id]);
});

test("only a confirmed dead session releases a prior claim and concurrent drains preserve new items", async t => {
  const root = scratch(t), key = randomBytes(32);
  const open = () => new FollowUpQueueService(root, key);
  const item = open().enqueue("work", "first", { requestId: "one", text: "retry me" });
  const sent: string[] = [];
  const context: FollowUpDrainContext = {
    sessionId: "next", status: "running", attentionState: "idle",
    dispatch(_, requestId) { sent.push(requestId); },
  };
  await assert.rejects(open().tryDrain("work", {
    ...context, sessionId: "first", dispatch: () => ({ requestId: "wrong", state: "delivered", seq: 1 }),
  }), /Unconfirmed/);
  await assert.rejects(open().tryDrain("work", { ...context, isSessionLive: () => true }), /unconfirmed/);
  await assert.rejects(open().tryDrain("work", {
    ...context, isSessionLive: async () => { throw new Error("No status"); },
  }), /No status/);
  assert.throws(() => open().remove("work", item.id), /confirmation/);
  const retry = () => open().tryDrain("work", {
    ...context,
    async isSessionLive(id) {
      assert.equal(id, "first");
      open().enqueue("work", "next", { requestId: "two", text: "while checking" });
      return false;
    },
  });
  await Promise.all([retry(), retry()]);
  assert.deepEqual(sent, [item.id]);
  assert.deepEqual(open().list("work", "next", {}).items.map(row => [row.requestId, row.status]),
    [["one", "dispatched"], ["two", "queued"]]);
});

test("purge removes both sides of a delivery and releases claims without deleting other sessions' items", async t => {
  const root = scratch(t), key = randomBytes(32);
  const open = () => new FollowUpQueueService(root, key);
  const file = join(root, "followups", "work.sealed");
  const enqueue = (sessionId: string, requestId: string) => open().enqueue("work", sessionId, { requestId, text: requestId });
  enqueue("keep", "delivered-to-old");
  const context: FollowUpDrainContext = { sessionId: "old", status: "running", attentionState: "idle", dispatch() {} };
  await open().tryDrain("work", context);
  const pending = enqueue("keep", "unconfirmed");
  enqueue("old", "created-by-old");
  await assert.rejects(open().tryDrain("work", {
    ...context, dispatch() { throw new Error("Lost reply"); },
  }), /Lost reply/);
  open().purgeSession("work", "old");
  assert.deepEqual(open().list("work", "keep", {}).items, [pending]);
  assert.equal(open().remove("work", pending.id).status, "cancelled");
  open().purgeSession("work", "keep");
  assert.equal(existsSync(file), false);
  enqueue("keep", "another");
  open().purgeSession("work");
  open().purgeSession("work");
  assert.equal(existsSync(file), false);
});

test("dispatch refusals release the claim for edits and cancellation while uncertain delivery stays fenced", async t => {
  const root = scratch(t), key = randomBytes(32);
  const open = () => new FollowUpQueueService(root, key);
  const refuse = (error: Error) => open().tryDrain("thread", {
    sessionId: "worker", status: "running", attentionState: "idle", dispatch() { throw error; },
  });
  const errors = [
    ...["prompt-open", "control-busy", "control-lost", "unsupported", "ENOENT"].map(code => Object.assign(new Error(code), { code })),
    ...[400, 403, 404, 409].map(status => new ContentError("Refused", status)),
    new Error("Worker not running"), new Error("Multiline paste disabled"),
  ];
  for (const [i, error] of errors.entries()) {
    const item = open().enqueue("thread", "worker", { requestId: String(i), text: "queued" });
    assert.equal(await refuse(error), undefined);
    assert.equal(open().update("thread", item.id, { revision: 2, text: "editable" }).text, "editable");
    assert.equal(open().remove("thread", item.id).status, "cancelled");
  }
  const last = open().enqueue("thread", "worker", { requestId: "last", text: "uncertain" });
  await assert.rejects(refuse(new ContentError("Unconfirmed follow-up delivery")), /Unconfirmed/);
  assert.throws(() => open().remove("thread", last.id), /confirmation/);
});

test("seeded queue and uptime operations survive restarts and delivery refusals", async t => {
  const root = scratch(t), key = randomBytes(32);
  t.diagnostic("queue and uptime seed " + seed);
  const rng = rand(seed);
  const expected = new Map<string, string>();
  const delivered = new Set<string>();
  const slots = new Set<number>();
  const checkQueue = (items: FollowUpItem[]) => {
    assert.deepEqual(items.map(item => [item.requestId, item.text]), [...expected], "one ordered row per request");
    assert.deepEqual(new Set(items.filter(item => item.status === "dispatched").map(item => item.requestId)), delivered,
      "dispatch receipts match accepted input");
  };
  let slot = 0;
  const checkHours = (hours: number) => {
    const observed = [...slots].filter(value => slot - value < 96).length;
    assert.equal(hours * 4, observed, "active buckets expire once");
  };
  for (let i = 0; i < 120; i++) {
    const queue = new FollowUpQueueService(root, key);
    const requestId = "request-" + rng.int(1, 30);
    const text = "input " + i;
    queue.enqueue("work", "current", { requestId, text });
    if (!expected.has(requestId)) expected.set(requestId, text);
    const pause = rng.chance(0.35), refuse = rng.chance(0.2);
    const next = [...expected.keys()].find(id => !delivered.has(id));
    const drain = queue.tryDrain("work", {
      sessionId: "current", status: "running", attentionState: "idle", haltEngaged: pause,
      dispatch(item) {
        assert.equal(pause, false);
        assert.equal(item.requestId, next);
        if (refuse) throw new Error("delivery refused");
        delivered.add(item.requestId);
      },
    });
    if (next && !pause && refuse) await assert.rejects(drain, /delivery refused/);
    else assert.equal((await drain)?.requestId, pause ? undefined : next);
    const items = new FollowUpQueueService(root, key).list("work", "current", {}).items;
    checkQueue(items);
    slot += rng.int(0, 3);
    if (rng.chance(0.8)) {
      slots.add(slot);
      new HostUptimeTracker(root, key).recordHeartbeat(slot * slotMs);
    }
    const hours = new HostUptimeTracker(root, key).view("local", slot * slotMs).activeHours24h;
    checkHours(hours);
    if (!i) {
      assert.throws(() => checkQueue([...items, items[0]]), /one ordered row/);
      assert.throws(() => checkQueue([{ ...items[0], status: delivered.size ? "queued" : "dispatched" }]), /dispatch receipts/);
      assert.throws(() => checkHours(hours + 0.25), /active buckets/);
    }
  }
});
