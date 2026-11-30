import test from "node:test";
import assert from "node:assert/strict";
import { truncateInput } from "../packages/attention/src/truncate.js";

const CAP_BYTES = 16 * 1024;
const MIN_CHARS = 200;
const MAX_ARRAY_ITEMS = 50;
const SHORT_FIELDS = new Set(["content", "old_string", "new_string"]);

interface RefSlot {
  container: Record<string, unknown> | unknown[];
  key: string | number;
  raw: string;
  limit: number;
}

function refCut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)} … [+${text.length - max} chars]`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function referenceTruncateInput(input: Record<string, unknown>): Record<string, unknown> {
  const slots: RefSlot[] = [];

  const copyValue = (
    container: Record<string, unknown> | unknown[],
    key: string | number,
    value: unknown,
    depth: number,
    limit: number,
  ): unknown => {
    if (typeof value === "string") {
      slots.push({ container, key, raw: value, limit });
      return refCut(value, limit);
    }
    if (Array.isArray(value)) {
      const arr: unknown[] = [];
      const kept = Math.min(value.length, MAX_ARRAY_ITEMS);
      for (let i = 0; i < kept; i++) arr[i] = copyValue(arr, i, value[i], depth + 1, 4000);
      if (value.length > MAX_ARRAY_ITEMS) {
        arr.push({ "[truncated]": true, omitted: value.length - MAX_ARRAY_ITEMS });
      }
      return arr;
    }
    if (isPlainObject(value) && depth < 3) return copyObject(value, depth + 1);
    return value;
  };

  const copyObject = (src: Record<string, unknown>, depth: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(src)) {
      out[key] = copyValue(out, key, value, depth, SHORT_FIELDS.has(key) ? 2000 : 4000);
    }
    return out;
  };

  const out = copyObject(input, 0);
  const size = () => Buffer.byteLength(JSON.stringify(out), "utf8");
  if (size() <= CAP_BYTES) return out;

  while (size() > CAP_BYTES) {
    let best: RefSlot | undefined;
    let bestLen = MIN_CHARS;
    for (const slot of slots) {
      const len = Math.min(slot.raw.length, slot.limit);
      if (len > bestLen) {
        best = slot;
        bestLen = len;
      }
    }
    if (!best) break;
    best.limit = Math.max(MIN_CHARS, Math.floor(bestLen / 2));
    (best.container as Record<string | number, unknown>)[best.key] = refCut(best.raw, best.limit);
  }
  if (size() <= CAP_BYTES) return out;

  const collapse = (node: Record<string, unknown> | unknown[], depth: number) => {
    for (const key of Object.keys(node)) {
      const child = (node as Record<string, unknown>)[key];
      if (child && typeof child === "object") {
        if (depth + 1 >= 2) (node as Record<string, unknown>)[key] = "[truncated]";
        else collapse(child as Record<string, unknown>, depth + 1);
      }
    }
  };
  collapse(out, 0);
  if (size() <= CAP_BYTES) return out;

  const markerBytes = Buffer.byteLength(JSON.stringify("[truncated]"), "utf8");
  const serializedBytes = (value: unknown): number | undefined => {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? undefined : Buffer.byteLength(serialized, "utf8");
  };

  const topObjects = Object.keys(out)
    .flatMap((key) => {
      const value = out[key];
      if (!value || typeof value !== "object") return [];
      const bytes = serializedBytes(value);
      return bytes !== undefined && bytes > markerBytes ? [{ key, bytes }] : [];
    })
    .sort((a, b) => b.bytes - a.bytes);
  let current = size();
  for (const entry of topObjects) {
    if (current <= CAP_BYTES) break;
    out[entry.key] = "[truncated]";
    current -= entry.bytes - markerBytes;
  }
  if (size() <= CAP_BYTES) return out;

  const topValues = Object.keys(out)
    .flatMap((key) => {
      const bytes = serializedBytes(out[key]);
      return bytes !== undefined && bytes > markerBytes ? [{ key, bytes }] : [];
    })
    .sort((a, b) => b.bytes - a.bytes);
  current = size();
  for (const entry of topValues) {
    if (current <= CAP_BYTES) break;
    out[entry.key] = "[truncated]";
    current -= entry.bytes - markerBytes;
  }
  if (size() <= CAP_BYTES) return out;

  const keys = Object.keys(out);
  out["[truncated]"] = "[truncated]";
  current = size();
  for (let i = keys.length - 1; i >= 0 && current > CAP_BYTES; i--) {
    const key = keys[i]!;
    if (key === "[truncated]") continue;
    const valueBytes = serializedBytes(out[key]);
    delete out[key];
    if (valueBytes === undefined) continue;
    current -= Buffer.byteLength(JSON.stringify(key), "utf8") + 1 + valueBytes + 1;
  }
  if (size() > CAP_BYTES) return { "[truncated]": "[truncated]" };
  return out;
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[randInt(rng, 0, items.length - 1)]!;
}

const FRAGMENTS = [
  "a",
  "z",
  "0",
  " ",
  '"',
  "\\",
  "\n",
  "\t",
  "\r",
  "\u0000",
  "\u001f",
  "é",
  "π",
  "漢",
  "字",
  "한",
  "🚀",
  "🧪",
  "\ud800",
  "\udbff",
  "\udc00",
  "\udfff",
] as const;

function makeRandomString(rng: () => number, targetLength: number, pool: readonly string[] = FRAGMENTS): string {
  let result = "";
  while (result.length < targetLength) {
    result += pick(rng, pool);
  }
  return result.slice(0, targetLength);
}

function makeRandomKey(rng: () => number, index: number, allowHuge: boolean): string {
  const roll = rng();
  if (roll < 0.12) return "content";
  if (roll < 0.22) return "old_string";
  if (roll < 0.32) return "new_string";
  if (allowHuge && roll > 0.82) return `huge_${index}_${makeRandomString(rng, randInt(rng, 800, 3500))}`;
  return `k_${index}_${randInt(rng, 0, 999)}`;
}

function makeRandomValue(rng: () => number, depth: number, maxStringLen: number, allowHugeArrays: boolean): unknown {
  const kind = rng();
  if (kind < 0.55) {
    return makeRandomString(rng, randInt(rng, 0, maxStringLen));
  }
  if (kind < 0.65) return undefined;
  if (kind < 0.72) return randInt(rng, -100000, 100000);
  if (kind < 0.77) return rng() < 0.5;
  if (kind < 0.82) return null;
  if (kind < 0.91 && depth < 4) {
    const len = allowHugeArrays ? randInt(rng, 0, 60) : randInt(rng, 0, 10);
    const arr: unknown[] = [];
    for (let i = 0; i < len; i++) {
      arr.push(makeRandomValue(rng, depth + 1, Math.max(40, Math.floor(maxStringLen / 2)), false));
    }
    return arr;
  }
  if (depth < 4) {
    const obj: Record<string, unknown> = {};
    const count = randInt(rng, 1, 5);
    for (let i = 0; i < count; i++) {
      obj[makeRandomKey(rng, i, false)] = makeRandomValue(rng, depth + 1, Math.max(40, Math.floor(maxStringLen / 2)), false);
    }
    return obj;
  }
  return makeRandomString(rng, randInt(rng, 0, maxStringLen));
}

function generateCase(index: number, rng: () => number): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  if (index < 15) {
    const count = randInt(rng, 0, 6);
    for (let i = 0; i < count; i++) {
      input[makeRandomKey(rng, i, false)] = makeRandomValue(rng, 1, 400, false);
    }
    return input;
  }
  if (index < 40) {
    const count = randInt(rng, 3, 12);
    for (let i = 0; i < count; i++) {
      const key = i === 0 ? "content" : i === 1 ? "old_string" : i === 2 ? "new_string" : makeRandomKey(rng, i, false);
      input[key] = makeRandomString(rng, randInt(rng, 500, 8000));
    }
    return input;
  }
  if (index < 60) {
    const count = randInt(rng, 2, 8);
    for (let i = 0; i < count; i++) {
      input[makeRandomKey(rng, i, false)] = makeRandomValue(rng, 1, 2500, true);
    }
    return input;
  }
  if (index < 80) {
    const surrogatePool = ["a", "🚀", "🧪", "漢", "字", "\ud800", "\udbff", "\udc00", "\udfff", "\n", "\\", '"'];
    const count = randInt(rng, 3, 10);
    for (let i = 0; i < count; i++) {
      input[makeRandomKey(rng, i, false)] = makeRandomString(rng, randInt(rng, 1000, 6000), surrogatePool);
    }
    return input;
  }
  const count = randInt(rng, 4, 24);
  for (let i = 0; i < count; i++) {
    input[makeRandomKey(rng, i, true)] = makeRandomValue(rng, 1, 3500, true);
  }
  return input;
}

test("lone high surrogates and split surrogate pairs stay within 16 KiB UTF-8 cap", () => {
  const cases: Record<string, unknown>[] = [
    { a: "\ud800" + "a".repeat(20000), b: ("\ud800x").repeat(3000) },
    { a: ("\ud800🚀").repeat(3000), b: ("\udbff🚀").repeat(3000) },
    { a: ("\ud800\ud83d\ude80").repeat(2500), b: ("\ud800\udc00\ud800").repeat(2500) },
    { a: "🚀".repeat(5000) },
    { a: "a" + "🚀".repeat(4000) },
    {
      a: "🚀".repeat(5000),
      b: "a" + "🚀".repeat(4000),
      c: "🚀".repeat(5000),
    },
    {
      content: "🚀".repeat(5000),
      old_string: "a" + "🚀".repeat(4000),
      new_string: "\ud800" + "🚀".repeat(4000),
    },
    {
      a: "a" + "🚀".repeat(4000),
      b: "a" + "🚀".repeat(4000),
      c: "a" + "🚀".repeat(4000),
      d: "a" + "🚀".repeat(4000),
    },
  ];

  for (const input of cases) {
    const out = truncateInput(input);
    const bytes = Buffer.byteLength(JSON.stringify(out), "utf8");
    assert.ok(bytes <= CAP_BYTES, `expected <= ${CAP_BYTES} bytes, got ${bytes}`);
    assert.deepEqual(out, referenceTruncateInput(input));
  }
});

test("100-case deterministic differential test against naive reference", () => {
  const rng = createRng(0x5eed2026);
  for (let i = 0; i < 100; i++) {
    const input = generateCase(i, rng);
    const got = truncateInput(input);
    const expected = referenceTruncateInput(input);
    assert.deepEqual(got, expected, `mismatch on case ${i}`);
    const bytes = Buffer.byteLength(JSON.stringify(got), "utf8");
    assert.ok(bytes <= CAP_BYTES, `case ${i} exceeded cap: ${bytes} bytes`);
  }
});

test("own __proto__ string and object keys stay within 16 KiB UTF-8 cap without prototype mutation", () => {
  const stringProto = JSON.parse(
    `{"__proto__":"${"a".repeat(20_000)}","payload1":"${"b".repeat(5_000)}","payload2":"${"c".repeat(5_000)}","payload3":"${"d".repeat(5_000)}","payload4":"${"e".repeat(5_000)}"}`,
  ) as Record<string, unknown>;
  const outString = truncateInput(stringProto);
  assert.equal(Object.getPrototypeOf(outString), Object.prototype);
  assert.ok(Object.prototype.hasOwnProperty.call(outString, "__proto__"));
  const stringBytes = Buffer.byteLength(JSON.stringify(outString), "utf8");
  assert.ok(stringBytes <= CAP_BYTES, `expected <= ${CAP_BYTES} bytes, got ${stringBytes}`);

  const objProto = JSON.parse(
    `{"__proto__":{"polluted":true,"big":"${"x".repeat(12_000)}"},"other":"${"y".repeat(12_000)}"}`,
  ) as Record<string, unknown>;
  const outObj = truncateInput(objProto);
  assert.equal(Object.getPrototypeOf(outObj), Object.prototype);
  assert.equal((outObj as { polluted?: unknown }).polluted, undefined);
  assert.ok(Object.prototype.hasOwnProperty.call(outObj, "__proto__"));
  const objBytes = Buffer.byteLength(JSON.stringify(outObj), "utf8");
  assert.ok(objBytes <= CAP_BYTES, `expected <= ${CAP_BYTES} bytes, got ${objBytes}`);
});
