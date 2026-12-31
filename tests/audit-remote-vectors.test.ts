import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_ACTIONS,
  computeAuditRowHash,
  computeHaltDigest,
  computeHaltEpochDigest,
  encodeAuditPreimage,
  evaluateWitnessCheckpoint,
  normalizeCheckpointPublicKey,
  verifyCheckpointSignature,
  verifyEd25519,
  verifyProofRows,
  type AuditAction,
  type AuditCheckpoint,
  type AuditProofPage,
  type AuditProofRow,
  type RestoreCurrentSummary,
  type SignedCheckpoint,
  type WitnessRecord,
} from "@infinite/remote";
import { EvidenceStore, evidenceDatabasePath } from "../packages/host/src/evidence/store.js";
import { AuditChain, permissionAuditPort } from "../packages/host/src/evidence/audit-chain.js";
import { hashAuditRowFast } from "../packages/host/src/evidence/audit-chain-verify.js";
import { signCheckpointWithSeed } from "../packages/host/src/audit/checkpoint.js";

type HashVector = {
  name: string;
  instanceId: string;
  seq: number;
  createdAt: string;
  action: AuditAction;
  actorRef?: string;
  objectRef?: string;
  detailDigest: string;
  prevHash?: string;
  expectedPreimageBytes: number;
  expectedHash: string;
};

type VectorFile = {
  version: 1;
  hashVectors: HashVector[];
  emptyHaltDigest: string;
  checkpointSeedHex: string;
  auditActions: string[];
  signedCheckpoint: SignedCheckpoint;
};

const vectors = JSON.parse(
  readFileSync(new URL("../packages/remote/test-vectors/audit-hash-v1.json", import.meta.url), "utf8"),
) as VectorFile;

test("audit hash v1 test vectors match preimage lengths, remote hashes, and host fast hashes", () => {
  assert.deepEqual([...AUDIT_ACTIONS], vectors.auditActions);
  assert.equal(verifyCheckpointSignature(vectors.signedCheckpoint), true);
  assert.deepEqual(
    signCheckpointWithSeed(Buffer.from(vectors.checkpointSeedHex, "hex"), vectors.signedCheckpoint.checkpoint),
    vectors.signedCheckpoint,
  );
  const scratch = Buffer.allocUnsafe(512);
  for (const v of vectors.hashVectors) {
    const preimage = encodeAuditPreimage({
      instanceId: v.instanceId,
      seq: v.seq,
      createdAt: v.createdAt,
      action: v.action,
      ...(v.actorRef ? { actorRef: v.actorRef } : {}),
      ...(v.objectRef ? { objectRef: v.objectRef } : {}),
      detailDigest: v.detailDigest,
      ...(v.prevHash ? { prevHash: v.prevHash } : {}),
    });
    assert.equal(preimage.length, v.expectedPreimageBytes, `${v.name} preimage length`);
    const remoteHash = computeAuditRowHash({
      instanceId: v.instanceId,
      seq: v.seq,
      createdAt: v.createdAt,
      action: v.action,
      ...(v.actorRef ? { actorRef: v.actorRef } : {}),
      ...(v.objectRef ? { objectRef: v.objectRef } : {}),
      detailDigest: v.detailDigest,
      ...(v.prevHash ? { prevHash: v.prevHash } : {}),
    });
    assert.equal(remoteHash, v.expectedHash, `${v.name} remote hash`);

    const fastHash = hashAuditRowFast(
      scratch,
      Buffer.from(v.instanceId, "utf8"),
      v.seq,
      v.createdAt,
      v.action,
      v.actorRef ? Buffer.from(v.actorRef, "hex") : null,
      v.objectRef ? Buffer.from(v.objectRef, "hex") : null,
      Buffer.from(v.detailDigest, "hex"),
      v.prevHash ? Buffer.from(v.prevHash, "hex") : null,
    ).toString("hex");
    assert.equal(fastHash, v.expectedHash, `${v.name} host fast hash`);
  }

  const [v1, v2, v3] = vectors.hashVectors;
  const toRow = (v: HashVector): AuditProofRow => ({
    seq: v.seq,
    createdAt: v.createdAt,
    action: v.action,
    ...(v.actorRef ? { actorRef: v.actorRef } : {}),
    ...(v.objectRef ? { objectRef: v.objectRef } : {}),
    detailDigest: v.detailDigest,
    ...(v.prevHash ? { prevHash: v.prevHash } : {}),
    hash: v.expectedHash,
  });

  const valid = verifyProofRows(v1!.instanceId, [toRow(v1!), toRow(v2!)], 1, undefined, { seq: 2, hash: v2!.expectedHash });
  assert.equal(valid.ok, true);

  const skipped = verifyProofRows(v1!.instanceId, [toRow(v1!), toRow(v3!)], 1, undefined);
  assert.equal(skipped.ok, false);
  if (!skipped.ok) assert.equal(skipped.reason, "gap");
});

test("halt digest vector, epoch digest determinism, and Ed25519 checkpoint signing interop", () => {
  assert.equal(computeHaltDigest(0, []), vectors.emptyHaltDigest);

  const haltDigestA = computeHaltDigest(2, [
    { haltId: "b", scope: "project", projectId: "p1", requestId: "r1", at: 1000 },
    { haltId: "a", scope: "host", requestId: "r2", at: 2000 },
  ]);
  const haltDigestB = computeHaltDigest(2, [
    { haltId: "a", scope: "host", requestId: "r2", at: 2000 },
    { haltId: "b", scope: "project", projectId: "p1", requestId: "r1", at: 1000 },
  ]);
  assert.equal(haltDigestA, haltDigestB);

  const epochDigest = computeHaltEpochDigest({
    revision: 3,
    host: "00000000-0000-4000-8000-000000000010",
    hostGen: 2,
    projects: { alpha: "00000000-0000-4000-8000-000000000011" },
    projectGens: { alpha: 3 },
  });
  const epochDigestDiffGen = computeHaltEpochDigest({
    revision: 3,
    host: "00000000-0000-4000-8000-000000000010",
    hostGen: 3,
    projects: { alpha: "00000000-0000-4000-8000-000000000011" },
    projectGens: { alpha: 3 },
  });
  assert.notEqual(epochDigest, epochDigestDiffGen);

  const checkpoint: AuditCheckpoint = {
    version: 1,
    instanceId: "00000000-0000-4000-8000-000000000001",
    restoreEpoch: 0,
    seq: 2,
    headHash: vectors.hashVectors[1]!.expectedHash,
    haltRevision: 2,
    haltDigest: haltDigestA,
    haltEpochRevision: 3,
    haltEpochDigest: epochDigest,
    state: "consistent",
    recordedAt: "2026-12-29T14:30:36.000001Z",
  };
  const seed = Buffer.from(vectors.checkpointSeedHex, "hex");
  const signed = signCheckpointWithSeed(seed, checkpoint);
  assert.equal(verifyCheckpointSignature(signed), true);

  const tamperedField = { ...signed, checkpoint: { ...checkpoint, haltEpochDigest: epochDigestDiffGen } };
  assert.equal(verifyCheckpointSignature(tamperedField), false);

  const sigBytes = Buffer.from(signed.signature, "base64url");
  sigBytes[0] = sigBytes[0]! ^ 0x01;
  assert.equal(verifyCheckpointSignature({ ...signed, signature: sigBytes.toString("base64url") }), false);

  const identityPub = Buffer.alloc(32);
  identityPub[0] = 0x01;
  assert.equal(verifyCheckpointSignature({
    ...signed,
    publicKey: identityPub.toString("base64url"),
    signature: Buffer.concat([identityPub, Buffer.alloc(32)]).toString("base64url"),
  }), false);

  const overflowSig = Buffer.from(signed.signature, "base64url");
  overflowSig.fill(0xff, 32, 64);
  assert.equal(verifyCheckpointSignature({ ...signed, signature: overflowSig.toString("base64url") }), false);
});

test("pure-TS Ed25519 matches RFC 8032 Section 7.1 test vectors and rejects small-order and non-canonical inputs", () => {
  const rfcVectors = [
    {
      pub: "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
      msg: "",
      sig: "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
    },
    {
      pub: "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
      msg: "72",
      sig: "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
    },
    {
      pub: "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
      msg: "af82",
      sig: "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
    },
  ];
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  for (const vec of rfcVectors) {
    const pub = Buffer.from(vec.pub, "hex");
    const msg = Buffer.from(vec.msg, "hex");
    const sig = Buffer.from(vec.sig, "hex");
    assert.equal(verifyEd25519(sig, msg, pub), true);
    const nodePub = createPublicKey({ key: Buffer.concat([spkiPrefix, pub]), format: "der", type: "spki" });
    assert.equal(nodeVerify(null, msg, nodePub, sig), true);
    const flipped = Buffer.from(sig);
    flipped[63] ^= 0x01;
    assert.equal(verifyEd25519(flipped, msg, pub), false);
  }

  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const seed = randomBytes(32);
  const priv = createPrivateKey({ key: Buffer.concat([pkcs8Prefix, seed]), format: "der", type: "pkcs8" });
  const pubDer = createPublicKey(priv).export({ format: "der", type: "spki" }) as Buffer;
  const pubRaw = pubDer.subarray(pubDer.length - 32);
  const msg = Buffer.from("infinite-ed25519-edge", "utf8");
  const validSig = nodeSign(null, msg, priv);
  assert.equal(verifyEd25519(validSig, msg, pubRaw), true);

  const nonCanonicalS = Buffer.from(validSig);
  nonCanonicalS.fill(0xff, 32, 64);
  assert.equal(verifyEd25519(nonCanonicalS, msg, pubRaw), false);

  const nonCanonicalY = Buffer.alloc(32, 0xff);
  nonCanonicalY[31] = 0x7f;
  assert.equal(verifyEd25519(validSig, msg, nonCanonicalY), false);

  const smallOrderIdentity = Buffer.alloc(32, 0);
  smallOrderIdentity[0] = 1;
  assert.equal(verifyEd25519(validSig, msg, smallOrderIdentity), false);

  const smallOrderTwo = Buffer.alloc(32, 0xff);
  smallOrderTwo[0] = 0xec;
  smallOrderTwo[31] = 0x7f;
  assert.equal(verifyEd25519(validSig, msg, smallOrderTwo), false);
});

test("witness pagination preserves locally verified boundary hash and detects forged boundary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-witness-page-"));
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  try {
    store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    for (let i = 0; i < 6; i++) {
      store.write(tx => chain.appendInTx(tx, { action: "fuse.close", detail: { i } }));
    }
    const seed = Buffer.from("11".repeat(32), "hex");
    const head1 = chain.proof(0, 1);
    const ckpt1 = signCheckpointWithSeed(seed, {
      version: 1,
      instanceId: head1.instanceId,
      restoreEpoch: 0,
      seq: 1,
      headHash: head1.rows[0]!.hash,
      haltRevision: 0,
      haltDigest: computeHaltDigest(0, []),
      haltEpochRevision: 0,
      haltEpochDigest: "0".repeat(64),
      state: "consistent",
      recordedAt: "2026-12-29T14:30:35.123456Z",
    });
    const fullHead = chain.head()!;
    const ckpt7 = signCheckpointWithSeed(seed, {
      version: 1,
      instanceId: fullHead.instanceId,
      restoreEpoch: 0,
      seq: fullHead.seq,
      headHash: fullHead.hash,
      haltRevision: 0,
      haltDigest: computeHaltDigest(0, []),
      haltEpochRevision: 0,
      haltEpochDigest: "0".repeat(64),
      state: "consistent",
      recordedAt: "2026-12-29T14:30:36.123456Z",
    });

    const persisted: WitnessRecord[] = [];
    const posted: string[] = [];
    const pin = await evaluateWitnessCheckpoint({
      connection: "sim://page",
      stored: undefined,
      incoming: ckpt1,
      role: "owner",
      maxProofRowsPerRefresh: 3,
      persistRecord: rec => { persisted.push(structuredClone(rec)); },
      transport: {
        fetchProof: async (after, limit) => chain.proof(after, limit),
        fetchRestoreCurrent: async () => undefined,
        postWitness: async req => {
          assert.ok(persisted.length > 0, "witness record must persist before postWitness");
          posted.push(req.kind);
        },
        requestId: () => "req-1",
      },
    });
    assert.equal(pin.outcome, "pinned");
    assert.deepEqual(posted, ["ack"]);

    const chunk1 = await evaluateWitnessCheckpoint({
      connection: "sim://page",
      stored: pin.record,
      incoming: ckpt7,
      role: "owner",
      maxProofRowsPerRefresh: 3,
      persistRecord: rec => { persisted.push(structuredClone(rec)); },
      transport: {
        fetchProof: async (after, limit) => chain.proof(after, limit),
        fetchRestoreCurrent: async () => undefined,
        postWitness: async req => { posted.push(req.kind); },
        requestId: () => "req-2",
      },
    });
    assert.equal(chunk1.outcome, "pending-proof");
    assert.equal(chunk1.record?.pendingProof?.lastSeq, 4);
    assert.equal(chunk1.record?.pendingProof?.lastHash, chain.rowHashAt(4));

    const forged = await evaluateWitnessCheckpoint({
      connection: "sim://page",
      stored: chunk1.record,
      incoming: ckpt7,
      role: "owner",
      maxProofRowsPerRefresh: 3,
      transport: {
        fetchProof: async (after, limit) => {
          const page = chain.proof(after, limit);
          if (page.rows[0]) page.rows[0] = { ...page.rows[0], prevHash: "f".repeat(64) };
          return page;
        },
        fetchRestoreCurrent: async () => undefined,
        postWitness: async () => {},
        requestId: () => "req-3",
      },
    });
    assert.equal(forged.outcome, "alarm");
    assert.equal(forged.alarm?.code, "fork");

    const chunk2 = await evaluateWitnessCheckpoint({
      connection: "sim://page",
      stored: chunk1.record,
      incoming: ckpt7,
      role: "owner",
      maxProofRowsPerRefresh: 3,
      transport: {
        fetchProof: async (after, limit) => chain.proof(after, limit),
        fetchRestoreCurrent: async () => undefined,
        postWitness: async req => { posted.push(req.kind); },
        requestId: () => "req-4",
      },
    });
    assert.equal(chunk2.outcome, "advanced");
    assert.equal(chunk2.record?.signed.checkpoint.seq, 7);
    assert.equal(chunk2.record?.pendingProof, undefined);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AuditChain enforces active tx, append-only triggers, run shredding, verifyRange predecessor, and permissionAuditPort", () => {
  const dir = mkdtempSync(join(tmpdir(), "audit-chain-unit-"));
  const key = randomBytes(32);
  let store: EvidenceStore | undefined;
  try {
    store = new EvidenceStore({ databasePath: evidenceDatabasePath(dir), vaultKey: key });
    const chain = new AuditChain({ store, vaultKey: key });
    const port = permissionAuditPort(chain);

    assert.throws(() => chain.appendInTx({} as never, { action: "fuse.close", detail: {} }), TypeError);

    const a1 = store.write(tx => port.appendInTx(tx, {
      action: "permission.delivery.intent",
      actor: "host:permission-delivery",
      objectId: "pd-1",
      runId: "run-1",
      at: "2020-01-01T00:00:00.000Z",
      detail: { decisionId: "pd-1", channel: "interactive", kind: "intent", at: "ignored" },
    }));
    assert.equal(a1.seq, 2);
    assert.match(a1.hash, /^[0-9a-f]{64}$/);

    const a2 = store.write(tx => chain.appendInTx(tx, {
      action: "permission.delivery.receipt",
      actor: { kind: "host", id: "permission-delivery" },
      object: { kind: "permission-decision", id: "pd-1" },
      runId: "run-1",
      detail: { decisionId: "pd-1", kind: "receipt" },
    }));
    assert.equal(a2.seq, 3);

    assert.throws(() => store!.write(tx => {
      tx.run("DELETE FROM audit_chain WHERE seq = 2");
    }), /append-only/);
    assert.throws(() => store!.write(tx => {
      tx.run("UPDATE audit_chain SET action = 'fuse.close' WHERE seq = 2");
    }), /append-only/);

    assert.equal(store.deleteRun("run-1"), true);
    const afterShred = store.read(db => db.get<{ encrypted_detail: string | null; shredded_at: string | null }>(
      "SELECT encrypted_detail, shredded_at FROM audit_chain WHERE seq = 2",
    ));
    assert.equal(afterShred?.encrypted_detail, null);
    assert.notEqual(afterShred?.shredded_at, null);

    const full = chain.verifyFromGenesis();
    assert.equal(full.ok, true);
    const rangeOk = chain.verifyRange(2, 3);
    assert.equal(rangeOk.ok, true);
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("witness restore prefix pagination continues across head advances and verifies head extension (M3)", async () => {
  const seed = Buffer.from(vectors.checkpointSeedHex, "hex");
  const instanceId = "00000000-0000-4000-8000-000000000001";
  const rows: AuditProofRow[] = [];
  const addRow = (action: AuditProofRow["action"]) => {
    const seq = rows.length + 1;
    const prevHash = seq === 1 ? undefined : rows[seq - 2]!.hash;
    const createdAt = `2026-12-29T14:30:${String(seq).padStart(2, "0")}.000001Z`;
    const detailDigest = createHash("sha256").update(`m3-${seq}`).digest("hex");
    const hash = computeAuditRowHash({
      instanceId,
      seq,
      createdAt,
      action,
      detailDigest,
      ...(prevHash ? { prevHash } : {}),
    });
    rows.push({ seq, createdAt, action, detailDigest, ...(prevHash ? { prevHash } : {}), hash });
  };

  addRow("chain.genesis");
  addRow("permission.delivery.intent");
  addRow("permission.delivery.receipt");
  addRow("permission.delivery.intent");
  addRow("permission.delivery.receipt");
  addRow("permission.delivery.intent");
  addRow("restore.declared");
  addRow("restore.acknowledged");

  const makeCkpt = (restoreEpoch: number, seq: number): SignedCheckpoint => signCheckpointWithSeed(seed, {
    version: 1,
    instanceId,
    restoreEpoch,
    seq,
    headHash: rows[seq - 1]!.hash,
    haltRevision: 0,
    haltDigest: vectors.emptyHaltDigest,
    haltEpochRevision: 0,
    haltEpochDigest: "1".repeat(64),
    state: "consistent",
    recordedAt: rows[seq - 1]!.createdAt,
  });

  const fetchedAfters: number[] = [];
  let currentEpoch = 0;
  let currentSeq = 2;
  const restoreSummary: RestoreCurrentSummary = {
    instanceId,
    restoreId: "00000000-0000-4000-8000-000000000099",
    reason: "Backup restore",
    declaredAt: rows[6]!.createdAt,
    declaredBy: "operator",
    declaredSeq: 7,
    priorRestoreEpoch: 0,
    restoreEpoch: 1,
    base: { seq: 6, headHash: rows[5]!.hash },
    acknowledged: { seq: 8, at: rows[7]!.createdAt, lostRows: 0 },
  };
  const transport = {
    fetchProof: async (afterSeq: number, limit: number): Promise<AuditProofPage> => {
      fetchedAfters.push(afterSeq);
      const slice = rows.slice(afterSeq, Math.min(currentSeq, afterSeq + limit));
      return {
        instanceId,
        restoreEpoch: currentEpoch,
        rows: slice,
        head: { seq: currentSeq, hash: rows[currentSeq - 1]!.hash },
        more: afterSeq + slice.length < currentSeq,
      };
    },
    fetchRestoreCurrent: async () => restoreSummary,
    postWitness: async () => {},
    requestId: () => `req-${fetchedAfters.length}`,
  };

  const pinned = await evaluateWitnessCheckpoint({
    connection: "test://host",
    stored: undefined,
    incoming: makeCkpt(0, 2),
    role: "owner",
    maxProofRowsPerRefresh: 2,
    transport,
  });
  assert.equal(pinned.outcome, "pinned");

  currentEpoch = 1;
  currentSeq = 8;
  const r1 = await evaluateWitnessCheckpoint({
    connection: "test://host",
    stored: pinned.record,
    incoming: makeCkpt(1, 8),
    role: "owner",
    maxProofRowsPerRefresh: 2,
    transport,
  });
  assert.equal(r1.outcome, "pending-proof");
  assert.equal(r1.record?.pendingProof?.mode, "restore-prefix");
  assert.equal(r1.record?.pendingProof?.lastSeq, 4);

  addRow("permission.delivery.receipt");
  addRow("permission.delivery.intent");
  currentSeq = 10;
  const fetchesBeforeResume = fetchedAfters.length;
  const r2 = await evaluateWitnessCheckpoint({
    connection: "test://host",
    stored: r1.record,
    incoming: makeCkpt(1, 10),
    role: "owner",
    maxProofRowsPerRefresh: 2,
    transport,
  });
  assert.equal(r2.outcome, "restored");
  assert.equal(r2.record?.signed.checkpoint.seq, 10);
  assert.equal(r2.restoreNotice?.lostRows, 0);
  assert.deepEqual(
    fetchedAfters.slice(fetchesBeforeResume),
    [4, 8],
    "prefix pagination must continue from seq 4 without restarting and then verify the seq 8..10 extension",
  );
});

test("R3-9: alarmed witness paginates long unacked restore proof across refreshes and emits restorePrompt", async () => {
  const seed = Buffer.from(vectors.checkpointSeedHex, "hex");
  const instanceId = "00000000-0000-4000-8000-000000000001";
  const rows: AuditProofRow[] = [];
  const addRow = (action: AuditProofRow["action"], tag: string) => {
    const seq = rows.length + 1;
    const prevHash = seq === 1 ? undefined : rows[seq - 2]!.hash;
    const createdAt = `2026-12-29T15:00:${String(seq).padStart(2, "0")}.000001Z`;
    const detailDigest = createHash("sha256").update(`r3-9-${tag}-${seq}`).digest("hex");
    const hash = computeAuditRowHash({
      instanceId,
      seq,
      createdAt,
      action,
      detailDigest,
      ...(prevHash ? { prevHash } : {}),
    });
    rows.push({ seq, createdAt, action, detailDigest, ...(prevHash ? { prevHash } : {}), hash });
  };
  addRow("chain.genesis", "base");
  addRow("fuse.close", "base");
  addRow("restore.declared", "restore");
  addRow("halt.engage.intent", "restore");
  addRow("halt.engage.applied", "restore");
  addRow("halt.epochs.reminted", "restore");
  addRow("fuse.close", "restore");

  const makeCkpt = (restoreEpoch: number, seq: number): SignedCheckpoint => signCheckpointWithSeed(seed, {
    version: 1,
    instanceId,
    restoreEpoch,
    seq,
    headHash: rows[seq - 1]!.hash,
    haltRevision: 0,
    haltDigest: vectors.emptyHaltDigest,
    haltEpochRevision: 0,
    haltEpochDigest: "1".repeat(64),
    state: "held",
    recordedAt: rows[seq - 1]!.createdAt,
  });

  const restoreSummary: RestoreCurrentSummary = {
    instanceId,
    restoreId: "00000000-0000-4000-8000-000000000088",
    reason: "Long restore under alarm",
    declaredAt: rows[2]!.createdAt,
    declaredBy: "operator",
    declaredSeq: 3,
    priorRestoreEpoch: 0,
    restoreEpoch: 1,
    base: { seq: 2, headHash: rows[1]!.hash },
  };

  let reqN = 0;
  const transport = {
    fetchProof: async (afterSeq: number, limit: number): Promise<AuditProofPage> => {
      const slice = rows.slice(afterSeq, Math.min(rows.length, afterSeq + limit));
      return {
        instanceId,
        restoreEpoch: 1,
        rows: slice,
        head: { seq: rows.length, hash: rows[rows.length - 1]!.hash },
        more: afterSeq + slice.length < rows.length,
      };
    },
    fetchRestoreCurrent: async () => restoreSummary,
    postWitness: async () => {},
    requestId: () => `r3-9-${++reqN}`,
  };

  const pinned = await evaluateWitnessCheckpoint({
    connection: "test://alarm-restore",
    stored: undefined,
    incoming: makeCkpt(2, 7),
    role: "owner",
    transport,
  });
  assert.equal(pinned.outcome, "pinned");

  let stored = pinned.record;
  const incoming = makeCkpt(1, 7);
  const step1 = await evaluateWitnessCheckpoint({
    connection: "test://alarm-restore",
    stored,
    incoming,
    role: "owner",
    holdReasons: ["restore-unacknowledged"],
    maxProofRowsPerRefresh: 2,
    transport,
  });
  assert.equal(step1.outcome, "alarm");
  assert.equal(step1.restorePrompt, undefined);
  assert.equal(step1.record?.pendingProof?.mode, "alarm-restore");
  assert.equal(step1.record?.pendingProof?.lastSeq, 4);

  const step2 = await evaluateWitnessCheckpoint({
    connection: "test://alarm-restore",
    stored: step1.record,
    incoming,
    role: "owner",
    holdReasons: ["restore-unacknowledged"],
    maxProofRowsPerRefresh: 2,
    transport,
  });
  assert.equal(step2.outcome, "alarm");
  assert.equal(step2.restorePrompt, undefined);
  assert.equal(step2.record?.pendingProof?.lastSeq, 6);

  const step3 = await evaluateWitnessCheckpoint({
    connection: "test://alarm-restore",
    stored: step2.record,
    incoming,
    role: "owner",
    holdReasons: ["restore-unacknowledged"],
    maxProofRowsPerRefresh: 2,
    transport,
  });
  assert.equal(step3.outcome, "alarm");
  assert.equal(step3.record?.pendingProof, undefined);
  assert.ok(step3.restorePrompt, "alarmed witness must emit verified restorePrompt after final chunk");
  assert.equal(step3.restorePrompt.summary.restoreId, restoreSummary.restoreId);
  assert.equal(step3.restorePrompt.lostRows, 5);
});

test("R3-10: invalid restore prefix pages raise fork alarm without lost-head, while genuine pre-base divergence reports lost-head", async () => {
  const seed = Buffer.from(vectors.checkpointSeedHex, "hex");
  const instanceId = "00000000-0000-4000-8000-000000000001";
  const buildChain = (tag: string, startRows: AuditProofRow[], actions: AuditProofRow["action"][]): AuditProofRow[] => {
    const out = [...startRows];
    for (const action of actions) {
      const seq = out.length + 1;
      const prevHash = seq === 1 ? undefined : out[seq - 2]!.hash;
      const createdAt = `2026-12-29T15:10:${String(seq).padStart(2, "0")}.000001Z`;
      const detailDigest = createHash("sha256").update(`${tag}-${seq}`).digest("hex");
      const hash = computeAuditRowHash({
        instanceId,
        seq,
        createdAt,
        action,
        detailDigest,
        ...(prevHash ? { prevHash } : {}),
      });
      out.push({ seq, createdAt, action, detailDigest, ...(prevHash ? { prevHash } : {}), hash });
    }
    return out;
  };

  const genesis = buildChain("g", [], ["chain.genesis"]);
  const oldBranch = buildChain("old", genesis, ["fuse.close"]);
  const newBranch = buildChain("new", genesis, ["fuse.close", "fuse.close", "fuse.close", "restore.declared", "restore.acknowledged"]);
  const makeCkpt = (restoreEpoch: number, row: AuditProofRow): SignedCheckpoint => signCheckpointWithSeed(seed, {
    version: 1,
    instanceId,
    restoreEpoch,
    seq: row.seq,
    headHash: row.hash,
    haltRevision: 0,
    haltDigest: vectors.emptyHaltDigest,
    haltEpochRevision: 0,
    haltEpochDigest: "1".repeat(64),
    state: "consistent",
    recordedAt: row.createdAt,
  });

  const restoreSummary: RestoreCurrentSummary = {
    instanceId,
    restoreId: "00000000-0000-4000-8000-000000000077",
    reason: "Prefix validation test",
    declaredAt: newBranch[4]!.createdAt,
    declaredBy: "operator",
    declaredSeq: 5,
    priorRestoreEpoch: 0,
    restoreEpoch: 1,
    base: { seq: 4, headHash: newBranch[3]!.hash },
    acknowledged: { seq: 6, at: newBranch[5]!.createdAt, lostRows: 2 },
  };
  const pinnedCkpt = makeCkpt(0, oldBranch[1]!);
  const restoredCkpt = makeCkpt(1, newBranch[5]!);
  const pinRes = await evaluateWitnessCheckpoint({
    connection: "test://prefix-guard",
    stored: undefined,
    incoming: pinnedCkpt,
    role: "owner",
    transport: {
      fetchProof: async () => ({ instanceId, restoreEpoch: 0, rows: [], head: { seq: 2, hash: oldBranch[1]!.hash }, more: false }),
      fetchRestoreCurrent: async () => undefined,
      postWitness: async () => {},
      requestId: () => "pin",
    },
  });
  const stored = pinRes.record!;

  for (const mode of ["empty", "mismatched", "corrupt"] as const) {
    const posted: string[] = [];
    const res = await evaluateWitnessCheckpoint({
      connection: "test://prefix-guard",
      stored,
      incoming: restoredCkpt,
      role: "owner",
      transport: {
        fetchProof: async (afterSeq: number, limit: number): Promise<AuditProofPage> => {
          if (afterSeq === 4) {
            return { instanceId, restoreEpoch: 1, rows: newBranch.slice(4, 6), head: { seq: 6, hash: newBranch[5]!.hash }, more: false };
          }
          if (mode === "empty") {
            return { instanceId, restoreEpoch: 1, rows: [], head: { seq: 6, hash: newBranch[5]!.hash }, more: false };
          }
          if (mode === "mismatched") {
            return { instanceId, restoreEpoch: 99, rows: newBranch.slice(afterSeq, afterSeq + limit), head: { seq: 6, hash: newBranch[5]!.hash }, more: false };
          }
          const bad = structuredClone(newBranch.slice(afterSeq, Math.min(4, afterSeq + limit)));
          bad[0]!.hash = "f".repeat(64);
          return { instanceId, restoreEpoch: 1, rows: bad, head: { seq: 6, hash: newBranch[5]!.hash }, more: false };
        },
        fetchRestoreCurrent: async () => restoreSummary,
        postWitness: async req => { posted.push(req.kind); },
        requestId: () => `bad-${mode}-${posted.length}`,
      },
    });
    assert.equal(res.outcome, "alarm", `${mode} prefix must raise alarm`);
    assert.equal(res.alarm?.code, "fork", `${mode} prefix must raise fork`);
    assert.equal(res.record?.signed.checkpoint.headHash, pinnedCkpt.checkpoint.headHash, `${mode} must retain original stored checkpoint`);
    assert.equal(posted.includes("lost-head"), false, `${mode} must never report lost-head`);
  }

  const genuinePosted: string[] = [];
  const genuine = await evaluateWitnessCheckpoint({
    connection: "test://prefix-guard",
    stored,
    incoming: restoredCkpt,
    role: "owner",
    transport: {
      fetchProof: async (afterSeq: number, limit: number): Promise<AuditProofPage> => {
        const slice = newBranch.slice(afterSeq, Math.min(newBranch.length, afterSeq + limit));
        return { instanceId, restoreEpoch: 1, rows: slice, head: { seq: 6, hash: newBranch[5]!.hash }, more: afterSeq + slice.length < newBranch.length };
      },
      fetchRestoreCurrent: async () => restoreSummary,
      postWitness: async req => { genuinePosted.push(req.kind); },
      requestId: () => `genuine-${genuinePosted.length}`,
    },
  });
  assert.equal(genuine.outcome, "restored");
  assert.deepEqual(genuinePosted, ["lost-head", "ack"]);
});

test("M2: normalizeCheckpointPublicKey and expectedPublicKey enforce hex/base64url pinning on first and later contacts", async () => {
  const seedA = Buffer.from(vectors.checkpointSeedHex, "hex");
  const seedB = Buffer.from("22".repeat(32), "hex");
  const checkpoint: AuditCheckpoint = {
    version: 1,
    instanceId: "00000000-0000-4000-8000-000000000001",
    restoreEpoch: 0,
    seq: 1,
    headHash: vectors.hashVectors[0]!.expectedHash,
    haltRevision: 0,
    haltDigest: vectors.emptyHaltDigest,
    haltEpochRevision: 0,
    haltEpochDigest: "1".repeat(64),
    state: "consistent",
    recordedAt: vectors.hashVectors[0]!.createdAt,
  };
  const signedA = signCheckpointWithSeed(seedA, checkpoint);
  const signedB = signCheckpointWithSeed(seedB, checkpoint);
  const hexA = Buffer.from(signedA.publicKey, "base64url").toString("hex");
  const hexB = Buffer.from(signedB.publicKey, "base64url").toString("hex");

  assert.equal(normalizeCheckpointPublicKey(hexA), signedA.publicKey);
  assert.equal(normalizeCheckpointPublicKey(signedA.publicKey), signedA.publicKey);
  assert.equal(normalizeCheckpointPublicKey(hexA.toUpperCase()), undefined);
  assert.equal(normalizeCheckpointPublicKey(`${signedA.publicKey}=`), undefined);
  assert.equal(normalizeCheckpointPublicKey("01" + "00".repeat(31)), undefined);
  assert.equal(normalizeCheckpointPublicKey("ff".repeat(31) + "7f"), undefined);
  assert.equal(normalizeCheckpointPublicKey("not-a-key"), undefined);

  const noopTransport = {
    fetchProof: async () => ({
      instanceId: checkpoint.instanceId,
      restoreEpoch: 0,
      rows: [],
      head: { seq: 1, hash: checkpoint.headHash },
      more: false,
    }),
    fetchRestoreCurrent: async () => undefined,
    postWitness: async () => {},
    requestId: () => "m2-req",
  };

  let persistedOnMismatch = false;
  const mismatchFirst = await evaluateWitnessCheckpoint({
    connection: "test://m2",
    stored: undefined,
    incoming: signedA,
    role: "owner",
    expectedPublicKey: hexB,
    persistRecord: () => { persistedOnMismatch = true; },
    transport: noopTransport,
  });
  assert.equal(mismatchFirst.outcome, "alarm");
  assert.equal(mismatchFirst.alarm?.code, "identity-changed");
  assert.equal(mismatchFirst.record, undefined);
  assert.equal(persistedOnMismatch, false);

  const malformedPin = await evaluateWitnessCheckpoint({
    connection: "test://m2",
    stored: undefined,
    incoming: signedA,
    role: "owner",
    expectedPublicKey: "01" + "00".repeat(31),
    transport: noopTransport,
  });
  assert.equal(malformedPin.outcome, "alarm");
  assert.equal(malformedPin.alarm?.code, "identity-changed");
  assert.equal(malformedPin.record, undefined);

  const pinned = await evaluateWitnessCheckpoint({
    connection: "test://m2",
    stored: undefined,
    incoming: signedA,
    role: "owner",
    expectedPublicKey: hexA,
    transport: noopTransport,
  });
  assert.equal(pinned.outcome, "pinned");
  assert.equal(pinned.record?.publicKey, signedA.publicKey);

  const storedDisagrees = await evaluateWitnessCheckpoint({
    connection: "test://m2",
    stored: pinned.record,
    incoming: signedB,
    role: "owner",
    expectedPublicKey: hexB,
    transport: noopTransport,
  });
  assert.equal(storedDisagrees.outcome, "alarm");
  assert.equal(storedDisagrees.alarm?.code, "identity-changed");
});
