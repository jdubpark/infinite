import { useCallback, useSyncExternalStore } from "react";
import type { Correction, CriterionInput } from "@infinite/attention";
import type { GoalCreationRequest } from "../../store/requests";

export type CorrectionRequest = Correction & { done: string };
export type CorrectionState = { pending?: CorrectionRequest; message: string; recorded: boolean };
export type GoalCreationWithCriteria = GoalCreationRequest & { criteria?: CriterionInput[]; promote?: true };

const EMPTY: CorrectionState = { message: "", recorded: false };
const states = new Map<string, CorrectionState>();
const listeners = new Map<string, Set<() => void>>();

function write(key: string, next: CorrectionState) {
  if (!next.pending && !next.message) states.delete(key); else states.set(key, next);
  listeners.get(key)?.forEach(listener => listener());
}

export const criteriaCorrections = {
  read: (key: string) => states.get(key) ?? EMPTY,
  begin(key: string, request: CorrectionRequest): CorrectionRequest {
    const pending = criteriaCorrections.read(key).pending;
    if (pending) return pending;
    write(key, { pending: request, message: "", recorded: false });
    return request;
  },
  complete(key: string, requestId: string, message: string) {
    if (criteriaCorrections.read(key).pending?.requestId !== requestId) return false;
    write(key, { message, recorded: true });
    return true;
  },
  fail(key: string, requestId: string, message: string, refused: boolean) {
    const current = criteriaCorrections.read(key);
    if (current.pending?.requestId !== requestId) return;
    write(key, { pending: refused ? undefined : current.pending, message, recorded: false });
  },
  clear(key: string) { write(key, EMPTY); },
};

export function useCriteriaCorrection(key: string): CorrectionState {
  const subscribe = useCallback((listener: () => void) => {
    let group = listeners.get(key);
    if (!group) { group = new Set(); listeners.set(key, group); }
    group.add(listener);
    return () => { group.delete(listener); if (!group.size) listeners.delete(key); };
  }, [key]);
  const snapshot = useCallback(() => criteriaCorrections.read(key), [key]);
  return useSyncExternalStore(subscribe, snapshot);
}
