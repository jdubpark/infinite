import { isDeepStrictEqual } from "node:util";
import { matchDestructive } from "@infinite/attention";
import {
  FEED_OWNER_PROFILE_ID,
  type FeedControlTarget, type FeedDecisionAttachment,
  type FeedPost, type FeedPostAuthority, type FeedProfile,
} from "@infinite/attention/feed";
import {
  digest,
  displayText,
  feedEntityId,
  hostProfile,
  initialFields,
  recent,
  statusOf,
  type FeedProjectorEntity as Entity,
  type HostProfileInput as HostProfile,
} from "./feed-projector-helpers.js";
import type { AuthorityCoordinator } from "./authority/coordinator.js";
import type { EffectGate, EffectPermit } from "./authority/effect-gate.js";
import { buildEntityEgressFlow, missionEgressSessions, type CoordinatorSessionLookup } from "./authority/egress-provenance.js";
import type { AuthorityLedger } from "./authority/ledger.js";
import {
  ProvenanceFlowState,
  compareBeforeSink,
  type PersistedProvenanceState,
  type ProvenanceSnapshot,
} from "./authority/provenance.js";
import type { ScopeKey } from "./authority/types.js";
import { readDecisionQueue } from "./decision-queue-read.js";
import type { QueueDecision } from "./decision-queue.js";
import type { Blackboard } from "./evidence/blackboard.js";
import type { EntryHead } from "./evidence/entry-types.js";
import { EvidenceError } from "./evidence/types.js";
import { FEED_ANSWER_KEY, FEED_QUESTION_KEY, feedPersonas, sensitiveFeedText, type FeedKeyCheck } from "./feed-runner.js";
import type { FeedStore } from "./feed-store.js";
import { composeFeedPost, feedPostSource, feedVoice, writeFeedPost, type FeedPostDraft } from "./feed-voice.js";
import type { ProductGoal } from "./goal-types.js";
import type { GoalService } from "./goals.js";
import type { Manager } from "./manager.js";
import type { Mission } from "./mission-types.js";
import type { MissionService } from "./missions.js";
import { ownerSteering, type TeamView } from "./team-types.js";
import { TeamError } from "./team-workspace.js";
import type { TeamService } from "./teams.js";
import { TURN_INTERRUPTED_MESSAGE, isEvalSession } from "./types.js";

export type FeedAuthorityDeps = CoordinatorSessionLookup & {
  coordinator: AuthorityCoordinator;
  effectGate?: EffectGate;
  ledger?: AuthorityLedger;
};

export type FeedHost = Parameters<typeof readDecisionQueue>[0] & {
  manager: Pick<Manager, "meta" | "metaRevision">;
  teams: (Pick<TeamService, "listItems" | "get"> | Pick<TeamService, "list">) & Partial<Pick<TeamService, "readRunForEntries">>;
  missions: Pick<MissionService, "list">;
  goals: Pick<GoalService, "list">;
  blackboard: Pick<Blackboard, "list" | "get"> & Partial<Pick<Blackboard, "activeEntryIds" | "allEntryIds" | "syncRun">>;
  missionManagedSession(id: string): boolean;
  authority?: FeedAuthorityDeps;
};

type SessionRow = Awaited<ReturnType<FeedHost["manager"]["list"]>>[number];
export { feedEntityId };

export interface FeedPostOffer {
  authorId: string;
  role: string;
  linkedEntity: Entity;
  sourceKey: string;
  createdAt: string;
  authority: FeedPostAuthority;
  draft: FeedPostDraft;
  withhold?: boolean;
  entry?: { runId: string; id: string };
  provenanceSnapshot?: ProvenanceSnapshot;
}

export type FeedPublisher = (offer: FeedPostOffer) => "created" | "queued";
export type FeedSuppressor = (sourceKeys: readonly string[]) => void;

export function feedPostFrom(offer: FeedPostOffer, picks?: readonly number[]) {
  const { authorId, linkedEntity, sourceKey, createdAt, draft, withhold } = offer;
  const { body, fromSaid } = writeFeedPost(feedVoice(authorId), sourceKey, draft, { picks, withhold });
  const authority = fromSaid ? offer.authority : "host-receipt";
  return { authorId, linkedEntity, sourceKey, createdAt, body, authority, kind: "post", stance: "neutral" } as const;
}
type ProfileControl = { target: FeedControlTarget; paused: boolean };

const owner = FEED_OWNER_PROFILE_ID;
const absent = "No longer in host decision queue";
const askedAgain = "The host asks this again in a newer post.";
const withheldText = "The host withholds this question because it cannot confirm where its content came from.";
const withheldOpen = `${withheldText} Answer it in Decisions.`;
const decisionKey = ({ kind, targetId, decisionId }: FeedDecisionAttachment) => `${kind}:${targetId}:${decisionId}`;
const REPORT_PREFIX = /^([a-z]+(?:-[a-z]+)*):\s*/;
const DIRECTION_PREFIX = /^owner (?:steering|answer):\s*/;

function projectionTeams(service: FeedHost["teams"]) {
  if ("listItems" in service) {
    const all = service.listItems();
    const selected = recent(all, row => row.updatedAt).map(row => service.get(row.id));
    return { all, selected, keys: new Map(selected.map(team => [team.id, teamStatusKey(team)])) };
  }
  const all = service.list();
  return { all, selected: recent(all, row => row.updatedAt), keys: new Map(all.map(team => [team.id, teamStatusKey(team)])) };
}

function teamStatusKey(team: TeamView) {
  return digest("team", team.id, team.revision, team.status, team.round);
}

const liveStatuses = new Set(["planning", "discovering", "implementing", "integrating", "verifying", "reviewing",
  "delivering", "needs-input", "working", "running"]);

export function feedWorkLive(status: string): boolean {
  return liveStatuses.has(status);
}

export function teamControlTarget(team: TeamView): FeedControlTarget {
  if (team.missionId) return { kind: "mission", id: team.missionId };
  if (team.goal) return { kind: "goal", id: team.goal.id };
  return { kind: "team", id: team.id, label: displayText(team.title, 100) };
}

export function feedDecision(item: QueueDecision, needsControl = false): FeedDecisionAttachment {
  const common = { targetId: item.origin.id, resolved: false };
  if (item.kind === "session") {
    const { prompt } = item;
    const promptId = String(prompt.id);
    const question = [prompt.title, prompt.detail, item.terminalOnly ? "Answer in the terminal." : undefined].filter(Boolean).join("\n");
    const destructive = Boolean(prompt.destructive || matchDestructive(question) || prompt.options.some(option => matchDestructive(option.label)));
    const options = item.terminalOnly ? [] : prompt.options.map(option => ({
      id: digest(item.key, question, prompt.hash, option.index, option.label, option.role),
      key: String(option.index), label: option.label,
      destructive: destructive && option.role !== "reject" && option.role !== "reject-with-feedback",
    }));
    return {
      ...common, kind: item.kind, decisionId: promptId, promptId, promptKind: prompt.kind,
      answerMode: prompt.multiSelect ? "multiple" : prompt.options.length ? "single" : "text", needsControl,
      question, destructive, options, requiresOwner: destructive || prompt.kind === "permission",
    };
  }
  const { decision, revision } = item;
  const destructive = decision.interrupt === "irreversible" || Boolean(matchDestructive(decision.question));
  const choices = decision.options.length ? decision.options : decision.recommendation?.answers ?? [];
  const options = choices.map((label, index) => ({
    id: digest(item.key, revision, decision.question, index, label),
    key: String(index), label, recommended: decision.recommendation?.answers.includes(label) ?? false,
    destructive: Boolean(matchDestructive(label)) || destructive && (decision.answerMode !== "approval" || index === 0),
  }));
  const risky = destructive || options.some(option => option.destructive);
  return {
    ...common, kind: item.kind, decisionId: decision.id, question: decision.question, revision,
    destructive: risky, options, answerMode: decision.answerMode === "multiple" ? "multiple" : options.length ? "single" : "text",
    requiresOwner: item.kind === "mission" || risky || decision.answerMode === "approval" || Boolean(decision.interrupt),
  };
}

export class FeedProjector {
  private cursors = new Map<string, number>();
  private syncStates = new Map<string, { checkpoint?: string; cursor?: string }>();
  private models = new Map<string, { revision: string; model?: string }>();
  private inspectedPostSeq = 0;
  private inspectedRetentionRevision = -1;
  private knownTeamPosts = new Map<string, Map<string, FeedPost["authority"]>>();
  private seeded = false;
  private readonly currentSources = new Map<string, { projectId: string; revision?: number; label: string; statusKey?: string; claimKey?: string }>();

  hasLaunch(kind: "team" | "goal", requestId: string) {
    return this.currentSources.has(`${kind}:${requestId}`);
  }

  private buildFeedFlow(entity: Entity) {
    const authority = this.deps.authority!;
    const ledger = authority.ledger ?? authority.coordinator.ledger;
    const directStates: Array<PersistedProvenanceState | undefined> = [];
    let teamIds: string[] | undefined;
    let sessionIds: string[] | undefined;
    if (entity.kind === "session") {
      try {
        const session = this.deps.manager.meta(entity.id).session;
        if (session.provenance) directStates.push(session.provenance);
      } catch {}
      sessionIds = [entity.id];
    } else if (entity.kind === "mission") {
      const mission = this.deps.missions.list().find(item => item.id === entity.id);
      if (mission) {
        teamIds = mission.subtasks.map(item => item.teamId).filter((v): v is string => Boolean(v));
        sessionIds = missionEgressSessions(authority, mission);
      }
    } else if (entity.kind === "goal") {
      const goal = this.deps.goals.list().find(item => item.id === entity.id);
      if (goal?.activeTeamId) {
        teamIds = [goal.activeTeamId];
      }
    } else if (entity.kind === "team") {
      teamIds = [entity.id];
    }
    return buildEntityEgressFlow(ledger, {
      goalId: entity.kind === "goal" ? entity.id : undefined,
      missionId: entity.kind === "mission" ? entity.id : undefined,
      teamIds,
      sessionIds,
      directStates,
      requireRecordedProvenance: true,
    });
  }

  private buildCombinedFeedFlow(entities: readonly Entity[]): ProvenanceFlowState {
    const combined = new ProvenanceFlowState();
    for (const entity of entities) {
      const part = this.buildFeedFlow(entity);
      if (part.unresolvedInput) combined.markUnknown();
      if (part.carriedRetiredLink) combined.markCarriedRetiredLink();
      for (const entry of part.entries()) combined.observe(entry);
    }
    return combined;
  }

  provenanceAllows(
    entity: Entity,
    extra?: {
      preCheckSnapshot?: ProvenanceSnapshot;
      allowHalted?: boolean;
    },
  ): { ok: true; snapshot?: ProvenanceSnapshot } | { ok: false } {
    if (!this.deps.authority) return { ok: true };
    const allowHalted = extra?.allowHalted === true;
    const targetProjectId = "projectId" in entity ? entity.projectId : undefined;
    try {
      const flow = this.buildFeedFlow(entity);
      const snap = extra?.preCheckSnapshot ?? flow.snapshot(
        this.deps.authority.coordinator,
        targetProjectId ? [{ kind: "enrollment", scopeId: targetProjectId }] : [],
        { allowHalted },
      );
      const verdict = compareBeforeSink(
        flow,
        snap,
        { kind: "feed-projection", ...(targetProjectId ? { targetProjectId } : {}), automatic: true },
        this.deps.authority.coordinator,
        undefined,
        { allowHalted },
      );
      return verdict.ok ? { ok: true, snapshot: snap } : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  acquireFeedEffect(
    entity: Entity,
    preCheckSnapshot?: ProvenanceSnapshot,
    options?: { allowHalted?: boolean },
  ): { ok: true; permit?: EffectPermit } | { ok: false } {
    if (!this.deps.authority) return { ok: true };
    const allowHalted = options?.allowHalted === true;
    const checked = this.provenanceAllows(entity, {
      ...(preCheckSnapshot ? { preCheckSnapshot } : {}),
      allowHalted,
    });
    if (!checked.ok || !checked.snapshot) return { ok: false };
    const gate = this.deps.authority.effectGate ?? this.deps.authority.coordinator.effectGate;
    const acquired = gate.tryAcquireEffectSync(
      checked.snapshot.capturedStamp,
      (stamp, opts) => this.deps.authority!.coordinator.verifyStamp(stamp, { ...opts, allowHalted }),
      { allowHalted },
    );
    if (!acquired.ok) return { ok: false };
    let transferred = false;
    try {
      const rechecked = this.provenanceAllows(entity, { preCheckSnapshot: checked.snapshot, allowHalted });
      if (!rechecked.ok) return { ok: false };
      transferred = true;
      return { ok: true, permit: acquired.permit };
    } finally {
      if (!transferred) acquired.permit.release();
    }
  }

  async acquireModelEffect(
    entities: readonly Entity[],
    options?: { extraProjectIds?: readonly string[] },
  ): Promise<
    | { ok: true; permit?: EffectPermit; snapshot?: ProvenanceSnapshot; revalidate: () => boolean }
    | { ok: false }
  > {
    if (!this.deps.authority) return { ok: true, revalidate: () => true };
    const authority = this.deps.authority;
    const extraScopes: ScopeKey[] = [];
    const seenProjects = new Set<string>();
    const addProject = (projectId: string | undefined) => {
      if (!projectId || seenProjects.has(projectId)) return;
      seenProjects.add(projectId);
      extraScopes.push({ kind: "enrollment", scopeId: projectId }, { kind: "project-halt", scopeId: projectId });
    };
    for (const id of options?.extraProjectIds ?? []) addProject(id);
    for (const entity of entities) {
      if ("projectId" in entity) addProject(entity.projectId);
    }
    let snapshot: ProvenanceSnapshot;
    try {
      const initialFlow = this.buildCombinedFeedFlow(entities);
      snapshot = initialFlow.snapshot(authority.coordinator, extraScopes, { allowHalted: false });
      const initialCheck = compareBeforeSink(
        initialFlow,
        snapshot,
        { kind: "feed-projection", automatic: true },
        authority.coordinator,
        undefined,
        { allowHalted: false },
      );
      if (!initialCheck.ok) return { ok: false };
    } catch {
      return { ok: false };
    }
    const gate = authority.effectGate ?? authority.coordinator.effectGate;
    const acquired = await gate.acquireEffect(
      snapshot.capturedStamp,
      (stamp, opts) => authority.coordinator.verifyStamp(stamp, { ...opts, allowHalted: false }),
      { allowHalted: false },
    );
    if (!acquired.ok) return { ok: false };
    const revalidate = (): boolean => {
      if (acquired.permit.signal.aborted) return false;
      try {
        const liveFlow = this.buildCombinedFeedFlow(entities);
        return compareBeforeSink(
          liveFlow,
          snapshot,
          { kind: "feed-projection", automatic: true },
          authority.coordinator,
          undefined,
          { allowHalted: false },
        ).ok;
      } catch {
        return false;
      }
    };
    let transferred = false;
    try {
      if (!revalidate()) return { ok: false };
      transferred = true;
      return { ok: true, permit: acquired.permit, snapshot, revalidate };
    } finally {
      if (!transferred) acquired.permit.release();
    }
  }

  private activeEntries(teamId: string, revision: number): Set<string> {
    try {
      const run = this.deps.teams.readRunForEntries?.(teamId);
      const ids = this.deps.blackboard.activeEntryIds?.(run ?? teamId, revision, { kind: "feed-projector" }) ?? [];
      return new Set(ids.map(id => digest("entry", teamId, id)));
    } catch (error) {
      if (error instanceof EvidenceError && error.code === "unavailable") return new Set();
      throw error;
    }
  }

  isPostSourceVisible(post: Pick<FeedPost, "sourceKey" | "linkedEntity" | "authority">): boolean {
    const link = post.linkedEntity;
    if (!post.sourceKey || !link || link.kind !== "team" || !this.deps.blackboard.activeEntryIds) return true;
    const teamId = link.id;
    const run = this.deps.teams.readRunForEntries?.(teamId);
    const tracked = this.store.teamEntryKeys(teamId);
    const trackedEntry = Object.entries(tracked).find(([, key]) => key === post.sourceKey);
    try {
      const activeIds = new Set(this.deps.blackboard.activeEntryIds(run ?? teamId, undefined, { kind: "feed-projector" }));
      if (trackedEntry) return activeIds.has(trackedEntry[0]);
      if (this.deps.blackboard.allEntryIds) {
        const allIds = this.deps.blackboard.allEntryIds(run ?? teamId);
        for (const entryId of allIds) {
          const base = digest("entry", teamId, entryId);
          if (post.sourceKey === base || post.sourceKey === FEED_QUESTION_KEY + base || post.sourceKey === FEED_ANSWER_KEY + base) {
            return activeIds.has(entryId);
          }
        }
        return true;
      }
      const isEntryLike = post.authority === "agent-claim"
        || post.authority === "owner-direction"
        || post.sourceKey.startsWith(FEED_QUESTION_KEY)
        || post.sourceKey.startsWith(FEED_ANSWER_KEY);
      if (isEntryLike && /^(?:question:|answer:)?[0-9a-f]{32}$/.test(post.sourceKey)) {
        for (const entryId of activeIds) {
          const base = digest("entry", teamId, entryId);
          if (post.sourceKey === base || post.sourceKey === FEED_QUESTION_KEY + base || post.sourceKey === FEED_ANSWER_KEY + base) {
            return true;
          }
        }
        return false;
      }
      return true;
    } catch (error) {
      if (error instanceof EvidenceError && error.code === "unavailable") return false;
      throw error;
    }
  }

  currentOpportunitySource(post: FeedPost, entries = new Map<string, Set<string>>()): boolean {
    const link = post.linkedEntity;
    if (!post.sourceKey || !link || link.kind === "project" || link.kind === "mission" || !link.projectId) return false;
    const current = this.currentSources.get(`${link.kind}:${link.id}`);
    if (!current || current.projectId !== link.projectId || current.label !== link.label) return false;
    if (link.kind !== "session" && current.revision !== link.revision) return false;
    if (link.kind === "team" && !current.statusKey && "get" in this.deps.teams) {
      let team: TeamView;
      try { team = this.deps.teams.get(link.id); }
      catch (error) {
        if (error instanceof TeamError && error.code === "team-not-found") return false;
        throw error;
      }
      if (team.revision !== link.revision || team.projectId !== link.projectId || displayText(team.title, 100) !== link.label) return false;
      current.statusKey = teamStatusKey(team);
    }
    if (current.statusKey === post.sourceKey || current.claimKey === post.sourceKey) return true;
    if (link.kind !== "team" || current.revision === undefined) return false;
    if (!entries.has(link.id)) entries.set(link.id, this.activeEntries(link.id, current.revision));
    return entries.get(link.id)!.has(post.sourceKey);
  }

  constructor(private readonly store: FeedStore, private readonly deps: FeedHost, private readonly holdsKey?: FeedKeyCheck) {
    this.seed();
  }

  seed(): void {
    if (this.seeded || !this.store.available()) return;
    this.store.runAtomic(() => {
      const existing = new Set(this.store.listProfiles().map(profile => profile.id));
      const now = new Date().toISOString();
      if (!existing.has(owner)) {
        this.store.upsertProfile({
          ...initialFields(now, "You"), id: owner, handle: "you", displayName: "You",
          bio: "You set direction and answer decisions for this workspace.",
          tier: "owner", badge: "owner", origin: "owner", role: "owner", status: "idle",
          accentColor: "#2364cc", bannerColor: "#162d50",
        });
      }
      for (const { takes, ...persona } of feedPersonas) {
        const id = digest("persona", persona.handle);
        if (!existing.has(id)) {
          this.store.upsertProfile({
            ...initialFields(now, persona.displayName), ...persona, id, origin: "swarm-persona", status: "idle",
          });
        }
      }
    });
    this.seeded = true;
  }

  async sync(signal?: AbortSignal, publish?: FeedPublisher, suppress?: FeedSuppressor): Promise<void> {
    if (signal?.aborted || !this.store.available()) return;
    this.seed();
    const revision = this.store.retentionRevision;
    const sessions = await this.deps.manager.list({ includeFullMessage: true });
    if (signal?.aborted) return;
    const { decisions } = await readDecisionQueue({ ...this.deps, manager: { list: async () => sessions } });
    if (signal?.aborted || !this.store.available() || revision !== this.store.retentionRevision) return;
    const { all: allTeams, selected: teams, keys: teamKeys } = projectionTeams(this.deps.teams);
    const goals = this.deps.goals.list();
    const missions = this.deps.missions.list();
    const controls = new Map<string, ProfileControl>();
    for (const [kind, plans] of [["goal", goals], ["mission", missions]] as const) {
      for (const plan of plans) if (plan.status === "paused" || feedWorkLive(plan.status)) controls.set(`${kind}:${plan.id}`, {
        target: { kind, id: plan.id, label: displayText(plan.title, 100) }, paused: plan.status === "paused",
      });
    }
    for (const team of teams) {
      const target = teamControlTarget(team);
      if (target.kind === "team" && team.status !== "paused" && !feedWorkLive(team.status)) continue;
      const control = target.kind === "team" ? { target, paused: team.status === "paused" } : controls.get(`${target.kind}:${target.id}`);
      if (control) controls.set(`team:${team.id}`, control);
    }
    const sessionControls = new Map<string, boolean>();
    for (const session of sessions) {
      if (session.attention.state !== "needs-you") continue;
      const managed = session.managedBy || (session.team && this.deps.missionManagedSession(session.id));
      const requiresControl = session.capabilities?.inputControl === 1 || "requiresControl" in session && session.requiresControl === true;
      sessionControls.set(session.id, session.backend === "cmux" || !managed && requiresControl);
    }
    const independent = sessions.filter(row => !row.archivedAt && !row.team && !row.swarm && !row.managedBy && !isEvalSession(row));
    const solo = recent(independent, row => row.attention.lastActivityAt);
    const models = new Map<string, { revision: string; model?: string }>();
    for (const session of solo) {
      const revision = this.deps.manager.metaRevision(session.id);
      if (!revision) continue;
      const cached = this.models.get(session.id);
      if (cached?.revision === revision) models.set(session.id, cached);
      else {
        try { models.set(session.id, { revision, model: this.deps.manager.meta(session.id).session.model }); }
        catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
      }
    }
    this.models = models;
    const entries = new Map<string, EntryHead[]>();
    const activeByTeam = new Map<string, Set<string>>();
    const allEntriesByTeam = new Map<string, string[]>();
    const cursors = new Map<string, number>();
    const syncStates = new Map<string, { checkpoint?: string; cursor?: string }>();
    const priorStates = new Map<string, { checkpoint?: string; cursor?: string }>();
    const baseRetentionRevision = this.store.retentionRevision;
    const basePostSeq = this.inspectedRetentionRevision === baseRetentionRevision ? this.inspectedPostSeq : 0;
    const workingTeamPosts = new Map<string, Map<string, FeedPost["authority"]>>();
    if (this.inspectedRetentionRevision === baseRetentionRevision) {
      for (const [teamId, keys] of this.knownTeamPosts) workingTeamPosts.set(teamId, new Map(keys));
    }
    const postScan = this.store.liveTeamPostKeysSince(basePostSeq);
    for (const item of postScan.records) {
      const map = workingTeamPosts.get(item.teamId) ?? new Map<string, FeedPost["authority"]>();
      map.set(item.sourceKey, item.authority);
      workingTeamPosts.set(item.teamId, map);
    }
    const trackedKeyTeams = this.store.teamEntryKeyTeams();
    const reconcileTeamIds = new Set<string>([
      ...teams.map(team => team.id),
      ...workingTeamPosts.keys(),
      ...trackedKeyTeams,
    ]);
    let blackboardUnavailable = false;
    for (const teamId of reconcileTeamIds) {
      const run = this.deps.teams.readRunForEntries?.(teamId);
      let activeLoaded = false;
      if (this.deps.blackboard.activeEntryIds) {
        try {
          activeByTeam.set(teamId, new Set(this.deps.blackboard.activeEntryIds(run ?? teamId, undefined, { kind: "feed-projector" })));
          activeLoaded = true;
        } catch (error) {
          if (!(error instanceof EvidenceError && error.code === "unavailable")) throw error;
          blackboardUnavailable = true;
        }
      }
      if (activeLoaded && this.deps.blackboard.allEntryIds) {
        try {
          allEntriesByTeam.set(teamId, this.deps.blackboard.allEntryIds(run ?? teamId));
        } catch (error) {
          if (!(error instanceof EvidenceError && error.code === "unavailable")) throw error;
          activeByTeam.delete(teamId);
          blackboardUnavailable = true;
        }
      }
    }
    for (const team of teams) {
      const run = this.deps.teams.readRunForEntries?.(team.id);
      if (run && this.deps.blackboard.syncRun) {
        const prior = this.syncStates.get(team.id);
        if (prior !== undefined) priorStates.set(team.id, prior);
        try {
          const syncPass = (start: { checkpoint?: string; cursor?: string } | undefined) => {
            const heads: EntryHead[] = [];
            const firstReq = start?.cursor !== undefined
              ? { cursor: start.cursor, limit: 100 }
              : start?.checkpoint !== undefined
                ? { checkpoint: start.checkpoint, limit: 100 }
                : { limit: 100 };
            let page = this.deps.blackboard.syncRun!(run, firstReq, { kind: "feed-projector" });
            if (page.resync.required && page.resync.reason !== "initial") {
              return { resync: page.resync.reason, heads: [] as EntryHead[], nextState: undefined as { checkpoint?: string; cursor?: string } | undefined };
            }
            let hops = 1;
            for (;;) {
              for (const change of page.changes) {
                if (change.type === "upsert") heads.push(change.head);
              }
              if (!page.more || !page.nextCursor) {
                return {
                  resync: undefined,
                  heads,
                  nextState: page.checkpoint ? { checkpoint: page.checkpoint } : start?.checkpoint ? { checkpoint: start.checkpoint } : undefined,
                };
              }
              if (hops >= 100) {
                return {
                  resync: undefined,
                  heads,
                  nextState: { ...(start?.checkpoint ? { checkpoint: start.checkpoint } : {}), cursor: page.nextCursor },
                };
              }
              page = this.deps.blackboard.syncRun!(run, { cursor: page.nextCursor, limit: 100 }, { kind: "feed-projector" });
              hops += 1;
              if (page.resync.required && page.resync.reason !== "initial") {
                return { resync: page.resync.reason, heads: [] as EntryHead[], nextState: undefined as { checkpoint?: string; cursor?: string } | undefined };
              }
            }
          };
          let result = syncPass(prior);
          if (result.resync !== undefined) {
            result = result.resync === "run-deleted"
              ? { resync: undefined, heads: [], nextState: undefined }
              : syncPass(undefined);
          }
          entries.set(team.id, result.heads);
          if (result.nextState !== undefined) syncStates.set(team.id, result.nextState);
        } catch (error) {
          if (!(error instanceof EvidenceError && error.code === "unavailable")) throw error;
          if (prior !== undefined) syncStates.set(team.id, prior);
        }
        continue;
      }
      const since = this.cursors.get(team.id) ?? 0;
      try {
        const page = this.deps.blackboard.list(run ?? team.id, { since, limit: 100 }, { kind: "feed-projector" });
        entries.set(team.id, page.entries);
        cursors.set(team.id, page.cursor);
      } catch (error) {
        if (!(error instanceof EvidenceError && error.code === "unavailable")) throw error;
        cursors.set(team.id, since);
      }
    }
    const { queuedEntries: held, staleSourceKeys, removedKeysByTeam } = this.store.runAtomic(() => {
      const projection = new HostProjection(this.store, decisions, controls, publish ?? (offer => {
        this.store.createPost(feedPostFrom(offer));
        return "created";
      }), this.holdsKey, entity => this.provenanceAllows(entity, { allowHalted: true }));
      for (const team of teams) projection.projectTeam(team, entries.get(team.id) ?? []);
      const stale = new Set<string>();
      const removedByTeam = new Map<string, Set<string>>();
      const markRemoved = (teamId: string, key: string) => {
        stale.add(key);
        const set = removedByTeam.get(teamId) ?? new Set<string>();
        set.add(key);
        removedByTeam.set(teamId, set);
      };
      const entryKeyPattern = /^(?:question:|answer:)?[0-9a-f]{32}$/;
      for (const teamId of reconcileTeamIds) {
        const recorded = projection.projectedEntryKeys.get(teamId);
        const activeIds = activeByTeam.get(teamId);
        const allIds = allEntriesByTeam.get(teamId);
        const existingMap = workingTeamPosts.get(teamId);
        if (!recorded && !activeIds) continue;
        const stored = this.store.teamEntryKeys(teamId);
        const next: Record<string, string> = { ...stored };
        let changed = false;
        if (recorded) {
          for (const [entryId, sourceKey] of recorded) {
            if (next[entryId] !== sourceKey) {
              next[entryId] = sourceKey;
              changed = true;
            }
          }
        }
        if (activeIds) {
          if (allIds) {
            for (const entryId of allIds) {
              const base = digest("entry", teamId, entryId);
              const candidates = [base, FEED_QUESTION_KEY + base, FEED_ANSWER_KEY + base];
              if (activeIds.has(entryId)) {
                if (existingMap) {
                  for (const key of candidates) {
                    if (existingMap.has(key) && next[entryId] !== key) {
                      next[entryId] = key;
                      changed = true;
                    }
                  }
                }
              } else {
                if (existingMap) {
                  for (const key of candidates) {
                    if (existingMap.has(key)) markRemoved(teamId, key);
                  }
                }
                if (entryId in next) {
                  markRemoved(teamId, next[entryId]!);
                  delete next[entryId];
                  changed = true;
                }
              }
            }
          } else if (existingMap) {
            const activeKeys = new Set<string>();
            for (const entryId of activeIds) {
              const base = digest("entry", teamId, entryId);
              activeKeys.add(base);
              activeKeys.add(FEED_QUESTION_KEY + base);
              activeKeys.add(FEED_ANSWER_KEY + base);
            }
            for (const [sourceKey, authority] of existingMap) {
              if (!entryKeyPattern.test(sourceKey)) continue;
              const isEntryLike = authority === "agent-claim"
                || authority === "owner-direction"
                || sourceKey.startsWith(FEED_QUESTION_KEY)
                || sourceKey.startsWith(FEED_ANSWER_KEY);
              if (isEntryLike && !activeKeys.has(sourceKey)) markRemoved(teamId, sourceKey);
            }
          }
          for (const [entryId, sourceKey] of Object.entries(next)) {
            if (!activeIds.has(entryId)) {
              markRemoved(teamId, sourceKey);
              delete next[entryId];
              changed = true;
            }
          }
        }
        if (changed) this.store.saveTeamEntryKeys(teamId, next);
      }
      const removedPostIds = stale.size > 0 ? this.store.removePostsBySourceKeys([...stale]) : new Set<string>();
      for (const postId of removedPostIds) stale.add(`update:${postId}`);
      for (const goal of recent(goals, row => row.updatedAt)) projection.projectPlan("goal", goal);
      for (const mission of recent(missions, row => row.updatedAt)) projection.projectPlan("mission", mission);
      for (const session of solo) projection.projectSession(session, models.get(session.id)?.model);
      projection.reconcile(sessionControls);
      return { queuedEntries: projection.queuedEntries, staleSourceKeys: [...stale], removedKeysByTeam: removedByTeam };
    });
    for (const [teamId, keys] of removedKeysByTeam) {
      const existing = workingTeamPosts.get(teamId);
      if (!existing) continue;
      for (const key of keys) existing.delete(key);
      if (existing.size === 0) workingTeamPosts.delete(teamId);
    }
    this.knownTeamPosts = workingTeamPosts;
    this.inspectedRetentionRevision = baseRetentionRevision;
    if (!blackboardUnavailable) this.inspectedPostSeq = postScan.maxSeq;
    else this.inspectedPostSeq = basePostSeq;
    if (staleSourceKeys.length > 0) suppress?.(staleSourceKeys);
    for (const [teamId, seq] of held) {
      cursors.set(teamId, Math.min(cursors.get(teamId) ?? 0, seq - 1));
      const prior = priorStates.get(teamId);
      if (prior !== undefined) syncStates.set(teamId, prior);
      else syncStates.delete(teamId);
    }
    this.cursors = cursors;
    this.syncStates = syncStates;
    this.currentSources.clear();
    for (const team of allTeams) this.currentSources.set(`team:${team.id}`, {
      projectId: team.projectId, revision: team.revision, label: displayText(team.title, 100),
      statusKey: teamKeys.get(team.id),
    });
    for (const goal of goals) this.currentSources.set(`goal:${goal.id}`, {
      projectId: goal.projectId, revision: goal.revision, label: displayText(goal.title, 100),
      statusKey: digest("goal", goal.id, goal.revision, goal.status),
    });
    for (const session of independent) {
      if (!session.projectId) continue;
      const post = sessionPost(session, decisions.some(item => item.kind === "session" && item.origin.id === session.id));
      this.currentSources.set(`session:${session.id}`, {
        projectId: session.projectId, label: displayText(session.title || session.provider, 100),
        statusKey: post.key, claimKey: post.claimKey,
      });
    }
  }
}

function sessionPost(session: SessionRow, pending = false) {
  const { attention, id } = session;
  const state = session.status === "running" ? attention.state : session.status;
  const waiting = session.status === "running" && (attention.limit ? "provider-limit" : attention.spinnerOnlySince ? "spinner-only" : undefined);
  const since = waiting ? attention.limit?.since ?? attention.spinnerOnlySince ?? attention.since : attention.since;
  const observed = waiting || (state === "needs-you" && !pending ? "waiting" : state);
  return {
    state, waiting, since, observed, key: digest("session", id, observed, since),
    claimKey: observed === "turn-finished" ? digest("session-message", id, since) : undefined,
  };
}

class HostProjection {
  private readonly feedPaused = new Set<string>();
  private readonly previous = new Map<string, FeedProfile>();
  private readonly actors = new Map<string, string>();
  private readonly roles = new Map<string, string>();
  private readonly pending = new Set<string>();
  readonly queuedEntries = new Map<string, number>();
  readonly projectedEntryKeys = new Map<string, Map<string, string>>();

  constructor(private readonly store: FeedStore, private readonly decisions: QueueDecision[],
    private readonly controls: ReadonlyMap<string, ProfileControl>, private readonly publish: FeedPublisher,
    private readonly holdsKey?: FeedKeyCheck,
    private readonly checkProvenance?: (entity: Entity) => { ok: true; snapshot?: ProvenanceSnapshot } | { ok: false }) {
    for (const profile of store.listProfiles()) {
      if (profile.origin === "host-entity") this.previous.set(profile.id, profile);
    }
    for (const item of decisions) this.pending.add(`${item.kind}:${item.origin.id}`);
  }

  private provenanceAllowsFeed(entity: Entity): { ok: true; snapshot?: ProvenanceSnapshot } | { ok: false } {
    return this.checkProvenance ? this.checkProvenance(entity) : { ok: true };
  }

  private actor(fields: HostProfile): string {
    const profile = hostProfile(fields);
    const control = this.controls.get(`${fields.entity.kind}:${fields.entity.id}`);
    if (control) {
      profile.controlTarget = control.target;
      profile.paused = control.paused;
      if (control.paused) profile.status = "paused";
    }
    const old = this.previous.get(profile.id);
    this.previous.delete(profile.id);
    if (!control && old?.paused && !old.controlTarget) this.feedPaused.add(profile.id);
    if (!old || (control && old.paused !== profile.paused) ||
        (!old.paused && old.status !== profile.status) || old.lastActiveAt < profile.lastActiveAt ||
        old.displayName !== profile.displayName || old.bio !== profile.bio || old.model !== profile.model || old.provider !== profile.provider ||
        old.role !== profile.role || !isDeepStrictEqual(old.linkedEntity, profile.linkedEntity) ||
        !isDeepStrictEqual(old.controlTarget, profile.controlTarget)) {
      this.store.upsertProfile(profile);
    }
    if (!fields.memberId) this.actors.set(`${fields.entity.kind}:${fields.entity.id}`, profile.id);
    this.roles.set(profile.id, fields.role);
    return profile.id;
  }

  private post(authorId: string, entity: Entity, sourceKey: string, at: string, draft: FeedPostDraft,
    authority: FeedPostAuthority = "host-receipt", entry?: FeedPostOffer["entry"]): boolean {
    if (this.feedPaused.has(authorId) || this.store.postBySourceKey(sourceKey)) return false;
    const checked = this.provenanceAllowsFeed(entity);
    if (!checked.ok) return false;
    const role = this.roles.get(authorId) ?? "agent";
    const withhold = this.withheld(draft);
    return this.publish({
      authorId, role, linkedEntity: entity, sourceKey, createdAt: at, draft, authority, withhold, entry,
      ...(checked.snapshot ? { provenanceSnapshot: checked.snapshot } : {}),
    }) === "queued";
  }

  private withheld(draft: FeedPostDraft): boolean {
    const holds = this.holdsKey;
    return holds !== undefined && (holds(draft) || holds(feedPostSource("plain", draft)?.sentences));
  }

  projectPlan(kind: "mission" | "goal", plan: Mission | ProductGoal): void {
    const label = displayText(plan.title, 100);
    const entity: Entity = { kind, id: plan.id, revision: plan.revision, label,
      ...("projectId" in plan ? { projectId: plan.projectId } : {}) };
    const coordinator = plan.lineup.coordinator;
    const id = this.actor({
      entity, role: kind === "goal" ? "goal" : "mission-coordinator", badge: "lead",
      provider: coordinator.provider, model: coordinator.model, joinedAt: plan.createdAt, lastActiveAt: plan.updatedAt,
      status: statusOf(plan.status, this.pending.has(`${kind}:${plan.id}`)),
    });
    if ("coordinator" in plan && plan.coordinator) this.actors.set(`session:${plan.coordinator.sessionId}`, id);
    this.post(id, entity, digest(kind, plan.id, plan.revision, plan.status), plan.updatedAt, { kind: "plan", status: plan.status });
    if ("result" in plan && plan.result?.revision === plan.revision) {
      this.post(id, entity, digest("mission-result", plan.id, plan.revision, plan.result.at), plan.result.at,
        { kind: "plan-result", said: plan.result.summary }, "agent-claim");
    }
  }

  projectSession(session: SessionRow, model?: string): void {
    const { attention, id, projectId, provider } = session;
    const label = displayText(session.title || provider, 100);
    const entity: Entity = { kind: "session", id, projectId, label };
    const pending = this.pending.has(`session:${id}`);
    const { state, waiting, since, observed, key, claimKey } = sessionPost(session, pending);
    const author = this.actor({
      entity, role: "session", badge: "worker", provider, model: model ?? session.teamModelProfile?.model,
      status: waiting && !pending ? "waiting" : statusOf(state, pending),
      joinedAt: session.createdAt, lastActiveAt: attention.lastActivityAt,
    });
    const receipt = { kind: "session", state: observed, tool: attention.lastTool, resetsAt: attention.limit?.resetsAt } as const;
    if (claimKey && this.store.postBySourceKey(claimKey)) return;
    const signalled = claimKey !== undefined && attention.source !== "screen" && attention.lastMessage !== TURN_INTERRUPTED_MESSAGE;
    const claim = signalled && attention.lastMessage ? { ...receipt, said: attention.lastMessage } : undefined;
    if (claimKey && claim && !this.withheld(claim) && writeFeedPost(feedVoice(author), claimKey, claim).fromSaid) {
      this.post(author, entity, claimKey, since, claim, "agent-claim");
    } else {
      this.post(author, entity, key, since, receipt);
    }
  }

  projectTeam(team: TeamView, entries: EntryHead[]): void {
    const label = displayText(team.title, 100);
    const entity: Entity = { kind: "team", id: team.id, projectId: team.projectId, revision: team.revision, label };
    const lead = this.actor({
      entity, role: "coordinator", badge: "lead", provider: team.lineup?.coordinator.provider ?? team.provider,
      model: team.lineup?.coordinator.model, status: statusOf(team.status, this.pending.has(`team:${team.id}`)),
      joinedAt: team.createdAt, lastActiveAt: team.lastActivityAt,
    });
    this.post(lead, entity, teamStatusKey(team), team.updatedAt,
      { kind: "team", status: team.status, round: team.round });
    const members = new Map<string, string>();
    for (const member of team.members) {
      const { role, memberId, sessionId } = member;
      const coordinator = role === "project-manager" || role === "permission-coordinator";
      const reviewer = role === "reviewer" || role === "evaluator" || role === "judge" || role === "intent-checker";
      const pending = this.pending.has(`session:${sessionId}`) || this.decisions.some(item =>
        item.kind === "team" && item.origin.id === team.id && item.decision.memberId === memberId);
      const state = team.status === "paused" ? "paused" : member.status;
      const id = this.actor({
        entity, role, memberId, title: member.title,
        badge: coordinator ? "lead" : reviewer ? "verifier" : "worker",
        status: statusOf(state, pending), provider: member.modelProfile?.provider ?? member.provider ?? team.provider,
        model: member.modelProfile?.model, joinedAt: member.startedAt ?? team.createdAt,
        lastActiveAt: member.reportedAt ?? member.lastActivityAt ?? member.startedAt ?? team.createdAt,
      });
      this.actors.set(`session:${sessionId}`, id);
      members.set(memberId, id);
    }
    for (const reason of team.waitReasons ?? []) {
      if (reason.kind !== "stalled" && reason.kind !== "spinner-only" && reason.kind !== "provider-limit") continue;
      const id = reason.memberId && members.get(reason.memberId) || lead;
      this.post(id, entity, digest("wait", team.id, team.revision, reason.kind, reason.memberId, reason.taskId, reason.since, reason.resetsAt),
        reason.since ?? team.updatedAt, { kind: "wait", reason: reason.kind, resetsAt: reason.resetsAt });
    }
    for (const entry of entries) {
      if (entry.runId !== team.id || entry.state !== "active" || entry.scope !== "run") continue;
      const direction = entry.author === "owner" && entry.kind === "direction" && entry.authority === "direction";
      if (direction && team.steering.some(item => item.at === entry.at && !ownerSteering(item))) continue;
      const receipt = entry.author === "host" && entry.authority === "receipt" && (entry.kind === "check" || entry.kind === "integration");
      const authority = direction ? "owner-direction" : receipt ? "host-receipt" : "agent-claim";
      const author = direction ? owner : entry.authorMemberId && members.get(entry.authorMemberId) || lead;
      const report = entry.kind === "report" ? REPORT_PREFIX.exec(entry.summary) : null;
      const said = report ? entry.summary.slice(report[0].length) : direction ? entry.summary.replace(DIRECTION_PREFIX, "") : entry.summary;
      const key = digest("entry", team.id, entry.entryId);
      const question = report?.[1] === "question";
      const aside = question ? FEED_QUESTION_KEY : direction && entry.summary.startsWith("owner answer:") ? FEED_ANSWER_KEY : "";
      if (aside && this.store.postBySourceKey(key)) continue;
      const fullKey = aside + key;
      const teamKeys = this.projectedEntryKeys.get(team.id) ?? new Map<string, string>();
      teamKeys.set(entry.entryId, fullKey);
      this.projectedEntryKeys.set(team.id, teamKeys);
      const queued = this.post(author, { ...entity, revision: entry.revision }, fullKey, entry.at,
        { kind: "entry", entry: entry.kind, report: report?.[1], said, receipt }, authority, { runId: team.id, id: entry.entryId });
      if (queued && !this.queuedEntries.has(team.id)) this.queuedEntries.set(team.id, entry.seq);
    }
  }

  reconcile(sessionControls: ReadonlyMap<string, boolean>): void {
    const live = new Set<string>();
    const withheld = new Set<string>();
    for (const item of this.decisions) {
      const decision = feedDecision(item, sessionControls.get(item.origin.id) ?? true);
      const sourceKey = digest("decision", item.key, decision.revision, decision.question, decision.options, decision.promptKind, decision.answerMode);
      if (sensitiveFeedText(decision.question) || decision.options.some(option => sensitiveFeedText(option.label)) || this.holdsKey?.(decision)) {
        decision.question = "Sensitive text withheld. Answer in the original workspace.";
        decision.options = [];
        decision.requiresOwner = true;
      }
      const label = displayText(item.origin.title, 100);
      const linkedEntity: Entity = { kind: item.kind, id: item.origin.id, label,
        ...(item.kind !== "mission" ? { projectId: item.origin.projectId } : {}),
        ...(item.kind !== "session" ? { revision: item.revision } : {}) };
      if (!this.provenanceAllowsFeed(linkedEntity).ok) {
        withheld.add(decisionKey(decision));
        continue;
      }
      live.add(sourceKey);
      const post = this.store.postBySourceKey(sourceKey);
      if (post) {
        this.previous.delete(post.authorId);
        if (post.decision?.resolvedSummary === absent || (!post.decision?.resolved && !isDeepStrictEqual(post.decision, decision))) {
          this.store.updatePostDecision(post.id, () => decision);
        }
        continue;
      }
      const authorId = this.actors.get(`${item.kind}:${item.origin.id}`) ?? this.actor({
        entity: linkedEntity, role: item.kind, badge: item.kind === "session" ? "worker" : "lead",
        status: "needs-you", joinedAt: item.since, lastActiveAt: item.since,
      });
      this.store.createPost({
        authorId, kind: "decision", authority: "host-receipt", stance: "neutral", sourceKey,
        linkedEntity, decision, body: composeFeedPost(feedVoice(authorId), sourceKey, { kind: "decision" }), createdAt: item.since,
      });
    }
    const open = this.store.openDecisions();
    const asked = new Map<string, number>();
    for (const { sourceKey, decision } of open) {
      if (decision && sourceKey && live.has(sourceKey)) asked.set(decisionKey(decision), decision.revision ?? 0);
    }
    for (const { id, sourceKey, decision: prior } of open) {
      if (!prior || !sourceKey || live.has(sourceKey)) continue;
      const key = decisionKey(prior);
      const next = withheld.has(key) ? { ...prior, question: withheldOpen, options: [], needsControl: true } : {
        ...prior,
        question: prior.question === withheldOpen ? withheldText : prior.question,
        resolved: true,
        resolvedSummary: (asked.get(key) ?? 0) > (prior.revision ?? 0) ? askedAgain : absent,
      };
      if (!isDeepStrictEqual(prior, next)) this.store.updatePostDecision(id, () => next);
    }
    for (const stale of this.previous.values()) {
      if (stale.controlTarget || stale.status !== "stopped" && !stale.paused)
        this.store.upsertProfile({ ...stale, status: "stopped", controlTarget: undefined });
    }
  }
}
