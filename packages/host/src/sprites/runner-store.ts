import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fdatasyncSync, fstatSync, fsyncSync, ftruncateSync, openSync,
  readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { encodeLine, JsonLines, outRecordSchema, terminalSize, type HostFrame, type OutEvent, type OutRecord } from "./link-protocol.js";

const checkpoint = z.strictObject({
  lastApplied: z.int().nonnegative(),
  epoch: z.int().nonnegative().default(0),
  instance: z.uuid().optional(),
  size: z.strictObject(terminalSize).optional(),
  relaunchAfter: z.int().nonnegative().optional(),
});
const temporaryId = z.uuid();
const page = 256;

export function failedStart(error: "Provider start failed" | "Sandbox lockdown failed" | "Sandbox changed") {
  return {
    k: "x", code: null, signal: null, lost: false, tailComplete: false, drain: "skipped",
    failed: "start", error,
  } as const;
}

export interface RunnerActions {
  start(argv: string[]): Promise<Extract<OutEvent, { k: "started" }> | ReturnType<typeof failedStart>>;
  apply(frame: Exclude<HostFrame, { k: "relaunch" }>): void;
}

export function replacePrivateFile(file: string, data: string): void {
  const temporary = file + "." + randomUUID();
  writeFileSync(temporary, data, { mode: 0o600, flag: "wx", flush: true });
  renameSync(temporary, file);
}

function truncatePartial(fd: number): number {
  const buffer = Buffer.alloc(64 * 1024);
  const size = fstatSync(fd).size;
  let end = size;
  while (end > 0) {
    const count = Math.min(end, buffer.length);
    const start = end - count;
    if (readSync(fd, buffer, 0, count, start) !== count) throw new Error("Short Sprite log read");
    const newline = buffer.subarray(0, count).lastIndexOf(10);
    if (newline !== -1) {
      end = start + newline + 1;
      break;
    }
    end = start;
  }
  if (end !== size) {
    ftruncateSync(fd, end);
    fdatasyncSync(fd);
  }
  return end;
}

export class RunnerStore {
  private readonly fd: number;
  private readonly offsets: number[] = [];
  private readonly input: string;
  private length: number;
  private sequence = 0;
  private applied = 0;
  private epoch = 0;
  private instance?: string;
  private size?: { cols: number; rows: number };
  private running = false;

  constructor(private readonly dir: string) {
    this.input = join(dir, "in.json");
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (file.isFile() && file.name.startsWith("in.json.") && temporaryId.safeParse(file.name.slice("in.json.".length)).success) {
        unlinkSync(join(dir, file.name));
      }
    }
    this.fd = openSync(join(dir, "out.jsonl"), constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      this.length = truncatePartial(this.fd);
      for (const { record, offset } of this.read(0)) {
        const requiresProvider = record.k === "o" || (record.k === "x" && !record.failed);
        const changed = record.k === "x" && record.failed === "start" && record.error === "Sandbox changed";
        if (record.n !== this.sequence + 1 || (!changed && requiresProvider !== this.running)) throw new Error("Invalid Sprite log order");
        this.index(offset, record);
      }
      this.recoverInput();
      if (this.running) this.append({ k: "x", code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get lastApplied() { return this.applied; }
  get lastOut() { return this.sequence; }
  get lastSize() { return this.size; }

  close(): void { closeSync(this.fd); }

  private index(offset: number, record: OutRecord): void {
    if (this.sequence % page === 0) this.offsets.push(offset);
    this.sequence++;
    this.running = record.k !== "x";
  }

  private *read(start: number) {
    const lines = new JsonLines();
    const buffer = Buffer.alloc(64 * 1024);
    let offset = start;
    while (start < this.length) {
      const count = readSync(this.fd, buffer, 0, Math.min(buffer.length, this.length - start), start);
      if (!count) throw new Error("Short Sprite log read");
      let at = 0;
      for (const value of lines.push(buffer.subarray(0, count))) {
        yield { record: outRecordSchema.parse(value), offset };
        at = buffer.indexOf(10, at) + 1;
        offset = start + at;
      }
      start += count;
    }
    lines.finish();
  }

  *after(n: number): Generator<OutRecord> {
    if (n === this.sequence) return;
    for (const { record } of this.read(this.offsets[Math.floor(n / page)])) {
      if (record.n > n) yield record;
    }
  }

  append(event: OutEvent): OutRecord {
    const record = { ...event, n: this.sequence + 1, t: Date.now() };
    const line = encodeLine(record);
    writeFileSync(this.fd, line);
    fdatasyncSync(this.fd);
    this.index(this.length, record);
    this.length += Buffer.byteLength(line);
    return record;
  }

  private recoverInput(): void {
    let contents: string;
    try { contents = readFileSync(this.input, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const { lastApplied, relaunchAfter, epoch, instance, size } = checkpoint.parse(JSON.parse(contents));
    this.applied = lastApplied;
    this.epoch = epoch;
    this.instance = instance;
    this.size = size;
    if (relaunchAfter !== undefined) this.save(this.sequence > relaunchAfter ? lastApplied + 1 : lastApplied);
  }

  private save(lastApplied: number, relaunchAfter?: number, epoch = this.epoch, instance = this.instance): void {
    replacePrivateFile(this.input, JSON.stringify({ lastApplied, relaunchAfter, epoch, instance, size: this.size }));
    const dir = openSync(this.dir, "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
    this.applied = lastApplied;
    this.epoch = epoch;
    this.instance = instance;
  }

  acceptEpoch(epoch: number, instance: string): boolean {
    if (epoch < this.epoch) return false;
    if (epoch === this.epoch) return instance === this.instance;
    this.save(this.applied, undefined, epoch, instance);
    return true;
  }

  async start(argv: string[], start: RunnerActions["start"]): Promise<OutRecord> {
    let event: OutEvent;
    try { event = await start(argv); }
    catch { event = failedStart("Provider start failed"); }
    return this.append(event);
  }

  async accept(frames: readonly HostFrame[], actions: RunnerActions, publish: (record: OutRecord) => void): Promise<number> {
    let last = this.applied;
    for (const frame of frames) {
      if (frame.n !== last + 1) continue;
      if (frame.k !== "relaunch") {
        if (frame.k === "z") this.size = { cols: frame.cols, rows: frame.rows };
        try { actions.apply(frame); } catch {}
      } else if (!this.running) {
        this.save(last, this.sequence);
        publish(await this.start(frame.argv, actions.start));
      }
      last = frame.n;
    }
    if (last !== this.applied) this.save(last);
    return this.applied;
  }
}
