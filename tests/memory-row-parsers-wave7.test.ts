import assert from "node:assert/strict";
import { generateKeyPairSync, hkdfSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { MemoryMutation, MemoryProcessingPolicy, MemoryRecordPayload } from "@infinite/remote";
import { sealMemoryEnvelope, unsealMemoryEnvelope } from "../packages/host/src/memory/crypto.js";
import { MEMORY_RECOVERY_GENESIS_HASH, createMemoryRecoveryDelta } from "../packages/host/src/memory/recovery.js";
import {
  parseStoredGrantPayload,
  parseStoredMutation,
  parseStoredOwnerBinding,
  parseStoredRebindContext,
  parseStoredRecordPayload,
  parseStoredSourcePayload,
  parseStoredWorkspaceBinding,
  parseVaultKeyCheck,
} from "../packages/host/src/memory/row-parsers.js";
import { MemoryStoreService } from "../packages/host/src/memory/store.js";

const corruptionError = { name: "Error", message: "Corrupt encrypted memory row" };
const unsafeInteger = Number.MAX_SAFE_INTEGER + 1;
const timestamp = "2026-10-23T12:00:00.000Z";
const workspaceId = "11111111-1111-4111-8111-111111111111";
const collectionId = "22222222-2222-4222-8222-222222222222";
const recordId = "33333333-3333-4333-8333-333333333333";
const requestId = "44444444-4444-4444-8444-444444444444";
const eventId = "55555555-5555-4555-8555-555555555555";
const owner = { kind: "device", deviceId: "synthetic-owner-device" } as const;
const principalId = "synthetic-owner-principal";
const hostId = "synthetic-host";
const bindingDigest = "a".repeat(64);
const payloadDigest = "b".repeat(64);
const resourceKey = "c".repeat(64);
const repositoryBindings = [{
  repositoryIdentity: "d".repeat(64),
  projectIds: ["synthetic-project"],
  rootIdentityDigest: "e".repeat(64),
}];
const workspaceBinding = {
  workspaceId,
  repositoryBindings,
  bindingDigest,
  state: "active",
  createdAt: timestamp,
  updatedAt: timestamp,
};
const ownerBinding = {
  principalId,
  deviceId: owner.deviceId,
  workspaceId,
  bindingEpoch: 1,
  grantEpoch: 2,
  capabilities: ["administer", "read"],
  state: "active",
  intentEventId: eventId,
};
const recordPayload: MemoryRecordPayload = {
  content: "Use the workspace runbook for release checks.",
  kind: "claim",
  sensitivity: "standard",
  sourceRefs: [],
  derivedFrom: [],
  validFrom: null,
  validUntil: null,
  metadata: { runbook: { tags: ["release", "verification"], reviewed: true, confidence: 0.75, reference: null } },
};
const storedRecord = {
  workspaceId,
  payload: {
    ...recordPayload,
    sourceRefs: [{ sourceEnrollmentId: collectionId, sourceId: "synthetic-runbook", sourceRevision: "v1" }],
    derivedFrom: [{ recordId, recordRevision: 1 }],
    validFrom: timestamp,
  },
  provenanceClass: "reviewed-lesson",
  authorPrincipalId: principalId,
  payloadDigest,
};
const processingPolicy: MemoryProcessingPolicy = {
  mode: "local_lexical_only",
  operations: [],
  maxInputBytes: 0,
  maxInputTokens: 0,
  maxOutputTokens: 0,
  maxCostMicrounits: "0",
};
const retentionPolicy = { rawPayloadDays: 0, candidateDays: 90, sourceValidationDays: 90, archivedDays: 365, receiptMinimumDays: 365 };
const enrollmentFields = {
  sourceType: "owner-context",
  stableSourceId: "synthetic-runbook",
  allowedFields: ["content"],
  processingPolicy,
  retentionPolicy,
} as const;
const storedSource = { ...enrollmentFields, bindingDigest, enrolledByPrincipal: principalId, enrolledAt: timestamp };
const responseBinding = { hostId, workspaceId, collectionIds: [collectionId], bindingEpoch: 1, taskBindingId: null, requestId };
const committedMutation = {
  state: "committed",
  response: {
    binding: responseBinding,
    receipt: { requestId, payloadDigest, operation: "record_create", outcome: "committed", resourceId: recordId, resultingRevision: 1, committedAt: timestamp },
  },
  eventId,
  resourceKey,
  targetCollectionId: collectionId,
};
const rebindContext = {
  operation: { type: "workspace_review_binding", repositoryBindingsDigest: bindingDigest },
  workspaceId,
  expectedBindingEpoch: 2,
  resourceId: workspaceId,
};

const rowCases: Array<{
  name: string;
  parse: (value: unknown) => unknown;
  valid: Record<string, unknown>;
  requiredField: string;
  malformed: Array<readonly [string, unknown]>;
}> = [
  {
    name: "workspace binding",
    parse: parseStoredWorkspaceBinding,
    valid: workspaceBinding,
    requiredField: "workspaceId",
    malformed: [
      ["empty workspace ID", { ...workspaceBinding, workspaceId: "" }],
      ["binding digest with the wrong type", { ...workspaceBinding, bindingDigest: [] }],
      ["unknown state", { ...workspaceBinding, state: "deleted" }],
      ["repository with a non-string project ID", { ...workspaceBinding, repositoryBindings: [{ ...repositoryBindings[0], projectIds: [null] }] }],
    ],
  },
  {
    name: "owner binding",
    parse: parseStoredOwnerBinding,
    valid: ownerBinding,
    requiredField: "deviceId",
    malformed: [
      ["string grant epoch", { ...ownerBinding, grantEpoch: "2" }],
      ["negative grant epoch", { ...ownerBinding, grantEpoch: -1 }],
      ["unsafe binding epoch", { ...ownerBinding, bindingEpoch: unsafeInteger }],
      ["unknown capability", { ...ownerBinding, capabilities: ["read", "owner"] }],
    ],
  },
  {
    name: "record payload",
    parse: parseStoredRecordPayload,
    valid: storedRecord,
    requiredField: "payloadDigest",
    malformed: [
      ["array payload", { ...storedRecord, payload: [] }],
      ["unknown provenance", { ...storedRecord, provenanceClass: "imported" }],
      ["unsafe lineage revision", { ...storedRecord, payload: { ...storedRecord.payload, derivedFrom: [{ recordId, recordRevision: unsafeInteger }] } }],
      ["non-string source revision", { ...storedRecord, payload: { ...storedRecord.payload, sourceRefs: [{ sourceEnrollmentId: collectionId, sourceId: "synthetic-runbook", sourceRevision: 1 }] } }],
      ["array metadata", { ...storedRecord, payload: { ...storedRecord.payload, metadata: [] } }],
    ],
  },
  {
    name: "grant payload",
    parse: parseStoredGrantPayload,
    valid: { subjectId: "synthetic-reader-device" },
    requiredField: "subjectId",
    malformed: [
      ["non-string subject ID", { subjectId: 42 }],
      ["empty subject ID", { subjectId: "" }],
    ],
  },
  {
    name: "source payload",
    parse: parseStoredSourcePayload,
    valid: storedSource,
    requiredField: "stableSourceId",
    malformed: [
      ["unknown source type", { ...storedSource, sourceType: "browser-history" }],
      ["non-string allowed field", { ...storedSource, allowedFields: ["content", false] }],
      ["unsafe input limit", { ...storedSource, processingPolicy: { ...processingPolicy, maxInputBytes: unsafeInteger } }],
      ["external budget in local-only processing", { ...storedSource, processingPolicy: { ...processingPolicy, maxCostMicrounits: "1" } }],
      ["unsupported raw retention", { ...storedSource, retentionPolicy: { ...retentionPolicy, rawPayloadDays: 1 } }],
      ["short receipt retention", { ...storedSource, retentionPolicy: { ...retentionPolicy, receiptMinimumDays: 364 } }],
      ["non-numeric retention limit", { ...storedSource, retentionPolicy: { ...retentionPolicy, candidateDays: "90" } }],
    ],
  },
  {
    name: "mutation receipt",
    parse: parseStoredMutation,
    valid: committedMutation,
    requiredField: "eventId",
    malformed: [
      ["pending result missing status", { ...committedMutation, state: "pending" }],
      ["non-string collection ID", { ...committedMutation, response: { ...committedMutation.response, binding: { ...responseBinding, collectionIds: [1] } } }],
      ["unsafe receipt revision", { ...committedMutation, response: { ...committedMutation.response, receipt: { ...committedMutation.response.receipt, resultingRevision: unsafeInteger } } }],
    ],
  },
  {
    name: "pending witness context",
    parse: parseStoredRebindContext,
    valid: rebindContext,
    requiredField: "operation",
    malformed: [
      ["unsafe expected epoch", { ...rebindContext, expectedBindingEpoch: unsafeInteger }],
      ["operation missing review digest", { ...rebindContext, operation: { type: "workspace_review_binding" } }],
      ["erase referring to two records", { ...rebindContext, operation: { type: "record_erase", recordId, reasonCode: "owner_request" }, resourceId: collectionId }],
      ["non-string source ID in revocation", { ...rebindContext, operation: { type: "source_revoke", sourceEnrollmentId: 42 } }],
    ],
  },
];

test("vault key check rows must decode to strings", () => {
  const keyCheck = "infinite-memory-vault-key-v1";
  assert.equal(parseVaultKeyCheck(keyCheck), keyCheck);
  assert.equal(parseVaultKeyCheck(""), "");
  for (const invalid of [undefined, null, [], 42, false, { value: keyCheck }]) {
    assert.throws(() => parseVaultKeyCheck(invalid), corruptionError);
  }
});

for (const { name, parse, valid, requiredField, malformed } of rowCases) {
  test(`${name} rows project known fields and reject corrupt values`, () => {
    assert.deepEqual(parse(valid), valid);
    const unknownFields = JSON.parse('{"extra":"ignored","__proto__":{"unexpected":true},"constructor":"ignored","prototype":"ignored"}');
    assert.deepEqual(parse({ ...valid, ...unknownFields }), valid);

    const missing = { ...valid };
    delete missing[requiredField];
    const inherited = Object.assign(Object.create({ [requiredField]: valid[requiredField] }), missing);
    const invalidValues: Array<readonly [string, unknown]> = [
      ["null", null],
      ["array", []],
      ["string", "not an object"],
      ["number", 42],
      ["boolean", false],
      ["missing field", missing],
      ["inherited field", inherited],
      ...malformed,
    ];
    for (const [label, value] of invalidValues) {
      assert.throws(() => parse(value), corruptionError, label);
    }
  });
}

test("encrypted source rows preserve explicit external processing destinations", () => {
  const destination = { operation: "embedding", providerId: "synthetic-provider", endpointId: "synthetic-endpoint", modelId: "synthetic-model" };
  const policy = {
    mode: "configured_external",
    operations: [destination],
    maxInputBytes: 4096,
    maxInputTokens: 512,
    maxOutputTokens: 8,
    maxCostMicrounits: "250",
  };
  const source = { ...storedSource, processingPolicy: policy };
  assert.deepEqual(parseStoredSourcePayload(source).processingPolicy, policy);
  assert.throws(() => parseStoredSourcePayload({
    ...source,
    processingPolicy: { ...policy, operations: [{ ...destination, modelId: 42 }] },
  }), corruptionError);
});

test("encrypted mutation receipts preserve pending recovery and failed review results", () => {
  const recoveryDelta = createMemoryRecoveryDelta({
    sequence: 1,
    workspaceKey: "f".repeat(64),
    objectKey: resourceKey,
    action: "binding-retire",
    eventId,
    priorHash: MEMORY_RECOVERY_GENESIS_HASH,
    timestamp,
  });
  const status = { requestId, payloadDigest, operation: "workspace_review_binding", receipt: null };
  const pending = {
    state: "pending",
    eventId,
    resourceKey,
    targetCollectionId: null,
    recoveryDelta,
    response: {
      binding: { ...responseBinding, collectionIds: [] },
      status: {
        ...status,
        state: "pending",
        error: { error: "unavailable", message: "Waiting for recovery acknowledgement.", retryable: true, requestId },
      },
    },
  };
  assert.deepEqual(parseStoredMutation(pending), pending);
  assert.throws(() => parseStoredMutation({ ...pending, recoveryDelta: { ...recoveryDelta, sequence: unsafeInteger } }), corruptionError);

  const failed = {
    ...pending,
    state: "failed",
    response: {
      ...pending.response,
      status: {
        ...status,
        state: "failed",
        error: { error: "stale_binding_epoch", message: "Workspace binding changed.", retryable: false, requestId },
      },
    },
  };
  assert.deepEqual(parseStoredMutation(failed), failed);
});

test("pending witness contexts preserve each supported recovery operation", () => {
  const operations = [
    { type: "grant_revoke", grantId: collectionId },
    { type: "record_archive", recordId },
    { type: "record_erase", recordId, reasonCode: "owner_request" },
    { type: "source_revoke", sourceEnrollmentId: collectionId },
  ] as const;
  for (const operation of operations) {
    const resourceId = "recordId" in operation ? recordId : collectionId;
    const context = { ...rebindContext, operation, resourceId, expectedBindingEpoch: 1 };
    assert.deepEqual(parseStoredRebindContext(context), context);
  }
});

test("getRecord rejects malformed plaintext inside an authenticated SQLite row", async t => {
  const directory = mkdtempSync(join(tmpdir(), "infinite-memory-row-"));
  const databasePath = join(directory, "canonical.sqlite");
  const vaultKey = Buffer.alloc(32, 0x42);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let store: MemoryStoreService | undefined;
  t.after(() => {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const memory = store = new MemoryStoreService({
    databasePath,
    vaultKey,
    hostId,
    resolvePrincipal(selector) {
      if (selector.kind === "device" && selector.deviceId === owner.deviceId) {
        return { principalId, ...owner, deviceRole: "owner", state: "active" };
      }
      return undefined;
    },
    resolveWorkspaceBinding(id) {
      return id === workspaceId ? { workspaceId, bindingEpoch: 1, bindingDigest, repositoryBindings, state: "active" } : undefined;
    },
    recoveryPublicKey: publicKey.export({ type: "spki", format: "der" }),
    recoveryWitness: {
      async readFresh(challenge) {
        const head = { challenge, headHash: MEMORY_RECOVERY_GENESIS_HASH, sequence: 0 };
        return { ...head, signature: sign(null, Buffer.from(JSON.stringify(head)), privateKey).toString("base64") };
      },
      async readDeltas() { throw new Error("Unexpected recovery history read"); },
      async append() { throw new Error("Unexpected recovery append"); },
    },
    now: () => Date.parse(timestamp),
  });
  await memory.openRecovery();
  memory.provisionWorkspaceMemory({ intentEventId: randomUUID(), actor: owner, workspaceId, expectedBindingEpoch: 1, bindingDigest });

  async function mutate(expectedRevision: number, op: MemoryMutation["op"]) {
    const { value } = await memory.mutate({ actor: owner, workspaceId, request: { requestId: randomUUID(), expectedRevision, expectedBindingEpoch: 1, op } });
    assert.ok("receipt" in value);
    return value.receipt;
  }

  const collection = await mutate(1, { type: "collection_create", scope: "private" });
  const collectionId = collection.resourceId;
  const readerDeviceId = "synthetic-reader-device";
  const grant = await mutate(1, { type: "grant_set", collectionId, subjectKind: "device", subjectId: readerDeviceId, capabilities: ["read"] });
  const source = await mutate(2, { type: "source_enroll", collectionId, ...enrollmentFields, allowedFields: [...enrollmentFields.allowedFields] });
  const record = await mutate(2, { type: "record_create", collectionId, payload: recordPayload });

  assert.equal(memory.listGrants(owner, workspaceId, { collectionId }).value.items.find(item => item.id === grant.resourceId)?.subjectId, readerDeviceId);
  assert.equal(memory.listSources(owner, workspaceId, { collectionId }).value.items.find(item => item.id === source.resourceId)?.stableSourceId, enrollmentFields.stableSourceId);
  assert.equal(memory.getRecord(owner, record.resourceId).value.record.content, recordPayload.content);

  const db = new DatabaseSync(databasePath);
  try {
    const original = db.prepare("SELECT encrypted_payload FROM memory_records WHERE record_id=?").get(record.resourceId);
    const encrypted = original?.encrypted_payload;
    assert.ok(typeof encrypted === "string");
    const encryptionKey = Buffer.from(hkdfSync("sha256", vaultKey, "infinite-memory-kdf-v1", "infinite-memory:row-encryption:v1", 32));
    const aad = `infinite:memory:v1:memory_records:${record.resourceId}:${record.resultingRevision}`;
    const stored: { payload: MemoryRecordPayload } = JSON.parse(unsealMemoryEnvelope(encryptionKey, 1, aad, encrypted));
    const malformed = { ...stored, payload: { ...stored.payload, content: 42 } };
    const ciphertext = sealMemoryEnvelope(encryptionKey, 1, aad, JSON.stringify(malformed));
    const update = db.prepare("UPDATE memory_records SET encrypted_payload=? WHERE record_id=?").run(ciphertext, record.resourceId);
    assert.equal(update.changes, 1);
  } finally {
    db.close();
  }

  assert.throws(() => memory.getRecord(owner, record.resourceId), corruptionError);
});
