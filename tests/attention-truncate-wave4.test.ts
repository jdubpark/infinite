import test from "node:test";
import assert from "node:assert/strict";
import { truncateInput } from "../packages/attention/src/truncate.js";

const CAP_BYTES = 16 * 1024;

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
  }
});

test("100 seeded inputs stay within the cap, and one inside every limit is returned unchanged", () => {
  const rng = createRng(0x5eed2026);
  let unchanged = 0;
  for (let i = 0; i < 100; i++) {
    const input = generateCase(i, rng);
    const got = truncateInput(input);
    const bytes = Buffer.byteLength(JSON.stringify(got), "utf8");
    assert.ok(bytes <= CAP_BYTES, `case ${i} exceeded cap: ${bytes} bytes`);
    if (i < 15 && Buffer.byteLength(JSON.stringify(input), "utf8") <= CAP_BYTES) {
      assert.deepEqual(got, input, `case ${i} changed`);
      unchanged++;
    }
  }
  assert.ok(unchanged > 0, "some generated inputs fit every limit");
});

test("an input over the cap halves its longest strings first and leaves the rest whole", () => {
  const whole = "a".repeat(4000), halved = `${"a".repeat(2000)} … [+2000 chars]`;
  assert.deepEqual(truncateInput({ k1: whole, k2: whole, k3: whole, k4: whole, k5: whole }), { k1: halved, k2: halved, k3: whole, k4: whole, k5: whole });
});

test("file contents and edit strings keep 2,000 characters, and other strings keep 4,000", () => {
  const cutAt = (kept: number) => `${"a".repeat(kept)} … [+1 chars]`, short = "a".repeat(2001);
  assert.deepEqual(truncateInput({ content: short, old_string: short, new_string: short, command: "a".repeat(4001) }),
    { content: cutAt(2000), old_string: cutAt(2000), new_string: cutAt(2000), command: cutAt(4000) });
});

test("multibyte strings shorten by their encoded size, and stop as soon as the input fits", () => {
  const rockets = "🚀".repeat(5000);
  assert.deepEqual(truncateInput({ a: rockets, b: rockets, c: rockets }), {
    a: `${"🚀".repeat(1000)} … [+8000 chars]`, b: `${"🚀".repeat(1000)} … [+8000 chars]`, c: `${"🚀".repeat(2000)} … [+6000 chars]`,
  });
  const offset = "a" + "🚀".repeat(4000);
  const once = `a${"🚀".repeat(999)}\ud83d … [+6001 chars]`, twice = `a${"🚀".repeat(499)}\ud83d … [+7001 chars]`;
  assert.deepEqual(truncateInput({ a: offset, b: offset, c: offset, d: offset, e: offset }), { a: twice, b: twice, c: once, d: once, e: once });
});

test("strings at their floor collapse nested values, then the largest top-level values", () => {
  const nested = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`n${i}`, "b".repeat(300)]));
  assert.deepEqual(truncateInput({ keep: "small", deep: { inner: nested } }), { keep: "small", deep: { inner: "[truncated]" } });
  assert.deepEqual(truncateInput({ keep: "small", wide: nested }), { keep: "small", wide: "[truncated]" });
});

test("objects inside a top-level array collapse in place and its strings stay", () => {
  const items = Array.from({ length: 49 }, () => ({ a: "b".repeat(300), b: "b".repeat(300) }));
  assert.deepEqual(truncateInput({ keep: "small", list: ["first", ...items] }), { keep: "small", list: ["first", ...items.map(() => "[truncated]")] });
});

test("the largest top-level object goes first, then the largest strings, then the last keys", () => {
  const strings = (count: number, value: string) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`n${i}`, value]));
  const floor = `${"b".repeat(200)} … [+100 chars]`;
  assert.deepEqual(truncateInput({ small: strings(20, "b".repeat(300)), big: strings(80, "b".repeat(300)) }), { small: strings(20, floor), big: "[truncated]" });

  const narrow = Object.fromEntries(Array.from({ length: 77 }, (_, i) => [`s${String(i).padStart(2, "0")}`, "s".repeat(200)]));
  const wide = (value: string) => ({ w0: value, w1: value, w2: value, w3: value });
  assert.deepEqual(truncateInput({ ...narrow, ...wide("漢".repeat(200)) }), { ...narrow, ...wide("[truncated]") });

  const longKeys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}${"x".repeat(3000)}`, 1]));
  assert.deepEqual(truncateInput(longKeys(10)), { ...longKeys(5), "[truncated]": "[truncated]" });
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
