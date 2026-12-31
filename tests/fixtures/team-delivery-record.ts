import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fixture, git, limitLineup } from "../team-fixture.js";
import { unseal, writeSealed } from "../../packages/host/src/vault.js";
import { waitFor } from "../helpers.js";
import { digest } from "../../packages/host/src/team-kernel.js";
import { prepareMemberWorkspace } from "../../packages/host/src/team-workspace.js";
import type { TeamService } from "../../packages/host/src/teams.js";
import type { TeamMember, TeamModelProfile, TeamReport, TeamRun } from "../../packages/host/src/team-types.js";
import type { DeliveryReviewApproval, DeliveryReviewLineage } from "../../packages/host/src/delivery-review.js";
import type { ProjectSourceService } from "../../packages/host/src/project-source.js";
import { EventOutbox } from "../../packages/host/src/evidence/outbox.js";
import { EvidenceStore, evidenceDatabasePath } from "../../packages/host/src/evidence/store.js";

export type DeliveryStored = {
  run: TeamRun; fingerprint: string; receipts: Record<string, string>; prepared: boolean; root: string;
  checkHead?: string; halt?: string; deliveryAttempt?: { memberId: string; revision: number; headCommit: string };
  deliveryReviewLineage?: DeliveryReviewLineage; deliveryReviewApproval?: DeliveryReviewApproval;
  pending?: { id: string; kind: "result" | "member" | "check" | "prepare"; revision: number;
    source?: { memberId: string; role: TeamMember["role"]; cwd: string; baseCommit: string; headCommit: string; workspace: "member" | "integration" };
    failure?: { code?: string; reason: string; at: string } };
};
export const deliveryInternals = (teams: TeamService) => teams as unknown as {
  records: Map<string, DeliveryStored>; commands: Map<string, AbortController>;
  save(stored: DeliveryStored): void; step(stored: DeliveryStored): Promise<void>; consume(stored: DeliveryStored, member: TeamMember): void;
  recovery: { startAutomaticDeliveryRecovery(stored: DeliveryStored, trackingReady: boolean): Promise<boolean>;
    startAutomaticRecovery(stored: DeliveryStored, trackingReady: boolean): Promise<boolean> };
};

export async function deliveryRecord(mode: "merge" | "pr", onMerged?: (projectId: string) => void,
  source?: Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status"> | ((fixture: Awaited<ReturnType<typeof fixture>>) => Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status">),
  options: { events?: boolean; reviewLineage?: boolean } = {}) {
  const f = await fixture("delivery-fast", limitLineup, {}, { deliveryMode: mode, noServer: true });
  const id = randomUUID(), memberId = randomUUID(), branch = "infinite/team-delivery-test";
  const authorId = randomUUID(), reviewerId = randomUUID();
  git(f.source, "checkout", "-b", branch);
  const sourceService = typeof source === "function" ? source(f) : source;
  const store = options.events ? new EvidenceStore({ databasePath: evidenceDatabasePath(f.host.config.stateDir), vaultKey: readFileSync(f.host.config.keyFile) }) : undefined;
  const teams = await f.openTeamService({ onMerged, ...(sourceService ? { source: sourceService } : {}), ...(store ? { events: new EventOutbox(store) } : {}), start: false });
  const root = join(f.host.config.teams!.workspaceDir, id);
  const workspace = join(root, "integration"), members = join(root, "members"), authorCwd = join(members, authorId), cwd = join(members, memberId);
  mkdirSync(members, { recursive: true, mode: 0o700 });
  git(f.source, "clone", "--no-hardlinks", f.source, workspace);
  git(workspace, "remote", "remove", "origin");
  const baseCommit = git(workspace, "rev-parse", "HEAD");
  let author: TeamMember | undefined, reviewer: TeamMember | undefined, authorCommit: string | undefined;
  if (options.reviewLineage) {
    git(workspace, "clone", "--no-hardlinks", workspace, authorCwd);
    git(authorCwd, "remote", "remove", "origin");
    writeFileSync(join(authorCwd, "delivery-fixture.txt"), "A host-captured fixture contribution.\n");
    git(authorCwd, "add", "--", ".");
    const authorTree = git(authorCwd, "write-tree");
    authorCommit = git(authorCwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", authorTree, "-p", baseCommit, "-m", "Implement fixture contribution");
    git(workspace, "fetch", "--no-tags", "--", authorCwd, authorCommit);
    git(workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "cherry-pick", authorCommit);
    const reviewerProfile = structuredClone(limitLineup.reviewer);
    author = { runId: id, memberId: authorId, revision: 1, role: "implementer", taskId: "fixture-task", provider: "claude",
      modelProfile: { id: "haiku", label: "Claude implementer", provider: "claude", model: "claude-haiku-5-5", effort: "medium" },
      sessionId: randomUUID(), title: "implementer: fixture-task", status: "stopped", cwd: authorCwd, baseCommit, prompt: "", cursor: 0, stopRequestId: randomUUID(),
      report: { kind: "result", summary: "Captured the fixture contribution." } };
    reviewer = { runId: id, memberId: reviewerId, revision: 1, role: "reviewer", provider: reviewerProfile.provider, modelProfile: reviewerProfile,
      sessionId: randomUUID(), title: "reviewer: delivery fixture", status: "stopped", cwd: join(members, reviewerId), baseCommit: git(workspace, "rev-parse", "HEAD"), prompt: "", cursor: 0,
      stopRequestId: randomUUID(), report: { kind: "review", verdict: "approved", summary: "Reviewed the exact integration head." } };
  }
  const headCommit = git(workspace, "rev-parse", "HEAD");
  git(workspace, "clone", "--no-hardlinks", workspace, cwd);
  git(cwd, "remote", "remove", "origin");
  const at = new Date().toISOString();
  const policy = structuredClone(f.host.config.projects[0]!.team!.delivery!);
  const member: TeamMember = { runId: id, memberId, revision: 1, role: "delivery", provider: "codex", sessionId: randomUUID(),
    title: "delivery: Implement a small feature", status: "reported", cwd, baseCommit: headCommit, prompt: "", cursor: 0, stopRequestId: randomUUID(), startedAt: at };
  const run: TeamRun = { id, projectId: "rehearsal", provider: "codex", ...(options.reviewLineage ? { lineup: structuredClone(limitLineup) } : {}), title: "Implement a small feature", objective: "Record an owner-authorized delivery.",
    parallelism: 2, revision: 1, status: "delivering", createdAt: at, updatedAt: at, workspace, branch, baseCommit, headCommit,
    tasks: author && authorCommit ? [{ id: "fixture-task", title: "Fixture contribution", instructions: "Contribute a file for delivery tests.", agentProfileId: author.modelProfile!.id,
      paths: ["delivery-fixture.txt"], dependsOn: [], revision: 1, status: "integrated", memberId: authorId, commit: authorCommit }] : [],
    members: [...(author ? [author] : []), ...(reviewer ? [reviewer] : []), member], decisions: [], checks: [], steering: [], events: [], round: 0, delivery: policy,
    review: { verdict: "approved", summary: "Reviewed the exact integration head.", revision: 1 } };
  const stored: DeliveryStored = { run, fingerprint: "fixture", receipts: {}, prepared: true, root: f.host.config.teams!.workspaceDir,
    checkHead: headCommit, deliveryAttempt: { memberId, revision: 1, headCommit },
    ...(author && reviewer ? { deliveryReviewLineage: { headCommit, families: ["claude"], unknown: false },
      deliveryReviewApproval: { reviewerMemberId: reviewerId, revision: 1, round: 0, headCommit } } : {}) };
  const internals = teams as unknown as { records: Map<string, typeof stored>; consume: (record: typeof stored, member: TeamMember) => void };
  internals.records.set(id, stored);
  return { f, teams, run, member, stored, headCommit, id, store, consume(report: TeamReport) { member.report = report; internals.consume(stored, member); } };
}

export function endedSession(h: { teams: TeamService; id: string; member: TeamMember }) {
  const { member } = h, meta = (sessionId: string) => {
    if (sessionId !== member.sessionId) throw Object.assign(new Error("Session metadata is unavailable."), { code: "ENOENT" });
    return { session: { team: { runId: h.id, memberId: member.memberId, revision: member.revision, role: member.role }, cwd: member.cwd, provider: "codex", title: member.title } };
  };
  Object.assign((h.teams as unknown as { manager: object }).manager, {
    meta, stopTeamSession: async () => ({ status: "exited", seq: 0, attention: { state: "idle" } }), events: (_sessionId: string, cursor: number) => ({ cursor, events: [], more: false }),
  });
  return meta;
}

type MovedBaseSource = Pick<ProjectSourceService, "refresh" | "mirrorPath" | "isGithub" | "status">;

export async function movedBaseRecord() {
  let mirror = "", mirrorHead = "", source: MovedBaseSource | undefined;
  const sourceFactory = (f: Awaited<ReturnType<typeof fixture>>): MovedBaseSource => {
    mirror = join(f.host.root, "source-mirror.git");
    git(f.source, "clone", "--bare", f.source, mirror);
    mirrorHead = git(mirror, "rev-parse", "refs/heads/main");
    const status = () => ({ mode: "github" as const, repository: "example/app", baseBranch: "main", mirrorHead });
    source = { refresh: async () => status(), mirrorPath: () => mirror, isGithub: () => true, status } as MovedBaseSource;
    return source;
  };
  const h = await deliveryRecord("merge", undefined, sourceFactory, { reviewLineage: true });
  try {
    const { f, run, stored, headCommit } = h;
    const remote = join(f.host.root, "publication-remote.git");
    git(f.source, "clone", "--bare", f.source, remote);
    git(remote, "config", "receive.denyNonFastForwards", "true");
    f.host.config.source = { ...f.host.config.source, remoteOverrides: { rehearsal: remote } };
    (f.host.config.teams as { publishHeads?: boolean }).publishHeads = true;
    git(run.workspace, "push", remote, `${headCommit}:refs/heads/${run.branch}`);
    run.publication = { repository: "example/app", branch: run.branch, commit: headCommit, publishedAt: new Date().toISOString() };
    f.host.config.projects.find(project => project.id === "rehearsal")!.team!.checks =
      [{ command: process.execPath, args: ["--eval", "process.exit(require('node:fs').existsSync('delivery-fixture.txt') ? 0 : 1)"] }];
    h.member.status = "stopped";
    deliveryInternals(h.teams).save(stored);
    const live = { teams: h.teams, stored, run };
    const service = () => live.teams as unknown as { startPublication(stored: DeliveryStored): boolean; check(stored: DeliveryStored): void; idle(): Promise<void> };
    const settle = async () => {
      await waitFor(() => Promise.resolve(live.stored.pending), pending => pending === undefined || Boolean(pending.failure), 60000);
      assert.equal(live.stored.pending, undefined, JSON.stringify(live.stored.pending));
      await live.teams.idle();
    };
    return { ...h, remote, mirrorPath: mirror,
      get teams() { return live.teams; }, get stored() { return live.stored; }, get run() { return live.run; },
      moveMain(files: Record<string, string>) {
        git(f.source, "checkout", "main");
        for (const [name, content] of Object.entries(files)) writeFileSync(join(f.source, name), content);
        git(f.source, "add", "--", ".");
        git(f.source, "-c", "user.name=Example", "-c", "user.email=dev@example.invalid", "commit", "-m", `Move main ${Object.keys(files).join(" ")}`);
        git(mirror, "fetch", "--no-tags", "--", f.source, "+refs/heads/main:refs/heads/main");
        return git(f.source, "rev-parse", "HEAD");
      },
      setMirrorHead(commit: string) { mirrorHead = commit; },
      remoteRef(name: string) { return git(remote, "ls-remote", remote, `refs/heads/${name}`).split(/\s+/)[0] ?? ""; },
      settle,
      async publish() { service().startPublication(live.stored); await live.teams.idle(); },
      async check() { service().check(live.stored); await settle(); },
      async approve(profile: TeamModelProfile, evidence: Pick<Extract<TeamReport, { kind: "review" }>, "acceptance" | "uiEvidence"> = {}) {
        const id = randomUUID(), base = live.run.headCommit!;
        const cwd = await prepareMemberWorkspace(live.run.workspace, id, base);
        const reviewer: TeamMember = { runId: live.run.id, memberId: id, revision: live.run.revision, role: "reviewer", provider: profile.provider, modelProfile: profile,
          sessionId: randomUUID(), title: "reviewer: moved base", status: "stopped", cwd, baseCommit: base, prompt: "", cursor: 0, stopRequestId: randomUUID(),
          report: { kind: "review", verdict: "approved", summary: "Reviewed the exact integration head.", ...evidence } };
        live.run.members.push(reviewer);
        deliveryInternals(live.teams).consume(live.stored, reviewer);
        await settle();
      },
      async deliveryMember() {
        const { run: current, stored: record } = live;
        const id = randomUUID(), base = current.headCommit!;
        const cwd = await prepareMemberWorkspace(current.workspace, id, base);
        const delivery: TeamMember = { ...h.member, memberId: id, revision: current.revision, sessionId: randomUUID(), status: "stopped", cwd, baseCommit: base,
          stopRequestId: randomUUID(), report: undefined };
        current.members.push(delivery);
        record.deliveryAttempt = { memberId: id, revision: current.revision, headCommit: base };
        current.status = "delivering";
        current.deliveryRecovery = { attempts: current.deliveryRecovery?.attempts ?? 0, ...current.deliveryRecovery, status: "planning", revision: current.revision, headCommit: base,
          policyHash: digest(current.delivery!), sourceMemberId: id };
        deliveryInternals(live.teams).save(record);
        return delivery;
      },
      async reopen(mutate?: (saved: DeliveryStored) => void) {
        await live.teams.close();
        const { id } = h, key = readFileSync(f.host.config.keyFile), file = join(f.host.config.stateDir, "teams", `${id}.sealed`), scope = `team:${id}`;
        if (mutate) {
          const saved = unseal<DeliveryStored>(key, scope, readFileSync(file, "utf8"));
          mutate(saved);
          writeSealed(file, key, scope, saved);
        }
        const teams = await f.openTeamService({ source: source!, start: false });
        const record = deliveryInternals(teams).records.get(id);
        assert.ok(record, "The reopened service loaded the run record");
        live.teams = teams; live.stored = record; live.run = record.run;
      },
    };
  } catch (error) { await h.f.close(); throw error; }
}
