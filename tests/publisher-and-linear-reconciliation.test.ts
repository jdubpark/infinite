import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinearService } from "../packages/host/src/linear.js";
import { TeamPublisher, inspectRemoteRef, type PublisherHost } from "../packages/host/src/team-publisher.js";
import { TeamRestore, type RestoreHost } from "../packages/host/src/team-restore.js";
import type { Stored } from "../packages/host/src/teams.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";
import { unseal, writeSealed } from "../packages/host/src/vault.js";
import { WorkChangeBus } from "../packages/host/src/work-change-bus.js";
import { startLinearServer } from "./fixtures/linear-server.js";
import { waitFor } from "./helpers.js";

const git = (cwd: string, ...args: string[]) => execFileSync(
  "git",
  ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
).trim();

function makeMinimalRun(runId: string, workspace: string, branch: string, baseCommit: string, headCommit: string): TeamRun {
  const nowIso = new Date().toISOString();
  return {
    id: runId,
    projectId: "proj-1",
    provider: "claude",
    title: "Reconcile publish",
    objective: "Verify pre-push intent",
    status: "verifying",
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
    branch,
    workspace,
    baseCommit,
    headCommit,
    members: [],
    tasks: [],
    checks: [],
    steering: [],
    decisions: [],
    events: [],
  } as unknown as TeamRun;
}

test("H7 TeamPublisher persists actual destination and expectedRemoteCommit to real .sealed state, reconciles across restart, handles sibling branch and unexpected remote commit hold", { timeout: 30000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "inf-pub-reconcile-"));
  const remoteBare = join(root, "remote.git");
  const workspace = join(root, "workspace");
  const teamsDir = join(root, "state", "teams");
  const hookMarker = join(root, "push-count.log");
  const key = randomBytes(32);
  mkdirSync(remoteBare, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(teamsDir, { recursive: true });

  const pushCount = () => existsSync(hookMarker)
    ? readFileSync(hookMarker, "utf8").trim().split("\n").filter(Boolean).length
    : 0;

  try {
    git(remoteBare, "init", "--bare");
    const preReceiveHook = join(remoteBare, "hooks", "pre-receive");
    writeFileSync(preReceiveHook, `#!/bin/sh\necho push >> "${hookMarker}"\nexit 0\n`);
    chmodSync(preReceiveHook, 0o755);

    git(workspace, "init", "--initial-branch=main");
    writeFileSync(join(workspace, "file.txt"), "base\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "base");
    const baseCommit = git(workspace, "rev-parse", "HEAD");
    const branch = "team/pub-reconcile";
    git(workspace, "checkout", "-b", branch);
    writeFileSync(join(workspace, "file.txt"), "commit-1\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "commit 1");
    const commit1 = git(workspace, "rev-parse", "HEAD");

    const runId = randomUUID();
    const sealedPath = join(teamsDir, `${runId}.sealed`);
    const config = {
      stateDir: join(root, "state"),
      projects: [{ id: "proj-1", name: "Proj 1", path: workspace, source: { mode: "github", repository: "example/repo", baseBranch: "main" } }],
      source: { remoteOverrides: { "proj-1": remoteBare } },
      teams: { publishHeads: true },
    } as unknown as Config;

    const saveLog: { hadIntent: boolean; intentBranch?: string; expectedRemoteCommit?: string | null; hadPublication: boolean }[] = [];
    const traceEvents: { kind: string; payload: Record<string, unknown> }[] = [];

    const makeHost = (stored: Stored): PublisherHost => ({
      records: new Map([[runId, stored]]),
      config,
      options: {},
      tracer: {
        enabled: true,
        record(_machine, _entity, kind, payload) {
          traceEvents.push({ kind, payload });
        },
      },
      save(record) {
        writeSealed(sealedPath, key, `team:${record.run.id}`, record);
        saveLog.push({
          hadIntent: Boolean(record.run.publicationIntent),
          intentBranch: record.run.publicationIntent?.branch,
          expectedRemoteCommit: record.run.publicationIntent?.expectedRemoteCommit,
          hadPublication: Boolean(record.run.publication?.commit),
        });
      },
      event(record, text) {
        record.run.events.push({ at: new Date().toISOString(), text });
      },
      enqueue(_id, fn) {
        return Promise.resolve().then(fn);
      },
      retentionNow: () => new Date().toISOString(),
    });

    const reloadFromDisk = (): Stored => {
      const restore = new TeamRestore({
        directory: teamsDir,
        key,
        diag: { warnUnexpected() {} },
      } as unknown as RestoreHost);
      const parsedRun = restore.sealedRun(runId);
      assert.ok(parsedRun, "TeamRestore.sealedRun must parse persisted team with publicationIntent");
      const rawStored = unseal<Stored>(key, `team:${runId}`, readFileSync(sealedPath, "utf8"));
      return { ...rawStored, run: parsedRun };
    };

    const stored1: Stored = { run: makeMinimalRun(runId, workspace, branch, baseCommit, commit1), receipts: {} };
    writeSealed(sealedPath, key, `team:${runId}`, stored1);
    const publisher1 = new TeamPublisher(makeHost(stored1));
    assert.equal(publisher1.startPublication(stored1), true);
    await Promise.all([...publisher1.publicationTasks]);

    assert.ok(saveLog.length >= 2);
    assert.equal(saveLog[0]!.hadIntent, true, "publicationIntent must be persisted before push");
    assert.equal(saveLog[0]!.expectedRemoteCommit, null, "initial push must record expectedRemoteCommit: null");
    assert.equal(saveLog[0]!.hadPublication, false);
    assert.equal(stored1.run.publication?.commit, commit1);
    assert.equal(stored1.run.publicationIntent, undefined);
    assert.equal(pushCount(), 1);

    writeFileSync(join(workspace, "file.txt"), "commit-2\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "commit 2");
    const commit2 = git(workspace, "rev-parse", "HEAD");
    git(workspace, "push", remoteBare, `HEAD:refs/heads/${branch}`);
    const pushesBeforeRecovery = pushCount();

    const inspection = await inspectRemoteRef(workspace, remoteBare, branch);
    assert.equal(inspection.ok, true);
    if (inspection.ok) assert.equal(inspection.commit, commit2);

    const diskBeforeRestart = reloadFromDisk();
    diskBeforeRestart.run.headCommit = commit2;
    diskBeforeRestart.run.publication = undefined;
    diskBeforeRestart.run.publicationIntent = {
      operationId: randomUUID(),
      repository: "example/repo",
      branch,
      commit: commit2,
      expectedRemoteCommit: commit1,
      startedAt: new Date().toISOString(),
    };
    writeSealed(sealedPath, key, `team:${runId}`, diskBeforeRestart);

    const restartedStored = reloadFromDisk();
    assert.equal(restartedStored.run.publicationIntent?.expectedRemoteCommit, commit1);
    traceEvents.length = 0;
    const publisher2 = new TeamPublisher(makeHost(restartedStored));
    assert.equal(publisher2.startPublication(restartedStored), true);
    await Promise.all([...publisher2.publicationTasks]);

    assert.equal(pushCount(), pushesBeforeRecovery, "crash recovery must reconcile landed commit via ls-remote without duplicate push");
    assert.equal(restartedStored.run.publication?.commit, commit2);
    assert.equal(restartedStored.run.publicationIntent, undefined);
    assert.ok(traceEvents.some(e => e.kind === "reconciled-already-landed"));

    writeFileSync(join(workspace, "file.txt"), "commit-3-sibling\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "commit 3");
    const commit3 = git(workspace, "rev-parse", "HEAD");
    git(workspace, "checkout", "-b", "other-diverge", baseCommit);
    writeFileSync(join(workspace, "other.txt"), "diverged\n");
    git(workspace, "add", "other.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "diverged");
    const divergedCommit = git(workspace, "rev-parse", "HEAD");
    git(workspace, "push", "--force", remoteBare, `HEAD:refs/heads/${branch}`);
    git(workspace, "checkout", branch);

    const siblingStored = reloadFromDisk();
    siblingStored.run.headCommit = commit3;
    siblingStored.run.publication = {
      repository: "example/repo",
      branch,
      commit: commit2,
      publishedAt: new Date().toISOString(),
    };
    siblingStored.run.publicationIntent = undefined;
    writeSealed(sealedPath, key, `team:${runId}`, siblingStored);

    saveLog.length = 0;
    const pushesBeforeSibling = pushCount();
    const publisher3 = new TeamPublisher(makeHost(siblingStored));
    assert.equal(publisher3.startPublication(siblingStored), true);
    await Promise.all([...publisher3.publicationTasks]);
    const siblingIntentSave = saveLog.find(entry => entry.hadIntent && entry.intentBranch && entry.intentBranch !== branch);
    assert.ok(siblingIntentSave, "H7 sibling branch push must persist actual sibling branch in publicationIntent before push");
    assert.equal(siblingIntentSave!.expectedRemoteCommit, null, "H7 sibling branch must persist expectedRemoteCommit: null");
    assert.equal(siblingStored.run.publication?.commit, commit3);
    assert.notEqual(siblingStored.run.publication?.branch, branch);
    assert.equal(pushCount(), pushesBeforeSibling + 1);

    writeFileSync(join(workspace, "file.txt"), "commit-4-unpushed\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "commit 4");
    const commit4 = git(workspace, "rev-parse", "HEAD");

    const holdStored = reloadFromDisk();
    holdStored.run.headCommit = commit4;
    holdStored.run.publication = undefined;
    holdStored.run.publicationIntent = {
      operationId: randomUUID(),
      repository: "example/repo",
      branch,
      commit: commit4,
      expectedRemoteCommit: commit1,
      startedAt: new Date().toISOString(),
    };
    writeSealed(sealedPath, key, `team:${runId}`, holdStored);

    const pushesBeforeHold = pushCount();
    const publisher4 = new TeamPublisher(makeHost(holdStored));
    assert.equal(publisher4.startPublication(holdStored), true);
    await Promise.all([...publisher4.publicationTasks]);
    assert.equal(pushCount(), pushesBeforeHold, "H7 unexpected remote commit must hold without pushing");
    assert.equal(holdStored.run.publication?.commit, undefined, "H7 held publication must not falsely mark published");
    assert.equal(holdStored.run.publication?.failure?.category, "rejected", "H7 held publication must record rejection failure");
    assert.ok(holdStored.run.publicationIntent, "H7 held publication must retain publicationIntent for operator review");
    assert.equal(divergedCommit.length, 40);

    writeFileSync(join(workspace, "file.txt"), "commit-5-crash-window\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "commit 5");
    const commit5 = git(workspace, "rev-parse", "HEAD");
    const crashBranch = "team/pub-crash-window";
    const crashStored = reloadFromDisk();
    crashStored.run.branch = crashBranch;
    crashStored.run.headCommit = commit5;
    crashStored.run.publication = undefined;
    crashStored.run.publicationIntent = undefined;
    writeSealed(sealedPath, key, `team:${runId}`, crashStored);

    let crashEnqueueCount = 0;
    const crashHost: PublisherHost = {
      ...makeHost(crashStored),
      enqueue(_id, fn) {
        crashEnqueueCount += 1;
        if (crashEnqueueCount === 2) {
          return Promise.reject(new Error("simulated-crash-before-settlement"));
        }
        return Promise.resolve().then(fn);
      },
    };
    const pushesBeforeCrash = pushCount();
    const publisherCrash = new TeamPublisher(crashHost);
    assert.equal(publisherCrash.startPublication(crashStored), true);
    await Promise.all([...publisherCrash.publicationTasks]);
    assert.equal(pushCount(), pushesBeforeCrash + 1, "M9 commit 5 actually pushed before simulated crash");

    const diskAfterCrash = reloadFromDisk();
    assert.equal(diskAfterCrash.run.publicationIntent?.commit, commit5, "M9 real crash between saveIntent and settlement leaves publicationIntent on disk");
    assert.equal(diskAfterCrash.run.publication?.commit, undefined);
    traceEvents.length = 0;
    const publisherAfterCrash = new TeamPublisher(makeHost(diskAfterCrash));
    assert.equal(publisherAfterCrash.startPublication(diskAfterCrash), true);
    await Promise.all([...publisherAfterCrash.publicationTasks]);
    assert.equal(pushCount(), pushesBeforeCrash + 1, "M9 recovery after real crash reconciles without duplicate push");
    assert.equal(diskAfterCrash.run.publication?.commit, commit5);
    assert.equal(diskAfterCrash.run.publicationIntent, undefined);
    assert.ok(traceEvents.some(e => e.kind === "reconciled-already-landed"));

    writeFileSync(join(workspace, "file.txt"), "commit-6-moved-head\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "commit 6");
    const commit6 = git(workspace, "rev-parse", "HEAD");
    const movedStored = reloadFromDisk();
    movedStored.run.branch = "team/pub-moved-head";
    movedStored.run.headCommit = commit6;
    movedStored.run.publication = undefined;
    movedStored.run.publicationIntent = {
      operationId: randomUUID(),
      repository: "example/repo",
      branch: crashBranch,
      commit: commit5,
      expectedRemoteCommit: null,
      startedAt: new Date().toISOString(),
    };
    writeSealed(sealedPath, key, `team:${runId}`, movedStored);
    traceEvents.length = 0;
    const publisherMoved = new TeamPublisher(makeHost(movedStored));
    assert.equal(publisherMoved.startPublication(movedStored), true);
    await Promise.all([...publisherMoved.publicationTasks]);
    const priorLsRemote = traceEvents.find(e => e.kind === "ls-remote" && e.payload.branch === crashBranch);
    assert.ok(priorLsRemote, "M7 must inspect priorIntent.branch before overwriting intent when headCommit moved");
    assert.equal(movedStored.run.publication?.commit, commit6);
    assert.equal(movedStored.run.publicationIntent, undefined);

    writeFileSync(join(workspace, "file.txt"), "commit-7-concurrent\n");
    git(workspace, "add", "file.txt");
    git(workspace, "-c", "user.name=Example Dev", "-c", "user.email=dev@example.invalid", "commit", "-m", "commit 7");
    const commit7 = git(workspace, "rev-parse", "HEAD");
    const staleStored = reloadFromDisk();
    staleStored.run.branch = "team/pub-stale-abort";
    staleStored.run.headCommit = commit6;
    staleStored.run.publication = undefined;
    staleStored.run.publicationIntent = undefined;
    writeSealed(sealedPath, key, `team:${runId}`, staleStored);
    const pushesBeforeStale = pushCount();
    const baseStaleHost = makeHost(staleStored);
    let mutatedOnIntent = false;
    const staleHost: PublisherHost = {
      ...baseStaleHost,
      save(record) {
        baseStaleHost.save(record);
        if (!mutatedOnIntent && record.run.publicationIntent?.commit === commit6) {
          mutatedOnIntent = true;
          record.run.headCommit = commit7;
        }
      },
    };
    const publisherStale = new TeamPublisher(staleHost);
    assert.equal(publisherStale.startPublication(staleStored), true);
    await Promise.all([...publisherStale.publicationTasks]);
    assert.equal(pushCount(), pushesBeforeStale, "M7 concurrent headCommit change after saveIntent must abort before pushing stale commit");
    assert.equal(staleStored.run.publication?.failure, undefined, "M7 aborted stale publish must not record bogus failure");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("H7 LinearService recovers issueCreate, commentCreate, retitle, labelAttemptedVersion, and cached-label recovery with exact provider mutation counts", { timeout: 45000 }, async () => {
  const linear = await startLinearServer();
  const root = mkdtempSync(join(tmpdir(), "inf-linear-reconcile-"));
  const apiKeyFile = join(root, "linear-key");
  writeFileSync(apiKeyFile, linear.apiKey, { mode: 0o600 });
  const config = {
    stateDir: join(root, "state"),
    linear: { apiKeyFile, endpoint: linear.endpoint },
    projects: [{ id: "proj-lin", name: "Proj Linear", path: root, linear: { teamId: linear.teamId } }],
  } as unknown as Config;
  const key = randomBytes(32);
  const bus = new WorkChangeBus();
  const run = {
    id: randomUUID(),
    projectId: "proj-lin",
    title: "Initial title",
    objective: "Verify Linear crash recovery.",
    status: "implementing",
    revision: 1,
    members: [],
    checks: [],
    steering: [],
    decisions: [],
  } as unknown as TeamRun;

  const services = new Set<LinearService>();
  const makeService = () => {
    const svc = new LinearService(config, key);
    svc.useChangeBus(bus);
    services.add(svc);
    return svc;
  };
  let service = makeService();
  const restart = () => {
    service.close();
    service = makeService();
    service.start();
  };

  try {
    linear.dropNextResponse("InfiniteLinearIssueCreate");
    service.updateTeam(run, true);
    service.start();
    await waitFor(async () => linear.lostResponses.length, count => count === 1, 10000);
    linear.restore();
    restart();
    await waitFor(async () => service.getTeam(run.id)?.status, status => status === "synced", 15000);
    assert.equal(linear.issues.size, 1, "issueCreate crash recovery must not create a duplicate issue");
    assert.equal(linear.calls.filter(c => c.operation === "InfiniteLinearIssueCreate").length, 1);

    linear.dropNextResponse("InfiniteLinearCommentCreate", "Status: ready-for-review");
    run.status = "ready-for-review";
    run.revision += 1;
    service.updateTeam(run, true);
    await waitFor(async () => linear.lostResponses.length, count => count === 2, 10000);
    linear.restore();
    restart();
    await waitFor(async () => linear.comments.size, size => size >= 1, 15000);
    assert.equal(
      linear.calls.filter(call => call.operation === "InfiniteLinearCommentCreate").length,
      1,
      "commentCreate crash recovery must reconcile existing comment without duplicate mutation",
    );

    linear.holdNextTitleUpdate();
    run.title = "Retitled after crash";
    run.revision += 1;
    service.updateTeam(run, true);
    await waitFor(async () => linear.calls.some(call => call.operation === "InfiniteLinearIssueUpdate"), Boolean, 10000);
    linear.commitHeldTitleUpdate();
    restart();
    await waitFor(async () => service.getTeam(run.id)?.issue?.title, title => title === "Retitled after crash", 15000);

    const heldLabel = linear.holdNextLabelChangeAcknowledgement();
    run.status = "blocked";
    run.revision += 1;
    run.reason = "Blocked for label reconciliation";
    service.updateTeam(run, true, true);
    const labelReq = await heldLabel.applied;
    assert.equal(labelReq.operation, "InfiniteLinearIssueAddLabel");
    heldLabel.fail();

    const sealedPath = join(config.stateDir, "linear", `team-${run.id}.sealed`);
    const sealedState = unseal<{ labelAttemptedVersion?: number; label?: string }>(key, `linear:team:${run.id}`, readFileSync(sealedPath, "utf8"));
    assert.ok(typeof sealedState.labelAttemptedVersion === "number", "labelAttemptedVersion must be persisted before label mutation");

    restart();
    await waitFor(async () => {
      const state = unseal<{ label?: string }>(key, `linear:team:${run.id}`, readFileSync(sealedPath, "utf8"));
      return state.label;
    }, label => label === "added", 15000);

    assert.equal(
      linear.calls.filter(call => call.operation === "InfiniteLinearIssueAddLabel").length,
      1,
      "label reconciliation must settle via InfiniteLinearIssueLabels without duplicating issueAddLabel",
    );
    const inspectCallsAfterCrash = linear.calls.filter(call => call.operation === "InfiniteLinearIssueLabels").length;
    assert.ok(inspectCallsAfterCrash >= 1, "retry must inspect issue labels when labelAttemptedVersion matches");

    run.status = "implementing";
    run.revision += 1;
    run.reason = undefined;
    service.updateTeam(run, true, true);
    await waitFor(async () => {
      const state = unseal<{ label?: string }>(key, `linear:team:${run.id}`, readFileSync(sealedPath, "utf8"));
      return state.label;
    }, label => label === undefined, 15000);
    assert.equal(linear.calls.filter(call => call.operation === "InfiniteLinearIssueRemoveLabel").length, 1);

    const heldCachedAdd = linear.holdNextLabelChangeAcknowledgement();
    run.status = "blocked";
    run.revision += 1;
    run.reason = "Blocked again with cached label ID";
    service.updateTeam(run, true, true);
    const cachedAddReq = await heldCachedAdd.applied;
    assert.equal(cachedAddReq.operation, "InfiniteLinearIssueAddLabel");
    heldCachedAdd.fail();

    await waitFor(async () => {
      const state = unseal<{ label?: string }>(key, `linear:team:${run.id}`, readFileSync(sealedPath, "utf8"));
      return state.label;
    }, label => label === "added", 15000);

    assert.equal(
      linear.calls.filter(call => call.operation === "InfiniteLinearIssueAddLabel").length,
      2,
      "H7 cached-label recovery must reconcile via InfiniteLinearIssueLabels before retrying addLabel (no duplicate mutation)",
    );
    assert.ok(
      linear.calls.filter(call => call.operation === "InfiniteLinearIssueLabels").length > inspectCallsAfterCrash,
      "H7 cached-label recovery path must call InfiniteLinearIssueLabels",
    );
  } finally {
    bus.close();
    for (const svc of services) svc.close();
    await linear.close();
    rmSync(root, { recursive: true, force: true });
  }
});
