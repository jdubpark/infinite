import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type express from "express";
import { z } from "zod";
import { runtimeSecurity } from "./deployment.js";
import { FollowUpQueueService, type FollowUpSafetyState } from "./followup-queue.js";
import type { FuseService } from "./fuse/service.js";
import type { HaltService } from "./halt/service.js";
import { deterministicUuid } from "./intake-types.js";
import { KeyedQueue } from "./keyed-queue.js";
import type { Manager } from "./manager.js";
import { ProviderAccountError } from "./provider-accounts.js";
import { expoSender, type PushStore } from "./push.js";
import { ContentError } from "./session-content.js";
import { withoutCodeMode } from "./session-listing.js";
import type { WaveP0Runtime } from "./server-wave-p0.js";
import { SoloSpriteService } from "./solo-sprites/solo-sprite-service.js";
import { buildSpriteSanitizedEnv, HttpSpritesApiClient, type SpritesApiClient } from "./solo-sprites/solo-sprite-types.js";
import { TeamError } from "./team-workspace.js";
import { ThreadMoveService, threadMovePackageSchema } from "./thread-move.js";
import { ThreadService, type ThreadExecutionHooks } from "./threads.js";
import type { Config, Receipt, Role, Session, WorkerState } from "./types.js";
import { HostUptimeTracker } from "./uptime.js";
import { ACCOUNT_ID_REGEX } from "./wave-p0-types.js";
import {
  effortLevelSchema, followUpCreateSchema, followUpPatchSchema, soloSpritesConfigSchema, threadSwitchRequestSchema,
  type ExecutionLocation, type SoloSpritesConfig, type WorkspaceGitBundlePayload,
} from "./wave-p1-types.js";

const uuidSchema = z.uuid();
const THREAD_EVENT_TYPES = new Set(["message", "input-intent", "input-result"]);
const MAX_TURN_SYNC_PAGES = 8;
const MAX_TRACKED_TURN_CURSORS = 256;
const MAX_TRACKED_INPUT_INTENTS = 512;

export interface WaveP1TurnLifecycleHooks {
  beforeUserTurn?: (ctx: { threadId: string; sessionId: string; projectId: string; cwd: string; turnIndex: number; priorAttentionSince?: string }) => Promise<boolean>;
  abortUserTurn?: (threadId: string, turnIndex: number) => Promise<void>;
  onTurnDispatched?: (threadId: string, dispatchedSeq: number) => void;
  afterListingRow?: (row: { id: string; cwd: string; seq?: number; status: WorkerState["status"]; attention?: WorkerState["attention"] }, threadId: string) => void;
}

export const createSchema = z
  .object({
    requestId: uuidSchema,
    backend: z.enum(["infinite", "cmux"]).optional(),
    provider: z.enum(["claude", "codex", "grok", "opencode", "antigravity", "demo"]),
    accountId: z.string().regex(ACCOUNT_ID_REGEX).optional(),
    providerInstanceId: z.string().regex(ACCOUNT_ID_REGEX).optional(),
    executionLocation: z.enum(["cloud", "laptop", "sprite"]).optional(),
    threadId: uuidSchema.optional(),
    model: z.string().min(1).max(120).optional(),
    effort: effortLevelSchema.optional(),
    projectId: z.string().max(80),
    title: z.string().trim().min(1).max(100),
    generatedTitle: z.literal(true).optional(),
    prompt: z.string().max(24000).default(""),
    nativeArgs: z.array(z.string().max(8192).refine(s => !s.includes("\0")))
      .max(256).refine(args => args.join("").length <= 32000).optional(),
    localUi: z.boolean().optional(),
    cwd: z.string().max(4096).optional(),
    workspace: z.object({
      cwd: z.string().min(1).max(4096).refine(value => value.startsWith("/") && !value.includes("\0")),
      roots: z.array(z.string().min(1).max(4096).refine(value => value.startsWith("/") && !value.includes("\0"))).min(1).max(16),
      token: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict().optional(),
  })
  .strict();

export const ANSWER_REFUSALS = new Set(["prompt-changed", "unsupported", "invalid-option", "text-not-accepted"]);

export const answerSchema = z.object({
  requestId: uuidSchema,
  promptId: z.number().int().min(1),
  option: z.number().int().min(0).max(50).optional(),
  text: z.string().min(1).max(32000).regex(/^[^\x00-\x08\x0b-\x1f\x7f]*$/).optional(),
}).strict().refine(b => b.option !== undefined || b.text !== undefined, { message: "option or text is required" });

export const inputSchema = z.object({
  requestId: uuidSchema,
  text: z.string().min(1).max(524288).regex(/^[^\x00-\x08\x0b-\x1f\x7f]*$/),
  submit: z.boolean().default(true),
  force: z.boolean().optional(),
}).strict();

const gitPayloadSchema: z.ZodType<WorkspaceGitBundlePayload> = z.object({
  baseBranch: z.string().min(1).max(256).optional(),
  headRef: z.string().min(1).max(256).optional(),
  headCommit: z.string().regex(/^[a-f0-9]{40,64}$/i),
  stagedCommit: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),
  worktreeCommit: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),
  untrackedPaths: z.array(z.string().min(1).max(4096)).max(10_000),
  deletedPaths: z.array(z.string().min(1).max(4096)).max(10_000),
  bundleBase64: z.string().min(1),
  bundleSha256: z.string().regex(/^[a-f0-9]{64}$/i),
  casChunks: z.array(z.object({
    path: z.string().min(1).max(4096),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    mode: z.number().int().min(0),
    size: z.number().int().min(0),
  }).strict()).optional(),
}).strict();

const moveRequestBodySchema = z.object({
  requestId: z.string().min(1).max(120),
  phase: z.enum(["complete", "prepare", "accept"]).default("complete"),
  targetLocation: z.enum(["cloud", "laptop", "sprite"]).default("cloud"),
  targetMachineId: z.string().min(1).max(120).optional(),
  resumePrompt: z.string().max(24000).optional(),
  preferDetachedWorktree: z.boolean().optional(),
  gitPayload: gitPayloadSchema.optional(),
  casBlobs: z.record(z.string().regex(/^[a-f0-9]{64}$/i), z.string()).optional(),
  package: z.unknown().optional(),
}).strict();

function isInsideDir(baseDir: string, candidatePath: string): boolean {
  let base: string;
  let target: string;
  try {
    base = realpathSync(baseDir);
    target = realpathSync(candidatePath);
  } catch {
    return false;
  }
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

export function createWaveP1Runtime(input: {
  config: Config;
  key: Buffer;
  manager: Manager;
  waveP0: WaveP0Runtime;
  startInProject: <T>(projectId: string, start: () => Promise<T>, routineStart?: boolean) => Promise<T>;
  halt: () => HaltService;
  fuse: () => FuseService;
  pushStore: () => PushStore;
  spritesApi?: SpritesApiClient;
}) {
  const { config, key, manager, waveP0, startInProject } = input;
  const uptime = new HostUptimeTracker(config.stateDir, key);
  try { uptime.recordHeartbeat(); } catch {}
  const uptimeTimer = setInterval(() => {
    try { uptime.recordHeartbeat(); } catch {}
  }, 5 * 60_000);
  uptimeTimer.unref();

  const threads = new ThreadService(config, key, waveP0.providerAccounts, waveP0.quotaPools);
  const followUps = new FollowUpQueueService(config.stateDir, key);
  const moveWorktreesRoot = join(config.stateDir, "move-worktrees");
  mkdirSync(moveWorktreesRoot, { recursive: true, mode: 0o700 });

  const spritesConfig: SoloSpritesConfig | undefined =
    config.soloSprites?.enabled || input.spritesApi
      ? soloSpritesConfigSchema.parse(config.soloSprites ?? { enabled: true })
      : undefined;

  const sendSpritesHoldPush = (event: { sessionId: string; projectId: string; reason: string }) => {
    if (!config.push?.enabled || !config.push.events.includes("sprites-hold")) return;
    let devices;
    try { devices = input.pushStore().list(); } catch { return; }
    if (!devices.length) return;
    const accessToken = config.push.accessTokenFile && existsSync(config.push.accessTokenFile)
      ? readFileSync(config.push.accessTokenFile, "utf8").trim()
      : undefined;
    const send = expoSender({ endpoint: config.push.endpoint, ...(accessToken ? { accessToken } : {}) });
    const bodyText = config.push.detail === "full"
      ? event.reason
      : "A solo Sprite sandbox launch is waiting on your Sprites budget or concurrency limit.";
    void send(
      devices.map(device => ({
        to: device.token,
        title: "Sprite sandbox held",
        body: bodyText,
        data: { url: `/sessions/${event.sessionId}`, ...(config.machine?.id ? { machineId: config.machine.id } : {}) },
        channelId: "attention" as const,
        priority: "high" as const,
        collapseId: `sprites-hold:${event.projectId}`,
      })),
    ).catch(() => {});
  };

  const controlSocketDir = config.socketDir ?? config.runDir;
  const soloSprites = spritesConfig
    ? new SoloSpriteService({
        stateDir: config.stateDir,
        key,
        config: spritesConfig,
        controlSocketDir,
        api: input.spritesApi ?? new HttpSpritesApiClient({
          apiBaseUrl: spritesConfig.apiBaseUrl,
          apiTokenFile: spritesConfig.apiTokenFile,
          orgSlug: spritesConfig.orgSlug,
        }),
        onBudgetHold: sendSpritesHoldPush,
      })
    : undefined;

  if (soloSprites && spritesConfig) {
    manager.useSoloSprites(async (session, project) => {
      const ctl = soloSprites.controlEndpoint() ?? await soloSprites.startControlServer(controlSocketDir);
      const record = await soloSprites.provisionSoloSprite({
        sessionId: session.id,
        threadId: session.threadId ?? session.id,
        projectId: project.id,
        projectDir: session.cwd,
        provider: session.provider,
      });
      if (record.state === "held") {
        throw new TeamError(409, "sprites-budget-held", record.holdReason ?? "Solo Sprite admission held by budget gate");
      }
      const connector = buildSpriteSanitizedEnv({ provider: session.provider, config: spritesConfig });
      return {
        record,
        soloSprites: spritesConfig,
        spriteEnv: connector.env,
        extraArgs: connector.args,
        controlSocketPath: ctl.socketPath,
        controlToken: ctl.token,
      };
    });
  }

  const launchThreadSession: ThreadExecutionHooks["launchSession"] = async params => {
    const project = config.projects.find(item => item.id === params.projectId);
    if (!project) throw new ContentError("Unknown project", 404);
    const createRequest = {
      requestId: params.requestId,
      provider: params.provider,
      ...(params.accountId ? { accountId: params.accountId } : {}),
      ...(params.providerInstanceId ? { providerInstanceId: params.providerInstanceId } : {}),
      ...(params.executionLocation ? { executionLocation: params.executionLocation } : {}),
      threadId: params.threadId,
      ...(params.model ? { model: params.model } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      ...(params.spriteName ? { spriteName: params.spriteName } : {}),
      projectId: params.projectId,
      title: params.title,
      prompt: params.prompt,
      ...(params.nativeArgs ? { nativeArgs: params.nativeArgs } : {}),
      ...(params.resumedFrom ? { resumedFrom: params.resumedFrom } : {}),
      ...(params.resumeNativeSession ? { resumeNativeSession: params.resumeNativeSession } : {}),
    };
    if (params.cwd && isAbsolute(params.cwd)) {
      const verifiedInsideMoveRoot = isInsideDir(moveWorktreesRoot, params.cwd);
      const verifiedInsideProject = isInsideDir(project.path, params.cwd);
      if (!verifiedInsideMoveRoot && !verifiedInsideProject) {
        throw new ContentError("Invalid thread working directory", 403);
      }
      return startInProject(params.projectId, () => manager.createInVerifiedCwd(createRequest, params.cwd!, "owner"));
    }
    return startInProject(params.projectId, () =>
      manager.create({ ...createRequest, ...(params.cwd ? { cwd: params.cwd } : {}) }, "owner"),
    );
  };

  let turnLifecycle: WaveP1TurnLifecycleHooks | undefined;
  const turnInputQueue = new KeyedQueue();
  const runCapturedInitialCreate = async <T>(
    req: { requestId: string; threadId?: string; projectId: string; cwd?: string; prompt: string; team?: unknown; executionLocation?: ExecutionLocation },
    create: () => Promise<T>,
  ): Promise<T> => {
    let capturedThreadId: string | undefined, capturedTurn: number | undefined;
    if (turnLifecycle?.beforeUserTurn && !req.team && req.executionLocation !== "sprite" && req.prompt.trim() && !existsSync(join(config.stateDir, "sessions", req.requestId, "meta.sealed"))) {
      const project = config.projects.find(item => item.id === req.projectId);
      if (project) {
        const threadId = req.threadId ?? req.requestId;
        const existingThread = threads.getThread(threadId);
        if (!existingThread || existingThread.projectId === project.id) {
          try {
            const projectRoot = realpathSync(project.path);
            const resolvedCwd = req.cwd ? realpathSync(resolve(projectRoot, req.cwd)) : projectRoot;
            if (isInsideDir(projectRoot, resolvedCwd)) {
              await turnInputQueue.enqueue(threadId, async () => {
                const turnIndex = (threads.getThread(threadId)?.turns.at(-1)?.turnIndex ?? 0) + 1;
                const ok = await turnLifecycle?.beforeUserTurn?.({ threadId, sessionId: req.requestId, projectId: project.id, cwd: resolvedCwd, turnIndex }).catch(() => false);
                if (ok) { capturedThreadId = threadId; capturedTurn = turnIndex; }
              });
            }
          } catch {}
        }
      }
    }
    try { return await create(); }
    catch (err) {
      if (capturedThreadId !== undefined && capturedTurn !== undefined) {
        await turnLifecycle?.abortUserTurn?.(capturedThreadId, capturedTurn).catch(() => {});
      }
      throw err;
    }
  };
  const prepareDirectInput = async (sessionId: string, requestId: string, text: string): Promise<number | undefined> => {
    if (!turnLifecycle?.beforeUserTurn || !text.trim()) return undefined;
    let session: Session, state: WorkerState;
    try { session = manager.meta(sessionId).session; if (session.team || session.executionLocation === "sprite") return undefined; state = await manager.state(sessionId); } catch { return undefined; }
    if (state.status !== "running" || Boolean(state.attention?.prompt) || state.attention?.state === "needs-you") return undefined;
    syncSessionTurns(session, state.nativeSession);
    const thread = threads.ensureThreadForSession({ ...session, ...(state.nativeSession ? { nativeSession: state.nativeSession } : {}) });
    if (thread.activeSessionId !== sessionId || thread.turns.some(t => t.requestId === requestId || t.id === `input:${requestId}` || t.id === `followup:${requestId}`)) return undefined;
    const turnIndex = (thread.turns.at(-1)?.turnIndex ?? 0) + 1;
    const ok = await turnLifecycle.beforeUserTurn({ threadId: thread.id, sessionId, projectId: thread.projectId, cwd: session.cwd, turnIndex, ...(state.attention?.since ? { priorAttentionSince: state.attention.since } : {}) }).catch(() => false);
    return ok ? turnIndex : undefined;
  };
  const runCapturedDirectInput = async (sessionId: string, requestId: string, text: string, submit: boolean, deliver: () => Promise<Receipt>, turnIdPrefix = "input"): Promise<Receipt> => {
    if (!submit) return deliver();
    const threadId = threads.threadIdForSession(sessionId);
    return turnInputQueue.enqueue(threadId, async () => {
      const capturedTurn = await prepareDirectInput(sessionId, requestId, text);
      let receipt: Receipt;
      try { receipt = await deliver(); }
      catch (err) {
        if (capturedTurn !== undefined) await turnLifecycle?.abortUserTurn?.(threadId, capturedTurn).catch(() => {});
        throw err;
      }
      try {
        const session = manager.meta(sessionId).session;
        if (!session.team) {
          threads.recordTurn(session, { id: `${turnIdPrefix}:${requestId}`, requestId, role: "user", text });
          if (typeof receipt.seq === "number") turnLifecycle?.onTurnDispatched?.(threads.threadIdForSession(sessionId), receipt.seq);
        }
      } catch {}
      return receipt;
    });
  };

  const turnCursors = new Map<string, number>();
  const inputIntentTexts = new Map<string, string>();
  const syncSessionTurns = (session: Session, nativeSession?: WorkerState["nativeSession"]): boolean => {
    threads.ensureThreadForSession({ ...session, ...(nativeSession ? { nativeSession } : {}) });
    if (nativeSession) threads.recordNativeSession(session.id, nativeSession);
    let cursor = turnCursors.get(session.id) ?? 0;
    let pages = 0;
    let exhausted = true;
    for (;;) {
      let page;
      try {
        page = manager.events(session.id, cursor, 128, THREAD_EVENT_TYPES);
      } catch {
        break;
      }
      for (const event of page.events) {
        if (event.type === "message") {
          const role = event.data.role === "user" || event.data.role === "assistant" ? event.data.role : undefined;
          const text = typeof event.data.text === "string" ? event.data.text.trim() : "";
          const msgId = typeof event.data.id === "string" ? event.data.id : `msg:${event.seq}`;
          if (role && text) {
            try { threads.recordTurn(session.id, { id: msgId, role, text, at: event.at, seq: event.seq }); } catch {}
          }
        } else if (
          event.type === "input-intent" &&
          event.data.op === "input" &&
          event.data.submit !== false &&
          typeof event.data.requestId === "string" &&
          typeof event.data.text === "string"
        ) {
          const intentKey = `${session.id}:${event.data.requestId}`;
          inputIntentTexts.delete(intentKey);
          inputIntentTexts.set(intentKey, event.data.text);
          while (inputIntentTexts.size > MAX_TRACKED_INPUT_INTENTS) {
            const oldestIntent = inputIntentTexts.keys().next().value;
            if (oldestIntent === undefined) break;
            inputIntentTexts.delete(oldestIntent);
          }
        } else if (event.type === "input-result" && event.data.state === "delivered") {
          const reqId = typeof event.data.requestId === "string" ? event.data.requestId : `input:${event.seq}`;
          const intentKey = `${session.id}:${reqId}`;
          const fromEvent = typeof event.data.message === "string"
            ? event.data.message
            : (typeof event.data.text === "string" ? event.data.text : undefined);
          const rawText = (fromEvent ?? inputIntentTexts.get(intentKey) ?? "").trim();
          inputIntentTexts.delete(intentKey);
          if (rawText) {
            try { threads.recordTurn(session.id, { id: `input:${reqId}`, requestId: reqId, role: "user", text: rawText, at: event.at, seq: event.seq }); } catch {}
          }
        }
      }
      if (page.cursor <= cursor) break;
      cursor = page.cursor;
      if (!page.more) break;
      if (++pages >= MAX_TURN_SYNC_PAGES) {
        exhausted = false;
        break;
      }
    }
    turnCursors.delete(session.id);
    turnCursors.set(session.id, cursor);
    while (turnCursors.size > MAX_TRACKED_TURN_CURSORS) {
      const oldest = turnCursors.keys().next().value;
      if (oldest === undefined) break;
      turnCursors.delete(oldest);
    }
    return exhausted;
  };

  const threadHooks: ThreadExecutionHooks = {
    getProject: projectId => config.projects.find(item => item.id === projectId),
    stopSession: async (sessionId, requestId) => {
      const stopped = await manager.stopSessionForSwitch(sessionId, requestId);
      try {
        const currentSession = manager.meta(sessionId).session;
        syncSessionTurns(currentSession, stopped.nativeSession);
      } catch {}
      return stopped;
    },
    launchSession: launchThreadSession,
    sendInput: (sessionId, requestId, text) => manager.deliverThreadInput(sessionId, requestId, text),
  };

  try {
    for (const pendingThreadId of threads.pendingSwitches()) {
      void threads.recoverPendingSwitch(pendingThreadId, threadHooks).catch(() => {});
    }
  } catch {}

  const moveService = new ThreadMoveService(config.stateDir, key, {
    machineId: config.machine!.id,
    threads,
    setSessionDeparting: async (sessionId, departing) => {
      await manager.setSessionDeparting(sessionId, departing);
    },
    sessionState: async sessionId => {
      try {
        manager.meta(sessionId);
        return await manager.state(sessionId);
      } catch {
        return undefined;
      }
    },
    launchContinuation: async params => {
      const created = await launchThreadSession(params);
      return created;
    },
    sendInput: (sessionId, requestId, text) => manager.deliverThreadInput(sessionId, requestId, text),
  });

  const safetyStateFor = (projectId: string, attentionState?: WorkerState["attention"]["state"], departing?: boolean): FollowUpSafetyState => {
    let haltEngaged = false;
    let fuseOpen = false;
    try { haltEngaged = input.halt().check({ projectId }).state === "halted"; } catch {}
    try {
      const fuseView = input.fuse().view();
      fuseOpen = fuseView.host.state === "open" || fuseView.projects.some(p => p.projectId === projectId && p.state === "open");
    } catch {}
    return {
      haltEngaged,
      fuseOpen,
      ...(attentionState ? { attentionState } : {}),
      departing: Boolean(departing),
    };
  };

  const triggerFollowUpDrain = async (sessionId: string) => {
    let session: Session;
    let state: WorkerState;
    try {
      session = manager.meta(sessionId).session;
      state = await manager.state(sessionId);
    } catch {
      return;
    }
    const thread = threads.ensureThreadForSession({ ...session, ...(state.nativeSession ? { nativeSession: state.nativeSession } : {}) });
    if (thread.activeSessionId !== sessionId) return;
    const safety = safetyStateFor(session.projectId, state.attention.state, Boolean(session.departing || thread.departing));
    await followUps.tryDrain(thread.id, {
      ...safety,
      sessionId,
      status: state.status,
      attentionState: state.attention.state,
      attentionSince: state.attention.since,
      isSessionLive: async prevId => {
        try {
          const prevState = await manager.state(prevId);
          return prevState.status === "running" || prevState.status === "starting";
        } catch {
          return false;
        }
      },
      dispatch: async (item, reqId) =>
        turnInputQueue.enqueue(thread.id, async () => {
          const capturedTurn = await prepareDirectInput(sessionId, reqId, item.text);
          let receipt: Receipt;
          try { receipt = await manager.deliverThreadInput(sessionId, reqId, item.text); }
          catch (err) {
            if (capturedTurn !== undefined) await turnLifecycle?.abortUserTurn?.(thread.id, capturedTurn).catch(() => {});
            throw err;
          }
          try {
            threads.recordTurn(sessionId, { id: `followup:${item.id}`, requestId: reqId, role: "user", text: item.text });
            if (typeof receipt.seq === "number") turnLifecycle?.onTurnDispatched?.(thread.id, receipt.seq);
          } catch {}
          return receipt;
        }),
    }).catch(() => {});
  };

  const rotationInFlight = new Set<string>();
  const spriteReapInFlight = new Set<string>();
  const lastTurnObserved = new Map<string, string>();
  const handledCorroboratedLimits = new Map<string, string>();
  const rememberBounded = (map: Map<string, string>, idKey: string, value: string, maxEntries: number) => {
    map.delete(idKey);
    map.set(idKey, value);
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };
  const unobserve = manager.observeListings(rows => {
    const signatureCap = Math.max(4096, rows.length * 2);
    for (const row of rows) {
      if (row.team || row.teamModelProfile) continue;
      if (
        (row.status === "exited" || row.status === "recording-error") &&
        soloSprites?.hasActiveReservationInMemory(row.id) &&
        !spriteReapInFlight.has(row.id)
      ) {
        spriteReapInFlight.add(row.id);
        void soloSprites.releaseKeepAwake(row.id).catch(() => {}).finally(() => { spriteReapInFlight.delete(row.id); });
      }
      const isLive = row.status === "running" || row.status === "starting";
      let loadedSession: Session | undefined;
      if (isLive || threads.hasIndexedThread(row.id)) {
        const turnSig = `${row.status}:${row.seq}:${row.nativeSession?.id ?? ""}:${row.archivedAt ?? ""}`;
        if (lastTurnObserved.get(row.id) !== turnSig) {
          try { loadedSession = manager.meta(row.id).session; } catch { continue; }
          if (loadedSession.team) continue;
          if (syncSessionTurns(loadedSession, row.nativeSession)) {
            rememberBounded(lastTurnObserved, row.id, turnSig, signatureCap);
          }
        }
      }
      const mappedThreadId = row.threadId ?? threads.threadIdForSession(row.id);
      turnLifecycle?.afterListingRow?.(row, mappedThreadId);
      const pendingSwitchThreadId = row.status === "running" ? threads.pendingThreadForSessionInMemory(row.id) : undefined;
      if (pendingSwitchThreadId && !rotationInFlight.has(pendingSwitchThreadId)) {
        rotationInFlight.add(pendingSwitchThreadId);
        void threads.recoverPendingSwitch(pendingSwitchThreadId, threadHooks)
          .catch(() => {})
          .finally(() => { rotationInFlight.delete(pendingSwitchThreadId); });
      }
      if (row.status === "running" && followUps.hasPending(mappedThreadId)) {
        let activeThread;
        try { activeThread = threads.getThread(mappedThreadId); } catch {}
        if (activeThread?.activeSessionId === row.id) {
          void triggerFollowUpDrain(row.id);
        }
      }
      const limit = row.attention?.limit;
      if (
        limit?.confidence === "corroborated" &&
        isLive &&
        !row.departing &&
        !rotationInFlight.has(row.id)
      ) {
        const limitKey = `${limit.since ?? ""}:${row.accountBindingVersion ?? 0}`;
        if (handledCorroboratedLimits.get(row.id) !== limitKey) {
          const fullSession = loadedSession ?? (() => {
            try { return manager.meta(row.id).session; } catch { return undefined; }
          })();
          if (!fullSession || fullSession.team || fullSession.departing) continue;
          rememberBounded(handledCorroboratedLimits, row.id, limitKey, 256);
          rotationInFlight.add(row.id);
          void threads
            .handleCorroboratedLimit({ ...fullSession, ...(row.nativeSession ? { nativeSession: row.nativeSession } : {}) }, limit, threadHooks)
            .then(receipt => {
              if (receipt) waveP0.notifyQuotasUpdated();
            })
            .catch(() => {
              if (handledCorroboratedLimits.get(row.id) === limitKey) handledCorroboratedLimits.delete(row.id);
            })
            .finally(() => { rotationInFlight.delete(row.id); });
        }
      }
    }
  });

  const ensureThreadBySessionOrThreadId = async (targetId: string) => {
    const mappedThreadId = threads.threadIdForSession(targetId);
    const existingThread = threads.getThread(mappedThreadId);
    if (existingThread) {
      try {
        const activeSession = manager.meta(existingThread.activeSessionId).session;
        const activeState = await manager.state(existingThread.activeSessionId);
        syncSessionTurns(activeSession, activeState.nativeSession);
      } catch {}
      return threads.getThread(existingThread.id) ?? existingThread;
    }
    const session = manager.meta(targetId).session;
    if (session.team) throw new ContentError("Team sessions do not expose solo threads", 409);
    const state = await manager.state(targetId);
    syncSessionTurns(session, state.nativeSession);
    return threads.ensureThreadForSession({ ...session, ...(state.nativeSession ? { nativeSession: state.nativeSession } : {}) });
  };

  return {
    uptime, threads, followUps, soloSprites, moveService, threadHooks, moveWorktreesRoot, safetyStateFor,
    triggerFollowUpDrain, ensureThreadBySessionOrThreadId, syncSessionTurns,
    useTurnLifecycle(hooks: WaveP1TurnLifecycleHooks) { turnLifecycle = hooks; },
    runCapturedInitialCreate, prepareDirectInput, runCapturedDirectInput,
    uptimeView() {
      try { return uptime.view(config.environment); }
      catch {
        return { alwaysOn: config.environment === "cloud", uptimeRatio24h: 0, observedHours24h: 0, activeHours24h: 0, updatedAt: new Date().toISOString() };
      }
    },
    recordDirectInput(sessionId: string, requestId: string, text: string) {
      try {
        const session = manager.meta(sessionId).session;
        if (!session.team) threads.recordTurn(session, { id: `input:${requestId}`, requestId, role: "user", text });
      } catch {}
    },
    purgeDeletedSession(sessionId: string) {
      turnCursors.delete(sessionId);
      lastTurnObserved.delete(sessionId);
      handledCorroboratedLimits.delete(sessionId);
      const threadId = threads.threadIdForSession(sessionId);
      try { followUps.purgeSession(threadId, sessionId); } catch {}
      try { threads.purgeSession(sessionId); } catch {}
    },
    decorateSession<T extends { id: string; threadId?: string; team?: unknown; executionLocation?: ExecutionLocation; execution?: WorkerState["execution"] }>(row: T): T {
      let resolvedThreadId = row.threadId;
      if (!row.team && !resolvedThreadId) {
        try { resolvedThreadId = threads.threadIdForSession(row.id); } catch { resolvedThreadId = row.id; }
      }
      const withThread = row.team ? row : { ...row, threadId: resolvedThreadId };
      if (!soloSprites) return withThread;
      const sprite = soloSprites.getRecord(row.id);
      if (!sprite) return withThread;
      return {
        ...withThread,
        executionLocation: "sprite",
        spriteName: sprite.spriteName,
        ...(sprite.previewUrl ? { spritePreviewUrl: sprite.previewUrl } : {}),
        execution: soloSprites.toExecutionState(sprite),
      };
    },
    meExtras() {
      return {
        ...(soloSprites && spritesConfig
          ? {
              soloSprites: {
                enabled: true,
                monthlyBudgetCapUsd: Math.min(300, spritesConfig.monthlyBudgetCapUsd),
                maxConcurrentSprites: Math.min(32, spritesConfig.maxConcurrentSprites),
                previewPort: spritesConfig.previewPort,
              },
            }
          : {}),
      };
    },
    close() {
      clearInterval(uptimeTimer);
      unobserve();
      soloSprites?.close();
    },
  };
}

export type WaveP1Runtime = ReturnType<typeof createWaveP1Runtime>;

export function registerWaveP1Routes(
  app: express.Express,
  deps: {
    config: Config;
    manager: Manager;
    waveP1: WaveP1Runtime;
    startInProject: <T>(projectId: string, start: () => Promise<T>, routineStart?: boolean) => Promise<T>;
    assertNoHandoff: (projectId: string) => void;
    requireRole: (roles: Role[]) => express.RequestHandler;
  },
) {
  const { config, manager, waveP1, startInProject, assertNoHandoff, requireRole } = deps;

  const respondWaveP1Error = (error: unknown, res: express.Response, next: express.NextFunction) => {
    if (error instanceof ProviderAccountError) {
      return void res.status(error.status).json({ code: error.code, error: error.message });
    }
    if (error instanceof TeamError) {
      return void res.status(error.status).json({ code: error.code, error: error.message });
    }
    if (error instanceof ContentError) {
      const code = error.message === "turn-in-progress" || error.message === "departing" ? error.message : undefined;
      return void res.status(error.status).json({ ...(code ? { code } : {}), error: error.message });
    }
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return void res.status(404).json({ code: "not-found", error: "Thread or session not found" });
    }
    return next(error);
  };

  app.get("/api/threads", async (_req, res, next) => {
    try {
      const listed = await manager.list();
      for (const row of listed) {
        if (row.team) continue;
        try {
          const full = manager.meta(row.id).session;
          if (!waveP1.threads.hasIndexedThread(row.id)) {
            waveP1.syncSessionTurns(full, row.nativeSession);
          } else {
            waveP1.threads.ensureThreadForSession({ ...full, ...(row.nativeSession ? { nativeSession: row.nativeSession } : {}) });
          }
        } catch {}
      }
      res.json({ threads: waveP1.threads.listThreads() });
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  });

  app.post("/api/threads", requireRole(["owner"]), async (req, res, next) => {
    try {
      const parsed = createSchema.parse(req.body);
      assertNoHandoff(parsed.projectId);
      if (parsed.backend === "cmux") {
        return void res.status(400).json({ code: "invalid-create", error: "Threads require the native Infinite runtime" });
      }
      if (parsed.workspace && (!res.locals.bearer || runtimeSecurity(config.deployment).tenancy !== "single-tenant")) {
        return void res.status(403).json({ error: "Laptop execution requires an owner device key and a single-tenant host" });
      }
      const { backend: _backend, ...nativeRequest } = parsed;
      const created = await startInProject(nativeRequest.projectId, () => waveP1.runCapturedInitialCreate(nativeRequest, () => manager.create(nativeRequest, "owner")));
      const thread = waveP1.threads.ensureThreadForSession(created);
      res.status(201).json({ thread, session: withoutCodeMode(waveP1.decorateSession(created)) });
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  });

  const threadPolicyUpdateSchema = z.object({
    autoRotateEnabled: z.boolean().optional(),
    objectiveHeader: z.object({
      objective: z.string().trim().min(1).max(4_000),
      acceptedConstraints: z.array(z.string().trim().min(1).max(1_000)).max(32),
      activeFiles: z.array(z.string().trim().min(1).max(1_024)).max(64).optional(),
      currentBranch: z.string().trim().min(1).max(256).optional(),
    }).strict().optional(),
  }).strict().refine(body => body.autoRotateEnabled !== undefined || body.objectiveHeader !== undefined, {
    message: "Provide autoRotateEnabled or objectiveHeader",
  });

  app.get("/api/threads/:id", async (req, res, next) => {
    try {
      const rawId = uuidSchema.parse(req.params.id);
      const thread = await waveP1.ensureThreadBySessionOrThreadId(rawId);
      res.json(thread);
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  });

  const handleThreadPolicyUpdate: express.RequestHandler = async (req, res, next) => {
    try {
      const rawId = uuidSchema.parse(req.params.id);
      const body = threadPolicyUpdateSchema.parse(req.body);
      const thread = await waveP1.ensureThreadBySessionOrThreadId(rawId);
      if (body.autoRotateEnabled !== undefined) waveP1.threads.setAutoRotateEnabled(thread.id, body.autoRotateEnabled);
      if (body.objectiveHeader !== undefined) waveP1.threads.setObjectiveHeader(thread.id, body.objectiveHeader);
      res.json(waveP1.threads.getThread(thread.id) ?? thread);
    } catch (error) { respondWaveP1Error(error, res, next); }
  };

  app.put("/api/threads/:id", requireRole(["owner"]), handleThreadPolicyUpdate);
  app.patch("/api/threads/:id", requireRole(["owner"]), handleThreadPolicyUpdate);

  app.get("/api/threads/:id/history", async (req, res, next) => {
    try {
      const rawId = uuidSchema.parse(req.params.id);
      const thread = await waveP1.ensureThreadBySessionOrThreadId(rawId);
      const beforeTurnIndex = req.query.beforeTurnIndex === undefined ? undefined : z.coerce.number().int().min(0).parse(req.query.beforeTurnIndex);
      const limit = req.query.limit === undefined ? 50 : z.coerce.number().int().min(1).max(100).parse(req.query.limit);
      const page = waveP1.threads.readHistory(thread.id, { beforeTurnIndex, limit });
      if (!page) return void res.status(404).json({ error: "Thread not found" });
      res.json(page);
    } catch (error) { respondWaveP1Error(error, res, next); }
  });

  app.post("/api/threads/:id/input", requireRole(["owner", "controller"]), async (req, res, next) => {
    try {
      const rawId = uuidSchema.parse(req.params.id);
      const body = inputSchema.parse(req.body);
      const thread = await waveP1.ensureThreadBySessionOrThreadId(rawId);
      if (thread.departing) return void res.status(409).json({ code: "departing", error: "This thread has moved to another location." });
      const receipt = await waveP1.runCapturedDirectInput(thread.activeSessionId, body.requestId, body.text, body.submit !== false, () => manager.deliverThreadInput(thread.activeSessionId, body.requestId, body.text, body.submit));
      res.json(receipt);
    } catch (error) { respondWaveP1Error(error, res, next); }
  });

  app.post("/api/threads/:id/switch", requireRole(["owner"]), async (req, res, next) => {
    try {
      const rawId = uuidSchema.parse(req.params.id);
      const body = threadSwitchRequestSchema.parse(req.body);
      const thread = await waveP1.ensureThreadBySessionOrThreadId(rawId);
      res.json(await waveP1.threads.switchThread(thread.id, body, waveP1.threadHooks));
    } catch (error) { respondWaveP1Error(error, res, next); }
  });

  const handleFollowUpsList = async (targetId: string, res: express.Response, next: express.NextFunction) => {
    try {
      const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
      const state = await manager.state(thread.activeSessionId);
      const session = manager.meta(thread.activeSessionId).session;
      res.json(waveP1.followUps.list(thread.id, thread.activeSessionId, waveP1.safetyStateFor(thread.projectId, state.attention.state, Boolean(session.departing || thread.departing))));
    } catch (error) { respondWaveP1Error(error, res, next); }
  };

  const handleFollowUpsCreate = async (targetId: string, req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const body = followUpCreateSchema.parse(req.body);
      const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
      waveP1.followUps.enqueue(thread.id, thread.activeSessionId, body);
      await waveP1.triggerFollowUpDrain(thread.activeSessionId);
      const state = await manager.state(thread.activeSessionId);
      const session = manager.meta(thread.activeSessionId).session;
      const safety = waveP1.safetyStateFor(thread.projectId, state.attention.state, Boolean(session.departing || thread.departing));
      res.status(201).json(waveP1.followUps.list(thread.id, thread.activeSessionId, safety));
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  };

  const handleFollowUpsUpdate = async (targetId: string, itemId: string, req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const body = followUpPatchSchema.parse(req.body);
      const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
      waveP1.followUps.update(thread.id, itemId, body);
      await waveP1.triggerFollowUpDrain(thread.activeSessionId);
      const state = await manager.state(thread.activeSessionId);
      const session = manager.meta(thread.activeSessionId).session;
      const safety = waveP1.safetyStateFor(thread.projectId, state.attention.state, Boolean(session.departing || thread.departing));
      res.json(waveP1.followUps.list(thread.id, thread.activeSessionId, safety));
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  };

  const handleFollowUpsDelete = async (targetId: string, itemId: string, res: express.Response, next: express.NextFunction) => {
    try {
      const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
      waveP1.followUps.remove(thread.id, itemId);
      const state = await manager.state(thread.activeSessionId);
      const session = manager.meta(thread.activeSessionId).session;
      const safety = waveP1.safetyStateFor(thread.projectId, state.attention.state, Boolean(session.departing || thread.departing));
      res.json(waveP1.followUps.list(thread.id, thread.activeSessionId, safety));
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  };

  for (const prefix of ["/api/sessions/:id/followups", "/api/threads/:id/followups"] as const) {
    app.get(prefix, (req, res, next) => void handleFollowUpsList(uuidSchema.parse(req.params.id), res, next));
    app.post(prefix, requireRole(["owner", "controller"]), (req, res, next) =>
      void handleFollowUpsCreate(uuidSchema.parse(req.params.id), req, res, next),
    );
    app.put(`${prefix}/:itemId`, requireRole(["owner", "controller"]), (req, res, next) =>
      void handleFollowUpsUpdate(uuidSchema.parse(req.params.id), uuidSchema.parse(req.params.itemId), req, res, next),
    );
    app.patch(`${prefix}/:itemId`, requireRole(["owner", "controller"]), (req, res, next) =>
      void handleFollowUpsUpdate(uuidSchema.parse(req.params.id), uuidSchema.parse(req.params.itemId), req, res, next),
    );
    app.delete(`${prefix}/:itemId`, requireRole(["owner", "controller"]), (req, res, next) =>
      void handleFollowUpsDelete(uuidSchema.parse(req.params.id), uuidSchema.parse(req.params.itemId), res, next),
    );
  }

  const handleMove = async (targetId: string, req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      const body = moveRequestBodySchema.parse(req.body ?? {});
      if (body.phase === "accept") {
        const incoming = threadMovePackageSchema.parse(body.package);
        if (incoming.targetLocation === "laptop") {
          return void res.status(409).json({
            code: "laptop-executor-required",
            error: "Moving to a laptop requires preparing the move and accepting it from the paired laptop CLI.",
          });
        }
        const project = config.projects.find(item => item.id === incoming.projectId);
        if (!project) throw new ContentError("Unknown destination project", 404);
        assertNoHandoff(project.id);
        const projectMoveRoot = join(waveP1.moveWorktreesRoot, project.id);
        mkdirSync(projectMoveRoot, { recursive: true, mode: 0o700 });
        const receipt = await waveP1.moveService.acceptIncomingMove(incoming, {
          destRepoDir: realpathSync(project.path),
          worktreesRootDir: projectMoveRoot,
          preferDetachedWorktree: body.preferDetachedWorktree ?? true,
        });
        return void res.json(receipt);
      }

      const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
      const project = config.projects.find(item => item.id === thread.projectId);
      if (!project) throw new ContentError("Unknown project", 404);

      if (body.phase === "prepare") {
        const pkg = await waveP1.moveService.prepareOutgoingMove({
          threadId: thread.id,
          transferId: body.requestId,
          ...(body.targetMachineId ? { targetMachineId: body.targetMachineId } : {}),
          targetLocation: body.targetLocation,
          ...(body.resumePrompt ? { resumePrompt: body.resumePrompt } : {}),
          ...(body.gitPayload ? { gitPayload: body.gitPayload } : {}),
          ...(body.casBlobs ? { casBlobs: body.casBlobs } : {}),
        });
        return void res.json(pkg);
      }

      if (body.targetLocation === "laptop") {
        return void res.status(409).json({
          code: "laptop-executor-required",
          error: "Moving to a laptop requires preparing the move and accepting it from the paired laptop CLI.",
        });
      }
      assertNoHandoff(project.id);
      const pkg = await waveP1.moveService.prepareOutgoingMove({
        threadId: thread.id,
        transferId: body.requestId,
        ...(body.targetMachineId ? { targetMachineId: body.targetMachineId } : {}),
        targetLocation: body.targetLocation,
        ...(body.resumePrompt ? { resumePrompt: body.resumePrompt } : {}),
        ...(body.gitPayload ? { gitPayload: body.gitPayload } : {}),
        ...(body.casBlobs ? { casBlobs: body.casBlobs } : {}),
      });

      const projectMoveRoot = join(waveP1.moveWorktreesRoot, project.id);
      mkdirSync(projectMoveRoot, { recursive: true, mode: 0o700 });
      const receipt = await waveP1.moveService.acceptIncomingMove(pkg, {
        destRepoDir: realpathSync(project.path),
        worktreesRootDir: projectMoveRoot,
        preferDetachedWorktree: body.preferDetachedWorktree ?? true,
      });
      if (receipt.completed) {
        await manager.stopSessionForSwitch(pkg.sourceSessionId, deterministicUuid("move-stop", pkg.transferKey)).catch(() => {});
      }
      res.json(receipt);
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  };

  app.post("/api/sessions/:id/move", requireRole(["owner"]), (req, res, next) =>
    void handleMove(uuidSchema.parse(req.params.id), req, res, next),
  );
  app.post("/api/threads/:id/move", requireRole(["owner"]), (req, res, next) =>
    void handleMove(uuidSchema.parse(req.params.id), req, res, next),
  );

  const disabledSpritesBudget = {
    monthlyCapUsd: 300, currentMonthSpendUsd: 0, remainingBudgetUsd: 300, maxConcurrentActive: 32,
    activeSprites: 0, sleepingSprites: 0, heldRequests: 0, admissionAllowed: false,
    holdReason: "Solo Sprites are not enabled on this host",
  };

  app.get("/api/solo-sprites", async (_req, res, next) => {
    try {
      if (!waveP1.soloSprites) return void res.json({ sprites: [], budget: disabledSpritesBudget });
      res.json({ sprites: waveP1.soloSprites.listRecords(), budget: await waveP1.soloSprites.getBudgetStatus() });
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  });

  app.get("/api/solo-sprites/status", async (_req, res, next) => {
    try {
      if (!waveP1.soloSprites) return void res.json(disabledSpritesBudget);
      res.json(await waveP1.soloSprites.getBudgetStatus());
    } catch (error) {
      respondWaveP1Error(error, res, next);
    }
  });

  for (const action of ["sleep", "wake"] as const) {
    app.post(`/api/solo-sprites/:id/${action}`, requireRole(["owner"]), async (req, res, next) => {
      try {
        if (!waveP1.soloSprites) {
          return void res.status(409).json({ code: "sprites-disabled", error: "Solo Sprites are not enabled on this host" });
        }
        const rawId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i).parse(req.params.id);
        const found = waveP1.soloSprites.getRecord(rawId) ?? waveP1.soloSprites.getRecordBySpriteName(rawId);
        if (!found) return void res.status(404).json({ error: "Solo Sprite not found" });
        const updated = action === "sleep"
          ? await waveP1.soloSprites.sleepSprite(found.sessionId)
          : await waveP1.soloSprites.wakeSprite(found.sessionId);
        if (action === "wake" && updated.state === "held") {
          return void res.status(409).json({ code: "sprites-budget-held", error: updated.holdReason ?? "Solo Sprite wake held by budget gate", sprite: updated });
        }
        res.json(updated);
      } catch (error) {
        respondWaveP1Error(error, res, next);
      }
    });
  }
}
