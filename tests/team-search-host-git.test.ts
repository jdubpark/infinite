import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { commandDigest } from "../packages/host/src/objective-input.js";
import type { SearchState } from "../packages/host/src/search-engine.js";
import { SpriteMemberWork } from "../packages/host/src/sprites/member-work.js";
import { createTeamSearchHost, type TeamSearchServiceAdapter } from "../packages/host/src/team-search-host.js";
import { TeamSearchRuntime } from "../packages/host/src/team-search-runtime.js";
import type { TeamCommand, TeamMember } from "../packages/host/src/team-types.js";
import { assertTeamPath, prepareMemberWorkspace, teamGitArgs, teamGitEnvironment } from "../packages/host/src/team-workspace.js";
import { schedulerFixture } from "./fixtures/team-scheduler.js";

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", teamGitArgs(cwd, args), { cwd, encoding: "utf8", env: teamGitEnvironment() }).trim();
}

function integrationState(cwd: string) {
  return {
    head: git(cwd, "rev-parse", "HEAD"),
    refs: git(cwd, "show-ref"),
    index: readFileSync(join(cwd, ".git", "index")),
    files: git(cwd, "status", "--porcelain"),
    value: readFileSync(join(cwd, "value"), "utf8"),
  };
}

async function fixture(t: TestContext) {
  const f = schedulerFixture();
  const { run, config } = f;
  const { workspace } = run;
  const root = dirname(workspace);
  const log = join(root, "executions");
  const check = { command: process.execPath, args: ["-e", `
    const fs = require("node:fs");
    const git = (...args) => require("node:child_process").execFileSync("git", args, { encoding: "utf8" }).trim();
    fs.appendFileSync(process.argv[1], git("rev-parse", "HEAD") + "\\n");
    process.exit(!git("remote") && fs.readFileSync("value", "utf8") === "correct" ? 0 : 1);
  `, log] };
  writeFileSync(join(workspace, "value"), "base");
  git(workspace, "add", "value");
  git(workspace, "commit", "-qm", "Base");
  const baseCommit = run.baseCommit = run.headCommit = git(workspace, "rev-parse", "HEAD");
  const task = { id: "edit", revision: run.revision, title: "Edit", instructions: "Edit value", paths: ["value"], dependsOn: [], status: "running" as const };
  run.tasks = [task];
  run.status = "implementing";
  async function member(value: string): Promise<TeamMember> {
    const cwd = await prepareMemberWorkspace(workspace, randomUUID(), baseCommit);
    writeFileSync(join(cwd, "value"), value);
    return { ...run.members[0]!, role: "implementer", taskId: task.id, memberId: randomUUID(), sessionId: randomUUID(),
      baseCommit, cwd, status: "stopped", report: { kind: "result", summary: "Edited value." } };
  }
  const good = await member("correct"), bad = await member("wrong");
  run.members = [good, bad];
  run.tasks[0]!.memberId = good.memberId;
  run.searches = [{ id: randomUUID(), mode: "live", start: "after-fail", state: "admitting", command: commandDigest(check),
    decisionKey: task.id, baseCommit, criterionId: "value", contestants: run.members.map(m => ({ memberId: m.memberId, profileId: "worker" })) }];
  const search = () => run.searches![0]!;
  const events = new EventEmitter();
  const receive = (name: string) => once(events, name, { signal: AbortSignal.timeout(15_000) });
  const host = createTeamSearchHost({
    config, memberWork: new SpriteMemberWork(), closed: false, nowMs: Date.now, prefixFor: () => undefined,
    activeWorkerCount: () => 0, freeSessionSlots: () => 0, requiredChecks: () => undefined,
    assertRunPath: (_holder, path) => assertTeamPath(root, path),
    enqueue: async (_id, work) => work(), block: (_holder, error) => events.emit("error", error),
    save: () => { if (search().state === "abandoned") events.emit("gate", "abandoned"); },
    event: () => {}, isHalted: () => false, isPending: () => false, onReleaseResult: () => {},
    runtime: () => runtime,
  } as TeamSearchServiceAdapter);
  const runtime = new class extends TeamSearchRuntime {
    override onMemberCaptured(...args: Parameters<TeamSearchRuntime["onMemberCaptured"]>) {
      super.onMemberCaptured(...args);
      events.emit("capture", args[2]);
    }
    override onGateCompleted(...args: Parameters<TeamSearchRuntime["onGateCompleted"]>) {
      if (!args[2].memberId) super.onGateCompleted(...args);
      events.emit("gate", args[2].outcome);
    }
  }(host);
  t.after(() => { host.close?.(); f.close(); });

  async function capture(m: TeamMember) {
    const result = receive("capture");
    runtime.onMemberResult(f, m);
    const [receipt] = await result;
    assert.equal(receipt.scope, "ok");
    assert.equal(receipt.empty, false);
    assert.equal(receipt.tree, git(m.cwd, "rev-parse", receipt.commit + "^{tree}"));
    return receipt.commit as string;
  }
  async function gate(commit: string, m?: TeamMember, command: TeamCommand = check, state: SearchState = search()) {
    const result = receive("gate");
    host.runCheckCommand(f, state, command, commit, m?.memberId);
    return (await result)[0];
  }
  const copies = () => readdirSync(join(root, "verification"));
  const executions = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  assert.equal(await gate(baseCommit), "fail");
  return { f, run, host, root, workspace, baseCommit, search, good, bad, capture, gate, copies, executions };
}

test("the host checks captured member commits before integration and removes settled verification copies", async t => {
  const { workspace, baseCommit, good, bad, gate, capture, executions, copies } = await fixture(t);
  const before = integrationState(workspace);
  const valid = await capture(good), invalid = await capture(bad);
  for (const commit of [valid, invalid]) {
    assert.notEqual(spawnSync("git", ["cat-file", "-e", commit], { cwd: workspace }).status, 0);
  }
  const outcomes = [await gate(valid, good), await gate(invalid, bad)];
  assert.deepEqual(integrationState(workspace), before);
  assert.deepEqual({ outcomes, executed: executions(), remaining: copies().length },
    { outcomes: ["pass", "fail"], executed: [baseCommit, valid, invalid], remaining: 0 });
});
