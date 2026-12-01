import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { canonicalJson, openRow, sealRow } from "../packages/host/src/evidence/crypto.js";

type SealedEnvelope = { v: number; n: string; c: string; t: string };

const INVALID_ENVELOPE = { name: "Error", message: "Invalid encrypted evidence envelope" };
const UNSUPPORTED_ENVELOPE = { name: "Error", message: "Unsupported encrypted evidence envelope" };
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function parseEnvelope(sealed: string): SealedEnvelope {
  return JSON.parse(sealed) as SealedEnvelope;
}

function flipTrailingPadBit(encoded: string): string {
  const padCount = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  assert.ok(padCount === 1 || padCount === 2);
  const index = encoded.length - padCount - 1;
  const code = BASE64_ALPHABET.indexOf(encoded[index]);
  assert.ok(code >= 0);
  const mutated = BASE64_ALPHABET[code ^ 1];
  return `${encoded.slice(0, index)}${mutated}${encoded.slice(index + 1)}`;
}

function sealWithTagLength(key: Buffer, table: string, rowId: string, value: unknown, authTagLength: number): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength });
  cipher.setAAD(Buffer.from(`infinite:evidence:v1:${table}:${rowId}`, "utf8"));
  const encrypted = Buffer.concat([cipher.update(canonicalJson(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  assert.equal(tag.length, authTagLength);
  return JSON.stringify({
    v: 1,
    n: nonce.toString("base64"),
    c: encrypted.toString("base64"),
    t: tag.toString("base64"),
  });
}

test("sealRow and openRow roundtrip primitives, nested objects, arrays, and UTF-8 strings", () => {
  const key = randomBytes(32);
  const cases: unknown[] = [
    null,
    true,
    false,
    0,
    42,
    -3.5,
    "",
    "plain ascii",
    "café 🚀 日本語 — Ω",
    "line1\n\t\"quoted\"\\slash",
    [],
    {},
    [1, "two", null, false, { nested: ["a", { deep: 99 }] }],
    { z: "last", a: [1, 2, { b: true, c: "🎉" }], m: null },
  ];

  for (let index = 0; index < cases.length; index++) {
    const value = cases[index];
    const sealed = sealRow(key, "run_events", `row-${index}`, value);
    const envelope = parseEnvelope(sealed);
    assert.equal(envelope.v, 1);
    assert.equal(typeof envelope.n, "string");
    assert.equal(typeof envelope.c, "string");
    assert.equal(typeof envelope.t, "string");
    assert.deepEqual(openRow(key, "run_events", `row-${index}`, sealed), value);
  }

  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2, a: "x" });
  const sealedNullProto = sealRow(key, "run_events", "row-null-proto", nullProto);
  assert.deepEqual(openRow(key, "run_events", "row-null-proto", sealedNullProto), { a: "x", b: 2 });
});

test("openRow rejects non-canonical base64 envelopes", () => {
  const key = randomBytes(32);
  const sealed = sealRow(key, "run_events", "row-1", { ok: true });
  const env = parseEnvelope(sealed);
  const envOne = parseEnvelope(sealRow(key, "run_events", "row-1", 1));
  const envTwo = parseEnvelope(sealRow(key, "run_events", "row-1", 12));

  assert.equal(env.t.endsWith("=="), true);
  assert.equal(envOne.c.endsWith("=="), true);
  assert.equal(envTwo.c.endsWith("=") && !envTwo.c.endsWith("=="), true);

  const malformedEnvelopes: SealedEnvelope[] = [
    { ...env, n: ` ${env.n}` },
    { ...env, c: `${env.c}\n` },
    { ...env, t: `${env.t.slice(0, 4)} ${env.t.slice(4)}` },
    { ...env, n: `-${env.n.slice(1)}` },
    { ...env, c: `_${env.c.slice(1)}` },
    { ...env, t: `!${env.t.slice(1)}` },
    { ...env, t: env.t.slice(0, -2) },
    { ...env, t: env.t.slice(0, -1) },
    { ...envOne, c: envOne.c.slice(0, -2) },
    { ...envOne, c: envOne.c.slice(0, -1) },
    { ...envTwo, c: envTwo.c.slice(0, -1) },
    { ...env, t: flipTrailingPadBit(env.t) },
    { ...envOne, c: flipTrailingPadBit(envOne.c) },
    { ...envTwo, c: flipTrailingPadBit(envTwo.c) },
  ];

  for (const candidate of malformedEnvelopes) {
    assert.throws(() => openRow(key, "run_events", "row-1", JSON.stringify(candidate)), INVALID_ENVELOPE);
  }
});

test("openRow rejects truncated and oversized GCM tags", () => {
  const key = randomBytes(32);

  for (const tagLength of [4, 8, 12]) {
    const sealedTruncated = sealWithTagLength(key, "run_events", "row-1", { ok: true }, tagLength);
    assert.throws(() => openRow(key, "run_events", "row-1", sealedTruncated), INVALID_ENVELOPE);
  }

  const env = parseEnvelope(sealRow(key, "run_events", "row-1", { ok: true }));
  const oversizedTag = Buffer.concat([Buffer.from(env.t, "base64"), randomBytes(4)]).toString("base64");
  assert.throws(() => openRow(key, "run_events", "row-1", JSON.stringify({ ...env, t: oversizedTag })), INVALID_ENVELOPE);
});

test("openRow rejects invalid nonce lengths, unsupported versions, non-object envelopes, and AAD or key mismatches", () => {
  const key = randomBytes(32);
  const sealed = sealRow(key, "run_events", "row-1", { secret: "value" });
  const env = parseEnvelope(sealed);

  for (const badNonceBytes of [8, 16]) {
    const badNonce = randomBytes(badNonceBytes).toString("base64");
    assert.throws(() => openRow(key, "run_events", "row-1", JSON.stringify({ ...env, n: badNonce })), INVALID_ENVELOPE);
  }

  const unsupportedEnvelopes: unknown[] = [
    { ...env, v: 2 },
    { ...env, v: 0 },
    { ...env, v: "1" },
    { n: env.n, c: env.c, t: env.t },
    { ...env, n: 123 },
    { ...env, c: null },
    { ...env, t: [] },
  ];
  for (const candidate of unsupportedEnvelopes) {
    assert.throws(() => openRow(key, "run_events", "row-1", JSON.stringify(candidate)), UNSUPPORTED_ENVELOPE);
  }

  for (const nonObject of ["null", "[]", "[1,2]", '"text"', "42", "true"]) {
    assert.throws(() => openRow(key, "run_events", "row-1", nonObject), INVALID_ENVELOPE);
  }

  assert.throws(() => openRow(key, "store_meta", "row-1", sealed));
  assert.throws(() => openRow(key, "run_events", "row-2", sealed));
  assert.throws(() => openRow(randomBytes(32), "run_events", "row-1", sealed));
});

test("canonicalJson serializes deterministically and rejects invalid values", () => {
  assert.equal(canonicalJson(null), "null");
  assert.equal(canonicalJson(true), "true");
  assert.equal(canonicalJson(false), "false");
  assert.equal(canonicalJson(0), "0");
  assert.equal(canonicalJson(-0), "0");
  assert.equal(canonicalJson(42), "42");
  assert.equal(canonicalJson(-12.5), "-12.5");
  assert.equal(canonicalJson(""), '""');
  assert.equal(canonicalJson('hello\n"world"\\'), '"hello\\n\\"world\\"\\\\"');

  assert.equal(canonicalJson({ z: 1, a: 2, m: { d: 4, c: 3 } }), '{"a":2,"m":{"c":3,"d":4},"z":1}');
  assert.equal(canonicalJson({ a: 1, B: 2, _: 3, "ä": 4 }), '{"B":2,"_":3,"a":1,"ä":4}');
  assert.equal(canonicalJson(Object.assign(Object.create(null) as Record<string, unknown>, { b: 1, a: 2 })), '{"a":2,"b":1}');

  const shared = { x: 1 };
  assert.equal(canonicalJson({ b: shared, a: shared }), '{"a":{"x":1},"b":{"x":1}}');

  for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, { a: Number.NaN }, [Number.POSITIVE_INFINITY]]) {
    assert.throws(() => canonicalJson(nonFinite), { name: "TypeError", message: "Canonical JSON requires finite numbers" });
  }

  for (const nonJson of [undefined, BigInt(1), Symbol("s"), () => 1, { a: undefined }, [undefined]]) {
    assert.throws(() => canonicalJson(nonJson), { name: "TypeError", message: "Canonical JSON accepts only JSON values" });
  }

  const selfObj: Record<string, unknown> = {};
  selfObj.self = selfObj;
  const selfArr: unknown[] = [];
  selfArr.push(selfArr);
  const mutualA: Record<string, unknown> = {};
  const mutualB: Record<string, unknown> = { a: mutualA };
  mutualA.b = mutualB;

  for (const cyclic of [selfObj, selfArr, mutualA]) {
    assert.throws(() => canonicalJson(cyclic), { name: "TypeError", message: "Canonical JSON cannot hold a cycle" });
  }

  class Box {
    value: number;
    constructor(value: number) {
      this.value = value;
    }
  }

  for (const nonPlain of [new Date(0), new Map(), new Set(), /abc/, new Box(1)]) {
    assert.throws(() => canonicalJson(nonPlain), { name: "TypeError", message: "Canonical JSON accepts only plain objects" });
  }
});
