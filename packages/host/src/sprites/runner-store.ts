import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fdatasyncSync, fstatSync, fsyncSync, ftruncateSync, openSync,
  readFileSync, readSync, renameSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { encodeLine, JsonLines, outRecordSchema, type HostFrame, type OutEvent, type OutRecord } from "./link-protocol.js";

const checkpoint = z.strictObject({ lastApplied: z.int().nonnegative(), relaunchAfter: z.int().nonnegative().optional() });
const page = 256;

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

  constructor(private readonly dir: string) {
    this.input = join(dir, "in.json");
    this.fd = openSync(join(dir, "out.jsonl"), constants.O_APPEND | constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      this.length = truncatePartial(this.fd);
      let running = false;
      for (const { record, offset } of this.read(0)) {
        if (record.n !== this.sequence + 1 || (record.k === "started") === running) throw new Error("Invalid Sprite log order");
        this.index(offset);
        running = record.k !== "x";
      }
      this.recoverInput();
      if (running) this.append({ k: "x", code: null, signal: null, lost: true, tailComplete: false, drain: "skipped" });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  get lastApplied() { return this.applied; }
  get lastOut() { return this.sequence; }

  close(): void { closeSync(this.fd); }

  private index(offset: number): void {
    if (this.sequence % page === 0) this.offsets.push(offset);
    this.sequence++;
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
    this.index(this.length);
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
    const { lastApplied, relaunchAfter } = checkpoint.parse(JSON.parse(contents));
    this.applied = lastApplied;
    if (relaunchAfter !== undefined) this.save(this.sequence > relaunchAfter ? lastApplied + 1 : lastApplied);
  }

  private save(lastApplied: number, relaunchAfter?: number): void {
    replacePrivateFile(this.input, JSON.stringify({ lastApplied, relaunchAfter }));
    const dir = openSync(this.dir, "r");
    try { fsyncSync(dir); } finally { closeSync(dir); }
    this.applied = lastApplied;
  }

  accept(frame: HostFrame, apply: (frame: HostFrame) => void): number {
    if (frame.n !== this.applied + 1) return this.applied;
    if (frame.k === "relaunch") this.save(this.applied, this.sequence);
    apply(frame);
    this.save(frame.n);
    return this.applied;
  }
}
