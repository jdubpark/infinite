import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "../packages/host/src/types.js";
import {
  Journal,
  MAX_EVENT_PAGE_BYTES,
  readEvents,
  seal,
  SEGMENT_SIZE,
  unseal,
} from "../packages/host/src/vault.js";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function mutateTrailingPadBit(b64: string): string {
  assert.ok(b64.endsWith("="));
  const targetIndex = b64.endsWith("==") ? b64.length - 3 : b64.length - 2;
  const charIndex = BASE64_ALPHABET.indexOf(b64[targetIndex]!);
  assert.ok(charIndex >= 0);
  const mutatedChar = BASE64_ALPHABET[charIndex ^ 1]!;
  return `${b64.slice(0, targetIndex)}${mutatedChar}${b64.slice(targetIndex + 1)}`;
}

test("unseal rejects non-canonical trailing base64 pad bits on t and c while preserving tag length errors", () => {
  const key = randomBytes(32);
  const scope = "canonical-base64";

  const pad2Envelope = JSON.parse(seal(key, scope, { p: "ab" })) as {
    v: number;
    n: string;
    c: string;
    t: string;
  };
  assert.ok(pad2Envelope.t.endsWith("=="));
  assert.ok(pad2Envelope.c.endsWith("=="));

  assert.throws(
    () => unseal(key, scope, JSON.stringify({ ...pad2Envelope, t: mutateTrailingPadBit(pad2Envelope.t) })),
    { message: "Invalid vault envelope" },
  );
  assert.throws(
    () => unseal(key, scope, JSON.stringify({ ...pad2Envelope, c: mutateTrailingPadBit(pad2Envelope.c) })),
    { message: "Invalid vault envelope" },
  );

  const pad1Envelope = JSON.parse(seal(key, scope, { p: "abc" })) as {
    v: number;
    n: string;
    c: string;
    t: string;
  };
  assert.ok(pad1Envelope.c.endsWith("=") && !pad1Envelope.c.endsWith("=="));

  assert.throws(
    () => unseal(key, scope, JSON.stringify({ ...pad1Envelope, c: mutateTrailingPadBit(pad1Envelope.c) })),
    { message: "Invalid vault envelope" },
  );

  for (const wrongTagBytes of [12, 20] as const) {
    const canonicalWrongTag = randomBytes(wrongTagBytes).toString("base64");
    assert.throws(
      () => unseal(key, scope, JSON.stringify({ ...pad2Envelope, t: canonicalWrongTag })),
      { message: "Invalid authentication tag length" },
    );
  }

  const shortTagNonce = randomBytes(12);
  const shortCipher = createCipheriv("aes-256-gcm", key, shortTagNonce, { authTagLength: 12 });
  shortCipher.setAAD(Buffer.from(`infinite:v1:${scope}`));
  const shortCiphertext = Buffer.concat([shortCipher.update(JSON.stringify({ ok: true })), shortCipher.final()]);
  assert.throws(
    () =>
      unseal(
        key,
        scope,
        JSON.stringify({
          v: 1,
          n: shortTagNonce.toString("base64"),
          c: shortCiphertext.toString("base64"),
          t: shortCipher.getAuthTag().toString("base64"),
        }),
      ),
    { message: "Invalid authentication tag length" },
  );
});

test("readEvents paginates, jumps boundaries, filters types, and ignores torn trailing lines across 3 segments", () => {
  assert.equal(SEGMENT_SIZE, 256);
  const directory = mkdtempSync(join(tmpdir(), "inf-vault-fast-skip-"));
  const key = randomBytes(32);
  const sessionId = "fast-skip-session";
  const total = 600;

  try {
    const journal = new Journal(directory, key, sessionId);
    for (let i = 1; i <= total; i++) {
      if (i % 7 === 0) {
        journal.append("signal", { kind: "turn-start", source: "hook", provider: "demo", index: i });
      } else {
        journal.append("output", { text: `event-${i}` });
      }
    }
    appendFileSync(join(directory, "0000000002.journal"), '{"v":1,"n":"torn');

    const paginated: Event[] = [];
    let cursor = 0;
    let pages = 0;
    for (;;) {
      const page = readEvents(directory, key, sessionId, cursor, 37);
      pages++;
      paginated.push(...page.events);
      if (page.more) {
        assert.equal(page.events.length, 37);
        assert.equal(page.cursor, page.events.at(-1)!.seq);
        cursor = page.cursor;
      } else {
        assert.equal(page.cursor, total);
        break;
      }
    }
    assert.equal(pages, 17);
    assert.equal(paginated.length, total);
    assert.deepEqual(
      paginated.map((e) => e.seq),
      Array.from({ length: total }, (_, idx) => idx + 1),
    );

    const midSegment = readEvents(directory, key, sessionId, 128, 10);
    assert.deepEqual(midSegment.events.map((e) => e.seq), [129, 130, 131, 132, 133, 134, 135, 136, 137, 138]);
    assert.equal(midSegment.cursor, 138);
    assert.equal(midSegment.more, true);

    const at255 = readEvents(directory, key, sessionId, 255, 4);
    assert.deepEqual(at255.events.map((e) => e.seq), [256, 257, 258, 259]);
    assert.equal(at255.cursor, 259);
    assert.equal(at255.more, true);

    const at256 = readEvents(directory, key, sessionId, 256, 4);
    assert.deepEqual(at256.events.map((e) => e.seq), [257, 258, 259, 260]);
    assert.equal(at256.cursor, 260);
    assert.equal(at256.more, true);

    const at257 = readEvents(directory, key, sessionId, 257, 4);
    assert.deepEqual(at257.events.map((e) => e.seq), [258, 259, 260, 261]);
    assert.equal(at257.cursor, 261);
    assert.equal(at257.more, true);

    const at512 = readEvents(directory, key, sessionId, 512, 4);
    assert.deepEqual(at512.events.map((e) => e.seq), [513, 514, 515, 516]);
    assert.equal(at512.cursor, 516);
    assert.equal(at512.more, true);

    assert.deepEqual(readEvents(directory, key, sessionId, 600, 50), {
      events: [],
      cursor: 600,
      more: false,
    });
    assert.deepEqual(readEvents(directory, key, sessionId, 700, 50), {
      events: [],
      cursor: 700,
      more: false,
    });
    assert.deepEqual(readEvents(directory, key, sessionId, 900, 50), {
      events: [],
      cursor: 900,
      more: false,
    });

    const signalFilter = new Set(["signal"]);
    const expectedSignalSeqs = Array.from({ length: total }, (_, idx) => idx + 1).filter((seq) => seq % 7 === 0);
    const filtered: Event[] = [];
    let filterCursor = 0;
    for (;;) {
      const page = readEvents(directory, key, sessionId, filterCursor, 11, signalFilter);
      filtered.push(...page.events);
      if (page.more) {
        assert.equal(page.events.length, 11);
        assert.equal(page.cursor, page.events.at(-1)!.seq);
        filterCursor = page.cursor;
      } else {
        assert.equal(page.cursor, total);
        break;
      }
    }
    assert.ok(filtered.every((e) => e.type === "signal"));
    assert.deepEqual(filtered.map((e) => e.seq), expectedSignalSeqs);

    const crossBoundaryFiltered = readEvents(directory, key, sessionId, 250, 5, signalFilter);
    assert.deepEqual(crossBoundaryFiltered.events.map((e) => e.seq), [252, 259, 266, 273, 280]);
    assert.equal(crossBoundaryFiltered.cursor, 280);
    assert.equal(crossBoundaryFiltered.more, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("readEvents cuts off pages at MAX_EVENT_PAGE_BYTES and resumes cleanly from cursor", () => {
  const directory = mkdtempSync(join(tmpdir(), "inf-vault-byte-cap-"));
  const key = randomBytes(32);
  const sessionId = "byte-cap-session";
  const total = 600;
  const payloadText = "x".repeat(1600);

  try {
    const journal = new Journal(directory, key, sessionId);
    journal.appendAll(
      "output",
      Array.from({ length: total }, (_, idx) => ({ index: idx + 1, text: payloadText })),
    );
    appendFileSync(join(directory, "0000000002.journal"), '{"v":1,"n":"torn');

    assert.ok(MAX_EVENT_PAGE_BYTES > 0);
    const collected: Event[] = [];
    let cursor = 0;
    let byteLimitedPages = 0;
    for (;;) {
      const page = readEvents(directory, key, sessionId, cursor, 1000);
      collected.push(...page.events);
      if (page.more) {
        byteLimitedPages++;
        assert.ok(page.events.length > 0 && page.events.length < 1000);
        assert.equal(page.cursor, page.events.at(-1)!.seq);
        cursor = page.cursor;
      } else {
        assert.equal(page.cursor, total);
        break;
      }
    }
    assert.ok(byteLimitedPages >= 2);
    assert.equal(collected.length, total);
    assert.deepEqual(
      collected.map((e) => e.seq),
      Array.from({ length: total }, (_, idx) => idx + 1),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("readEvents handles empty segments, torn-only segments, and limit=0 cleanly", () => {
  const key = randomBytes(32);
  const sessionId = "sess-edge";
  const emptyDir = mkdtempSync(join(tmpdir(), "inf-vault-empty-"));
  const tornDir = mkdtempSync(join(tmpdir(), "inf-vault-torn-"));
  const oneEventDir = mkdtempSync(join(tmpdir(), "inf-vault-one-"));
  try {
    appendFileSync(join(emptyDir, "0000000000.journal"), "");
    assert.deepEqual(readEvents(emptyDir, key, sessionId, 0, 10), { events: [], cursor: 0, more: false });

    appendFileSync(join(tornDir, "0000000000.journal"), "{\"v\":1,\"n\":\"partial");
    assert.deepEqual(readEvents(tornDir, key, sessionId, 0, 10), { events: [], cursor: 0, more: false });

    const journal = new Journal(oneEventDir, key, sessionId);
    journal.append("output", { text: "one" });
    assert.deepEqual(readEvents(oneEventDir, key, sessionId, 0, 0), { events: [], cursor: 0, more: true });
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(tornDir, { recursive: true, force: true });
    rmSync(oneEventDir, { recursive: true, force: true });
  }
});
