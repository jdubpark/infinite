import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { publicationPermissions } from "./goal-relay-authority.js";
import { assertRelayLaunch, assertRelayReview } from "./goal-relay-isolation.js";
import { relayContextReady } from "./goal-relay-placement.js";
import {
  assertPublicationReport, beginPublication, finishPublication, initialPublication, publicationRefused, relayTarget,
  type RelayPublicationState, type RelayTarget,
} from "./relay-publication-state.js";
import { relayPublisher, relayPublisherReady, type RelayPublisherOperation } from "./relay-publisher.js";
import type { LauncherHost } from "./team-launcher.js";
import type { TeamMember, TeamReport, TeamRun } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { Stored } from "./teams.js";
import type { Session } from "./types.js";

type Host = Pick<LauncherHost, "records" | "config" | "options" | "relayPermissions" | "save" | "assertBudget"> & {
  manager: Pick<LauncherHost["manager"], "projectContexts">;
};

export type DeliveryAttempt = { memberId: string; revision: number; headCommit: string; waiting?: true; relay?: RelayPublicationState };

export function deliveryAttempt(run: TeamRun, member: TeamMember, previous?: DeliveryAttempt): DeliveryAttempt {
  if (previous && (previous.memberId !== member.memberId || previous.revision !== member.revision || previous.headCommit !== member.baseCommit))
    throw new TeamError(409, "delivery-reconciliation-required", "A different delivery attempt is unresolved. Inspect the remote pull request before continuing.");
  const attempt = previous ?? { memberId: member.memberId, revision: member.revision, headCommit: member.baseCommit };
  if (run.relayApplied) {
    const target = relayTarget(run, member);
    if (previous) beginPublication(target, previous.relay, "inspect");
    else attempt.relay = initialPublication(target);
  } else if (attempt.relay) publicationRefused();
  return attempt;
}

const AUDIT_LAG_SOURCE = "relay-delivery";
const AUDIT_RETRY_MS = 500;

export class RelayDelivery {
  private readonly stop = new AbortController();
  private readonly busy = new Set<string>();
  private readonly pendingAuditResults = new Map<string, { runId: string; detail: Record<string, unknown> }>();
  private timer?: NodeJS.Timeout;
  private auditRetryTimer?: NodeJS.Timeout;
  private validUntil = 0;

  constructor(private readonly host: Host, private readonly publish = relayPublisher, private readonly probe = relayPublisherReady) {}

  open() {
    const { config, options } = this.host, sprites = options?.sprites;
    if (!sprites?.config.members?.roles.includes("delivery") || !config.autonomy?.boundary?.github || this.stop.signal.aborted || this.timer) return;
    const refresh = async () => {
      const ready = await this.probe(config, this.stop.signal).catch(() => false);
      this.validUntil = ready ? Date.now() + 60_000 : 0;
    };
    sprites.relayPublisher = { ready: () => !this.stop.signal.aborted && Date.now() < this.validUntil };
    this.timer = setInterval(refresh, 30_000);
    this.timer.unref();
    return refresh();
  }

  close() {
    this.stop.abort();
    clearInterval(this.timer);
    if (this.auditRetryTimer) {
      clearInterval(this.auditRetryTimer);
      this.auditRetryTimer = undefined;
    }
  }

  private ensureAuditRetryTimer() {
    if (this.stop.signal.aborted || this.auditRetryTimer) return;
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
      if (this.auditRetryTimer) {
        clearInterval(this.auditRetryTimer);
        this.auditRetryTimer = undefined;
      }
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
    if (this.auditRetryTimer) {
      clearInterval(this.auditRetryTimer);
      this.auditRetryTimer = undefined;
    }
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

  private reviewed(stored: Stored) {
    const { run } = stored, { config, manager, records, options, relayPermissions } = this.host;
    if (!run.relayApplied || !run.delivery || this.stop.signal.aborted || records.get(run.id) !== stored ||
        !stored.prepared || stored.halt || stored.leftover || run.stopReason || run.permissionsRevokedAt || run.blockCode ||
        run.deliveryReceipt || run.pullRequest || run.observedPullRequest || run.deliveryRecovery || run.continuations?.length ||
        run.revision !== 1 || run.steering.length || run.decisions.length || run.recovery || run.permissionRecovery ||
        !["reviewing", "delivering"].includes(run.status) || !run.branch.startsWith("infinite/team-") ||
        !run.branch.endsWith("-" + run.id.slice(0, 8)) || run.branch === run.delivery.baseBranch ||
        !options?.source?.isGithub(run.projectId) || !publicationPermissions(config, relayPermissions, stored) ||
        !relayContextReady({ config, projectId: run.projectId, projectContexts: manager.projectContexts })) publicationRefused();
    const reviewer = assertRelayReview(stored, config);
    assertRelayLaunch(stored, reviewer, config, options.sprites, relayPermissions);
  }

  canPush(stored: Stored, authorize = false) {
    try {
      this.reviewed(stored);
      if (authorize) this.host.assertBudget(stored.run);
      return !stored.pending && !stored.deliveryAttempt && !stored.run.publication?.commit && stored.run.headCommit !== stored.run.baseCommit;
    } catch { return false; }
  }

  private target(stored: Stored, member: TeamMember, session?: Session) {
    this.reviewed(stored);
    const { run, deliveryAttempt: attempt } = stored;
    const { config, options, relayPermissions } = this.host;
    if (!attempt?.relay || attempt.revision !== run.revision || attempt.memberId !== member.memberId || attempt.headCommit !== run.headCommit ||
        run.status !== "delivering" || !member.sprite?.name || !run.members.includes(member) ||
        run.members.filter(candidate => candidate.role === "delivery").length !== 1) publicationRefused();
    if (session) {
      const { team, runtime } = session;
      if (stored.pending || member.status !== "running" || member.report || session.id !== member.sessionId ||
          session.provider !== member.provider || session.projectId !== run.projectId || !isDeepStrictEqual(member.modelProfile, session.teamModelProfile) ||
          team?.role !== "delivery" || team.memberId !== member.memberId || team.runId !== run.id || team.revision !== run.revision ||
          runtime?.transport !== "sprite" || runtime.sprite.name !== member.sprite.name || runtime.sprite.cwd !== member.sprite.cwd ||
          runtime.sprite.scratch !== member.sprite.scratch) publicationRefused();
      this.host.assertBudget(run);
    }
    assertRelayLaunch(stored, member, config, options?.sprites, relayPermissions);
    return relayTarget(run, member);
  }

  private current(stored: Stored, member: TeamMember, target: RelayTarget, expected: RelayPublicationState, session?: Session) {
    try {
      return isDeepStrictEqual(target, this.target(stored, member, session)) && isDeepStrictEqual(stored.deliveryAttempt?.relay, expected);
    } catch { return false; }
  }

  private save(stored: Stored, state: RelayPublicationState) {
    const attempt = stored.deliveryAttempt!;
    const prior = attempt.relay;
    attempt.relay = structuredClone(state);
    try { this.host.save(stored); }
    catch (error) { attempt.relay = prior; throw error; }
  }

  requiresReceipt(session: Session): boolean {
    const { team } = session;
    const run = team && this.host.records.get(team.runId)?.run;
    return !!(team && run?.relayApplied && run.delivery && run.projectId === session.projectId && run.revision === team.revision &&
      session.runtime?.transport === "sprite" && run.members.some(member => member.memberId === team.memberId && member.sessionId === session.id));
  }

  async request(session: Session, action: RelayPublisherOperation) {
    const team = session.team, stored = team && this.host.records.get(team.runId);
    const member = stored?.run.members.find(item => item.memberId === team?.memberId);
    if (!stored || !member || this.busy.has(stored.run.id)) publicationRefused();
    const audit = this.host.options?.audit;
    if (action !== "inspect" && !this.flushPendingAuditResults()) publicationRefused();
    if (action !== "inspect" && audit && !audit.gate.allows("autonomous-release")) publicationRefused();
    const target = this.target(stored, member, session);
    const { scope, intent } = beginPublication(target, stored.deliveryAttempt?.relay, action);
    const current = () => this.current(stored, member, target, intent, session)
      && (action === "inspect" || !audit || audit.gate.allows("autonomous-release"));
    this.busy.add(target.runId);
    const attemptId = randomUUID();
    let intentRecorded = false;
    let remoteOutcome: "confirmed" | "refused" | "uncertain" = "refused";
    let localPersisted = false;
    try {
      if (action !== "inspect") {
        if (audit) {
          const committed = audit.store.tryWrite(tx => {
            audit.chain.appendInTx(tx, {
              action: "delivery.publish.intent",
              actor: { kind: "host", id: "delivery-publisher" },
              object: { kind: "run", id: target.runId },
              runId: target.runId,
              detail: {
                v: 1,
                attemptId,
                runId: target.runId,
                projectId: scope.projectId,
                repository: scope.delivery.repository,
                branch: scope.branch,
                commit: scope.headCommit,
                operation: action,
              },
            });
          });
          if (!committed) publicationRefused();
          intentRecorded = true;
        }
        this.save(stored, intent);
      }
      let result: Awaited<ReturnType<typeof relayPublisher>>;
      try {
        result = await this.publish(this.host.config, scope, action, current, this.stop.signal);
        remoteOutcome = "confirmed";
      } catch (error) {
        if (error instanceof TeamError && error.code === "relay-publisher-uncertain") {
          remoteOutcome = "uncertain";
        } else {
          remoteOutcome = "refused";
        }
        throw error;
      }
      if (!current()) publicationRefused();
      this.save(stored, finishPublication(target, intent, action, result));
      localPersisted = true;
      return result;
    } finally {
      if (action !== "inspect" && audit && intentRecorded) {
        this.recordAuditResult(attemptId, target.runId, {
          v: 1,
          attemptId,
          runId: target.runId,
          projectId: scope.projectId,
          repository: scope.delivery.repository,
          branch: scope.branch,
          commit: scope.headCommit,
          operation: action,
          remoteOutcome,
          published: remoteOutcome === "confirmed",
          localPersisted,
        });
      }
      this.busy.delete(target.runId);
    }
  }

  async confirm(stored: Stored, member: TeamMember, report: TeamReport, signal: AbortSignal) {
    if (this.busy.has(stored.run.id)) publicationRefused();
    const target = this.target(stored, member);
    const { scope, intent } = beginPublication(target, stored.deliveryAttempt?.relay, "inspect");
    assertPublicationReport(target, intent, report);
    const current = () => this.current(stored, member, target, intent);
    const remote = await this.publish(this.host.config, scope, "inspect", current, AbortSignal.any([this.stop.signal, signal]));
    if (!current()) publicationRefused();
    assertPublicationReport(target, finishPublication(target, intent, "inspect", remote), report);
  }
}
