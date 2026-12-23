import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  encodeLine, errorSchema, helloSchema, hookReplySchema, hostFrameSchema, JsonLines, MAX_LINE_BYTES, runnerFrameSchema,
  LINK_VERSION, PING_MS, pongSchema, signalSchema, SILENCE_MS, versionError, welcomeSchema,
  type HookReply, type HookRequest, type HostCommand, type HostFrame, type OutRecord, type Welcome,
} from "./link-protocol.js";

export type SpriteLinkState =
  | { state: "up" }
  | { state: "down"; error?: unknown }
  | { state: "error" | "failed"; code: string; message: string };

export interface FrameReceipt {
  numbered(n: number): void;
  applied(): void;
  current?(): boolean;
  replay?(lastOut?: number, unseenHook?: boolean): boolean;
}

interface Queued {
  frame: HostFrame;
  receipt?: FrameReceipt;
}

function stale({ frame, receipt }: Queued) {
  return frame.k === "i" && receipt?.current?.() === false;
}

export interface SpriteLinkOptions {
  onWelcome?: (lastApplied: number) => void;
  open: (signal: AbortSignal) => Duplex | Promise<Duplex>;
  outFrom: number;
  epoch: number;
  pingMs?: number;
  silenceMs?: number;
  onRecord: (record: OutRecord) => void | Promise<void>;
  onHook: (request: HookRequest, signal: AbortSignal) => Promise<HookReply>;
  onState?: (event: SpriteLinkState) => void;
}

export class SpriteLinkClient {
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
  private screenVersion = 0;
  private readonly epoch: number;
  private readonly instance = randomUUID();
  private rejected?: { frame: number | "hello" | "ping"; count: number };

  constructor(private readonly options: SpriteLinkOptions) {
    const { epoch, outFrom } = helloSchema.shape.hello.shape;
    this.epoch = epoch.parse(options.epoch);
    this.cursor = outFrom.parse(options.outFrom);
    const ping = options.pingMs ?? PING_MS;
    const silence = options.silenceMs ?? SILENCE_MS;
    if (!Number.isSafeInteger(ping) || ping < 1 || !Number.isSafeInteger(silence) || silence < 2 * ping || silence > 0x7fffffff) {
      throw new Error("Invalid Sprite heartbeat interval");
    }
    void this.connect();
  }

  get connected() { return this.online && !!this.stream && !this.stream.destroyed && !this.stop.signal.aborted; }
  get screenCursor() { return this.tail !== undefined && this.cursor >= this.tail ? this.cursor : undefined; }
  get inputGeneration() { return this.screenCursor !== undefined && this.cursor === this.received ? this.screenVersion : undefined; }
  get answerGeneration() { return this.connected && this.inputGeneration !== undefined ? this.generation : undefined; }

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

  close(): void {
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
      const entry = this.queue.get(this.sent + 1);
      if (!entry) return;
      if (stale(entry)) {
        this.withhold(entry);
        continue;
      }
      stream.write(encodeLine(entry.frame));
      this.sent = entry.frame.n;
    }
  }

  private withhold(first: Queued) {
    const kept = new Map<number, Queued>();
    for (const entry of this.queue.values()) {
      const { frame, receipt } = entry;
      if (entry === first || (frame.n > this.sent && stale(entry))) continue;
      const n = this.acknowledged + kept.size + 1;
      if (n !== frame.n) receipt?.numbered(n);
      frame.n = n;
      kept.set(n, entry);
    }
    this.queue = kept;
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

  private welcome({ hello: { lastApplied, lastOut, pending } }: Welcome) {
    if (lastOut !== undefined && lastOut < this.cursor) throw new Error("Invalid Sprite output cursor");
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
    const unseen = pending.some(({ id }) => !this.jobs.has(id) && !this.replies.has(id));
    for (const id of this.jobs.keys()) if (!waiting.has(id)) this.cancel(id);
    for (const id of this.replies.keys()) if (!waiting.has(id)) this.replies.delete(id);
    const unsent = new Map<number, Queued>();
    for (const entry of this.queue.values()) {
      const { frame, receipt } = entry;
      if ((frame.k === "hr" && !waiting.has(frame.id)) ||
          (frame.k === "i" && receipt?.replay && !receipt.replay(lastOut, unseen))) {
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

  private async read(stream: Duplex, silence: NodeJS.Timeout) {
    const lines = new JsonLines();
    let next = this.cursor + 1;
    let buffered = 0;
    stream.on("drain", () => this.flush());
    stream.write(encodeLine({ hello: {
      v: LINK_VERSION, epoch: this.epoch, instance: this.instance, outFrom: this.cursor, inNext: this.acknowledged + 1,
    } }));
    for await (const bytes of stream) {
      silence.refresh();
      const requests = new Map<string, HookRequest>();
      for (const value of lines.push(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))) {
        if (this.stop.signal.aborted || stream.destroyed) return;
        if (!this.online) {
          if (pongSchema.safeParse(value).success) continue;
          const welcome = welcomeSchema.safeParse(value);
          if (!welcome.success) {
            if (welcome.error.issues.some(issue => issue.path.at(-1) === "v")) return this.reject(versionError);
            return this.reject(errorSchema.parse(value).e);
          }
          this.welcome(welcome.data);
          for (const frame of welcome.data.hello.pending) requests.set(frame.id, frame);
          continue;
        }
        const frame = runnerFrameSchema.parse(value);
        if ("e" in frame) return this.reject(frame.e);
        if ("q" in frame) {
          if (this.rejected?.frame === "ping") this.rejected = undefined;
        } else if ("ack" in frame) this.acknowledge(frame.ack);
        else if (frame.k === "h") requests.set(frame.id, frame);
        else if (frame.k === "hc") {
          requests.delete(frame.id);
          this.cancel(frame.id);
        }
        else if (frame.n >= next) {
          if (frame.n !== next) throw new Error("Gap in Sprite output");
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
      let failure: unknown;
      try {
        this.stream = await this.options.open(signal);
        if (!signal.aborted) await this.receive(this.stream);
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
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(5000, backoff * 2);
    }
  }
}
