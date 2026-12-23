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

export type DeliveryAttempt = { memberId: string; revision: number; headCommit: string; relay?: RelayPublicationState };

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

export class RelayDelivery {
  private readonly stop = new AbortController();
  private readonly busy = new Set<string>();
  private timer?: NodeJS.Timeout;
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
    const target = this.target(stored, member, session);
    const { scope, intent } = beginPublication(target, stored.deliveryAttempt?.relay, action);
    const current = () => this.current(stored, member, target, intent, session);
    this.busy.add(target.runId);
    try {
      if (action !== "inspect") this.save(stored, intent);
      const result = await this.publish(this.host.config, scope, action, current, this.stop.signal);
      if (!current()) publicationRefused();
      this.save(stored, finishPublication(target, intent, action, result));
      return result;
    } finally { this.busy.delete(target.runId); }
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
