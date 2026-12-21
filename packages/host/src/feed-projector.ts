import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { matchDestructive } from "@infinite/attention";
import {
  FEED_MAX_POST_LENGTH, FEED_OWNER_PROFILE_ID, avatarInitials, sanitizeHandle,
  type FeedAgentStatus, type FeedControlTarget, type FeedDecisionAttachment, type FeedLinkedEntity,
  type FeedPost, type FeedPostAuthority, type FeedProfile,
} from "@infinite/attention/feed";
import { readDecisionQueue } from "./decision-queue-read.js";
import type { QueueDecision } from "./decision-queue.js";
import type { Blackboard } from "./evidence/blackboard.js";
import type { EntryHead } from "./evidence/entry-types.js";
import { EvidenceError } from "./evidence/types.js";
import { feedPersonas, sensitiveFeedText } from "./feed-runner.js";
import type { FeedStore } from "./feed-store.js";
import type { ProductGoal } from "./goal-types.js";
import type { GoalService } from "./goals.js";
import type { Manager } from "./manager.js";
import type { Mission } from "./mission-types.js";
import type { MissionService } from "./missions.js";
import { ownerSteering, type TeamView } from "./team-types.js";
import type { TeamService } from "./teams.js";
import { isEvalSession } from "./types.js";

export type FeedHost = Parameters<typeof readDecisionQueue>[0] & {
  manager: Pick<Manager, "meta" | "metaRevision">;
  teams: Pick<TeamService, "list">;
  missions: Pick<MissionService, "list">;
  goals: Pick<GoalService, "list">;
  blackboard: Pick<Blackboard, "list"> & Partial<Pick<Blackboard, "activeEntryIds">>;
  missionManagedSession(id: string): boolean;
};

type SessionRow = Awaited<ReturnType<FeedHost["manager"]["list"]>>[number];
type Entity = Exclude<FeedLinkedEntity, { kind: "project" }>;
type ProfileControl = { target: FeedControlTarget; paused: boolean };
type HostProfile = Pick<FeedProfile, "role" | "badge" | "status" | "joinedAt" | "lastActiveAt" | "provider" | "model"> & {
  entity: Entity;
  memberId?: string;
  title?: string;
};

const owner = FEED_OWNER_PROFILE_ID;
const absent = "No longer in host decision queue";
const completed = new Set(["ready-for-review", "merged", "no-change", "achieved", "no-opportunity", "limit-reached", "cancelled", "exited"]);

function digest(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

export function feedEntityId(entity: Entity, memberId?: string) {
  return digest("entity", entity.kind, entity.id, memberId);
}

function displayText(raw: string, limit = FEED_MAX_POST_LENGTH): string {
  if (sensitiveFeedText(raw)) return "Sensitive text withheld";
  const text = raw.trim().replace(/\s+/g, " ");
  return text.length <= limit ? text : text.slice(0, limit - 1).trimEnd() + "…";
}

function initialFields(at: string, name: string) {
  return {
    joinedAt: at, lastActiveAt: at, avatarInitials: avatarInitials(name),
    paused: false, mutedByOwner: false, followedByOwner: false,
    followerCount: 0, followingCount: 0, postCount: 0, heatScore: 0,
  };
}

function hostProfile({ entity, memberId, title, role, badge, status, joinedAt, lastActiveAt, provider, model }: HostProfile): FeedProfile {
  const id = feedEntityId(entity, memberId);
  const handle = sanitizeHandle(role).slice(0, 13) + "_" + id.slice(0, 10);
  const displayName = displayText(title || entity.label || role, 80);
  const palette = feedPersonas[Number.parseInt(id.slice(0, 2), 16) % feedPersonas.length];
  return {
    ...initialFields(joinedAt, displayName),
    id, handle, displayName, role, badge, status, paused: status === "paused", lastActiveAt, provider, model,
    tier: badge === "lead" ? "top" : "swarm", origin: "host-entity",
    bio: `${role.replaceAll("-", " ")} · ${entity.label || entity.kind}`,
    accentColor: palette.accentColor, bannerColor: palette.bannerColor, linkedEntity: entity,
  };
}

function statusOf(status: string, pending: boolean): FeedAgentStatus {
  if (status === "paused") return "paused";
  if (completed.has(status) || status === "stopped") return "stopped";
  if (pending) return "needs-you";
  switch (status) {
    case "unavailable": case "recording-error": case "blocked": return "fault";
    case "queued": case "waiting": case "needs-input": case "needs-you": return "waiting";
    case "turn-finished": case "idle": case "reported": return "idle";
    default: return "working";
  }
}

function recent<T extends { status: string }>(rows: T[], time: (row: T) => string): T[] {
  let finished = 0;
  return rows.slice().sort((a, b) => time(b).localeCompare(time(a)))
    .filter(row => !completed.has(row.status) || finished++ < 12).reverse();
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
  private models = new Map<string, { revision: string; model?: string }>();
  private seeded = false;
  private readonly currentSources = new Map<string, { projectId: string; revision?: number; label: string; statusKey: string }>();

  hasLaunch(kind: "team" | "goal", requestId: string) {
    return this.currentSources.has(`${kind}:${requestId}`);
  }

  private activeEntries(teamId: string, revision: number): Set<string> {
    try {
      const ids = this.deps.blackboard.activeEntryIds?.(teamId, revision) ?? [];
      return new Set(ids.map(id => digest("entry", teamId, id)));
    } catch (error) {
      if (error instanceof EvidenceError && error.code === "unavailable") return new Set();
      throw error;
    }
  }

  currentOpportunitySource(post: FeedPost, entries = new Map<string, Set<string>>()): boolean {
    const link = post.linkedEntity;
    if (!post.sourceKey || !link || link.kind === "project" || link.kind === "mission" || !link.projectId) return false;
    const current = this.currentSources.get(`${link.kind}:${link.id}`);
    if (!current || current.projectId !== link.projectId || current.label !== link.label) return false;
    if (link.kind !== "session" && current.revision !== link.revision) return false;
    if (current.statusKey === post.sourceKey) return true;
    if (link.kind !== "team" || current.revision === undefined) return false;
    if (!entries.has(link.id)) entries.set(link.id, this.activeEntries(link.id, current.revision));
    return entries.get(link.id)!.has(post.sourceKey);
  }

  constructor(private readonly store: FeedStore, private readonly deps: FeedHost) {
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

  async sync(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || !this.store.available()) return;
    this.seed();
    const revision = this.store.retentionRevision;
    const sessions = await this.deps.manager.list({ includeFullMessage: true });
    if (signal?.aborted) return;
    const { decisions } = await readDecisionQueue({ ...this.deps, manager: { list: async () => sessions } });
    if (signal?.aborted || !this.store.available() || revision !== this.store.retentionRevision) return;
    const allTeams = this.deps.teams.list();
    const teams = recent(allTeams, row => row.updatedAt);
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
    const independent = sessions.filter(row => !row.archivedAt && !row.team && !row.managedBy && !isEvalSession(row));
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
    const cursors = new Map<string, number>();
    for (const team of teams) {
      const since = this.cursors.get(team.id) ?? 0;
      try {
        const page = this.deps.blackboard.list(team.id, { since, limit: 100 });
        entries.set(team.id, page.entries);
        cursors.set(team.id, page.cursor);
      } catch (error) {
        if (!(error instanceof EvidenceError && error.code === "unavailable")) throw error;
        cursors.set(team.id, since);
      }
    }
    this.store.runAtomic(() => {
      const projection = new HostProjection(this.store, decisions, controls);
      for (const team of teams) projection.projectTeam(team, entries.get(team.id) ?? []);
      for (const goal of recent(goals, row => row.updatedAt)) projection.projectPlan("goal", goal);
      for (const mission of recent(missions, row => row.updatedAt)) projection.projectPlan("mission", mission);
      for (const session of solo) projection.projectSession(session, models.get(session.id)?.model);
      projection.reconcile(sessionControls);
    });
    this.cursors = cursors;
    this.currentSources.clear();
    for (const [kind, plans] of [["team", allTeams], ["goal", goals]] as const) {
      for (const plan of plans) this.currentSources.set(`${kind}:${plan.id}`, {
        projectId: plan.projectId, revision: plan.revision, label: displayText(plan.title, 100),
        statusKey: "round" in plan ? digest("team", plan.id, plan.revision, plan.status, plan.round)
          : digest("goal", plan.id, plan.revision, plan.status),
      });
    }
    for (const session of independent) {
      if (session.projectId) this.currentSources.set(`session:${session.id}`, {
        projectId: session.projectId, label: displayText(session.title || session.provider, 100),
        statusKey: sessionPost(session, decisions.some(item => item.kind === "session" && item.origin.id === session.id)).key,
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
  return { state, waiting, since, observed, key: digest("session", id, observed, since) };
}

class HostProjection {
  private readonly feedPaused = new Set<string>();
  private readonly previous = new Map<string, FeedProfile>();
  private readonly actors = new Map<string, string>();
  private readonly pending = new Set<string>();

  constructor(private readonly store: FeedStore, private readonly decisions: QueueDecision[],
    private readonly controls: ReadonlyMap<string, ProfileControl>) {
    for (const profile of store.listProfiles()) {
      if (profile.origin === "host-entity") this.previous.set(profile.id, profile);
    }
    for (const item of decisions) this.pending.add(`${item.kind}:${item.origin.id}`);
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
        old.displayName !== profile.displayName || old.model !== profile.model || old.provider !== profile.provider ||
        old.role !== profile.role || !isDeepStrictEqual(old.linkedEntity, profile.linkedEntity) ||
        !isDeepStrictEqual(old.controlTarget, profile.controlTarget)) {
      this.store.upsertProfile(profile);
    }
    if (!fields.memberId) this.actors.set(`${fields.entity.kind}:${fields.entity.id}`, profile.id);
    return profile.id;
  }

  private post(authorId: string, entity: Entity, sourceKey: string, at: string, body: string, authority: FeedPostAuthority = "host-receipt"): void {
    if (this.feedPaused.has(authorId) || this.store.postBySourceKey(sourceKey)) return;
    this.store.createPost({
      authorId, linkedEntity: entity, sourceKey, createdAt: at, body: displayText(body),
      kind: "post", authority, stance: "neutral",
    });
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
    this.post(id, entity, digest(kind, plan.id, plan.revision, plan.status), plan.updatedAt,
      `${label} is ${plan.status.replaceAll("-", " ")} at revision ${plan.revision}. #${kind}`);
    if ("result" in plan && plan.result?.revision === plan.revision) {
      this.post(id, entity, digest("mission-result", plan.id, plan.revision, plan.result.at), plan.result.at,
        `${label}. ${plan.result.summary}`, "agent-claim");
    }
  }

  projectSession(session: SessionRow, model?: string): void {
    const { attention, id, projectId, provider } = session;
    const label = displayText(session.title || provider, 100);
    const entity: Entity = { kind: "session", id, projectId, label };
    const pending = this.pending.has(`session:${id}`);
    const { state, waiting, since, observed, key } = sessionPost(session, pending);
    const author = this.actor({
      entity, role: "session", badge: "worker", provider, model: model ?? session.teamModelProfile?.model,
      status: waiting && !pending ? "waiting" : statusOf(state, pending),
      joinedAt: session.createdAt, lastActiveAt: attention.lastActivityAt,
    });
    this.post(author, entity, key, since,
      `${label} · ${observed.replaceAll("-", " ")}. #session`);
  }

  projectTeam(team: TeamView, entries: EntryHead[]): void {
    const label = displayText(team.title, 100);
    const entity: Entity = { kind: "team", id: team.id, projectId: team.projectId, revision: team.revision, label };
    const lead = this.actor({
      entity, role: "coordinator", badge: "lead", provider: team.lineup?.coordinator.provider ?? team.provider,
      model: team.lineup?.coordinator.model, status: statusOf(team.status, this.pending.has(`team:${team.id}`)),
      joinedAt: team.createdAt, lastActiveAt: team.lastActivityAt,
    });
    this.post(lead, entity, digest("team", team.id, team.revision, team.status, team.round), team.updatedAt,
      `${label} · ${team.status.replaceAll("-", " ")} at revision ${team.revision}. #team`);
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
        reason.since ?? team.updatedAt, `${label} · ${reason.summary} #${reason.kind}`);
    }
    for (const entry of entries) {
      if (entry.runId !== team.id || entry.state !== "active" || entry.scope !== "run") continue;
      const direction = entry.author === "owner" && entry.kind === "direction" && entry.authority === "direction";
      if (direction && team.steering.some(item => item.at === entry.at && !ownerSteering(item))) continue;
      const receipt = entry.author === "host" && entry.authority === "receipt" && (entry.kind === "check" || entry.kind === "integration");
      const authority = direction ? "owner-direction" : receipt ? "host-receipt" : "agent-claim";
      const author = direction ? owner : entry.authorMemberId && members.get(entry.authorMemberId) || lead;
      this.post(author, { ...entity, revision: entry.revision }, digest("entry", team.id, entry.entryId), entry.at,
        `${label} · ${entry.summary} #${entry.kind}`, authority);
    }
  }

  reconcile(sessionControls: ReadonlyMap<string, boolean>): void {
    const live = new Set<string>();
    for (const item of this.decisions) {
      const decision = feedDecision(item, sessionControls.get(item.origin.id) ?? true);
      const sourceKey = digest("decision", item.key, decision.revision, decision.question, decision.options, decision.promptKind, decision.answerMode);
      if (sensitiveFeedText(decision.question) || decision.options.some(option => sensitiveFeedText(option.label))) {
        decision.question = "Sensitive text withheld. Answer in the original workspace.";
        decision.options = [];
        decision.requiresOwner = true;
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
      const label = displayText(item.origin.title, 100);
      const linkedEntity: Entity = { kind: item.kind, id: item.origin.id, label,
        ...(item.kind !== "mission" ? { projectId: item.origin.projectId } : {}),
        ...(item.kind !== "session" ? { revision: item.revision } : {}) };
      const authorId = this.actors.get(`${item.kind}:${item.origin.id}`) ?? this.actor({
        entity: linkedEntity, role: item.kind, badge: item.kind === "session" ? "worker" : "lead",
        status: "needs-you", joinedAt: item.since, lastActiveAt: item.since,
      });
      this.store.createPost({
        authorId, kind: "decision", authority: "host-receipt", stance: "neutral", sourceKey,
        linkedEntity, decision, body: `${label} needs your decision. #decision`, createdAt: item.since,
      });
    }
    for (const post of this.store.openDecisions()) {
      if (post.sourceKey && !live.has(post.sourceKey)) {
        this.store.updatePostDecision(post.id, prior => prior.resolved ? prior : {
          ...prior, resolved: true, resolvedSummary: absent,
        });
      }
    }
    for (const stale of this.previous.values()) {
      if (stale.controlTarget || stale.status !== "stopped" && !stale.paused)
        this.store.upsertProfile({ ...stale, status: "stopped", controlTarget: undefined });
    }
  }
}
