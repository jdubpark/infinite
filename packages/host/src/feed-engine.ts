import { createHash } from "node:crypto";
import {
  FEED_MAX_POST_LENGTH, FEED_OWNER_PROFILE_ID as ownerId, feedSpeedIntervalMs, scoreArenaTarget,
  type FeedActionReceipt, type FeedAnswerDecisionRequest, type FeedAnswerDecisionResponse,
  type FeedArenaConfigRequest, type FeedArenaConfigResponse, type FeedArenaSpeed,
  type FeedCreatePostRequest, type FeedCreatePostResponse, type FeedEngageRequest,
  type FeedEngageResponse, type FeedLinkedEntity, type FeedPost, type FeedPostView,
  type FeedOpportunitiesResponse, type FeedOpportunity, type FeedOpportunityActionRequest, type FeedOpportunityActionResponse,
  type FeedProfile, type FeedProfileActionRequest, type FeedProfileActionResponse,
  type FeedReadNotificationsRequest, type FeedReadNotificationsResponse, type FeedStance,
  type FeedSpaceRequest,
} from "@infinite/attention/feed";
import { authorize, checkDecision, currentActor, debateWithheld, opposing, recorded, rethrowDebateWithheld, rotate } from "./feed-engine-helpers.js";
import { DEFAULT_FEED_TURNS_PER_HOUR } from "./config.js";
import { deriveOpportunities } from "./feed-opportunities.js";
import { readDecisionQueue } from "./decision-queue-read.js";
import {
  feedDecision, feedPostFrom, feedWorkLive, teamControlTarget,
  type FeedHost, type FeedPostOffer, type FeedProjector, type FeedPublisher,
} from "./feed-projector.js";
import {
  FEED_QUESTION_KEY, refuseSensitiveContext, sensitiveFeedText, type FeedAgentTurnInput, type FeedAgentTurnRunner, type FeedPostWriteInput,
  unsafeOpportunityText,
} from "./feed-runner.js";
import { FeedSpaces } from "./feed-spaces.js";
import { FeedError, type FeedRuntime, type FeedStore } from "./feed-store.js";
import { ProjectionRefreshController } from "./feed-projection-refresh.js";
import type { EvidenceStore } from "./evidence/store.js";
import type { WorkChangeBus } from "./work-change-bus.js";
import { feedPostSource, feedVoice } from "./feed-voice.js";
import type { FuseService } from "./fuse/service.js";
import { parseCreateGoal } from "./goal-types.js";
import type { GoalService } from "./goals.js";
import type { HaltService } from "./halt/service.js";
import type { MissionService } from "./missions.js";
import { createTeamSchema } from "./team-types.js";
import { TeamError, type TeamService } from "./teams.js";
import type { Config, Role } from "./types.js";

export interface FeedControls extends FeedHost {
  teams: TeamService;
  goals: GoalService;
  missions: MissionService;
  config: Config;
  assertNoHandoff(projectId: string): void;
  startInProject<T>(projectId: string, start: () => Promise<T>): Promise<T>;
}

interface FeedDependencies {
  store: FeedStore;
  projector: Pick<FeedProjector, "sync">
    & Partial<Pick<FeedProjector, "currentOpportunitySource" | "hasLaunch" | "isPostSourceVisible" | "provenanceAllows" | "acquireFeedEffect" | "acquireModelEffect">>;
  runner: FeedAgentTurnRunner;
  halt: Pick<HaltService, "check">;
  fuse: Pick<FuseService, "check">;
  config: Pick<Config, "feed" | "projects">;
  host?: FeedControls;
  changeBus?: WorkChangeBus;
  cmuxEnabled?: boolean;
  evidence?: EvidenceStore;
}

type ControlTarget = {
  kind: "mission" | "team" | "goal";
  id: string;
  revision: number;
  paused: boolean;
  live: boolean;
};

type PostWrite = {
  offer: FeedPostOffer;
  input: FeedPostWriteInput;
  projectIds: readonly string[];
  revision: number;
  started: boolean;
};

const POST_WRITE_CONCURRENCY = 2;

type SessionAnswer = (sessionId: string, body: {
  requestId: string; promptId: number; option?: number; text?: string;
}, verifyOnly: boolean) => Promise<void>;

export class FeedEngine {
  readonly store: FeedStore;
  private readonly spaces: FeedSpaces;
  private readonly projectionRefresh: ProjectionRefreshController;
  private readonly unregisterTelemetry?: () => void;
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private readonly shutdown = new AbortController();
  private projection?: Promise<void>;
  private lastSyncAt = -Infinity;
  private lastProjectIds: readonly string[] = [];
  private active?: Promise<FeedPostView[]>;
  private pendingPost?: string;
  private readonly launchingOpportunities = new Set<string>();
  private tickSeq = 0;
  private lastTickAt: string | null = null;
  private speed: FeedArenaSpeed;
  private readonly writes = new Map<string, PostWrite>();
  private readonly writing = new Set<Promise<void>>();
  private staged?: Map<string, PostWrite>;

  constructor(private readonly deps: FeedDependencies) {
    this.store = deps.store;
    if (deps.host) this.store.useTargets(deps.host);
    this.speed = (this.store.available() ? this.store.getSpeed() : undefined) ?? deps.config.feed?.speed ?? "paused";
    this.spaces = new FeedSpaces(this.store, deps.runner, phase => {
      if (this.stopped || deps.config.feed?.enabled === false) return "Feed discussions are off.";
      const state = this.gate([], 0, phase);
      if (state.runtime === "halted") return "The host has halted work.";
      if (state.runtime === "fuse-held") return "The host has paused discussions at a usage limit.";
      return null;
    });
    this.projectionRefresh = new ProjectionRefreshController({
      changeBus: deps.changeBus,
      cmuxEnabled: deps.cmuxEnabled,
      canRunBackground: () => !this.stopped && this.store.available() && !this.haltReason(),
      runSync: () => this.sync(0),
    });
    if (deps.evidence) {
      this.unregisterTelemetry = deps.evidence.registerTelemetry(() => this.projectionRefresh.telemetry());
    }
  }

  private get host(): FeedControls {
    if (!this.deps.host) throw new FeedError("host-unavailable", "Host controls are unavailable.", 503);
    return this.deps.host;
  }

  private projectIds(link?: FeedLinkedEntity): readonly string[] | undefined {
    if (!link) return [];
    if (link.kind === "mission") {
      const ids = this.deps.host?.missions.peek(link.id)?.repoProjectIds;
      return ids?.length ? ids : undefined;
    }
    const id = link.kind === "project" ? link.id : link.projectId;
    return id ? [id] : undefined;
  }

  private sourcePresent(link?: FeedLinkedEntity): boolean {
    const { host } = this.deps;
    if (!host || !link || link.kind === "project") return true;
    try {
      switch (link.kind) {
        case "team": return host.teams.hasRecordFile(link.id);
        case "mission": return host.missions.hasRecordFile(link.id);
        case "goal": return !!host.goals.get(link.id);
        case "session": return !!host.manager.meta(link.id);
      }
    } catch {
      return false;
    }
  }

  private entryActive({ entry }: FeedPostOffer): boolean {
    const { host } = this.deps;
    if (!host || !entry) return true;
    try {
      const run = host.teams.readRunForEntries?.(entry.runId);
      return host.blackboard.get(run ?? entry.runId, entry.id, { kind: "feed-projector" })?.head.state === "active";
    } catch {
      return false;
    }
  }

  private sourcesPresent(thread: FeedPostView[], source?: FeedPost): boolean {
    const checkPost = (post: Pick<FeedPost, "id" | "linkedEntity">) => {
      if (!this.sourcePresent(post.linkedEntity)) return false;
      const info = this.store.postSourceInfo(post.id);
      if (!info) return false;
      return this.deps.projector.isPostSourceVisible?.(info) !== false;
    };
    return thread.every(checkPost) && (!source || checkPost(source));
  }

  private haltReason(projectIds: readonly string[] = []) {
    try {
      const host = this.deps.halt.check({});
      if (host.state !== "clear") return host.reason || "Host work is halted.";
      for (const projectId of projectIds) {
        const result = this.deps.halt.check({ projectId });
        if (result.state !== "clear") return result.reason || "Project work is halted.";
      }
    } catch {
      return "Halt state unavailable.";
    }
  }

  runtime(): FeedRuntime {
    return this.gate(this.lastProjectIds);
  }

  private gate(projectIds: readonly string[], reservedTurns = 0, phase: "admission" | "return" = "admission"): FeedRuntime {
    const { config, fuse, runner } = this.deps;
    const state = { speed: this.speed, tickSeq: this.tickSeq, lastTickAt: this.lastTickAt, model: runner.model };
    const haltReason = this.haltReason(projectIds);
    if (haltReason) return { ...state, runtime: "halted", haltReason };
    try {
      for (const scope of projectIds.length ? projectIds.map(projectId => ({ projectId })) : [{}]) {
        const result = fuse.check(scope);
        if (result.state === "halted") return { ...state, runtime: "halted", haltReason: result.reason };
        if (result.state !== "closed") return { ...state, runtime: "fuse-held", fuseReason: result.cause };
      }
      const limit = config.feed?.maxTurnsPerHour ?? DEFAULT_FEED_TURNS_PER_HOUR;
      if (phase === "admission" && runner.runtime === "llm" && this.store.modelTurnsLastHour() + reservedTurns >= limit)
        return { ...state, runtime: "fuse-held", fuseReason: "Feed reached its hourly model turn limit." };
    } catch {
      return { ...state, runtime: "fuse-held", fuseReason: "Fuse state unavailable." };
    }
    const paused = this.stopped || config.feed?.enabled === false || this.speed === "paused";
    return { ...state, runtime: paused ? "paused" : runner.runtime };
  }

  private allowed(manual = false) {
    if (this.stopped || this.deps.config.feed?.enabled === false) return false;
    const { runtime } = this.runtime();
    return runtime === this.deps.runner.runtime || (manual && runtime === "paused");
  }

  start() {
    if (this.running || this.stopped || !this.store.available()) return;
    this.running = true;
    this.projectionRefresh.start();
    this.schedule();
  }

  private schedule() {
    clearInterval(this.timer);
    const interval = feedSpeedIntervalMs(this.speed);
    if (!this.running || interval === null || this.deps.config.feed?.enabled === false) return;
    this.timer = setInterval(() => {
      if (!this.active) void this.tick().catch(() => {});
    }, interval).unref();
  }

  async stop() {
    this.running = false;
    this.stopped = true;
    clearInterval(this.timer);
    this.projectionRefresh.stop();
    this.unregisterTelemetry?.();
    this.shutdown.abort();
    await Promise.allSettled([this.active, this.projection, ...this.writing, this.spaces.stop()]);
  }

  private fence({ offer, projectIds }: PostWrite, reservedTurns = 0): string | undefined {
    if (this.stopped || this.deps.config.feed?.enabled === false) return "off";
    if (this.store.getProfile(offer.authorId).paused || this.targetPaused(offer.linkedEntity)) return "author-paused";
    const { runtime } = this.gate(projectIds, reservedTurns);
    return runtime === "llm" || runtime === "paused" ? undefined : runtime;
  }

  private targetPaused(link: FeedLinkedEntity): boolean {
    if (!this.deps.host) return false;
    try {
      return this.controlTarget(link)?.paused === true;
    } catch {
      return true;
    }
  }

  private admit(offer: FeedPostOffer): PostWrite | undefined {
    const { runner, config } = this.deps;
    const voice = feedVoice(offer.authorId);
    const source = feedPostSource(voice, offer.draft);
    if (!runner.writePost || offer.authority !== "agent-claim" || offer.withhold || !source || sensitiveFeedText(source.said)) return;
    if (offer.draft.kind === "entry" && offer.draft.report === "question") return;
    const projectIds = this.projectIds(offer.linkedEntity);
    if (source.sentences.length < 2 || !projectIds?.length || projectIds.some(id => !config.projects.some(project => project.id === id))) return;
    const input = { voice, role: offer.role, state: source.state, sentences: source.sentences, budget: source.budget };
    try {
      runner.validatePost?.(input);
    } catch {
      return;
    }
    const write = { offer, input, projectIds, revision: this.store.retentionRevision, started: false };
    const reserved = [...this.writes.values()].filter(queued => !queued.started).length + (this.staged?.size ?? 0);
    return this.fence(write, reserved) ? undefined : write;
  }

  private queue(sourceKey: string, write: PostWrite) {
    if (this.staged) this.staged.set(sourceKey, write);
    else this.release([[sourceKey, write]]);
  }

  private release(writes: Iterable<[string, PostWrite]>) {
    if (this.stopped) return;
    for (const [sourceKey, write] of writes) this.writes.set(sourceKey, write);
    queueMicrotask(() => this.startWrites());
  }

  readonly publish: FeedPublisher = offer => {
    if (this.staged?.has(offer.sourceKey) || this.writes.has(offer.sourceKey)) return "queued";
    const write = this.admit(offer);
    if (!write) {
      this.store.createPost(feedPostFrom(offer));
      return "created";
    }
    this.queue(offer.sourceKey, write);
    return "queued";
  };

  private startWrites() {
    if (this.stopped) this.writes.clear();
    for (const [sourceKey, write] of this.writes) {
      if (this.writing.size >= POST_WRITE_CONCURRENCY) return;
      if (write.started) continue;
      write.started = true;
      const task = this.write(write).catch(() => {}).finally(() => {
        this.writes.delete(sourceKey);
        this.writing.delete(task);
        this.startWrites();
      });
      this.writing.add(task);
    }
  }

  private async write(write: PostWrite) {
    const { offer, input, projectIds, revision } = write;
    const { runner } = this.deps;
    const baseCurrent = () => {
      if (this.stopped || revision !== this.store.retentionRevision) return false;
      if (!this.sourcePresent(offer.linkedEntity) || !this.entryActive(offer)) return false;
      const author = this.store.getProfile(offer.authorId);
      return !author.paused || Boolean(author.controlTarget);
    };
    const provenanceOk = (allowHalted: boolean) => {
      if (!this.deps.projector.provenanceAllows) return true;
      return this.deps.projector.provenanceAllows(offer.linkedEntity, {
        ...(allowHalted && offer.provenanceSnapshot ? { preCheckSnapshot: offer.provenanceSnapshot } : {}),
        allowHalted,
      }).ok;
    };
    if (!baseCurrent() || !provenanceOk(true)) return;
    let committed = false;
    if (runner.writePost && !this.fence(write) && provenanceOk(false)) {
      const modelEffect = this.deps.projector.acquireModelEffect
        ? await this.deps.projector.acquireModelEffect([offer.linkedEntity], { extraProjectIds: projectIds })
        : { ok: true as const, revalidate: () => true };
      if (modelEffect.ok) {
        try {
          const ready = modelEffect.permit
            ? (baseCurrent() && provenanceOk(false) && !this.fence(write) && modelEffect.revalidate())
            : (!this.fence(write) && modelEffect.revalidate());
          if (ready) {
            const signal = modelEffect.permit
              ? AbortSignal.any([this.shutdown.signal, modelEffect.permit.signal])
              : this.shutdown.signal;
            this.store.recordModelTurn(projectIds[0]);
            let picks: number[] | undefined;
            try {
              modelEffect.permit?.assertLive();
              picks = await runner.writePost(input, signal);
              modelEffect.permit?.assertLive();
            } catch {
              picks = undefined;
            }
            if (picks && baseCurrent() && provenanceOk(false) && !this.fence(write, -1) && modelEffect.revalidate()) {
              this.store.runAtomic(() => {
                if (this.store.postBySourceKey(offer.sourceKey)) { committed = true; return; }
                if (!modelEffect.revalidate()) return;
                modelEffect.permit?.assertLive();
                this.store.createPost(feedPostFrom(offer, picks));
                committed = true;
              });
            }
          }
        } catch {}
        finally {
          modelEffect.permit?.release();
        }
      }
    }
    if (committed || !baseCurrent() || !provenanceOk(true)) return;
    this.store.runAtomic(() => {
      if (this.store.postBySourceKey(offer.sourceKey)) return;
      if (this.deps.projector.acquireFeedEffect) {
        const fenced = this.deps.projector.acquireFeedEffect(offer.linkedEntity, offer.provenanceSnapshot, { allowHalted: true });
        if (!fenced.ok) return;
        try {
          this.store.createPost(feedPostFrom(offer));
        } finally {
          fenced.permit?.release();
        }
        return;
      }
      this.store.createPost(feedPostFrom(offer));
    });
  }

  private async project() {
    const targetGeneration = this.projectionRefresh.beginProjection();
    const staged = new Map<string, PostWrite>();
    this.staged = staged;
    try {
      await this.deps.projector.sync(this.shutdown.signal, this.publish, sourceKeys => {
        for (const key of sourceKeys) {
          staged.delete(key);
          this.writes.delete(key);
        }
      });
    } finally {
      this.staged = undefined;
    }
    this.release(staged);
    this.lastSyncAt = performance.now();
    this.projectionRefresh.completeProjection(targetGeneration);
  }

  async sync(maxAgeMs = 0) {
    if (this.stopped) return;
    if (maxAgeMs > 0) {
      if (!this.projection && performance.now() - this.lastSyncAt < maxAgeMs) return;
      this.projection ??= this.project().finally(() => { this.projection = undefined; });
      await this.projection;
      return;
    }
    if (!this.deps.changeBus) {
      this.projection ??= this.project().finally(() => { this.projection = undefined; });
      await this.projection;
      return;
    }
    const requestedGen = this.projectionRefresh.beginProjection();
    for (let pass = 0; pass < 4; pass++) {
      if (this.stopped) return;
      this.projection ??= this.project().finally(() => { this.projection = undefined; });
      await this.projection;
      if (this.stopped) return;
      if (this.projectionRefresh.syncedGeneration >= requestedGen) return;
    }
  }

  tick(topic?: string) {
    return this.enqueue(false, topic);
  }

  private async enqueue(burst: boolean, topic?: string, postId?: string, requestId?: string): Promise<FeedPostView[]> {
    while (this.active) {
      if (!burst) return this.active;
      await this.active.catch(() => {});
    }
    if (this.stopped) return [];
    this.active = this.debate(burst, topic, postId, requestId).finally(() => {
      this.active = undefined;
      const pending = this.pendingPost;
      this.pendingPost = undefined;
      if (pending && !this.stopped) this.reactTo(pending);
    });
    return this.active;
  }

  private reactTo(postId: string) {
    if (this.stopped || this.speed === "paused" || this.deps.config.feed?.enabled === false) return;
    if (this.active) this.pendingPost = postId;
    else void this.enqueue(true, undefined, postId).catch(() => {});
  }

  private microEngage(agents: FeedProfile[], posts: FeedPost[], profiles: Map<string, FeedProfile>) {
    if (!posts.length) return;
    this.store.runAtomic(() => {
      for (const [i, agent] of agents.slice(0, 6).entries()) {
        const post = posts[(this.tickSeq + i) % Math.min(12, posts.length)];
        const ids = this.projectIds(post.linkedEntity);
        if (!ids || ids.length && (ids[0] !== this.lastProjectIds[0] || ids.some(id => !this.lastProjectIds.includes(id)))) continue;
        if (!currentActor(this.store.getProfile(agent.id))) continue;
        const author = profiles.get(post.authorId);
        if (!author || author.id === agent.id) continue;
        this.store.setEngagement(post.id, agent.id, "view", true);
        const skeptical = agent.badge === "critic" || agent.badge === "verifier";
        const agrees = opposing(post.stance) === skeptical || post.authority === "host-receipt";
        if (agrees) {
          this.store.setEngagement(post.id, agent.id, "like", true);
          if (author.tier === "top" && (author.heatScore >= 3 || post.heated || post.priorityBoost)) {
            this.store.setEngagement(post.id, agent.id, "repost", true);
            this.store.setFollow(agent.id, author.id, true);
          }
        } else if (author.tier === "top" && author.heatScore < 3 && (this.tickSeq + i) % 5 === 0) {
          this.store.setFollow(agent.id, author.id, false);
        }
      }
    });
  }

  private remaining(rootId: string) {
    return this.store.remainingReplies(rootId, this.deps.config.feed?.maxRepliesPerThread ?? 14);
  }

  private chooseTarget(posts: FeedPost[], profiles: Map<string, FeedProfile>): FeedPostView | undefined {
    const now = Date.now();
    const ranked = posts.flatMap(post => {
      const profile = profiles.get(post.authorId);
      if (!profile || post.decision || (post.parentId && post.authorId !== ownerId && !post.priorityBoost)) return [];
      const score = scoreArenaTarget(post, profile, now) + (post.authorId === ownerId ? 180 : 0)
        + (post.mentions.length ? 75 : 0) + (post.linkedEntity ? 45 : 0) + 60 * post.priorityBoost;
      return [{ post, score }];
    }).sort((a, b) => b.score - a.score);
    const target = ranked.find(item => this.remaining(item.post.rootId) > 0);
    return target && this.store.getPost(target.post.id);
  }

  private async debate(burst: boolean, topic?: string, postId?: string, requestId?: string): Promise<FeedPostView[]> {
    await this.sync();
    if (this.stopped) return [];
    const revision = this.store.retentionRevision;
    this.tickSeq++;
    this.lastTickAt = new Date().toISOString();
    this.lastProjectIds = [];
    if (this.deps.config.feed?.enabled === false || this.speed === "paused" && !requestId || this.haltReason()) return [];
    const profiles = new Map(this.store.listProfiles().map(profile => [profile.id, profile]));
    const roster = [...profiles.values()].filter(currentActor);
    const critics = rotate(roster.filter(p => p.tier === "swarm"), this.tickSeq);
    const leads = rotate(roster.filter(p => p.tier === "top"), this.tickSeq);
    const posts = this.store.recentPosts(96).filter(post => {
      const author = profiles.get(post.authorId);
      return !post.sourceKey?.startsWith(FEED_QUESTION_KEY) && (!author?.paused || Boolean(author.controlTarget));
    });
    const generated: FeedPostView[] = [];
    let target = postId ? this.store.getPost(postId) : burst && topic ? undefined : this.chooseTarget(posts, profiles);
    if (target?.decision) return [];
    const slot = (index: number) => requestId ? `burst:${requestId}:${index}` : undefined;
    const mentioned = new Set(target?.mentions);
    const lead = leads.find(p => mentioned.has(p.handle)) ?? leads[0];
    const material = posts.find(p => p.linkedEntity && !p.decision && p.authority !== "swarm-debate" && p.authorId !== ownerId);
    const updateKey = material && !burst ? `update:${material.id}` : undefined;
    if (lead && !postId && (burst || (updateKey && !this.store.postBySourceKey(updateKey)))) {
      const context = topic ? undefined : material ?? target;
      const top = await this.turn(lead, context ? [this.store.getPost(context.id)] : [], undefined, "support", topic, slot(0) ?? updateKey, updateKey ? material : undefined)
        .catch(rethrowDebateWithheld);
      if (!top || revision !== this.store.retentionRevision) return [];
      generated.push(top);
      target = top;
    }
    if (!target || this.stopped || this.remaining(target.rootId) < 1) return generated;
    const focus = target;
    const thread = this.store.threadPosts(focus.id, 3);
    const recent = thread.replies.slice(-3);
    const participants = new Set(recent.map(p => p.authorId));
    const agents = [...critics, ...leads.filter(p => mentioned.has(p.handle))]
      .filter(p => p.id !== focus.authorId)
      .sort((a, b) => Number(mentioned.has(b.handle)) - Number(mentioned.has(a.handle))
        || Number(participants.has(a.id)) - Number(participants.has(b.id)));
    const count = Math.min(this.remaining(focus.rootId), agents.length, burst || focus.priorityBoost || focus.heated ? 2 : 1);
    const context = [...thread.ancestors.slice(-2), ...recent, focus].filter(p => !p.decision);
    const turns = agents.slice(0, count).map((agent, index) => {
      const dissent = index === 0 ? !opposing(focus.stance) : opposing(focus.stance);
      return this.turn(agent, context, focus, dissent ? "challenge" : "support", topic, slot(index + 1));
    });
    for (const result of await Promise.allSettled(turns)) {
      if (result.status === "fulfilled" && result.value) generated.push(result.value);
    }
    if (this.stopped || revision !== this.store.retentionRevision) return [];
    if (generated.length && this.allowed(Boolean(requestId))) this.microEngage(critics, posts, profiles);
    return generated.map(p => this.store.getPost(p.id));
  }

  private async turn(actor: FeedProfile, thread: FeedPostView[], target: FeedPostView | undefined, stance: FeedStance, topic?: string, sourceKey?: string, source?: FeedPost) {
    if (this.stopped) return;
    const prior = sourceKey && this.store.postBySourceKey(sourceKey);
    if (prior) return this.store.getPost(prior.id);
    if (!this.sourcesPresent(thread, source)) return;
    refuseSensitiveContext(thread, topic);
    const author = thread[0]?.author;
    const suggest = Boolean(source && source.id === thread[0]?.id && source.kind === "post" &&
      author?.origin === "host-entity" && !author.mutedByOwner && !unsafeOpportunityText(source.body) &&
      !unsafeOpportunityText(source.linkedEntity?.label ?? "") &&
      this.deps.projector.currentOpportunitySource?.(source));
    const input: FeedAgentTurnInput = { actor, thread, stance, topic, signal: this.shutdown.signal,
      purpose: suggest ? "suggestion" : "debate" };
    this.deps.runner.validateInput?.(input);
    const allPosts = source ? [...thread, source] : thread;
    const lastProjectIds = this.projectIds(thread.at(-1)?.linkedEntity);
    if (!lastProjectIds) return;
    const projectIds: string[] = [...lastProjectIds];
    const seenProjects = new Set<string>(lastProjectIds);
    const contributingEntities: Exclude<FeedLinkedEntity, { kind: "project" }>[] = [];
    const seenEntities = new Set<string>();
    for (const post of allPosts) {
      const ids = this.projectIds(post.linkedEntity);
      if (!ids) return;
      for (const id of ids) {
        if (!seenProjects.has(id)) { seenProjects.add(id); projectIds.push(id); }
      }
      const link = post.linkedEntity;
      if (link && link.kind !== "project") {
        const key = `${link.kind}:${link.id}`;
        if (!seenEntities.has(key)) { seenEntities.add(key); contributingEntities.push(link); }
      }
    }
    if (projectIds.some(id => !this.deps.config.projects.some(project => project.id === id))) return;
    this.lastProjectIds = projectIds;
    const manual = sourceKey?.startsWith("burst:") === true;
    if (!this.allowed(manual) || !currentActor(this.store.getProfile(actor.id))) return;
    const modelEffect = this.deps.projector.acquireModelEffect
      ? await this.deps.projector.acquireModelEffect(contributingEntities, { extraProjectIds: projectIds })
      : { ok: true as const, revalidate: () => true };
    if (!modelEffect.ok) {
      if (manual && contributingEntities.some(entity => this.deps.projector.provenanceAllows?.(entity, { allowHalted: true }).ok === false)) throw debateWithheld();
      return;
    }
    try {
      if (!this.allowed(manual) || !currentActor(this.store.getProfile(actor.id)) || !modelEffect.revalidate()) return;
      const signal = modelEffect.permit
        ? AbortSignal.any([this.shutdown.signal, modelEffect.permit.signal])
        : this.shutdown.signal;
      if (this.deps.runner.runtime === "llm") this.store.recordModelTurn(projectIds[0]);
      const revision = this.store.retentionRevision;
      modelEffect.permit?.assertLive();
      const result = await this.deps.runner.run({ ...input, signal });
      modelEffect.permit?.assertLive();
      if (revision !== this.store.retentionRevision || !this.sourcesPresent(thread, source) || !modelEffect.revalidate()) return;
      if (this.stopped || !manual && this.speed === "paused" || this.haltReason(projectIds) ||
          !currentActor(this.store.getProfile(actor.id))) return;
      const body = result.body.trim().slice(0, FEED_MAX_POST_LENGTH);
      if (!body || this.deps.runner.runtime === "reactor" && thread.some(p => p.body === body)) return;
      return this.store.runAtomic(() => {
        if (!this.sourcesPresent(thread, source) || !modelEffect.revalidate()) return undefined;
        modelEffect.permit?.assertLive();
        for (const post of thread) {
          if (post.authorId === actor.id) continue;
          this.store.setEngagement(post.id, actor.id, "view", true);
          if (result.likes.includes(post.id)) this.store.setEngagement(post.id, actor.id, "like", true);
          if (result.follows.includes(post.authorId)) this.store.setFollow(actor.id, post.authorId, true);
        }
        if (suggest && source && result.opportunity && this.deps.projector.currentOpportunitySource?.(source)
            && !Object.values(result.opportunity).some(unsafeOpportunityText)) {
          this.store.saveOpportunityDraft(source.id, result.opportunity);
        }
        const quote = target && thread.find(p => p.id === result.quotePostId);
        const fight = target && (opposing(result.stance) || opposing(target.stance));
        return this.store.createPost({
          authorId: actor.id, kind: !target ? "post" : quote ? "quote" : fight ? "fight" : "reply",
          body, authority: "swarm-debate", stance: result.stance, heated: Boolean(fight),
          sourceKey, parentId: target?.id, quotePostId: quote?.id, linkedEntity: thread.at(-1)?.linkedEntity,
        });
      });
    } finally {
      modelEffect.permit?.release();
    }
  }

  private proposals() {
    const { sources, drafts, restored } = this.store.opportunitySources();
    const entries = new Map<string, Set<string>>();
    const current = sources.filter(post => !post.decision && this.deps.projector.currentOpportunitySource?.(post, entries));
    return deriveOpportunities(current, this.deps.config.projects, drafts).map(proposal => {
      const key = proposal.id;
      const { state, version, pending } = this.store.opportunityState(key);
      const id = createHash("sha256").update(JSON.stringify([proposal, version])).digest("hex");
      const launched = pending && this.deps.projector.hasLaunch?.(pending.kind, pending.requestId);
      return { key, item: { ...proposal, id }, state, pending: launched ? pending : undefined,
        restored: proposal.source.postId === restored };
    });
  }

  opportunities(): FeedOpportunitiesResponse {
    const suggested: FeedOpportunity[] = [];
    const later: FeedOpportunity[] = [];
    for (const { item, state, pending, restored } of this.proposals()) {
      if (pending) continue;
      if (state === "later") later.push(item);
      else if (!state && restored) suggested.unshift(item);
      else if (!state) suggested.push(item);
    }
    if (suggested.length > 3) {
      const day = Math.floor(Date.now() / 86_400_000);
      const third = suggested[2 + day % (suggested.length - 2)]!;
      suggested.splice(2, suggested.length - 2, third);
    }
    return { suggested, later };
  }

  private requireOpportunity(id: string) {
    const row = this.proposals().find(proposal => proposal.item.id === id);
    if (this.stopped || !row || row.state === "dismissed" || row.state === "launched" ||
        row.pending || this.launchingOpportunities.has(row.key))
      throw new FeedError("stale-opportunity", "This suggestion changed. Refresh Opportunities.", 409);
    return row;
  }

  async actOnOpportunity(role: Role, id: string, input: FeedOpportunityActionRequest): Promise<FeedOpportunityActionResponse> {
    authorize(role, true);
    await this.sync();
    return this.store.runIdempotentAtomic(input.requestId, { action: "opportunity", role, id, input }, () => {
      const { item, state, key } = this.requireOpportunity(id);
      const { action } = input;
      if ((action === "restore" && state !== "later") || (action === "later" && state === "later"))
        throw new FeedError("stale-opportunity", "This suggestion moved. Refresh Opportunities.", 409);
      const next = action === "restore" ? undefined : action === "later" ? "later" : "dismissed";
      this.store.setOpportunityState(key, next, item.source.postId);
      const detail = { restore: "Suggestion restored.", later: "Saved for later.", dismiss: "Suggestion dismissed." };
      return { receipt: { kind: "recorded", detail: detail[action] } };
    });
  }

  private async launch(kind: "team" | "goal", input: FeedCreatePostRequest) {
    const { projectId, requestId, body } = input;
    if (!projectId) throw new FeedError("missing-project", "Choose a project to launch work.", 400);
    const host = this.host;
    host.assertNoHandoff(projectId);
    const fields = { projectId, requestId, title: body.split("\n")[0].slice(0, 100), objective: body };
    const lineup = host.config.teams?.lineup;
    const provider = lineup?.coordinator.provider ?? Object.keys(host.config.agents)
      .find(name => name !== "demo" || host.config.enableDemo);
    const created = kind === "team"
      ? await host.startInProject(projectId, () => host.teams.create(createTeamSchema.parse({
          ...fields, provider, useConfiguredLineup: Boolean(lineup),
        })))
      : await host.startInProject(projectId, () => host.goals.create(parseCreateGoal({ ...fields, successCriteria: body })));
    return this.launchReceipt(kind, created);
  }

  private launchReceipt(kind: "team" | "goal", created: { projectId: string; id: string; revision: number; title: string }) {
    const linkedEntity: FeedLinkedEntity = {
      kind, projectId: created.projectId, id: created.id, revision: created.revision, label: created.title,
    };
    const receipt: FeedActionReceipt = { kind: "launched", targetKind: kind, targetId: created.id, detail: created.title };
    return { linkedEntity, receipt };
  }

  private controlTarget(link: FeedLinkedEntity): ControlTarget | null {
    const { host } = this;
    let { kind, id } = link;
    try {
      if (kind === "team") {
        const team = host.teams.get(id);
        ({ kind, id } = teamControlTarget(team));
        if (kind === "team") {
          return { kind, id, revision: team.revision, paused: team.status === "paused", live: feedWorkLive(team.status) };
        }
      }
      if (kind === "goal") {
        const goal = host.goals.get(id);
        return { kind, id, revision: goal.revision, paused: goal.status === "paused", live: feedWorkLive(goal.status) };
      }
      if (kind === "mission") {
        const mission = host.missions.get(id);
        return { kind, id, revision: mission.revision, paused: mission.status === "paused", live: feedWorkLive(mission.status) };
      }
    } catch (error) {
      if (!(error instanceof TeamError && error.status === 404)) throw error;
    }
    return null;
  }

  private async steer(role: Role, input: FeedCreatePostRequest, link: FeedLinkedEntity, payload: unknown): Promise<FeedActionReceipt> {
    const resolved = this.controlTarget(link);
    if (resolved?.kind === "mission" || link.kind === "mission") authorize(role, true);
    const target = this.store.prepareRequest(input.requestId, payload, () => {
      if (!resolved?.live || resolved.id !== input.expectedTarget?.id || resolved.kind !== input.expectedTarget.kind)
        throw new FeedError("stale-target", "The steering target changed. Refresh the post and try again.", 409);
      return resolved;
    });
    const { kind, id, revision } = target;
    const command = { requestId: input.requestId, revision, text: input.body };
    try {
      if (kind === "mission") await this.host.missions.steer(id, command);
      else if (kind === "goal") await this.host.goals.steer(id, command);
      else await this.host.teams.steer(id, command);
    } catch (error) {
      if (error instanceof TeamError && ["team-cancelled", "team-workspace-removed", "goal-not-running",
        "mission-not-running", "delivery-reconciliation-required", "team-reconciliation-required"].includes(error.code))
        throw new FeedError("stale-target", "The host cannot steer this work in its current state.", 409);
      throw error;
    }
    return { kind: "steered", targetKind: kind, targetId: id, detail: "The host accepted your direction." };
  }

  async createOwnerPost(role: Role, input: FeedCreatePostRequest): Promise<FeedCreatePostResponse> {
    const mode = input.dispatchMode;
    const launching = mode === "goal" || mode === "team";
    authorize(role, launching || Boolean(input.opportunityId));
    if (sensitiveFeedText(input.body)) throw new FeedError("sensitive-post", "Remove credentials before posting.", 400);
    const payload = { action: "compose", role, input };
    let created: string | undefined;
    let evidenceKey: string | undefined;
    const save = (receipt: FeedActionReceipt, linkedEntity?: FeedLinkedEntity) => this.store.completeRequest(input.requestId, payload, () => {
      const post = this.store.createPost({
        authorId: ownerId, body: input.body, authority: "owner-direction", stance: "neutral",
        kind: input.quotePostId ? "quote" : input.replyToId ? "reply" : "post",
        parentId: input.replyToId, quotePostId: input.quotePostId, linkedEntity,
        sourceKey: `compose:${input.requestId}`,
      });
      if (receipt.kind === "launched" && linkedEntity) {
        if (evidenceKey) this.store.setOpportunityState(evidenceKey, "launched");
        const target = this.controlTarget(linkedEntity);
        if (target?.live) post.steerTarget = { kind: target.kind, id: target.id, label: linkedEntity.label };
      }
      created = post.id;
      return { post, receipt, engine: this.state() };
    });
    const result = await this.store.runIdempotent(input.requestId, payload, async () => {
      const { opportunityId } = input;
      if (opportunityId) {
        await this.sync();
        if (launching && this.deps.projector.hasLaunch?.(mode, input.requestId)) {
          const conflict = () => new FeedError("request-conflict", "This request ID already belongs to other work.", 409);
          const prior = this.store.prepareRequest<{ key: string }>(input.requestId, payload, () => { throw conflict(); });
          const run = mode === "team" ? this.host.teams.get(input.requestId) : this.host.goals.get(input.requestId);
          if (run.projectId !== input.projectId || run.objective !== input.body) throw conflict();
          evidenceKey = prior.key;
          const { receipt, linkedEntity } = this.launchReceipt(mode, run);
          return save(receipt, linkedEntity);
        }
        const { item, key } = this.requireOpportunity(opportunityId);
        evidenceKey = key;
        const linked = launching ? input.projectId === item.projectId && !input.replyToId
          : mode === "broadcast" && input.replyToId === item.source.postId && !input.projectId;
        if (!linked || input.quotePostId || input.expectedTarget)
          throw new FeedError("stale-opportunity", "Review the current project and source before sending.", 409);
      }
      if (launching) {
        if (input.replyToId || input.quotePostId) throw new FeedError("invalid-dispatch", "Launch work from a new post.", 400);
        if (evidenceKey) {
          const key = evidenceKey;
          this.store.runAtomic(() => {
            this.store.prepareRequest(input.requestId, payload, () => ({ key, projectId: input.projectId }));
            this.store.reserveOpportunity(key, mode, input.requestId);
          });
          this.launchingOpportunities.add(key);
        }
        try {
          const { receipt, linkedEntity } = await this.launch(mode, input);
          return save(receipt, linkedEntity);
        } finally {
          if (evidenceKey) this.launchingOpportunities.delete(evidenceKey);
        }
      }
      if (mode === "steer" && !input.replyToId) throw new FeedError("missing-parent", "Choose a post to steer.", 400);
      const quote = input.quotePostId ? this.store.getPost(input.quotePostId) : undefined;
      const link = input.replyToId ? this.store.getPost(input.replyToId).linkedEntity : quote?.linkedEntity;
      if (mode !== "steer") return save(recorded("Post saved."), link);
      if (!link || link.kind === "project" || link.kind === "session")
        throw new FeedError("stale-target", "This post has no steering target.", 409);
      return save(await this.steer(role, input, link, payload), link);
    });
    if (created) this.reactTo(created);
    return result;
  }

  async engagePost(role: Role, postId: string, input: FeedEngageRequest): Promise<FeedEngageResponse> {
    authorize(role);
    let boost = false;
    const result = await this.store.runIdempotentAtomic(input.requestId, { action: "engage", role, postId, input }, () => {
      const { kind } = input;
      const prior = this.store.getPost(postId);
      const toggled = kind === "like" ? prior.viewer.liked : kind === "repost" ? prior.viewer.reposted : prior.viewer.bookmarked;
      const active = kind === "view" || (input.active ?? !toggled);
      const post = this.store.setEngagement(postId, ownerId, kind, active);
      boost = post.priorityBoost > prior.priorityBoost;
      return { post, priorityBoosted: boost };
    });
    if (boost) this.reactTo(postId);
    return result;
  }

  async answerDecision(role: Role, postId: string, input: FeedAnswerDecisionRequest, answerSession?: SessionAnswer): Promise<FeedAnswerDecisionResponse> {
    authorize(role);
    const decision = this.store.getPost(postId).decision;
    if (!decision) throw new FeedError("not-a-decision", "This post has no decision.", 400);
    const { kind, targetId, decisionId, revision } = decision;
    authorize(role, kind === "mission" || decision.requiresOwner);
    const payload = { action: "answer", role, postId, input };
    return this.store.runIdempotent<FeedAnswerDecisionResponse>(input.requestId, payload, async () => {
      if (input.revision !== undefined && input.revision !== revision)
        throw new FeedError("stale-decision", "Refresh this decision before answering.", 409);
      const option = decision.options.find(o => o.id === input.optionId);
      if (input.optionId && !option) throw new FeedError("invalid-option", "Choose one of the current options.", 400);
      const text = [option?.label, input.text].filter(Boolean).join("\n");
      if (!text) throw new FeedError("missing-answer", "Choose an option or enter an answer.", 400);
      if (sensitiveFeedText(text)) throw new FeedError("sensitive-answer", "Remove credentials before answering.", 400);
      const { decisions } = await readDecisionQueue(this.host);
      const item = decisions.find(entry => entry.kind === kind && entry.origin.id === targetId &&
        (entry.kind === "session" ? String(entry.prompt.id) : entry.decision.id) === decisionId);
      const attachment = item && feedDecision(item, decision.needsControl);
      if (attachment) authorize(role, attachment.requiresOwner);
      const send = kind === "session" ? answerSession : undefined;
      if (kind === "session" && (!send || item?.kind === "session" && item.terminalOnly))
        throw new FeedError("terminal-only", "Answer this prompt in the terminal.", 409);
      const { live, sessionOption } = this.store.prepareRequest(input.requestId, payload, () => {
        if (!attachment || decision.resolved) throw new FeedError("stale-decision", "This decision has left the host queue.", 409);
        checkDecision(attachment, decision);
        const feedback = item?.kind === "session" && input.text
          ? item.prompt.options.find(o => o.role === "reject-with-feedback")?.index : undefined;
        return { live: attachment, sessionOption: option ? Number(option.key) : feedback };
      });
      if (attachment) checkDecision(attachment, live);
      const { requestId } = input;
      if (send) {
        await send(targetId, { requestId, promptId: Number(live.promptId),
          ...(sessionOption !== undefined ? { option: sessionOption } : {}), ...(input.text ? { text: input.text } : {}) }, !item);
      } else {
        if (revision === undefined) throw new FeedError("missing-revision", "The decision has no host revision.", 409);
        if (!item) {
          const target = kind === "mission" ? this.host.missions.get(targetId) : this.host.teams.get(targetId);
          if (!target.decisions.some(d => d.id === decisionId && d.answer === text))
            throw new FeedError("stale-decision", "This decision has left the host queue.", 409);
        }
        const command = { requestId, revision, text };
        if (kind === "mission") await this.host.missions.answer(targetId, decisionId, command);
        else {
          const team = this.host.teams.get(targetId);
          if (team.missionId) throw new FeedError("mission-owned-team", "Answer the mission decision.", 409);
          if (team.goal) await this.host.goals.answer(targetId, decisionId, command);
          else await this.host.teams.answer(targetId, decisionId, command);
        }
      }
      return this.store.completeRequest<FeedAnswerDecisionResponse>(requestId, payload, () => {
        const post = this.store.updatePostDecision(postId, prior => ({ ...prior, resolved: true, resolvedSummary: text }));
        return { post, receipt: { kind: "answered", targetKind: kind, targetId, decisionId, detail: text } };
      });
    });
  }

  async profileAction(role: Role, profileId: string, input: FeedProfileActionRequest): Promise<FeedProfileActionResponse> {
    const { action, requestId } = input;
    const control = action === "pause" || action === "resume";
    authorize(role, control);
    const payload = { action: "profile", role, profileId, input };
    const profile = this.store.getProfile(profileId);
    if (profile.id === ownerId) throw new FeedError("self-action", "Choose another profile.", 400);
    const id = profile.id;
    if (!control) return this.store.runIdempotentAtomic(requestId, payload, () => {
      if (action === "follow" || action === "unfollow") this.store.setFollow(ownerId, id, action === "follow");
      else this.store.setProfileFlags(id, { muted: action === "mute" });
      return { profile: this.store.getProfile(id), receipt: recorded("Profile updated.") };
    });
    return this.store.runIdempotent<FeedProfileActionResponse>(requestId, payload, async () => {
      const { linkedEntity: link, controlTarget } = profile;
      if (controlTarget?.id !== input.expectedTarget?.id || controlTarget?.kind !== input.expectedTarget?.kind)
        throw new FeedError("stale-target", "The control target changed. Refresh the profile and try again.", 409);
      const paused = action === "pause";
      const target = link && controlTarget ? this.store.prepareRequest(requestId, payload, () => {
        const resolved = this.controlTarget(link);
        if (resolved?.id !== controlTarget.id || resolved.kind !== controlTarget.kind)
          throw new FeedError("stale-target", "The host changed this profile's control target. Refresh before retrying.", 409);
        return resolved;
      }) : null;
      if (target && !(paused ? target.live : target.paused))
        throw new FeedError("stale-target", "The work changed state. Refresh the profile before retrying.", 409);
      const command = target ? { requestId, revision: target.revision } : null;
      let linkedEntity = link;
      if (target && command) {
        const result = target.kind === "mission" ? await this.host.missions[action](target.id, command)
          : target.kind === "goal" ? await this.host.goals[action](target.id, command)
          : await this.host.teams[action](target.id, command);
        if (link && link.kind === target.kind) linkedEntity = { ...link, revision: result.revision };
      }
      const receipt: FeedActionReceipt = {
        kind: paused ? "paused" : "resumed", targetKind: command && target ? target.kind : "agent",
        targetId: command && target ? target.id : id,
        detail: command ? "The host accepted the change." : "Feed profile updated.",
      };
      return this.store.completeRequest(requestId, payload, () => ({
        profile: this.store.setProfileFlags(id, { paused, status: paused ? "paused" : command ? "working" : "idle", linkedEntity }),
        receipt,
      }));
    });
  }

  readSpaces() {
    return this.spaces.read();
  }

  async manageSpace(role: Role, request: FeedSpaceRequest) {
    authorize(role, true);
    if (request.action === "start") await this.sync(2000);
    return this.spaces.apply(request);
  }

  async updateArenaConfig(role: Role, input: FeedArenaConfigRequest): Promise<FeedArenaConfigResponse> {
    authorize(role, true);
    return this.store.runIdempotent(input.requestId, { action: "arena", role, input }, async () => {
      const burstPosts = input.triggerBurst ? await this.enqueue(true, input.topic, undefined, input.requestId) : [];
      if (input.speed) {
        this.store.setSpeed(input.speed);
        this.speed = input.speed;
        this.schedule();
      }
      return { engine: this.state(), burstPosts };
    });
  }

  markNotificationsRead(role: Role, input: FeedReadNotificationsRequest): Promise<FeedReadNotificationsResponse> {
    authorize(role);
    return this.store.runIdempotentAtomic(input.requestId, { action: "read", role, input }, () => ({
      unreadCount: this.store.markNotificationsRead(input.upToSeq),
    }));
  }

  state() {
    return this.store.getStatus(undefined, this.runtime()).engine;
  }
}
