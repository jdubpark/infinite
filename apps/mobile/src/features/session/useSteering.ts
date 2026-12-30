import { useEffect, useRef, useState } from "react";
import * as Crypto from "expo-crypto";
import { prepareOperation } from "@infinite/remote";
import {
  ControlRefusal,
  dispatchPreparedOperation,
  type Connection,
} from "../../api/client";
import { reconcileSessionInput } from "../../api/operations";
import { readDraft, settleDraft, useSessionDraft, writeDraft, type PendingInput } from "../../store/drafts";
import { leaseFor, type SessionControlHandle } from "./useSessionControl";

export const KEYS = ["enter", "escape", "up", "down", "interrupt"] as const;
export type SteeringKey = (typeof KEYS)[number];

export function useSteering(
  connection: Connection,
  id: string,
  onDelivered: () => void,
  control: Pick<SessionControlHandle, "leaseId" | "refused">,
  options: { force?: boolean; draftKey: string; requiresControl: boolean; managed?: boolean },
) {
  const { draftKey } = options;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const draft = useSessionDraft(draftKey);
  const inFlight = useRef(false);

  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(""), 4000);
    return () => clearTimeout(timer);
  }, [receipt]);

  async function send(): Promise<boolean> {
    if (inFlight.current || options.managed) return false;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setReceipt("");
    const current = readDraft(draftKey);
    const retrying = current.pending !== null;
    const request: PendingInput = current.pending ?? {
      requestId: Crypto.randomUUID(),
      text: current.text,
      submit: true,
      ...(options.force ? { force: true } : {}),
    };
    writeDraft(draftKey, { text: current.text, pending: request });
    const prepared = prepareOperation({
      operationId: request.requestId,
      action: "input",
      method: "POST",
      path: `/sessions/${id}/input`,
      target: { kind: "session", id },
      body: { ...request },
    });
    try {
      if (retrying) {
        const reconciled = await reconcileSessionInput(connection, id, prepared, request.force);
        if (reconciled.outcome === "settled") {
          settleDraft(draftKey, request.requestId, true);
          setReceipt("Delivered to terminal. Agent execution is not yet confirmed.");
          onDelivered();
          return true;
        }
        if (reconciled.outcome === "superseded") {
          settleDraft(draftKey, request.requestId, false);
          setError(`${reconciled.reason} Review the session before sending again.`);
          onDelivered();
          return false;
        }
        if (reconciled.outcome === "held") {
          setError(reconciled.reason);
          return false;
        }
      }

      const lease = leaseFor(control, options.requiresControl);
      const disposition = await dispatchPreparedOperation<{ state?: string; accepted?: true }>(
        connection,
        prepared,
        { control: lease },
      );
      if (disposition.status === "succeeded") {
        if (disposition.data.accepted) {
          setReceipt("Input queued. Check the screen for delivery before sending again.");
          return false;
        }
        if (disposition.data.state !== "delivered") {
          setError("Delivery is uncertain. Check the screen before sending again.");
          return false;
        }
        settleDraft(draftKey, request.requestId, true);
        setReceipt("Delivered to terminal. Agent execution is not yet confirmed.");
        onDelivered();
        return true;
      }
      if (disposition.status === "failed") {
        if (disposition.code === "control-busy" || disposition.code === "control-lost") {
          control.refused();
          if (!retrying) settleDraft(draftKey, request.requestId, false);
          setError(
            retrying
              ? `${disposition.message} This retry was refused. Earlier delivery remains unconfirmed; its request ID is kept.`
              : `${disposition.message} Your draft was not sent.`,
          );
          onDelivered();
        } else if (disposition.code === "prompt-open") {
          settleDraft(draftKey, request.requestId, false);
          setError("A prompt is open. Answer it above, or reply instead.");
          onDelivered();
        } else if (disposition.code === "mission-managed") {
          settleDraft(draftKey, request.requestId, false);
          setError(disposition.message);
          onDelivered();
        } else {
          if (!retrying) settleDraft(draftKey, request.requestId, false);
          setError(disposition.message);
        }
        return false;
      }
      setError(`${disposition.message} Reconcile before sending again.`);
      return false;
    } catch (e) {
      if (e instanceof ControlRefusal) {
        control.refused();
        if (!retrying) settleDraft(draftKey, request.requestId, false);
        setError(
          retrying
            ? `${e.message} This retry was refused. Earlier delivery remains unconfirmed; its request ID is kept.`
            : `${e.message} Your draft was not sent.`,
        );
        onDelivered();
      } else {
        setError((e as Error).message);
      }
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function sendKey(key: SteeringKey) {
    if (inFlight.current || options.managed) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setReceipt("");
    try {
      const lease = leaseFor(control, options.requiresControl);
      const requestId = Crypto.randomUUID();
      const prepared = prepareOperation({
        operationId: requestId,
        action: "key",
        method: "POST",
        path: `/sessions/${id}/key`,
        target: { kind: "session", id },
        body: { requestId, key },
      });
      const disposition = await dispatchPreparedOperation<{ state?: string; accepted?: true }>(
        connection,
        prepared,
        { control: lease },
      );
      if (disposition.status === "succeeded") {
        if (disposition.data.accepted) return setReceipt(`${key} queued. Delivery is unconfirmed.`);
        if (disposition.data.state !== "delivered") {
          return setError("Key delivery is uncertain. Check the screen first.");
        }
        setReceipt(`${key[0].toUpperCase()}${key.slice(1)} sent to terminal.`);
        onDelivered();
        return;
      }
      if (disposition.status === "failed" && (disposition.code === "control-busy" || disposition.code === "control-lost")) {
        control.refused();
        setError(`${disposition.message} The key was not sent.`);
        onDelivered();
        return;
      }
      setError(disposition.message);
    } catch (e) {
      if (e instanceof ControlRefusal) {
        control.refused();
        setError(`${e.message} The key was not sent.`);
        onDelivered();
      } else setError((e as Error).message);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return {
    busy,
    error,
    receipt,
    pending: draft.pending !== null,
    text: draft.text,
    setText: (value: string) => { writeDraft(draftKey, { ...readDraft(draftKey), text: value }); },
    dismissStatus: () => { setReceipt(""); setError(""); },
    clearPending: () => { const current = readDraft(draftKey); if (!inFlight.current) writeDraft(draftKey, { text: current.text, pending: null }); },
    send,
    sendKey,
  };
}
