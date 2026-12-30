import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert } from "react-native";
import { useIsFocused } from "expo-router";
import * as Crypto from "expo-crypto";
import { terminalOnlyPrompt, type Prompt } from "@infinite/attention";
import {
  api,
  ApiError,
  ControlRefusal,
  type AnswerReceipt,
  type Connection,
  type Me,
  type SessionDetail,
} from "../../api/client";
import { isConnectionAlarmed, observeMeAudit } from "../../api/witness";
import { inForeground, onForegroundChange } from "../../api/foreground";
import type { DecisionStatus } from "../../components/DecisionCard";
import { ownerPrompt } from "../queue/model";
import { samePrompt } from "../queue/permissionChoices";
import type { SessionControlHandle } from "./useSessionControl";

type AnswerBody = {
  requestId: string;
  promptId: number;
  revision?: string;
  option?: number;
  text?: string;
};

const REFUSALS = new Set([
  "prompt-changed",
  "unsupported",
  "invalid-option",
  "text-not-accepted",
]);

const NOTICE_TEXT = {
  changed:
    "This prompt changed before the answer landed. Nothing was selected.",
  reloaded: "This prompt changed. Reloaded.",
  terminal: "This prompt must be answered in the terminal.",
  "control-busy":
    "Another device controls this session. Nothing was selected. Take over to answer here.",
  "control-lost":
    "This phone's control ended. Nothing was selected. Take control again to answer.",
} as const;
const TERMINAL_ONLY = new Set(["unsupported", "text-not-accepted"]);
const NOTICE_MS = 30_000;

type Notice = { kind: keyof typeof NOTICE_TEXT; promptId: number };
type PendingAnswer = { body: AnswerBody; prompt: Prompt };
type CardState = { promptId?: number; status: DecisionStatus; pending?: PendingAnswer };
const IDLE: CardState = { status: { kind: "idle" } };

function unconfirmed(pending: PendingAnswer, reason: string): CardState {
  const message = `${reason} The earlier answer is still unconfirmed.`;
  return {
    promptId: pending.body.promptId,
    pending,
    status: { kind: "error", retry: true, option: pending.body.option, message },
  };
}

export function useAnswer(
  connection: Connection,
  id: string,
  prompt: Prompt | undefined,
  control: SessionControlHandle,
  { available, requiresControl, claim, refresh, onAccessChanged }: {
    available: boolean;
    requiresControl: boolean;
    claim: boolean;
    refresh: () => void;
    onAccessChanged?: (me: Me) => void;
  },
) {
  const [card, setCard] = useState<CardState>(IDLE);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [checking, setChecking] = useState(false);
  const focused = useIsFocused();
  const generation = useRef(0);
  const shown = useRef(prompt);
  const inFlight = useRef(false);

  const promptId = prompt?.id;
  const pending = prompt && card.promptId === promptId ? card.pending : undefined;
  const [shownPromptId, setShownPromptId] = useState(promptId);
  if (pending && !samePrompt(pending.prompt, prompt)) setCard({ promptId, status: { kind: "stale" } });
  if (promptId !== shownPromptId) {
    setShownPromptId(promptId);
    if (promptId !== undefined && promptId !== card.promptId) setCard(IDLE);
  }

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  useLayoutEffect(() => {
    if (shown.current && !samePrompt(shown.current, prompt)) generation.current++;
    shown.current = prompt;
  }, [prompt]);

  useLayoutEffect(() => {
    const invalidate = () => { generation.current++; };
    const unsubscribe = onForegroundChange(invalidate);
    return () => { invalidate(); unsubscribe(); };
  }, [connection, id, available, focused, requiresControl, pending]);

  async function deliver(request: PendingAnswer, retrying: boolean, lease: string | undefined) {
    const { body } = request;
    setNotice(null);
    setCard({ promptId: body.promptId, status: { kind: "sending" } });
    try {
      const receipt = await api<AnswerReceipt>(
        connection,
        `/sessions/${id}/answer`,
        { body, control: lease },
      );
      if (receipt.state !== "delivered")
        throw new ApiError(
          "Delivery is uncertain. Check the terminal before answering again.",
          0,
        );
      if (receipt.result === "closed")
        setCard({ promptId: body.promptId, status: { kind: "sent" } });
      else if (receipt.result === "changed") {
        setCard(IDLE);
        setNotice({ kind: "changed", promptId: body.promptId });
      } else
        setCard({ promptId: body.promptId, status: { kind: "still-open" } });
    } catch (error) {
      if (error instanceof ControlRefusal) {
        control.refused();
        if (retrying) setCard(unconfirmed(request, error.message));
        else {
          setCard(IDLE);
          setNotice({ kind: error.code, promptId: body.promptId });
        }
      } else if (
        error instanceof ApiError &&
        error.status === 409 &&
        error.attention &&
        error.code !== undefined &&
        REFUSALS.has(error.code)
      ) {
        setCard(IDLE);
        setNotice({
          kind: TERMINAL_ONLY.has(error.code) ? "terminal" : "reloaded",
          promptId: body.promptId,
        });
      } else if (retrying && error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        setCard(unconfirmed(request, "Your access changed."));
      } else if (error instanceof ApiError && error.status === 403) {
        setForbidden(true);
        setCard(IDLE);
      } else {
        const retry =
          !(error instanceof ApiError) ||
          error.status === 0 ||
          error.status >= 500 ||
          error.status === 409;
        setCard({
          promptId: body.promptId,
          pending: retry ? request : undefined,
          status: {
            kind: "error",
            option: body.option,
            message:
              error instanceof ApiError
                ? error.status >= 500 ? `${error.message} Delivery is unconfirmed.` : error.message
                : "Could not reach the host. The answer may not have been delivered.",
            retry,
          },
        });
      }
    }
  }

  async function submit(request: PendingAnswer, retrying: boolean) {
    if (!available || !focused || !inForeground() || forbidden || inFlight.current) return;
    const attempt = generation.current;
    const current = () => generation.current === attempt && inForeground() && samePrompt(request.prompt, shown.current);
    const refuse = (reason: string) => setCard(retrying ? unconfirmed(request, reason) : {
      promptId, status: { kind: "error", retry: false, message: `${reason} No answer was sent.` },
    });
    inFlight.current = true;
    setChecking(true);
    let acquired: string | undefined;
    try {
      if (requiresControl && !control.leaseId()) {
        if (!claim) return;
        acquired = await control.claim(false);
        if (!acquired || !current()) return;
      }
      const held = requiresControl ? acquired ?? control.leaseId() : undefined;
      const [fresh, me] = await Promise.all([
        api<SessionDetail>(connection, `/sessions/${id}`), api<Me>(connection, "/me"),
      ]);
      if (me.audit) await observeMeAudit(connection, me.role, me.audit);
      if (!current()) return;
      const live = fresh.attention.state === "needs-you" ? fresh.attention.prompt : undefined;
      if (fresh.id !== id || fresh.status !== "running" || !live || !samePrompt(request.prompt, live) || terminalOnlyPrompt(live, fresh.backend)) {
        if (retrying) setCard({ promptId, status: { kind: "stale" } });
        else refuse("The request changed.");
        return;
      }
      if (me.capabilities?.answer === false || (me.role !== "owner" && (me.role !== "controller" || ownerPrompt(live)))) {
        onAccessChanged?.(me);
        return refuse("Your access changed.");
      }
      if ((fresh.capabilities?.inputControl === 1 && !fresh.managedBy) !== requiresControl ||
          (requiresControl && (!held || held !== fresh.control?.id || held !== control.leaseId()))) {
        return refuse("Control changed.");
      }
      if (isConnectionAlarmed(connection)) {
        const confirmed = await new Promise<boolean>(resolve => {
          Alert.alert(
            "Host audit alarm active",
            "This host failed an audit checkpoint check. Confirm that you still want to send this answer.",
            [
              { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
              { text: "Send answer", style: "destructive", onPress: () => resolve(true) },
            ],
            { cancelable: true, onDismiss: () => resolve(false) },
          );
        });
        if (!confirmed || !current()) return;
      }
      setChecking(false);
      await deliver(request, retrying, held);
    } catch {
      if (current()) refuse("Could not check the session.");
    } finally {
      if (acquired && control.leaseId() === acquired) control.forget(true);
      inFlight.current = false;
      setChecking(false);
      refresh();
    }
  }

  function answer(option?: number, text?: string) {
    if (!prompt || pending || card.status.kind === "stale") return;
    const body = {
      requestId: Crypto.randomUUID(),
      promptId: prompt.id,
      ...(prompt.revision !== undefined ? { revision: prompt.revision } : {}),
      ...(option !== undefined ? { option } : {}),
      ...(text ? { text } : {}),
    };
    const request = { prompt, body };
    return submit(request, false);
  }

  function retry() {
    if (pending) return submit(pending, true);
  }

  return {
    status:
      prompt && card.promptId === prompt.id ? card.status : IDLE.status,
    notice: notice ? NOTICE_TEXT[notice.kind] : "",
    dismissNotice: () => setNotice(null),
    forbidden,
    checking,
    answer,
    retry,
  };
}
