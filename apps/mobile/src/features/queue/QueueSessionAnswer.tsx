import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useIsFocused } from "expo-router";
import { StyleSheet, Text, View } from "react-native";
import { api, type Connection, type Me, type SessionDetail } from "../../api/client";
import { inForeground, onForegroundChange } from "../../api/foreground";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { DecisionCard } from "../../components/DecisionCard";
import { FloatingNotice } from "../../components/FloatingNotice";
import { useAnswer } from "../session/useAnswer";
import { useControlSync, useSessionControl } from "../session/useSessionControl";
import { t } from "../teams/parts";
import { controlStep, ownerPrompt, QUEUE_SESSION_POLL_MS, type QueueDecision } from "./model";
import { permissionChoices, samePermission } from "./permissionChoices";

type SessionQueueDecision = Extract<QueueDecision, { kind: "session" }>;

export function QueueSessionAnswer({ connection, decision, permitted, online, onClosed, onSending, onOpenSession }: {
  connection: Connection; decision: SessionQueueDecision; permitted: boolean; online: boolean;
  onClosed: () => void; onSending: (sending: boolean) => void; onOpenSession: () => void;
}) {
  const id = decision.origin.id;
  const focused = useIsFocused();
  const [checking, setChecking] = useState(false);
  const [warning, setWarning] = useState("");
  const inFlight = useRef(false);
  const generation = useRef(0);
  const control = useSessionControl(connection, id);
  const poll = usePoll(async () => {
    const revision = control.generation();
    const session = await api<SessionDetail>(connection, `/sessions/${id}`);
    return { session, revision };
  }, QUEUE_SESSION_POLL_MS, [connection, id]);
  useControlSync(control, poll.data, poll.stale);
  const session = poll.data?.session ?? null;
  const requiresControl = session?.capabilities?.inputControl === 1 && !session.managedBy;
  const answering = useAnswer(connection, id, decision.prompt, undefined, control, requiresControl);
  const running = session?.status === "running";
  const sending = checking || answering.status.kind === "sending";
  const sent = answering.status.kind === "sent";
  const { lease, forget } = control;
  const closed = useRef(false);
  const handlers = useRef({ onClosed, onSending });
  useEffect(() => { handlers.current = { onClosed, onSending }; });
  const unconfirmed = answering.status.kind === "error" && answering.status.retry;
  useEffect(() => { handlers.current.onSending(sending || unconfirmed); }, [sending, unconfirmed]);
  useEffect(() => () => handlers.current.onSending(false), []);
  useEffect(() => {
    if (!sent || closed.current) return;
    closed.current = true;
    if (lease) forget(true);
    handlers.current.onClosed();
  }, [sent, lease, forget]);

  const step = controlStep({ requiresControl, hasLease: Boolean(control.lease), holderLabel: control.holder?.label });
  const choices = permissionChoices(decision.prompt);
  const live = session?.attention.state === "needs-you" ? session.attention.prompt : undefined;
  const current = choices ? samePermission(decision.prompt, live) : live?.id === decision.prompt.id &&
    live.hash === decision.prompt.hash && ownerPrompt(live) === ownerPrompt(decision.prompt);
  const available = permitted && online && focused && poll.online && running && current && !answering.forbidden;
  const pendingOption = answering.status.kind === "error" ? answering.status.option : undefined;
  const canClaim = choices !== undefined && step.kind === "take" && !step.takeover &&
    (!unconfirmed || pendingOption === choices.approve || pendingOption === choices.reject);
  const enabled = available && !control.busy && !sending && !sent && (step.kind !== "take" || canClaim);

  useLayoutEffect(() => {
    const invalidate = () => { generation.current++; };
    const unsubscribe = onForegroundChange(invalidate);
    return () => { invalidate(); unsubscribe(); };
  }, [connection, decision.key, decision.prompt.hash, available]);

  async function submit(option?: number, text?: string, retry = false) {
    if (!enabled || !inForeground() || inFlight.current || (unconfirmed && !retry)) return;
    const selected = retry ? pendingOption : option;
    if (canClaim && (selected !== choices.approve && selected !== choices.reject)) return;
    const attempt = generation.current;
    inFlight.current = true;
    setWarning("");
    let acquired: string | undefined;
    try {
      if (canClaim) {
        setChecking(true);
        acquired = await control.claim(false);
        if (!acquired || generation.current !== attempt) return;
      }
      if (choices) {
        setChecking(true);
        const [fresh, me] = await Promise.all([
          api<SessionDetail>(connection, `/sessions/${id}`),
          api<Me>(connection, "/me"),
        ]);
        if (generation.current !== attempt || !inForeground()) return;
        const held = acquired ?? control.leaseId();
        if (me.role !== "owner" || me.capabilities?.answer === false) {
          setWarning("Only an owner with permission to answer can send this choice.");
          return;
        }
        if (fresh.status !== "running" || fresh.id !== id ||
            (requiresControl && (!held || fresh.control?.id !== held || control.leaseId() !== held)) ||
            (fresh.capabilities?.inputControl === 1 && !fresh.managedBy) !== requiresControl ||
            fresh.attention.state !== "needs-you" ||
            !samePermission(decision.prompt, fresh.attention.prompt)) {
          setWarning("The request or control changed. No answer was sent.");
          return;
        }
        setChecking(false);
      }
      if (retry) await answering.retry();
      else await answering.answer(option, text);
    } catch {
      setWarning("Could not check the session. No answer was sent.");
    } finally {
      if (acquired && control.leaseId() === acquired) forget(true);
      if (choices) setChecking(false);
      if (generation.current === attempt) void poll.refresh();
      inFlight.current = false;
    }
  }

  const gate = !session ? (poll.loading ? "Checking the session…" : "The session could not be read. Answers stay off until it can.")
    : !running ? "The session is not running."
    : !current ? "The prompt changed. Waiting for the current request."
    : !poll.online ? "Waiting for the session to reconnect."
    : checking ? "Checking the current request…"
    : canClaim ? "Your choice takes control for this answer only." : undefined;
  return <View style={s.wrap}>
    {warning ? <Text accessibilityRole="alert" style={t.warning}>{warning}</Text> : null}
    {control.message && !control.lease ? <Text style={t.note}>{control.message}</Text> : null}
    {permitted && running && step.kind === "take" && !canClaim ? <View style={s.control}>
      <Text style={t.note}>{step.takeover ? `${control.holder?.label} has control of this session.` : "Answering needs control of this session. You hold it until the answer is sent."}</Text>
      <Button compact title={step.takeover ? "Take over" : "Take control"} disabled={!available || control.busy || sending} onPress={() => void control.claim(step.takeover)} />
    </View> : null}
    <DecisionCard key={decision.prompt.id} prompt={decision.prompt} backend={session?.backend} status={answering.status}
      queue choices={choices} canAnswerAlternatives={step.kind !== "take"}
      onClaimAlternatives={canClaim ? () => void control.claim(false) : undefined}
      canAnswer={enabled} readOnly={!permitted || answering.forbidden}
      gate={gate} onAnswer={(option, text) => void submit(option, text)} onRetry={() => void submit(undefined, undefined, true)} onOpenTerminal={onOpenSession} />
    <FloatingNotice position="bottom" offset={0} message={answering.notice} accessibilityRole="alert" onDismiss={answering.dismissNotice} />
  </View>;
}

const s = StyleSheet.create({ wrap: { gap: 8, position: "relative" }, control: { gap: 8 } });
