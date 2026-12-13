import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import headless from "@xterm/headless";
import {
  applyLifecycle, applySignal, blockDestructive, correlates, describeNow, detectPrompt, dropsPrompt,
  initialAttention, isIdleScreen, mapCodexOsc, mapCodexOsc777, mergeScreenIntoPrompt, screenDecision,
  type AnswerResult, type Attention, type Prompt, type Signal, type SignalData, type SignalEvent,
} from "@infinite/attention";
import { ensureSocketDir, socketPath } from "../ipc.js";
import { SignalIndex } from "../signal-index.js";
import { workerLifecycle, type WorkerLifecycleStatus } from "../state-machine.js";
import { DEFAULT_TERMINAL_SIZE, isPtyTerminalSize, TERMINAL_SIZE_INDEX_FILE, TerminalBarrier, TerminalSizeIndex } from "../terminal-size.js";
import { TerminalSnapshots } from "../terminal-snapshot.js";
import {
  resolveBootstrapExecutionIdentity,
  type AgentProfile, type ControlActor, type ControlLease, type Event, type InputControl, type Provider,
  type Receipt, type Session, type TerminalSize, type TerminalSnapshot, type WorkerRequest, type WorkerState,
} from "../types.js";
import { Journal, writeSealed } from "../vault.js";
import { WorkerLimitWatch, WorkerScreenActivity } from "../worker-screen-activity.js";
import {
  buildSpriteSanitizedEnv, HttpSpritesApiClient, RemoteSoloSpriteServiceProxy, SOLO_SPRITE_KEY_SEQS,
  SoloSpriteControlLeaseManager, SoloSpriteRefusal, SpriteExecSessionGoneError, isSpriteExecSessionGoneError,
  soloSpriteHashOf, soloSpriteRequestDigest, toExecutionState,
  type SoloSpriteControlClient, type SoloSpriteLifecycleState, type SoloSpriteRecord,
  type SoloSpriteRefusalCode, type SoloSpritesConfig, type SoloSpriteWorkerBootstrap,
  type SpriteExecSocket, type SpritesApiClient,
} from "./solo-sprite-types.js";

export { SoloSpriteRefusal, SpriteExecSessionGoneError, type SoloSpriteRefusalCode };

type DeliveryRequest = Extract<WorkerRequest, { op: "input" | "raw" | "key" | "stop" }>;
type AnswerRequest = Extract<WorkerRequest, { op: "answer" }>;
type StoredReceipt = Receipt & { digest: string; result?: AnswerResult };

export interface SoloSpriteSessionRuntimeOptions {
  session: Session;
  profile: AgentProfile;
  stateDir: string;
  key: Buffer;
  prompt: string;
  spriteName: string;
  spriteRecord?: SoloSpriteRecord;
  api: SpritesApiClient;
  soloSpritesConfig: SoloSpritesConfig;
  spriteService?: SoloSpriteControlClient;
  runDir?: string; socketDir?: string; serveSocket?: boolean;
  cols?: number; rows?: number;
  idleAfterMs?: number; limitConfirmMs?: number; idleReleaseAfterMs?: number;
  reconnectDelayMs?: number; maxReconnectAttempts?: number;
  nativeResumeArgs?: string[]; remoteCwd?: string;
  baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  spriteEnv?: Record<string, string | undefined>;
  onIdleSleep?: (sessionId: string) => Promise<SoloSpriteRecord | void> | SoloSpriteRecord | void;
  onWakeInput?: (sessionId: string) => Promise<SoloSpriteRecord | void> | SoloSpriteRecord | void;
  onExecSessionId?: (execSessionId: string) => Promise<void> | void;
  onStateChange?: (state: WorkerState) => void;
  onExit?: (exitCode: number) => void;
}

const sleep = (ms: number) => new Promise<void>(resolveDelay => setTimeout(resolveDelay, ms));

export class SoloSpriteSessionRuntime {
  readonly session: Session;
  readonly provider: Provider;
  readonly sessionDir: string;
  readonly journal: Journal;
  readonly sizeIndex: TerminalSizeIndex;
  readonly signalIndex: SignalIndex;
  readonly terminal: InstanceType<typeof headless.Terminal>;
  readonly snapshots: TerminalSnapshots;
  readonly workerSocketPath?: string;

  private readonly profile: AgentProfile;
  private readonly key: Buffer;
  private readonly prompt: string;
  private readonly spriteName: string;
  private readonly api: SpritesApiClient;
  private readonly soloSpritesConfig: SoloSpritesConfig;
  private readonly serveSocket: boolean;
  private readonly idleReleaseAfterMs: number;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly nativeResumeArgs?: string[];
  private readonly remoteCwd?: string;
  private readonly baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  private readonly spriteEnv?: Record<string, string | undefined>;
  private readonly spriteService?: SoloSpriteControlClient;
  private readonly onIdleSleep?: SoloSpriteSessionRuntimeOptions["onIdleSleep"];
  private readonly onWakeInput?: SoloSpriteSessionRuntimeOptions["onWakeInput"];
  private readonly onExecSessionId?: SoloSpriteSessionRuntimeOptions["onExecSessionId"];
  private readonly onStateChange?: SoloSpriteSessionRuntimeOptions["onStateChange"];
  private readonly onExit?: SoloSpriteSessionRuntimeOptions["onExit"];

  private readonly screenActivity: WorkerScreenActivity;
  private readonly limitTracker: WorkerLimitWatch;
  private readonly terminalBarrier = new TerminalBarrier();
  private readonly receipts = new Map<string, StoredReceipt>();
  private readonly controlManager: SoloSpriteControlLeaseManager;

  private state: WorkerState & { status: WorkerLifecycleStatus };
  private attention: Attention;
  private spriteRecord?: SoloSpriteRecord;
  private spriteState: SoloSpriteLifecycleState;
  private execSessionId?: string;
  private execSocket?: SpriteExecSocket;
  private execUnsubscribers: (() => void)[] = [];
  private unsubscribeService?: () => void;
  private server?: Server;
  private readonly ipcSockets = new Set<Socket>();
  private serverClosed = false;

  private pendingOutput = "";
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private idleSleepTimer: ReturnType<typeof setTimeout> | undefined;
  private idleSleepEpoch: number | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private screenCheckTimer: ReturnType<typeof setInterval> | undefined;
  private lastPersistedCoverage = 0;
  private missCount = 0;
  private answering: number | undefined;
  private oscScreenCheckPending = false;
  private activityEpoch = 0;
  private reconnectAttempts = 0;
  private intentionalDisconnect = false;
  private sleepingTransition = false;
  private stopped = false;
  private initialPromptLaunched = false;
  private serial: Promise<unknown> = Promise.resolve();

  constructor(options: SoloSpriteSessionRuntimeOptions) {
    this.session = options.session; this.provider = options.session.provider; this.profile = options.profile;
    this.key = options.key; this.prompt = options.prompt; this.spriteName = options.spriteName;
    this.spriteRecord = options.spriteRecord ? { ...options.spriteRecord } : undefined;
    this.spriteState = options.spriteRecord?.state ?? "online";
    this.execSessionId = options.spriteRecord?.execSessionId;
    this.api = options.api; this.soloSpritesConfig = options.soloSpritesConfig;
    this.serveSocket = options.serveSocket ?? false;
    this.idleReleaseAfterMs = options.idleReleaseAfterMs ?? options.soloSpritesConfig.idleReleaseAfterMs;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 50;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 5;
    this.nativeResumeArgs = options.nativeResumeArgs; this.remoteCwd = options.remoteCwd;
    this.baseEnv = options.baseEnv; this.spriteEnv = options.spriteEnv;
    const service = options.spriteService;
    this.spriteService = service;
    this.onIdleSleep = options.onIdleSleep ?? (service ? id => service.releaseKeepAwake(id) : undefined);
    this.onWakeInput = options.onWakeInput ?? (service ? id => service.wakeSprite(id) : undefined);
    this.onExecSessionId = options.onExecSessionId ?? (service ? async execId => { await service.updateExecSessionId(this.session.id, execId); } : undefined);
    this.onStateChange = options.onStateChange; this.onExit = options.onExit;
    this.unsubscribeService = service?.subscribe?.(this.session.id, record => { this.noteSpriteState(record); });

    if (options.runDir) {
      const targetDir = ensureSocketDir(options.socketDir ?? options.runDir, options.socketDir !== undefined ? "socketDir" : "runDir");
      this.workerSocketPath = socketPath({ runDir: options.runDir, socketDir: targetDir }, this.session.id);
    }

    this.sessionDir = join(options.stateDir, "sessions", this.session.id);
    mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
    this.journal = new Journal(join(this.sessionDir, "events"), this.key, this.session.id, {
      onAppend: (event, meta) => { this.signalIndex?.observe(event, meta); },
    });
    this.sizeIndex = new TerminalSizeIndex(join(this.sessionDir, TERMINAL_SIZE_INDEX_FILE), this.key, this.session.id);
    this.signalIndex = new SignalIndex(this.sessionDir, this.key, this.session.id, this.journal.seq);

    const validSize = isPtyTerminalSize(options.cols, options.rows);
    const cols = validSize ? options.cols! : DEFAULT_TERMINAL_SIZE.cols;
    const rows = validSize ? options.rows! : DEFAULT_TERMINAL_SIZE.rows;
    this.terminal = new headless.Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    this.snapshots = new TerminalSnapshots(this.terminal);

    this.screenActivity = new WorkerScreenActivity(options.idleAfterMs ?? 20_000);
    this.limitTracker = new WorkerLimitWatch(this.provider, options.limitConfirmMs ?? 30_000, (signal, source, agent) => {
      this.recordSignal(signal, source, agent);
    });
    this.controlManager = new SoloSpriteControlLeaseManager(lease => {
      this.state = { ...this.state, control: lease };
      this.persist();
    });

    const initial = initialAttention(new Date().toISOString(), Boolean(this.prompt));
    this.attention = { ...initial, now: describeNow(initial, this.provider) };
    this.state = {
      status: "starting",
      seq: this.journal.seq,
      screen: "",
      attention: this.attention,
      capabilities: { terminalSnapshot: 1, inputControl: 1 },
      control: null,
      terminalSize: { cols: this.terminal.cols, rows: this.terminal.rows },
      runtime: this.session.runtime ?? { id: randomUUID(), location: "sprite", transport: "pty" },
      ...(this.session.resumeNativeSession ? { nativeSession: this.session.resumeNativeSession } : {}),
      execution: this.spriteRecord
        ? toExecutionState(this.spriteRecord)
        : { location: "sprite", state: "online", cloudReady: true, spriteName: this.spriteName, idleCostPerHourUsd: 0 },
    };

    for (const [code, map] of [[9, mapCodexOsc], [777, mapCodexOsc777]] as const) {
      this.terminal.parser.registerOscHandler(code, data => {
        if (this.provider === "codex" && this.state.status === "running") {
          try {
            let check = false;
            for (const signal of map(data)) {
              if (signal.kind === "turn-end" && this.attention.state === "turn-finished") continue;
              this.recordSignal(signal, "osc");
              if (signal.kind === "notice" && (signal.type === "osc_approval" || signal.type === "osc_question")) check = true;
            }
            if (check && !this.oscScreenCheckPending) {
              this.oscScreenCheckPending = true;
              this.terminal.write("", () => { this.oscScreenCheckPending = false; this.checkScreen(); });
            }
          } catch {}
        }
        return false;
      });
    }

    const intervalMs = Math.min(1000, Math.max(25, Math.floor((options.idleAfterMs ?? 20_000) / 2)));
    this.screenCheckTimer = setInterval(() => this.checkScreen(), intervalMs);
    this.screenCheckTimer.unref();
  }

  private serialize<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.serial.then(task);
    this.serial = run.catch(() => {});
    return run;
  }

  private screenLines(): string[] { return this.screen().split("\n"); }

  screen(): string {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let i = buffer.baseY; i < buffer.baseY + this.terminal.rows; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
    return lines.join("\n").trimEnd();
  }

  private screenPrompt() { return detectPrompt(this.screenLines(), this.provider); }

  private blockShown(open: Prompt): boolean {
    if (open.hash === undefined) return false;
    const current = this.screenPrompt();
    return current !== null && soloSpriteHashOf(current.fingerprint) === open.hash;
  }

  private applySpriteRecord(record: SoloSpriteRecord): void {
    this.spriteRecord = { ...record };
    this.spriteState = record.state;
    if (record.execSessionId) this.execSessionId = record.execSessionId;
    this.state = { ...this.state, execution: toExecutionState(record) };
  }

  private publishAttention(next: Attention): void {
    this.attention = { ...next, now: describeNow(next, this.provider) };
    this.state = { ...this.state, attention: this.attention };
    if (this.attention.state === "working" || this.attention.state === "needs-you") this.clearIdleSleepTimer();
    else if (this.attention.state === "turn-finished" || this.attention.state === "idle") this.scheduleIdleSleep();
  }

  private persist(): void {
    const covered = this.sizeIndex.coveredSeq(this.journal.seq);
    if (covered !== undefined) this.lastPersistedCoverage = covered;
    const sealedState: WorkerState = {
      ...this.state,
      ...(covered !== undefined ? { sizeIndexCoveredSeq: covered } : {}),
      screen: "",
      seq: this.journal.seq,
      workerPid: process.pid,
      ...(this.workerSocketPath ? { socketPath: this.workerSocketPath } : {}),
    };
    writeSealed(join(this.sessionDir, "status.sealed"), this.key, `${this.session.id}:status`, sealedState);
    try { this.onStateChange?.({ ...sealedState, screen: "" }); } catch {}
  }

  private append(type: Event["type"], data: Event["data"]): Event {
    return this.appendAll(type, [data])[0]!;
  }

  private appendAll(type: Event["type"], items: readonly Event["data"][]): Event[] {
    try { return this.journal.appendAll(type, items); } catch (error) { this.recordingFailure(); throw error; }
  }

  private recordingFailure(): void {
    if (this.state.status === "recording-error") return;
    this.state = { ...this.state, status: workerLifecycle.transition(this.state.status, "recording-error") };
    this.publishAttention(applyLifecycle(this.attention, "recording-error", new Date().toISOString()));
    this.clearTimers();
  }

  private flushOutputSync(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.pendingOutput.length) return;
    const startSeq = this.journal.seq;
    const flushedBytes = this.pendingOutput.length;
    const chunks: Event["data"][] = [];
    for (let at = 0; at < this.pendingOutput.length; at += 8192) chunks.push({ text: this.pendingOutput.slice(at, at + 8192) });
    this.pendingOutput = "";
    this.appendAll("output", chunks);
    if (this.journal.seq - startSeq >= 32 || flushedBytes >= 64 * 1024) this.signalIndex.checkpoint(this.journal.seq);
    const covered = this.sizeIndex.coveredSeq(this.journal.seq);
    if (covered !== undefined && covered - this.lastPersistedCoverage >= 256) this.persist();
  }

  async flushOutput(): Promise<void> {
    await this.withTerminalBarrier(() => { this.flushOutputSync(); });
  }

  private withTerminalBarrier<T>(fn: () => T, beforeDrain?: () => void, refused?: () => void): Promise<T> {
    if (this.state.status === "recording-error") return Promise.reject(new Error("Recording failed"));
    return this.terminalBarrier.run(
      () => this.flushOutputSync(),
      done => this.terminal.write("", done),
      () => {
        if ((this.state as WorkerState).status === "recording-error") throw new Error("Recording failed during snapshot");
        return fn();
      },
      beforeDrain,
      refused,
    );
  }

  recordSignal(signal: Signal, source: SignalData["source"], agent?: { id: string; type: string }): SignalEvent {
    const open = this.attention.prompt;
    if (open && dropsPrompt(this.attention, signal)) this.recordSignal({ kind: "prompt-closed", promptId: open.id, reason: "resolved" }, source);
    const data = { ...signal, source, provider: this.provider, ...(agent ? { agent } : {}) } as SignalData;
    const event = this.append("signal", data as unknown as Record<string, unknown>) as unknown as SignalEvent;
    this.publishAttention(applySignal(this.attention, event));
    if (signal.kind === "turn-end") this.screenActivity.markTurnEnd(this.screenLines(), this.provider, Date.parse(event.at));
    return event;
  }

  private checkScreen(): void {
    if (this.state.status !== "running" || this.spriteState !== "online") return;
    try {
      const lines = this.screenLines();
      const detected = detectPrompt(lines, this.provider);
      const nowMs = Date.now();
      const at = new Date(nowMs).toISOString();
      const activity = this.screenActivity.evaluate(this.attention, lines, this.provider, isIdleScreen(lines, this.provider), nowMs);
      if (activity.changed) this.publishAttention(activity.attention);
      this.limitTracker.watch(lines, nowMs, activity.displayChanged);
      let decision = screenDecision(this.attention, detected, activity.idle, activity.freshOutput, at);
      const open = this.attention.prompt;
      const replaced = detected !== null && open?.hash !== undefined && open.options.length > 0 && soloSpriteHashOf(detected.fingerprint) !== open.hash;
      if (open && (decision.kind === "close" || replaced) && this.answering !== open.id) {
        if (++this.missCount >= 2) {
          this.missCount = 0;
          this.recordSignal({ kind: "prompt-closed", promptId: open.id, reason: replaced ? "superseded" : "vanished" }, "screen");
          if (replaced) decision = screenDecision(this.attention, detected, activity.idle, activity.freshOutput, at);
        }
      } else {
        this.missCount = 0;
      }
      if (decision.kind === "merge" && open && !correlates(open, decision.merge)) {
        this.recordSignal({ kind: "prompt-closed", promptId: open.id, reason: "superseded" }, "screen");
        decision = screenDecision(this.attention, detected, activity.idle, activity.freshOutput, at);
      }
      if (decision.kind === "open") {
        const { fingerprint, ...rest } = decision.open;
        this.recordSignal({ kind: "prompt-open", prompt: { ...rest, id: 0, hash: soloSpriteHashOf(fingerprint), destructive: blockDestructive(rest) } }, "screen");
      } else if (decision.kind === "merge" && this.attention.state === "needs-you" && this.attention.prompt) {
        const merged = mergeScreenIntoPrompt(this.attention.prompt, decision.merge, soloSpriteHashOf(decision.merge.fingerprint));
        this.publishAttention({ ...this.attention, prompt: merged });
        this.recordSignal({ kind: "notice", type: "prompt-merged", promptId: merged.id, title: merged.title, ...(merged.detail !== undefined ? { detail: merged.detail } : {}) }, "screen");
      } else if (decision.kind === "idle") {
        this.screenActivity.clearSpinner();
        const same = this.attention.state === decision.idle;
        this.publishAttention({ ...this.attention, spinnerOnlySince: undefined, prompt: undefined, lastTool: undefined, state: decision.idle, since: same ? this.attention.since : at, source: same ? this.attention.source : "screen" });
      } else if (decision.kind === "working") {
        this.publishAttention({ ...this.attention, spinnerOnlySince: undefined, prompt: undefined, state: "working", since: at, source: "screen" });
      }
      if (describeNow(this.attention, this.provider) !== this.attention.now) this.publishAttention(this.attention);
    } catch {}
  }

  private clearIdleSleepTimer(): void {
    if (this.idleSleepTimer) { clearTimeout(this.idleSleepTimer); this.idleSleepTimer = undefined; }
    this.idleSleepEpoch = undefined;
  }

  private clearReconnectTimer(): void { if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; } }

  private clearTimers(): void {
    this.clearIdleSleepTimer();
    this.clearReconnectTimer();
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    if (this.screenCheckTimer) { clearInterval(this.screenCheckTimer); this.screenCheckTimer = undefined; }
  }

  private scheduleIdleSleep(): void {
    if (!this.onIdleSleep || this.stopped || this.state.status !== "running" || this.spriteState !== "online") return;
    if (this.attention.state !== "turn-finished" && this.attention.state !== "idle") return;
    if (this.idleSleepTimer && this.idleSleepEpoch === this.activityEpoch) return;
    this.clearIdleSleepTimer();
    const expectedEpoch = this.activityEpoch;
    this.idleSleepEpoch = expectedEpoch;
    this.idleSleepTimer = setTimeout(() => {
      this.idleSleepTimer = undefined;
      this.idleSleepEpoch = undefined;
      void this.triggerIdleSleep(expectedEpoch).catch(() => {});
    }, this.idleReleaseAfterMs);
    this.idleSleepTimer.unref();
  }

  async triggerIdleSleep(expectedEpoch = this.activityEpoch): Promise<void> {
    if (!this.onIdleSleep) return;
    await this.serialize(async () => {
      if (this.stopped || this.state.status !== "running" || expectedEpoch !== this.activityEpoch || this.spriteState !== "online") return;
      if (this.attention.state !== "turn-finished" && this.attention.state !== "idle") return;

      this.flushOutputSync();
      this.clearReconnectTimer();
      this.sleepingTransition = true;
      let updated: SoloSpriteRecord | void;
      try { updated = await this.onIdleSleep!(this.session.id); }
      catch { return; }
      finally { this.sleepingTransition = false; }

      if (updated) {
        this.applySpriteRecord(updated);
      } else {
        this.spriteState = "warm";
        this.state = {
          ...this.state,
          execution: { location: "sprite", state: "warm", cloudReady: true, spriteName: this.spriteName, idleCostPerHourUsd: 0, ...(this.spriteRecord?.previewUrl ? { previewUrl: this.spriteRecord.previewUrl } : {}) },
        };
      }
      this.append("lifecycle", { event: "sprite-slept", spriteName: this.spriteName, spriteState: this.spriteState, idleCostPerHourUsd: 0 });
      this.persist();
    });
  }

  noteSpriteState(record: SoloSpriteRecord): void {
    this.applySpriteRecord(record);
    if (record.state === "cold" || record.state === "warm" || record.state === "held") {
      this.clearIdleSleepTimer();
      if ((record.state === "cold" || record.state === "held") && this.execSocket?.isOpen()) {
        this.intentionalDisconnect = true;
        this.detachExecSocket();
      }
    }
    this.persist();
  }

  private detachExecSocket(): void {
    for (const unsub of this.execUnsubscribers) try { unsub(); } catch {}
    this.execUnsubscribers = [];
    const sock = this.execSocket;
    this.execSocket = undefined;
    if (sock) try { sock.close(); } catch {}
  }

  private async attachExecSocket(useExistingExecId: boolean): Promise<void> {
    this.detachExecSocket();
    const connector = buildSpriteSanitizedEnv({ provider: this.provider, config: this.soloSpritesConfig, baseEnv: this.baseEnv, extraEnv: this.spriteEnv });
    const reattachId = useExistingExecId ? this.execSessionId : undefined;
    const args = [...this.profile.args, ...connector.args];
    if (!reattachId) {
      if (this.initialPromptLaunched && this.nativeResumeArgs?.length) args.push(...this.nativeResumeArgs);
      else if (!this.initialPromptLaunched && this.prompt) args.push(...(this.provider === "opencode" ? ["--prompt", this.prompt] : [this.prompt]));
    }

    this.intentionalDisconnect = false;
    const socket = await this.api.openExecSocket({
      spriteName: this.spriteName,
      command: this.profile.command,
      args,
      cwd: this.remoteCwd ?? this.session.cwd,
      env: connector.env,
      tty: true,
      cols: this.terminal.cols,
      rows: this.terminal.rows,
      ...(reattachId ? { execSessionId: reattachId } : {}),
      ...(!reattachId && this.initialPromptLaunched && this.nativeResumeArgs ? { nativeResumeArgs: this.nativeResumeArgs } : {}),
    });
    this.initialPromptLaunched = true;
    this.execSocket = socket;
    this.reconnectAttempts = 0;
    this.execUnsubscribers.push(
      socket.onSessionId(id => { void this.captureExecSessionId(id); }),
      socket.onData(chunk => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        this.terminalBarrier.dispatch(() => this.handleOutput(text), Buffer.byteLength(text, "utf8"));
      }),
      socket.onExit(exitCode => {
        if (this.execSocket !== socket) return;
        this.terminalBarrier.dispatch(() => this.handleExecExited(exitCode));
      }),
      socket.onClose(() => {
        if (this.execSocket !== socket) return;
        this.handleExecSocketClosed();
      }),
    );
    if (socket.execSessionId && socket.execSessionId !== this.execSessionId) await this.captureExecSessionId(socket.execSessionId);
  }

  private async captureExecSessionId(id: string): Promise<void> {
    if (!id || id === this.execSessionId) return;
    this.execSessionId = id;
    if (this.spriteRecord) this.spriteRecord.execSessionId = id;
    this.append("lifecycle", { event: "sprite-exec-session", spriteName: this.spriteName, execSessionId: id });
    this.persist();
    try { await this.onExecSessionId?.(id); } catch {}
  }

  private handleOutput(data: string): boolean {
    if (!data) return false;
    const arrivedAt = Date.now();
    this.activityEpoch += 1;
    if (this.attention.state === "turn-finished" || this.attention.state === "idle") this.scheduleIdleSleep();
    else this.clearIdleSleepTimer();
    this.pendingOutput += data;
    try {
      this.snapshots.observe(data);
      this.terminal.write(data, () => {
        if (this.state.status === "running") this.screenActivity.noteRenderedOutput(this.screenLines(), this.provider, arrivedAt);
      });
    } catch {
      this.recordingFailure();
    }
    const flushed = this.pendingOutput.length >= 256 * 1024;
    if (flushed) try { this.flushOutputSync(); } catch {}
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        try { this.flushOutputSync(); } catch { return; }
        this.terminal.write("", () => this.checkScreen());
      }, 25);
      this.flushTimer.unref();
    }
    return flushed;
  }

  private handleExecSocketClosed(): void {
    this.execSocket = undefined;
    if (this.intentionalDisconnect || this.sleepingTransition || this.stopped || this.state.status !== "running") {
      this.intentionalDisconnect = false;
      return;
    }
    if (this.spriteState !== "online" || this.reconnectAttempts >= this.maxReconnectAttempts) return;
    const delay = this.reconnectDelayMs * ++this.reconnectAttempts;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.serialize(async () => {
        if (this.stopped || this.sleepingTransition || this.state.status !== "running" || this.spriteState !== "online" || this.execSocket?.isOpen()) return;
        if (this.spriteService) {
          try {
            const latest = await this.spriteService.getRecord(this.session.id);
            if (latest) {
              this.noteSpriteState(latest);
              if (latest.state !== "online") return;
            }
          } catch {}
        }
        try {
          await this.attachExecSocket(Boolean(this.execSessionId));
        } catch (error) {
          if (this.execSessionId && isSpriteExecSessionGoneError(error)) {
            this.execSessionId = undefined;
            if (this.spriteRecord) delete this.spriteRecord.execSessionId;
            try { await this.attachExecSocket(false); } catch { this.handleExecSocketClosed(); }
          } else {
            this.handleExecSocketClosed();
          }
        }
      });
    }, delay);
    this.reconnectTimer.unref();
  }

  private markExited(exitCode: number): void {
    if (this.state.status === "exited" || this.state.status === "recording-error") return;
    this.controlManager.clear();
    this.state = { ...this.state, status: workerLifecycle.transition(this.state.status, "exited"), exitCode, control: null };
    this.publishAttention(applyLifecycle(this.attention, "exited", new Date().toISOString()));
    this.append("lifecycle", { status: "exited", exitCode });
    this.signalIndex.checkpoint(this.journal.seq);
    this.persist();
  }

  private handleExecExited(exitCode: number): void {
    if (this.state.status === "exited" || this.state.status === "recording-error") return;
    this.stopped = true;
    this.intentionalDisconnect = true;
    this.unsubscribeService?.();
    this.unsubscribeService = undefined;
    this.clearTimers();
    try { this.flushOutputSync(); this.markExited(exitCode); } catch { this.recordingFailure(); }
    this.detachExecSocket();
    const finishExit = () => {
      void this.closeServerAndExit(exitCode);
    };
    if (this.spriteState === "online" && this.onIdleSleep) {
      void Promise.resolve(this.onIdleSleep(this.session.id))
        .then(slept => {
          if (slept) {
            this.applySpriteRecord(slept);
            try { this.persist(); } catch {}
          }
        })
        .catch(() => {})
        .finally(finishExit);
      return;
    }
    finishExit();
  }

  private async ensureOnlineAndAttached(): Promise<void> {
    this.clearIdleSleepTimer();
    this.clearReconnectTimer();
    this.activityEpoch += 1;
    const latestRecord = await this.spriteService?.getRecord(this.session.id);
    if (latestRecord?.execSessionId && !this.execSessionId) this.execSessionId = latestRecord.execSessionId;
    const serviceState = latestRecord?.state;
    const serviceBusy = this.spriteService?.isTransitioning?.(this.session.id) ?? false;
    if (this.spriteState !== "online" || (serviceState !== undefined && serviceState !== "online") || serviceBusy) {
      if (this.spriteState === "destroyed" || serviceState === "destroyed") {
        throw new SoloSpriteRefusal("unsupported", `Solo Sprite "${this.spriteName}" is destroyed`);
      }
      if (this.onWakeInput) {
        const woken = await this.onWakeInput(this.session.id);
        if (woken) {
          this.applySpriteRecord(woken);
          if (woken.state === "held" || woken.state === "paused" || woken.state === "destroyed") {
            this.persist();
            throw new SoloSpriteRefusal("unsupported", woken.holdReason ?? `Sprite is ${woken.state}`);
          }
        } else {
          this.spriteState = "online";
        }
      } else {
        this.spriteState = "online";
      }
      this.append("lifecycle", { event: "sprite-woke", spriteName: this.spriteName, spriteState: this.spriteState });
      this.persist();
    }

    if (!this.execSocket || !this.execSocket.isOpen()) {
      try {
        await this.attachExecSocket(Boolean(this.execSessionId));
      } catch (error) {
        if (!this.execSessionId || !isSpriteExecSessionGoneError(error)) throw error;
        this.execSessionId = undefined;
        if (this.spriteRecord) delete this.spriteRecord.execSessionId;
        await this.attachExecSocket(false);
      }
    }
  }

  async start(): Promise<WorkerState> {
    if (this.spriteState === "held" || this.spriteState === "paused" || this.spriteState === "destroyed") {
      throw new SoloSpriteRefusal("unsupported", this.spriteRecord?.holdReason ?? `Solo Sprite "${this.spriteName}" is ${this.spriteState}`);
    }
    await this.attachExecSocket(Boolean(this.execSessionId));
    if (this.state.status !== "starting") return this.getState(false);
    this.state = {
      ...this.state,
      status: workerLifecycle.transition(this.state.status, "running"),
      terminalSize: { cols: this.terminal.cols, rows: this.terminal.rows },
    };
    this.publishAttention(this.attention);
    const runningEvent = this.append("lifecycle", { status: "running", spriteName: this.spriteName, cols: this.terminal.cols, rows: this.terminal.rows });
    this.sizeIndex.append(runningEvent.seq, { cols: this.terminal.cols, rows: this.terminal.rows });
    this.persist();
    if (this.serveSocket && this.workerSocketPath) await this.startSocketServer(this.workerSocketPath);
    return this.getState(false);
  }

  private async startSocketServer(path: string): Promise<void> {
    try { unlinkSync(path); } catch {}
    const server = createServer(socket => {
      this.ipcSockets.add(socket);
      socket.on("close", () => this.ipcSockets.delete(socket));
      socket.setTimeout(5000, () => socket.destroy());
      let data = "";
      socket.on("error", () => {});
      socket.on("data", async chunk => {
        data += chunk;
        if (data.length > 1024 * 1024) return socket.destroy();
        const end = data.indexOf("\n");
        if (end < 0) return;
        socket.pause();
        socket.setTimeout(0);
        try {
          const result = await this.handleRequest(JSON.parse(data.slice(0, end)) as WorkerRequest);
          socket.end(JSON.stringify({ result }) + "\n");
        } catch (error) {
          socket.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error), ...(error instanceof SoloSpriteRefusal ? { code: error.code } : {}) }) + "\n");
        }
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(path, () => { server.off("error", rejectListen); try { chmodSync(path, 0o600); } catch {} resolveListen(); });
    });
    this.server = server;
  }

  private async deliver(request: DeliveryRequest): Promise<Receipt> {
    const digest = soloSpriteRequestDigest(request);
    const previous = this.receipts.get(request.requestId);
    if (previous) {
      if (previous.digest !== digest) throw new Error("Request ID already belongs to different input");
      return { requestId: previous.requestId, state: previous.state, seq: previous.seq };
    }
    this.controlManager.check(request);
    if (this.state.status !== "running") throw new Error("Session is not running");
    if (request.op === "input" && request.force !== true && this.attention.state === "needs-you" && this.attention.prompt && this.blockShown(this.attention.prompt)) {
      throw new SoloSpriteRefusal("prompt-open");
    }
    if (request.op === "input" && request.text.includes("\n") && !this.terminal.modes.bracketedPasteMode) {
      throw new Error("This terminal has not enabled multiline paste. Send one line or use native attach.");
    }
    if (request.op !== "stop") await this.ensureOnlineAndAttached();

    this.flushOutputSync();
    const intent = this.append("input-intent", { ...request });
    const receipt: StoredReceipt = { requestId: request.requestId, state: "uncertain", seq: intent.seq, digest };
    this.receipts.set(request.requestId, receipt);

    if (request.op === "stop") {
      await this.shutdownRuntime(0);
      setImmediate(() => { void this.closeServerAndExit(0); });
    } else {
      const sock = this.execSocket;
      if (!sock || !sock.isOpen()) throw new Error("Sprite exec socket is not open");
      if (request.op === "input") {
        sock.sendInput(this.terminal.modes.bracketedPasteMode ? `\x1b[200~${request.text}\x1b[201~` : request.text);
        if (request.submit) sock.sendInput("\r");
      } else if (request.op === "raw") {
        sock.sendInput(request.text);
      } else {
        sock.sendInput(SOLO_SPRITE_KEY_SEQS[request.key]);
      }
    }

    const result = this.append("input-result", {
      requestId: request.requestId,
      state: "delivered",
      ...(request.op === "input" && request.submit ? { message: request.text } : {}),
    });
    receipt.state = "delivered";
    receipt.seq = result.seq;
    this.controlManager.refresh(request);
    return { requestId: receipt.requestId, state: receipt.state, seq: receipt.seq };
  }

  private async answerPrompt(request: AnswerRequest): Promise<Receipt & { result?: AnswerResult }> {
    const digest = soloSpriteRequestDigest(request);
    const previous = this.receipts.get(request.requestId);
    if (previous) {
      if (previous.digest !== digest || previous.result === undefined) throw new Error("Request ID already belongs to different input");
      return { requestId: previous.requestId, state: previous.state, seq: previous.seq, result: previous.result };
    }
    if (!request.missionManaged) this.controlManager.check(request);
    if (this.state.status !== "running") throw new Error("Session is not running");
    await this.ensureOnlineAndAttached();
    const sock = this.execSocket;
    if (!sock || !sock.isOpen()) throw new Error("Sprite exec socket is not open");

    const prompt = this.attention.prompt;
    if (this.attention.state !== "needs-you" || !prompt || prompt.id !== request.promptId || !prompt.hash) throw new SoloSpriteRefusal("prompt-changed");
    const current = this.screenPrompt();
    if (!current || soloSpriteHashOf(current.fingerprint) !== prompt.hash) throw new SoloSpriteRefusal("prompt-changed");
    const chosen = request.option !== undefined ? current.options[request.option] : current.options.find(o => o.role === "reject-with-feedback");
    if (!chosen) throw new SoloSpriteRefusal("invalid-option");

    this.flushOutputSync();
    const intent = this.append("input-intent", { op: "answer", requestId: request.requestId, promptId: prompt.id, option: chosen.index, ...(request.text !== undefined ? { text: request.text } : {}) });
    const receipt: StoredReceipt = { requestId: request.requestId, state: "uncertain", seq: intent.seq, digest, result: "refused" };
    this.receipts.set(request.requestId, receipt);
    this.answering = prompt.id;
    try {
      const from = current.highlighted ?? 0;
      const arrowSeq = this.terminal.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[";
      if (current.kind === "yes-no") {
        sock.sendInput(chosen.role === "accept" ? "y" : "n");
        await sleep(30);
      } else {
        for (let step = 0; step < Math.abs(chosen.index - from); step++) {
          sock.sendInput(arrowSeq + (chosen.index > from ? "B" : "A"));
          await sleep(30);
        }
      }
      sock.sendInput("\r");
      const result: AnswerResult = "closed";
      if (this.attention.prompt?.id === prompt.id) {
        this.recordSignal({ kind: "prompt-closed", promptId: prompt.id, reason: "answered-here", label: chosen.label }, "host");
      }
      if (request.text !== undefined) {
        sock.sendInput(this.terminal.modes.bracketedPasteMode ? `\x1b[200~${request.text}\x1b[201~` : request.text);
        sock.sendInput("\r");
      }
      this.recordSignal({ kind: "answer", promptId: prompt.id, requestId: request.requestId, option: { index: chosen.index, label: chosen.label }, text: request.text !== undefined, result }, "host");
      const done = this.append("input-result", { requestId: request.requestId, state: "delivered", result });
      receipt.state = "delivered";
      receipt.seq = done.seq;
      receipt.result = result;
      this.controlManager.refresh(request);
      return { requestId: receipt.requestId, state: receipt.state, seq: receipt.seq, result };
    } finally {
      this.answering = undefined;
    }
  }

  getState(includeScreen = false): WorkerState {
    this.controlManager.current();
    const sizeIndexCoveredSeq = this.sizeIndex.coveredSeq(this.journal.seq);
    return { ...this.state, ...(sizeIndexCoveredSeq !== undefined ? { sizeIndexCoveredSeq } : {}), attention: this.attention, seq: this.journal.seq, screen: includeScreen ? this.screen() : "" };
  }

  async snapshot(): Promise<TerminalSnapshot> {
    if (this.state.status === "recording-error") throw new SoloSpriteRefusal("snapshot-unavailable");
    try {
      return await this.withTerminalBarrier(() => ({ ansi: this.snapshots.capture(), seq: this.journal.seq, cols: this.terminal.cols, rows: this.terminal.rows, capturedAt: new Date().toISOString() }));
    } catch { throw new SoloSpriteRefusal("snapshot-unavailable"); }
  }

  async resize(cols: number, rows: number, control: InputControl = {}): Promise<{ ok: true }> {
    if (!isPtyTerminalSize(cols, rows)) throw new Error("Invalid terminal size");
    return await this.serialize(async () => {
      this.controlManager.check(control);
      if (this.state.status === "exited" || this.state.status === "recording-error") throw new Error("Session is not running");
      await this.withTerminalBarrier(
        () => {
          if (this.screenActivity.hasPendingRawOutput()) this.checkScreen();
          this.terminal.resize(cols, rows);
          this.screenActivity.rebaseline(this.screenLines(), this.provider);
          const terminalSize: TerminalSize = { cols: this.terminal.cols, rows: this.terminal.rows };
          if (this.state.terminalSize?.cols !== terminalSize.cols || this.state.terminalSize?.rows !== terminalSize.rows) {
            this.state = { ...this.state, terminalSize };
            const resized = this.append("lifecycle", { event: "resize", cols: terminalSize.cols, rows: terminalSize.rows });
            this.sizeIndex.append(resized.seq, terminalSize);
            this.persist();
          }
          this.controlManager.refresh(control);
        },
        () => { this.execSocket?.resize(cols, rows); },
        () => { this.execSocket?.resize(this.terminal.cols, this.terminal.rows); },
      );
      return { ok: true };
    });
  }

  claimControl(actor: ControlActor, takeover = false): ControlLease | null {
    return this.controlManager.change({ op: "control", action: "claim", actor, ...(takeover ? { takeover } : {}) });
  }
  sendInput(text: string, options: { requestId?: string; submit?: boolean; force?: boolean; control?: InputControl } = {}): Promise<Receipt> {
    return this.handleRequest({ op: "input", requestId: options.requestId ?? randomUUID(), text, submit: options.submit ?? true, ...(options.force ? { force: true } : {}), ...options.control }) as Promise<Receipt>;
  }
  sendRaw(text: string, options: { requestId?: string; control?: InputControl } = {}): Promise<Receipt> {
    return this.handleRequest({ op: "raw", requestId: options.requestId ?? randomUUID(), text, ...options.control }) as Promise<Receipt>;
  }
  async stop(exitCode = 0): Promise<void> {
    await this.serialize(async () => {
      await this.shutdownRuntime(exitCode);
      await this.closeServerAndExit(exitCode);
    });
  }

  private async shutdownRuntime(exitCode: number): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.intentionalDisconnect = true;
    this.unsubscribeService?.();
    this.unsubscribeService = undefined;
    this.clearTimers();
    this.flushOutputSync();
    this.detachExecSocket();
    if (this.spriteState === "online" && this.onIdleSleep) {
      try { const slept = await this.onIdleSleep(this.session.id); if (slept) this.applySpriteRecord(slept); } catch {}
    }
    this.markExited(exitCode);
  }

  private async closeServerAndExit(exitCode: number): Promise<void> {
    if (this.serverClosed) return;
    this.serverClosed = true;
    if (this.server) {
      const srv = this.server;
      this.server = undefined;
      for (const sock of this.ipcSockets) {
        if (!sock.writableLength) sock.destroy();
        else sock.once("finish", () => sock.destroy());
      }
      await new Promise<void>(resolveClose => srv.close(() => resolveClose()));
    }
    if (this.workerSocketPath) try { unlinkSync(this.workerSocketPath); } catch {}
    this.onExit?.(exitCode);
  }

  async handleRequest(request: WorkerRequest): Promise<unknown> {
    if (request.op === "state") return this.getState(Boolean(request.screen));
    if (request.op === "snapshot") return await this.serialize(() => this.snapshot());
    if (request.op === "control") return this.controlManager.change(request);
    if (request.op === "resize") return await this.resize(request.cols, request.rows, request);
    if (request.op === "answer") return await this.serialize(() => { if (this.state.status === "recording-error") throw new Error("Recording failed"); return this.answerPrompt(request); });
    if (request.op === "input" || request.op === "raw" || request.op === "key" || request.op === "stop") return await this.serialize(() => this.deliver(request));
    throw new SoloSpriteRefusal("unsupported");
  }
}

export async function runSoloSpriteWorkerFromStdin(
  stdin: NodeJS.ReadableStream = process.stdin,
  createApi: (config: SoloSpritesConfig) => SpritesApiClient = config =>
    new HttpSpritesApiClient({ apiBaseUrl: config.apiBaseUrl, apiTokenFile: config.apiTokenFile, orgSlug: config.orgSlug }),
  options?: { onExit?: (code: number) => void; registerSignalHandlers?: boolean },
): Promise<SoloSpriteSessionRuntime> {
  let raw = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    raw += chunk;
    if (raw.length > 256 * 1024) throw new Error("Invalid Solo Sprite bootstrap payload");
  }
  const bootstrap = JSON.parse(raw) as SoloSpriteWorkerBootstrap;
  resolveBootstrapExecutionIdentity(bootstrap);
  const key = Buffer.from(bootstrap.key, "base64");
  bootstrap.key = "";
  const record = bootstrap.spriteRecord;
  if (!record) throw new Error("Solo Sprite worker bootstrap requires host-provisioned spriteRecord");
  if (record.state === "held" || record.state === "destroyed") {
    throw new SoloSpriteRefusal("unsupported", record.holdReason ?? `Solo Sprite admission is ${record.state}`);
  }
  if (Boolean(bootstrap.controlSocketPath) !== Boolean(bootstrap.controlToken)) {
    throw new Error("Solo Sprite worker bootstrap requires both controlSocketPath and controlToken");
  }
  const spriteService =
    bootstrap.controlSocketPath && bootstrap.controlToken
      ? new RemoteSoloSpriteServiceProxy({ socketPath: bootstrap.controlSocketPath, token: bootstrap.controlToken })
      : undefined;
  const api = createApi(bootstrap.soloSprites);

  const runtime = new SoloSpriteSessionRuntime({
    session: bootstrap.session, profile: bootstrap.profile, stateDir: bootstrap.stateDir, key, prompt: bootstrap.prompt,
    spriteName: record.spriteName, spriteRecord: record, api, soloSpritesConfig: bootstrap.soloSprites, spriteService,
    runDir: bootstrap.runDir, socketDir: bootstrap.socketDir, serveSocket: true, cols: bootstrap.cols, rows: bootstrap.rows,
    idleAfterMs: bootstrap.attention.idleAfterMs, limitConfirmMs: bootstrap.attention.limitConfirmMs,
    idleReleaseAfterMs: bootstrap.soloSprites.idleReleaseAfterMs, nativeResumeArgs: bootstrap.nativeResumeArgs,
    remoteCwd: bootstrap.remoteCwd, spriteEnv: bootstrap.spriteEnv, onExit: options?.onExit ?? (code => process.exit(code)),
  });

  if (options?.registerSignalHandlers !== false) {
    const shutdown = () => { void runtime.stop(0); };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }
  await runtime.start();
  return runtime;
}

function isDirectEntry(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl)); }
  catch { return resolve(entry) === resolve(fileURLToPath(moduleUrl)); }
}

if (isDirectEntry(import.meta.url)) {
  void runSoloSpriteWorkerFromStdin().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exit(1);
  });
}
