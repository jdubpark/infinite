import { randomUUID } from "node:crypto";
import type {
  ActionStoreState,
  BeginMutationInput,
  MutationEntry,
} from "./types.js";

export type BeginMutationResult =
  | { ok: true; state: ActionStoreState; entry: MutationEntry }
  | { ok: false; state: ActionStoreState; reason: "in-flight" | "uncertain-locked"; entry: MutationEntry };

export type FailMutationResult = {
  state: ActionStoreState;
  outcome: "ignored" | "refused" | "uncertain";
  entry?: MutationEntry;
  errorMessage?: string;
};

export type RetryMutationResult =
  | { ok: true; state: ActionStoreState; entry: MutationEntry }
  | { ok: false; state: ActionStoreState; reason: "missing" | "in-flight" };

export type DiscardMutationResult =
  | { ok: true; state: ActionStoreState; discarded: MutationEntry }
  | { ok: false; state: ActionStoreState; reason: "missing" | "in-flight" };

export type IdGenerator = () => string;

export function createActionStoreState(): ActionStoreState {
  return {
    entries: {},
    lastErrors: {},
    lastReceipt: null,
    lastErrorMessage: null,
  };
}

export function isTargetLocked(state: ActionStoreState, targetKey: string): boolean {
  return Object.hasOwn(state.entries, targetKey);
}

export function getUncertainMutations(state: ActionStoreState): MutationEntry[] {
  return Object.values(state.entries).filter(entry => entry.state === "uncertain");
}

export function formatUncertainNotice(entry: MutationEntry, elsewhere = false): string {
  const shortId = entry.requestId.slice(0, 8);
  return elsewhere
    ? `Delivery unconfirmed (req ${shortId}) · not the request shown here · Esc on its Decisions page cancels`
    : `Delivery unconfirmed (req ${shortId}) · Enter retries exact request · Esc cancels after review`;
}

function buildPinnedPayload(input: BeginMutationInput, requestId: string): Record<string, unknown> {
  return {
    ...structuredClone(input.payload),
    requestId,
    ...(input.revision === undefined ? {} : { revision: input.revision }),
    ...(input.promptId === undefined ? {} : { promptId: input.promptId }),
  };
}

export function beginMutation(
  state: ActionStoreState,
  input: BeginMutationInput,
  generateId: IdGenerator = randomUUID,
): BeginMutationResult {
  const existing = state.entries[input.targetKey];
  if (existing) {
    return {
      ok: false,
      state,
      reason: existing.state === "in-flight" ? "in-flight" : "uncertain-locked",
      entry: existing,
    };
  }
  const requestId = input.requestId ?? generateId();
  const entry: MutationEntry = {
    targetKey: input.targetKey,
    kind: input.kind,
    path: input.path,
    method: input.method ?? "POST",
    requestId,
    ...(input.revision === undefined ? {} : { revision: input.revision }),
    ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
    ...(input.promptId === undefined ? {} : { promptId: input.promptId }),
    ...(input.decisionKind === undefined ? {} : { decisionKind: input.decisionKind }),
    payload: buildPinnedPayload(input, requestId),
    state: "in-flight",
    createdAt: input.now,
    lastAttemptAt: input.now,
    attemptCount: 1,
  };
  const nextErrors = { ...state.lastErrors };
  delete nextErrors[input.targetKey];
  return {
    ok: true,
    entry,
    state: {
      ...state,
      entries: {
        ...state.entries,
        [input.targetKey]: entry,
      },
      lastErrors: nextErrors,
      lastErrorMessage: null,
    },
  };
}

export function resolveMutation(
  state: ActionStoreState,
  targetKey: string,
  requestId: string,
  now: number,
  result?: unknown,
): { state: ActionStoreState; resolved: boolean } {
  const existing = state.entries[targetKey];
  if (!existing || existing.requestId !== requestId || existing.state !== "in-flight") {
    return { state, resolved: false };
  }
  const nextEntries = { ...state.entries };
  delete nextEntries[targetKey];
  const nextErrors = { ...state.lastErrors };
  delete nextErrors[targetKey];
  return {
    resolved: true,
    state: {
      ...state,
      entries: nextEntries,
      lastErrors: nextErrors,
      lastReceipt: {
        targetKey,
        kind: existing.kind,
        requestId,
        completedAt: now,
        ...(result === undefined ? {} : { result }),
      },
      lastErrorMessage: null,
    },
  };
}

export function isClientRefusalStatus(status: number | undefined): boolean {
  return typeof status === "number" && Number.isFinite(status) && status >= 400 && status < 500;
}

export function failMutation(
  state: ActionStoreState,
  targetKey: string,
  requestId: string,
  now: number,
  message: string,
  status?: number,
  settled = false,
): FailMutationResult {
  const existing = state.entries[targetKey];
  if (!existing || existing.requestId !== requestId || existing.state !== "in-flight") {
    return { state, outcome: "ignored" };
  }
  const exactMessage = message || "The host rejected or did not confirm the request.";
  if (settled || (isClientRefusalStatus(status) && existing.attemptCount === 1)) {
    const nextEntries = { ...state.entries };
    delete nextEntries[targetKey];
    return {
      outcome: "refused",
      errorMessage: exactMessage,
      state: {
        ...state,
        entries: nextEntries,
        lastErrors: {
          ...state.lastErrors,
          [targetKey]: { message: exactMessage, status, at: now },
        },
        lastErrorMessage: exactMessage,
      },
    };
  }
  const uncertainEntry: MutationEntry = {
    ...existing,
    state: "uncertain",
    lastError: exactMessage,
    lastStatus: status,
  };
  return {
    outcome: "uncertain",
    entry: uncertainEntry,
    errorMessage: exactMessage,
    state: {
      ...state,
      entries: {
        ...state.entries,
        [targetKey]: uncertainEntry,
      },
      lastErrors: {
        ...state.lastErrors,
        [targetKey]: { message: exactMessage, ...(status === undefined ? {} : { status }), at: now },
      },
      lastErrorMessage: formatUncertainNotice(uncertainEntry),
    },
  };
}

export function retryMutation(
  state: ActionStoreState,
  targetKey: string,
  now: number,
): RetryMutationResult {
  const existing = state.entries[targetKey];
  if (!existing) {
    return { ok: false, state, reason: "missing" };
  }
  if (existing.state !== "uncertain") {
    return { ok: false, state, reason: "in-flight" };
  }
  const retried: MutationEntry = {
    ...existing,
    state: "in-flight",
    lastAttemptAt: now,
    attemptCount: existing.attemptCount + 1,
  };
  return {
    ok: true,
    entry: retried,
    state: {
      ...state,
      entries: {
        ...state.entries,
        [targetKey]: retried,
      },
      lastErrorMessage: null,
    },
  };
}

export function discardMutation(
  state: ActionStoreState,
  targetKey: string,
): DiscardMutationResult {
  const existing = state.entries[targetKey];
  if (!existing) {
    return { ok: false, state, reason: "missing" };
  }
  if (existing.state !== "uncertain") {
    return { ok: false, state, reason: "in-flight" };
  }
  const nextEntries = { ...state.entries };
  delete nextEntries[targetKey];
  return {
    ok: true,
    discarded: existing,
    state: {
      ...state,
      entries: nextEntries,
      lastErrorMessage: null,
    },
  };
}
