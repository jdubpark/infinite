export type TraceEvent = {
  seq: number;
  gen: number;
  machine: string;
  entity: string;
  kind: string;
  payload: Record<string, unknown>;
};

export type TraceViolationCode =
  | "StateMismatch"
  | "IllegalTransition"
  | "DuplicateDispatch"
  | "AuthorityStale"
  | "ForbiddenTransition"
  | "UnknownClearedWithoutCommit"
  | "FalseReceipt";

export type TraceViolation = { code: TraceViolationCode; entity: string; seq: number; detail: string };

export class MemoryTraceSink {
  readonly events: TraceEvent[] = [];
  gen = 0;
  alive = true;

  tracer(gen: number) {
    return {
      enabled: true,
      record: (machine: string, entity: string, kind: string, payload: Record<string, unknown>) => {
        if (this.alive && gen === this.gen) this.push(machine, entity, kind, payload);
      },
    };
  }

  push(machine: string, entity: string, kind: string, payload: Record<string, unknown>) {
    if (entity.startsWith("evict:")) return;
    this.events.push({ seq: this.events.length, gen: this.gen, machine, entity, kind, payload: structuredClone(payload) });
  }
}

type EntityState = {
  durable: string | null;
  open: boolean;
  pendingClear: boolean;
  lastCommit2: string | null;
  forbidden: "all" | "accept" | null;
  batches: number;
};

const FENCED = new Set(["intent", "receipt", "uncertain"]);

export function checkPermissionDeliveryTrace(events: readonly TraceEvent[]): TraceViolation[] {
  const violations: TraceViolation[] = [];
  const entities = new Map<string, EntityState>();
  const state = (entity: string) => {
    let found = entities.get(entity);
    if (!found) {
      found = { durable: null, open: false, pendingClear: false, lastCommit2: null, forbidden: null, batches: 0 };
      entities.set(entity, found);
    }
    return found;
  };
  for (const event of events) {
    const fail = (code: TraceViolationCode, detail: string) => violations.push({ code, entity: event.entity, seq: event.seq, detail });
    const payload = event.payload;
    if (event.kind === "host.restart") {
      for (const entry of entities.values()) Object.assign(entry, { open: false, pendingClear: false, lastCommit2: null });
      continue;
    }
    const entry = state(event.entity);
    switch (event.kind) {
      case "request.forbidden":
        entry.forbidden = payload.scope as "all" | "accept";
        break;
      case "perm.observed":
        if (payload.ledger !== payload.journal) fail("StateMismatch", `ledger ${String(payload.ledger)} journal ${String(payload.journal)}`);
        if (payload.audit !== undefined && payload.audit !== payload.journal) fail("StateMismatch", `audit ${String(payload.audit)} journal ${String(payload.journal)}`);
        entry.durable = payload.ledger as string | null;
        break;
      case "perm.commit1":
        if (entry.durable !== null && FENCED.has(entry.durable)) fail("DuplicateDispatch", `commit1 over ${entry.durable}`);
        if (entry.forbidden === "all") fail("ForbiddenTransition", "commit1 for a request the host never delivers");
        entry.open = true;
        entry.pendingClear = false;
        entry.lastCommit2 = null;
        entry.durable = "intent";
        break;
      case "perm.send":
        if (!entry.open) fail("IllegalTransition", "perm.send without perm.commit1");
        if (entry.forbidden === "all" || (entry.forbidden === "accept" && payload.choice === "accept")) fail("ForbiddenTransition", `send ${String(payload.choice)}`);
        break;
      case "worker.dispatch":
        if (!entry.open) fail("IllegalTransition", "worker dispatch without a committed intent");
        break;
      case "worker.keys":
        if (Number(payload.keys) > 0) {
          entry.batches += 1;
          if (entry.batches > 1) fail("DuplicateDispatch", `keystroke batch ${entry.batches}`);
          if (payload.retired === true && payload.fenceConfirmed === true) fail("AuthorityStale", "keys written under retired authority with a confirmed fence");
        }
        break;
      case "perm.commit2":
        if (!entry.open) fail("IllegalTransition", "perm.commit2 without an open intent");
        entry.open = false;
        entry.pendingClear = true;
        entry.durable = payload.ledger as string;
        entry.lastCommit2 = payload.ledger as string;
        break;
      case "perm.commit2-failed":
        entry.open = false;
        entry.pendingClear = false;
        break;
      case "perm.unknown-cleared":
        if (!entry.pendingClear) fail("UnknownClearedWithoutCommit", "unknown latch cleared without perm.commit2");
        entry.pendingClear = false;
        break;
      case "perm.stale-recorded":
        if (entry.durable !== "refusal") fail("IllegalTransition", `stale recorded over ${String(entry.durable)}`);
        entry.durable = "stale";
        break;
      case "perm.refused-before-intent":
        if ((payload.kind === "refusal" || payload.kind === "stale") && !(entry.durable !== null && FENCED.has(entry.durable))) entry.durable = payload.kind;
        break;
      case "perm.result":
        if (payload.delivery === "receipt" && entry.lastCommit2 !== "receipt") fail("FalseReceipt", "receipt reported without a committed receipt");
        break;
    }
  }
  return violations;
}
