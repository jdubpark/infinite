import { existsSync } from "node:fs";
import { join } from "node:path";
import { Router, type Express, type RequestHandler, type Response, type ErrorRequestHandler } from "express";
import { z } from "zod";
import {
  FEED_MAX_POST_LENGTH, FEED_OWNER_PROFILE_ID, FEED_SPACE_TOPIC_LIMIT, FEED_SPEEDS, FEED_TABS, type FeedProfilesResponse,
} from "@infinite/attention/feed";
import type { AnswerResult } from "@infinite/attention";
import type { CmuxSessions } from "./cmux/index.js";
import { FeedEngine, type FeedControls } from "./feed-engine.js";
import { FeedProjector } from "./feed-projector.js";
import { createFeedRunner, feedKeyCheck } from "./feed-runner.js";
import { FeedError, type FeedStore } from "./feed-store.js";
import type { FuseService } from "./fuse/service.js";
import type { HaltService } from "./halt/service.js";
import { workerCall } from "./ipc.js";
import type { Manager } from "./manager.js";
import type { ControlActor, Receipt, Role } from "./types.js";

interface Dependencies extends FeedControls {
  app: Express;
  manager: Manager;
  cmux: CmuxSessions | undefined;
  store: FeedStore;
  halt: HaltService;
  fuse: FuseService;
  requireRole(roles: Role[]): RequestHandler;
  inputAuthority(id: string, response: Response): Promise<{ actor?: ControlActor; leaseId?: string }>;
}

const requestId = z.uuid();
const profileId = z.string().regex(/^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}|@[A-Za-z0-9_]{2,24})$/);
const sequence = z.string().regex(/^\d+$/).transform(value => Number(value)).pipe(z.number().int().nonnegative());
const limit = sequence.pipe(z.number().min(1).max(100)).default(30);
const sinceSeq = sequence.optional();
const tab = z.enum(FEED_TABS).default("for-you");
const timeline = z.strictObject({
  tab, limit, sinceSeq,
  cursor: z.string().regex(/^[a-zA-Z0-9_-]{1,6144}$/).optional(),
});
const safeText = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x08\x0b-\x1f\x7f]*$/);
const expectedTarget = z.strictObject({ kind: z.enum(["mission", "goal", "team"]), id: z.string().min(1).max(128) }).optional();
const opportunityId = z.string().regex(/^[0-9a-f]{64}$/);
const opportunityAction = z.strictObject({ requestId, action: z.enum(["later", "dismiss", "restore"]) });
const compose = z.strictObject({
  opportunityId: opportunityId.optional(),
  expectedTarget,
  requestId, body: safeText(FEED_MAX_POST_LENGTH), replyToId: z.uuid().optional(), quotePostId: z.uuid().optional(),
  dispatchMode: z.enum(["broadcast", "steer", "goal", "team"]).optional(),
  projectId: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
});
const engagement = z.strictObject({
  requestId, kind: z.enum(["like", "repost", "bookmark", "view"]), active: z.boolean().optional(),
});
const answer = z.strictObject({
  requestId, optionId: z.string().min(1).max(200).optional(), text: safeText(32000).optional(),
  revision: z.number().int().positive().optional(),
}).refine(value => value.optionId || value.text, "Choose an option or enter an answer.");
const profileAction = z.strictObject({
  expectedTarget,
  requestId, action: z.enum(["follow", "unfollow", "mute", "unmute", "pause", "resume"]),
});
const arena = z.strictObject({
  requestId, speed: z.enum(FEED_SPEEDS).optional(), triggerBurst: z.boolean().optional(),
  topic: safeText(FEED_MAX_POST_LENGTH).optional(),
});
const read = z.strictObject({ requestId, upToSeq: z.number().int().nonnegative() });
const spaceText = safeText(FEED_SPACE_TOPIC_LIMIT);
const spaceAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("start"), requestId, lobbyId: z.uuid(), topic: spaceText }),
  z.strictObject({ action: z.literal("ask"), requestId, spaceId: z.uuid(), body: spaceText }),
  z.strictObject({ action: z.literal("end"), requestId, spaceId: z.uuid() }),
]);
const role = (res: Response) => z.enum(["owner", "controller", "viewer"]).parse(res.locals.role);

function sessionAnswer(deps: Dependencies, res: Response) {
  return async (id: string, input: { requestId: string; promptId: number; option?: number; text?: string }, verifyOnly: boolean) => {
    const { config, manager, cmux } = deps;
    const body = z.strictObject({
      requestId, promptId: z.number().int().positive(), option: z.number().int().min(0).max(50).optional(),
      text: safeText(32000).optional(),
    }).parse(input);
    const request = { op: "answer" as const, ...body };
    type AnswerReceipt = Receipt & { result?: AnswerResult };
    let receipt: AnswerReceipt;
    const external = cmux && !existsSync(join(config.stateDir, "sessions", id, "meta.sealed")) ? cmux : undefined;
    if (verifyOnly) {
      const types = new Set(["input-intent", "input-result"]);
      let cursor = 0;
      let matches = false;
      for (;;) {
        const page = (external ?? manager).events(id, cursor, 200, types);
        for (const { type, data } of page.events) {
          if (data.requestId !== body.requestId) continue;
          if (type === "input-intent") matches = data.op === "answer" && data.promptId === body.promptId &&
            data.option === body.option && data.text === body.text && !data.delegation;
          if (type === "input-result" && matches && data.state === "delivered" && data.result === "closed") return;
        }
        if (!page.more || page.cursor <= cursor) break;
        cursor = page.cursor;
      }
      throw new FeedError("answer-unconfirmed", "There is no matching closed prompt receipt.", 409);
    }
    if (external) {
      receipt = await external.call<AnswerReceipt>(id, { ...request, actor: res.locals.actor, leaseId: res.locals.leaseId });
    } else {
      const authority = deps.missionManagedSession(id) ? { missionManaged: true as const } : await deps.inputAuthority(id, res);
      receipt = await workerCall<AnswerReceipt>(manager.socketTarget, id, { ...request, ...authority }, 12000);
    }
    if (receipt.state !== "delivered" || receipt.result !== "closed")
      throw new FeedError("answer-unconfirmed", "The host did not confirm that the prompt closed.", 409);
  };
}

export function createFeedSubsystem(deps: Dependencies) {
  const { store } = deps;
  const projector = new FeedProjector(store, deps, feedKeyCheck(deps.config.feed));
  const runner = createFeedRunner(deps.config);
  const feed = new FeedEngine({ ...deps, host: deps, projector, runner });
  let closing: Promise<void> | undefined;
  const router = Router();
  const mutate = deps.requireRole(["owner", "controller"]);
  router.use(deps.requireRole(["viewer", "owner", "controller"]));
  router.use(async (req, _res, next) => {
    if (closing || !store.available()) throw new FeedError("feed-unavailable", "Feed storage is unavailable.", 503);
    if (req.method === "GET") {
      if (!["/timeline", "/notifications", "/status", "/search"].includes(req.path)) z.strictObject({}).parse(req.query);
      if (req.path === "/spaces") return next();
      const reuseProjection = req.path === "/status" || req.path === "/search" || req.path === "/timeline" && req.query.cursor !== undefined;
      await feed.sync(reuseProjection ? 2000 : 0);
      if (closing) throw new FeedError("feed-unavailable", "Feed is shutting down.", 503);
    } else z.strictObject({}).parse(req.query);
    next();
  });
  router.get("/timeline", (req, res) =>
    res.json(store.getTimeline({ ...timeline.parse(req.query), nowMs: Date.now() }, feed.runtime())));
  router.get("/opportunities", (_req, res) => res.json(feed.opportunities()));
  router.get("/spaces", (_req, res) => res.json(feed.readSpaces()));
  router.post("/spaces", deps.requireRole(["owner"]), async (req, res) =>
    res.json(await feed.manageSpace(role(res), spaceAction.parse(req.body))));
  router.post("/opportunities/:id/action", deps.requireRole(["owner"]), async (req, res) =>
    res.json(await feed.actOnOpportunity(role(res), opportunityId.parse(req.params.id), opportunityAction.parse(req.body))));
  router.get("/posts/:id", (req, res) => res.json(store.getThread(z.uuid().parse(req.params.id), feed.runtime())));
  router.get("/profiles", (_req, res) => {
    const profiles = store.listProfiles();
    res.json({
      owner: store.getProfile(FEED_OWNER_PROFILE_ID),
      topAgents: profiles.filter(p => p.tier === "top"),
      swarmAgents: profiles.filter(p => p.tier === "swarm"),
      engine: feed.state(),
    } satisfies FeedProfilesResponse);
  });
  router.get("/profiles/:id", (req, res) => res.json(store.getProfileView(profileId.parse(req.params.id), feed.runtime())));
  router.get("/notifications", (req, res) =>
    res.json(store.listNotifications(z.strictObject({ limit }).parse(req.query).limit, feed.runtime())));
  router.get("/search", async (req, res) => {
    const { q } = z.strictObject({ q: z.string().trim().max(200).default("") }).parse(req.query);
    const result = await store.search(q, feed.runtime(), () => res.destroyed || !!closing);
    res.json(result);
  });
  router.get("/status", (req, res) => {
    const query = z.strictObject({ sinceSeq, tab }).parse(req.query);
    res.json(store.getStatus(query.sinceSeq, feed.runtime(), query.tab));
  });
  router.post("/posts", mutate, async (req, res) =>
    res.json(await feed.createOwnerPost(role(res), compose.parse(req.body))));
  router.post("/posts/:id/engage", mutate, async (req, res) =>
    res.json(await feed.engagePost(role(res), z.uuid().parse(req.params.id), engagement.parse(req.body))));
  router.post("/decisions/:postId/answer", mutate, async (req, res) =>
    res.json(await feed.answerDecision(role(res), z.uuid().parse(req.params.postId), answer.parse(req.body), sessionAnswer(deps, res))));
  router.post("/profiles/:id/action", mutate, async (req, res) =>
    res.json(await feed.profileAction(role(res), profileId.parse(req.params.id), profileAction.parse(req.body))));
  router.post("/arena/config", deps.requireRole(["owner"]), async (req, res) =>
    res.json(await feed.updateArenaConfig(role(res), arena.parse(req.body))));
  router.post("/notifications/read", mutate, async (req, res) =>
    res.json(await feed.markNotificationsRead(role(res), read.parse(req.body))));
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof FeedError) return res.status(error.status).json({ code: error.code, error: error.message });
    next(error);
  };
  router.use(errors);
  deps.app.use("/api/feed", router);
  return { feed, start: () => feed.start(), stop: () => closing ??= feed.stop().then(() => store.drainRequests()) };
}
