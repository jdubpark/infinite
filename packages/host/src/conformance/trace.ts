import { createHash } from "node:crypto";

export const TRACE_SCHEMA_VERSION = 1 as const;

export type MachineTag =
  | "host"
  | "permission-delivery"
  | "git-delivery"
  | "sprite-ownership"
  | "sprite-substrate"
  | "authority-fence"
  | "push-registration"
  | "ci-ingest"
  | "durable-effects"
  | "operation-correlation"
  | "remote-enrollment";

export type ProductMachineTag = Exclude<MachineTag, "host">;

export type TraceScalar = string | number | boolean | null;

export type TracePayload = Readonly<Record<string, TraceScalar>>;

export type TraceStep = {
  readonly schemaVersion: 1;
  readonly seq: number;
  readonly machine: MachineTag;
  readonly entity: string;
  readonly kind: string;
  readonly source: "product" | "harness";
  readonly payload: TracePayload;
};

export interface ConformanceTracer {
  readonly enabled: boolean;
  record(machine: ProductMachineTag, entity: string, kind: string, payload: TracePayload): void;
}

export const TRACE_STRING_PATTERN = /^[A-Za-z0-9._:/,+*-]{1,128}$/;

export const NOOP_TRACER: ConformanceTracer = Object.freeze({
  enabled: false,
  record() {},
});

export interface SeamGuard {
  readonly tracer: ConformanceTracer;
  close(): void;
}

const NOOP_SEAM_GUARD: SeamGuard = Object.freeze({
  tracer: NOOP_TRACER,
  close() {},
});

export function traceHash(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;
}

export function traceToken(value: string): string {
  if (TRACE_STRING_PATTERN.test(value)) return value;
  return traceHash(value);
}

export function isValidTraceString(value: string, allowEmpty = false): boolean {
  if (value === "") return allowEmpty;
  return TRACE_STRING_PATTERN.test(value);
}

function isValidPayloadValue(value: unknown, key: string): value is TraceScalar {
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return isValidTraceString(value, key === "families");
  return false;
}

function normalizePayload(payload: unknown): TracePayload | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const proto = Object.getPrototypeOf(payload);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const keys = Object.keys(payload).sort();
  const out: Record<string, TraceScalar> = {};
  for (const key of keys) {
    if (!TRACE_STRING_PATTERN.test(key)) return undefined;
    const value = (payload as Record<string, unknown>)[key];
    if (!isValidPayloadValue(value, key)) return undefined;
    out[key] = value;
  }
  return Object.freeze(out);
}

function canonicalPayload(payload: TracePayload): Record<string, TraceScalar> {
  const out: Record<string, TraceScalar> = {};
  for (const key of Object.keys(payload).sort()) {
    out[key] = payload[key]!;
  }
  return out;
}

export function serializeTraceStep(step: TraceStep): string {
  return JSON.stringify({
    schemaVersion: step.schemaVersion,
    seq: step.seq,
    machine: step.machine,
    entity: step.entity,
    kind: step.kind,
    source: step.source,
    payload: canonicalPayload(step.payload),
  });
}

export function formatTraceJsonl(steps: readonly TraceStep[]): string {
  if (steps.length === 0) return "";
  return `${steps.map(serializeTraceStep).join("\n")}\n`;
}

export function parseTraceJsonl(text: string): TraceStep[] {
  const lines = text.split("\n").filter(line => line.trim().length > 0);
  return lines.map(line => JSON.parse(line) as TraceStep);
}

export function armSeam(
  tracer: ConformanceTracer,
  machine: ProductMachineTag,
  entity: string,
  seam: string,
): SeamGuard {
  if (!tracer.enabled) return NOOP_SEAM_GUARD;
  let emitted = 0;
  let closed = false;
  const wrapped: ConformanceTracer = {
    enabled: true,
    record(stepMachine, stepEntity, kind, payload) {
      if (stepMachine === machine && stepEntity === entity) emitted += 1;
      if (tracer.enabled) tracer.record(stepMachine, stepEntity, kind, payload);
    },
  };
  return {
    tracer: wrapped,
    close() {
      if (closed) return;
      closed = true;
      if (emitted === 0) {
        if (tracer.enabled) tracer.record(machine, entity, "impl.silent", { seam });
      }
    },
  };
}

export class MemoryTraceSink implements ConformanceTracer {
  readonly enabled = true;
  private readonly entries: TraceStep[] = [];
  private nextSeq = 1;

  record(machine: ProductMachineTag, entity: string, kind: string, payload: TracePayload): void {
    this.push(machine, entity, kind, "product", payload);
  }

  harness(machine: MachineTag, entity: string, kind: string, payload: TracePayload): void {
    this.push(machine, entity, kind, "harness", payload);
  }

  steps(): readonly TraceStep[] {
    return this.entries.slice();
  }

  jsonl(): string {
    return formatTraceJsonl(this.entries);
  }

  private push(
    machine: MachineTag,
    entity: string,
    kind: string,
    source: "product" | "harness",
    payload: TracePayload,
  ): void {
    const seq = this.nextSeq++;
    const safeEntity = isValidTraceString(entity) ? entity : "invalid-entity";
    const safeKind = isValidTraceString(kind) ? kind : "invalid-kind";
    const normalized = isValidTraceString(entity) && isValidTraceString(kind) ? normalizePayload(payload) : undefined;
    if (!normalized) {
      this.entries.push(Object.freeze({
        schemaVersion: TRACE_SCHEMA_VERSION,
        seq,
        machine,
        entity: safeEntity,
        kind: "trace.invalid",
        source,
        payload: Object.freeze({ kind: safeKind }),
      }));
      return;
    }
    this.entries.push(Object.freeze({
      schemaVersion: TRACE_SCHEMA_VERSION,
      seq,
      machine,
      entity: safeEntity,
      kind: safeKind,
      source,
      payload: normalized,
    }));
  }
}
