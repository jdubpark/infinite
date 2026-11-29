import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  MEMORY_AUTH_TAG_BYTES,
  MEMORY_NONCE_BYTES,
  sealCompactGcm,
  sealMemoryEnvelope,
  unsealCompactGcm,
  unsealMemoryEnvelope,
} from "../packages/host/src/memory/crypto.js";

test("sealMemoryEnvelope and unsealMemoryEnvelope roundtrip and match wire format", () => {
  const key = randomBytes(32);
  const aad = "infinite:memory:v1:memory_records:rec-1:1";
  for (const plaintext of ["", JSON.stringify({ hello: "world", unicode: "café" }), "x".repeat(4096)]) {
    const sealed = sealMemoryEnvelope(key, 1, aad, plaintext);
    assert.equal(unsealMemoryEnvelope(key, 1, aad, sealed), plaintext);
    const parsed = JSON.parse(sealed) as { v: number; n: string; c: string; t: string };
    assert.equal(parsed.v, 1);
    const nonce = Buffer.from(parsed.n, "base64");
    const ciphertext = Buffer.from(parsed.c, "base64");
    const tag = Buffer.from(parsed.t, "base64");
    assert.equal(nonce.length, MEMORY_NONCE_BYTES);
    assert.equal(tag.length, MEMORY_AUTH_TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: MEMORY_AUTH_TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    assert.equal(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"), plaintext);
  }
});

test("unsealMemoryEnvelope rejects truncated and oversized GCM authentication tags", () => {
  const key = randomBytes(32);
  const aad = "infinite:memory:v1:memory_records:rec-tag:1";
  for (const tagBytes of [4, 8, 12] as const) {
    const nonce = randomBytes(MEMORY_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: tagBytes });
    cipher.setAAD(Buffer.from(aad, "utf8"));
    const ciphertext = Buffer.concat([cipher.update("secret", "utf8"), cipher.final()]);
    const raw = JSON.stringify({
      v: 1,
      n: nonce.toString("base64"),
      c: ciphertext.toString("base64"),
      t: cipher.getAuthTag().toString("base64"),
    });
    assert.throws(
      () => unsealMemoryEnvelope(key, 1, aad, raw),
      { message: "Invalid encrypted memory authentication tag length" },
    );
  }

  const envelope = JSON.parse(sealMemoryEnvelope(key, 1, aad, "secret")) as {
    v: number;
    n: string;
    c: string;
    t: string;
  };
  const oversizedTag = Buffer.concat([Buffer.from(envelope.t, "base64"), randomBytes(4)]).toString("base64");
  assert.throws(
    () => unsealMemoryEnvelope(key, 1, aad, JSON.stringify({ ...envelope, t: oversizedTag })),
    { message: "Invalid encrypted memory authentication tag length" },
  );
});

test("unsealMemoryEnvelope rejects wrong nonces, non-strict base64, invalid envelopes, wrong version, and AAD mismatch", () => {
  const key = randomBytes(32);
  const aad = "infinite:memory:v1:memory_records:rec-err:1";
  const valid = JSON.parse(sealMemoryEnvelope(key, 1, aad, "payload")) as {
    v: number;
    n: string;
    c: string;
    t: string;
  };

  for (const raw of ["null", "[]", "123", "\"str\""]) {
    assert.throws(() => unsealMemoryEnvelope(key, 1, aad, raw), { message: "Invalid encrypted memory envelope" });
  }

  for (const unsupported of [
    { ...valid, v: 2 },
    { v: 1, c: valid.c, t: valid.t },
    { v: 1, n: valid.n, t: valid.t },
    { v: 1, n: valid.n, c: valid.c },
    { v: 1, n: 123, c: valid.c, t: valid.t },
    { v: 1, n: valid.n, c: null, t: valid.t },
    { v: 1, n: valid.n, c: valid.c, t: [] },
  ]) {
    assert.throws(
      () => unsealMemoryEnvelope(key, 1, aad, JSON.stringify(unsupported)),
      { message: "Unsupported encrypted memory envelope" },
    );
  }

  for (const nonceBytes of [0, 8, 16]) {
    assert.throws(
      () => unsealMemoryEnvelope(key, 1, aad, JSON.stringify({ ...valid, n: randomBytes(nonceBytes).toString("base64") })),
      { message: "Invalid encrypted memory envelope" },
    );
  }

  for (const field of ["n", "c", "t"] as const) {
    for (const badBase64 of ["not-base64!", "AA", "AA=", "A====", " AA==", "AAAA\n"]) {
      assert.throws(() => unsealMemoryEnvelope(key, 1, aad, JSON.stringify({ ...valid, [field]: badBase64 })));
    }
  }

  assert.throws(() => unsealMemoryEnvelope(key, 1, "infinite:memory:v1:memory_records:other:1", JSON.stringify(valid)));
  assert.throws(() => unsealMemoryEnvelope(randomBytes(32), 1, aad, JSON.stringify(valid)));
});

test("sealCompactGcm and unsealCompactGcm roundtrip and match wire format", () => {
  const key = randomBytes(32);
  const aad = "mapping\0part:handle";
  for (const plaintext of ["", JSON.stringify({ handle: "h1", ok: true }), "compact-unicode-π"]) {
    const sealed = sealCompactGcm(key, aad, plaintext);
    assert.equal(unsealCompactGcm(key, aad, sealed), plaintext);
    const raw = Buffer.from(sealed, "base64url");
    assert.ok(raw.length >= MEMORY_NONCE_BYTES + MEMORY_AUTH_TAG_BYTES);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      raw.subarray(0, MEMORY_NONCE_BYTES),
      { authTagLength: MEMORY_AUTH_TAG_BYTES },
    );
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(raw.subarray(MEMORY_NONCE_BYTES, MEMORY_NONCE_BYTES + MEMORY_AUTH_TAG_BYTES));
    const decoded = Buffer.concat([
      decipher.update(raw.subarray(MEMORY_NONCE_BYTES + MEMORY_AUTH_TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
    assert.equal(decoded, plaintext);
  }
});

test("unsealCompactGcm rejects short payloads, invalid base64url, flipped bits, and AAD mismatch", () => {
  const key = randomBytes(32);
  const aad = "reason\0partition-1";
  const sealed = sealCompactGcm(key, aad, "quarantined reason");

  for (const byteCount of [0, 12, 27]) {
    assert.throws(
      () => unsealCompactGcm(key, aad, randomBytes(byteCount).toString("base64url")),
      { message: "Invalid compact encrypted payload" },
    );
  }

  for (const bad of ["+", "/", "=", " ", "bad+char", "bad/char", `${sealed}=`, ` ${sealed}`]) {
    assert.throws(() => unsealCompactGcm(key, aad, bad), { message: "Invalid base64url payload" });
  }

  for (const mod1 of ["A", "AAAAA", `${sealed}${"A".repeat((5 - (sealed.length % 4)) % 4)}`]) {
    assert.equal(mod1.length % 4, 1);
    assert.throws(() => unsealCompactGcm(key, aad, mod1), { message: "Invalid base64url payload" });
  }

  const raw = Buffer.from(sealed, "base64url");
  const flippedTag = Buffer.from(raw);
  flippedTag[MEMORY_NONCE_BYTES] ^= 0x01;
  assert.throws(() => unsealCompactGcm(key, aad, flippedTag.toString("base64url")));

  const flippedBody = Buffer.from(raw);
  flippedBody[flippedBody.length - 1] ^= 0x01;
  assert.throws(() => unsealCompactGcm(key, aad, flippedBody.toString("base64url")));

  assert.throws(() => unsealCompactGcm(key, "reason\0partition-2", sealed));
  assert.throws(() => unsealCompactGcm(randomBytes(32), aad, sealed));
});

test("unsealMemoryEnvelope and unsealCompactGcm reject non-canonical trailing base64 and base64url pad bits", () => {
  const key = randomBytes(32);
  const aad = "infinite:memory:v1:memory_records:pad:1";
  const sealedEnvelope = sealMemoryEnvelope(key, 1, aad, JSON.stringify({ pad: true }));
  const parsed = JSON.parse(sealedEnvelope) as { v: number; n: string; c: string; t: string };
  assert.equal(parsed.t.endsWith("=="), true);
  const b64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const tagLastIdx = b64Alphabet.indexOf(parsed.t[parsed.t.length - 3]!);
  const mutatedTag = `${parsed.t.slice(0, -3)}${b64Alphabet[tagLastIdx ^ 1]}==`;
  assert.equal(Buffer.from(mutatedTag, "base64").equals(Buffer.from(parsed.t, "base64")), true);
  assert.throws(
    () => unsealMemoryEnvelope(key, 1, aad, JSON.stringify({ ...parsed, t: mutatedTag })),
    /Invalid base64/,
  );

  const compactAad = "mapping\0pad:handle";
  const b64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  for (const [sample, expectedMod] of [["a", 3], ["abc", 2]] as const) {
    const compactSealed = sealCompactGcm(key, compactAad, sample);
    assert.equal(compactSealed.length % 4, expectedMod);
    const lastIdx = b64UrlAlphabet.indexOf(compactSealed[compactSealed.length - 1]!);
    const mutatedCompact = `${compactSealed.slice(0, -1)}${b64UrlAlphabet[lastIdx ^ 1]}`;
    assert.equal(Buffer.from(mutatedCompact, "base64url").equals(Buffer.from(compactSealed, "base64url")), true);
    assert.throws(
      () => unsealCompactGcm(key, compactAad, mutatedCompact),
      { message: "Invalid base64url payload" },
    );
  }
});
