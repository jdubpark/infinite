import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { initialAttention, type Attention } from "@infinite/attention";
import type { Terminal } from "@xterm/headless";
import { memberEntryEnvelopeSchema, memberEntryId, type MemberEntryEnvelope } from "../evidence/member-entry.js";
import type { TerminalSnapshots } from "../terminal-snapshot.js";
import { terminalSizeFromEvent, type TerminalBarrier } from "../terminal-size.js";
import { isBuiltInProvider, sessionRuntimeSchema, type Bootstrap, type Event, type WorkerState } from "../types.js";
import { readEvents, unseal, type Journal } from "../vault.js";
import { CodexReviewLink } from "./codex-link.js";
import { requireReviewModel } from "./codex-profile.js";
import { startCodexReviewer } from "./codex-runtime.js";
import { viewerArgs, viewerScript } from "./codex-viewer-protocol.js";
import { runnerDirectory } from "./launch-guest.js";
import { SpritePty } from "./member-pty.js";
import { SPRITE_MEMBER_PROVIDERS } from "./member-types.js";
import { SpriteInputs } from "./worker-input.js";
import { DEFAULT_LINK_DEADLINE_MS, WAKE_LINK_DEADLINE_MS, watchSpriteResume } from "./worker-link-watch.js";
import { SpriteWorkerStarts } from "./worker-resume-state.js";
import { SpriteWorkerTelemetry } from "./worker-telemetry.js";

type Saved = WorkerState & { spriteJournalSeq?: number };

function previousStatus({ session, sprite }: Bootstrap, dir: string, journal: Journal) {
  const saved = unseal<Saved>(journal.key, `${session.id}:status`, readFileSync(join(dir, "status.sealed"), "utf8"));
  const runtime = sessionRuntimeSchema.parse(saved.runtime);
  if (!sprite || !session.team || !isBuiltInProvider(session.provider) || !SPRITE_MEMBER_PROVIDERS.some(provider => provider === session.provider) ||
      runtime.transport !== "sprite" || !isDeepStrictEqual(runtime, session.runtime) ||
      runtime.sprite.name !== sprite.name || sprite.dir !== runnerDirectory(session.team.memberId) ||
      !["starting", "running", "recording-error", "unavailable"].includes(saved.status) || saved.exitCode !== undefined || saved.pid !== undefined ||
      saved.spritePid !== undefined && (!Number.isSafeInteger(saved.spritePid) || saved.spritePid <= 0))
    throw new Error("The saved worker does not match this Sprite member");

  const { spriteEpoch: epoch, spriteOutSeq: cursor, spriteJournalSeq: boundary = saved.seq } = saved;
  if ((epoch === undefined) !== (cursor === undefined) ||
      epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch < 1) ||
      cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0) ||
      !Number.isSafeInteger(sprite.epoch) || sprite.epoch < (epoch ?? 0) + 1 || sprite.outFrom !== (cursor ?? 0) ||
      !Number.isSafeInteger(saved.seq) || saved.seq < 0 || saved.seq > journal.seq ||
      saved.seq === 0 && (saved.status !== "starting" || epoch !== undefined) ||
      !Number.isSafeInteger(boundary) || boundary < 0 || boundary > saved.seq)
    throw new Error("The saved Sprite cursors do not match the bootstrap or journal");
  const start = new SpriteWorkerStarts(dir, journal.key, session.id).read();
  if (start?.phase !== "starting" || start.epoch !== sprite.epoch || start.worker?.pid !== process.pid)
    throw new Error("The worker does not own this Sprite resume");
  return { saved, boundary };
}

export async function restoreSprite(config: Bootstrap, dir: string, journal: Journal, terminal: Terminal,
  snapshots: TerminalSnapshots, digest: (data: Event["data"]) => string, tracer: ConformanceTracer = NOOP_TRACER) {
  if (config.sprite?.resume !== true) {
    if (journal.seq !== 0) throw new Error("Refusing to start a second process for an existing session");
    return;
  }
  const { saved, boundary } = previousStatus(config, dir, journal);
  const { session } = config;
  const telemetry = new SpriteWorkerTelemetry(session);
  const channel = { run: 1, epoch: config.sprite.epoch, consumed: new Set<string>(), view: saved.permissionChannel };
  const deferred = new Set<string>();
  const inputs = new SpriteInputs(tracer, session.id, config.sprite.epoch);
  const entries = {
    posts: new Map<string, Extract<MemberEntryEnvelope, { op: "post" }>>(),
    readCalls: 0,
    servedBytes: 0,
  };
  const teamBinding = session.team
    ? { runId: session.team.runId, memberId: session.team.memberId, revision: session.team.revision }
    : undefined;
  let report: { requestId: string; digest: string } | undefined;
  let pendingOutput = "", pendingStart: number | undefined;
  let lastActivity = Date.parse(saved.attention.lastActivityAt);
  let recordedExit = false, recordedRunning = false;
  let written = false;
  async function drain() {
    if (written) await new Promise<void>(resolve => terminal.write("", resolve));
    written = false;
  }
  for (let cursor = 0; cursor < journal.seq;) {
    const page = readEvents(journal.directory, journal.key, journal.sessionId, cursor);
    if (!page.events.length) throw new Error("Missing Sprite journal events");
    for (const event of page.events) {
      const { type, data, seq } = event;
      if (seq !== ++cursor) throw new Error("Sprite journal sequence mismatch");
      telemetry.observe(event);
      lastActivity = Math.max(lastActivity, Date.parse(event.at));
      if (type === "output") {
        if (typeof data.text !== "string") throw new Error("Invalid Sprite terminal output");
        if (seq > boundary) pendingOutput += data.text;
        snapshots.observe(data.text);
        terminal.write(data.text);
        written = true;
      } else if (type === "lifecycle") {
        const size = terminalSizeFromEvent(event);
        if (size && (size.cols !== terminal.cols || size.rows !== terminal.rows)) {
          await drain();
          terminal.resize(size.cols, size.rows);
        }
        if (seq > boundary && typeof data.spritePid === "number") pendingStart = data.spritePid;
        if (data.status === "running") recordedRunning = true;
        if (data.status === "exited") recordedExit = true;
        const permission = data.permissionChannel;
        if (permission && typeof permission === "object" && "event" in permission) {
          if (permission.event === "resumed") channel.run++;
          if ("callId" in permission && typeof permission.callId === "string") {
            if (permission.event === "deferred") deferred.add(permission.callId);
            if (permission.event === "delivered" || permission.event === "retired") {
              deferred.delete(permission.callId);
              channel.consumed.add(permission.callId);
            }
          }
        }
      } else if (type === "team-report" && typeof data.requestId === "string") {
        report = { requestId: data.requestId, digest: typeof data.refusedPlanDigest === "string"
          ? data.refusedPlanDigest : createHash("sha256").update(JSON.stringify(data)).digest("hex") };
      } else if (type === "team-entry") {
        const parsed = memberEntryEnvelopeSchema.safeParse(data);
        if (!teamBinding || !parsed.success || parsed.data.op !== "post"
          || parsed.data.runId !== teamBinding.runId
          || parsed.data.memberId !== teamBinding.memberId
          || parsed.data.revision !== teamBinding.revision
          || memberEntryId(teamBinding, parsed.data.entry) !== parsed.data.requestId) {
          throw new Error("Invalid Sprite entry receipt");
        }
        entries.posts.set(parsed.data.requestId, parsed.data);
      } else if (type === "team-entry-read") {
        if (typeof data.servedBytes !== "number" || !Number.isSafeInteger(data.servedBytes) || data.servedBytes < 0)
          throw new Error("Invalid Sprite entry read");
        entries.readCalls++;
        entries.servedBytes += data.servedBytes;
      } else if (type === "input-intent" || type === "input-result") inputs.restore(event, digest);
    }
    await drain();
  }
  if (deferred.size || saved.permissionChannel?.waiting)
    throw new Error("Cannot restore an outstanding deferred permission from the Sprite journal");
  if (!Number.isFinite(lastActivity)) throw new Error("Invalid Sprite activity timestamp");
  const attention = saved.attention.state === "recording-error" || saved.attention.state === "unavailable"
    ? initialAttention(saved.attention.lastActivityAt, true) : saved.attention;
  const state = {
    status: "running" as const, attention, seq: journal.seq, screen: "", control: null,
    runtime: session.runtime, spritePid: pendingStart ?? saved.spritePid,
    spriteEpoch: config.sprite.epoch, spriteOutSeq: config.sprite.outFrom,
    ...(saved.spriteWatchdog ? { spriteWatchdog: saved.spriteWatchdog } : {}),
    ...(saved.spriteHaltRequested ? { spriteHaltRequested: true as const } : {}),
    capabilities: saved.capabilities, nativeSession: saved.nativeSession, permissionChannel: saved.permissionChannel,
    terminalSize: { cols: terminal.cols, rows: terminal.rows }, outputTailIncomplete: saved.outputTailIncomplete,
  };
  return {
    state, channel, inputs, report, entries, telemetry, boundary, recordedExit, recordedRunning,
    replay: { from: Math.min(Date.now(), lastActivity), pid: state.spritePid, pendingStart, pendingOutput },
  };
}

type Recovery = Awaited<ReturnType<typeof restoreSprite>>;

interface RecordingHost {
  dir: string;
  journal: Journal;
  hooks: { url: string; token: string };
  channelRun(): number | undefined;
  recovery: Recovery;
  inputs: SpriteInputs;
  terminal: Terminal;
  terminalBarrier: TerminalBarrier;
  state(): WorkerState;
  append(type: Event["type"], data: Event["data"]): Event;
  flush(): void;
  checkScreen(): void;
  persist(): void;
  checkpoint(): void;
  recordingFailure(): void;
  offline(at: number | undefined): void;
  publish(attention: Attention): void;
  exit(code: number): Promise<void>;
  tracer?: ConformanceTracer;
  isHalted?(): boolean;
}

export async function attachSprite(config: Bootstrap, host: RecordingHost) {
  const { sprite, stateDir, session } = config;
  if (!sprite || !session.team || !isBuiltInProvider(session.provider)) throw new Error("Missing Sprite member bootstrap");
  const { journal, terminalBarrier, recovery } = host;
  const key = journal.key;
  let disconnected = recovery?.replay.from ?? Date.now();
  const stop = () => { void host.exit(1); };
  const tracer = host.tracer ?? NOOP_TRACER;
  const watch = recovery
    ? watchSpriteResume(
        new SpriteWorkerStarts(host.dir, key, session.id, tracer),
        sprite.epoch,
        stop,
        sprite.waking ? WAKE_LINK_DEADLINE_MS : DEFAULT_LINK_DEADLINE_MS,
      )
    : undefined;
  let review: CodexReviewLink | undefined;
  if (session.provider === "codex") {
    requireReviewModel(session.teamModelProfile);
    if (!sprite.codexReviewer || recovery || sprite.resume || sprite.epoch !== 1 || sprite.outFrom ||
        session.executionIdentity !== "production" || session.team.entryTools || session.headless || session.context ||
        session.team.role !== "reviewer" && session.team.role !== "intent-checker" ||
        config.profile.command !== "/usr/local/bin/node" || config.profile.args[0] !== viewerScript)
      throw new Error("Invalid isolated Codex session");
    const pins = viewerArgs.parse(config.profile.args.slice(1));
    const reviewer = sprite.codexReviewer;
    review = new CodexReviewLink(async (signal, progress) => {
      try {
        const thread = await startCodexReviewer(reviewer, signal, progress);
        signal.throwIfAborted();
        host.state().nativeSession = { id: thread.id, source: "protocol" };
        host.persist();
        return thread;
      } catch (error) {
        if (!signal.aborted) host.append("lifecycle", { error: "Isolated Codex startup failed" });
        throw error;
      }
    }, session.team, pins, config.prompt, host);
  }
  const pty = new SpritePty({
    ...sprite,
    ...(recovery?.state.spriteWatchdog && !sprite.initialWatchdog ? { initialWatchdog: recovery.state.spriteWatchdog } : {}),
  }, {
    review,
    ...host.hooks, teamRunId: session.team.runId, sessionId: session.id, memberId: session.team.memberId, channelRun: host.channelRun,
  }, {
    started: spritePid => terminalBarrier.dispatch(() => {
      host.state().spritePid = spritePid;
      host.append("lifecycle", { spritePid });
    }),
    flush: () => new Promise<void>((resolve, reject) => terminalBarrier.dispatch(() => {
      try {
        if (host.state().status === "recording-error") throw new Error("Recording failed");
        host.flush();
        host.terminal.write("", () => { host.checkScreen(); resolve(); });
      } catch (error) { host.recordingFailure(); pty.close(); reject(error); }
    })),
    checkpoint: seq => terminalBarrier.dispatch(() => {
      if (host.state().status === "recording-error") return;
      host.state().spriteOutSeq = seq;
      host.checkpoint();
      try { host.persist(); } catch { host.recordingFailure(); }
    }),
    link: spriteLink => {
      if (spriteLink.lost) host.state().outputTailIncomplete = true;
      const range = `from ${new Date(spriteLink.from).toISOString()} to ${new Date(spriteLink.to).toISOString()}`;
      const text = spriteLink.lost ? `Sprite output may be incomplete ${range}.` : `Sprite link disconnected ${range}.`;
      host.append("lifecycle", { spriteLink, text });
    },
    welcome: lastApplied => host.inputs.welcome(lastApplied, host.append),
    missing: watch?.failed ?? stop,
    watchdog: watchdog => {
      host.state().spriteWatchdog = watchdog;
      try { host.persist(); } catch {}
    },
    unexpectedSuspend: info => {
      host.state().spriteUnexpectedSuspend = info;
      host.append("lifecycle", {
        text: `sprite-unexpected-suspend: Sprite ${info.spriteName} suspended unexpectedly with status ${info.observedStatus}.`,
      });
      try { host.persist(); } catch {}
    },
    shouldResetInactivity: () => {
      const current = host.state();
      if (current.attention.state === "needs-you" || Boolean(current.attention.limit)) return true;
      return Boolean(current.control && current.control.expiresAt > Date.now());
    },
    shouldRenewWatchdog: () => host.state().status === "running" && !(host.isHalted?.() ?? false),
    connected: up => {
      if (!up) {
        host.inputs.offline();
        watch?.connected(false);
        disconnected = Date.now();
        host.offline(disconnected);
        return;
      }
      const now = Date.now();
      const shift = (at: string) => new Date(Math.min(Date.parse(at), disconnected) + now - disconnected).toISOString();
      const { attention } = host.state();
      host.publish({ ...attention, lastActivityAt: shift(attention.lastActivityAt),
        ...(attention.spinnerOnlySince ? { spinnerOnlySince: shift(attention.spinnerOnlySince) } : {}) });
      if (watch) {
        try { host.persist(); watch.connected(true); }
        catch (error) { watch.failed(); throw error; }
      }
      host.offline(undefined);
    },
  }, { stateDir, key, memberId: session.team.memberId }, recovery?.replay, tracer, session.id);
  return pty;
}
