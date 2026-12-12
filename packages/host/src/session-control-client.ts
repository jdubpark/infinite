import type { AnswerResult } from "@infinite/attention";
import { HttpError, type ClientApi } from "./client-api.js";
import type { ControlLease, Receipt, Session, WorkerState } from "./types.js";

export type SessionControlAcquireResult =
  | { ok: true; session: Session & Partial<WorkerState>; lease?: ControlLease }
  | { ok: false; kind: "not-running" | "lease-conflict" | "transient"; message: string };

const clean = (value: unknown) => String(value ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();

export async function acquireSessionControl(
  api: ClientApi,
  sessionId: string,
  options: { takeover?: boolean; requireRunning?: boolean; signal?: AbortSignal; conflictMessage?: string } = {},
): Promise<SessionControlAcquireResult> {
  const encoded = encodeURIComponent(sessionId);
  let session: Session & Partial<WorkerState>;
  try {
    session = await api.json<Session & Partial<WorkerState>>(`/sessions/${encoded}`, undefined, options.signal);
  } catch (error) {
    return {
      ok: false,
      kind: "transient",
      message: `Could not inspect session ${clean(sessionId).slice(0, 8)}: ${clean((error as Error).message)}`,
    };
  }
  if (options.requireRunning !== false && session.status !== "running") {
    return {
      ok: false,
      kind: "not-running",
      message: `Session is ${clean(session.status)}. Inspect it with infinite monitor ${clean(sessionId)}; no action was sent.`,
    };
  }
  if (session.managedBy || !session.capabilities?.inputControl) {
    return { ok: true, session };
  }
  try {
    const claimed = await api.json<{ control: ControlLease }>(
      `/sessions/${encoded}/control`,
      { action: "claim", ...(options.takeover ? { takeover: true } : {}) },
      options.signal,
    );
    return { ok: true, session, lease: claimed.control };
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) {
      return {
        ok: false,
        kind: "lease-conflict",
        message:
          options.conflictMessage ??
          "Another client currently holds control of this session. Release it there or run /attach (Ctrl+T takes over).",
      };
    }
    return {
      ok: false,
      kind: "transient",
      message: `Could not claim session control: ${clean((error as Error).message)}`,
    };
  }
}

export async function releaseSessionControl(
  api: ClientApi,
  sessionId: string,
  lease: ControlLease | undefined,
): Promise<void> {
  if (!lease) return;
  await api
    .json(`/sessions/${encodeURIComponent(sessionId)}/control`, { action: "release", leaseId: lease.id })
    .catch(() => {});
}

export function validateSessionDeliveryReceipt(raw: unknown, expectedRequestId: string): "delivered" | "uncertain" {
  if (!raw || typeof raw !== "object") return "uncertain";
  const candidate = raw as Partial<Receipt>;
  if (candidate.requestId !== expectedRequestId) return "uncertain";
  return candidate.state === "delivered" ? "delivered" : "uncertain";
}

export type SessionAnswerReceiptOutcome =
  | { status: "confirmed" }
  | { status: "uncertain" }
  | { status: "refused"; message: string };

export function validateSessionAnswerReceipt(raw: unknown, expectedRequestId: string): SessionAnswerReceiptOutcome {
  if (!raw || typeof raw !== "object") return { status: "uncertain" };
  const candidate = raw as Partial<Receipt> & { result?: AnswerResult };
  if (candidate.requestId !== expectedRequestId) return { status: "uncertain" };
  if (candidate.state !== "delivered") return { status: "uncertain" };
  if (candidate.result === "closed") return { status: "confirmed" };
  if (candidate.result === "changed") {
    return {
      status: "refused",
      message: "The prompt changed before the answer could be selected; nothing was submitted. Review the updated prompt.",
    };
  }
  if (candidate.result === "still-open") {
    return {
      status: "refused",
      message: "The prompt remained open after sending that answer. Review the prompt options or use /attach.",
    };
  }
  if (candidate.result === "refused") {
    return {
      status: "refused",
      message: "The session worker refused that answer. Review the latest session prompt.",
    };
  }
  return { status: "uncertain" };
}
