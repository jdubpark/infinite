import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkTrace, type Scenario } from "../../packages/host/src/conformance/check.js";
import { MemoryTraceSink, type TraceStep } from "../../packages/host/src/conformance/trace.js";
import { deliveryReviewLineageAtBase } from "../../packages/host/src/delivery-review.js";
import type { ProjectSourceService } from "../../packages/host/src/project-source.js";
import { digest } from "../../packages/host/src/team-kernel.js";
import type { TeamDelivery, TeamMember, TeamModelProfile, TeamReport } from "../../packages/host/src/team-types.js";
import { prepareMemberWorkspace } from "../../packages/host/src/team-workspace.js";
import type { Stored, TeamService } from "../../packages/host/src/teams.js";
import { schedulerFixture } from "./team-scheduler.js";

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export const PROFILES = {
  claude: { id: "writer-c", label: "Model C", provider: "claude", model: "claude-opus", effort: "high" },
  gpt: { id: "writer-g", label: "Model G", provider: "codex", model: "gpt-6", effort: "high" },
  gemini: { id: "writer-m", label: "Model M", provider: "antigravity", model: "gemini-4-pro", effort: "high" },
} satisfies Record<string, TeamModelProfile>;
export type Family = keyof typeof PROFILES;

export type ServiceInternals = {
  record(id: string): Stored;
  consume(stored: Stored, member: TeamMember): void;
  check(stored: Stored): void;
  launch(stored: Stored, member: TeamMember): Promise<void>;
  save(stored: Stored): void;
  assertDelivery(stored: Stored): void;
  startPublication(stored: Stored): boolean;
  switchLimitedMember(stored: Stored, member: TeamMember, limit: { provider: "codex" | "claude"; limit: "usage"; confidence: "corroborated"; message: string; at: string; seq: number }): Promise<void>;
  launcher: { holdAutomaticMerge(stored: Stored, queued?: TeamMember): boolean };
};

export const internals = (service: TeamService) => service as unknown as ServiceInternals;

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

export function createGitHarness(options: { mode?: "merge" | "pr"; withRemote?: boolean; withMovedBaseSource?: boolean } = {}) {
  const mode = options.mode ?? "merge";
  const f = schedulerFixture();
  const extraDirs: string[] = [];
  const sink = new MemoryTraceSink();
  let pendingAuthor: Family | undefined;
  const origRecord = sink.record.bind(sink);
  sink.record = (machine, entity, kind, payload) => {
    if (kind === "git.integrate" && pendingAuthor) {
      sink.harness("git-delivery", entity, "git.authored", { head: payload.headAfter as string, family: pendingAuthor });
      pendingAuthor = undefined;
    }
    origRecord(machine, entity, kind, payload);
  };

  let nowMs = Date.now();
  const delivery: TeamDelivery = { mode, repository: "example/app", baseBranch: "main" };
  const branch = `infinite/team-conf-${f.run.id.slice(0, 8)}`;
  f.run.branch = branch;
  f.run.members = [];
  f.run.headCommit = f.run.baseCommit;
  f.run.delivery = structuredClone(delivery);
  f.config.agents = {
    codex: { command: "codex", args: [] },
    claude: { command: "claude", args: [] },
  };
  f.config.projects[0]!.team = {
    checks: [{ command: process.execPath, args: ["-e", "0"] }],
    delivery: structuredClone(delivery),
  };

  let remoteDir: string | undefined;
  if (options.withRemote) {
    remoteDir = mkdtempSync(join(tmpdir(), "infinite-conf-remote-"));
    extraDirs.push(remoteDir);
    git(remoteDir, "init", "--bare");
    f.config.source = { remoteOverrides: { fixture: remoteDir } };
    (f.config.teams as { publishHeads?: boolean }).publishHeads = true;
  } else {
    (f.config.teams as { publishHeads?: boolean }).publishHeads = false;
  }

  let mirrorDir: string | undefined;
  let upstreamDir: string | undefined;
  let mirrorHead = f.run.baseCommit;
  let sourceService: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> | undefined;
  if (options.withMovedBaseSource) {
    upstreamDir = mkdtempSync(join(tmpdir(), "infinite-conf-up-"));
    mirrorDir = mkdtempSync(join(tmpdir(), "infinite-conf-mir-"));
    extraDirs.push(upstreamDir, mirrorDir);
    git(upstreamDir, "clone", "--no-hardlinks", f.run.workspace, upstreamDir);
    git(mirrorDir, "clone", "--bare", upstreamDir, mirrorDir);
    mirrorHead = git(mirrorDir, "rev-parse", "refs/heads/main");
    const status = () => ({ mode: "github" as const, repository: "example/app", baseBranch: "main", mirrorHead });
    sourceService = {
      refresh: async () => status(),
      mirrorPath: () => mirrorDir!,
      isGithub: () => true,
      status,
    } as Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status">;
  }

  f.writeTeam({ deliveryReviewLineage: deliveryReviewLineageAtBase(f.run.baseCommit) });
  sink.harness("git-delivery", f.run.id, "git.policy-set", { policyDigest: digest(delivery), mode });

  let service = f.openTeam({ tracer: sink, source: sourceService, now: () => nowMs });
  let stored = internals(service).record(f.run.id);
  let stepCounter = 0;

  async function settle() {
    const until = Date.now() + 20_000;
    while (stored.pending && !stored.pending.failure && Date.now() < until) await delay(10);
    assert.equal(stored.pending, undefined, `unresolved pending op: ${JSON.stringify(stored.pending?.failure)}`);
    await service.idle();
  }

  async function prepareAuthorMember(family: Family, fileName?: string) {
    stepCounter += 1;
    const id = randomUUID();
    const base = stored.run.headCommit!;
    const cwd = await prepareMemberWorkspace(stored.run.workspace, id, base);
    const path = fileName ?? `file-${stepCounter}.txt`;
    const member: TeamMember = {
      runId: stored.run.id,
      memberId: id,
      revision: stored.run.revision,
      role: "implementer",
      taskId: `task-${stepCounter}`,
      provider: PROFILES[family].provider,
      modelProfile: PROFILES[family],
      sessionId: randomUUID(),
      title: `implementer: task-${stepCounter}`,
      status: "stopped",
      cwd,
      baseCommit: base,
      prompt: "Implement",
      cursor: 0,
      stopRequestId: randomUUID(),
      report: { kind: "result", summary: "Done." },
    };
    stored.run.tasks.push({
      id: member.taskId!,
      title: "Change",
      instructions: "Write file",
      paths: [path],
      dependsOn: [],
      status: "running",
      revision: stored.run.revision,
      memberId: id,
    });
    stored.run.members.push(member);
    writeFileSync(join(cwd, path), `content-${stepCounter}\n`);
    return member;
  }

  async function authorAndIntegrate(family: Family, fileName?: string) {
    const member = await prepareAuthorMember(family, fileName);
    pendingAuthor = family;
    internals(service).consume(stored, member);
    await settle();
    return stored.run.headCommit!;
  }

  async function runCheck() {
    internals(service).check(stored);
    await settle();
  }

  async function review(family: Family, verdict: "approved" | "changes-requested" = "approved") {
    const id = randomUUID();
    const base = stored.run.headCommit!;
    const cwd = await prepareMemberWorkspace(stored.run.workspace, id, base);
    const member: TeamMember = {
      runId: stored.run.id,
      memberId: id,
      revision: stored.run.revision,
      role: "reviewer",
      provider: PROFILES[family].provider,
      modelProfile: PROFILES[family],
      sessionId: randomUUID(),
      title: "reviewer",
      status: "stopped",
      cwd,
      baseCommit: base,
      prompt: "Review",
      cursor: 0,
      stopRequestId: randomUUID(),
      report: { kind: "review", verdict, summary: "Reviewed." },
    };
    stored.run.members.push(member);
    internals(service).consume(stored, member);
    await settle();
    return member;
  }

  async function queueDeliveryMember(): Promise<TeamMember> {
    const id = randomUUID();
    const base = stored.run.headCommit!;
    const cwd = await prepareMemberWorkspace(stored.run.workspace, id, base);
    const member: TeamMember = {
      runId: stored.run.id,
      memberId: id,
      revision: stored.run.revision,
      role: "delivery",
      provider: "codex",
      modelProfile: PROFILES.gpt,
      sessionId: randomUUID(),
      title: "delivery",
      status: "queued",
      cwd,
      baseCommit: base,
      prompt: "Deliver",
      cursor: 0,
      stopRequestId: randomUUID(),
    };
    stored.run.members.push(member);
    return member;
  }

  async function launchDelivery(member: TeamMember) {
    await internals(service).launch(stored, member);
  }

  function makeMergeReport(member: TeamMember, prNumber = 42): Extract<TeamReport, { kind: "delivery" }> {
    const mergeCommit = git(
      member.cwd,
      "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid",
      "commit-tree",
      git(member.cwd, "rev-parse", "HEAD^{tree}"),
      "-p", member.baseCommit,
      "-m", "Merge PR",
    );
    git(member.cwd, "update-ref", "refs/heads/merged-pr", mergeCommit);
    return {
      kind: "delivery",
      headCommit: member.baseCommit,
      pullRequestUrl: `https://github.com/example/app/pull/${prNumber}`,
      mergeCommit,
      summary: "Merged.",
    };
  }

  async function deliverMerge(member: TeamMember, prNumber = 42) {
    const report = makeMergeReport(member, prNumber);
    member.status = "stopped";
    member.report = report;
    internals(service).consume(stored, member);
    await settle();
    return report.mergeCommit;
  }

  async function deliverPr(member: TeamMember, prNumber = 77) {
    member.status = "stopped";
    member.report = {
      kind: "pull-request",
      headCommit: member.baseCommit,
      pullRequestUrl: `https://github.com/example/app/pull/${prNumber}`,
      summary: "Opened PR.",
    };
    internals(service).consume(stored, member);
    await settle();
  }

  async function reconcile(member: TeamMember, report: Extract<TeamReport, { kind: "delivery-reconciliation" }>) {
    member.status = "stopped";
    member.report = report;
    internals(service).consume(stored, member);
    await settle();
  }

  function blockSaves(predicate?: (target: Stored) => boolean): () => void {
    const target = internals(service);
    const origSave = target.save.bind(service);
    target.save = (candidate: Stored) => {
      if (!predicate || predicate(candidate)) throw new Error("simulated save failure");
      origSave(candidate);
    };
    return () => { target.save = origSave; };
  }

  async function crashAndRestart(point: string, mutateSaved?: (saved: Stored) => void) {
    await service.close();
    sink.harness("host", "host", "host.crash", { point });
    if (mutateSaved) {
      const saved = f.readRecord<Stored>("team", f.run.id);
      mutateSaved(saved);
      f.writeRecord("team", f.run.id, saved);
    }
    sink.harness("host", "host", "host.restart", {});
    service = f.openTeam({ tracer: sink, source: sourceService, now: () => nowMs });
    stored = internals(service).record(f.run.id);
  }

  function moveUpstreamMain(fileName: string) {
    assert.ok(upstreamDir && mirrorDir);
    writeFileSync(join(upstreamDir, fileName), "upstream move\n");
    git(upstreamDir, "add", "--", fileName);
    git(upstreamDir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", `Move ${fileName}`);
    git(mirrorDir, "fetch", "--no-tags", "--", upstreamDir, "+refs/heads/main:refs/heads/main");
    mirrorHead = git(mirrorDir, "rev-parse", "refs/heads/main");
    return mirrorHead;
  }

  return {
    f,
    sink,
    get service() { return service; },
    get stored() { return stored; },
    get remoteDir() { return remoteDir; },
    readDisk: () => f.readRecord<Stored>("team", f.run.id),
    advance(ms: number) { nowMs += ms; },
    setPolicy(next: TeamDelivery) {
      f.config.projects[0]!.team!.delivery = structuredClone(next);
      sink.harness("git-delivery", f.run.id, "git.policy-set", { policyDigest: digest(next), mode: next.mode });
    },
    prepareAuthorMember,
    authorAndIntegrate,
    runCheck,
    review,
    queueDeliveryMember,
    launchDelivery,
    makeMergeReport,
    deliverMerge,
    deliverPr,
    reconcile,
    blockSaves,
    crashAndRestart,
    moveUpstreamMain,
    async publishNow() {
      internals(service).startPublication(stored);
      await service.idle();
    },
    async close() {
      await service.close();
      f.close();
      for (const dir of extraDirs) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function assertPass(steps: readonly TraceStep[], scenario: Scenario, label: string) {
  const result = checkTrace(steps, scenario);
  assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
}

export function assertFail(steps: readonly TraceStep[], scenario: Scenario, expectedClass: string, expectedRule: string, label: string) {
  const result = checkTrace(steps, scenario);
  assert.equal(result.ok, false, `${label}: expected ${expectedClass} ${expectedRule}, got ok`);
  assert.equal(result.failure.class, expectedClass, `${label}: got ${JSON.stringify(result.failure)}`);
  assert.equal(result.failure.rule, expectedRule, `${label}: got ${JSON.stringify(result.failure)}`);
}
