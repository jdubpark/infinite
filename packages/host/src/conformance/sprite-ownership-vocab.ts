import {
  boolField,
  enumField,
  intField,
  nonEmptyString,
  nonNegativeInt,
  nullableEnumField,
  nullableInt,
  nullablePositiveInt,
  nullableString,
  positiveInt,
  type KindSpec,
} from "./machine.js";

export const SPRITE_RECOVER_EXIT_REASONS = [
  "not-eligible",
  "exited",
  "answering",
  "identity-missing",
  "census-alive",
  "changed",
  "budget",
  "absent",
  "lookup-error",
  "owner-mismatch",
  "channel-missing",
  "started",
  "preparation-failed",
] as const;

export const SPRITE_OWNERSHIP_VOCABULARY: Readonly<Record<string, KindSpec>> = {
  "sprite.process-observed": {
    source: "harness",
    fields: {
      pid: positiveInt,
      boot: nonEmptyString,
      born: nonEmptyString,
      alive: boolField,
    },
  },
  "sprite.org-observed": {
    source: "harness",
    fields: {
      name: nonEmptyString,
      present: boolField,
    },
  },
  "sprite.journal-observed": {
    source: "harness",
    fields: {
      epoch: positiveInt,
      outSeq: nonNegativeInt,
      bytes: nonNegativeInt,
    },
  },
  "sprite.runner-observed": {
    source: "harness",
    fields: {
      lastApplied: nonNegativeInt,
      lastOut: nonNegativeInt,
    },
  },
  "sprite.lock": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      held: boolField,
    },
  },
  "sprite.unlock": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
    },
  },
  "sprite.answering": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      answering: boolField,
    },
  },
  "sprite.census": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      pid: nullablePositiveInt,
      boot: nullableString,
      born: nullableString,
      gone: boolField,
      basis: enumField(["no-identity", "boot-changed", "absent", "zombie", "born-changed", "alive"] as const),
    },
  },
  "sprite.lookup": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      name: nonEmptyString,
      result: enumField(["present-owned", "present-foreign", "absent", "error"] as const),
    },
  },
  "sprite.absent-confirmed": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      name: nonEmptyString,
    },
  },
  "sprite.absent-recorded": {
    source: "product",
    fields: {
      name: nonEmptyString,
    },
  },
  "sprite.reserve": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      fromEpoch: nonNegativeInt,
      epoch: positiveInt,
      outFrom: nonNegativeInt,
    },
  },
  "sprite.spawn": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      epoch: positiveInt,
      outFrom: nonNegativeInt,
      resume: boolField,
    },
  },
  "sprite.recover-exit": {
    source: "product",
    fields: {
      attempt: nonNegativeInt,
      reason: enumField(SPRITE_RECOVER_EXIT_REASONS),
    },
  },
  "sprite.start-recorded": {
    source: "product",
    fields: {
      epoch: positiveInt,
      phase: enumField(["none", "reserved", "starting", "attached", "stable"] as const),
      pid: nullablePositiveInt,
      boot: nullableString,
      born: nullableString,
      failure: nullableEnumField(["deadline", "mismatch", "link"] as const),
    },
  },
  "sprite.starting": {
    source: "product",
    fields: {
      epoch: positiveInt,
      pid: positiveInt,
      boot: nonEmptyString,
      born: nonEmptyString,
    },
  },
  "sprite.starting-refused": {
    source: "product",
    fields: {
      epoch: positiveInt,
      pid: positiveInt,
    },
  },
  "sprite.attached": {
    source: "product",
    fields: {
      epoch: positiveInt,
      pid: positiveInt,
    },
  },
  "sprite.stable": {
    source: "product",
    fields: {
      epoch: positiveInt,
      pid: positiveInt,
    },
  },
  "sprite.owner-refused": {
    source: "product",
    fields: {
      epoch: positiveInt,
      pid: positiveInt,
    },
  },
  "sprite.write": {
    source: "product",
    fields: {
      epoch: positiveInt,
      pid: positiveInt,
      n: positiveInt,
    },
  },
  "sprite.replay": {
    source: "product",
    fields: {
      epoch: positiveInt,
      expectedBytes: nonNegativeInt,
      matchedBytes: nonNegativeInt,
      result: enumField(["pending", "match", "mismatch"] as const),
    },
  },
  "sprite.replay-start": {
    source: "product",
    fields: {
      epoch: positiveInt,
      expectedPid: positiveInt,
      observedPid: nonNegativeInt,
      result: enumField(["match", "mismatch"] as const),
    },
  },
  "sprite.admit": {
    source: "product",
    fields: {
      epoch: positiveInt,
    },
  },
  "sprite.missing": {
    source: "product",
    fields: {
      epoch: positiveInt,
      reason: enumField(["mismatch", "retired", "down"] as const),
    },
  },
  "sprite.hook-forwarded": {
    source: "product",
    fields: {
      epoch: positiveInt,
    },
  },
  "sprite.input-intent": {
    source: "product",
    fields: {
      requestId: nonEmptyString,
      epoch: positiveInt,
      final: boolField,
    },
  },
  "sprite.input-send": {
    source: "product",
    fields: {
      requestId: nonEmptyString,
      epoch: positiveInt,
      frame: positiveInt,
    },
  },
  "sprite.input-replay": {
    source: "product",
    fields: {
      requestId: nonEmptyString,
      screenCursor: nullableInt,
      lastOut: intField,
      replayed: boolField,
    },
  },
  "sprite.input-result": {
    source: "product",
    fields: {
      requestId: nonEmptyString,
      state: enumField(["delivered", "uncertain"] as const),
      frame: nullablePositiveInt,
      retired: boolField,
    },
  },
  "sprite.input-restored": {
    source: "product",
    fields: {
      requestId: nonEmptyString,
      state: enumField(["delivered", "uncertain"] as const),
      frame: nullablePositiveInt,
      final: boolField,
    },
  },
  "sprite.input-welcome": {
    source: "product",
    fields: {
      requestId: nonEmptyString,
      frame: nullablePositiveInt,
      final: boolField,
      lastApplied: nonNegativeInt,
      state: enumField(["delivered", "uncertain"] as const),
      retired: boolField,
    },
  },
};
