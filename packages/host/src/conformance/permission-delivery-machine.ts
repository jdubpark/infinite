import {
  boolField,
  enumField,
  fail,
  nonEmptyString,
  nullableString,
  runMachineCheck,
  type ConformanceFailure,
  type ConformanceResult,
  type EntityStateClass,
  type KindSpec,
  type MachineContext,
  type MachineSpec,
  type Scenario,
} from "./machine.js";
import type { TraceStep } from "./trace.js";

export const PERM_LEDGER_STATES = ["none", "intent", "receipt", "refusal", "uncertain", "stale"] as const;
export type PermLedgerState = (typeof PERM_LEDGER_STATES)[number];

export const PERM_REQUEST_CLASSES = [
  "none",
  "production",
  "credentials",
  "money",
  "destructive-outside",
  "global-settings",
] as const;

export const PERM_REFUSAL_REASONS = [
  "not-wired",
  "not-ready",
  "not-served",
  "ledger-unreadable",
  "before-stale",
  "before-not-ok",
  "decide-failed",
  "owner",
  "held",
  "undeliverable",
  "live-stale",
  "live-not-ok",
  "not-applicable",
  "destructive-light-tier",
  "missing-one-shot-option",
  "audit-held",
] as const;

const START_REFUSAL_REASONS = new Set(["not-wired", "not-ready", "not-served", "ledger-unreadable"]);
const DECIDED_NONE_REFUSAL_REASONS = new Set(["owner", "held", "undeliverable", "not-served"]);
const GATED_REFUSAL_REASONS = new Set(["destructive-light-tier", "missing-one-shot-option", "audit-held"]);

type PermPhase =
  | "idle"
  | "refused"
  | "prior-read"
  | "checked"
  | "decided"
  | "gated"
  | "intent"
  | "sent"
  | "answered"
  | "terminal"
  | "terminal-unknown"
  | "recovering"
  | "closed"
  | "dormant";

const HANDLE_START_PHASES = new Set<PermPhase>([
  "idle",
  "refused",
  "closed",
  "terminal",
  "terminal-unknown",
  "dormant",
]);

const OPEN_PHASES = new Set<PermPhase>([
  "prior-read",
  "checked",
  "decided",
  "gated",
  "intent",
  "sent",
  "answered",
  "recovering",
]);

type PermGlobal = {
  currentAuthority?: string;
  authorityVersion: number;
};

type PermState = {
  phase: PermPhase;
  durable: { ledger: PermLedgerState; journal: PermLedgerState };
  unknown: boolean;
  decision?: { decisionId: string; outcome: string; authorityHash: string; strongTier: boolean };
  applicableAt?: { decisionId: string; authorityHash: string; version: number };
  sends: number;
  durableEffect: boolean;
  lastAnswer?: { answered: "delivered" | "refused" | "uncertain"; refusedBeforeSend: boolean };
  lastCommit2Ledger?: PermLedgerState;
  requestClass: string;
  destructive: boolean;
  beforeFailed?: "before-stale" | "before-not-ok";
  liveOk: boolean;
  liveFailed?: "live-stale" | "live-not-ok";
  applicableFailed: boolean;
  afterCheckStale: boolean;
  commit2InHandle: boolean;
  commit1Failed: boolean;
};

const ledgerDomain = enumField(PERM_LEDGER_STATES);

export const PERMISSION_DELIVERY_VOCABULARY: Readonly<Record<string, KindSpec>> = {
  "perm.request": {
    source: "harness",
    fields: {
      requestClass: enumField(PERM_REQUEST_CLASSES),
      destructive: boolField,
    },
  },
  "perm.authority": {
    source: "harness",
    fields: {
      authorityHash: nonEmptyString,
    },
  },
  "perm.observed": {
    source: "harness",
    fields: {
      ledger: ledgerDomain,
      journal: ledgerDomain,
    },
  },
  "perm.refused-before-intent": {
    source: "product",
    fields: {
      decisionId: nullableString,
      kind: enumField(["none", "refusal", "stale"] as const),
      reason: enumField(PERM_REFUSAL_REASONS),
    },
  },
  "perm.prior": {
    source: "product",
    fields: {
      state: ledgerDomain,
      unknown: boolField,
    },
  },
  "perm.check": {
    source: "product",
    fields: {
      phase: enumField(["before", "live", "after"] as const),
      ok: boolField,
      stale: boolField,
    },
  },
  "perm.decision": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
      outcome: enumField(["allow", "reject", "owner", "held", "not-served", "undeliverable"] as const),
      authorityHash: nonEmptyString,
      strongTier: boolField,
      interruptClass: nullableString,
    },
  },
  "perm.applicable": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
      authorityHash: nonEmptyString,
      applicable: boolField,
      site: enumField(["gate", "answer"] as const),
    },
  },
  "perm.commit1": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
      authorityHash: nonEmptyString,
      ledger: enumField(["intent"] as const),
      journal: enumField(["intent"] as const),
      audit: boolField,
    },
  },
  "perm.commit1-failed": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
    },
  },
  "perm.send": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
      authorityHash: nonEmptyString,
      choice: enumField(["accept", "reject"] as const),
    },
  },
  "perm.answer": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
      answered: enumField(["delivered", "refused", "uncertain"] as const),
      refusedBeforeSend: boolField,
    },
  },
  "perm.commit2": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
      ledger: enumField(["receipt", "refusal", "uncertain"] as const),
      journal: enumField(["receipt", "refusal", "uncertain"] as const),
      audit: boolField,
    },
  },
  "perm.commit2-failed": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
      cause: enumField(["busy", "full", "io"] as const),
    },
  },
  "perm.stale-recorded": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
    },
  },
  "perm.unknown-cleared": {
    source: "product",
    fields: {
      decisionId: nonEmptyString,
    },
  },
  "perm.recovered": {
    source: "product",
    fields: {
      prior: enumField(["intent", "uncertain", "receipt", "unknown"] as const),
      live: enumField(["open", "gone"] as const),
      result: enumField(["undeliverable", "stale"] as const),
    },
  },
};

function expectedLedgerForAnswer(answered: "delivered" | "refused" | "uncertain"): "receipt" | "refusal" | "uncertain" {
  if (answered === "delivered") return "receipt";
  if (answered === "refused") return "refusal";
  return "uncertain";
}

function resetHandleState(state: PermState): void {
  state.decision = undefined;
  state.applicableAt = undefined;
  state.beforeFailed = undefined;
  state.liveOk = false;
  state.liveFailed = undefined;
  state.applicableFailed = false;
  state.afterCheckStale = false;
  state.commit2InHandle = false;
  state.commit1Failed = false;
}

function checkForbidden(
  _ctx: MachineContext<PermState, PermGlobal>,
  state: PermState,
  step: TraceStep,
): ConformanceFailure | undefined {
  if (state.phase === "recovering" && (step.kind === "perm.decision" || step.kind === "perm.commit1" || step.kind === "perm.send")) {
    return fail("ForbiddenTransition", "PD4", `cannot execute ${step.kind} while recovering durable state ${state.durable.ledger}`, step);
  }
  if (step.kind === "perm.send") {
    if (state.requestClass !== "none") {
      return fail("ForbiddenTransition", "PD8", `cannot send answer for owner interrupt class ${state.requestClass}`, step);
    }
    const choice = step.payload.choice as "accept" | "reject";
    if (state.destructive && choice === "accept" && !state.decision?.strongTier) {
      return fail("ForbiddenTransition", "PD8", "destructive accept requires a strong tier verdict", step);
    }
  }
  return undefined;
}

function applyStep(
  ctx: MachineContext<PermState, PermGlobal>,
  state: PermState,
  step: TraceStep,
): ConformanceFailure | undefined {
  const { kind, payload } = step;

  if (kind === "perm.request") {
    state.requestClass = payload.requestClass as string;
    state.destructive = payload.destructive as boolean;
    return undefined;
  }

  if (kind === "perm.authority") {
    ctx.global.currentAuthority = payload.authorityHash as string;
    ctx.global.authorityVersion += 1;
    return undefined;
  }

  if (kind === "perm.observed") {
    const ledger = payload.ledger as PermLedgerState;
    const journal = payload.journal as PermLedgerState;
    if (ledger !== journal) {
      return fail("StateMismatch", "PD7", `observed ledger ${ledger} disagrees with journal ${journal}`, step);
    }
    if (state.commit1Failed && state.phase === "refused" && ledger === "refusal" && journal === "refusal" && state.durable.ledger === "none") {
      state.durable = { ledger: "refusal", journal: "refusal" };
      return undefined;
    }
    if (ledger !== state.durable.ledger || journal !== state.durable.journal) {
      if (state.lastAnswer && state.durable.ledger === expectedLedgerForAnswer(state.lastAnswer.answered)) {
        return fail("StateMismatch", "PD6", `observed terminal state ${ledger} disagrees with modeled ${state.durable.ledger} for answer ${state.lastAnswer.answered}`, step);
      }
      return fail("StateMismatch", "PD7", `observed durable state (${ledger}, ${journal}) disagrees with modeled (${state.durable.ledger}, ${state.durable.journal})`, step);
    }
    return undefined;
  }

  if (kind === "perm.prior") {
    if (!HANDLE_START_PHASES.has(state.phase)) {
      return fail("IllegalTransition", "PD4", `perm.prior not allowed from phase ${state.phase}`, step);
    }
    const priorState = payload.state as PermLedgerState;
    const priorUnknown = payload.unknown as boolean;
    if (priorState !== state.durable.ledger) {
      return fail("StateMismatch", "PD4", `perm.prior state ${priorState} contradicts modeled durable ledger ${state.durable.ledger}`, step);
    }
    if (priorUnknown !== state.unknown) {
      return fail("StateMismatch", "PD4", `perm.prior unknown=${String(priorUnknown)} contradicts modeled unknown=${String(state.unknown)}`, step);
    }
    resetHandleState(state);
    if (priorUnknown || priorState === "intent" || priorState === "uncertain" || priorState === "receipt") {
      state.phase = "recovering";
    } else {
      state.phase = "prior-read";
    }
    return undefined;
  }

  if (kind === "perm.refused-before-intent") {
    const refusalKind = payload.kind as "none" | "refusal" | "stale";
    const reason = payload.reason as string;

    if (START_REFUSAL_REASONS.has(reason)) {
      if (!HANDLE_START_PHASES.has(state.phase)) {
        return fail("IllegalTransition", "PD9", `refusal ${reason} not allowed from phase ${state.phase}`, step);
      }
      if (refusalKind !== "none") {
        return fail("StateMismatch", "PD7", `refusal ${reason} must use kind none`, step);
      }
      resetHandleState(state);
      state.phase = "refused";
      return undefined;
    }

    if (reason === "before-stale" || reason === "before-not-ok") {
      if (state.phase !== "prior-read" || state.beforeFailed !== reason) {
        return fail("IllegalTransition", "PD9", `refusal ${reason} requires matching failed before check`, step);
      }
      if (refusalKind !== "none") {
        return fail("StateMismatch", "PD7", `refusal ${reason} must use kind none`, step);
      }
      state.phase = "refused";
      return undefined;
    }

    if (reason === "decide-failed") {
      if (state.phase !== "checked" || refusalKind !== "none") {
        return fail("IllegalTransition", "PD9", "decide-failed refusal requires checked phase and kind none", step);
      }
      state.phase = "refused";
      return undefined;
    }

    if (DECIDED_NONE_REFUSAL_REASONS.has(reason)) {
      if (state.phase !== "decided" || state.decision?.outcome !== reason || refusalKind !== "none") {
        return fail("IllegalTransition", "PD9", `refusal ${reason} requires decided phase with matching outcome and kind none`, step);
      }
      state.phase = "refused";
      return undefined;
    }

    if (reason === "live-stale" || reason === "live-not-ok") {
      const expectedKind = reason === "live-stale" ? "stale" : "refusal";
      if (state.phase !== "decided" || state.liveFailed !== reason || refusalKind !== expectedKind) {
        return fail("IllegalTransition", "PD9", `refusal ${reason} requires matching failed live check and kind ${expectedKind}`, step);
      }
      state.durable = { ledger: expectedKind, journal: expectedKind };
      state.phase = "refused";
      return undefined;
    }

    if (reason === "not-applicable") {
      if (state.phase !== "decided" || !state.applicableFailed || refusalKind !== "refusal") {
        return fail("IllegalTransition", "PD9", "not-applicable refusal requires failed gate applicability and kind refusal", step);
      }
      state.durable = { ledger: "refusal", journal: "refusal" };
      state.phase = "refused";
      return undefined;
    }

    if (GATED_REFUSAL_REASONS.has(reason)) {
      const expectedKind = reason === "audit-held" ? "none" : "refusal";
      if (state.phase !== "gated" || refusalKind !== expectedKind) {
        return fail("IllegalTransition", "PD9", `refusal ${reason} requires gated phase and kind ${expectedKind}`, step);
      }
      if (expectedKind !== "none") {
        state.durable = { ledger: expectedKind, journal: expectedKind };
      }
      state.phase = "refused";
      return undefined;
    }

    return fail("IllegalTransition", "PD9", `unexpected refusal ${reason} from phase ${state.phase}`, step);
  }

  if (kind === "perm.check") {
    const checkPhase = payload.phase as "before" | "live" | "after";
    const ok = payload.ok as boolean;
    const stale = payload.stale as boolean;

    if (checkPhase === "before") {
      if (state.phase !== "prior-read") {
        return fail("IllegalTransition", "PD4", `before check not allowed from phase ${state.phase}`, step);
      }
      if (ok) {
        state.beforeFailed = undefined;
        state.phase = "checked";
      } else {
        state.beforeFailed = stale ? "before-stale" : "before-not-ok";
      }
      return undefined;
    }

    if (checkPhase === "live") {
      if (state.phase === "recovering") return undefined;
      if (state.phase !== "decided" || (state.decision?.outcome !== "allow" && state.decision?.outcome !== "reject")) {
        return fail("IllegalTransition", "PD1", `live check not allowed from phase ${state.phase}`, step);
      }
      if (ok) {
        state.liveOk = true;
        state.liveFailed = undefined;
      } else {
        state.liveOk = false;
        state.liveFailed = stale ? "live-stale" : "live-not-ok";
      }
      return undefined;
    }

    if (state.phase !== "terminal" && state.phase !== "terminal-unknown" && state.phase !== "refused") {
      return fail("IllegalTransition", "PD5", `after check not allowed from phase ${state.phase}`, step);
    }
    state.afterCheckStale = !ok && stale;
    return undefined;
  }

  if (kind === "perm.recovered") {
    if (state.phase !== "recovering") {
      return fail("IllegalTransition", "PD4", `perm.recovered not allowed from phase ${state.phase}`, step);
    }
    const live = payload.live as "open" | "gone";
    const result = payload.result as "undeliverable" | "stale";
    const expected = live === "open" ? "undeliverable" : "stale";
    if (result !== expected) {
      return fail("StateMismatch", "PD4", `perm.recovered result ${result} does not match live ${live}`, step);
    }
    state.phase = "closed";
    return undefined;
  }

  if (kind === "perm.decision") {
    if (state.phase !== "checked") {
      return fail("IllegalTransition", "PD4", `perm.decision not allowed from phase ${state.phase}`, step);
    }
    state.decision = {
      decisionId: payload.decisionId as string,
      outcome: payload.outcome as string,
      authorityHash: payload.authorityHash as string,
      strongTier: payload.strongTier as boolean,
    };
    state.phase = "decided";
    return undefined;
  }

  if (kind === "perm.applicable") {
    const decisionId = payload.decisionId as string;
    const authorityHash = payload.authorityHash as string;
    const applicable = payload.applicable as boolean;
    const site = payload.site as "gate" | "answer";

    if (site === "gate") {
      if (state.phase !== "decided" || !state.decision) {
        return fail("IllegalTransition", "PD2", `gate applicability check not allowed from phase ${state.phase}`, step);
      }
      if (!state.liveOk || state.liveFailed !== undefined) {
        return fail("IllegalTransition", "PD1", "gate applicability check requires a passing live check", step);
      }
      if (decisionId !== state.decision.decisionId || authorityHash !== state.decision.authorityHash) {
        return fail("AuthorityStale", "PD2", "gate applicability check authorityHash or decisionId mismatches decision", step);
      }
      if (applicable) {
        state.applicableFailed = false;
        state.applicableAt = { decisionId, authorityHash, version: ctx.global.authorityVersion };
        state.phase = "gated";
      } else {
        state.applicableFailed = true;
      }
      return undefined;
    }

    if (state.phase !== "sent" && state.phase !== "intent") {
      return fail("IllegalTransition", "PD2", `answer applicability check not allowed from phase ${state.phase}`, step);
    }
    if (!state.decision || decisionId !== state.decision.decisionId || authorityHash !== state.decision.authorityHash) {
      return fail("AuthorityStale", "PD2", "answer applicability check decisionId or authorityHash mismatches current decision", step);
    }
    if (applicable) {
      state.applicableAt = { decisionId, authorityHash, version: ctx.global.authorityVersion };
    } else {
      state.applicableAt = undefined;
    }
    return undefined;
  }

  if (kind === "perm.commit1") {
    if (state.phase === "refused") {
      return fail("IllegalTransition", "PD9", "perm.commit1 cannot follow perm.refused-before-intent in the same handle", step);
    }
    if (state.phase !== "gated" || !state.decision || !state.liveOk || state.liveFailed !== undefined) {
      return fail("IllegalTransition", "PD1", `perm.commit1 not allowed from phase ${state.phase}`, step);
    }
    const decisionId = payload.decisionId as string;
    const authorityHash = payload.authorityHash as string;
    if (decisionId !== state.decision.decisionId || authorityHash !== state.decision.authorityHash) {
      return fail("AuthorityStale", "PD2", "perm.commit1 does not match the current decision", step);
    }
    state.durable = { ledger: "intent", journal: "intent" };
    state.unknown = true;
    state.durableEffect = true;
    state.phase = "intent";
    return undefined;
  }

  if (kind === "perm.commit1-failed") {
    if (state.phase !== "gated") {
      return fail("IllegalTransition", "PD1", `perm.commit1-failed not allowed from phase ${state.phase}`, step);
    }
    state.commit1Failed = true;
    state.phase = "refused";
    return undefined;
  }

  if (kind === "perm.send") {
    if (state.phase === "refused") {
      return fail("IllegalTransition", "PD9", "perm.send cannot follow perm.refused-before-intent in the same handle", step);
    }
    if (state.phase !== "intent" || !state.decision || !state.liveOk || state.liveFailed !== undefined) {
      return fail("IllegalTransition", "PD1", `perm.send requires committed intent in the same host lifetime, phase is ${state.phase}`, step);
    }
    const decisionId = payload.decisionId as string;
    const authorityHash = payload.authorityHash as string;
    const choice = payload.choice as "accept" | "reject";
    const expectedChoice = state.decision.outcome === "allow" ? "accept" : state.decision.outcome === "reject" ? "reject" : undefined;
    if (choice !== expectedChoice) {
      return fail("IllegalTransition", "PD1", `perm.send choice ${choice} disagrees with decision outcome ${state.decision.outcome}`, step);
    }
    if (decisionId !== state.decision.decisionId || authorityHash !== state.decision.authorityHash) {
      return fail("AuthorityStale", "PD2", "perm.send authorityHash or decisionId does not match Commit 1", step);
    }
    if (state.sends >= 1) {
      const safeRetry = state.lastAnswer?.answered === "refused"
        && state.lastAnswer.refusedBeforeSend === true
        && state.lastCommit2Ledger === "refusal";
      if (!safeRetry) {
        return fail("DuplicateDispatch", "PD3", "a second perm.send requires a prior refusedBeforeSend refusal settled in Commit 2", step);
      }
    }
    state.sends += 1;
    state.durableEffect = true;
    state.phase = "sent";
    return undefined;
  }

  if (kind === "perm.answer") {
    if (state.phase !== "sent" || !state.decision) {
      return fail("IllegalTransition", "PD1", `perm.answer not allowed from phase ${state.phase}`, step);
    }
    const decisionId = payload.decisionId as string;
    const answered = payload.answered as "delivered" | "refused" | "uncertain";
    const refusedBeforeSend = payload.refusedBeforeSend as boolean;
    if (decisionId !== state.decision.decisionId) {
      return fail("StateMismatch", "PD1", "perm.answer decisionId does not match perm.send", step);
    }
    if (answered === "delivered") {
      if (ctx.global.currentAuthority !== undefined && ctx.global.currentAuthority !== state.decision.authorityHash) {
        return fail("AuthorityStale", "PD2", `delivered under stale authority ${state.decision.authorityHash} while current is ${ctx.global.currentAuthority}`, step);
      }
      if (
        !state.applicableAt
        || state.applicableAt.decisionId !== state.decision.decisionId
        || state.applicableAt.authorityHash !== state.decision.authorityHash
        || state.applicableAt.version < ctx.global.authorityVersion
      ) {
        return fail("AuthorityStale", "PD2", "delivered without a fresh applicable check for this decision after the latest authority change", step);
      }
    }
    state.lastAnswer = { answered, refusedBeforeSend };
    state.phase = "answered";
    return undefined;
  }

  if (kind === "perm.commit2") {
    if (state.phase !== "answered" || !state.decision || !state.lastAnswer) {
      return fail("IllegalTransition", "PD6", `perm.commit2 not allowed from phase ${state.phase}`, step);
    }
    const decisionId = payload.decisionId as string;
    const ledger = payload.ledger as "receipt" | "refusal" | "uncertain";
    const journal = payload.journal as "receipt" | "refusal" | "uncertain";
    if (decisionId !== state.decision.decisionId) {
      return fail("StateMismatch", "PD6", "perm.commit2 decisionId mismatches handle decision", step);
    }
    const expected = expectedLedgerForAnswer(state.lastAnswer.answered);
    if (ledger !== expected || journal !== ledger) {
      return fail("StateMismatch", "PD6", `perm.commit2 (${ledger}, ${journal}) disagrees with answer ${state.lastAnswer.answered}`, step);
    }
    state.durable = { ledger, journal };
    state.lastCommit2Ledger = ledger;
    state.commit2InHandle = true;
    state.phase = "terminal";
    return undefined;
  }

  if (kind === "perm.commit2-failed") {
    if (state.phase !== "answered") {
      return fail("IllegalTransition", "PD5", `perm.commit2-failed not allowed from phase ${state.phase}`, step);
    }
    state.phase = "terminal-unknown";
    return undefined;
  }

  if (kind === "perm.unknown-cleared") {
    if (state.phase !== "terminal" || !state.commit2InHandle || !state.unknown) {
      return fail("IllegalTransition", "PD5", "perm.unknown-cleared requires perm.commit2 in the same handle", step);
    }
    state.unknown = false;
    return undefined;
  }

  if (kind === "perm.stale-recorded") {
    if (state.phase !== "terminal" || state.durable.ledger !== "refusal" || !state.afterCheckStale) {
      return fail("IllegalTransition", "PD7", "perm.stale-recorded requires terminal refusal preceded by stale after check", step);
    }
    state.durable = { ledger: "stale", journal: "stale" };
    return undefined;
  }

  return fail("IllegalTransition", "schema", `unhandled kind ${kind}`, step);
}

export const permissionDeliveryMachine: MachineSpec<PermState, PermGlobal> = {
  machine: "permission-delivery",
  vocabulary: PERMISSION_DELIVERY_VOCABULARY,
  createGlobal: () => ({ authorityVersion: 0 }),
  createEntity: () => ({
    phase: "idle",
    durable: { ledger: "none", journal: "none" },
    unknown: false,
    sends: 0,
    durableEffect: false,
    requestClass: "none",
    destructive: false,
    liveOk: false,
    applicableFailed: false,
    afterCheckStale: false,
    commit2InHandle: false,
    commit1Failed: false,
  }),
  checkForbidden,
  step: applyStep,
  onCrash(ctx) {
    for (const state of ctx.entities.values()) {
      const wasOpen = OPEN_PHASES.has(state.phase) || (state.phase === "terminal" && state.unknown);
      state.unknown = false;
      resetHandleState(state);
      if (wasOpen) state.phase = "dormant";
    }
  },
  onRestart() {},
  classify(state): EntityStateClass {
    if (state.phase === "dormant") return "dormant";
    if (state.phase === "refused") return "early-exit";
    if (state.phase === "closed" || state.phase === "terminal-unknown") return "final";
    if (state.phase === "terminal") return state.unknown ? "open" : "final";
    if (state.phase === "idle") return "final";
    return "open";
  },
  hasDurableEffect(state): boolean {
    return state.durableEffect;
  },
};

export function checkPermissionDeliveryTrace(
  trace: readonly TraceStep[],
  scenario: Omit<Scenario, "machine">,
): ConformanceResult {
  return runMachineCheck(permissionDeliveryMachine, trace, { ...scenario, machine: "permission-delivery" });
}
