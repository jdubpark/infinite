import { NOOP_TRACER, type ConformanceTracer } from "../conformance/trace.js";
import { request } from "node:http";
import { Duplex } from "node:stream";
import type { CodexReviewLink } from "./codex-link.js";
import type { CodexReviewerConfig } from "./codex-runtime.js";
import { HttpSpritesApi } from "./api.js";
import { lockMember, SpriteLockdownError } from "./guest-boot.js";
import { RUNNER } from "./launch-guest.js";
import { SpriteLedger } from "./ledger.js";
import { SpriteLinkClient, type FrameReceipt, type SpriteLinkOptions, type SpriteLinkState } from "./link-client.js";
import type { HookReply, HookRequest, OutRecord } from "./link-protocol.js";
import { LockdownStops } from "./lockdown-stops.js";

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
}

export interface SpriteExit {
  exitCode: number;
  lost: boolean;
  tailComplete: boolean;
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

function attach(bootstrap: SpriteBootstrap, ledger: HostLedger, runId: string, endLink: (retired: boolean) => Promise<void>): SpriteLinkOptions["open"] {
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
    const image = record.source ? SpriteLedger.lookup(ledger.stateDir, ledger.key, record.source) : undefined;
    try {
      await lockMember(api, name, image?.golden?.user, signal);
    } catch (error) {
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
  private readonly client: SpriteLinkClient;
  private readonly review?: CodexReviewLink;
  private readonly tracer: ConformanceTracer;
  private readonly sessionId: string;
  private readonly epoch: number;
  private readonly workerPid: number;
  private readonly replayExpectedBytes: number;
  private replayMatchedBytes = 0;
  private replayMatchedEmitted = false;
  private data!: (data: string) => void;
  private exit!: (exit: SpriteExit) => void;
  private disconnected?: number;
  private welcomed?: number;
  private releaseHooks?: () => void;
  private lastRecord = Date.now();
  private partial = Buffer.alloc(0);
  pid = 0;

  constructor(bootstrap: SpriteBootstrap, hooks: WorkerHooks, private readonly events: WorkerEvents,
    source: SpriteLinkOptions["open"] | HostLedger, private replay?: Replay,
    tracer: ConformanceTracer = NOOP_TRACER, sessionId = bootstrap.name, workerPid = process.pid) {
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
    const ready = replay ? new Promise<void>(resolve => { this.releaseHooks = resolve; }) : undefined;
    this.review = hooks.review;
    this.client = new SpriteLinkClient({
      epoch: bootstrap.epoch, outFrom: bootstrap.outFrom ?? 0,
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
      }),
      onWelcome: events.welcome,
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
  }

  get online() { return this.client.connected; }
  get screenCursor() { return this.replay ? undefined : this.client.screenCursor; }
  get inputGeneration() { return this.replay || this.review ? undefined : this.client.inputGeneration; }
  get answerGeneration() { return this.replay || this.review || this.partial.length ? undefined : this.client.answerGeneration; }
  get writesNow() { return this.client.writesNow; }
  prepareInput(prompt: () => string | undefined) { return this.replay || this.review ? undefined : this.client.prepareInput(prompt); }

  onData(handler: (data: string) => void) { this.data = handler; }
  onExit(handler: (exit: SpriteExit) => void) { this.exit = handler; }
  write(data: string | Uint8Array, receipt?: FrameReceipt) { if (!this.review) this.client.write(data, receipt); }
  resize(cols: number, rows: number) { this.client.resize(cols, rows); }
  kill(signal = "SIGHUP", receipt?: FrameReceipt) { this.review?.close(); this.client.signal(signal, receipt); }
  relaunch(argv: string[]) { if (!this.review) this.client.relaunch(argv); }
  close() { this.review?.close(); this.client.close(); this.releaseHooks?.(); }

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
  }

  private connection(event: SpriteLinkState) {
    if (event.state === "up") {
      this.welcomed = Date.now();
      this.admit();
    } else if (event.state === "down" || event.state === "failed") {
      this.welcomed = undefined;
      if (this.review && this.disconnected === undefined) this.kill("SIGTERM");
      if (this.disconnected === undefined) {
        this.disconnected = Date.now();
        this.events.connected(false);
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
      await this.finish({ exitCode: record.code ?? 1, lost: record.lost, tailComplete: record.tailComplete }, record.t);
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
