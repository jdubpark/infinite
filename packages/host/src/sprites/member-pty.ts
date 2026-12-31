import { request } from "node:http";
import { Duplex } from "node:stream";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import type { CodexReviewLink } from "./codex-link.js";
import type { CodexReviewerConfig } from "./codex-runtime.js";
import { HttpSpritesApi } from "./api.js";
import { lockMember, SpriteLockdownError } from "./guest-boot.js";
import { isUnexpectedSuspend } from "./idle-breaker.js";
import { RUNNER } from "./launch-guest.js";
import { SpriteLedger } from "./ledger.js";
import { SpriteLinkClient, type FrameReceipt, type SpriteLinkOptions, type SpriteLinkState } from "./link-client.js";
import {
  LEGACY_LINK_VERSION, LINK_VERSION,
  type ExitWatchdog, type HookReply, type HookRequest, type OutRecord, type WatchdogAckFrame, type WelcomeV3,
} from "./link-protocol.js";
import { LockdownStops } from "./lockdown-stops.js";
import type { SpriteWatchdogState } from "./types.js";

export interface SpriteBootstrap {
  name: string;
  dir: string;
  token: string;
  epoch: number;
  apiUrl: string;
  apiVersion: string;
  outFrom?: number;
  resume?: true;
  codexReviewer?: CodexReviewerConfig;
  linkVersion?: 2 | 3;
  watchdog?: { disconnectBudgetMs: number; inactivityBudgetMs: number; stopGraceMs?: number };
  initialWatchdog?: SpriteWatchdogState;
  waking?: true;
  idleTimeoutMs?: number;
}

interface Replay {
  from: number;
  pid?: number;
  pendingOutput: string;
  pendingStart?: number;
}

interface WorkerHooks {
  url: string;
  token: string;
  teamRunId: string;
  sessionId?: string;
  memberId?: string;
  channelRun(): number | undefined;
  review?: CodexReviewLink;
}

interface WorkerEvents {
  started(pid: number): void;
  flush(): Promise<void>;
  checkpoint(seq: number): void;
  link(change: { from: number; to: number; lost: boolean }): void;
  connected(up: boolean): void;
  welcome?(lastApplied: number): void;
  missing(reason?: "mismatch"): void;
  watchdog?(state: SpriteWatchdogState): void;
  unexpectedSuspend?(info: { spriteName: string; observedStatus: string; idleTimeoutMs?: number; at: string }): void;
  shouldResetInactivity?(): boolean;
  shouldRenewWatchdog?(): boolean;
}

interface PendingGrant {
  grantSeq: number;
  attempt: number;
  guestBoot: string;
  epoch: number;
  instance: string;
  disconnectBudgetMs: number;
  inactivityBudgetMs: number;
  generation: number;
}

export interface SpriteExit {
  exitCode: number;
  lost: boolean;
  tailComplete: boolean;
  watchdog?: ExitWatchdog;
}

function permitted({ path, body }: HookRequest, hooks: WorkerHooks) {
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { return false; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || !hooks.teamRunId) return false;
  if ("runId" in payload && payload.runId !== hooks.teamRunId) return false;
  if (path === "/hook/team-report" || path === "/hook/team-entry") return "runId" in payload;
  const channel = /^\/hook\/permission-(?:check|request)\/([0-9]{1,9})$/.exec(path);
  if (channel) return channel[1] === String(hooks.channelRun());
  return path === "/hook/claude" || path === "/hook/antigravity" || path === "/hook/transcript" || path === "/hook/drain";
}

async function forward(frame: HookRequest, signal: AbortSignal, hooks: WorkerHooks): Promise<HookReply> {
  if (!permitted(frame, hooks)) return { status: 403, type: "", body: "" };
  const target = new URL(frame.path, hooks.url);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || !target.port) throw new Error("Invalid worker hook server");
  return new Promise((resolve, reject) => {
    const call = request(target, {
      method: "POST", signal,
      headers: { Authorization: "Bearer " + hooks.token, "Content-Type": "application/json" },
    }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { body += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve({
        status: response.statusCode ?? 500, type: response.headers["content-type"] ?? "", body,
      }));
    });
    call.on("error", reject);
    call.end(frame.body);
  });
}

type HostLedger = { stateDir: string; key: Buffer; memberId: string };

function attach(
  bootstrap: SpriteBootstrap,
  ledger: HostLedger,
  runId: string,
  endLink: (retired: boolean) => Promise<void>,
  tracer: ConformanceTracer = NOOP_TRACER,
  getLastTransportMs: () => number = () => 0,
  onUnexpectedSuspend?: WorkerEvents["unexpectedSuspend"],
): SpriteLinkOptions["open"] {
  const { name, dir, token } = bootstrap;
  const api = new HttpSpritesApi(bootstrap, token);
  const stops = new LockdownStops(ledger.stateDir, ledger.key);
  let failed = false;
  return async signal => {
    const record = SpriteLedger.lookup(ledger.stateDir, ledger.key, name);
    if (record && (record.owner.kind !== "team-member" || record.owner.runId !== runId || record.owner.memberId !== ledger.memberId || record.state === "creating"))
      throw new Error("The Sprite assignment does not match the host ledger");
    const retired = record?.state === "retiring" || record?.state === "deleted";
    if (!record || retired) {
      await Promise.resolve();
      if (!signal.aborted) await endLink(retired);
      throw new Error(retired ? "The host has retired the Sprite" : "The Sprite assignment is missing from the host ledger");
    }
    if (failed || stops.pending(name)) {
      if (failed) stops.request(name);
      await Promise.resolve();
      if (!signal.aborted) await endLink(false);
      throw new SpriteLockdownError();
    }
    const lastTransportMs = getLastTransportMs();
    if (bootstrap.idleTimeoutMs !== undefined && lastTransportMs > 0) {
      const observed = await api.getSprite(name, signal).catch(() => undefined);
      if (observed) {
        const nowMs = Date.now();
        if (isUnexpectedSuspend(observed.status, bootstrap.idleTimeoutMs, lastTransportMs, nowMs)) {
          if (tracer.enabled) {
            tracer.record("sprite-substrate", name, "substrate.suspended", {
              spriteName: name,
              observedStatus: observed.status,
              duringActiveLink: true,
            });
          }
          onUnexpectedSuspend?.({
            spriteName: name,
            observedStatus: observed.status,
            idleTimeoutMs: bootstrap.idleTimeoutMs,
            at: new Date(nowMs).toISOString(),
          });
        }
      }
    }
    const image = record.source ? SpriteLedger.lookup(ledger.stateDir, ledger.key, record.source) : undefined;
    try {
      await lockMember(api, name, image?.golden?.user, signal);
      if (tracer.enabled) {
        tracer.record("sprite-substrate", name, "substrate.wake-lockdown", {
          spriteName: name,
          operation: "attach",
          passed: true,
          bootChanged: false,
        });
      }
    } catch (error) {
      if (tracer.enabled) {
        tracer.record("sprite-substrate", name, "substrate.wake-lockdown", {
          spriteName: name,
          operation: "attach",
          passed: false,
          bootChanged: false,
        });
      }
      if (error instanceof SpriteLockdownError && !error.notFound) {
        failed = true;
        stops.request(name);
        await endLink(false);
      }
      throw error;
    }
    const current = SpriteLedger.lookup(ledger.stateDir, ledger.key, name);
    if (current?.state !== "live" || current.source !== record.source || current.owner.kind !== "team-member" ||
        current.owner.runId !== runId || current.owner.memberId !== ledger.memberId || stops.pending(name))
      throw new Error("The Sprite assignment changed during lockdown");
    const session = await api.openExec(name, {
      signal, tty: false, user: "root", cwd: "/", argv: ["/usr/local/bin/node", RUNNER, "attach", "--dir", dir],
    });
    session.stderr.resume();
    const stream = Duplex.from({ readable: session.stdout, writable: session.stdin });
    stream.on("error", () => {});
    void session.exit.catch(() => stream.destroy());
    return stream;
  };
}

export class SpritePty {
  private readonly bootstrap: SpriteBootstrap;
  private readonly hooks: WorkerHooks;
  private readonly events: WorkerEvents;
  private readonly tracer: ConformanceTracer;
  private readonly client: SpriteLinkClient;
  private readonly review?: CodexReviewLink;
  private readonly sessionId: string;
  private readonly epoch: number;
  private readonly workerPid: number;
  private readonly replayExpectedBytes: number;
  private replayMatchedBytes = 0;
  private replayMatchedEmitted = false;
  private replay?: Replay;
  private data!: (data: string) => void;
  private exit!: (exit: SpriteExit) => void;
  private disconnected?: number;
  private welcomed?: number;
  private releaseHooks?: () => void;
  private lastRecord = Date.now();
  private partial = Buffer.alloc(0);
  private watchdogState: SpriteWatchdogState;
  private nextGrantSeq = 0;
  private confirmedDisconnectBudgetMs?: number;
  private readonly pendingGrants = new Map<number, PendingGrant>();
  private replayCompletedGeneration = 0;
  private halted = false;
  private renewTimer?: NodeJS.Timeout;
  private advisoryTimer?: NodeJS.Timeout;
  private haltReprobeTimer?: NodeJS.Timeout;
  private haltRecheckTimer?: NodeJS.Timeout;
  pid = 0;

  constructor(
    bootstrap: SpriteBootstrap,
    hooks: WorkerHooks,
    events: WorkerEvents,
    source: SpriteLinkOptions["open"] | HostLedger,
    replay?: Replay,
    tracer: ConformanceTracer = NOOP_TRACER,
    sessionId = bootstrap.name,
    workerPid = process.pid,
  ) {
    this.bootstrap = bootstrap;
    this.hooks = hooks;
    this.events = events;
    this.replay = replay;
    this.tracer = tracer;
    this.sessionId = sessionId;
    this.epoch = bootstrap.epoch;
    this.workerPid = workerPid;
    this.replayExpectedBytes = replay && this.tracer.enabled ? Buffer.byteLength(replay.pendingOutput, "utf8") : 0;
    if (replay) {
      this.disconnected = this.lastRecord = replay.from;
      this.pid = replay.pid ?? 0;
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.replay", {
        epoch: this.epoch,
        expectedBytes: this.replayExpectedBytes,
        matchedBytes: 0,
        result: "pending",
      });
    }
    const linkVersion = bootstrap.linkVersion ?? LEGACY_LINK_VERSION;
    const restored = linkVersion === LINK_VERSION && bootstrap.initialWatchdog && bootstrap.initialWatchdog.phase !== "unsupported"
      ? { ...bootstrap.initialWatchdog }
      : undefined;
    if (restored) {
      this.watchdogState = restored;
      this.nextGrantSeq = restored.grantSeq;
      this.confirmedDisconnectBudgetMs = restored.disconnectBudgetMs;
    } else {
      this.watchdogState = linkVersion === LINK_VERSION
        ? {
            phase: "disconnected",
            attempt: 1,
            grantSeq: 0,
            ...(bootstrap.watchdog ? {
              disconnectBudgetMs: bootstrap.watchdog.disconnectBudgetMs,
              inactivityBudgetMs: bootstrap.watchdog.inactivityBudgetMs,
            } : {}),
          }
        : { phase: "unsupported", attempt: 1, grantSeq: 0 };
    }

    const ready = replay ? new Promise<void>(resolve => { this.releaseHooks = resolve; }) : undefined;
    this.review = hooks.review;
    this.client = new SpriteLinkClient({
      linkVersion,
      epoch: bootstrap.epoch,
      outFrom: bootstrap.outFrom ?? 0,
      tracer,
      ...(tracer.enabled ? {
        traceContext: {
          spriteName: bootstrap.name,
          sessionId: hooks.sessionId ?? "session",
          runId: hooks.teamRunId || "run",
          memberId: hooks.memberId ?? "member",
        },
      } : {}),
      open: typeof source === "function" ? source : attach(bootstrap, source, hooks.teamRunId, async retired => {
        this.close();
        if (retired) {
          if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.missing", { epoch: this.epoch, reason: "retired" });
          await this.finish({ exitCode: 1, lost: true, tailComplete: false }, Date.now());
        } else {
          this.connection({ state: "down" });
          if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.missing", { epoch: this.epoch, reason: "down" });
          this.events.missing();
        }
      }, tracer, () => {
        const live = this.client?.lastTransportActivityMs ?? 0;
        if (live > 0) return live;
        return this.watchdogState.lastTransportAt ? Date.parse(this.watchdogState.lastTransportAt) : 0;
      }, events.unexpectedSuspend),
      onWelcome: events.welcome,
      onWelcomeV3: welcome => this.onWelcomeV3(welcome),
      onWatchdogAck: (ack, generation) => this.onWatchdogAck(ack, generation),
      onReplayComplete: generation => {
        this.replayCompletedGeneration = generation;
        this.maybeStartWatchdogRenewals();
      },
      onState: event => this.connection(event),
      onRecord: record => this.record(record),
      onHook: async (frame, signal) => {
        if (this.review) return { status: 403, type: "", body: "" };
        if (this.replay) await ready;
        signal.throwIfAborted();
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.hook-forwarded", { epoch: this.epoch });
        return forward(frame, signal, hooks);
      },
    });
    this.review?.connect(() => this.kill("SIGTERM"));
    if (linkVersion === LINK_VERSION) {
      if (this.watchdogState.phase === "active" && replay) {
        this.markWatchdogDisconnected(replay.from);
      } else if (this.watchdogState.phase === "disconnected" && this.watchdogState.advisoryExpiryAt) {
        this.armAdvisoryTimer(this.watchdogState.advisoryExpiryAt);
        this.events.watchdog?.(this.watchdog);
      } else {
        this.events.watchdog?.(this.watchdog);
      }
    } else {
      this.events.watchdog?.(this.watchdog);
    }
  }

  get online() { return this.client.connected; }
  get screenCursor() { return this.replay ? undefined : this.client.screenCursor; }
  get inputGeneration() { return this.replay || this.review ? undefined : this.client.inputGeneration; }
  get answerGeneration() { return this.replay || this.review || this.partial.length ? undefined : this.client.answerGeneration; }
  get writesNow() { return this.client.writesNow; }
  get watchdog(): SpriteWatchdogState { return { ...this.watchdogState }; }
  prepareInput(prompt: () => string | undefined) { return this.replay || this.review ? undefined : this.client.prepareInput(prompt); }

  onData(handler: (data: string) => void) { this.data = handler; }
  onExit(handler: (exit: SpriteExit) => void) { this.exit = handler; }
  write(data: string | Uint8Array, receipt?: FrameReceipt) { if (!this.review) this.client.write(data, receipt); }
  resize(cols: number, rows: number) { this.client.resize(cols, rows); }
  kill(signal = "SIGHUP", receipt?: FrameReceipt) { this.review?.close(); this.client.signal(signal, receipt); }
  relaunch(argv: string[]) { if (!this.review) this.client.relaunch(argv); }
  haltWatchdog() {
    this.halted = true;
    clearInterval(this.renewTimer);
    this.renewTimer = undefined;
    this.pendingGrants.clear();
  }
  detachForHalt(onReprobe?: () => void) {
    this.haltWatchdog();
    clearTimeout(this.haltRecheckTimer);
    this.haltRecheckTimer = undefined;
    this.client.pauseForHalt();
    if (this.disconnected === undefined) {
      this.disconnected = Date.now();
      this.events.connected(false);
      this.markWatchdogDisconnected(this.disconnected);
    }
    if (!this.haltReprobeTimer) {
      const stopGraceMs = this.bootstrap.watchdog?.stopGraceMs ?? 15_000;
      let delayMs = 1_000;
      if (this.client.protocolVersion === LINK_VERSION) {
        const remainingMs = this.watchdogState.advisoryExpiryAt
          ? Math.max(0, Date.parse(this.watchdogState.advisoryExpiryAt) - Date.now())
          : (this.confirmedDisconnectBudgetMs ?? this.bootstrap.watchdog?.disconnectBudgetMs ?? 0);
        delayMs = Math.min(remainingMs + stopGraceMs + 15_000, 0x7fffffff);
      }
      this.haltReprobeTimer = setTimeout(() => {
        this.haltReprobeTimer = undefined;
        this.client.resumeForHaltReplay();
        onReprobe?.();
      }, delayMs);
      this.haltReprobeTimer.unref?.();
    }
  }
  close() {
    clearInterval(this.renewTimer);
    clearTimeout(this.advisoryTimer);
    clearTimeout(this.haltReprobeTimer);
    clearTimeout(this.haltRecheckTimer);
    this.renewTimer = undefined;
    this.advisoryTimer = undefined;
    this.haltReprobeTimer = undefined;
    this.haltRecheckTimer = undefined;
    this.pendingGrants.clear();
    this.review?.close();
    this.client.close();
    this.releaseHooks?.();
  }

  private onWelcomeV3(welcome: WelcomeV3["hello"]) {
    this.pendingGrants.clear();
    const knownSeq = welcome.watchdog?.grantSeq ?? 0;
    if (knownSeq > this.nextGrantSeq) this.nextGrantSeq = knownSeq;
    if (welcome.watchdog?.disconnectBudgetMs) {
      this.confirmedDisconnectBudgetMs = welcome.watchdog.disconnectBudgetMs;
    }
    const transportMs = this.client.lastTransportActivityMs || Date.now();
    this.watchdogState = {
      ...this.watchdogState,
      attempt: welcome.attempt,
      guestBoot: welcome.guestBoot,
      grantSeq: Math.max(this.watchdogState.grantSeq, knownSeq),
      lastTransportAt: new Date(transportMs).toISOString(),
      ...(welcome.watchdog?.disconnectBudgetMs ? { disconnectBudgetMs: welcome.watchdog.disconnectBudgetMs } : {}),
      ...(welcome.watchdog?.inactivityBudgetMs ? { inactivityBudgetMs: welcome.watchdog.inactivityBudgetMs } : {}),
    };
  }

  private onWatchdogAck(ack: WatchdogAckFrame["wda"], generation: number) {
    const pending = this.pendingGrants.get(ack.grantSeq);
    if (!pending) return;
    if (pending.generation !== generation
        || pending.attempt !== ack.attempt
        || pending.guestBoot !== ack.guestBoot
        || pending.epoch !== this.client.currentEpoch
        || pending.instance !== this.client.clientInstance) {
      return;
    }
    this.pendingGrants.delete(ack.grantSeq);
    if (!ack.accepted) return;
    this.confirmedDisconnectBudgetMs = pending.disconnectBudgetMs;
    if (ack.grantSeq > this.watchdogState.grantSeq) {
      const transportMs = this.client.lastTransportActivityMs || Date.now();
      this.watchdogState = {
        ...this.watchdogState,
        attempt: ack.attempt,
        guestBoot: ack.guestBoot,
        grantSeq: ack.grantSeq,
        disconnectBudgetMs: pending.disconnectBudgetMs,
        inactivityBudgetMs: pending.inactivityBudgetMs,
        lastTransportAt: new Date(transportMs).toISOString(),
      };
      this.events.watchdog?.(this.watchdog);
    }
  }

  private sendWatchdogRenewal() {
    if (this.halted || this.client.protocolVersion !== LINK_VERSION || !this.client.connected) return;
    if (this.replayCompletedGeneration !== this.client.linkGeneration) return;
    if (this.watchdogState.phase === "expired-confirmed") return;
    if (this.events.shouldRenewWatchdog && !this.events.shouldRenewWatchdog()) return;
    const budgets = this.bootstrap.watchdog;
    const guestBoot = this.client.currentGuestBoot;
    if (!budgets || !guestBoot) return;
    const grantSeq = ++this.nextGrantSeq;
    const attempt = this.client.currentAttempt;
    this.pendingGrants.set(grantSeq, {
      grantSeq,
      attempt,
      guestBoot,
      epoch: this.client.currentEpoch,
      instance: this.client.clientInstance,
      disconnectBudgetMs: budgets.disconnectBudgetMs,
      inactivityBudgetMs: budgets.inactivityBudgetMs,
      generation: this.client.linkGeneration,
    });
    this.client.sendWatchdogGrant({
      grantSeq,
      attempt,
      guestBoot,
      disconnectBudgetMs: budgets.disconnectBudgetMs,
      inactivityBudgetMs: budgets.inactivityBudgetMs,
      resetInactivity: this.events.shouldResetInactivity?.() ?? false,
    });
  }

  private maybeStartWatchdogRenewals() {
    if (this.halted || !this.online || this.replay) return;
    if (this.events.shouldRenewWatchdog && !this.events.shouldRenewWatchdog()) return;
    if (this.replayCompletedGeneration !== this.client.linkGeneration) return;
    this.startWatchdogRenewals();
  }

  private startWatchdogRenewals() {
    clearInterval(this.renewTimer);
    clearTimeout(this.advisoryTimer);
    this.advisoryTimer = undefined;
    if (this.halted || (this.events.shouldRenewWatchdog && !this.events.shouldRenewWatchdog())) return;
    if (this.client.protocolVersion !== LINK_VERSION || this.watchdogState.phase === "expired-confirmed") return;
    const transportMs = this.client.lastTransportActivityMs || Date.now();
    this.watchdogState = {
      ...this.watchdogState,
      phase: "active",
      attempt: this.client.currentAttempt,
      guestBoot: this.client.currentGuestBoot ?? this.watchdogState.guestBoot,
      lastTransportAt: new Date(transportMs).toISOString(),
      disconnectedAt: undefined,
      advisoryExpiryAt: undefined,
    };
    this.events.watchdog?.(this.watchdog);
    this.sendWatchdogRenewal();
    const disconnectBudgetMs = this.bootstrap.watchdog?.disconnectBudgetMs;
    if (!disconnectBudgetMs) return;
    const cadenceMs = Math.max(1000, Math.min(Math.floor(disconnectBudgetMs / 3), 300_000));
    this.renewTimer = setInterval(() => this.sendWatchdogRenewal(), cadenceMs);
    this.renewTimer.unref?.();
  }

  private armAdvisoryTimer(advisoryExpiryAt: string) {
    clearTimeout(this.advisoryTimer);
    this.advisoryTimer = undefined;
    const waitMs = Math.max(0, Date.parse(advisoryExpiryAt) - Date.now());
    const fire = () => {
      if (this.online || this.watchdogState.phase !== "disconnected") return;
      this.watchdogState = { ...this.watchdogState, phase: "lease-expired-unconfirmed" };
      if (this.tracer.enabled) {
        this.tracer.record("sprite-substrate", this.bootstrap.name, "watchdog.host-unconfirmed", {
          spriteName: this.bootstrap.name,
          sessionId: this.hooks.sessionId ?? "session",
          runId: this.hooks.teamRunId || "run",
          memberId: this.hooks.memberId ?? "member",
          grantSeq: this.watchdogState.grantSeq,
          advisoryExpiryAt,
        });
      }
      this.events.watchdog?.(this.watchdog);
    };
    if (waitMs === 0) {
      fire();
      return;
    }
    this.advisoryTimer = setTimeout(fire, waitMs);
    this.advisoryTimer.unref?.();
  }

  private markWatchdogDisconnected(atMs: number) {
    clearInterval(this.renewTimer);
    this.renewTimer = undefined;
    this.pendingGrants.clear();
    if (this.client.protocolVersion !== LINK_VERSION || this.watchdogState.phase === "expired-confirmed") return;
    const transportMs = this.client.lastTransportActivityMs;
    const lastTransportAt = transportMs > 0 ? new Date(transportMs).toISOString() : this.watchdogState.lastTransportAt;
    if (this.watchdogState.phase === "lease-expired-unconfirmed") {
      this.watchdogState = { ...this.watchdogState, ...(lastTransportAt ? { lastTransportAt } : {}) };
      this.events.watchdog?.(this.watchdog);
      return;
    }
    const existingDeadline = this.watchdogState.phase === "disconnected" ? this.watchdogState.advisoryExpiryAt : undefined;
    const budgetMs = this.confirmedDisconnectBudgetMs ?? this.bootstrap.watchdog?.disconnectBudgetMs;
    const disconnectedAt = existingDeadline && this.watchdogState.disconnectedAt
      ? this.watchdogState.disconnectedAt
      : new Date(atMs).toISOString();
    const advisoryExpiryAt = existingDeadline
      ?? (budgetMs !== undefined ? new Date(atMs + budgetMs).toISOString() : undefined);
    this.watchdogState = {
      ...this.watchdogState,
      phase: "disconnected",
      disconnectedAt,
      advisoryExpiryAt,
      ...(lastTransportAt ? { lastTransportAt } : {}),
    };
    if (advisoryExpiryAt) this.armAdvisoryTimer(advisoryExpiryAt);
    this.events.watchdog?.(this.watchdog);
  }

  private admit() {
    if (this.welcomed === undefined || this.replay?.pendingOutput || this.replay?.pendingStart !== undefined) return;
    const wasReplaying = Boolean(this.replay);
    if (this.disconnected !== undefined) this.events.link({ from: this.disconnected, to: this.welcomed, lost: false });
    this.disconnected = undefined;
    this.welcomed = undefined;
    this.events.connected(true);
    this.replay = undefined;
    if (wasReplaying) {
      if (!this.replayMatchedEmitted) {
        this.replayMatchedEmitted = true;
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.replay", {
          epoch: this.epoch,
          expectedBytes: this.replayExpectedBytes,
          matchedBytes: this.replayMatchedBytes,
          result: "match",
        });
      }
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.admit", { epoch: this.epoch });
    }
    this.releaseHooks?.();
    this.releaseHooks = undefined;
    if (this.halted || (this.events.shouldRenewWatchdog && !this.events.shouldRenewWatchdog())) {
      this.haltWatchdog();
      if (!this.haltRecheckTimer) {
        this.haltRecheckTimer = setTimeout(() => {
          this.haltRecheckTimer = undefined;
          if (this.halted && this.online && this.watchdogState.phase !== "expired-confirmed") {
            this.detachForHalt();
          }
        }, 5_000);
        this.haltRecheckTimer.unref?.();
      }
      return;
    }
    this.maybeStartWatchdogRenewals();
  }

  private connection(event: SpriteLinkState) {
    if (event.state === "up") {
      this.welcomed = Date.now();
      this.admit();
    } else if (event.state === "down" || event.state === "failed") {
      this.welcomed = undefined;
      this.pendingGrants.clear();
      this.replayCompletedGeneration = 0;
      if (this.review && this.disconnected === undefined) this.kill("SIGTERM");
      if (this.disconnected === undefined) {
        this.disconnected = Date.now();
        this.events.connected(false);
        this.markWatchdogDisconnected(this.disconnected);
      }
      if (event.state === "failed") {
        if (this.replay) {
          if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.missing", { epoch: this.epoch, reason: "down" });
          this.events.missing();
        }
        else if (event.code === "cursor") this.events.link({ from: this.lastRecord, to: Date.now(), lost: true });
      }
    }
  }

  private mismatch(): never {
    this.close();
    if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.missing", { epoch: this.epoch, reason: "mismatch" });
    this.events.missing("mismatch");
    throw new Error("Sprite replay does not match the journal");
  }

  private async output(text: string) {
    if (this.replay?.pendingOutput) {
      const length = Math.min(text.length, this.replay.pendingOutput.length);
      const slice = text.slice(0, length);
      if (!this.replay.pendingOutput.startsWith(slice)) {
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.replay", {
          epoch: this.epoch,
          expectedBytes: this.replayExpectedBytes,
          matchedBytes: this.replayMatchedBytes,
          result: "mismatch",
        });
        this.mismatch();
      }
      this.replay.pendingOutput = this.replay.pendingOutput.slice(length);
      if (this.tracer.enabled) this.replayMatchedBytes += Buffer.byteLength(slice, "utf8");
      const complete = this.replay.pendingOutput.length === 0;
      if (complete) this.replayMatchedEmitted = true;
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.replay", {
        epoch: this.epoch,
        expectedBytes: this.replayExpectedBytes,
        matchedBytes: this.replayMatchedBytes,
        result: complete ? "match" : "pending",
      });
      text = text.slice(length);
      this.admit();
    }
    if (text) {
      this.data(text);
      await this.events.flush();
    }
  }

  private async record(record: OutRecord) {
    if (this.replay?.pendingStart !== undefined) {
      const expectedPid = this.replay.pendingStart;
      const observedPid = record.k === "started" ? record.pid : 0;
      const matched = record.k === "started" && record.pid === expectedPid;
      if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.replay-start", {
        epoch: this.epoch,
        expectedPid,
        observedPid,
        result: matched ? "match" : "mismatch",
      });
      if (!matched) this.mismatch();
      delete this.replay.pendingStart;
      this.admit();
    } else if (record.k === "started") {
      if (this.replay?.pendingOutput) {
        if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.replay", {
          epoch: this.epoch,
          expectedBytes: this.replayExpectedBytes,
          matchedBytes: this.replayMatchedBytes,
          result: "mismatch",
        });
        this.mismatch();
      }
      this.pid = record.pid;
      if (record.attempt !== undefined && this.client.protocolVersion === LINK_VERSION) {
        const changed = record.attempt !== this.watchdogState.attempt;
        this.watchdogState = { ...this.watchdogState, attempt: record.attempt };
        this.events.watchdog?.(this.watchdog);
        if (changed && !this.halted && this.online && !this.replay && this.replayCompletedGeneration === this.client.linkGeneration) {
          this.sendWatchdogRenewal();
        }
      }
      this.events.started(record.pid);
    }
    if (record.k === "o" && this.review) {
      this.review.receive(Buffer.from(record.d, "base64"), {
        write: text => this.client.write(text),
        progress: text => this.data(text + "\r\n"),
        stop: () => this.kill("SIGTERM"),
      });
    } else if (record.k === "o") {
      const chunk = Buffer.from(record.d, "base64");
      const bytes = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk;
      const end = completeUtf8Length(bytes);
      this.partial = Buffer.from(bytes.subarray(end));
      if (end) await this.output(bytes.toString("utf8", 0, end));
    } else if (record.k === "x") {
      if (record.watchdog) {
        clearInterval(this.renewTimer);
        clearTimeout(this.advisoryTimer);
        this.renewTimer = undefined;
        this.advisoryTimer = undefined;
        this.watchdogState = {
          ...this.watchdogState,
          phase: "expired-confirmed",
          attempt: record.watchdog.attempt,
          grantSeq: Math.max(this.watchdogState.grantSeq, record.watchdog.grantSeq),
          expiredCause: record.watchdog.cause,
          expiredElapsedMs: record.watchdog.elapsedMs,
          confirmedAt: new Date().toISOString(),
        };
        if (this.tracer.enabled) {
          this.tracer.record("sprite-substrate", this.bootstrap.name, "watchdog.exit-confirmed", {
            spriteName: this.bootstrap.name,
            sessionId: this.hooks.sessionId ?? "session",
            runId: this.hooks.teamRunId || "run",
            memberId: this.hooks.memberId ?? "member",
            attempt: record.watchdog.attempt,
            cause: record.watchdog.cause,
            outSeq: record.n,
            tailComplete: record.tailComplete,
          });
        }
        this.events.watchdog?.(this.watchdog);
      }
      await this.finish({
        exitCode: record.code ?? 1,
        lost: record.lost,
        tailComplete: record.tailComplete,
        ...(record.watchdog ? { watchdog: record.watchdog } : {}),
      }, record.t);
    }
    if (this.partial.length || this.replay?.pendingOutput) return;
    this.events.checkpoint(record.n);
    if (this.tracer.enabled) this.tracer.record("sprite-ownership", this.sessionId, "sprite.write", { epoch: this.epoch, pid: this.workerPid, n: record.n });
    this.lastRecord = record.t;
  }

  private async finish(exit: SpriteExit, to: number) {
    if (this.partial.length) {
      await this.output(this.partial.toString("utf8"));
      this.partial = Buffer.alloc(0);
      exit = { ...exit, lost: true, tailComplete: false };
    }
    if (this.replay?.pendingOutput) this.mismatch();
    if (exit.lost) this.events.link({ from: Math.min(this.lastRecord, to), to, lost: true });
    this.review?.close();
    this.exit(this.review && !this.review.completed ? { ...exit, exitCode: 1 } : exit);
  }
}

function completeUtf8Length(bytes: Buffer): number {
  const partial = /(?:[\xc2-\xdf]|[\xe0-\xef][\x80-\xbf]?|[\xf0-\xf4][\x80-\xbf]{0,2})$/;
  return bytes.length - (partial.exec(bytes.subarray(-3).toString("latin1"))?.[0].length ?? 0);
}
