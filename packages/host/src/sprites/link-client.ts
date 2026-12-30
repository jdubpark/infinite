import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import {
  encodeLine, errorSchema, helloV2Schema, hookReplySchema, hostFrameSchema, JsonLines, LEGACY_LINK_VERSION,
  LINK_VERSION, MAX_LINE_BYTES, PING_MS, pongSchema, runnerFrameSchema, signalSchema, SILENCE_MS, versionErrorFor,
  welcomeV2Schema, welcomeV3Schema,
  type HookReply, type HookRequest, type HostCommand, type HostFrame, type OutRecord, type WatchdogAckFrame,
  type Welcome, type WelcomeV3,
} from "./link-protocol.js";

export type SpriteLinkState =
  | { state: "up" }
  | { state: "down"; error?: unknown }
  | { state: "error" | "failed"; code: string; message: string };

export interface FrameReceipt {
  numbered(n: number): void;
  applied(): void;
  replay?(lastOut?: number): boolean;
}

interface Queued {
  frame: HostFrame;
  receipt?: FrameReceipt;
}

export interface SpriteLinkTraceContext {
  spriteName: string;
  sessionId: string;
  runId: string;
  memberId: string;
}

export interface SpriteLinkOptions {
  linkVersion?: 2 | 3;
  onWelcome?: (lastApplied: number) => void;
  onWelcomeV3?: (welcome: WelcomeV3["hello"]) => void;
  onWatchdogAck?: (ack: WatchdogAckFrame["wda"], generation: number) => void;
  onReplayComplete?: (generation: number) => void;
  open: (signal: AbortSignal) => Duplex | Promise<Duplex>;
  outFrom: number;
  epoch: number;
  pingMs?: number;
  silenceMs?: number;
  onRecord: (record: OutRecord) => void | Promise<void>;
  onHook: (request: HookRequest, signal: AbortSignal) => Promise<HookReply>;
  onState?: (event: SpriteLinkState) => void;
  tracer?: ConformanceTracer;
  traceContext?: SpriteLinkTraceContext;
}

export interface WatchdogGrantInput {
  grantSeq: number;
  attempt: number;
  guestBoot: string;
  disconnectBudgetMs: number;
  inactivityBudgetMs: number;
  resetInactivity?: boolean;
}

export class SpriteLinkClient {
  private readonly options: SpriteLinkOptions;
  protected linkVersion: 2 | 3;
  private readonly tracer: ConformanceTracer;
  private readonly stop = new AbortController();
  private readonly jobs = new Map<string, AbortController>();
  private readonly replies = new Map<string, HookReply | "queued">();
  private queue = new Map<number, Queued>();
  private delivered = Promise.resolve();
  private stream?: Duplex;
  private online = false;
  private initialized = false;
  private acknowledged = 0;
  private sent = 0;
  private cursor: number;
  private tail?: number;
  private received = 0;
  private generation = 0;
  private replayNotifiedGeneration = 0;
  private screenVersion = 0;
  private lastTransportMs = 0;
  private readonly epoch: number;
  private readonly instance = randomUUID();
  private rejected?: { frame: number | "hello" | "ping"; count: number };
  private guestBoot?: string;
  private attempt = 1;
  private pausedForHalt = false;
  private haltResume?: () => void;

  constructor(options: SpriteLinkOptions) {
    this.options = options;
    this.linkVersion = options.linkVersion ?? LEGACY_LINK_VERSION;
    this.tracer = options.tracer ?? NOOP_TRACER;
    const { epoch, outFrom } = helloV2Schema.shape.hello.shape;
    this.epoch = epoch.parse(options.epoch);
    this.cursor = outFrom.parse(options.outFrom);
    const ping = options.pingMs ?? PING_MS;
    const silence = options.silenceMs ?? SILENCE_MS;
    if (!Number.isSafeInteger(ping) || ping < 1 || !Number.isSafeInteger(silence) || silence < 2 * ping || silence > 0x7fffffff) {
      throw new Error("Invalid Sprite heartbeat interval");
    }
    queueMicrotask(() => {
      if (!this.stop.signal.aborted) void this.connect();
    });
  }

  get protocolVersion(): 2 | 3 { return this.linkVersion; }
  get clientInstance(): string { return this.instance; }
  get currentEpoch(): number { return this.epoch; }
  get currentGuestBoot(): string | undefined { return this.guestBoot; }
  get currentAttempt(): number { return this.attempt; }
  get linkGeneration(): number { return this.generation; }
  get lastTransportActivityMs(): number { return this.lastTransportMs; }
  get connected() { return this.online && !!this.stream && !this.stream.destroyed && !this.stop.signal.aborted; }
  get screenCursor() { return this.tail !== undefined && this.cursor >= this.tail ? this.cursor : undefined; }
  get inputGeneration() { return this.screenCursor !== undefined && this.cursor === this.received ? this.screenVersion : undefined; }
  get answerGeneration() { return this.connected && this.inputGeneration !== undefined ? this.generation : undefined; }
  get writesNow() { return this.connected && this.sent === this.acknowledged + this.queue.size && !this.stream?.writableNeedDrain; }

  async prepareInput(prompt: () => string | undefined) {
    if (this.screenCursor === undefined || this.cursor === this.received || !this.connected) return this.inputGeneration;
    const generation = this.generation, before = prompt();
    await this.delivered;
    return generation === this.generation && before === prompt() ? this.inputGeneration : undefined;
  }

  write(data: string | Uint8Array, receipt?: FrameReceipt): void {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const chunkSize = 256 * 1024;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      this.enqueue({ k: "i", d: bytes.subarray(i, i + chunkSize).toString("base64") },
        i + chunkSize >= bytes.length ? receipt : undefined);
    }
  }

  resize(cols: number, rows: number): void { this.enqueue({ k: "z", cols, rows }); }
  signal(signal: string, receipt?: FrameReceipt): void {
    this.enqueue({ k: "s", signal: signalSchema.shape.signal.parse(signal) }, receipt);
  }
  relaunch(argv: string[]): void { this.enqueue({ k: "relaunch", argv }); }

  sendWatchdogGrant(input: WatchdogGrantInput): boolean {
    if (this.linkVersion !== LINK_VERSION || !this.connected) return false;
    this.enqueue({
      k: "wd",
      grantSeq: input.grantSeq,
      attempt: input.attempt,
      guestBoot: input.guestBoot,
      epoch: this.epoch,
      instance: this.instance,
      disconnectBudgetMs: input.disconnectBudgetMs,
      inactivityBudgetMs: input.inactivityBudgetMs,
      ...(input.resetInactivity !== undefined ? { resetInactivity: input.resetInactivity } : {}),
    });
    if (this.tracer.enabled) {
      this.tracer.record("sprite-substrate", this.options.traceContext?.spriteName ?? "sprite", "watchdog.grant-sent", {
        spriteName: this.options.traceContext?.spriteName ?? "sprite",
        sessionId: this.options.traceContext?.sessionId ?? "session",
        attempt: input.attempt,
        guestBoot: input.guestBoot,
        epoch: this.epoch,
        instance: this.instance,
        grantSeq: input.grantSeq,
        disconnectBudgetMs: input.disconnectBudgetMs,
        inactivityBudgetMs: input.inactivityBudgetMs,
        resetInactivity: input.resetInactivity === true,
      });
    }
    return true;
  }

  pauseForHalt(): void {
    this.pausedForHalt = true;
    this.online = false;
    for (const job of this.jobs.values()) job.abort();
    this.jobs.clear();
    this.stream?.destroy();
    this.stream = undefined;
  }

  resumeForHaltReplay(): void {
    if (!this.pausedForHalt) return;
    this.pausedForHalt = false;
    const resume = this.haltResume;
    this.haltResume = undefined;
    resume?.();
  }

  close(): void {
    this.pausedForHalt = false;
    const resume = this.haltResume;
    this.haltResume = undefined;
    resume?.();
    this.stop.abort();
    this.stream?.destroy();
    for (const job of this.jobs.values()) job.abort();
    this.jobs.clear();
    this.replies.clear();
    this.queue.clear();
  }

  private enqueue(command: HostCommand, receipt?: FrameReceipt): void {
    if (this.stop.signal.aborted) throw new Error("Sprite link closed");
    const n = this.acknowledged + this.queue.size + 1;
    const frame = hostFrameSchema.parse({ ...command, n });
    encodeLine(frame);
    if (this.initialized) receipt?.numbered(n);
    this.queue.set(n, { frame, receipt });
    this.flush();
  }

  private flush() {
    const stream = this.stream;
    while (this.online && stream && !stream.destroyed && !stream.writableNeedDrain) {
      const frame = this.queue.get(this.sent + 1)?.frame;
      if (!frame) return;
      stream.write(encodeLine(frame));
      this.sent = frame.n;
    }
  }

  private acknowledge(n: number) {
    if (n < this.acknowledged || n > this.sent) throw new Error("Invalid Sprite input acknowledgment");
    while (this.acknowledged < n) {
      const entry = this.queue.get(this.acknowledged + 1);
      entry?.receipt?.applied();
      const frame = entry?.frame;
      this.acknowledged++;
      if (frame?.k === "hr") this.replies.delete(frame.id);
      this.queue.delete(this.acknowledged);
    }
  }

  private maybeNotifyReplayComplete() {
    if (!this.online || this.replayNotifiedGeneration === this.generation) return;
    if (this.tail === undefined || this.cursor >= this.tail) {
      this.replayNotifiedGeneration = this.generation;
      this.options.onReplayComplete?.(this.generation);
    }
  }

  private welcome({ hello: { lastApplied, lastOut, pending } }: Welcome) {
    if (lastOut !== undefined && lastOut < this.cursor) throw new Error("Invalid Sprite output cursor");
    this.lastTransportMs = Date.now();
    this.tail = lastOut;
    this.received = this.cursor;
    this.generation++;
    this.screenVersion++;
    if (this.initialized) this.acknowledge(lastApplied);
    else {
      this.options.onWelcome?.(lastApplied);
      this.acknowledged = lastApplied;
    }
    if (this.rejected?.frame === "hello") this.rejected = undefined;
    this.sent = lastApplied;
    const waiting = new Set(pending.map(frame => frame.id));
    for (const id of this.jobs.keys()) if (!waiting.has(id)) this.cancel(id);
    for (const id of this.replies.keys()) if (!waiting.has(id)) this.replies.delete(id);
    const unsent = new Map<number, Queued>();
    for (const entry of this.queue.values()) {
      const { frame, receipt } = entry;
      if (frame.k === "wd"
          || (frame.k === "hr" && !waiting.has(frame.id))
          || (frame.k === "i" && receipt?.replay && !receipt.replay(lastOut))) {
        if (this.rejected?.frame === frame.n) this.rejected = undefined;
        continue;
      }
      const n = lastApplied + unsent.size + 1;
      if (!this.initialized || n !== frame.n) receipt?.numbered(n);
      frame.n = n;
      unsent.set(n, entry);
    }
    this.queue = unsent;
    this.initialized = true;
    this.online = true;
    this.flush();
    this.options.onState?.({ state: "up" });
    this.maybeNotifyReplayComplete();
  }

  private cancel(id: string) {
    this.jobs.get(id)?.abort();
    this.jobs.delete(id);
    this.replies.delete(id);
  }

  private answer(id: string, reply: HookReply) {
    this.jobs.delete(id);
    if (!this.online || this.stream?.destroyed) {
      this.replies.set(id, reply);
      return;
    }
    this.replies.set(id, "queued");
    this.enqueue({ k: "hr", id, ...reply });
  }

  private hook(frame: HookRequest) {
    const { id } = frame;
    const cached = this.replies.get(id);
    if (cached === "queued" || this.jobs.has(id)) return;
    const job = new AbortController();
    this.jobs.set(id, job);
    setImmediate(() => {
      if (job.signal.aborted) return;
      if (!this.online || this.stream?.destroyed) {
        this.jobs.delete(id);
        return;
      }
      if (cached) return this.answer(id, cached);
      void this.handle(frame, job);
    });
  }

  private async handle(frame: HookRequest, job: AbortController) {
    const id = frame.id;
    let reply: HookReply;
    try {
      reply = hookReplySchema.parse(await this.options.onHook(frame, job.signal));
      encodeLine({ k: "hr", n: Number.MAX_SAFE_INTEGER, id, ...reply });
    } catch {
      reply = { status: 500, type: "", body: "" };
    }
    if (job.signal.aborted) return;
    this.answer(id, reply);
  }

  private reject(error: { code: string; message: string }) {
    const input = this.sent > this.acknowledged ? this.acknowledged + 1 : "ping";
    const frame = this.online ? input : "hello";
    const count = this.rejected?.frame === frame ? this.rejected.count + 1 : 1;
    this.rejected = { frame, count };
    this.options.onState?.({ state: "error", ...error });
    if (count >= 3) {
      this.close();
      this.options.onState?.({ state: "failed", ...error });
    }
  }

  private async receive(stream: Duplex) {
    const silence = setTimeout(() => {
      if (stream.readableLength) silence.refresh();
      else stream.destroy(new Error("Sprite link timed out"));
    }, this.options.silenceMs ?? SILENCE_MS);
    const ping = setInterval(() => {
      if (!stream.destroyed && !stream.writableNeedDrain) stream.write(encodeLine({ p: Date.now() }));
    }, this.options.pingMs ?? PING_MS);
    const clear = () => { clearTimeout(silence); clearInterval(ping); };
    stream.once("close", clear);
    try {
      await this.read(stream, silence);
    } finally {
      clear();
    }
  }

  private writeHello(stream: Duplex): void {
    if (this.linkVersion === LINK_VERSION) {
      stream.write(encodeLine({
        hello: {
          v: LINK_VERSION,
          epoch: this.epoch,
          instance: this.instance,
          outFrom: this.cursor,
          inNext: this.acknowledged + 1,
          caps: ["watchdog"],
        },
      }));
      return;
    }
    stream.write(encodeLine({
      hello: {
        v: LEGACY_LINK_VERSION,
        epoch: this.epoch,
        instance: this.instance,
        outFrom: this.cursor,
        inNext: this.acknowledged + 1,
      },
    }));
  }

  protected handleProtocolError(error: { code: string; message: string }): void {
    this.reject(error);
  }

  private handleWelcomeFrame(value: unknown, requests: Map<string, HookRequest>): boolean {
    if (this.linkVersion === LINK_VERSION) {
      const welcome = welcomeV3Schema.safeParse(value);
      if (!welcome.success) {
        const err = errorSchema.safeParse(value);
        if (err.success) {
          this.handleProtocolError(err.data.e);
          return false;
        }
        this.handleProtocolError(versionErrorFor(LINK_VERSION));
        return false;
      }
      if (!welcome.data.hello.caps.includes("watchdog")) {
        this.handleProtocolError(versionErrorFor(LINK_VERSION));
        return false;
      }
      this.guestBoot = welcome.data.hello.guestBoot;
      this.attempt = welcome.data.hello.attempt;
      if (this.tracer.enabled) {
        this.tracer.record("sprite-substrate", this.options.traceContext?.spriteName ?? "sprite", "watchdog.negotiated", {
          spriteName: this.options.traceContext?.spriteName ?? "sprite",
          sessionId: this.options.traceContext?.sessionId ?? "session",
          runId: this.options.traceContext?.runId ?? "run",
          memberId: this.options.traceContext?.memberId ?? "member",
          protocolVersion: LINK_VERSION,
          caps: welcome.data.hello.caps.join(","),
          attempt: welcome.data.hello.attempt,
          guestBoot: welcome.data.hello.guestBoot,
          epoch: this.epoch,
          instance: this.instance,
        });
      }
      this.options.onWelcomeV3?.(welcome.data.hello);
      this.welcome(welcome.data);
      for (const frame of welcome.data.hello.pending) requests.set(frame.id, frame);
      return true;
    }
    const welcome = welcomeV2Schema.safeParse(value);
    if (!welcome.success) {
      if (welcome.error.issues.some(issue => issue.path.at(-1) === "v")) {
        this.reject(versionErrorFor(LEGACY_LINK_VERSION));
        return false;
      }
      this.reject(errorSchema.parse(value).e);
      return false;
    }
    if (this.tracer.enabled) {
      this.tracer.record("sprite-substrate", this.options.traceContext?.spriteName ?? "sprite", "watchdog.negotiated", {
        spriteName: this.options.traceContext?.spriteName ?? "sprite",
        sessionId: this.options.traceContext?.sessionId ?? "session",
        runId: this.options.traceContext?.runId ?? "run",
        memberId: this.options.traceContext?.memberId ?? "member",
        protocolVersion: LEGACY_LINK_VERSION,
        caps: "none",
        attempt: 1,
        guestBoot: "legacy-v2",
        epoch: this.epoch,
        instance: this.instance,
      });
    }
    this.welcome(welcome.data);
    for (const frame of welcome.data.hello.pending) requests.set(frame.id, frame);
    return true;
  }

  private async read(stream: Duplex, silence: NodeJS.Timeout) {
    const lines = new JsonLines();
    let next = this.cursor + 1;
    let buffered = 0;
    stream.on("drain", () => this.flush());
    this.writeHello(stream);
    for await (const bytes of stream) {
      silence.refresh();
      const requests = new Map<string, HookRequest>();
      for (const value of lines.push(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))) {
        if (this.stop.signal.aborted || stream.destroyed) return;
        if (!this.online) {
          if (pongSchema.safeParse(value).success) continue;
          if (!this.handleWelcomeFrame(value, requests)) return;
          continue;
        }
        const frame = runnerFrameSchema.parse(value);
        if ("e" in frame) return this.reject(frame.e);
        if ("q" in frame) {
          this.lastTransportMs = Date.now();
          if (this.rejected?.frame === "ping") this.rejected = undefined;
        } else if ("ack" in frame) {
          this.lastTransportMs = Date.now();
          this.acknowledge(frame.ack);
        } else if ("wda" in frame) {
          this.lastTransportMs = Date.now();
          this.options.onWatchdogAck?.(frame.wda, this.generation);
        } else if (frame.k === "h") {
          this.lastTransportMs = Date.now();
          requests.set(frame.id, frame);
        } else if (frame.k === "hc") {
          this.lastTransportMs = Date.now();
          requests.delete(frame.id);
          this.cancel(frame.id);
        } else if (frame.n >= next) {
          this.lastTransportMs = Date.now();
          if (frame.n !== next) throw new Error("Gap in Sprite output");
          if (frame.k === "started" && frame.attempt !== undefined) this.attempt = frame.attempt;
          const n = next++;
          this.received = n;
          if (this.tail !== undefined && this.cursor < this.tail) this.tail = Math.max(this.tail, n);
          const size = 128 + (frame.k === "o" ? frame.d.length : 0);
          buffered += size;
          this.delivered = this.delivered.then(async () => {
            if (stream.destroyed || this.stop.signal.aborted) return;
            await this.options.onRecord(frame);
            this.cursor = n;
            this.screenVersion++;
            buffered -= size;
            this.maybeNotifyReplayComplete();
          }).catch(error => { stream.destroy(error); });
        }
      }
      if (buffered >= MAX_LINE_BYTES) await this.delivered;
      if (!stream.destroyed && !this.stop.signal.aborted) {
        for (const frame of requests.values()) this.hook(frame);
      }
    }
    lines.finish();
  }

  private async connect() {
    const { signal } = this.stop;
    let backoff = 50;
    while (!signal.aborted) {
      if (this.pausedForHalt) {
        await new Promise<void>(resolve => { this.haltResume = resolve; });
        continue;
      }
      let failure: unknown;
      try {
        this.stream = await this.options.open(signal);
        if (!signal.aborted && !this.pausedForHalt) await this.receive(this.stream);
      } catch (error) {
        failure = error;
      } finally {
        if (this.online) backoff = 50;
        this.online = false;
        this.stream?.destroy();
        this.stream = undefined;
        if (!signal.aborted) this.options.onState?.({ state: "down", error: failure });
      }
      if (signal.aborted) return;
      await this.delivered;
      if (this.pausedForHalt) continue;
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(5000, backoff * 2);
    }
  }
}
