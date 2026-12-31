import { randomUUID } from "node:crypto";
import { NOOP_TRACER } from "./conformance/trace.js";
import type { TeamCommand, TeamMember, TeamPublicationCategory } from "./team-types.js";
import type { Config } from "./types.js";
import { fetchCategory, mirrorRemoteUrl } from "./project-source.js";
import { hostGithubGrantEnvironment } from "./github-grants.js";
import { LaunchHeldError } from "./host-load.js";
import { publishTeamHeadDetailed, teamCommand, teamGitArgs, TeamError } from "./team-workspace.js";
import { carriedPullRequest } from "./team-prompts.js";
import { filesystemEntryExists, type TeamKernel } from "./team-kernel.js";
import { TrackedTaskSet } from "./team-diagnostics.js";
import type { EffectConformanceTracer } from "./evidence/effect-outbox.js";
import type { Stored, TeamServiceOptions } from "./teams.js";

const AUDIT_LAG_SOURCE = "team-publisher";
const AUDIT_RETRY_MS = 500;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

export type RemoteRefInspection =
  | { readonly ok: true; readonly commit?: string }
  | { readonly ok: false; readonly category: TeamPublicationCategory };

export async function inspectRemoteRef(
  workspace: string,
  remoteUrl: string,
  branch: string,
  prefix?: TeamCommand,
  signal?: AbortSignal,
  extraEnv?: Record<string, string>,
  timeoutMs = 30_000,
): Promise<RemoteRefInspection> {
  try {
    const ref = `refs/heads/${branch}`;
    const result = await teamCommand(
      { command: "git", args: teamGitArgs(workspace, ["ls-remote", "--heads", "--", remoteUrl, ref]) },
      workspace,
      signal,
      timeoutMs,
      prefix,
      undefined,
      extraEnv,
    );
    if (result.exitCode !== 0 || result.interrupted || result.truncated) {
      return { ok: false, category: fetchCategory(result.output) };
    }
    for (const line of result.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 2 && parts[1] === ref && COMMIT_RE.test(parts[0]!)) {
        return { ok: true, commit: parts[0]!.toLowerCase() };
      }
    }
    return { ok: true, commit: undefined };
  } catch {
    return { ok: false, category: "other" };
  }
}

export type PublisherHost = Pick<TeamKernel, "records" | "config" | "save" | "event" | "enqueue"> & {
  readonly options: TeamServiceOptions | undefined;
  readonly relayDelivery?: Pick<import("./relay-delivery.js").RelayDelivery, "canPush">;
  readonly tracer?: EffectConformanceTracer;
  retentionNow(): string;
  onBackgroundTask?: () => void;
};

export class TeamPublisher {
  private readonly publishingRuns = new Set<string>();
  private readonly pendingAuditResults = new Map<string, { runId: string; detail: Record<string, unknown> }>();
  private readonly uncertainPushes = new Map<string, { branch: string; attemptId: string }>();
  private auditRetryTimer?: NodeJS.Timeout;
  private closed = false;
  private readonly host: PublisherHost;
  readonly publicationTasks: Set<Promise<void>>;
  readonly publicationControllers = new Map<string, AbortController>();

  constructor(host: PublisherHost) {
    this.host = host;
    this.publicationTasks = new TrackedTaskSet<Promise<void>>(() => this.host.onBackgroundTask?.());
  }

  close() {
    this.closed = true;
    this.stopAuditRetryTimer();
  }

  private stopAuditRetryTimer() {
    if (this.auditRetryTimer) {
      clearInterval(this.auditRetryTimer);
      this.auditRetryTimer = undefined;
    }
  }

  private ensureAuditRetryTimer() {
    if (this.closed || this.auditRetryTimer) return;
    this.auditRetryTimer = setInterval(() => {
      this.flushPendingAuditResults();
    }, AUDIT_RETRY_MS);
    this.auditRetryTimer.unref();
  }

  flushPendingAuditResults(): boolean {
    if (this.pendingAuditResults.size === 0) return true;
    const audit = this.host.options?.audit;
    if (!audit) {
      this.pendingAuditResults.clear();
      this.stopAuditRetryTimer();
      return true;
    }
    for (const [attemptId, entry] of [...this.pendingAuditResults.entries()]) {
      const ok = audit.store.tryWrite(tx => {
        audit.chain.appendInTx(tx, {
          action: "delivery.publish.result",
          actor: { kind: "host", id: "delivery-publisher" },
          object: { kind: "run", id: entry.runId },
          runId: entry.runId,
          detail: entry.detail,
        });
      });
      if (!ok) {
        audit.noteChainLag?.(AUDIT_LAG_SOURCE);
        this.ensureAuditRetryTimer();
        return false;
      }
      this.pendingAuditResults.delete(attemptId);
    }
    this.stopAuditRetryTimer();
    audit.clearChainLag?.(AUDIT_LAG_SOURCE);
    return true;
  }

  private recordAuditResult(attemptId: string, runId: string, detail: Record<string, unknown>): void {
    const audit = this.host.options?.audit;
    if (!audit) return;
    this.pendingAuditResults.set(attemptId, { runId, detail });
    if (!this.flushPendingAuditResults()) {
      audit.noteChainLag?.(AUDIT_LAG_SOURCE);
      this.ensureAuditRetryTimer();
    }
  }

  async recordDeliveryLaunch<T>(stored: Stored, member: TeamMember, launch: () => Promise<T>): Promise<T | undefined> {
    const audit = this.host.options?.audit;
    if (!audit) return launch();
    if (!this.flushPendingAuditResults()) return undefined;
    if (!audit.gate.allows("autonomous-release")) return undefined;
    const { run } = stored;
    const attemptId = randomUUID();
    const baseDetail = {
      v: 1,
      attemptId,
      runId: run.id,
      projectId: run.projectId,
      branch: run.branch,
      commit: run.headCommit ?? run.baseCommit,
      memberId: member.memberId,
      sessionId: member.sessionId,
      operation: "delivery-launch",
    };
    const committed = audit.store.tryWrite(tx => {
      audit.chain.appendInTx(tx, {
        action: "delivery.publish.intent",
        actor: { kind: "host", id: "delivery-publisher" },
        object: { kind: "run", id: run.id },
        runId: run.id,
        detail: baseDetail,
      });
    });
    if (!committed) return undefined;
    let remoteOutcome: "confirmed" | "refused" | "uncertain" = "refused";
    try {
      const result = await launch();
      remoteOutcome = result ? "confirmed" : "refused";
      return result;
    } catch (error) {
      remoteOutcome = error instanceof LaunchHeldError ? "refused" : "uncertain";
      throw error;
    } finally {
      this.recordAuditResult(attemptId, run.id, {
        ...baseDetail,
        published: remoteOutcome === "confirmed",
        remoteOutcome,
      });
    }
  }

  isPublicationPending(stored: Stored): boolean {
    if (this.publishingRuns.has(stored.run.id)) return true;
    const { run } = stored, target = this.publicationTarget(stored);
    if (!target || !run.headCommit || run.headCommit === run.baseCommit || ["merged", "no-change"].includes(run.status) || run.workspaceRemovedAt) return false;
    if (run.publication?.commit === run.headCommit && run.publication.repository === target.repository) return false;
    return !(run.publication?.repository === target.repository && run.publication.failure?.commit === run.headCommit);
  }

  publishHeadsEnabled() {
    const teams = this.host.config.teams as (NonNullable<Config["teams"]> & { publishHeads?: boolean }) | undefined;
    return teams?.publishHeads !== false;
  }

  publicationTarget(stored: Stored) {
    if (!this.publishHeadsEnabled() || stored.run.replay) return undefined;
    const { run } = stored, project = this.host.config.projects.find(item => item.id === run.projectId);
    if (run.relayApplied && (run.delivery || project?.team?.delivery) && !this.host.relayDelivery?.canPush(stored)) return undefined;
    const repository = run.delivery?.repository ?? (project?.source?.mode === "github" ? project.source.repository : undefined);
    if (!repository) return undefined;
    return { repository, remoteUrl: mirrorRemoteUrl({ repository }, this.host.config.source?.remoteOverrides?.[run.projectId]) };
  }

  needsPublication(stored: Stored) {
    const { run } = stored, target = this.publicationTarget(stored);
    return Boolean(target && run.headCommit && run.headCommit !== run.baseCommit && !["merged", "no-change"].includes(run.status) &&
      !(run.publication?.commit === run.headCommit && run.publication.repository === target.repository) &&
      !run.workspaceRemovedAt && filesystemEntryExists(run.workspace));
  }

  publicationGate(stored: Stored, role: TeamMember["role"]) {
    if (role !== "reviewer" && role !== "delivery") return false;
    const audit = this.host.options?.audit;
    if (role === "delivery" && audit) {
      if (!this.flushPendingAuditResults() || !audit.gate.allows("autonomous-release")) {
        if (stored.run.relayApplied) {
          throw new TeamError(409, "relay-publication-refused", "The audit gate currently holds autonomous delivery publication.");
        }
        return true;
      }
    }
    if (!this.needsPublication(stored)) {
      const { run } = stored;
      if (role === "delivery" && run.relayApplied && (!run.publication?.commit || run.publication.failure ||
          run.publication.commit !== run.headCommit || run.publication.repository !== run.delivery?.repository ||
          run.publication.branch !== run.branch))
        throw new TeamError(409, "relay-publication-refused", "The host has no matching publication for the reviewed commit.");
      return false;
    }
    this.startPublication(stored);
    return true;
  }

  startPublication(stored: Stored, options?: { manual?: boolean }) {
    const { run } = stored, target = this.publicationTarget(stored), commit = run.headCommit;
    if (!target || !commit || !this.needsPublication(stored) || this.publishingRuns.has(run.id)) return false;
    const audit = this.host.options?.audit;
    if (!this.flushPendingAuditResults()) return false;
    if (!options?.manual && audit && !audit.gate.allows("autonomous-release")) return false;
    const now = this.host.options?.now?.() ?? Date.now();
    const failure = run.publication?.failure;
    if (failure?.commit === commit && now < Date.parse(failure.retryAt)) return false;
    const id = run.id, runBranch = run.branch, controller = new AbortController();
    const checkpoint = (run.pullRequest && run.pullRequest.revision !== run.revision || carriedPullRequest(run)) ? `${runBranch}-${commit.slice(0, 8)}` : undefined;
    const initialBranch = checkpoint ?? runBranch;
    const siblingBranch = `${runBranch}-${commit.slice(0, 8)}`;
    const priorIntent = run.publicationIntent;
    const hadMatchingIntent = Boolean(
      priorIntent
      && priorIntent.repository === target.repository
      && priorIntent.commit === commit
      && (priorIntent.branch === initialBranch || priorIntent.branch === siblingBranch),
    );
    const isCurrentTarget = () => this.host.records.get(id) === stored
      && run.headCommit === commit
      && run.branch === runBranch
      && this.publicationTarget(stored)?.repository === target.repository
      && !run.workspaceRemovedAt
      && !["merged", "no-change"].includes(run.status);
    const saveIntent = (nextIntent: NonNullable<typeof run.publicationIntent>): Promise<boolean> => this.host.enqueue(id, () => {
      if (!isCurrentTarget()) return false;
      const prev = run.publicationIntent;
      run.publicationIntent = nextIntent;
      try {
        this.host.save(stored);
      } catch {
        run.publicationIntent = prev;
        return false;
      }
      if (this.host.tracer?.enabled) {
        this.host.tracer.record("git-delivery", id, "intent-saved", {
          operationId: nextIntent.operationId,
          repository: nextIntent.repository,
          branch: nextIntent.branch,
          commit: nextIntent.commit,
          expectedRemoteCommit: nextIntent.expectedRemoteCommit ?? null,
        });
      }
      return true;
    });
    const recordReconciledPrior = (reconciledIntent: NonNullable<typeof run.publicationIntent>): Promise<boolean> => this.host.enqueue(id, () => {
      if (this.host.records.get(id) !== stored) return false;
      const prevPub = run.publication, prevIntent = run.publicationIntent;
      run.publication = {
        repository: reconciledIntent.repository,
        branch: reconciledIntent.branch,
        commit: reconciledIntent.commit,
        publishedAt: this.host.retentionNow(),
      };
      if (run.publicationIntent?.operationId === reconciledIntent.operationId) {
        run.publicationIntent = undefined;
      }
      try {
        this.host.save(stored);
        return true;
      } catch {
        run.publication = prevPub;
        run.publicationIntent = prevIntent;
        return false;
      }
    });
    this.publishingRuns.add(id);
    this.publicationControllers.set(id, controller);
    let task: Promise<void>;
    task = (async () => {
      let outcome: Awaited<ReturnType<typeof publishTeamHeadDetailed>> = { published: false, category: "other", remoteOutcome: "uncertain" };
      let activeIntent = hadMatchingIntent ? priorIntent! : undefined;
      let branch = activeIntent?.branch ?? initialBranch;
      let diverged = branch === siblingBranch && !checkpoint;
      let reconciled = false;
      let keepIntent = false;
      let staleTargetAborted = false;
      const isolated = run.relayApplied === true && !!run.delivery;
      const uncertainKey = `${id}:${commit}`;
      const recordPublishIntent = (attemptId: string, targetBranch: string): boolean => {
        if (!audit) return true;
        return audit.store.tryWrite(tx => {
          audit.chain.appendInTx(tx, {
            action: "delivery.publish.intent",
            actor: { kind: "host", id: "delivery-publisher" },
            object: { kind: "run", id },
            runId: id,
            detail: { v: 1, attemptId, runId: id, projectId: run.projectId, repository: target.repository, branch: targetBranch, commit },
          });
        });
      };
      const recordPublishResult = (
        attemptId: string,
        targetBranch: string,
        attemptOutcome: Awaited<ReturnType<typeof publishTeamHeadDetailed>>,
        extra?: Record<string, unknown>,
      ): void => {
        this.recordAuditResult(attemptId, id, {
          v: 1,
          attemptId,
          runId: id,
          projectId: run.projectId,
          repository: target.repository,
          branch: targetBranch,
          commit,
          published: attemptOutcome.published,
          remoteOutcome: attemptOutcome.published ? "confirmed" : attemptOutcome.remoteOutcome,
          ...(attemptOutcome.published ? {} : { category: attemptOutcome.category }),
          ...extra,
        });
      };
      const canPushAutomatic = () => options?.manual === true || !audit || audit.gate.allows("autonomous-release");
      const grantEnv = (ref: string) => {
        if (!isCurrentTarget()) throw new Error("Team run state changed before publication.");
        const env = hostGithubGrantEnvironment(this.host.config, { sid: `publish:${id}`, project: run.projectId, repo: target.repository, ops: ["push"], refs: [ref] });
        if (isolated && (!env.INFINITE_GITHUB_GRANT || !env.INFINITE_GITHUB_PROXY || ref !== `refs/heads/${runBranch}` ||
            commit !== run.headCommit || run.branch !== runBranch || run.delivery?.repository !== target.repository ||
            !this.host.relayDelivery?.canPush(stored, true))) throw new Error("The host could not authorize the reviewed head.");
        return env;
      };
      const fetchGrantEnv = () => {
        try {
          return hostGithubGrantEnvironment(this.host.config, { sid: `publish-inspect:${id}`, project: run.projectId, repo: target.repository, ops: ["fetch"] });
        } catch {
          return undefined;
        }
      };
      const inspectBranch = async (targetBranch: string) => {
        const res = await inspectRemoteRef(
          run.workspace,
          target.remoteUrl,
          targetBranch,
          this.host.config.teams?.commandPrefix,
          controller.signal,
          fetchGrantEnv(),
        );
        if (this.host.tracer?.enabled) {
          this.host.tracer.record("git-delivery", id, "ls-remote", {
            operationId: activeIntent?.operationId ?? "pre-intent",
            branch: targetBranch,
            ok: res.ok,
            ...(res.ok ? { commit: res.commit ?? null } : { category: res.category }),
          });
        }
        return res;
      };
      const runAuditedPush = async (targetBranch: string, isolatedPush: boolean): Promise<Awaited<ReturnType<typeof publishTeamHeadDetailed>>> => {
        const attemptId = randomUUID();
        if (!canPushAutomatic() || !recordPublishIntent(attemptId, targetBranch)) {
          return { published: false, category: "other", remoteOutcome: "refused" };
        }
        let res: Awaited<ReturnType<typeof publishTeamHeadDetailed>>;
        try {
          res = await publishTeamHeadDetailed(run.workspace, target.remoteUrl, commit, targetBranch, this.host.config.teams?.commandPrefix, controller.signal, grantEnv, undefined, undefined, isolatedPush);
        } catch {
          res = { published: false, category: "other", remoteOutcome: "uncertain" };
        }
        recordPublishResult(attemptId, targetBranch, res);
        if (res.published) this.uncertainPushes.delete(uncertainKey);
        else if (res.remoteOutcome === "uncertain") this.uncertainPushes.set(uncertainKey, { branch: targetBranch, attemptId });
        return res;
      };
      const settleReconciledAudit = (targetBranch: string) => {
        const priorUncertain = this.uncertainPushes.get(uncertainKey);
        if (priorUncertain) {
          this.uncertainPushes.delete(uncertainKey);
          recordPublishResult(priorUncertain.attemptId, targetBranch, { published: true }, { reconciled: true });
        }
      };
      const trySiblingBranch = async (): Promise<boolean> => {
        const sibInspect = await inspectBranch(siblingBranch);
        if (!sibInspect.ok) {
          outcome = { published: false, category: sibInspect.category, remoteOutcome: "uncertain" };
          keepIntent = true;
          return true;
        }
        if (sibInspect.commit === commit.toLowerCase()) {
          branch = siblingBranch;
          diverged = true;
          reconciled = true;
          outcome = { published: true };
          settleReconciledAudit(branch);
          return true;
        }
        if (sibInspect.commit !== undefined) {
          outcome = { published: false, category: "rejected", remoteOutcome: "refused" };
          keepIntent = true;
          return true;
        }
        const nextIntent = {
          operationId: randomUUID(),
          repository: target.repository,
          branch: siblingBranch,
          commit,
          expectedRemoteCommit: null,
          startedAt: this.host.retentionNow(),
        };
        if (!await saveIntent(nextIntent)) {
          outcome = { published: false, category: "other", remoteOutcome: "refused" };
          staleTargetAborted = !isCurrentTarget();
          keepIntent = !staleTargetAborted;
          return true;
        }
        if (!isCurrentTarget()) {
          outcome = { published: false, category: "other", remoteOutcome: "refused" };
          staleTargetAborted = true;
          return true;
        }
        activeIntent = nextIntent;
        branch = siblingBranch;
        if (this.host.tracer?.enabled) {
          this.host.tracer.record("git-delivery", id, "push-attempt", {
            operationId: nextIntent.operationId,
            branch,
            commit,
          });
        }
        outcome = await runAuditedPush(branch, false);
        diverged = outcome.published;
        return false;
      };
      try {
        let settledOrHeld = false;
        const priorUncertain = this.uncertainPushes.get(uncertainKey);
        if (priorUncertain) {
          const observed = await inspectBranch(priorUncertain.branch);
          if (observed.ok && observed.commit === commit.toLowerCase()) {
            branch = priorUncertain.branch;
            diverged = branch !== runBranch && branch !== checkpoint;
            outcome = { published: true };
            reconciled = true;
            settleReconciledAudit(branch);
            settledOrHeld = true;
          } else if (!observed.ok) {
            outcome = { published: false, category: observed.category, remoteOutcome: "uncertain" };
            keepIntent = true;
            settledOrHeld = true;
          } else {
            this.uncertainPushes.delete(uncertainKey);
          }
        }
        if (!settledOrHeld && !activeIntent && priorIntent && priorIntent.repository === target.repository) {
          const priorInspected = await inspectBranch(priorIntent.branch);
          if (!priorInspected.ok) {
            outcome = { published: false, category: priorInspected.category, remoteOutcome: "uncertain" };
            keepIntent = true;
            settledOrHeld = true;
          } else if (priorInspected.commit === priorIntent.commit.toLowerCase()) {
            await recordReconciledPrior(priorIntent);
          } else if (priorInspected.commit === commit.toLowerCase() && priorIntent.branch === branch) {
            outcome = { published: true };
            reconciled = true;
            settleReconciledAudit(branch);
            settledOrHeld = true;
          }
        }
        if (!settledOrHeld && activeIntent) {
          const inspected = await inspectBranch(branch);
          if (!inspected.ok) {
            outcome = { published: false, category: inspected.category, remoteOutcome: "uncertain" };
            keepIntent = true;
            settledOrHeld = true;
          } else if (inspected.commit === commit.toLowerCase()) {
            outcome = { published: true };
            reconciled = true;
            settleReconciledAudit(branch);
            settledOrHeld = true;
          } else {
            const expectedPrior = activeIntent.expectedRemoteCommit;
            const matchesRecordedPrior = expectedPrior === undefined
              ? false
              : (expectedPrior === null ? inspected.commit === undefined : inspected.commit === expectedPrior.toLowerCase());
            if (!matchesRecordedPrior) {
              if (!isolated && !checkpoint && branch === runBranch) {
                const siblingInspected = await inspectBranch(siblingBranch);
                if (siblingInspected.ok && siblingInspected.commit === commit.toLowerCase()) {
                  branch = siblingBranch;
                  diverged = true;
                  reconciled = true;
                  outcome = { published: true };
                  settleReconciledAudit(branch);
                  settledOrHeld = true;
                } else {
                  outcome = { published: false, category: "rejected", remoteOutcome: "refused" };
                  keepIntent = true;
                  settledOrHeld = true;
                }
              } else {
                outcome = { published: false, category: "rejected", remoteOutcome: "refused" };
                keepIntent = true;
                settledOrHeld = true;
              }
            }
          }
        } else if (!settledOrHeld) {
          const preInspect = await inspectBranch(branch);
          if (!preInspect.ok) {
            outcome = { published: false, category: preInspect.category, remoteOutcome: "uncertain" };
            settledOrHeld = true;
          } else if (preInspect.commit === commit.toLowerCase()) {
            outcome = { published: true };
            reconciled = true;
            settleReconciledAudit(branch);
            settledOrHeld = true;
          } else {
            const nextIntent = {
              operationId: randomUUID(),
              repository: target.repository,
              branch,
              commit,
              expectedRemoteCommit: preInspect.commit ?? null,
              startedAt: this.host.retentionNow(),
            };
            if (!await saveIntent(nextIntent)) {
              outcome = { published: false, category: "other", remoteOutcome: "refused" };
              staleTargetAborted = !isCurrentTarget();
              settledOrHeld = true;
            } else {
              activeIntent = nextIntent;
            }
          }
        }
        if (!settledOrHeld && activeIntent && !isCurrentTarget()) {
          outcome = { published: false, category: "other", remoteOutcome: "refused" };
          staleTargetAborted = true;
          settledOrHeld = true;
        }
        if (!settledOrHeld && activeIntent) {
          if (this.host.tracer?.enabled) {
            this.host.tracer.record("git-delivery", id, "push-attempt", {
              operationId: activeIntent.operationId,
              branch,
              commit,
            });
          }
          outcome = await runAuditedPush(branch, isolated);
          if (!isolated && !checkpoint && branch === runBranch && !outcome.published && outcome.category === "rejected") {
            const doneSibling = await trySiblingBranch();
            if (doneSibling) settledOrHeld = true;
          }
          if (!settledOrHeld && !outcome.published && outcome.category !== "rejected" && outcome.category !== "auth" && outcome.category !== "not-found") {
            const inspected = await inspectBranch(branch);
            if (inspected.ok && inspected.commit === commit.toLowerCase()) {
              outcome = { published: true };
              reconciled = true;
              settleReconciledAudit(branch);
            } else {
              keepIntent = true;
            }
          }
        }
      } catch {
        outcome = { published: false, category: "other", remoteOutcome: "uncertain" };
        staleTargetAborted = !isCurrentTarget();
        keepIntent = !staleTargetAborted;
      }
      await this.host.enqueue(id, () => {
        if (this.host.records.get(id) !== stored) return;
        if (!outcome.published && (staleTargetAborted || !isCurrentTarget())) return;
        const previousPublication = run.publication, previousIntent = run.publicationIntent, previousEvents = run.events.slice();
        const at = this.host.retentionNow();
        if (outcome.published) {
          if (run.headCommit === commit || run.publication?.commit !== run.headCommit) {
            run.publication = { repository: target.repository, branch, commit, publishedAt: at };
          }
          if (activeIntent && run.publicationIntent?.operationId === activeIntent.operationId) {
            run.publicationIntent = undefined;
          } else if (!activeIntent && run.publicationIntent?.commit === commit) {
            run.publicationIntent = undefined;
          }
          if (this.host.tracer?.enabled) {
            this.host.tracer.record("git-delivery", id, reconciled ? "reconciled-already-landed" : "published", {
              operationId: activeIntent?.operationId ?? "reconciled",
              branch,
              commit,
            });
          }
          this.host.event(stored, diverged
            ? `Published head ${commit.slice(0, 12)} to GitHub ${target.repository} ${branch}; GitHub's run branch had diverged, so the head was published as the sibling branch.`
            : checkpoint ? `Published head ${commit.slice(0, 12)} to GitHub ${target.repository} ${branch} as a checkpoint. The pull request is updated only by delivery, after checks and the independent review pass.`
            : reconciled ? `Confirmed head ${commit.slice(0, 12)} on GitHub ${target.repository} ${branch} via remote inspection without duplicate push.`
            : `Published head ${commit.slice(0, 12)} to GitHub ${target.repository} ${branch}.`);
        } else {
          const previous = previousPublication?.repository === target.repository ? previousPublication : undefined;
          const attempts = previous?.failure?.commit === commit ? previous.failure.attempts + 1 : 1;
          const retryMs = Math.min(60_000 * 2 ** (attempts - 1), 60 * 60_000);
          const failure = { commit, category: outcome.category, attempts, at, retryAt: new Date(Date.parse(at) + retryMs).toISOString() };
          run.publication = previous?.commit !== undefined
            ? { repository: target.repository, branch: previous.branch, commit: previous.commit, publishedAt: previous.publishedAt, failure }
            : { repository: target.repository, branch: previous?.branch ?? runBranch, failure };
          if (!keepIntent) run.publicationIntent = undefined;
          if (this.host.tracer?.enabled) {
            this.host.tracer.record("git-delivery", id, "failed", {
              operationId: activeIntent?.operationId ?? "pre-intent",
              branch,
              category: outcome.category,
              keepIntent,
            });
          }
          const event = `Could not publish head ${commit.slice(0, 12)} to GitHub (${outcome.category}); the head is only on the host until a retry succeeds.`;
          if (!run.events.some(item => item.text === event)) this.host.event(stored, event);
          if (attempts === 3) this.host.event(stored, `Head ${commit.slice(0, 12)} failed to publish to GitHub ${target.repository} three times. Review and delivery wait, and the host keeps retrying up to hourly; check the GitHub App's access to that repository.`);
        }
        try { this.host.save(stored); }
        catch (error) { run.publication = previousPublication; run.publicationIntent = previousIntent; run.events = previousEvents; throw error; }
        const tracer = this.host.options?.tracer ?? NOOP_TRACER;
        if (tracer.enabled) tracer.record("git-delivery", id, "git.publish", {
          head: commit,
          branchKind: branch !== runBranch ? (checkpoint ? "checkpoint" : "sibling") : "run",
          result: outcome.published ? "published" : "failed",
          category: outcome.published ? "ok" : outcome.category,
        });
        if (tracer.enabled) tracer.record("git-delivery", id, "git.publication", {
          commit: run.publication?.commit ?? null,
          failureCommit: run.publication?.failure?.commit ?? null,
        });
      });
    })().catch(() => {
      console.warn("Could not record the result of a background team head publication.");
    }).finally(() => {
      this.publishingRuns.delete(id);
      this.publicationControllers.delete(id);
      this.publicationTasks.delete(task);
    });
    this.publicationTasks.add(task);
    return true;
  }
}
