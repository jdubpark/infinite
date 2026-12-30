import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { SealedDirectorySyncError, writeSealed } from "../vault.js";
import type { SpriteRecord } from "./types.js";

const SEGMENT_RECORDS = 128;
const DELETED_RETENTION_MS = 40 * 24 * 60 * 60 * 1000;
const directoryName = "sprites-history";
const scope = (id: string) => `${directoryName}:${id}`;
const deletedAt = (record: SpriteRecord) => Date.parse(record.deletedAt!);
type Segment = { id: string; records: SpriteRecord[]; order: string[]; oldest: number };
type SegmentNames = { stamp: string; names: Set<string> };
type ReadRecords = (file: string, key: Buffer, scope: string) => { records: SpriteRecord[]; order?: string[] };

function directoryExists(directory: string): boolean {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (!info) return false;
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700) throw new Error("Unsafe Sprite history directory");
  return true;
}

function syncDirectory(directory: string): void {
  try {
    const fd = openSync(directory, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (error) {
    throw new SealedDirectorySyncError(error);
  }
}

function segmentIds(directory: string): string[] {
  if (!directoryExists(directory)) return [];
  return readdirSync(directory).filter(file => file.endsWith(".sealed")).map(file => {
    if (!/^\d{12}\.sealed$/.test(file)) throw new Error("Invalid Sprite history segment name");
    return file.slice(0, 12);
  }).sort();
}

function readSegment(directory: string, id: string, key: Buffer, read: ReadRecords): Segment {
  const { records, order } = read(join(directory, id + ".sealed"), key, scope(id));
  const names = new Set(order);
  if (!order || order.length !== names.size || !records.length || records.length > SEGMENT_RECORDS ||
      records.some(record => record.state !== "deleted" || !names.has(record.name))) throw new Error("Invalid Sprite history segment");
  return { id, records, order, oldest: Math.min(...records.map(deletedAt)) };
}

export class SpriteHistory {
  private static readonly lookupNames = new WeakMap<Buffer, Map<string, SegmentNames>>();
  private readonly directory: string;
  private readonly index = new Map<string, { record: SpriteRecord; segment: Segment }>();
  private readonly order = new Set<string>();
  private segments = new Set<Segment>();
  private latestStart = -Infinity;
  private tail?: Segment;
  private serial = 0;

  constructor(stateDir: string, private readonly key: Buffer, private readonly maxBytes: number, read: ReadRecords) {
    this.directory = join(stateDir, directoryName);
    for (const id of segmentIds(this.directory)) {
      const segment = readSegment(this.directory, id, key, read);
      for (const record of segment.records) {
        if (this.index.has(record.name)) throw new Error("Duplicate Sprite history record");
        this.index.set(record.name, { record, segment });
      }
      for (const name of segment.order) this.order.add(name);
      this.serial = Number(id);
      this.segments.add(segment);
      this.tail = segment;
    }
    this.orderByExpiry();
  }

  static lookup(stateDir: string, key: Buffer, name: string, read: ReadRecords): SpriteRecord | undefined {
    const directory = join(stateDir, directoryName);
    const files = new Map(segmentIds(directory).reverse().map(id => [join(directory, id + ".sealed"), id]));
    const index = this.lookupNames.get(key) ?? new Map<string, SegmentNames>();
    this.lookupNames.set(key, index);
    for (const file of index.keys()) if (!files.has(file)) index.delete(file);
    for (const [file, id] of files) {
      const info = lstatSync(file, { bigint: true });
      const stamp = [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
      const known = index.get(file);
      if (known?.stamp === stamp && !known.names.has(name)) continue;
      const { records } = readSegment(directory, id, key, read);
      index.set(file, { stamp, names: new Set(records.map(row => row.name)) });
      const match = records.find(row => row.name === name);
      if (match) return match;
    }
    return undefined;
  }

  get(name: string): SpriteRecord | undefined {
    return this.index.get(name)?.record;
  }

  reservationOrder(active: ReadonlyMap<string, SpriteRecord>): SpriteRecord[] {
    const records: SpriteRecord[] = [];
    for (const name of this.order) {
      const record = active.get(name) ?? this.get(name);
      if (record) records.push(record);
    }
    for (const [name, record] of active) if (!this.order.has(name)) records.push(record);
    return records;
  }

  migrate(legacy: SpriteRecord[], now: number): void {
    const active: string[] = [];
    const batch: SpriteRecord[] = [];
    const order: string[] = [];
    for (const record of legacy) {
      if (record.state !== "deleted") active.push(record.name);
      else if (deletedAt(record) < now - DELETED_RETENTION_MS || this.index.has(record.name)) continue;
      else batch.push(record);
      order.push(record.name);
      if (batch.length === SEGMENT_RECORDS) {
        this.append(batch, order);
        batch.length = 0;
        order.length = 0;
        order.push(...active);
      }
    }
    if (batch.length) this.append(batch, order);
    if (this.segments.size) syncDirectory(this.directory);
  }

  add(record: SpriteRecord, reservations: Iterable<string>): void {
    const previous = this.index.get(record.name);
    if (previous) this.remove(previous.segment, [previous.record], true);
    this.append([record], reservations);
  }

  prune(now: number): void {
    const cutoff = now - DELETED_RETENTION_MS;
    for (;;) {
      const oldest = this.segments.values().next().value;
      if (!oldest || oldest.oldest >= cutoff) return;
      this.remove(oldest, oldest.records.filter(record => deletedAt(record) < cutoff));
    }
  }

  private orderByExpiry(): void {
    const ordered = [...this.segments].sort((a, b) => a.oldest - b.oldest);
    this.segments = new Set(ordered);
    this.latestStart = ordered.at(-1)?.oldest ?? -Infinity;
  }

  private updateExpiry(segment: Segment): void {
    if (!segment.records.length) {
      this.segments.delete(segment);
      return;
    }
    const previous = segment.oldest;
    segment.oldest = Math.min(...segment.records.map(deletedAt));
    if (previous === segment.oldest) return;
    if (previous === Infinity) {
      this.segments.add(segment);
      if (segment.oldest >= this.latestStart) {
        this.latestStart = segment.oldest;
        return;
      }
    } else {
      const [first, second] = this.segments;
      if (first === segment && second && segment.oldest <= second.oldest) return;
    }
    this.orderByExpiry();
  }

  private append(batch: SpriteRecord[], reservations: Iterable<string>): void {
    let segment = this.tail;
    if (!segment || segment.records.length + batch.length > SEGMENT_RECORDS ||
        Buffer.byteLength(JSON.stringify({ version: 1, records: [...segment.records, ...batch] })) > this.maxBytes) {
      segment = { id: String(++this.serial).padStart(12, "0"), records: [], order: [], oldest: Infinity };
    }
    const target = segment;
    const order = [...new Set([...target.order, ...reservations])];
    this.replace(target, [...target.records, ...batch], order, () => {
      for (const record of batch) this.index.set(record.name, { record, segment: target });
      for (const name of order) this.order.add(name);
      this.tail = target;
    });
  }

  private remove(segment: Segment, expired: SpriteRecord[], retry = false): void {
    const removing = new Set(expired.map(record => record.name));
    const records = segment.records.filter(record => !removing.has(record.name));
    const order = retry ? segment.order : segment.order.filter(name => !removing.has(name));
    this.replace(segment, records, order, () => {
      for (const name of removing) {
        this.index.delete(name);
        if (!retry) this.order.delete(name);
      }
      if (!records.length && this.tail === segment) this.tail = undefined;
    });
  }

  private replace(segment: Segment, records: SpriteRecord[], order: string[], updateIndex: () => void): void {
    if (!directoryExists(this.directory)) {
      if (this.segments.size) throw new Error("Missing Sprite history directory");
      mkdirSync(this.directory, { mode: 0o700 });
    }
    if (!this.segments.size) syncDirectory(dirname(this.directory));
    const file = join(this.directory, segment.id + ".sealed");
    const publish = () => {
      segment.records = records;
      segment.order = order;
      this.updateExpiry(segment);
      updateIndex();
    };
    try {
      if (records.length) writeSealed(file, this.key, scope(segment.id), { version: 1, records, order });
      else {
        unlinkSync(file);
        syncDirectory(this.directory);
      }
    } catch (error) {
      if (error instanceof SealedDirectorySyncError) publish();
      throw error;
    }
    publish();
  }
}
