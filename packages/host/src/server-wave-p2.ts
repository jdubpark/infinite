import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type express from "express";
import { z } from "zod";
import type { GoalService } from "./goals.js";
import type { Manager } from "./manager.js";
import type { PrComment } from "./pr-watch.js";
import { PrWatchService, type FetchPrComments } from "./pr-watch.js";
import { ProviderAccountError } from "./provider-accounts.js";
import { ContentError } from "./session-content.js";
import type { WaveP1Runtime } from "./server-wave-p1.js";
import { SideChatService, type SideChatResponder } from "./side-chats.js";
import type { SignalService } from "./signals/service.js";
import { isAllowedSpritePreviewUrl } from "./solo-sprites/solo-sprite-types.js";
import { TeamError } from "./team-workspace.js";
import type { TeamService } from "./teams.js";
import { TurnCheckpointService } from "./turn-checkpoints.js";
import type { Config, Provider, Role } from "./types.js";
import {
  prWatchRegisterSchema,
  sideChatAskRequestSchema,
  sideChatPromoteRequestSchema,
  threadRewindRequestSchema,
  type SwarmMilestoneFrame,
} from "./wave-p2-types.js";

const execFileAsync = promisify(execFile);
const uuidSchema = z.uuid();
const watchIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);

const checkpointCaptureBodySchema = z.object({
  requestId: z.string().min(1).max(120).optional(),
  turnIndex: z.number().int().min(0).max(100_000),
  phase: z.enum(["baseline", "post"]).default("baseline"),
  externalHeadCommits: z.array(z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i)).max(64).optional(),
}).strict();

const confirmPrePushBodySchema = z.object({
  confirmed: z.boolean().default(true),
}).strict();

async function resolveCheckoutRoot(dir: string): Promise<string> {
  const realDir = realpathSync(dir);
  try {
    const out = await execFileAsync("git", ["-C", realDir, "rev-parse", "--show-toplevel"], { timeout: 5_000 });
    const top = out.stdout.trim();
    if (top) return realpathSync(top);
  } catch {}
  return realDir;
}

const defaultGhFetchPrComments: FetchPrComments = async ({ repoSlug, prNumber, since }) => {
  const query = since ? `?per_page=50&since=${encodeURIComponent(since)}` : "?per_page=50";
  const endpoints = [
    `repos/${repoSlug}/issues/${prNumber}/comments${query}`,
    `repos/${repoSlug}/pulls/${prNumber}/comments${query}`,
  ];
  const collected = new Map<string, PrComment>();
  for (const endpoint of endpoints) {
    const out = await execFileAsync("gh", ["api", "-H", "Accept: application/vnd.github+json", endpoint], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed: unknown = JSON.parse(out.stdout || "[]");
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      const rawId = obj.node_id ?? obj.id;
      const body = typeof obj.body === "string" ? obj.body.trim() : "";
      if ((typeof rawId !== "string" && typeof rawId !== "number") || !body) continue;
      const id = String(rawId);
      const userObj = obj.user && typeof obj.user === "object" ? (obj.user as Record<string, unknown>) : undefined;
      const author = typeof userObj?.login === "string" ? userObj.login : undefined;
      const commit = typeof obj.commit_id === "string" ? obj.commit_id : undefined;
      const createdAt = typeof obj.created_at === "string" ? obj.created_at : undefined;
      collected.set(id, {
        id,
        body,
        ...(author ? { author } : {}),
        ...(commit ? { commit } : {}),
        ...(createdAt ? { createdAt } : {}),
      });
    }
  }
  return [...collected.values()].sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id));
};

function extractRelativePathCandidates(question: string): string[] {
  const matches = question.match(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|[A-Za-z0-9_-]+\.(?:ts|tsx|js|mjs|json|md|swift|css)/g) ?? [];
  return [...new Set(matches)].slice(0, 3);
}

async function defaultReadOnlySideResponder(ctx: {
  cwd: string;
  question: string;
  provider: string;
  model?: string;
}): Promise<string> {
  let shortHead = "unknown";
  let branch = "detached";
  let statusSummary = "clean";
  try {
    const headOut = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: ctx.cwd, timeout: 5_000 });
    shortHead = headOut.stdout.trim() || shortHead;
  } catch {}
  try {
    const branchOut = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: ctx.cwd, timeout: 5_000 });
    branch = branchOut.stdout.trim() || branch;
  } catch {}
  try {
    const statusOut = await execFileAsync("git", ["status", "--short"], { cwd: ctx.cwd, timeout: 5_000 });
    const lines = statusOut.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    statusSummary = lines.length ? `${lines.length} modified/untracked path(s)` : "clean snapshot";
  } catch {}

  const rootReal = (() => {
    try { return realpathSync(ctx.cwd); } catch { return resolve(ctx.cwd); }
  })();
  const excerpts: string[] = [];
  for (const relCandidate of extractRelativePathCandidates(ctx.question)) {
    if (isAbsolute(relCandidate) || relCandidate.includes("..")) continue;
    const candidatePath = resolve(rootReal, relCandidate);
    const rel = relative(rootReal, candidatePath);
    if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) continue;
    try {
      if (!existsSync(candidatePath)) continue;
      const st = lstatSync(candidatePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) continue;
      const realTarget = realpathSync(candidatePath);
      if (!realTarget.startsWith(rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`)) continue;
      const snippet = readFileSync(realTarget, "utf8").slice(0, 1200).trim();
      if (snippet) excerpts.push(`File ${rel}:\n${snippet}`);
    } catch {}
  }

  const header = `[Read-only /side · ${ctx.provider}${ctx.model ? `/${ctx.model}` : ""} · HEAD ${shortHead} (${branch}, ${statusSummary})]`;
  if (excerpts.length > 0) {
    return `${header}\nQuestion: ${ctx.question.trim()}\n\n${excerpts.join("\n\n")}`;
  }
  return `${header}\nQuestion: ${ctx.question.trim()}\nVerified read-only snapshot workspace with zero file, checkpoint, or objective mutations.`;
}

function createConfigBackedSideResponder(config: Config): SideChatResponder {
  return async ctx => {
    const provider = ctx.provider as Provider;
    const profile = provider !== "demo" ? config.agents[provider] : undefined;
    const isDemoCommand = Boolean(profile?.args?.some(arg => arg.includes("demo.ts")));
    if (profile && !isDemoCommand) {
      const historyLines = ctx.history.slice(-6).map(turn => `${turn.role === "user" ? "Question" : "Answer"}: ${turn.text}`);
      const fullPrompt = [
        "Answer this ephemeral read-only side question about the current repository snapshot.",
        "Do not edit, write, stage, or commit any files.",
        ...(historyLines.length ? ["Recent side context:", ...historyLines] : []),
        `Question: ${ctx.question.trim()}`,
      ].join("\n\n");
      try {
        if (provider === "claude") {
          const modelArgs = ctx.model ? ["--model", ctx.model] : [];
          const out = await execFileAsync(
            profile.command,
            [...(profile.args ?? []), "-p", "--tools", "Read,Grep,Glob", ...modelArgs, fullPrompt],
            { cwd: ctx.cwd, timeout: 45_000, maxBuffer: 2 * 1024 * 1024 },
          );
          const answer = out.stdout.trim();
          if (answer) return answer;
        } else if (provider === "codex") {
          const modelArgs = ctx.model ? ["--model", ctx.model] : [];
          const out = await execFileAsync(
            profile.command,
            ["exec", "--sandbox", "read-only", "--skip-git-repo-check", ...modelArgs, fullPrompt],
            { cwd: ctx.cwd, timeout: 45_000, maxBuffer: 2 * 1024 * 1024 },
          );
          const answer = out.stdout.trim();
          if (answer) return answer;
        }
      } catch {}
    }
    return defaultReadOnlySideResponder(ctx);
  };
}

export function createWaveP2Runtime(input: {
  config: Config;
  key: Buffer;
  manager: Manager;
  waveP1: WaveP1Runtime;
  signals: SignalService;
  teams: TeamService;
  goals: GoalService;
  isProjectBusy: (projectId: string) => Promise<boolean>;
  sideResponder?: SideChatResponder;
  prWatchFetcher?: FetchPrComments;
}) {
  const { config, key, manager, waveP1, signals, teams, goals, isProjectBusy } = input;
  const checkpoints = new TurnCheckpointService(config.stateDir, key);
  const sideChats = new SideChatService(config.stateDir, key, {
    commandPrefix: config.teams?.commandPrefix,
  });
  const prWatch = new PrWatchService({
    stateDir: config.stateDir,
    key,
    signals,
    fetchComments: input.prWatchFetcher ?? defaultGhFetchPrComments,
  });
  teams.usePrePushGuard((projectId, branch) => {
    prWatch.assertBranchPushAllowed(projectId, branch);
  });

  const buildSwarmTimeline = async () => {
    const rawFrames: Omit<SwarmMilestoneFrame, "seq">[] = [];
    const screenshots: {
      id: string;
      swarmId: string;
      unitId?: string;
      sessionId?: string;
      label: string;
      url: string;
      at: string;
      kind: "sprite-preview" | "check-capture";
    }[] = [];

    const staleCheckReceiptIds = new Set<string>();
    for (const threadId of checkpoints.listThreadIds()) {
      try {
        for (const staleId of checkpoints.list(threadId).staleCheckReceiptIds) {
          staleCheckReceiptIds.add(staleId);
        }
      } catch {}
    }

    for (const run of teams.list()) {
      const swarmId = run.missionId ?? run.id;
      rawFrames.push({
        id: `team-brief:${run.id}`,
        at: run.createdAt,
        kind: "brief-posted",
        authority: "owner",
        swarmId,
        unitId: run.id,
        summary: `Brief posted · ${run.title}`,
      });
      for (const idx of run.checks.keys()) {
        const chk = run.checks[idx]!;
        if (chk.status === "passed" || chk.status === "failed" || chk.status === "interrupted") {
          const checkFrameId = `team-check:${run.id}:${chk.revision}:${idx}`;
          if (staleCheckReceiptIds.has(checkFrameId)) continue;
          rawFrames.push({
            id: checkFrameId,
            at: run.updatedAt,
            kind: "check-receipt",
            authority: "host-receipt",
            swarmId,
            unitId: run.id,
            summary: `[host receipt] Check ${chk.status} (r${chk.revision}) · ${run.title}`,
          });
        }
      }
      if (run.review) {
        rawFrames.push({
          id: `team-verdict:${run.id}:${run.review.revision}`,
          at: run.updatedAt,
          kind: "verdict",
          authority: "agent-claim",
          swarmId,
          unitId: run.id,
          summary: `Review r${run.review.revision} (${run.review.verdict}) · ${run.title}`,
        });
      }
    }

    for (const thread of waveP1.threads.listThreads()) {
      for (const receipt of thread.receipts) {
        if (receipt.kind === "account-rotated") {
          rawFrames.push({
            id: `rot:${receipt.id}`,
            at: receipt.at,
            kind: "account-rotated",
            authority: "host-receipt",
            swarmId: "solo",
            ...(receipt.to?.sessionId ? { sessionId: receipt.to.sessionId } : {}),
            summary: receipt.summary,
          });
        }
      }
    }

    if (waveP1.soloSprites) {
      for (const sprite of waveP1.soloSprites.listRecords()) {
        const previewUrl = isAllowedSpritePreviewUrl(sprite.previewUrl, config.soloSprites?.apiBaseUrl) ? sprite.previewUrl : undefined;
        rawFrames.push({
          id: `sprite-fork:${sprite.spriteName}`,
          at: sprite.createdAt,
          kind: "sprite-forked",
          authority: "host-receipt",
          swarmId: "solo",
          sessionId: sprite.sessionId,
          summary: `[host receipt] Sprite forked · ${sprite.spriteName}`,
          ...(previewUrl ? { previewUrl } : {}),
        });
        if (sprite.state === "warm" || sprite.state === "cold") {
          rawFrames.push({
            id: `sprite-sleep:${sprite.spriteName}:${sprite.updatedAt}`,
            at: sprite.updatedAt,
            kind: "sprite-slept",
            authority: "host-receipt",
            swarmId: "solo",
            sessionId: sprite.sessionId,
            summary: `[host receipt] Sprite ${sprite.state} ($0/hr) · ${sprite.spriteName}`,
          });
        }
        if (previewUrl) {
          screenshots.push({
            id: `preview:${sprite.spriteName}`,
            swarmId: "solo",
            sessionId: sprite.sessionId,
            label: `${sprite.spriteName} :${sprite.previewPort}`,
            url: previewUrl,
            at: sprite.updatedAt,
            kind: "sprite-preview",
          });
        }
      }
    }

    const listed = await manager.list().catch(() => []);
    for (const row of listed) {
      if (row.attention?.state === "needs-you" && row.attention.since) {
        rawFrames.push({
          id: `prompt:${row.id}:${row.attention.since}`,
          at: row.attention.since,
          kind: "prompt-opened",
          authority: "host-receipt",
          swarmId: row.managedBy?.missionId ?? row.team?.runId ?? "solo",
          ...(row.team?.runId ? { unitId: row.team.runId, memberId: row.team.memberId } : {}),
          sessionId: row.id,
          summary: `Prompt awaiting owner · ${row.title}`,
        });
      }
    }

    const frames: SwarmMilestoneFrame[] = rawFrames
      .filter(item => Number.isFinite(Date.parse(item.at)))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
      .slice(-300)
      .map((item, idx) => ({ ...item, seq: idx }));

    return { frames, screenshots };
  };

  return {
    checkpoints,
    sideChats,
    prWatch,
    sideResponder: input.sideResponder ?? createConfigBackedSideResponder(config),
    isProjectBusy,
    teams,
    goals,
    buildSwarmTimeline,
    start() {
      prWatch.start();
    },
    purgeDeletedSession(sessionId: string) {
      const threadId = waveP1.threads.threadIdForSession(sessionId);
      void sideChats.removeWorktree(threadId).catch(() => {});
    },
    close() {
      void prWatch.close().catch(() => {});
    },
  };
}

export type WaveP2Runtime = ReturnType<typeof createWaveP2Runtime>;

export function registerWaveP2Routes(
  app: express.Express,
  deps: {
    config: Config;
    manager: Manager;
    waveP1: WaveP1Runtime;
    waveP2: WaveP2Runtime;
    requireRole: (roles: Role[]) => express.RequestHandler;
  },
) {
  const { config, manager, waveP1, waveP2, requireRole } = deps;

  const respondWaveP2Error = (error: unknown, res: express.Response, next: express.NextFunction) => {
    if (error instanceof ProviderAccountError) {
      return void res.status(error.status).json({ code: error.code, error: error.message });
    }
    if (error instanceof TeamError) {
      return void res.status(error.status).json({ code: error.code, error: error.message });
    }
    if (error instanceof ContentError) {
      return void res.status(error.status).json({ error: error.message });
    }
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return void res.status(404).json({ code: "not-found", error: "Thread or checkpoint not found" });
    }
    return next(error);
  };

  for (const prefix of ["/api/threads/:id", "/api/sessions/:id"] as const) {
    app.get(`${prefix}/checkpoints`, async (req, res, next) => {
      try {
        const targetId = uuidSchema.parse(req.params.id);
        const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
        res.json(waveP2.checkpoints.list(thread.id));
      } catch (error) {
        respondWaveP2Error(error, res, next);
      }
    });

    app.post(`${prefix}/checkpoints/capture`, requireRole(["owner", "controller"]), async (req, res, next) => {
      try {
        const targetId = uuidSchema.parse(req.params.id);
        const body = checkpointCaptureBodySchema.parse(req.body ?? {});
        const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
        const session = manager.meta(thread.activeSessionId).session;
        const record = body.phase === "baseline"
          ? await waveP2.checkpoints.captureBaseline({
              threadId: thread.id,
              sessionId: session.id,
              projectId: thread.projectId,
              cwd: session.cwd,
              turnIndex: body.turnIndex,
            })
          : await waveP2.checkpoints.capturePostTurn({
              threadId: thread.id,
              sessionId: session.id,
              turnIndex: body.turnIndex,
              cwd: session.cwd,
              ...(body.externalHeadCommits ? { externalHeadCommits: body.externalHeadCommits } : {}),
            });
        res.status(201).json(record);
      } catch (error) {
        respondWaveP2Error(error, res, next);
      }
    });

    app.get(`${prefix}/checkpoints/:turnIndex/diff`, async (req, res, next) => {
      try {
        const targetId = uuidSchema.parse(req.params.id);
        const turnIndex = z.coerce.number().int().min(0).max(100_000).parse(req.params.turnIndex);
        const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
        const diff = await waveP2.checkpoints.diffTurn(thread.id, turnIndex);
        res.json(diff);
      } catch (error) {
        respondWaveP2Error(error, res, next);
      }
    });

    app.post(`${prefix}/rewind`, requireRole(["owner"]), async (req, res, next) => {
      try {
        const targetId = uuidSchema.parse(req.params.id);
        const body = threadRewindRequestSchema.parse(req.body);
        const initialThread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
        let wasRunningBeforeRollback = false;

        const receipt = await waveP2.checkpoints.rewind(initialThread.id, body, {
          sessionId: initialThread.activeSessionId,
          canRollbackConversation: async (tId, turnIndex) => {
            const latestThread = await waveP1.ensureThreadBySessionOrThreadId(tId);
            const liveSession = manager.meta(latestThread.activeSessionId).session;
            const liveState = await manager.state(latestThread.activeSessionId);
            if (latestThread.departing || latestThread.archivedAt || liveSession.departing) return false;
            if (liveState.status === "starting") return false;
            if (
              liveState.status === "running"
              && (
                liveState.attention.state === "working"
                || liveState.attention.state === "needs-you"
                || Boolean(liveState.attention.prompt)
              )
            ) {
              return false;
            }
            wasRunningBeforeRollback = liveState.status === "running";
            const maxTurn = (latestThread.turns.at(-1)?.turnIndex ?? 0) + 1;
            return turnIndex <= maxTurn;
          },
          checkCheckoutIsolation: async ({ tId: _ignore, ...iso }: { threadId: string; sessionId: string; projectId: string; cwd: string } & { tId?: never }) => {
            const latestThread = waveP1.threads.getThread(iso.threadId) ?? initialThread;
            if (waveP2.teams.activeForProject(iso.projectId) || waveP2.goals.activeForProject(iso.projectId)) {
              return { isolated: false, reason: "An active team or goal holds this project checkout." };
            }
            let targetRoot: string;
            try { targetRoot = await resolveCheckoutRoot(iso.cwd); } catch { return { isolated: false, reason: "Target checkout directory is unavailable." }; }
            const rows = await manager.list();
            const threadSessionSet = new Set(latestThread.sessionIds);
            for (const other of rows) {
              if (threadSessionSet.has(other.id)) continue;
              if (other.status !== "running" && other.status !== "starting") continue;
              try {
                const otherRoot = await resolveCheckoutRoot(other.cwd);
                if (otherRoot === targetRoot) {
                  return { isolated: false, reason: `Checkout is shared with active session ${other.id}.` };
                }
              } catch {}
            }
            return { isolated: true };
          },
          rollbackConversation: async (tId, turnIndex) => {
            waveP1.threads.rollbackToTurn(
              tId,
              turnIndex,
              `[host receipt] Rewound thread via Edit from here (${body.mode}) before turn ${turnIndex}.`,
            );
            if (wasRunningBeforeRollback) {
              await waveP1.threads.relaunchAfterRewind(tId, body.requestId, waveP1.threadHooks);
            }
          },
          invalidateAfterTurn: async (tId, turnIndex) => {
            const latestThread = waveP1.threads.getThread(tId) ?? initialThread;
            const targetTurn = initialThread.turns.find(t => t.turnIndex >= turnIndex);
            const cutoffMs = targetTurn ? Date.parse(targetTurn.at) : 0;
            const validCutoff = Number.isFinite(cutoffMs) && cutoffMs > 0;
            const receiptIds = latestThread.receipts
              .filter(r => r.kind !== "thread-created" && r.kind !== "thread-rewound" && (!validCutoff || Date.parse(r.at) >= cutoffMs))
              .map(r => r.id);
            const checkIds = waveP2.teams.list()
              .filter(run => {
                if (run.projectId !== latestThread.projectId) return false;
                if (!validCutoff) return true;
                const updatedMs = Date.parse(run.updatedAt);
                return Number.isFinite(updatedMs) && updatedMs >= cutoffMs;
              })
              .flatMap(run => run.checks.map((chk, idx) => `team-check:${run.id}:${chk.revision}:${idx}`));
            return [...new Set([...receiptIds, ...checkIds])];
          },
        });
        const finalThread = waveP1.threads.getThread(initialThread.id);
        res.json(finalThread ? { ...receipt, sessionId: finalThread.activeSessionId } : receipt);
      } catch (error) {
        respondWaveP2Error(error, res, next);
      }
    });

    app.get(`${prefix}/side`, async (req, res, next) => {
      try {
        const targetId = uuidSchema.parse(req.params.id);
        const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
        res.json({ sideChat: waveP2.sideChats.get(thread.id) });
      } catch (error) {
        respondWaveP2Error(error, res, next);
      }
    });

    app.post(`${prefix}/side`, requireRole(["owner", "controller"]), async (req, res, next) => {
      try {
        const targetId = uuidSchema.parse(req.params.id);
        const body = sideChatAskRequestSchema.parse(req.body);
        const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
        const activeSession = manager.meta(thread.activeSessionId).session;
        const result = await waveP2.sideChats.ask(
          {
            threadId: thread.id,
            sessionId: activeSession.id,
            projectId: thread.projectId,
            cwd: activeSession.cwd,
            request: body,
            defaultProvider: thread.currentSelection.provider,
            ...(thread.currentSelection.model ? { defaultModel: thread.currentSelection.model } : {}),
          },
          waveP2.sideResponder,
        );
        res.status(201).json(result);
      } catch (error) {
        respondWaveP2Error(error, res, next);
      }
    });

    app.post(`${prefix}/side/promote`, requireRole(["owner", "controller"]), async (req, res, next) => {
      try {
        const targetId = uuidSchema.parse(req.params.id);
        const body = sideChatPromoteRequestSchema.parse(req.body);
        const thread = await waveP1.ensureThreadBySessionOrThreadId(targetId);
        const promoted = await waveP2.sideChats.promote(
          { threadId: thread.id, request: body },
          async ctx => {
            const latestThread = waveP1.threads.getThread(thread.id) ?? thread;
            if (latestThread.departing || latestThread.archivedAt) {
              throw new ContentError("Cannot promote side chat into an archived or departing thread.", 409);
            }
            if (ctx.mode === "input") {
              await manager.deliverThreadInput(latestThread.activeSessionId, ctx.requestId, ctx.text, true);
              waveP1.recordDirectInput(latestThread.activeSessionId, ctx.requestId, ctx.text);
              return;
            }
            waveP1.followUps.enqueue(latestThread.id, latestThread.activeSessionId, {
              requestId: ctx.requestId,
              revision: 1,
              text: ctx.text,
              mode: ctx.mode,
            });
            await waveP1.triggerFollowUpDrain(latestThread.activeSessionId);
          },
        );
        res.json(promoted);
      } catch (error) {
        respondWaveP2Error(error, res, next);
      }
    });
  }

  app.get("/api/pr-watch", (req, res, next) => {
    try {
      const projectId = req.query.projectId === undefined
        ? undefined
        : z.string().regex(/^[a-z0-9-]{1,80}$/).parse(req.query.projectId);
      res.json({ watches: waveP2.prWatch.list(projectId) });
    } catch (error) {
      respondWaveP2Error(error, res, next);
    }
  });

  app.post("/api/pr-watch", requireRole(["owner"]), async (req, res, next) => {
    try {
      const body = prWatchRegisterSchema.parse(req.body);
      if (!config.projects.some(project => project.id === body.projectId)) {
        return void res.status(404).json({ error: "Unknown project" });
      }
      const registered = await waveP2.prWatch.register(body);
      res.status(201).json(registered);
    } catch (error) {
      respondWaveP2Error(error, res, next);
    }
  });

  app.post("/api/pr-watch/:id/confirm-pre-push", requireRole(["owner"]), async (req, res, next) => {
    try {
      const watchId = watchIdSchema.parse(req.params.id);
      const body = confirmPrePushBodySchema.parse(req.body ?? {});
      const updated = await waveP2.prWatch.confirmPrePush(watchId, body.confirmed);
      res.json(updated);
    } catch (error) {
      respondWaveP2Error(error, res, next);
    }
  });

  app.delete("/api/pr-watch/:id", requireRole(["owner"]), async (req, res, next) => {
    try {
      const watchId = watchIdSchema.parse(req.params.id);
      const removed = await waveP2.prWatch.remove(watchId);
      if (!removed) return void res.status(404).json({ error: "PR watch registration not found" });
      res.json({ removed: true });
    } catch (error) {
      respondWaveP2Error(error, res, next);
    }
  });

  app.get("/api/swarm/timeline", async (_req, res, next) => {
    try {
      res.json(await waveP2.buildSwarmTimeline());
    } catch (error) {
      respondWaveP2Error(error, res, next);
    }
  });
}
