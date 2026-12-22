import { createHash, randomUUID } from "node:crypto";
import {
  FEED_OWNER_PROFILE_ID, FEED_SPACE_QUESTIONS, FEED_SPACE_TURNS,
  type FeedProfile, type FeedSpace, type FeedSpaceRequest, type FeedSpacesResponse,
} from "@infinite/attention/feed";
import {
  discussionTerms, feedPersonas, refuseSensitiveContext, sensitiveFeedText,
  type FeedAgentTurnInput, type FeedAgentTurnRunner, type FeedTurnMessage,
} from "./feed-runner.js";
import { FeedError, type FeedStore } from "./feed-store.js";

const suggestions = [
  "When should an agent retry a failed task and when should it stop?",
  "What would convince us a release is safe to ship?",
  "How can we make permission requests easier to review on a phone?",
];

function rank(profiles: FeedProfile[], topic: string) {
  const score = discussionTerms(topic);
  return profiles.flatMap(profile => {
    const { handle, role, bio } = profile;
    const persona = feedPersonas.find(p => p.handle === handle);
    if (!persona) return [];
    const matches = score([handle, role, bio, ...persona.takes].join(" "));
    const tie = createHash("sha256").update(topic).update(profile.id).digest().readUInt32LE();
    return { profile, matches, tie };
  }).sort((a, b) => b.matches - a.matches || a.tie - b.tie).map(row => row.profile);
}

function conversation(space: FeedSpace): FeedTurnMessage[] {
  return space.events.flatMap<FeedTurnMessage>(event => {
    const id = String(event.seq);
    if (event.kind === "question") return [{
      id, body: event.body, authority: "owner-direction", authorId: FEED_OWNER_PROFILE_ID,
      author: { handle: "host" }, stance: "neutral",
    }];
    if (event.kind !== "speech") return [];
    const author = space.speakers.find(p => p.id === event.agentId)!;
    return [{ id, body: event.body, authority: "swarm-debate", authorId: author.id, author, stance: "neutral" }];
  });
}

function join(space: FeedSpace, profile: FeedProfile) {
  if (!space.speakers.some(p => p.id === profile.id)) {
    const { id, handle, displayName, origin, status, accentColor, avatarInitials } = profile;
    const voiceIndex = feedPersonas.findIndex(person => person.handle === handle);
    space.speakers.push({ id, handle, displayName, origin, status, accentColor, avatarInitials, voiceIndex });
  }
  space.onStage.push(profile.id);
  space.events.push({ seq: space.events.length + 1, kind: "join", agentId: profile.id });
}

function leave(space: FeedSpace, agentId: string) {
  space.onStage = space.onStage.filter(id => id !== agentId);
  space.events.push({ seq: space.events.length + 1, kind: "leave", agentId });
}

export class FeedSpaces {
  private lobbyId = randomUUID();
  private space: FeedSpace | null = null;
  private readonly requests = new Map<string, string>();
  private controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private readonly pending = new Set<Promise<void>>();
  private turns = 0;

  constructor(
    private readonly store: FeedStore,
    private readonly runner: FeedAgentTurnRunner,
    private readonly blocked: (phase: "admission" | "return") => string | null,
  ) {}

  read(): FeedSpacesResponse {
    return {
      lobbyId: this.lobbyId, suggestions, mode: this.runner.runtime, space: this.space,
      disabledReason: this.blocked("admission"),
    };
  }

  apply(request: FeedSpaceRequest): FeedSpacesResponse {
    const prior = this.requests.get(request.requestId);
    const payload = JSON.stringify(request);
    if (prior) {
      if (prior !== payload) throw new FeedError("request-id-conflict", "That request already has a different action.", 409);
      return this.read();
    }
    const space = this.space;
    if (request.action === "start") {
      if (request.lobbyId !== this.lobbyId || space?.endReason === null)
        throw new FeedError("stale-space", "Another Space started. Refresh to see it.", 409);
      const reason = this.blocked("admission");
      if (reason) throw new FeedError("space-unavailable", reason, 409);
      const agents = rank(this.store.discussionProfiles(), request.topic).slice(0, 2);
      if (agents.length < 2) throw new FeedError("space-unavailable", "At least two active Feed agents need to be unmuted.", 409);
      this.checkText(request.topic);
      const next: FeedSpace = {
        id: randomUUID(), startedAt: new Date().toISOString(), topic: request.topic,
        speakers: [], onStage: [], events: [], endReason: null,
      };
      for (const actor of agents) join(next, actor);
      this.requests.clear();
      this.lobbyId = randomUUID();
      this.space = next;
      this.turns = 0;
      this.controller = new AbortController();
      this.schedule(next, 0);
    } else {
      if (!space || request.spaceId !== space.id || space.endReason !== null)
        throw new FeedError("stale-space", "This Space has ended.", 409);
      if (request.action === "end") this.finish(space, "The host ended this Space.");
      else {
        const reason = this.blocked("admission");
        if (reason) throw new FeedError("space-unavailable", reason, 409);
        if (this.turns >= FEED_SPACE_TURNS || space.events.filter(event => event.kind === "question").length >= FEED_SPACE_QUESTIONS)
          throw new FeedError("space-questions-closed", "This Space has closed questions.", 409);
        this.checkText(request.body);
        space.events.push({ seq: space.events.length + 1, kind: "question", body: request.body });
      }
    }
    this.requests.set(request.requestId, payload);
    return this.read();
  }

  private checkText(topic: string) {
    try {
      refuseSensitiveContext([], topic);
      this.runner.validateInput?.(topic);
    } catch {
      throw new FeedError("sensitive-space", "Remove private details before sharing this with the room.", 400);
    }
  }

  private finish(space: FeedSpace, reason: string) {
    if (space !== this.space || space.endReason !== null) return;
    clearTimeout(this.timer);
    this.controller.abort();
    space.endReason = reason;
    for (const id of space.onStage) leave(space, id);
  }

  async stop() {
    if (this.space) this.finish(this.space, "The host stopped.");
    await Promise.allSettled(this.pending);
  }

  private schedule(space: FeedSpace, delay: number) {
    this.timer = setTimeout(() => {
      const task = this.turn(space).catch(() => this.finish(space, "The next speaker couldn't respond."));
      this.pending.add(task);
      void task.finally(() => this.pending.delete(task));
    }, delay).unref();
  }

  private nextSpeaker(space: FeedSpace, thread: FeedTurnMessage[]) {
    const focus = thread.at(-1);
    const question = focus?.authority === "owner-direction";
    const pool = rank(this.store.discussionProfiles(), question ? focus.body : space.topic);
    for (const id of space.onStage) {
      if (!pool.some(p => p.id === id)) leave(space, id);
    }
    if (pool.length < 2) return;
    const guest = pool.find(p => !space.speakers.some(s => s.id === p.id));
    if (guest && (question || this.turns > 0 && this.turns % 2 === 0)) {
      if (space.onStage.length >= 3) leave(space, space.onStage[0]);
      join(space, guest);
    }
    for (const profile of pool) {
      if (space.onStage.length >= 2) break;
      if (!space.onStage.includes(profile.id)) join(space, profile);
    }
    const spoke = thread.map(t => t.authorId);
    return pool.filter(p => space.onStage.includes(p.id))
      .sort((a, b) => spoke.lastIndexOf(a.id) - spoke.lastIndexOf(b.id))[0];
  }

  private async turn(space: FeedSpace) {
    if (space !== this.space || space.endReason !== null) return;
    if (this.turns >= FEED_SPACE_TURNS) return this.finish(space, "The discussion finished.");
    const reason = this.blocked("admission");
    if (reason) return this.finish(space, reason);
    const thread = conversation(space);
    const actor = this.nextSpeaker(space, thread);
    if (!actor) return this.finish(space, "Fewer than two agents are available.");
    const input: FeedAgentTurnInput = {
      actor, thread, topic: space.topic, purpose: "space", signal: this.controller.signal,
      stance: actor.badge === "critic" ? "challenge" : "support",
    };
    refuseSensitiveContext(thread, input.topic);
    this.runner.validateInput?.(input);
    if (this.runner.runtime === "llm") this.store.recordModelTurn();
    this.turns++;
    const result = await this.runner.run(input);
    if (input.signal.aborted || space !== this.space) return;
    const held = this.blocked("return");
    if (held) return this.finish(space, held);
    if (!this.store.discussionProfiles().some(profile => profile.id === actor.id)) {
      leave(space, actor.id);
      return this.schedule(space, 0);
    }
    const body = result.body.trim();
    if (!body || sensitiveFeedText(body)) return this.finish(space, "The next speaker couldn't respond.");
    space.events.push({ seq: space.events.length + 1, kind: "speech", agentId: actor.id, body });
    const duration = Math.max(5_000, Math.ceil(body.length / 13) * 1000 + 1500);
    this.schedule(space, duration);
  }
}
