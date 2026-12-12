import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  encodeLine, helloSchema, hookReplySchema, hostFrameSchema, JsonLines, MAX_LINE_BYTES, runnerFrameSchema, welcomeSchema,
  type HookReply, type HookRequest, type HostCommand, type HostFrame, type OutRecord, type Welcome,
} from "./link-protocol.js";

export interface SpriteLinkOptions {
  open: (signal: AbortSignal) => Duplex | Promise<Duplex>;
  outFrom: number;
  onRecord: (record: OutRecord) => void | Promise<void>;
  onHook: (request: HookRequest, signal: AbortSignal) => Promise<HookReply>;
  onState?: (state: "up" | "down", error?: unknown) => void;
}

interface CachedReply {
  reply: HookReply;
  sent?: number;
}

export class SpriteLinkClient {
  private readonly stop = new AbortController();
  private readonly jobs = new Map<string, AbortController>();
  private readonly replies = new Map<string, CachedReply | null>();
  private readonly queue = new Map<number, HostFrame>();
  private delivered = Promise.resolve();
  private stream?: Duplex;
  private online = false;
  private initialized = false;
  private acknowledged = 0;
  private sent = 0;
  private cursor: number;

  constructor(private readonly options: SpriteLinkOptions) {
    this.cursor = helloSchema.parse({ hello: { outFrom: options.outFrom, inNext: 1 } }).hello.outFrom;
    void this.connect();
  }

  write(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const chunkSize = 256 * 1024;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      this.enqueue({ k: "i", d: bytes.subarray(i, i + chunkSize).toString("base64") });
    }
  }

  resize(cols: number, rows: number): void { this.enqueue({ k: "z", cols, rows }); }
  signal(signal: string): void { this.enqueue({ k: "s", signal }); }
  relaunch(argv: string[]): void { this.enqueue({ k: "relaunch", argv }); }

  close(): void {
    this.stop.abort();
    this.stream?.destroy();
    for (const job of this.jobs.values()) job.abort();
    this.jobs.clear();
    this.replies.clear();
    this.queue.clear();
  }

  private enqueue(command: HostCommand): number {
    if (this.stop.signal.aborted) throw new Error("Sprite link closed");
    const n = this.acknowledged + this.queue.size + 1;
    const frame = hostFrameSchema.parse({ ...command, n });
    encodeLine(frame);
    this.queue.set(n, frame);
    this.flush();
    return n;
  }

  private flush() {
    const stream = this.stream;
    while (this.online && stream && !stream.destroyed && !stream.writableNeedDrain) {
      const frame = this.queue.get(this.sent + 1);
      if (!frame) return;
      stream.write(encodeLine(frame));
      this.sent = frame.n;
    }
  }

  private acknowledge(n: number) {
    if (n < this.acknowledged || n > this.sent) throw new Error("Invalid Sprite input acknowledgment");
    while (this.acknowledged < n) this.queue.delete(++this.acknowledged);
  }

  private welcome({ hello: { lastApplied, pending } }: Welcome) {
    if (!this.initialized) {
      const unsent = [...this.queue.values()];
      this.queue.clear();
      this.acknowledged = lastApplied;
      for (const frame of unsent) this.enqueue(frame);
      this.initialized = true;
    } else this.acknowledge(lastApplied);
    this.sent = lastApplied;
    const waiting = new Set(pending.map(frame => frame.id));
    for (const id of this.jobs.keys()) if (!waiting.has(id)) this.cancel(id);
    for (const id of this.replies.keys()) if (!waiting.has(id)) this.replies.set(id, null);
    this.online = true;
    this.flush();
    for (const frame of pending) this.hook(frame);
    this.options.onState?.("up");
  }

  private cancel(id: string) {
    this.jobs.get(id)?.abort();
    this.jobs.delete(id);
    this.replies.set(id, null);
  }

  private answer(id: string, cached: CachedReply) {
    if (!this.online || (cached.sent !== undefined && cached.sent > this.acknowledged)) return;
    cached.sent = this.enqueue({ k: "hr", id, ...cached.reply });
  }

  private hook(frame: HookRequest) {
    if (this.jobs.has(frame.id)) return;
    const sent = this.replies.get(frame.id)?.sent;
    if (sent !== undefined && sent > this.acknowledged) return;
    const stream = this.stream;
    setImmediate(() => {
      if (!this.online || stream !== this.stream || stream?.destroyed || this.jobs.has(frame.id)) return;
      const cached = this.replies.get(frame.id);
      if (cached === null) return;
      if (cached) return this.answer(frame.id, cached);
      const job = new AbortController();
      this.jobs.set(frame.id, job);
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
    this.jobs.delete(id);
    const cached = { reply };
    this.replies.set(id, cached);
    this.answer(id, cached);
  }

  private async receive(stream: Duplex) {
    const lines = new JsonLines();
    let next = this.cursor + 1;
    let buffered = 0;
    stream.on("drain", () => this.flush());
    stream.write(encodeLine({ hello: { outFrom: this.cursor, inNext: this.acknowledged + 1 } }));
    for await (const bytes of stream) {
      for (const value of lines.push(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes))) {
        if (this.stop.signal.aborted || stream.destroyed) return;
        if (!this.online) {
          this.welcome(welcomeSchema.parse(value));
          continue;
        }
        const frame = runnerFrameSchema.parse(value);
        if ("ack" in frame) this.acknowledge(frame.ack);
        else if (frame.k === "h") this.hook(frame);
        else if (frame.k === "hc") this.cancel(frame.id);
        else if (frame.n >= next) {
          if (frame.n !== next) throw new Error("Gap in Sprite output");
          const n = next++;
          const size = 128 + (frame.k === "o" ? frame.d.length : 0);
          buffered += size;
          this.delivered = this.delivered.then(async () => {
            if (stream.destroyed || this.stop.signal.aborted) return;
            await this.options.onRecord(frame);
            this.cursor = n;
            buffered -= size;
          }).catch(error => { stream.destroy(error); });
        }
      }
      if (buffered >= MAX_LINE_BYTES) await this.delivered;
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
        if (!signal.aborted) this.options.onState?.("down", failure);
      }
      if (signal.aborted) return;
      await this.delivered;
      await delay(backoff, undefined, { signal }).catch(() => {});
      backoff = Math.min(5000, backoff * 2);
    }
  }
}
