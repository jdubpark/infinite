import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  probeJournalTip,
  readSignalEvents,
  SIGNAL_INDEX_DIR,
  SIGNAL_INDEX_STATE_FILE,
  SIGNAL_SEGMENT_SIZE,
  SignalIndex,
  type EventPageReader,
} from "../packages/host/src/signal-index.js";
import type { Event } from "../packages/host/src/types.js";
import { Journal, readEvents, SEGMENT_SIZE } from "../packages/host/src/vault.js";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "inf-sigidx-wave5-"));
}

function signalData(tag: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    kind: "tool-start",
    source: "hook",
    provider: "claude",
    tool: "Read",
    toolUseId: tag,
    input: { file_path: `src/${tag}.ts`, ...(extra ?? {}) },
    quiet: false,
  };
}

function expectedSeqFromRaw(segIndex: number, raw: string): number {
  const lines = raw.split("\n");
  lines.pop();
  return segIndex * SEGMENT_SIZE + lines.length;
}

test("probeJournalTip counts newlines accurately across empty, single, partial, 499-line, multi-segment, and utf8 journals", () => {
  const root = makeTempDir();
  try {
    const emptyEventsDir = join(root, "missing-events");
    assert.deepEqual(probeJournalTip(emptyEventsDir), { kind: "empty" });

    const dir = join(root, "events");
    mkdirSync(dir, { recursive: true });
    const seg0 = join(dir, "0000000000.journal");

    writeFileSync(seg0, "");
    assert.deepEqual(probeJournalTip(dir), {
      kind: "ok",
      seq: 0,
      segment: "0000000000.journal",
      bytes: 0,
    });

    const partialOnly = "partial-only";
    writeFileSync(seg0, partialOnly);
    assert.deepEqual(probeJournalTip(dir), {
      kind: "ok",
      seq: expectedSeqFromRaw(0, partialOnly),
      segment: "0000000000.journal",
      bytes: Buffer.byteLength(partialOnly),
    });

    const oneLine = "line-1\n";
    writeFileSync(seg0, oneLine);
    assert.deepEqual(probeJournalTip(dir), {
      kind: "ok",
      seq: 1,
      segment: "0000000000.journal",
      bytes: Buffer.byteLength(oneLine),
    });

    const oneLinePlusPartial = "line-1\npartial-trailing";
    writeFileSync(seg0, oneLinePlusPartial);
    assert.deepEqual(probeJournalTip(dir), {
      kind: "ok",
      seq: expectedSeqFromRaw(0, oneLinePlusPartial),
      segment: "0000000000.journal",
      bytes: Buffer.byteLength(oneLinePlusPartial),
    });

    const lines499 = Array.from({ length: 499 }, (_, i) => `event-${i + 1}`).join("\n") + "\n";
    writeFileSync(seg0, lines499);
    assert.deepEqual(probeJournalTip(dir), {
      kind: "ok",
      seq: expectedSeqFromRaw(0, lines499),
      segment: "0000000000.journal",
      bytes: Buffer.byteLength(lines499),
    });

    const lines499Partial = `${lines499}trailing-no-nl`;
    writeFileSync(seg0, lines499Partial);
    assert.deepEqual(probeJournalTip(dir), {
      kind: "ok",
      seq: 499,
      segment: "0000000000.journal",
      bytes: Buffer.byteLength(lines499Partial),
    });

    const seg0Full = Array.from({ length: SEGMENT_SIZE }, (_, i) => `s0-${i + 1}`).join("\n") + "\n";
    const seg1Lines243 = Array.from({ length: 243 }, (_, i) => `s1-${i + 1} 🚀 café 日本語`).join("\n") + "\n";
    writeFileSync(seg0, seg0Full);
    const seg1 = join(dir, "0000000001.journal");
    writeFileSync(seg1, seg1Lines243);
    const tip1 = probeJournalTip(dir);
    assert.deepEqual(tip1, {
      kind: "ok",
      seq: expectedSeqFromRaw(1, seg1Lines243),
      segment: "0000000001.journal",
      bytes: Buffer.byteLength(seg1Lines243),
    });
    assert.equal(tip1.kind === "ok" ? tip1.seq : -1, 499);

    const seg1Full = Array.from({ length: SEGMENT_SIZE }, (_, i) => `s1-${i + 1}`).join("\n") + "\n";
    const seg2Lines = Array.from({ length: 7 }, (_, i) => `s2-${i + 1} αβγ`).join("\n") + "\npartial-tail";
    writeFileSync(seg1, seg1Full);
    const seg2 = join(dir, "0000000002.journal");
    writeFileSync(seg2, seg2Lines);
    const seg2Bytes = Buffer.byteLength(seg2Lines);
    const tip2 = probeJournalTip(dir);
    assert.deepEqual(tip2, {
      kind: "ok",
      seq: expectedSeqFromRaw(2, seg2Lines),
      segment: "0000000002.journal",
      bytes: seg2Bytes,
    });
    assert.equal(tip2.kind === "ok" ? tip2.seq : -1, SEGMENT_SIZE * 2 + 7);

    assert.deepEqual(
      probeJournalTip(dir, {
        coveredSeq: 9999,
        tipSegment: "0000000002.journal",
        tipBytes: seg2Bytes,
      }),
      {
        kind: "ok",
        seq: 9999,
        segment: "0000000002.journal",
        bytes: seg2Bytes,
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readSignalEvents handles caught-up tail (after=500) and near-tail (after=499) polls", () => {
  const root = makeTempDir();
  try {
    const key = randomBytes(32);
    const sessionId = randomUUID();
    const sessionDir = join(root, sessionId);
    const eventsDir = join(sessionDir, "events");
    const index = new SignalIndex(sessionDir, key, sessionId, 0);
    const journal = new Journal(eventsDir, key, sessionId, {
      onAppend: (event, meta) => index.observe(event, meta),
    });

    const created = journal.appendAll(
      "signal",
      Array.from({ length: 500 }, (_, i) => signalData(`sig-${i + 1}`)),
    );
    assert.equal(index.checkpoint(500), true);

    let tailCalls = 0;
    const countingTail: EventPageReader = (after, limit, types) => {
      tailCalls++;
      return readEvents(eventsDir, key, sessionId, after, limit, types);
    };

    const caughtUp = readSignalEvents(sessionDir, key, sessionId, 500, 200, countingTail);
    assert.deepEqual(caughtUp, { events: [], cursor: 500, more: false });
    assert.equal(tailCalls, 0);

    const nearTail = readSignalEvents(sessionDir, key, sessionId, 499, 200, countingTail);
    assert.equal(nearTail.more, false);
    assert.equal(nearTail.cursor, 500);
    assert.deepEqual(nearTail.events, [created[499]]);
    assert.equal(tailCalls, 0);

    journal.append("output", { text: "trailing-output\n" });

    const nearTailUncheckpointed = readSignalEvents(sessionDir, key, sessionId, 499, 200, countingTail);
    assert.equal(nearTailUncheckpointed.more, true);
    assert.equal(nearTailUncheckpointed.cursor, 500);
    assert.deepEqual(nearTailUncheckpointed.events, [created[499]]);
    assert.equal(tailCalls, 0);

    const caughtUpUncheckpointed = readSignalEvents(sessionDir, key, sessionId, 500, 200, countingTail);
    assert.deepEqual(caughtUpUncheckpointed, { events: [], cursor: 501, more: false });
    assert.equal(tailCalls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readSignalEvents falls back to previous full segment when 501st segment is empty, partial, or corrupt", () => {
  const root = makeTempDir();
  try {
    const key = randomBytes(32);
    const sessionId = randomUUID();
    const sessionDir = join(root, sessionId);
    const eventsDir = join(sessionDir, "events");
    const index = new SignalIndex(sessionDir, key, sessionId, 0);
    const journal = new Journal(eventsDir, key, sessionId, {
      onAppend: (event, meta) => index.observe(event, meta),
    });

    journal.appendAll(
      "output",
      Array.from({ length: 500 - SIGNAL_SEGMENT_SIZE }, (_, i) => ({ text: `out-${i + 1}\n` })),
    );
    const fullSegSignals = journal.appendAll(
      "signal",
      Array.from({ length: SIGNAL_SEGMENT_SIZE }, (_, i) => signalData(`full-${i + 1}`)),
    );
    const signal500 = fullSegSignals.at(-1)!;
    assert.equal(signal500.seq, 500);

    const signal501 = journal.append("signal", signalData("seg1-501"));
    assert.equal(signal501.seq, 501);
    assert.equal(index.checkpoint(501), true);

    const signalsDir = join(sessionDir, SIGNAL_INDEX_DIR);
    const segFiles = readdirSync(signalsDir).sort();
    assert.equal(segFiles.length, 2);
    const seg1Path = join(signalsDir, segFiles[1]);
    const validSeg1 = readFileSync(seg1Path);

    for (const corrupt of [
      Buffer.alloc(0),
      validSeg1.subarray(0, Math.min(20, validSeg1.length - 1)),
      Buffer.from('{"v":1,"n":"AAAA","c":"AAAA","t":"AAAA"}\n'),
    ]) {
      writeFileSync(seg1Path, corrupt);

      let tailCalls = 0;
      const countingTail: EventPageReader = (after, limit, types) => {
        tailCalls++;
        return readEvents(eventsDir, key, sessionId, after, limit, types);
      };

      const nearTail = readSignalEvents(sessionDir, key, sessionId, 499, 200, countingTail);
      assert.equal(tailCalls, 0);
      assert.equal(nearTail.cursor, 500);
      assert.equal(nearTail.more, true);
      assert.deepEqual(nearTail.events, [signal500]);

      const after500 = readSignalEvents(sessionDir, key, sessionId, 500, 200, countingTail);
      assert.equal(tailCalls, 1);
      assert.equal(after500.cursor, 501);
      assert.equal(after500.more, false);
      assert.deepEqual(after500.events, [signal501]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readSignalEvents preserves multi-byte UTF-8 signal payloads at segment tail", () => {
  const root = makeTempDir();
  try {
    const key = randomBytes(32);
    const sessionId = randomUUID();
    const sessionDir = join(root, sessionId);
    const eventsDir = join(sessionDir, "events");
    const index = new SignalIndex(sessionDir, key, sessionId, 0);
    const journal = new Journal(eventsDir, key, sessionId, {
      onAppend: (event, meta) => index.observe(event, meta),
    });

    const utf8Text = "🚀 café 日本語 — αβγ 𐍈";
    const fullSignals = journal.appendAll(
      "signal",
      Array.from({ length: SIGNAL_SEGMENT_SIZE }, (_, i) =>
        i === SIGNAL_SEGMENT_SIZE - 1
          ? signalData("utf8-full-tail", { note: utf8Text, summary: "한글テスト" })
          : signalData(`sig-${i + 1}`),
      ),
    );
    const fullTail = fullSignals.at(-1)!;
    assert.equal(index.checkpoint(fullTail.seq), true);

    const fastFullPage = readSignalEvents(sessionDir, key, sessionId, fullTail.seq - 1, 200);
    assert.equal(fastFullPage.more, false);
    assert.equal(fastFullPage.cursor, fullTail.seq);
    assert.deepEqual(fastFullPage.events, [fullTail]);

    const secondTailText = "끝 🎉 naïve résumé Ω≈ç√";
    const nextSignal = journal.append(
      "signal",
      signalData("utf8-seg1", { note: secondTailText }),
    );
    assert.equal(index.checkpoint(nextSignal.seq), true);

    const seg1Page = readSignalEvents(sessionDir, key, sessionId, fullTail.seq, 200);
    assert.deepEqual(seg1Page, { events: [nextSignal], cursor: nextSignal.seq, more: false });

    const signalsDir = join(sessionDir, SIGNAL_INDEX_DIR);
    const segFiles = readdirSync(signalsDir).sort();
    writeFileSync(join(signalsDir, segFiles[1]), "");
    rmSync(join(sessionDir, SIGNAL_INDEX_STATE_FILE), { force: true });

    const fallbackToFullUtf8Tail = readSignalEvents(sessionDir, key, sessionId, fullTail.seq - 1, 200);
    assert.equal(fallbackToFullUtf8Tail.more, true);
    assert.equal(fallbackToFullUtf8Tail.cursor, fullTail.seq);
    assert.deepEqual(fallbackToFullUtf8Tail.events, [fullTail]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
