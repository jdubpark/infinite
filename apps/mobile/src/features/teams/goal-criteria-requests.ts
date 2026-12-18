import { useCallback, useSyncExternalStore } from "react";
import type { Correction, CriterionInput } from "@infinite/attention";
import type { GoalCreationRequest } from "../../store/requests";

export type CorrectionRequest = Correction & { done: string };
export type CorrectionState = { pending?: CorrectionRequest; inFlightId?: string; message: string; recorded: boolean };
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
  begin(key: string, expected: CorrectionState, request: CorrectionRequest) {
    const current = criteriaCorrections.read(key);
    if (current !== expected || current.inFlightId !== undefined || (current.pending && current.pending !== request)) return false;
    write(key, { pending: request, inFlightId: request.requestId, message: "", recorded: false });
    return true;
  },
  complete(key: string, requestId: string, message: string) {
    if (criteriaCorrections.read(key).inFlightId !== requestId) return false;
    write(key, { message, recorded: true });
    return true;
  },
  fail(key: string, requestId: string, message: string, refused: boolean) {
    const current = criteriaCorrections.read(key);
    if (current.inFlightId !== requestId) return;
    write(key, { pending: refused ? undefined : current.pending, message, recorded: false });
  },
  discard(key: string, expected: CorrectionState) {
    const current = criteriaCorrections.read(key);
    if (current !== expected || !current.pending || current.inFlightId !== undefined) return false;
    write(key, EMPTY);
    return true;
  },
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
