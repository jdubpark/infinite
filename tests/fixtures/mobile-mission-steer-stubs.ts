import {
  classifyOperationFailure,
  validateOperationResponse,
  type OperationDisposition,
  type OperationLookupResponse,
  type OperationReconciler,
  type OperationTarget,
  type PreparedOperation,
  type ReconciliationState,
} from "@infinite/remote";
import type { Mission } from "../../packages/host/src/mission-types.js";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

let handler: (body: unknown) => Promise<unknown> = async () => ({ id: "m1", revision: 1 });
let pollMission: Mission | null = null;

export function setRunRequestApiHandler(next: (body: unknown) => Promise<unknown>) {
  handler = next;
}

export function setPollMission(mission: Mission) {
  pollMission = mission;
}

export async function api<T>(_connection: unknown, _path: string, init?: { body?: unknown }): Promise<T> {
  return (await handler(init?.body)) as T;
}

export function getOperationCorrelationVersion() {
  return 0 as const;
}

export async function lookupOperation(
  _connection: unknown,
  target: OperationTarget,
  operationId: string,
): Promise<OperationLookupResponse> {
  return { found: false, operationId, target, entityExists: true };
}

export async function dispatchPreparedOperation<T>(
  connection: unknown,
  prepared: PreparedOperation,
): Promise<OperationDisposition<T>> {
  try {
    const body = await api<T>(connection, prepared.path, { body: JSON.parse(prepared.frozenBodyJson) });
    return validateOperationResponse(prepared, body, { legacyHost: true });
  } catch (error) {
    if (error instanceof ApiError) {
      return classifyOperationFailure(error.status, error.code, error.message);
    }
    return classifyOperationFailure(0, "delivery-unknown", error instanceof Error ? error.message : "Operation failed");
  }
}

export async function reconcilePreparedOperation<T>(
  _connection: unknown,
  reconciler: OperationReconciler<T>,
): Promise<ReconciliationState> {
  if (reconciler.state === "HeldUncertain") reconciler.beginReconcile();
  const parsed = JSON.parse(reconciler.prepared.frozenBodyJson) as { revision?: unknown };
  const revision = typeof parsed.revision === "number" ? parsed.revision : undefined;
  return reconciler.applyReconciliation({
    found: false,
    operationId: reconciler.prepared.operationId,
    target: reconciler.prepared.target,
    entityExists: true,
    ...(revision === undefined ? {} : { currentEntityRevision: revision }),
  });
}

export function connectionKey(connection: { id: string }) {
  return connection.id;
}

export function usePoll() {
  return {
    data: {
      mission: pollMission,
      me: { role: "owner", projects: [] },
      projects: { groups: [] },
      board: [],
      at: Date.parse("2026-11-27T01:00:00.000Z"),
    },
    online: true,
    stale: false,
    loading: false,
    refreshing: false,
    seen: "12:00:00",
    refresh: () => {},
  };
}

const comp = (name: string) => name;
export const ActivityIndicator = comp("ActivityIndicator");
export const Alert = { alert: () => {} };
export const Platform = { OS: "ios" };
export const Pressable = comp("Pressable");
export const RefreshControl = comp("RefreshControl");
export const ScrollView = comp("ScrollView");
export const StyleSheet = { hairlineWidth: 1, create: <T>(obj: T) => obj };
export const Text = comp("Text");
export const TextInput = comp("TextInput");
export const View = comp("View");

export const useRouter = () => ({ canGoBack: () => false, back: () => {}, replace: () => {}, push: () => {} });
export const FloatingNotice = () => null;
export const HaltBanner = () => null;
export const Button = () => null;
export const Card = () => null;
export const Chip = () => null;
export const TopBar = () => null;
export const Glyph = () => null;
export const StatusIcon = () => null;
export const DecisionOptions = () => null;
export const OutcomeNote = () => null;
export const RecommendationBlock = () => null;
export const Attempts = () => null;
export const MissionProgressSection = () => null;
export function RequestStatus() { return null; }
export function Section() { return null; }
export function SteerBox() { return null; }
export const t = { note: {}, body: {}, strong: {}, title: {}, warning: {}, error: {} };
