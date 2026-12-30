import {
  TRACE_SCHEMA_VERSION,
  TRACE_STRING_PATTERN,
  type ProductMachineTag,
  type TracePayload,
  type TraceScalar,
  type TraceStep,
} from "./trace.js";

export type Outcome = "terminal" | "early-refusal" | "crash-cut";

export type RequiredObservation = {
  readonly kind: string;
  readonly entity?: string;
  readonly where?: TracePayload;
  readonly count?: "at-least-once" | "exactly-once";
  readonly exactCount?: number;
};

export type ForbiddenObservation = {
  readonly kind: string;
  readonly entity?: string;
  readonly where?: TracePayload;
  readonly maxCount?: number;
};

export type Scenario = {
  readonly name: string;
  readonly machine: ProductMachineTag;
  readonly outcome: Outcome;
  readonly required: readonly RequiredObservation[];
  readonly forbidden?: readonly ForbiddenObservation[];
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

export type EntityStateClass = "final" | "early-exit" | "open" | "dormant";

export type FieldValidator = (value: TraceScalar) => boolean;

export type KindSpec = {
  readonly source: "product" | "harness";
  readonly fields: Readonly<Record<string, FieldValidator>>;
};

export type MachineContext<TState, TGlobal> = {
  readonly global: TGlobal;
  readonly entities: Map<string, TState>;
};

export interface MachineSpec<TState, TGlobal> {
  readonly machine: ProductMachineTag;
  readonly vocabulary: Readonly<Record<string, KindSpec>>;
  createGlobal(): TGlobal;
  createEntity(entity: string): TState;
  checkForbidden?(ctx: MachineContext<TState, TGlobal>, state: TState, step: TraceStep): ConformanceFailure | undefined;
  step(ctx: MachineContext<TState, TGlobal>, state: TState, step: TraceStep): ConformanceFailure | undefined;
  onCrash(ctx: MachineContext<TState, TGlobal>, point: string): void;
  onRestart(ctx: MachineContext<TState, TGlobal>): void;
  classify(state: TState): EntityStateClass;
  hasDurableEffect(state: TState): boolean;
}

export const nonEmptyString: FieldValidator = value =>
  typeof value === "string" && TRACE_STRING_PATTERN.test(value);

export const nullableString: FieldValidator = value =>
  value === null || nonEmptyString(value);

export const boolField: FieldValidator = value => typeof value === "boolean";

export const intField: FieldValidator = value =>
  typeof value === "number" && Number.isSafeInteger(value);

export const nonNegativeInt: FieldValidator = value =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const positiveInt: FieldValidator = value =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

export const nullableInt: FieldValidator = value =>
  value === null || intField(value);

export const nullablePositiveInt: FieldValidator = value =>
  value === null || positiveInt(value);

export function enumField<const T extends readonly string[]>(values: T): FieldValidator {
  const allowed = new Set<string>(values);
  return value => typeof value === "string" && allowed.has(value);
}

export function nullableEnumField<const T extends readonly string[]>(values: T): FieldValidator {
  const allowed = new Set<string>(values);
  return value => value === null || (typeof value === "string" && allowed.has(value));
}

export const familiesField: FieldValidator = value => {
  if (typeof value !== "string") return false;
  if (value === "") return true;
  if (!TRACE_STRING_PATTERN.test(value)) return false;
  const parts = value.split("+");
  if (parts.some(part => part.length === 0)) return false;
  for (let i = 1; i < parts.length; i += 1) {
    if (parts[i - 1]! >= parts[i]!) return false;
  }
  return true;
};

export function fail(
  failureClass: FailureClass,
  rule: string,
  detail: string,
  step?: Pick<TraceStep, "seq" | "entity">,
): ConformanceFailure {
  return {
    class: failureClass,
    rule,
    ...(step ? { seq: step.seq, entity: step.entity } : {}),
    detail,
  };
}

function validatePayloadFields(
  payload: TracePayload,
  fields: Readonly<Record<string, FieldValidator>>,
  step: TraceStep,
): ConformanceFailure | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return fail("IllegalTransition", "schema", `step ${step.kind} payload must be a flat object`, step);
  }
  const expectedKeys = Object.keys(fields);
  const actualKeys = Object.keys(payload);
  for (const key of actualKeys) {
    if (!Object.hasOwn(fields, key)) {
      return fail("IllegalTransition", "schema", `step ${step.kind} has undeclared payload key ${key}`, step);
    }
  }
  for (const key of expectedKeys) {
    if (!Object.hasOwn(payload, key)) {
      return fail("IllegalTransition", "schema", `step ${step.kind} is missing payload key ${key}`, step);
    }
    const validator = fields[key]!;
    const value = payload[key]!;
    if (!validator(value)) {
      return fail("IllegalTransition", "schema", `step ${step.kind} payload key ${key} has invalid value ${JSON.stringify(value)}`, step);
    }
  }
  return undefined;
}

function matchesWhere(step: TraceStep, where?: TracePayload): boolean {
  if (!where) return true;
  for (const [key, expected] of Object.entries(where)) {
    if (step.payload[key] !== expected) return false;
  }
  return true;
}

const HOST_VOCABULARY: Readonly<Record<string, KindSpec>> = {
  "host.crash": { source: "harness", fields: { point: nonEmptyString } },
  "host.restart": { source: "harness", fields: {} },
};

export function runMachineCheck<TState, TGlobal>(
  spec: MachineSpec<TState, TGlobal>,
  trace: readonly TraceStep[],
  scenario: Scenario,
): ConformanceResult {
  if (scenario.machine !== spec.machine) {
    return { ok: false, failure: fail("IllegalTransition", "machine", `scenario machine ${scenario.machine} does not match ${spec.machine}`) };
  }
  if (trace.length === 0) {
    return { ok: false, failure: fail("CoverageBreach", "vacuity", "trace is empty") };
  }
  if (scenario.required.length === 0) {
    return { ok: false, failure: fail("CoverageBreach", "vacuity", "scenario requires no observations") };
  }

  for (let index = 0; index < trace.length; index += 1) {
    const step = trace[index]!;
    if (step.seq !== index + 1) {
      return {
        ok: false,
        failure: fail("CoverageBreach", "seq", `expected seq ${index + 1}, saw ${step.seq}`, step),
      };
    }
    if (step.kind === "impl.silent") {
      return {
        ok: false,
        failure: fail("CoverageBreach", "impl.silent", `armed seam ${String(step.payload?.seam ?? "unknown")} exited without emitting`, step),
      };
    }
    if (step.kind === "trace.invalid") {
      return {
        ok: false,
        failure: fail("CoverageBreach", "trace.invalid", `sink rejected invalid trace step ${String(step.payload?.kind ?? "unknown")}`, step),
      };
    }
  }

  const kept = trace.filter(step => step.machine === scenario.machine || step.machine === "host");
  if (!kept.some(step => step.machine === scenario.machine)) {
    return {
      ok: false,
      failure: fail("CoverageBreach", "vacuity", `trace has no steps for machine ${scenario.machine}`),
    };
  }

  const ctx: MachineContext<TState, TGlobal> = {
    global: spec.createGlobal(),
    entities: new Map<string, TState>(),
  };
  const forbiddenCounts = (scenario.forbidden ?? []).map(() => 0);
  const seenKinds = new Set<string>();
  let crashCount = 0;

  for (const step of kept) {
    if (step.schemaVersion !== TRACE_SCHEMA_VERSION) {
      return {
        ok: false,
        failure: fail("IllegalTransition", "schema", `unsupported schemaVersion ${String(step.schemaVersion)}`, step),
      };
    }
    if (step.machine === "host") {
      const hostKind = HOST_VOCABULARY[step.kind];
      if (!hostKind) {
        return { ok: false, failure: fail("IllegalTransition", "schema", `unknown host kind ${step.kind}`, step) };
      }
      if (step.source !== hostKind.source) {
        return { ok: false, failure: fail("IllegalTransition", "schema", `host step ${step.kind} must use source ${hostKind.source}`, step) };
      }
      if (step.entity !== "host") {
        return { ok: false, failure: fail("IllegalTransition", "schema", `host step ${step.kind} must use entity host`, step) };
      }
      const payloadError = validatePayloadFields(step.payload, hostKind.fields, step);
      if (payloadError) return { ok: false, failure: payloadError };
      if (scenario.forbidden) {
        for (let idx = 0; idx < scenario.forbidden.length; idx += 1) {
          const rule = scenario.forbidden[idx]!;
          if (rule.kind === step.kind && (rule.entity === undefined || rule.entity === step.entity) && matchesWhere(step, rule.where)) {
            forbiddenCounts[idx]! += 1;
            const limit = rule.maxCount ?? 0;
            if (forbiddenCounts[idx]! > limit) {
              return {
                ok: false,
                failure: fail("ForbiddenTransition", `scenario:${scenario.name}`, `forbidden step ${step.kind} exceeded limit ${limit}`, step),
              };
            }
          }
        }
      }
      seenKinds.add(step.kind);
      if (step.kind === "host.crash") {
        crashCount += 1;
        spec.onCrash(ctx, step.payload.point as string);
      } else {
        spec.onRestart(ctx);
      }
      continue;
    }

    const kindSpec = spec.vocabulary[step.kind];
    if (!kindSpec) {
      return {
        ok: false,
        failure: fail("IllegalTransition", "schema", `unknown kind ${step.kind} for machine ${spec.machine}`, step),
      };
    }
    if (step.source !== kindSpec.source) {
      return {
        ok: false,
        failure: fail("IllegalTransition", "schema", `step ${step.kind} must come from source ${kindSpec.source}, saw ${step.source}`, step),
      };
    }
    const payloadError = validatePayloadFields(step.payload, kindSpec.fields, step);
    if (payloadError) return { ok: false, failure: payloadError };

    let entityState = ctx.entities.get(step.entity);
    if (!entityState) {
      entityState = spec.createEntity(step.entity);
      ctx.entities.set(step.entity, entityState);
    }

    const forbiddenFailure = spec.checkForbidden?.(ctx, entityState, step);
    if (forbiddenFailure) return { ok: false, failure: forbiddenFailure };

    if (scenario.forbidden) {
      for (let idx = 0; idx < scenario.forbidden.length; idx += 1) {
        const rule = scenario.forbidden[idx]!;
        if (rule.kind === step.kind && (rule.entity === undefined || rule.entity === step.entity) && matchesWhere(step, rule.where)) {
          forbiddenCounts[idx]! += 1;
          const limit = rule.maxCount ?? 0;
          if (forbiddenCounts[idx]! > limit) {
            return {
              ok: false,
              failure: fail("ForbiddenTransition", `scenario:${scenario.name}`, `forbidden step ${step.kind} exceeded limit ${limit}`, step),
            };
          }
        }
      }
    }

    const stepFailure = spec.step(ctx, entityState, step);
    if (stepFailure) return { ok: false, failure: stepFailure };
    seenKinds.add(step.kind);
  }

  const lastKept = kept[kept.length - 1]!;
  const endsWithCrash = lastKept.machine === "host" && lastKept.kind === "host.crash";
  let anyFinal = false;
  let anyEarlyExit = false;
  let anyDurableEffect = false;

  for (const [entity, entityState] of ctx.entities) {
    const stateClass = spec.classify(entityState);
    if (stateClass === "open" && !endsWithCrash) {
      return {
        ok: false,
        failure: {
          class: "MissingObservation",
          rule: "outcome",
          entity,
          detail: `entity ${entity} ended in open state without trailing host.crash`,
        },
      };
    }
    if (stateClass === "final") anyFinal = true;
    if (stateClass === "early-exit") anyEarlyExit = true;
    if (spec.hasDurableEffect(entityState)) anyDurableEffect = true;
  }

  if (scenario.outcome === "early-refusal") {
    if (anyDurableEffect) {
      return {
        ok: false,
        failure: fail("ForbiddenTransition", "outcome", "early-refusal scenario recorded a durable effect"),
      };
    }
    if (!anyEarlyExit) {
      return {
        ok: false,
        failure: fail("MissingObservation", "outcome", "early-refusal scenario had no entity in early-exit state"),
      };
    }
  } else if (scenario.outcome === "terminal") {
    if (!anyFinal) {
      return {
        ok: false,
        failure: fail("MissingObservation", "outcome", "terminal scenario had no entity in final state"),
      };
    }
  } else if (scenario.outcome === "crash-cut") {
    if (crashCount === 0) {
      return {
        ok: false,
        failure: fail("MissingObservation", "outcome", "crash-cut scenario recorded no host.crash"),
      };
    }
  }

  for (const req of scenario.required) {
    let matches = 0;
    for (const step of kept) {
      if (step.kind === req.kind && (req.entity === undefined || req.entity === step.entity) && matchesWhere(step, req.where)) {
        matches += 1;
      }
    }
    if (req.exactCount !== undefined) {
      if (matches !== req.exactCount) {
        return {
          ok: false,
          failure: fail("MissingObservation", "required", `required ${req.kind} count ${req.exactCount}, saw ${matches}`),
        };
      }
      continue;
    }
    const mode = req.count ?? "at-least-once";
    if (mode === "at-least-once" && matches < 1) {
      return {
        ok: false,
        failure: fail("MissingObservation", "required", `required observation ${req.kind} did not appear`),
      };
    }
    if (mode === "exactly-once" && matches !== 1) {
      return {
        ok: false,
        failure: fail("MissingObservation", "required", `required observation ${req.kind} exactly once, saw ${matches}`),
      };
    }
  }

  return {
    ok: true,
    steps: kept.length,
    entities: ctx.entities.size,
    kinds: [...seenKinds].sort(),
  };
}
