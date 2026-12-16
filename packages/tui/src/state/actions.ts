import { randomUUID } from "node:crypto";
import type {
  ActionStoreState,
  BeginMutationInput,
  MutationEntry,
  MutationKind,
  WorkbenchApi,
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

export type DispatchMutationResult<T = unknown> =
  | { kind: "succeeded"; requestId: string; data: T }
  | { kind: "refused"; requestId: string; status: number; message: string }
  | { kind: "uncertain"; requestId: string; status?: number; message: string; entry: MutationEntry }
  | { kind: "blocked"; reason: "in-flight" | "uncertain-locked" | "missing"; entry?: MutationEntry };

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

export function getMutationEntry(state: ActionStoreState, targetKey: string): MutationEntry | undefined {
  return state.entries[targetKey];
}

export function getUncertainMutations(state: ActionStoreState): MutationEntry[] {
  return Object.values(state.entries).filter(entry => entry.state === "uncertain");
}

export function formatUncertainNotice(entry: MutationEntry): string {
  const shortId = entry.requestId.slice(0, 8);
  return `Delivery unconfirmed (req ${shortId}) · Enter retries exact request · Esc cancels after review`;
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
): FailMutationResult {
  const existing = state.entries[targetKey];
  if (!existing || existing.requestId !== requestId || existing.state !== "in-flight") {
    return { state, outcome: "ignored" };
  }
  const exactMessage = message || "The host rejected or did not confirm the request.";
  if (isClientRefusalStatus(status)) {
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
    ...(status === undefined ? {} : { lastStatus: status }),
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

function readHttpStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

function readErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "Request failed without confirmation.";
}

export class IdempotentActionStore {
  private state: ActionStoreState;
  private readonly now: () => number;
  private readonly generateId: IdGenerator;

  constructor(options?: {
    initialState?: ActionStoreState;
    now?: () => number;
    generateId?: IdGenerator;
  }) {
    this.state = options?.initialState ?? createActionStoreState();
    this.now = options?.now ?? (() => Date.now());
    this.generateId = options?.generateId ?? randomUUID;
  }

  getState(): ActionStoreState {
    return this.state;
  }

  isLocked(targetKey: string): boolean {
    return isTargetLocked(this.state, targetKey);
  }

  getEntry(targetKey: string): MutationEntry | undefined {
    return getMutationEntry(this.state, targetKey);
  }

  begin(input: Omit<BeginMutationInput, "now"> & { now?: number }): BeginMutationResult {
    const result = beginMutation(
      this.state,
      { ...input, now: input.now ?? this.now() },
      this.generateId,
    );
    this.state = result.state;
    return result;
  }

  resolve(targetKey: string, requestId: string, result?: unknown, now?: number): boolean {
    const outcome = resolveMutation(this.state, targetKey, requestId, now ?? this.now(), result);
    this.state = outcome.state;
    return outcome.resolved;
  }

  fail(targetKey: string, requestId: string, message: string, status?: number, now?: number): FailMutationResult {
    const outcome = failMutation(this.state, targetKey, requestId, now ?? this.now(), message, status);
    this.state = outcome.state;
    return outcome;
  }

  retry(targetKey: string, now?: number): RetryMutationResult {
    const result = retryMutation(this.state, targetKey, now ?? this.now());
    this.state = result.state;
    return result;
  }

  discard(targetKey: string): DiscardMutationResult {
    const result = discardMutation(this.state, targetKey);
    this.state = result.state;
    return result;
  }

  async dispatch<T = unknown>(
    api: WorkbenchApi,
    input: {
      targetKey: string;
      kind: MutationKind;
      path: string;
      method?: "POST" | "PUT" | "DELETE";
      revision?: number;
      decisionId?: string;
      promptId?: number;
      decisionKind?: "session" | "team" | "mission";
      payload: Record<string, unknown>;
      signal?: AbortSignal;
      headers?: Record<string, string>;
      timeoutMs?: number;
    },
  ): Promise<DispatchMutationResult<T>> {
    const begun = this.begin(input);
    if (!begun.ok) {
      return { kind: "blocked", reason: begun.reason, entry: begun.entry };
    }
    return this.executeEntry<T>(api, begun.entry, input.signal, input.headers, input.timeoutMs);
  }

  async retryDispatch<T = unknown>(
    api: WorkbenchApi,
    targetKey: string,
    options?: { signal?: AbortSignal; headers?: Record<string, string>; timeoutMs?: number },
  ): Promise<DispatchMutationResult<T>> {
    const retried = this.retry(targetKey);
    if (!retried.ok) {
      return { kind: "blocked", reason: retried.reason, entry: this.getEntry(targetKey) };
    }
    return this.executeEntry<T>(api, retried.entry, options?.signal, options?.headers, options?.timeoutMs);
  }

  private async executeEntry<T>(
    api: WorkbenchApi,
    entry: MutationEntry,
    signal?: AbortSignal,
    headers?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<DispatchMutationResult<T>> {
    try {
      const data = await api.json<T>(
        entry.path,
        entry.payload,
        signal,
        headers,
        entry.method,
        timeoutMs,
      );
      this.resolve(entry.targetKey, entry.requestId, data);
      return { kind: "succeeded", requestId: entry.requestId, data };
    } catch (error) {
      const status = readHttpStatus(error);
      const message = readErrorMessage(error);
      const failed = this.fail(entry.targetKey, entry.requestId, message, status);
      if (failed.outcome === "refused" && status !== undefined) {
        return { kind: "refused", requestId: entry.requestId, status, message: failed.errorMessage ?? message };
      }
      const held = failed.entry ?? entry;
      return {
        kind: "uncertain",
        requestId: entry.requestId,
        ...(status === undefined ? {} : { status }),
        message: failed.errorMessage ?? message,
        entry: held,
      };
    }
  }
}
