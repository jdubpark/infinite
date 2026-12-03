import { z } from "zod";
import {
  MEMORY_ERROR_STATUS,
  type MemoryError,
  type MemoryMutationResult,
  type MemoryMutationStatusResult,
  type MemorySourceEnrollment,
} from "@infinite/remote";
import { validateMemoryRecordPayload } from "./policy.js";
import type { MemoryRecoveryDelta } from "./recovery.js";

function plainObject<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.preprocess(raw => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
    const prototype = Object.getPrototypeOf(raw);
    return prototype === Object.prototype || prototype === null ? raw : null;
  }, z.object(shape));
}

function parseRow<T>(schema: z.ZodType<T>, raw: unknown): T {
  try {
    return schema.parse(raw);
  } catch {
    throw new Error("Corrupt encrypted memory row");
  }
}

const text = z.string();
const nonempty = text.min(1);
const integer = z.int().nonnegative();
const strings = z.array(text);
const capability = z.enum(["read", "propose", "review", "curate", "feedback", "share", "publish", "administer", "erase"]);

const ownerBinding = plainObject({
  principalId: text,
  deviceId: text,
  workspaceId: text,
  bindingEpoch: integer,
  grantEpoch: integer,
  capabilities: z.array(capability),
  state: z.enum(["active", "revoked"]),
  intentEventId: text,
});

const workspaceBinding = plainObject({
  workspaceId: nonempty,
  repositoryBindings: z.array(plainObject({
    repositoryIdentity: text,
    projectIds: strings,
    rootIdentityDigest: text,
  })),
  bindingDigest: text,
  state: z.enum(["active", "review-required", "retired"]),
  createdAt: text,
  updatedAt: text,
});

const recordPayload = plainObject({
  workspaceId: text,
  payload: z.unknown().transform(validateMemoryRecordPayload),
  provenanceClass: z.enum(["owner-authored", "source-evidence", "model-candidate", "reviewed-lesson", "advisory-outcome"]),
  authorPrincipalId: text,
  payloadDigest: text,
});

const grantPayload = plainObject({ subjectId: nonempty });

const sourcePayload = plainObject({
  sourceType: z.enum(["repository-briefing", "understanding-catalog", "owner-context", "linear-reference", "legacy-brain-import", "routing-outcome", "session-history"]),
  stableSourceId: nonempty,
  bindingDigest: text,
  allowedFields: z.array(nonempty).min(1),
  processingPolicy: plainObject({
    mode: z.enum(["local_lexical_only", "configured_external"]),
    operations: z.array(plainObject({
      operation: z.enum(["extraction", "embedding", "consolidation", "deep-recall"]),
      providerId: nonempty,
      endpointId: nonempty,
      modelId: nonempty,
    })).max(20),
    maxInputBytes: integer,
    maxInputTokens: integer,
    maxOutputTokens: integer,
    maxCostMicrounits: text.regex(/^(0|[1-9][0-9]*)$/),
  }).refine(policy => policy.mode === "local_lexical_only"
    ? policy.operations.length === 0 && policy.maxInputBytes === 0 && policy.maxInputTokens === 0
      && policy.maxOutputTokens === 0 && policy.maxCostMicrounits === "0"
    : policy.operations.length > 0 && policy.maxInputBytes > 0 && policy.maxInputTokens > 0 && policy.maxCostMicrounits !== "0"),
  retentionPolicy: plainObject({
    rawPayloadDays: z.literal(0),
    candidateDays: integer,
    sourceValidationDays: integer,
    archivedDays: integer,
    receiptMinimumDays: integer.min(365),
  }),
  enrolledByPrincipal: text,
  enrolledAt: text,
});

const operationName = z.enum([
  "collection_create", "record_create", "record_propose", "grant_set", "grant_revoke",
  "source_enroll", "source_pause", "source_revoke", "record_archive", "record_erase", "workspace_review_binding",
]);
const responseBinding = plainObject({
  hostId: text,
  workspaceId: text,
  collectionIds: strings,
  bindingEpoch: integer,
  taskBindingId: text.nullable(),
  requestId: text,
});
const receiptFields = {
  requestId: text,
  payloadDigest: text,
  operation: operationName,
};
const receipt = plainObject({
  ...receiptFields,
  outcome: z.literal("committed"),
  resourceId: text,
  resultingRevision: integer,
  committedAt: text,
});
const error = plainObject({
  error: z.custom<MemoryError["error"]>(value => typeof value === "string" && Object.hasOwn(MEMORY_ERROR_STATUS, value)),
  message: text,
  retryable: z.boolean(),
  requestId: text.optional(),
  currentRevision: integer.optional(),
  retryAfterMs: integer.optional(),
});
const recoveryDelta = plainObject({
  sequence: integer,
  workspaceKey: text,
  objectKey: text,
  action: z.enum(["revoke", "erase", "binding-retire", "grant-revoke", "source-revoke"]),
  eventId: text,
  priorHash: text,
  deltaHash: text,
  timestamp: text,
});
const mutationFields = {
  eventId: text,
  resourceKey: text,
  targetCollectionId: text.nullable(),
  recoveryDelta: recoveryDelta.optional(),
};
const mutation = z.union([
  plainObject({
    ...mutationFields,
    state: z.literal("committed"),
    response: plainObject({ binding: responseBinding, receipt }),
  }),
  plainObject({
    ...mutationFields,
    state: z.enum(["pending", "failed"]),
    response: plainObject({
      binding: responseBinding,
      status: plainObject({
        ...receiptFields,
        state: z.enum(["pending", "failed"]),
        receipt: z.null(),
        error,
      }),
    }),
  }).refine(row => row.state === row.response.status.state),
]);

const rebindContext = plainObject({
  operation: z.union([
    plainObject({ type: z.literal("workspace_review_binding"), repositoryBindingsDigest: text.regex(/^[a-f0-9]{64}$/) }),
    plainObject({ type: z.literal("record_archive"), recordId: nonempty }),
    plainObject({ type: z.literal("record_erase"), recordId: nonempty, reasonCode: nonempty }),
    plainObject({ type: z.literal("grant_revoke"), grantId: nonempty }),
    plainObject({ type: z.literal("source_revoke"), sourceEnrollmentId: nonempty }),
  ]),
  workspaceId: text,
  expectedBindingEpoch: integer.positive(),
  resourceId: text,
}).refine(({ operation, resourceId, workspaceId }) => {
  switch (operation.type) {
    case "workspace_review_binding": return resourceId === workspaceId;
    case "record_archive":
    case "record_erase": return resourceId === operation.recordId;
    case "grant_revoke": return resourceId === operation.grantId;
    case "source_revoke": return resourceId === operation.sourceEnrollmentId;
  }
});

export type StoredOwnerBinding = z.infer<typeof ownerBinding>;
export type StoredWorkspaceBinding = z.infer<typeof workspaceBinding>;
export type StoredRecordPayload = z.infer<typeof recordPayload>;
export type StoredGrantPayload = z.infer<typeof grantPayload>;
export type StoredSourcePayload = Omit<MemorySourceEnrollment, "id" | "workspaceId" | "collectionId" | "status" | "revision">;
export type StoredMutation = {
  state: "pending" | "committed" | "failed";
  response: MemoryMutationResult | MemoryMutationStatusResult;
  eventId: string;
  resourceKey: string;
  targetCollectionId: string | null;
  recoveryDelta?: MemoryRecoveryDelta;
};
export type StoredRebindContext = z.infer<typeof rebindContext>;

export function parseVaultKeyCheck(raw: unknown): string {
  return parseRow(text, raw);
}

export function parseStoredWorkspaceBinding(raw: unknown): StoredWorkspaceBinding {
  return parseRow(workspaceBinding, raw);
}

export function parseStoredOwnerBinding(raw: unknown): StoredOwnerBinding {
  return parseRow(ownerBinding, raw);
}

export function parseStoredRecordPayload(raw: unknown): StoredRecordPayload {
  return parseRow(recordPayload, raw);
}

export function parseStoredGrantPayload(raw: unknown): StoredGrantPayload {
  return parseRow(grantPayload, raw);
}

export function parseStoredSourcePayload(raw: unknown): StoredSourcePayload {
  return parseRow(sourcePayload, raw);
}

export function parseStoredMutation(raw: unknown): StoredMutation {
  return parseRow(mutation, raw);
}

export function parseStoredRebindContext(raw: unknown): StoredRebindContext {
  return parseRow(rebindContext, raw);
}
