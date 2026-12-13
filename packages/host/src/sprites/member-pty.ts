import { request } from "node:http";
import { Duplex } from "node:stream";
import { HttpSpritesApi } from "./api.js";
import { lockMember, SpriteLockdownError } from "./guest-boot.js";
import { RUNNER } from "./launch-guest.js";
import { SpriteLedger } from "./ledger.js";
import { SpriteLinkClient, type SpriteLinkOptions, type SpriteLinkState } from "./link-client.js";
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
}

interface WorkerHooks {
  url: string;
  token: string;
  teamRunId: string;
  channelRun(): number | undefined;
}

interface WorkerEvents {
  started(pid: number): void;
  flush(): Promise<void>;
  checkpoint(seq: number): void;
  link(change: { from: number; to: number; lost: boolean }): void;
  connected(up: boolean): void;
  missing(): void;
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
  private data!: (data: string) => void;
  private exit!: (exit: SpriteExit) => void;
  private disconnected?: number;
  private lastRecord = Date.now();
  private partial = Buffer.alloc(0);
  pid = 0;

  constructor(bootstrap: SpriteBootstrap, hooks: WorkerHooks, private readonly events: WorkerEvents, source: SpriteLinkOptions["open"] | HostLedger) {
    this.client = new SpriteLinkClient({
      epoch: bootstrap.epoch, outFrom: bootstrap.outFrom ?? 0,
      open: typeof source === "function" ? source : attach(bootstrap, source, hooks.teamRunId, async retired => {
        this.close();
        if (retired) {
          await this.finish({ exitCode: 1, lost: true, tailComplete: false }, Date.now());
        } else {
          this.connection({ state: "down" });
          this.events.missing();
        }
      }),
      onState: event => this.connection(event),
      onRecord: record => this.record(record),
      onHook: (frame, signal) => forward(frame, signal, hooks),
    });
  }

  onData(handler: (data: string) => void) { this.data = handler; }
  onExit(handler: (exit: SpriteExit) => void) { this.exit = handler; }
  write(data: string | Uint8Array) { this.client.write(data); }
  resize(cols: number, rows: number) { this.client.resize(cols, rows); }
  kill(signal = "SIGHUP") { this.client.signal(signal); }
  relaunch(argv: string[]) { this.client.relaunch(argv); }
  close() { this.client.close(); }

  private connection(event: SpriteLinkState) {
    if (event.state === "up") {
      if (this.disconnected !== undefined) this.events.link({ from: this.disconnected, to: Date.now(), lost: false });
      this.disconnected = undefined;
      this.events.connected(true);
    } else if (event.state === "down" || event.state === "failed") {
      if (this.disconnected === undefined) {
        this.disconnected = Date.now();
        this.events.connected(false);
      }
      if (event.state === "failed" && event.code === "cursor") this.events.link({ from: this.lastRecord, to: Date.now(), lost: true });
    }
  }

  private async record(record: OutRecord) {
    if (record.k === "started") {
      this.pid = record.pid;
      this.events.started(record.pid);
    } else if (record.k === "o") {
      const chunk = Buffer.from(record.d, "base64");
      const bytes = this.partial.length ? Buffer.concat([this.partial, chunk]) : chunk;
      const end = completeUtf8Length(bytes);
      this.partial = Buffer.from(bytes.subarray(end));
      if (end) {
        this.data(bytes.toString("utf8", 0, end));
        await this.events.flush();
      }
      if (this.partial.length) return;
    } else {
      await this.finish({ exitCode: record.code ?? 1, lost: record.lost, tailComplete: record.tailComplete }, record.t);
    }
    this.events.checkpoint(record.n);
    this.lastRecord = record.t;
  }

  private async finish(exit: SpriteExit, to: number) {
    if (this.partial.length) {
      this.data(this.partial.toString("utf8"));
      this.partial = Buffer.alloc(0);
      await this.events.flush();
      exit = { ...exit, lost: true, tailComplete: false };
    }
    if (exit.lost) this.events.link({ from: Math.min(this.lastRecord, to), to, lost: true });
    this.exit(exit);
  }
}

function completeUtf8Length(bytes: Buffer): number {
  const partial = /(?:[\xc2-\xdf]|[\xe0-\xef][\x80-\xbf]?|[\xf0-\xf4][\x80-\xbf]{0,2})$/;
  return bytes.length - (partial.exec(bytes.subarray(-3).toString("latin1"))?.[0].length ?? 0);
}
