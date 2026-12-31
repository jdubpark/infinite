import { TRACE_SCHEMA_VERSION, type MachineTag, type TracePayload, type TraceStep } from "./trace.js";

export type Outcome = "terminal" | "early-refusal" | "crash-cut";

export type RequiredObservation = {
  readonly kind: string;
  readonly entity?: string;
  readonly where?: TracePayload;
  readonly count?: "at-least-once" | "exactly-once";
};

export type Scenario = {
  readonly name: string;
  readonly machine: Exclude<MachineTag, "host">;
  readonly outcome: Outcome;
  readonly required: readonly RequiredObservation[];
  readonly forbidden?: readonly { kind: string; where?: TracePayload }[];
};

export type FailureClass =
  | "IllegalTransition"
  | "StateMismatch"
  | "AuthorityStale"
  | "DuplicateDispatch"
  | "MissingObservation"
  | "ForbiddenTransition"
  | "CoverageBreach";

export type ConformanceFailure = {
  readonly class: FailureClass;
  readonly rule: string;
  readonly seq?: number;
  readonly entity?: string;
  readonly detail: string;
};

export type ConformanceResult =
  | { readonly ok: true; readonly steps: number; readonly entities: number; readonly kinds: readonly string[] }
  | { readonly ok: false; readonly failure: ConformanceFailure };

export const SPRITE_SUBSTRATE_KINDS = [
  "watchdog.negotiated",
  "watchdog.grant-sent",
  "watchdog.grant-ack",
  "watchdog.guest-expired",
  "watchdog.relaunch-refused",
  "watchdog.host-unconfirmed",
  "watchdog.exit-confirmed",
  "substrate.idle-configured",
  "substrate.suspended",
  "substrate.wake-lockdown",
  "work.collected",
  "sprite.absence-confirmed",
  "sprite.owner-discard",
  "member.replacement-admitted",
] as const;

type FieldType = "string" | "number" | "boolean";

interface KindSchema {
  readonly source: "product" | "harness" | "either";
  readonly required: Readonly<Record<string, FieldType>>;
  readonly optional?: Readonly<Record<string, FieldType>>;
}

const VOCABULARY: Readonly<Record<string, KindSchema>> = {
  "watchdog.negotiated": {
    source: "product",
    required: {
      spriteName: "string",
      sessionId: "string",
      runId: "string",
      memberId: "string",
      protocolVersion: "number",
      caps: "string",
      attempt: "number",
      guestBoot: "string",
      epoch: "number",
      instance: "string",
    },
  },
  "watchdog.grant-sent": {
    source: "product",
    required: {
      spriteName: "string",
      sessionId: "string",
      attempt: "number",
      guestBoot: "string",
      epoch: "number",
      instance: "string",
      grantSeq: "number",
      disconnectBudgetMs: "number",
      inactivityBudgetMs: "number",
      resetInactivity: "boolean",
    },
  },
  "watchdog.grant-ack": {
    source: "product",
    required: {
      spriteName: "string",
      sessionId: "string",
      attempt: "number",
      guestBoot: "string",
      grantSeq: "number",
      accepted: "boolean",
    },
    optional: {
      reason: "string",
    },
  },
  "watchdog.guest-expired": {
    source: "product",
    required: {
      spriteName: "string",
      attempt: "number",
      guestBoot: "string",
      grantSeq: "number",
      cause: "string",
      elapsedMs: "number",
      tailComplete: "boolean",
      drain: "string",
      outSeq: "number",
    },
  },
  "watchdog.relaunch-refused": {
    source: "product",
    required: {
      spriteName: "string",
      attempt: "number",
      expiredAttempt: "number",
      frameSeq: "number",
    },
  },
  "watchdog.host-unconfirmed": {
    source: "product",
    required: {
      spriteName: "string",
      sessionId: "string",
      runId: "string",
      memberId: "string",
      grantSeq: "number",
      advisoryExpiryAt: "string",
    },
  },
  "watchdog.exit-confirmed": {
    source: "product",
    required: {
      spriteName: "string",
      sessionId: "string",
      runId: "string",
      memberId: "string",
      attempt: "number",
      cause: "string",
      outSeq: "number",
      tailComplete: "boolean",
    },
  },
  "substrate.idle-configured": {
    source: "product",
    required: {
      spriteName: "string",
      mode: "string",
    },
    optional: {
      idleTimeoutMs: "number",
    },
  },
  "substrate.suspended": {
    source: "product",
    required: {
      spriteName: "string",
      observedStatus: "string",
      duringActiveLink: "boolean",
    },
  },
  "substrate.wake-lockdown": {
    source: "product",
    required: {
      spriteName: "string",
      operation: "string",
      passed: "boolean",
      bootChanged: "boolean",
    },
  },
  "work.collected": {
    source: "product",
    required: {
      spriteName: "string",
      runId: "string",
      memberId: "string",
      head: "string",
      tree: "string",
    },
    optional: {
      scratchIssue: "string",
    },
  },
  "sprite.absence-confirmed": {
    source: "product",
    required: {
      spriteName: "string",
      runId: "string",
      memberId: "string",
      source: "string",
    },
  },
  "sprite.owner-discard": {
    source: "product",
    required: {
      spriteName: "string",
      runId: "string",
      memberId: "string",
      sessionId: "string",
      revision: "number",
    },
  },
  "member.replacement-admitted": {
    source: "product",
    required: {
      runId: "string",
      taskId: "string",
      previousMemberId: "string",
      nextMemberId: "string",
      cause: "string",
    },
  },
  "provider.started": {
    source: "either",
    required: {
      spriteName: "string",
      attempt: "number",
    },
  },
  "exit.confirmed": {
    source: "either",
    required: {
      spriteName: "string",
      runId: "string",
      memberId: "string",
    },
    optional: {
      sessionId: "string",
    },
  },
  "guest.action": {
    source: "either",
    required: {
      spriteName: "string",
      operation: "string",
    },
  },
  "ledger.deleted": {
    source: "either",
    required: {
      spriteName: "string",
      runId: "string",
      memberId: "string",
    },
  },
  "work.discarded": {
    source: "either",
    required: {
      spriteName: "string",
      runId: "string",
      memberId: "string",
      reason: "string",
    },
  },
};

const HOST_VOCABULARY: Readonly<Record<string, KindSchema>> = {
  "host.crash": {
    source: "harness",
    required: { point: "string" },
  },
  "host.restart": {
    source: "harness",
    required: {},
  },
};

interface MemberRecord {
  spriteName?: string;
  exitConfirmed: boolean;
  finalWorkCollected: boolean;
  absenceConfirmed: boolean;
  ownerDiscarded: boolean;
}

interface SentGrant {
  sessionId: string;
  attempt: number;
  guestBoot: string;
  epoch: number;
  instance: string;
}

interface SpriteModel {
  runId?: string;
  memberId?: string;
  activeSessionId?: string;
  activeAttempt?: number;
  activeGuestBoot?: string;
  activeEpoch?: number;
  activeInstance?: string;
  highestAcceptedGrantSeq: number;
  sentGrants: Map<number, SentGrant>;
  expiredAttempts: Set<number>;
  suspended: boolean;
  wakeLockdownCredit?: string;
  exitConfirmed: boolean;
  finalWorkCollected: boolean;
  absenceConfirmed: boolean;
  ownerDiscarded: boolean;
}

function fail(
  failureClass: FailureClass,
  rule: string,
  detail: string,
  step?: Pick<TraceStep, "seq" | "entity">,
): ConformanceResult {
  return {
    ok: false,
    failure: {
      class: failureClass,
      rule,
      ...(step ? { seq: step.seq, entity: step.entity } : {}),
      detail,
    },
  };
}

function matchesWhere(payload: TracePayload, where?: TracePayload): boolean {
  if (!where) return true;
  for (const [key, value] of Object.entries(where)) {
    if (payload[key] !== value) return false;
  }
  return true;
}

function validateStepSchema(step: TraceStep): ConformanceResult | undefined {
  if (step.schemaVersion !== TRACE_SCHEMA_VERSION) {
    return fail("IllegalTransition", "SchemaVersion", `Unexpected schemaVersion ${String(step.schemaVersion)}`, step);
  }
  const table = step.machine === "host" ? HOST_VOCABULARY : VOCABULARY;
  const spec = table[step.kind];
  if (!spec) {
    return fail("IllegalTransition", "KnownKind", `Unknown step kind ${step.kind}`, step);
  }
  if (spec.source !== "either" && step.source !== spec.source) {
    return fail("IllegalTransition", "StepSource", `Step ${step.kind} expected source ${spec.source}`, step);
  }
  const allowedKeys = new Set([...Object.keys(spec.required), ...Object.keys(spec.optional ?? {})]);
  for (const key of Object.keys(step.payload)) {
    if (!allowedKeys.has(key)) {
      return fail("IllegalTransition", "PayloadSchema", `Unexpected payload field ${key} on ${step.kind}`, step);
    }
  }
  for (const [key, expected] of Object.entries(spec.required)) {
    if (typeof step.payload[key] !== expected) {
      return fail("IllegalTransition", "PayloadSchema", `Missing or invalid field ${key} on ${step.kind}`, step);
    }
  }
  for (const [key, expected] of Object.entries(spec.optional ?? {})) {
    if (step.payload[key] !== undefined && typeof step.payload[key] !== expected) {
      return fail("IllegalTransition", "PayloadSchema", `Invalid optional field ${key} on ${step.kind}`, step);
    }
  }
  return undefined;
}

function memberKey(runId: string, memberId: string): string {
  return `${runId}:${memberId}`;
}

function lockdownMatches(credit: string | undefined, requiredOp: "attach" | "collect"): boolean {
  if (!credit) return false;
  return credit === requiredOp;
}

export function checkSpriteSubstrateTrace(trace: readonly TraceStep[], scenario: Scenario): ConformanceResult {
  if (scenario.machine !== "sprite-substrate") {
    return fail("CoverageBreach", "MachineMatch", `Expected sprite-substrate scenario, got ${scenario.machine}`);
  }
  if (trace.length === 0) {
    return fail("CoverageBreach", "NonEmptyTrace", "Trace must contain at least one step");
  }
  if (scenario.required.length === 0) {
    return fail("CoverageBreach", "NonEmptyRequired", "Scenario must declare at least one required observation");
  }

  for (let i = 0; i < trace.length; i += 1) {
    const step = trace[i];
    if (step.seq !== i + 1) {
      return fail("CoverageBreach", "SequenceMonotonic", `Expected seq ${i + 1}, got ${step.seq}`, step);
    }
    if (step.kind === "impl.silent" || step.kind === "trace.invalid") {
      return fail("CoverageBreach", step.kind === "impl.silent" ? "SeamCoverage" : "TraceValidity", `Recorded ${step.kind}`, step);
    }
  }

  const kept = trace.filter(step => step.machine === "sprite-substrate" || step.machine === "host");
  const machineSteps = kept.filter(step => step.machine === "sprite-substrate");
  if (machineSteps.length === 0) {
    return fail("CoverageBreach", "MachineStepsPresent", "Trace contains no sprite-substrate steps");
  }

  const sprites = new Map<string, SpriteModel>();
  const members = new Map<string, MemberRecord>();
  const entities = new Set<string>();
  const kinds = new Set<string>();

  const spriteOf = (name: string): SpriteModel => {
    let model = sprites.get(name);
    if (!model) {
      model = {
        highestAcceptedGrantSeq: 0,
        sentGrants: new Map(),
        expiredAttempts: new Set(),
        suspended: false,
        exitConfirmed: false,
        finalWorkCollected: false,
        absenceConfirmed: false,
        ownerDiscarded: false,
      };
      sprites.set(name, model);
    }
    return model;
  };

  const memberOf = (runId: string, memberId: string): MemberRecord => {
    const key = memberKey(runId, memberId);
    let record = members.get(key);
    if (!record) {
      record = {
        exitConfirmed: false,
        finalWorkCollected: false,
        absenceConfirmed: false,
        ownerDiscarded: false,
      };
      members.set(key, record);
    }
    return record;
  };

  const bindAssignment = (spriteName: string, runId: string, memberId: string, step: TraceStep): ConformanceResult | undefined => {
    const sprite = spriteOf(spriteName);
    const member = memberOf(runId, memberId);
    if (sprite.runId !== undefined && (sprite.runId !== runId || sprite.memberId !== memberId)) {
      return fail(
        "StateMismatch",
        "AssignmentBinding",
        `Sprite ${spriteName} bound to ${sprite.runId}:${sprite.memberId}, got ${runId}:${memberId}`,
        step,
      );
    }
    if (member.spriteName !== undefined && member.spriteName !== spriteName) {
      return fail(
        "StateMismatch",
        "AssignmentBinding",
        `Member ${runId}:${memberId} bound to ${member.spriteName}, got ${spriteName}`,
        step,
      );
    }
    sprite.runId = runId;
    sprite.memberId = memberId;
    member.spriteName = spriteName;
    return undefined;
  };

  for (const step of kept) {
    const schemaError = validateStepSchema(step);
    if (schemaError) return schemaError;

    if (scenario.forbidden) {
      for (const rule of scenario.forbidden) {
        if (step.kind === rule.kind && matchesWhere(step.payload, rule.where)) {
          return fail("ForbiddenTransition", "ScenarioForbidden", `Forbidden step ${step.kind}`, step);
        }
      }
    }

    if (step.machine === "host") continue;

    entities.add(step.entity);
    kinds.add(step.kind);

    const p = step.payload;

    switch (step.kind) {
      case "substrate.suspended": {
        const sprite = spriteOf(String(p.spriteName));
        sprite.suspended = true;
        sprite.wakeLockdownCredit = undefined;
        break;
      }
      case "substrate.wake-lockdown": {
        const sprite = spriteOf(String(p.spriteName));
        if (p.passed === true) {
          sprite.wakeLockdownCredit = String(p.operation);
        } else {
          sprite.wakeLockdownCredit = undefined;
        }
        break;
      }
      case "guest.action": {
        const sprite = spriteOf(String(p.spriteName));
        const op = String(p.operation);
        const requiredOp = op === "attach" ? "attach" : "collect";
        if (sprite.suspended) {
          if (!lockdownMatches(sprite.wakeLockdownCredit, requiredOp)) {
            return fail(
              "MissingObservation",
              "LockdownBeforeWakeAction",
              `Guest action ${op} ran after suspend without verified ${requiredOp} wake lockdown`,
              step,
            );
          }
          sprite.wakeLockdownCredit = undefined;
          sprite.suspended = false;
        }
        break;
      }
      case "watchdog.negotiated": {
        const spriteName = String(p.spriteName);
        const runId = String(p.runId);
        const memberId = String(p.memberId);
        const bindErr = bindAssignment(spriteName, runId, memberId, step);
        if (bindErr) return bindErr;
        const sprite = spriteOf(spriteName);
        if (sprite.suspended) {
          if (!lockdownMatches(sprite.wakeLockdownCredit, "attach")) {
            return fail(
              "MissingObservation",
              "LockdownBeforeWakeAction",
              "Watchdog attach negotiated after suspend without verified attach wake lockdown",
              step,
            );
          }
          sprite.wakeLockdownCredit = undefined;
          sprite.suspended = false;
        }
        const epoch = Number(p.epoch);
        const instance = String(p.instance);
        if (sprite.activeEpoch !== undefined) {
          if (epoch < sprite.activeEpoch) {
            return fail(
              "AuthorityStale",
              "NegotiatedEpochMonotonic",
              `Negotiated stale epoch ${epoch} below active epoch ${sprite.activeEpoch}`,
              step,
            );
          }
          if (epoch === sprite.activeEpoch && sprite.activeInstance !== undefined && instance !== sprite.activeInstance) {
            return fail(
              "StateMismatch",
              "NegotiatedInstanceBinding",
              `Negotiated mismatched instance ${instance} for active epoch ${epoch}`,
              step,
            );
          }
        }
        sprite.activeSessionId = String(p.sessionId);
        sprite.activeAttempt = Number(p.attempt);
        sprite.activeGuestBoot = String(p.guestBoot);
        sprite.activeEpoch = epoch;
        sprite.activeInstance = instance;
        break;
      }
      case "watchdog.grant-sent": {
        const sprite = spriteOf(String(p.spriteName));
        const epoch = Number(p.epoch);
        const instance = String(p.instance);
        const grantSeq = Number(p.grantSeq);
        sprite.sentGrants.set(grantSeq, {
          sessionId: String(p.sessionId),
          attempt: Number(p.attempt),
          guestBoot: String(p.guestBoot),
          epoch,
          instance,
        });
        break;
      }
      case "watchdog.grant-ack": {
        const sprite = spriteOf(String(p.spriteName));
        if (p.accepted === true) {
          const grantSeq = Number(p.grantSeq);
          const attempt = Number(p.attempt);
          const guestBoot = String(p.guestBoot);
          const sessionId = String(p.sessionId);
          if (grantSeq <= sprite.highestAcceptedGrantSeq) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted non-monotonic grantSeq ${grantSeq} after ${sprite.highestAcceptedGrantSeq}`,
              step,
            );
          }
          if (sprite.expiredAttempts.has(attempt)) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted grant ${grantSeq} under expired attempt ${attempt}`,
              step,
            );
          }
          const sent = sprite.sentGrants.get(grantSeq);
          if (!sent) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted grant ${grantSeq} has no matching sent grant`,
              step,
            );
          }
          if (sent.attempt !== attempt || sent.guestBoot !== guestBoot || sent.sessionId !== sessionId) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted grant ${grantSeq} tuple did not match sent grant`,
              step,
            );
          }
          if (sprite.activeAttempt !== undefined && attempt !== sprite.activeAttempt) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted grant attempt ${attempt} did not match active attempt ${sprite.activeAttempt}`,
              step,
            );
          }
          if (sprite.activeGuestBoot !== undefined && guestBoot !== sprite.activeGuestBoot) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted grant guestBoot ${guestBoot} did not match active boot ${sprite.activeGuestBoot}`,
              step,
            );
          }
          if (sprite.activeSessionId !== undefined && sessionId !== sprite.activeSessionId) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted grant session ${sessionId} did not match negotiated session ${sprite.activeSessionId}`,
              step,
            );
          }
          if (
            sprite.activeEpoch === undefined
            || sprite.activeInstance === undefined
            || sent.epoch !== sprite.activeEpoch
            || sent.instance !== sprite.activeInstance
          ) {
            return fail(
              "StateMismatch",
              "GrantBindingStrict",
              `Accepted grant ${grantSeq} epoch/instance did not match active link`,
              step,
            );
          }
          sprite.highestAcceptedGrantSeq = grantSeq;
        }
        break;
      }
      case "watchdog.guest-expired": {
        const sprite = spriteOf(String(p.spriteName));
        sprite.expiredAttempts.add(Number(p.attempt));
        break;
      }
      case "provider.started": {
        const sprite = spriteOf(String(p.spriteName));
        const attempt = Number(p.attempt);
        if (sprite.expiredAttempts.has(attempt)) {
          return fail(
            "ForbiddenTransition",
            "NoRelaunchAfterExpiry",
            `Provider started under expired attempt ${attempt}`,
            step,
          );
        }
        sprite.activeAttempt = attempt;
        break;
      }
      case "watchdog.host-unconfirmed": {
        const bindErr = bindAssignment(String(p.spriteName), String(p.runId), String(p.memberId), step);
        if (bindErr) return bindErr;
        break;
      }
      case "watchdog.exit-confirmed":
      case "exit.confirmed": {
        const spriteName = String(p.spriteName);
        const runId = String(p.runId);
        const memberId = String(p.memberId);
        const bindErr = bindAssignment(spriteName, runId, memberId, step);
        if (bindErr) return bindErr;
        const sprite = spriteOf(spriteName);
        const member = memberOf(runId, memberId);
        sprite.exitConfirmed = true;
        member.exitConfirmed = true;
        break;
      }
      case "work.collected": {
        const spriteName = String(p.spriteName);
        const runId = String(p.runId);
        const memberId = String(p.memberId);
        const bindErr = bindAssignment(spriteName, runId, memberId, step);
        if (bindErr) return bindErr;
        const sprite = spriteOf(spriteName);
        if (sprite.suspended) {
          if (!lockdownMatches(sprite.wakeLockdownCredit, "collect")) {
            return fail(
              "MissingObservation",
              "LockdownBeforeWakeAction",
              "Work collection ran after suspend without verified collect wake lockdown",
              step,
            );
          }
          sprite.wakeLockdownCredit = undefined;
          sprite.suspended = false;
        }
        const completeScratch = p.scratchIssue === undefined;
        if (sprite.exitConfirmed && completeScratch) {
          sprite.finalWorkCollected = true;
          const member = memberOf(runId, memberId);
          member.finalWorkCollected = true;
        }
        break;
      }
      case "sprite.absence-confirmed": {
        const spriteName = String(p.spriteName);
        const runId = String(p.runId);
        const memberId = String(p.memberId);
        const bindErr = bindAssignment(spriteName, runId, memberId, step);
        if (bindErr) return bindErr;
        const sprite = spriteOf(spriteName);
        const member = memberOf(runId, memberId);
        sprite.absenceConfirmed = true;
        member.absenceConfirmed = true;
        break;
      }
      case "sprite.owner-discard": {
        const spriteName = String(p.spriteName);
        const runId = String(p.runId);
        const memberId = String(p.memberId);
        const bindErr = bindAssignment(spriteName, runId, memberId, step);
        if (bindErr) return bindErr;
        const sprite = spriteOf(spriteName);
        const member = memberOf(runId, memberId);
        sprite.ownerDiscarded = true;
        member.ownerDiscarded = true;
        break;
      }
      case "ledger.deleted":
      case "work.discarded": {
        const spriteName = String(p.spriteName);
        const runId = String(p.runId);
        const memberId = String(p.memberId);
        const bindErr = bindAssignment(spriteName, runId, memberId, step);
        if (bindErr) return bindErr;
        const sprite = spriteOf(spriteName);
        const member = memberOf(runId, memberId);
        const allowed = (sprite.finalWorkCollected && member.finalWorkCollected)
          || (sprite.absenceConfirmed && member.absenceConfirmed)
          || (sprite.ownerDiscarded && member.ownerDiscarded);
        if (!allowed) {
          return fail(
            "IllegalTransition",
            "NoAutoDiscard",
            `${step.kind} occurred on uncollected live member without confirmed final collect, confirmed absence, or owner discard`,
            step,
          );
        }
        break;
      }
      case "member.replacement-admitted": {
        const runId = String(p.runId);
        const previousMemberId = String(p.previousMemberId);
        const member = memberOf(runId, previousMemberId);
        const sprite = member.spriteName ? spriteOf(member.spriteName) : undefined;
        const confirmedExitAndFinalCollect = member.exitConfirmed && member.finalWorkCollected
          && (!sprite || (sprite.exitConfirmed && sprite.finalWorkCollected));
        const confirmedAbsence = member.absenceConfirmed && (!sprite || sprite.absenceConfirmed);
        const confirmedDiscard = member.ownerDiscarded && (!sprite || sprite.ownerDiscarded);
        if (!confirmedExitAndFinalCollect && !confirmedAbsence && !confirmedDiscard) {
          return fail(
            "ForbiddenTransition",
            "NoTimeBasedReplacement",
            `Replacement admitted for ${previousMemberId} without confirmed exit plus final collect, confirmed absence, or owner discard`,
            step,
          );
        }
        break;
      }
      default:
        break;
    }
  }

  for (const req of scenario.required) {
    const matches = machineSteps.filter(step =>
      step.kind === req.kind
      && (req.entity === undefined || step.entity === req.entity)
      && matchesWhere(step.payload, req.where),
    );
    if (matches.length === 0) {
      return fail("MissingObservation", "RequiredObservation", `Missing required observation ${req.kind}`);
    }
    if (req.count === "exactly-once" && matches.length !== 1) {
      return fail(
        "DuplicateDispatch",
        "RequiredObservationCount",
        `Expected exactly one ${req.kind}, observed ${matches.length}`,
        matches[1],
      );
    }
  }

  return {
    ok: true,
    steps: machineSteps.length,
    entities: entities.size,
    kinds: [...kinds],
  };
}
