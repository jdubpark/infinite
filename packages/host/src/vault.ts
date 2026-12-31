import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
  fsyncSync,
  fstatSync,
  renameSync,
  rmSync,
  readFileSync,
  readdirSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import type { Event } from "./types.js";

const VAULT_NONCE_BYTES = 12;
const VAULT_AUTH_TAG_BYTES = 16;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseJournalEvent(value: unknown): Event {
  if (!isRecord(value)) throw new Error("Invalid journal event");
  const { seq, at, type, data } = value;
  if (
    typeof seq !== "number"
    || !Number.isSafeInteger(seq)
    || seq < 1
    || typeof at !== "string"
    || typeof type !== "string"
    || type.length === 0
    || !isRecord(data)
  ) {
    throw new Error("Invalid journal event");
  }
  return {
    seq,
    at,
    type: type as Event["type"],
    data,
  };
}

export function seal(key: Buffer, scope: string, value: unknown): string {
  const nonce = randomBytes(VAULT_NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: VAULT_AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(`infinite:v1:${scope}`));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value)),
    cipher.final(),
  ]);
  return JSON.stringify({
    v: 1,
    n: nonce.toString("base64"),
    c: ciphertext.toString("base64"),
    t: cipher.getAuthTag().toString("base64"),
  });
}

function decodeCanonicalBase64(value: string): Buffer {
  if (!BASE64_RE.test(value)) throw new Error("Invalid vault envelope");
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) throw new Error("Invalid vault envelope");
  return decoded;
}

export function unseal<T>(key: Buffer, scope: string, raw: string): T {
  const envelope: unknown = JSON.parse(raw);
  if (!isRecord(envelope)) throw new Error("Invalid vault envelope");
  if (envelope.v !== 1) throw new Error("Unsupported vault version");
  if (
    typeof envelope.n !== "string"
    || typeof envelope.c !== "string"
    || typeof envelope.t !== "string"
  ) {
    throw new Error("Invalid vault envelope");
  }
  const nonce = decodeCanonicalBase64(envelope.n);
  const ciphertext = decodeCanonicalBase64(envelope.c);
  const tag = decodeCanonicalBase64(envelope.t);
  if (nonce.length !== VAULT_NONCE_BYTES) throw new Error("Invalid vault envelope");
  if (tag.length !== VAULT_AUTH_TAG_BYTES) throw new Error("Invalid authentication tag length");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: VAULT_AUTH_TAG_BYTES });
  decipher.setAAD(Buffer.from(`infinite:v1:${scope}`));
  decipher.setAuthTag(tag);
  return JSON.parse(
    Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8"),
  ) as T;
}

export function unsealWith<T>(
  key: Buffer,
  scope: string,
  raw: string,
  parse: (value: unknown) => T,
): T {
  return parse(unseal<unknown>(key, scope, raw));
}

export class SealedDirectorySyncError extends Error {
  readonly published = true;
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SealedDirectorySyncError";
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === "string") (this as NodeJS.ErrnoException).code = code;
  }
}

export function writeSealed(
  file: string,
  key: Buffer,
  scope: string,
  value: unknown,
) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      const bytes = Buffer.from(seal(key, scope, value), "utf8");
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
  try {
    const dir = openSync(dirname(file), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch (error) {
    throw new SealedDirectorySyncError(error);
  }
}

export function saveThenAdopt<T extends object>(record: T, change: (draft: T) => void, save: (value: T) => void) {
  const draft = structuredClone(record);
  change(draft);
  let unsynced: SealedDirectorySyncError | undefined;
  try {
    save(draft);
  } catch (error) {
    if (!(error instanceof SealedDirectorySyncError)) throw error;
    unsynced = error;
  }
  for (const key of Object.keys(record)) Reflect.deleteProperty(record, key);
  Object.assign(record, draft);
  if (unsynced) throw unsynced;
}

export const SEGMENT_SIZE = 256;
export const MAX_EVENT_PAGE_BYTES = 512 * 1024;
export interface JournalAppendMeta {
  segment: string;
  bytes: number;
}
export class Journal {
  seq = 0;
  private failure: unknown;
  private failed = false;
  constructor(
    readonly directory: string,
    readonly key: Buffer,
    readonly sessionId: string,
    private readonly options?: { onAppend?: (event: Event, meta: JournalAppendMeta) => void },
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const segments = readdirSync(directory)
      .filter((n) => /^\d{10}\.journal$/.test(n))
      .sort();
    if (segments.length) {
      const last = segments.at(-1)!;
      const raw = readFileSync(join(directory, last), "utf8");
      if (!raw.endsWith("\n"))
        throw new Error("Incomplete journal; recovery required");
      const lines = raw.trimEnd().split("\n");
      const seq = Number(last.slice(0, 10)) * SEGMENT_SIZE + lines.length;
      const event = unsealWith(key, `${sessionId}:${seq}`, lines.at(-1)!, parseJournalEvent);
      if (event.seq !== seq) throw new Error("Journal sequence mismatch");
      this.seq = seq;
    }
  }
  append(type: Event["type"], data: Event["data"]): Event {
    return this.appendAll(type, [data])[0];
  }
  appendAll(type: Event["type"], items: readonly Event["data"][]): Event[] {
    if (this.failed) throw new Error("Journal closed after a failed write", { cause: this.failure });
    return this.write(type, items);
  }
  private write(type: Event["type"], items: readonly Event["data"][]): Event[] {
    const at = new Date().toISOString();
    const first = this.seq;
    const events = items.map(
      (data, index): Event => ({ seq: first + index + 1, at, type, data }),
    );
    for (let start = 0; start < events.length; ) {
      const segment = Math.floor((events[start].seq - 1) / SEGMENT_SIZE);
      const end = Math.min(events.length, (segment + 1) * SEGMENT_SIZE - first);
      const lines = events
        .slice(start, end)
        .map((event) => seal(this.key, `${this.sessionId}:${event.seq}`, event) + "\n");
      const bytes = Buffer.from(lines.join(""));
      const name = `${String(segment).padStart(10, "0")}.journal`;
      let segmentBytes = 0;
      try {
        const fd = openSync(join(this.directory, name), "a", 0o600);
        try {
          let offset = 0;
          while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
          fsyncSync(fd);
          segmentBytes = fstatSync(fd).size;
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        this.failed = true;
        this.failure = error;
        throw error;
      }
      let size = segmentBytes - bytes.length;
      try {
        for (let at = start; at < end; at++) {
          size += Buffer.byteLength(lines[at - start]);
          this.seq = events[at].seq;
          this.options?.onAppend?.(events[at], { segment: name, bytes: size });
        }
      } finally {
        this.seq = events[end - 1].seq;
      }
      start = end;
    }
    return events;
  }
}

export function readEvents(
  directory: string,
  key: Buffer,
  sessionId: string,
  after = 0,
  limit = 200,
  types?: Set<string>,
): { events: Event[]; cursor: number; more: boolean } {
  const events: Event[] = [];
  let segment = Math.floor(after / SEGMENT_SIZE);
  let totalBytes = 0;
  let scanned = after;
  for (;;) {
    const file = join(
      directory,
      `${String(segment).padStart(10, "0")}.journal`,
    );
    if (!existsSync(file)) break;
    const buf = readFileSync(file);
    let pos = 0;
    let lineCount = 0;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      if (nl < 0) break;
      const seq = segment * SEGMENT_SIZE + lineCount + 1;
      lineCount++;
      if (seq <= after) {
        pos = nl + 1;
        continue;
      }
      if (events.length >= limit || totalBytes >= MAX_EVENT_PAGE_BYTES)
        return { events, cursor: scanned, more: true };
      const line = buf.toString("utf8", pos, nl);
      const event = unsealWith(key, `${sessionId}:${seq}`, line, parseJournalEvent);
      if (event.seq !== seq) throw new Error("Journal sequence mismatch");
      scanned = seq;
      totalBytes += line.length;
      pos = nl + 1;
      if (types && !types.has(event.type)) continue;
      events.push(event);
    }
    if (lineCount < SEGMENT_SIZE) break;
    segment++;
  }
  return { events, cursor: scanned, more: false };
}

export function verifyJournalContinuity(directory: string): void {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  const indices = entries
    .filter(name => /^\d{10}\.journal$/.test(name))
    .map(name => Number(name.slice(0, 10)))
    .sort((a, b) => a - b);
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] !== i) {
      throw new Error(`Missing journal segment ${i}`);
    }
    const file = join(directory, `${String(i).padStart(10, "0")}.journal`);
    const buf = readFileSync(file);
    if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
      throw new Error(`Incomplete journal segment ${i}`);
    }
    if (i < indices.length - 1) {
      let lineCount = 0;
      for (let pos = 0; pos < buf.length; pos++) {
        if (buf[pos] === 0x0a) lineCount++;
      }
      if (lineCount !== SEGMENT_SIZE) {
        throw new Error(`Truncated journal segment ${i}`);
      }
    }
  }
}
