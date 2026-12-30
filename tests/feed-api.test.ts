import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { z } from "zod";
import {
  FEED_MAX_POST_LENGTH,
  FEED_OWNER_PROFILE_ID as OWNER,
  type FeedAnswerDecisionRequest,
  type FeedAnswerDecisionResponse,
  type FeedArenaConfigRequest,
  type FeedArenaConfigResponse,
  type FeedCreatePostRequest,
  type FeedCreatePostResponse,
  type FeedEngageRequest,
  type FeedEngageResponse,
  type FeedNotificationsResponse,
  type FeedOpportunitiesResponse,
  type FeedProfileActionRequest,
  type FeedProfileActionResponse,
  type FeedProfileResponse,
  type FeedProfilesResponse,
  type FeedReadNotificationsRequest,
  type FeedReadNotificationsResponse,
  type FeedSearchResponse,
  type FeedStatusResponse,
  type FeedThreadResponse,
  type FeedTimelineResponse,
} from "@infinite/attention/feed";
import { createRemoteClient, RemoteError } from "@infinite/remote";
import type { Mission } from "../packages/host/src/mission-types.js";
import type { TeamRun } from "../packages/host/src/team-types.js";
import type { Config } from "../packages/host/src/types.js";
import { writeSealed } from "../packages/host/src/vault.js";
import { feedProvider } from "./fixtures/feed-provider.js";
import { inProcessHost, waitFor, type Host } from "./helpers.js";
import { lineup, seedFixtureProvenance } from "./mission-harness.js";
import { httpRunner } from "./remote-fixture.js";
import { fixture as teamFixture } from "./team-fixture.js";

type Mutation = FeedCreatePostRequest | FeedEngageRequest | FeedProfileActionRequest
  | FeedAnswerDecisionRequest | FeedArenaConfigRequest | FeedReadNotificationsRequest;

const profilePath = (id: string) => `/profiles/${encodeURIComponent(id)}`;
const postPath = (id: string) => `/posts/${encodeURIComponent(id)}`;
const actionPath = (id: string) => `${profilePath(id)}/action`;

function feedApi(host: Pick<Host, "fetchApi">) {
  async function request<T>(path: string, input?: Mutation): Promise<T> {
    const { status, body } = await host.fetchApi(`/feed${path}`, input ? "owner" : "viewer", input);
    assert.equal(status, 200, `${path} ${status} ${JSON.stringify(body)}`);
    assert.doesNotMatch(JSON.stringify(body), /"sourceKey":/, path);
    return body;
  }

  async function denied(role: "viewer" | "controller", path: string, input: Mutation) {
    const response = await host.fetchApi(`/feed${path}`, role, input);
    assert.equal(response.status, 403, `${role} ${path} ${JSON.stringify(response.body)}`);
  }

  return {
    request,
    denied,
    compose: (body: FeedCreatePostRequest) => request<FeedCreatePostResponse>("/posts", body),
    engage: (id: string, body: FeedEngageRequest) => request<FeedEngageResponse>(`${postPath(id)}/engage`, body),
    profile: (id: string) => request<FeedProfileResponse>(profilePath(id)),
    action: (id: string, action: FeedProfileActionRequest["action"], expectedTarget?: FeedProfileActionRequest["expectedTarget"]) =>
      request<FeedProfileActionResponse>(actionPath(id), { requestId: randomUUID(), action, expectedTarget }),
    thread: (id: string) => request<FeedThreadResponse>(postPath(id)),
    arena: (body: FeedArenaConfigRequest) => request<FeedArenaConfigResponse>("/arena/config", body),
    timeline: (tab: FeedTimelineResponse["tab"], query = "") =>
      request<FeedTimelineResponse>(`/timeline?tab=${tab}${query}`),
  };
}

async function discuss(api: ReturnType<typeof feedApi>, id: string) {
  for (const dispatchMode of [undefined, "broadcast"] as const) {
    for (const target of [{ replyToId: id }, { quotePostId: id }, { replyToId: id, quotePostId: id }]) {
      const note = await api.compose({ requestId: randomUUID(), dispatchMode, ...target, body: "Discuss this here." });
      assert.equal(note.receipt.kind, "recorded");
      assert.equal(note.post.parentId, target.replyToId ?? null);
      assert.equal(note.post.quotePostId, target.quotePostId ?? null);
    }
  }
}

function saveMission(config: Config, id: string, decisionId: string) {
  const at = new Date().toISOString();
  const mission: Mission = {
    id, groupId: "rehearsal", groupName: "Rehearsal", repoProjectIds: config.projects.map(project => project.id),
    title: "Review pagination", objective: "Decide the initial page size", maxSubtasks: 1, maxMinutes: 60,
    deadlineAt: new Date(Date.now() + 3_600_000).toISOString(), revision: 1, status: "needs-input",
    createdAt: at, updatedAt: at, lineup, subtasks: [], steering: [], events: [],
    decisions: [{ id: decisionId, question: "How many rows should we show?", answerMode: "single", options: ["Ten", "Twenty"], createdAt: at }],
  };
  const directory = join(config.stateDir, "missions");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeSealed(join(directory, `${id}.sealed`), readFileSync(config.keyFile), `mission:${id}`, {
    mission, fingerprint: "fixture", receipts: {}, folder: config.projects[0]!.path, repos: [], attempts: [],
    inbox: [], notes: [], notified: [], launches: {}, ops: [], refusals: 0,
  });
  seedFixtureProvenance(config, "mission", id, mission.repoProjectIds);
}

test("Feed enforces device roles and delivers an owner's answer to the projected mission exactly once", { timeout: 45_000 }, async () => {
  const missionId = randomUUID();
  const decisionId = randomUUID();
  const host = await inProcessHost({ configure(config) {
    config.feed = { enabled: true, speed: "normal" };
    saveMission(config, missionId, decisionId);
  } });
  const api = feedApi(host);
  try {
    await host.feed.sync();
    const { items } = await api.timeline("decisions");
    assert.equal(items.length, 1);
    const post = items[0]!;
    assert.equal(post.kind, "decision");
    assert.ok(post.decision);
    assert.equal(post.decision.kind, "mission");
    assert.equal(post.decision.targetId, missionId);
    assert.equal(post.decision.decisionId, decisionId);
    assert.equal(post.decision.answerMode, "single");
    assert.equal(post.decision.requiresOwner, true);
    assert.equal(post.decision.resolved, false);
    const choice = post.decision.options.find(option => option.label === "Ten");
    assert.ok(choice);
    const path = `/decisions/${post.id}/answer`;
    const answer: FeedAnswerDecisionRequest = { requestId: randomUUID(), optionId: choice.id, revision: post.decision.revision };
    const notifications = await api.request<FeedNotificationsResponse>("/notifications?limit=10");
    assert.ok(notifications.items.some(item => item.kind === "decision" && item.postId === post.id && !item.read));
    const protectedActions: [string, Mutation][] = [
      [path, answer],
      [actionPath(post.authorId), { requestId: randomUUID(), action: "pause" }],
      ["/arena/config", { requestId: randomUUID(), speed: "fast", triggerBurst: true }],
      ["/posts", { requestId: randomUUID(), projectId: "rehearsal", dispatchMode: "team", body: "Inspect the page size." }],
      ["/posts", { requestId: randomUUID(), projectId: "rehearsal", dispatchMode: "goal", body: "Improve page loading." }],
      ["/posts", { requestId: randomUUID(), replyToId: post.id, dispatchMode: "steer", body: "Check the first page." }],
    ];
    const viewerActions: [string, Mutation][] = [
      ["/posts", { requestId: randomUUID(), body: "Check the cursor." }],
      [`${postPath(post.id)}/engage`, { requestId: randomUUID(), kind: "like" }],
      [actionPath(post.authorId), { requestId: randomUUID(), action: "follow" }],
      ["/notifications/read", { requestId: randomUUID(), upToSeq: notifications.latestSeq }],
    ];
    for (const [route, input] of [...protectedActions, ...viewerActions]) await api.denied("viewer", route, input);
    for (const [route, input] of protectedActions) await api.denied("controller", route, input);
    const mission = host.missions.get(missionId);
    assert.equal(mission.revision, 1);
    assert.equal(mission.decisions[0]!.answer, undefined);
    assert.equal(host.goals.list().length, 0);
    assert.equal(host.teams.list().length, 0);
    assert.equal(host.feed.store.getPost(post.id).viewer.liked, false);
    assert.equal((await api.request<FeedNotificationsResponse>("/notifications")).unreadCount, notifications.unreadCount);
    assert.equal((await api.request<FeedStatusResponse>("/status")).engine.speed, "normal");

    const pinned = await api.timeline("for-you", "&limit=1");
    assert.equal(pinned.items[0]?.id, post.id);
    assert.ok(pinned.nextCursor);
    const beforeMute = await api.timeline("for-you");
    assert.ok(beforeMute.items.some(item => item.authorId === post.authorId && item.kind === "post"));
    assert.equal((await api.action(post.authorId, "mute")).profile.mutedByOwner, true);
    const muted = await api.timeline("for-you");
    assert.equal(muted.items.some(item => item.authorId === post.authorId && item.kind === "post"), false);
    assert.equal(muted.items[0]?.id, post.id);
    assert.equal(muted.items[0]?.decision?.resolved, false);
    assert.equal((await api.timeline("decisions")).items[0]?.id, post.id);
    assert.equal((await api.request<FeedNotificationsResponse>("/notifications")).unreadCount, notifications.unreadCount);

    const stale = await host.fetchApi(`/feed${path}`, "owner", { ...answer, revision: mission.revision + 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "stale-decision");
    const saved = await api.request<FeedAnswerDecisionResponse>(path, answer);
    assert.equal(saved.receipt.kind, "answered");
    assert.equal(saved.receipt.targetId, missionId);
    assert.equal(saved.receipt.decisionId, decisionId);
    assert.equal(saved.post.decision?.resolved, true);
    assert.deepEqual(await api.request<FeedAnswerDecisionResponse>(path, answer), saved);
    await api.denied("controller", path, answer);
    const current = host.missions.get(missionId);
    assert.equal(current.revision, mission.revision + 1);
    assert.equal(current.decisions[0]!.answer, "Ten");
    assert.equal(current.decisions[0]!.answeredBy, "owner");
    await host.feed.sync();
    await api.action(post.authorId, "unmute");
    const rest = await api.timeline("for-you", `&cursor=${pinned.nextCursor}`);
    assert.ok(rest.items.length > 0 && rest.items.every(item => item.id !== post.id));
    const after = await api.timeline("decisions");
    assert.equal(after.engine.pendingDecisions, 0);
    assert.equal(after.items.some(item => item.decision?.resolved === false), false);
    assert.equal((await api.thread(post.id)).focal.decision?.resolved, true);
  } finally {
    await host.stop();
  }
});

async function missionWithChild() {
  const missionId = randomUUID(), teamId = randomUUID();
  const host = await inProcessHost({ configure(config) {
    config.feed = { speed: "paused" };
    saveMission(config, missionId, randomUUID());
    const at = new Date().toISOString();
    const run: TeamRun = {
      id: teamId, missionId, projectId: "rehearsal", title: "Audit pagination password=fixture-only", objective: "Check the page size.",
      provider: "demo", parallelism: 1, revision: 1, round: 0, status: "ready-for-review", createdAt: at, updatedAt: at,
      workspace: config.projects[0]!.path, branch: "review", baseCommit: "a".repeat(40),
      tasks: [], members: [], decisions: [], checks: [], steering: [], events: [],
    };
    const directory = join(config.stateDir, "teams");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeSealed(join(directory, `${teamId}.sealed`), readFileSync(config.keyFile), `team:${teamId}`, {
      run, prepared: true, fingerprint: "fixture", receipts: {},
    });
    seedFixtureProvenance(config, "team-run", teamId, [run.projectId]);
  } });
  return { host, teamId, missionId };
}

test("Only explicit owner steering reaches the mission through its child team", { timeout: 45_000 }, async () => {
  const { host, teamId, missionId } = await missionWithChild();
  const api = feedApi(host);
  try {
    const { items } = await api.timeline("for-you");
    const child = items.find(post => post.linkedEntity?.id === teamId);
    const mission = items.find(post => post.linkedEntity?.id === missionId && post.kind === "post");
    assert.ok(child && mission);
    assert.doesNotMatch(JSON.stringify(child), /fixture-only/);
    assert.doesNotMatch(JSON.stringify(host.feed.store.recentPosts(50)), /fixture-only/);
    const target = { kind: "mission", id: missionId, label: host.missions.get(missionId).title };
    assert.deepEqual(child.author.controlTarget, target);
    assert.deepEqual(child.steerTarget, target);
    assert.deepEqual(mission.author.controlTarget, target);
    await discuss(api, mission.id);
    await discuss(api, child.id);
    const direction: FeedCreatePostRequest = {
      requestId: randomUUID(), dispatchMode: "steer", replyToId: child.id, body: "Use ten rows on the first page.",
      expectedTarget: { kind: "mission", id: missionId },
    };
    await api.denied("controller", "/posts", direction);
    for (const expectedTarget of [undefined, { kind: "team", id: teamId }]) {
      const stale = await host.fetchApi("/feed/posts", "owner", { ...direction, requestId: randomUUID(), expectedTarget });
      assert.equal(stale.status, 409);
      assert.equal(stale.body.code, "stale-target");
    }
    assert.deepEqual(host.missions.get(missionId).steering, []);
    const reply = await api.compose(direction);
    assert.equal(reply.receipt.kind, "steered");
    assert.equal(reply.receipt.targetKind, "mission");
    assert.equal(reply.receipt.targetId, missionId);
    assert.deepEqual(await api.compose(direction), reply);
    assert.deepEqual(host.missions.get(missionId).steering.map(item => item.text), [direction.body]);
    assert.deepEqual(host.teams.get(teamId).steering, []);
  } finally {
    await host.stop();
  }
});

test("Only a current child profile can control its parent mission", { timeout: 45_000 }, async () => {
  const { host, teamId, missionId } = await missionWithChild();
  const api = feedApi(host);
  try {
    const child = (await api.timeline("for-you")).items.find(post => post.linkedEntity?.id === teamId);
    assert.ok(child);
    const retired = host.feed.store.upsertProfile({ ...child.author, id: randomUUID(), handle: "retired_member" });
    const { profile } = await api.profile(retired.id);
    assert.equal(profile.status, "stopped");
    assert.equal(profile.controlTarget, undefined);
    assert.equal(profile.linkedEntity?.id, teamId);
    const revision = host.missions.get(missionId).revision;
    const local = await api.action(profile.id, "pause");
    assert.equal(local.receipt.targetKind, "agent");
    assert.equal(local.profile.paused, true);
    assert.equal(host.missions.get(missionId).revision, revision);

    const changed = await host.fetchApi(`/feed${actionPath(child.authorId)}`, "owner", {
      requestId: randomUUID(), action: "pause", expectedTarget: { kind: "team", id: teamId },
    });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, "stale-target");
    const paused = await api.action(child.authorId, "pause", { kind: "mission", id: missionId });
    assert.equal(paused.receipt.kind, "paused");
    assert.equal(paused.receipt.targetId, missionId);
    assert.equal((await api.profile(child.authorId)).profile.paused, true);
    const resumed = await api.action(child.authorId, "resume", { kind: "mission", id: missionId });
    assert.equal(resumed.receipt.kind, "resumed");
    assert.equal(resumed.receipt.targetId, missionId);
    assert.equal((await api.profile(child.authorId)).profile.paused, false);
  } finally {
    await host.stop();
  }
});

test("Feed retains posts across retries and exposes the same thread, metrics, profiles, search, and notifications to viewers", { timeout: 45_000 }, async () => {
  const host = await inProcessHost({ configure(config) { config.feed = { enabled: true, speed: "normal" }; } });
  const api = feedApi(host);
  try {
    const paused = await api.arena({ requestId: randomUUID(), speed: "paused" });
    assert.equal(paused.engine.runtime, "paused");
    const profiles = await api.request<FeedProfilesResponse>("/profiles");
    assert.equal(profiles.owner.id, OWNER);
    const lead = profiles.topAgents.find(actor => actor.origin === "swarm-persona");
    const critic = profiles.swarmAgents.find(actor => actor.badge === "critic");
    assert.ok(lead && critic);
    assert.equal(lead.controlTarget, undefined);
    const focus = host.feed.store.createPost({
      authorId: lead.id, kind: "post", authority: "swarm-debate", stance: "support", body: "Review pagination before launch.",
    });
    const baseline = await api.request<FeedStatusResponse>("/status");
    const input: FeedCreatePostRequest = {
      requestId: randomUUID(), body: `@${lead.handle} Check the next page. #PageAudit`, dispatchMode: "broadcast",
    };
    const [created, racing] = await Promise.all([api.compose(input), api.compose(input)]);
    assert.deepEqual(racing, created);
    const { post } = created;
    assert.equal(host.feed.store.postBySourceKey(`compose:${input.requestId}`)?.id, post.id);
    assert.equal((await api.thread(post.id)).focal.id, post.id);
    assert.equal(created.receipt.kind, "recorded");
    assert.equal(post.kind, "post");
    assert.equal(post.authorId, OWNER);
    assert.equal(post.authority, "owner-direction");
    assert.deepEqual(post.mentions, [lead.handle]);
    assert.deepEqual(post.tags, ["pageaudit"]);
    assert.deepEqual(await api.compose(input), created);
    const conflict = await host.fetchApi("/feed/posts", "owner", { ...input, body: "Check a different page." });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, "request-id-conflict");
    const tooLong = await host.fetchApi("/feed/posts", "owner", { requestId: randomUUID(), body: "x".repeat(FEED_MAX_POST_LENGTH + 1) });
    assert.equal(tooLong.status, 400);
    const since = await api.request<FeedStatusResponse>(`/status?sinceSeq=${baseline.latestSeq}`);
    assert.equal(since.latestSeq, post.seq);
    assert.equal(since.newPosts?.count, 1);
    assert.equal(since.newPosts?.authors[0]?.id, OWNER);
    const home = await api.timeline("for-you", `&sinceSeq=${baseline.latestSeq}`);
    assert.equal(home.tab, "for-you");
    assert.equal(home.ownerProfile.id, OWNER);
    assert.deepEqual(home.newPosts, since.newPosts);
    assert.equal(home.items.filter(item => item.id === post.id).length, 1);
    const first = await api.timeline("for-you", "&limit=1");
    assert.equal(first.items.length, 1);
    assert.ok(first.nextCursor);
    const second = home.items[1]!;
    await api.engage(second.id, { requestId: randomUUID(), kind: "repost", active: true });
    const next = await api.timeline("for-you", `&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
    assert.equal(next.items.length, 1);
    assert.equal(next.items[0]!.id, second.id);
    await api.engage(second.id, { requestId: randomUUID(), kind: "repost", active: false });

    const reply = await api.compose({ requestId: randomUUID(), replyToId: focus.id, body: "Keep the first page small." });
    assert.equal(reply.post.kind, "reply");
    assert.equal(reply.post.rootId, focus.id);
    const quote = await api.compose({ requestId: randomUUID(), quotePostId: focus.id, body: "Verify both ends of the range." });
    assert.equal(quote.post.kind, "quote");
    assert.equal(quote.post.quotedPost?.id, focus.id);
    const thread = await api.thread(focus.id);
    assert.equal(thread.focal.priorityBoost, focus.priorityBoost + 2);
    assert.equal(thread.focal.metrics.quotes, 1);
    assert.equal(thread.focal.metrics.replies, 1);
    assert.ok(thread.replies.some(item => item.id === reply.post.id));
    assert.deepEqual((await api.thread(reply.post.id)).ancestors.map(item => item.id), [focus.id]);

    const like: FeedEngageRequest = { requestId: randomUUID(), kind: "like", active: true };
    const liked = await api.engage(focus.id, like);
    assert.equal(liked.post.viewer.liked, true);
    assert.equal(liked.post.metrics.likes, 1);
    assert.deepEqual(await api.engage(focus.id, like), liked);
    const repost = await api.engage(focus.id, { requestId: randomUUID(), kind: "repost", active: true });
    assert.equal(repost.post.viewer.reposted, true);
    assert.equal(repost.priorityBoosted, true);
    assert.equal(repost.post.priorityBoost, thread.focal.priorityBoost + 1);
    const bookmark = await api.engage(focus.id, { requestId: randomUUID(), kind: "bookmark", active: true });
    assert.equal(bookmark.post.viewer.bookmarked, true);
    for (let index = 0; index < 2; index++) {
      const view = await api.engage(focus.id, { requestId: randomUUID(), kind: "view" });
      assert.equal(view.post.metrics.views, 1);
    }
    const owner = await api.profile(OWNER);
    assert.ok(owner.posts.some(item => item.id === post.id));
    assert.ok(owner.replies.some(item => item.id === reply.post.id));
    assert.ok(owner.likes.some(item => item.id === focus.id));
    const results = await api.request<FeedSearchResponse>("/search?q=PageAudit");
    assert.ok(results.posts.some(item => item.id === post.id));
    assert.ok(results.trends.some(trend => trend.tag === "pageaudit"));
    const people = await api.request<FeedSearchResponse>(`/search?q=${lead.handle}`);
    assert.ok(people.profiles.some(person => person.id === lead.id));
    assert.equal((await api.action(lead.id, "unfollow")).profile.followedByOwner, false);
    assert.equal((await api.timeline("following")).items.some(item => item.id === focus.id), false);
    assert.equal((await api.action(lead.id, "follow")).profile.followedByOwner, true);
    assert.ok((await api.timeline("following")).items.some(item => item.id === focus.id));
    assert.ok((await api.profile(lead.handle)).followers.some(person => person.id === OWNER));
    assert.ok((await api.profile(OWNER)).following.some(person => person.id === lead.id));
    assert.equal((await api.action(lead.id, "mute")).profile.mutedByOwner, true);
    assert.equal((await api.timeline("for-you")).items.some(item => item.id === focus.id), false);
    assert.equal((await api.action(lead.id, "unmute")).profile.mutedByOwner, false);
    assert.equal((await api.action(critic.id, "pause")).profile.paused, true);
    assert.equal((await api.action(critic.id, "resume")).profile.paused, false);

    const sinceSeq = (await api.request<FeedStatusResponse>("/status")).latestSeq;
    host.feed.store.createPost({
      authorId: lead.id, kind: "post", authority: "swarm-debate", stance: "neutral", body: "Check the last page too.",
    });
    const challenge = host.feed.store.createPost({
      authorId: critic.id, parentId: post.id, kind: "fight", authority: "swarm-debate",
      stance: "challenge", heated: true, body: `@${profiles.owner.handle} What if the page moves?`,
    });
    const fights = await api.timeline("fights");
    assert.ok(fights.items.some(item => item.rootId === post.id && item.heated));
    assert.equal(fights.items.some(item => item.id === focus.id), false);
    for (const [tab, count, authors] of [
      ["for-you", 2, [critic.id, lead.id]], ["following", 1, [lead.id]], ["fights", 1, [critic.id]], ["decisions", 0, []],
    ] as const) {
      const { newPosts } = await api.request<FeedStatusResponse>(`/status?sinceSeq=${sinceSeq}&tab=${tab}`);
      assert.ok(newPosts);
      assert.equal(newPosts.count, count, tab);
      assert.deepEqual(newPosts.authors.map(author => author.id), authors, tab);
    }
    assert.equal((await host.fetchApi("/feed/status?tab=unknown", "viewer")).status, 400);
    const alerts = await api.request<FeedNotificationsResponse>("/notifications?limit=10");
    assert.ok(alerts.items.some(item => item.postId === challenge.id && item.kind === "mention"));
    assert.ok(alerts.unreadCount > 0);
    assert.equal((await api.request<FeedNotificationsResponse>("/notifications?limit=1")).items.length, 1);
    const read = await api.request<FeedReadNotificationsResponse>("/notifications/read", {
      requestId: randomUUID(), upToSeq: alerts.latestSeq,
    });
    assert.equal(read.unreadCount, 0);
    assert.ok((await api.request<FeedNotificationsResponse>("/notifications")).items.every(item => item.read));
    assert.deepEqual(host.feed.store.auditInvariants(), []);
  } finally {
    await host.stop();
  }
});

test("An owner can launch, steer, pause and resume real team work through Feed and dispatch a goal", { timeout: 90_000 }, async () => {
  const fixture = await teamFixture("question", lineup, { feed: { enabled: true, speed: "paused" } });
  const api = feedApi(fixture.host);
  try {
    const team: FeedCreatePostRequest = {
      requestId: randomUUID(), projectId: "rehearsal", dispatchMode: "team", body: "Invoice export\nCreate two independent files.",
    };
    const launch = await api.compose(team);
    assert.equal(launch.receipt.kind, "launched");
    assert.equal(launch.receipt.targetKind, "team");
    const id = launch.receipt.targetId;
    assert.equal(launch.post.linkedEntity?.id, id);
    assert.equal((await fixture.get(id)).objective, team.body);
    assert.deepEqual(await api.compose(team), launch);
    await waitFor(() => fixture.get(id), run => run.status === "needs-input" && !run.pendingOperation, 30_000);
    await discuss(api, launch.post.id);
    assert.equal((await fixture.get(id)).steering.length, 0);
    const { steerTarget, author } = (await api.thread(launch.post.id)).focal;
    assert.equal(author.controlTarget, undefined);
    assert.ok(steerTarget && steerTarget.id === id && steerTarget.kind === "team");
    const direction: FeedCreatePostRequest = {
      requestId: randomUUID(), dispatchMode: "steer", replyToId: launch.post.id, body: "Keep their contents identical.",
      expectedTarget: { kind: steerTarget.kind, id: steerTarget.id },
    };
    const missing = await fixture.host.fetchApi("/feed/posts", "owner", { ...direction, replyToId: undefined });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, "missing-parent");
    const reply = await api.compose(direction);
    assert.equal(reply.receipt.kind, "steered");
    assert.equal(reply.receipt.targetId, id);
    assert.deepEqual(await api.compose(direction), reply);
    assert.deepEqual((await fixture.get(id)).steering.map(item => item.text), [direction.body]);
    const profiles = await api.request<FeedProfilesResponse>("/profiles");
    const lead = profiles.topAgents.find(person => person.linkedEntity?.kind === "team" && person.linkedEntity.id === id);
    assert.ok(lead);
    assert.deepEqual(lead.controlTarget, { kind: "team", id, label: (await fixture.get(id)).title });
    const paused = await api.action(lead.id, "pause", { kind: "team", id });
    assert.equal(paused.receipt.kind, "paused");
    assert.equal(paused.receipt.targetKind, "team");
    await waitFor(() => fixture.get(id), run => run.status === "paused" && !run.reason && !run.pendingOperation, 30_000);
    const resumed = await api.action(lead.id, "resume", { kind: "team", id });
    assert.equal(resumed.receipt.kind, "resumed");
    assert.equal(resumed.receipt.targetId, id);
    const current = await fixture.get(id);
    assert.notEqual(current.status, "paused");
    const cancel = await fixture.host.fetchApi(`/teams/${id}/cancel`, "owner", { requestId: randomUUID(), revision: current.revision });
    assert.equal(cancel.status, 200);
    const stalePause = await fixture.host.fetchApi(`/feed${actionPath(lead.id)}`, "owner", {
      requestId: randomUUID(), action: "pause", expectedTarget: { kind: "team", id },
    });
    assert.equal(stalePause.status, 409);
    assert.equal(stalePause.body.code, "stale-target");
    assert.equal((await api.profile(lead.id)).profile.controlTarget, undefined);
    const local = await api.action(lead.id, "pause");
    assert.equal(local.receipt.targetKind, "agent");
    assert.equal((await api.profile(lead.id)).profile.paused, true);
    assert.equal((await api.thread(launch.post.id)).focal.steerTarget, undefined);
    const settled = await fixture.host.fetchApi("/feed/posts", "owner", {
      ...direction, requestId: randomUUID(), body: "Archive the discussion.",
    });
    assert.equal(settled.status, 409);
    assert.equal(settled.body.code, "stale-target");
    assert.equal((await api.compose({ ...direction, requestId: randomUUID(), dispatchMode: "broadcast" })).receipt.kind, "recorded");
    assert.equal((await fixture.get(id)).status, "cancelled");
    const opportunities = await api.request<FeedOpportunitiesResponse>("/opportunities");
    const sources = await Promise.all(opportunities.suggested.map(item => api.thread(item.source.postId)));
    const opportunity = opportunities.suggested.find((_, index) => sources[index]?.focal.linkedEntity?.id === id);
    assert.ok(opportunity);
    const goal: FeedCreatePostRequest = {
      requestId: randomUUID(), opportunityId: opportunity.id, projectId: "rehearsal", dispatchMode: "goal", body: "Improve navigation through the results.",
    };
    const dispatched = await api.compose(goal);
    assert.equal(dispatched.receipt.kind, "launched");
    assert.equal(dispatched.receipt.targetKind, "goal");
    const goalId = dispatched.receipt.targetId;
    assert.equal(dispatched.post.linkedEntity?.id, goalId);
    assert.deepEqual(await api.compose(goal), dispatched);
    const repeat = await fixture.host.fetchApi("/feed/posts", "owner", { ...goal, requestId: randomUUID() });
    assert.equal(repeat.status, 409);
    const remaining = await api.request<FeedOpportunitiesResponse>("/opportunities");
    assert.ok(![...remaining.suggested, ...remaining.later].some(item => item.id === opportunity.id));
    const loaded = await waitFor(() => fixture.host.fetchApi(`/goals/${goalId}`), response => Boolean(response.body.activeTeamId), 30_000);
    assert.equal(loaded.status, 200);
    assert.equal(loaded.body.objective, goal.body);
    const active = await api.request<FeedProfilesResponse>("/profiles");
    const child = active.topAgents.find(person => person.linkedEntity?.kind === "team" && person.linkedEntity.id === loaded.body.activeTeamId);
    assert.ok(child);
    assert.deepEqual(child.controlTarget, { kind: "goal", id: goalId, label: loaded.body.title });
    const stop = await fixture.host.fetchApi(`/goals/${goalId}/cancel`, "owner", {
      requestId: randomUUID(), revision: loaded.body.revision,
    });
    assert.equal(stop.status, 200);
  } finally {
    await fixture.close();
  }
});

test("A mentioned lead responds, and only an owner reply or boost reopens a capped thread", { timeout: 45_000 }, async () => {
  const host = await inProcessHost({ configure(config) {
    config.feed = { enabled: true, speed: "normal", maxRepliesPerThread: 2 };
  } });
  const api = feedApi(host);
  try {
    const { post } = await api.compose({ requestId: randomUUID(), body: "@architect Is one queue enough?" });
    const responses = async () => (await api.thread(post.id)).replies.filter(row => row.authority === "swarm-debate");
    const initial = await waitFor(responses, rows => rows.length === 2);
    assert.ok(initial.some(row => row.author.handle === "architect"));
    assert.ok(initial.some(row => row.heated));
    await host.feed.tick();
    assert.deepEqual((await responses()).map(row => row.id), initial.map(row => row.id));
    await api.engage(post.id, { requestId: randomUUID(), kind: "repost", active: true });
    await waitFor(responses, rows => rows.length === 4);
    await api.engage(post.id, { requestId: randomUUID(), kind: "repost", active: true });
    await host.feed.tick();
    assert.equal((await responses()).length, 4);
    const reply = await api.compose({ requestId: randomUUID(), replyToId: post.id, body: "Consider a second queue." });
    const extended = await waitFor(responses, rows => rows.length === 6);
    assert.ok(extended.slice(-2).every(row => row.parentId === reply.post.id));
    assert.deepEqual(host.feed.store.auditInvariants(), []);
  } finally {
    await host.stop();
  }
});

test("Halt and Fuse each stop arena bursts and ticks until the owner clears the hold", { timeout: 45_000 }, async () => {
  const host = await inProcessHost({ configure(config) {
    config.feed = { enabled: true, speed: "normal" };
    const apiKeyFile = join(dirname(config.keyFile), "dictation-key");
    writeFileSync(apiKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    config.dictation = { model: "transcription", apiKeyFile, baseUrl: "http://127.0.0.1:1" };
    config.autonomy = { fuse: { host: { launchesPerHour: 1 } } };
  } });
  const api = feedApi(host);
  const projectId = "rehearsal";
  const owner = { deviceId: "owner", label: "Owner" };
  try {
    const config: FeedArenaConfigRequest = { requestId: randomUUID(), speed: "fast", triggerBurst: true, topic: "Check cursor consistency." };
    const burst = await api.arena(config);
    assert.equal(burst.engine.speed, "fast");
    assert.equal(burst.engine.runtime, "reactor");
    assert.ok(burst.burstPosts.length > 0);
    assert.ok(burst.burstPosts.every(post => post.author.origin === "swarm-persona" && post.authority === "swarm-debate"));
    assert.deepEqual(await api.arena(config), burst);

    async function held(runtime: "halted" | "fuse-held") {
      const previous = host.feed.store.recentPosts(100);
      const state = await api.request<FeedStatusResponse>("/status");
      assert.equal(state.engine.runtime, runtime);
      assert.deepEqual(await host.feed.tick(), []);
      const blocked = await api.arena({ requestId: randomUUID(), triggerBurst: true, topic: "Stay idle." });
      assert.equal(blocked.engine.runtime, runtime);
      assert.deepEqual(blocked.burstPosts, []);
      assert.deepEqual(host.feed.store.recentPosts(100), previous);
    }

    const halt = await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, owner);
    assert.equal(halt.engaged, true);
    await held("halted");
    const released = await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, owner);
    assert.equal(released.released, true);
    assert.equal((await api.request<FeedStatusResponse>("/status")).engine.runtime, "reactor");
    const admission = host.fuse.admit({ launchId: randomUUID(), projectId, purpose: "work", role: "implementer", profileId: "worker" });
    assert.equal(admission.ok, true);
    assert.equal(host.fuse.check({ projectId }).state, "open");
    await held("fuse-held");
    const closed = await host.fetchApi("/fuse/close", "owner", { scope: "host" });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.result, "closed");
    const resumed = await api.arena({ requestId: randomUUID(), speed: "normal", triggerBurst: true, topic: "Try a second page." });
    assert.equal(resumed.engine.runtime, "reactor");
    assert.ok(resumed.burstPosts.length > 0);
  } finally {
    await host.stop();
  }
});

test("The remote channel forwards Feed routes and rejects other methods and segments before they reach HTTP", { timeout: 30_000 }, async () => {
  const runner = await httpRunner();
  const client = createRemoteClient({ url: runner.url, token: runner.token });
  const id = randomUUID();
  const profile = encodeURIComponent("agent:lead");
  const opportunity = "a".repeat(64);
  const routes = [
    ["GET", "/timeline?tab=for-you&limit=12&sinceSeq=5"],
    ["GET", `/posts/${id}`],
    ["GET", "/profiles"],
    ["GET", `/profiles/${profile}`],
    ["GET", "/notifications?limit=10"],
    ["GET", "/search?q=page%20size"],
    ["GET", "/status?tab=following&sinceSeq=3"],
    ["GET", "/opportunities"],
    ["GET", "/spaces"],
    ["POST", "/spaces"],
    ["POST", `/opportunities/${opportunity}/action`],
    ["POST", "/posts"],
    ["POST", `/posts/${id}/engage`],
    ["POST", `/decisions/${id}/answer`],
    ["POST", "/profiles/%40lead/action"],
    ["POST", "/arena/config"],
    ["POST", "/notifications/read"],
  ] as const;
  const invalid = [
    ["GET", "/posts/missing"],
    ["POST", "/posts/bad-id/engage"],
    ["POST", "/decisions/invalid/answer"],
    ["POST", `/decisions/${id}/resolve`],
    ["POST", `/opportunities/${id}/action`],
    ["POST", `/opportunities/${opportunity.slice(1)}/action`],
    ["POST", `/opportunities/${"a".repeat(65)}/action`],
    ["POST", `/opportunities/${opportunity.toUpperCase()}/action`],
    ["POST", `/opportunities/${opportunity}/%61ction`],
    ["GET", "/profiles/%2e%2e"],
    ["GET", "/profiles/a%2Fb"],
    ["GET", "/profiles/a%252Fb"],
    ["GET", `/profiles/${"x".repeat(129)}`],
    ["GET", "/profiles/%40a"],
    ["POST", "/profiles/agent%00id/action"],
    ["POST", "/profiles//action"],
    ["POST", `/profiles/${profile}/%61ction`],
    ["GET", "/%74imeline"],
    ["GET", "/arena"],
    ["POST", "/arena/tick"],
    ["POST", "/notifications"],
    ["POST", "/notifications/read/all"],
  ] as const;
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", path: string) =>
    client.request(`/feed${path}`, { method, body: method === "POST" ? { requestId: randomUUID() } : undefined });
  const refused = (error: unknown) => error instanceof RemoteError && error.status === 403 && error.code === "remote-endpoint-denied";
  try {
    for (const [index, [method, path]] of routes.entries()) {
      assert.deepEqual(await call(method, path), { count: index + 1, method, path: `/api/feed${path}` });
      for (const other of ["GET", "POST", "PUT", "DELETE"] as const) {
        if (!routes.some(([verb, route]) => verb === other && route === path))
          await assert.rejects(call(other, path), refused, `${other} ${path}`);
      }
      const extra = `${path.split("?")[0]}/extra/segment`;
      await assert.rejects(call(method, extra), refused, `${method} ${extra}`);
    }
    for (const [method, path] of invalid) await assert.rejects(call(method, path), refused, `${method} ${path}`);
    assert.equal(runner.requests.length, routes.length);
  } finally {
    client.close();
    runner.close();
  }
});

test("A controller answers a live session prompt and only a confirmed delivery resolves it", { timeout: 60_000 }, async () => {
  const host = await inProcessHost({ configure(config) {
    config.feed = { speed: "paused" };
    config.attention = { idleAfterMs: 3000, limitConfirmMs: 30_000, hooks: { claude: true, codex: true } };
  } });
  try {
    const id = randomUUID();
    const started = await host.fetchApi("/sessions", "owner", {
      requestId: id, provider: "demo", projectId: "rehearsal", title: "Package setup", prompt: "yesno",
    });
    assert.equal(started.status, 201);
    const api = feedApi(host);
    const timeline = await waitFor(() => api.timeline("decisions"), page =>
      page.items.some(item => item.decision?.targetId === id), 25_000);
    const prompt = timeline.items.find(item => item.decision?.targetId === id);
    assert.ok(prompt?.decision);
    assert.equal(prompt.decision.kind, "session");
    assert.equal(prompt.steerTarget, undefined);
    const unsupported = await host.fetchApi("/feed/posts", "owner", {
      requestId: randomUUID(), dispatchMode: "steer", replyToId: prompt.id, body: "Use a different approach.",
    });
    assert.equal(unsupported.status, 409);
    assert.equal(unsupported.body.code, "stale-target");
    assert.equal(prompt.decision.answerMode, "single");
    assert.equal(prompt.decision.needsControl, true);
    assert.equal((await api.profile(prompt.authorId)).profile.controlTarget, undefined);
    assert.equal(prompt.decision.resolved, false);
    const pause = await api.action(prompt.authorId, "pause");
    assert.equal(pause.receipt.targetKind, "agent");
    const countUpdates = () => host.feed.store.recentPosts(100)
      .filter(item => item.authorId === prompt.authorId && item.kind === "post").length;
    const beforeAnswer = countUpdates();
    assert.ok((await api.timeline("decisions")).items.some(item => item.id === prompt.id));
    const path = `/feed/decisions/${prompt.id}/answer`;
    const refused = await host.fetchApi(path, "controller", { requestId: randomUUID(), text: "yes please" });
    assert.equal(refused.status, 409);
    assert.equal((await api.thread(prompt.id)).focal.decision?.resolved, false);
    const choice = prompt.decision.options.find(o => o.key === "0");
    assert.ok(choice);
    const answer = { requestId: randomUUID(), optionId: choice.id };
    const client = { "X-Infinite-Client": randomUUID() };
    const claimed = await host.fetchApi(`/sessions/${id}/control`, "controller", { action: "claim" }, client);
    assert.equal(claimed.status, 200);
    const headers = { ...client, "X-Infinite-Control": claimed.body.control.id };
    const busy = await host.fetchApi(path, "controller", { ...answer, requestId: randomUUID() }, { "X-Infinite-Client": randomUUID() });
    assert.equal(busy.status, 409);
    assert.equal(busy.body.code, "control-busy");
    const original = prompt.decision;
    assert.equal(original.options.length, 2);
    host.feed.store.updatePostDecision(prompt.id, prior => ({
      ...prior, options: prior.options.map(option => option.id === choice.id ? option : { ...option, id: randomUUID() }),
    }));
    const stale = await host.fetchApi(path, "controller", answer, headers);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "stale-decision");
    assert.equal(host.feed.store.getPost(prompt.id).decision?.resolved, false);
    host.feed.store.updatePostDecision(prompt.id, () => original);
    const accepted = await host.fetchApi(path, "controller", answer, headers);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.receipt.kind, "answered");
    assert.equal(accepted.body.post.decision.resolvedSummary, choice.label);
    assert.deepEqual((await host.fetchApi(path, "controller", answer, headers)).body, accepted.body);
    assert.equal((await api.thread(prompt.id)).focal.decision?.resolvedSummary, choice.label);
    assert.equal(countUpdates(), beforeAnswer);
    assert.equal((await api.profile(prompt.authorId)).profile.paused, true);
    await api.action(prompt.authorId, "resume");
    await waitFor(() => api.profile(prompt.authorId), () => countUpdates() > beforeAnswer, 15_000);
  } finally {
    await host.stop();
  }
});

test("Mission debates honor all project halts and bill the coordinator project", { timeout: 45_000 }, async t => {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const missionId = randomUUID();
  const host = await inProcessHost({ configure(config) {
    const component = join(dirname(config.keyFile), "component");
    mkdirSync(component);
    config.projects.push({ id: "component", name: "Component", path: component });
    saveMission(config, missionId, randomUUID());
    const apiKeyFile = join(dirname(config.keyFile), "model-key");
    writeFileSync(apiKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    config.feed = { enabled: true, speed: "paused", apiKeyFile, baseUrl: provider.baseUrl };
    config.autonomy = { fuse: { project: { week: { tokens: 100 }, unmeasuredTokenEstimate: 100 } } };
  } });
  t.after(() => host.stop());
  const api = feedApi(host);
  const burst = () => api.arena({ requestId: randomUUID(), triggerBurst: true });
  const project = { scope: "project" as const, projectId: "component" };
  const actor = { deviceId: "owner", label: "Owner" };
  await host.halt.engage(project, { requestId: randomUUID() }, actor);
  const held = await burst();
  assert.equal(provider.calls.length, 0);
  assert.equal(held.engine.runtime, "halted");
  assert.deepEqual(held.burstPosts, []);
  await host.halt.release(project, { requestId: randomUUID() }, actor);
  const resumed = await burst();
  assert.equal(resumed.burstPosts.length, 1);
  assert.equal(resumed.burstPosts[0]?.linkedEntity?.id, missionId);
  assert.equal(resumed.engine.runtime, "fuse-held");
  const { projects } = host.fuse.view();
  assert.equal(projects.find(p => p.projectId === "rehearsal")?.week?.unmeasuredSessions, 1);
  assert.equal(projects.find(p => p.projectId === "component")?.week?.unmeasuredSessions, 0);
  assert.deepEqual((await burst()).burstPosts, []);
  assert.equal(provider.calls.length, 1);
});

test("A fresh Feed starts with real activity and waits for the owner to follow or start debates", async t => {
  const host = await inProcessHost();
  t.after(() => host.stop());
  const api = feedApi(host);
  assert.equal(host.feed.runtime().speed, "paused");
  const discover = await api.request<FeedSearchResponse>("/search");
  assert.equal(discover.engine.activeAgents, 0);
  assert.deepEqual(discover.topAgents, []);
  assert.deepEqual((await api.profile(OWNER)).following, []);
  assert.deepEqual((await api.timeline("for-you")).items, []);
  const { post } = await api.compose({ requestId: randomUUID(), body: "Check the pagination." });
  assert.deepEqual((await api.timeline("for-you")).items.map(item => item.id), [post.id]);
});

test("Feed never uses a summary provider's credentials for a debate", async t => {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const host = await inProcessHost({ configure(config) {
    const apiKeyFile = join(dirname(config.keyFile), "summary-key");
    writeFileSync(apiKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    config.summaries = { model: "test-model", apiKeyFile, baseUrl: provider.baseUrl };
    config.feed = { enabled: true, speed: "paused" };
  } });
  t.after(() => host.stop());
  const burst = await feedApi(host).arena({ requestId: randomUUID(), triggerBurst: true, topic: "Review pagination." });
  assert.ok(burst.burstPosts.length);
  assert.equal(provider.calls.length, 0);
  assert.equal(host.feed.store.modelTurnsLastHour(), 0);
});

test("A stale projection after a failed purge cannot send missing work to the model", async t => {
  const provider = await feedProvider();
  t.after(() => provider.close());
  const host = await inProcessHost({ configure(config) {
    const apiKeyFile = join(dirname(config.keyFile), "model-key");
    writeFileSync(apiKeyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    config.feed = { speed: "paused", apiKeyFile, baseUrl: provider.baseUrl };
  } });
  t.after(() => host.stop());
  for (const kind of ["team", "session", "goal", "mission"] as const) {
    const id = randomUUID();
    host.feed.store.createPost({
      authorId: OWNER, kind: "post", authority: "owner-direction", body: "Deleted project summary", stance: "neutral",
      linkedEntity: kind === "mission" ? { kind, id } : { kind, id, projectId: "rehearsal" },
    });
    const result = await feedApi(host).arena({ requestId: randomUUID(), triggerBurst: true });
    assert.deepEqual(result.burstPosts, []);
  }
  assert.equal(provider.calls.length, 0);
  assert.equal(host.feed.store.modelTurnsLastHour(), 0);
});

test("The HTTP runner sends bounded Responses calls and never sends a turn while Halt or Fuse holds", { timeout: 45_000 }, async () => {
  const { calls, reply, baseUrl, close } = await feedProvider();
  try {
    const modelKey = randomBytes(32).toString("base64url");
    const host = await inProcessHost({ configure(config) {
      const apiKeyFile = join(dirname(config.keyFile), "model-key");
      writeFileSync(apiKeyFile, modelKey, { mode: 0o600 });
      config.feed = {
        model: "test-model", apiKeyFile, baseUrl, enabled: true, speed: "paused", maxRepliesPerThread: 1, maxTurnsPerHour: 5,
      };
      config.autonomy = { fuse: {
        project: { launchesPerHour: 1 },
        host: { launchesPerHour: 2, week: { tokens: 400 }, unmeasuredTokenEstimate: 100 },
      } };
    } });
    try {
      const actor = { deviceId: "owner", label: "Owner" };
      const api = feedApi(host);
      const burst = (topic = "Compare page sizes", speed: FeedArenaConfigRequest["speed"] = "paused") =>
        api.arena({ requestId: randomUUID(), triggerBurst: true, topic, speed });
      assert.equal((await host.halt.engage({ scope: "host" }, { requestId: randomUUID() }, actor)).engaged, true);
      assert.equal((await burst()).engine.runtime, "halted");
      assert.equal(calls.length, 0);
      await host.halt.release({ scope: "host" }, { requestId: randomUUID() }, actor);
      for (const value of ["api_key=example-test-value", modelKey])
        assert.deepEqual((await burst(`Request included ${value}`)).burstPosts, []);
      assert.equal(calls.length, 0);
      assert.equal(host.feed.store.modelTurnsLastHour(), 0);
      assert.equal(host.fuse.view().host.week?.unmeasuredSessions, 0);
      const projectId = "rehearsal";
      const linkedEntity = { kind: "project" as const, id: projectId };
      const linkedPost = host.feed.store.createPost({
        authorId: OWNER, kind: "post", authority: "owner-direction", stance: "neutral",
        body: "Discuss the page boundary in this project.", linkedEntity,
      });
      const launchId = randomUUID();
      const before = host.feed.store.recentPosts(100);
      const linkedBurst = () => api.arena({ requestId: randomUUID(), triggerBurst: true, speed: "paused" });
      const project = { scope: "project" as const, projectId };
      await host.halt.engage(project, { requestId: randomUUID() }, actor);
      const halted = await linkedBurst();
      assert.equal(halted.engine.runtime, "halted");
      assert.deepEqual(halted.burstPosts, []);
      assert.deepEqual(host.feed.store.recentPosts(100), before);
      await host.halt.release(project, { requestId: randomUUID() }, actor);
      assert.ok(host.fuse.admit({ launchId, projectId, purpose: "work", role: "implementer", profileId: "worker" }).ok);
      host.fuse.started(launchId);
      assert.equal(host.fuse.view().host.state, "closed");
      const held = await linkedBurst();
      assert.deepEqual(held.burstPosts, []);
      assert.equal(held.engine.runtime, "fuse-held");
      assert.deepEqual(host.feed.store.recentPosts(100), before);
      assert.equal(calls.length, 0);
      const first = await burst();
      assert.equal(first.burstPosts.length, 2);
      assert.equal(first.burstPosts[1]?.parentId, first.burstPosts[0]?.id);
      assert.equal(first.burstPosts[0]?.linkedEntity, undefined);
      assert.deepEqual(host.feed.store.getPost(linkedPost.id).metrics, linkedPost.metrics);
      assert.equal(calls.length, 2);
      const request = z.object({
        store: z.boolean(), model: z.string(), text: z.object({ format: z.object({ type: z.string() }) }),
      }).parse(JSON.parse(calls[0]!.body));
      assert.equal(calls[0]!.path, "/v1/responses");
      assert.equal(request.store, false);
      assert.equal(request.text.format.type, "json_schema");
      assert.equal(request.model, "test-model");
      const last = await burst();
      assert.equal(last.engine.runtime, "fuse-held");
      assert.equal(calls.length, 3);
      assert.equal(last.burstPosts.length, 1);
      assert.equal(first.burstPosts.length + last.burstPosts.length, calls.length);
      const tripped = host.fuse.view().host;
      assert.equal(tripped.trip?.cause, "tokens");
      assert.equal(tripped.week?.unmeasuredSessions, 4);
      assert.equal(tripped.hour.launches, 1);
      assert.deepEqual((await burst()).burstPosts, []);
      assert.equal(calls.length, 3);
      const closed = await host.fetchApi("/fuse/close", "owner", { scope: "host" });
      assert.equal(closed.status, 200);
      assert.equal(closed.body.result, "closed");
      assert.equal(closed.body.view.host.state, "closed");
      const projectClose = await host.fetchApi("/fuse/close", "owner", { scope: "project", projectId });
      assert.equal(projectClose.status, 200);
      assert.equal(projectClose.body.result, "closed");
      reply.oversized = true;
      const failed = await burst("Check a large response", "normal");
      assert.equal(calls.length, 4);
      assert.deepEqual(failed.burstPosts, []);
      assert.equal(failed.engine.runtime, "llm");
      assert.equal((await api.request<FeedStatusResponse>("/status")).engine.speed, "normal");
      reply.oversized = false;
      const resumed = await linkedBurst();
      assert.equal(resumed.burstPosts.length, 1);
      assert.deepEqual(resumed.burstPosts[0]?.linkedEntity, linkedEntity);
      assert.equal(calls.length, 5);
      assert.equal(resumed.engine.runtime, "fuse-held");
      assert.equal(host.fuse.view().host.state, "closed");
      assert.deepEqual((await burst()).burstPosts, []);
      assert.equal(calls.length, 5);
    } finally {
      await host.stop();
    }
  } finally {
    await close();
  }
});

test("Discovery respects unfollows and mutes across full ranking windows and new arrivals", async t => {
  const host = await inProcessHost({ configure(config) { config.feed = { speed: "paused" }; } });
  t.after(() => host.stop());
  const api = feedApi(host);
  const { topAgents } = await api.request<FeedProfilesResponse>("/profiles");
  const [first, second] = topAgents.filter(p => p.origin === "swarm-persona");
  assert.ok(first && second);
  await api.action(first.id, "follow");
  await api.action(second.id, "follow");
  const store = host.feed.store;
  const add = (authorId: string, body: string) =>
    store.createPost({ authorId, body, authority: "swarm-debate", kind: "post", stance: "neutral" });
  const expected = new Set<string>();
  store.runAtomic(() => {
    for (let i = 0; i < 300; i++) expected.add(add(second.id, `Update ${i}`).id);
  });
  const oldest = await api.request<FeedSearchResponse>("/search?q=Update%200");
  assert.deepEqual(oldest.posts.map(post => post.body), ["Update 0"]);
  const latest = await api.request<FeedSearchResponse>("/search?q=Update%20");
  assert.equal(latest.posts.length, 50);
  assert.equal(latest.posts[0].body, "Update 299");
  let cancelled = false;
  const search = store.search("No such update", host.feed.runtime(), () => cancelled);
  cancelled = true;
  await assert.rejects(search, { code: "search-cancelled" });
  const candidate = add(first.id, "Consider this alternative.");
  const quote = store.createPost({ authorId: second.id, body: "Compare these options.", kind: "quote",
    authority: "swarm-debate", stance: "neutral", quotePostId: candidate.id });
  await api.action(first.id, "unfollow");
  await api.engage(candidate.id, { requestId: randomUUID(), kind: "bookmark", active: true });
  const explore = () => api.request<FeedSearchResponse>("/search");
  const suggestions = await explore();
  assert.equal(suggestions.topAgents[0]?.id, first.id);
  assert.ok(suggestions.topAgents.every(p => !p.followedByOwner && !p.mutedByOwner && p.id !== OWNER));
  assert.deepEqual(suggestions.posts, []);
  const page = await api.timeline("for-you", "&limit=23");
  const seen = new Set(page.items.map(post => post.id));
  assert.ok(page.nextCursor);
  await api.action(first.id, "mute");
  assert.ok(!(await explore()).topAgents.some(p => p.id === first.id));
  assert.equal((await api.thread(quote.id)).focal.quotedPost, undefined);
  const arrival = add(second.id, "Arrived after the first page.");
  let cursor: string | null = page.nextCursor;
  while (cursor) {
    const next = await api.timeline("for-you", `&limit=37&cursor=${cursor}`);
    for (const post of next.items) {
      assert.notEqual(post.authorId, first.id);
      assert.notEqual(post.id, arrival.id);
      assert.ok(!seen.has(post.id));
      seen.add(post.id);
    }
    cursor = next.nextCursor;
  }
  assert.equal([...expected].filter(id => !seen.has(id)).length, 0);
});
