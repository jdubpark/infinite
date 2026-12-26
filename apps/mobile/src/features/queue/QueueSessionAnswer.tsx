import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useIsFocused } from "expo-router";
import { Alert, StyleSheet, Text, View } from "react-native";
import type { Prompt } from "@infinite/attention";
import { api, type Connection, type Me, type SessionDetail } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { RequestSummary } from "../../components/RequestSummary";
import { Button } from "../../components/Button";
import { DecisionCard } from "../../components/DecisionCard";
import { FloatingNotice } from "../../components/FloatingNotice";
import { theme } from "../../theme";
import { useAnswer } from "../session/useAnswer";
import { useControlSync, useSessionControl } from "../session/useSessionControl";
import { t } from "../teams/parts";
import { controlStep, ownerPrompt, QUEUE_SESSION_POLL_MS, type QueueDecision } from "./model";
import { answerConfirmation, permissionChoices, samePrompt } from "./permissionChoices";

type SessionQueueDecision = Extract<QueueDecision, { kind: "session" }>;

export function QueueSessionAnswer({ connection, decision, me, online, onAccessChanged, onClosed, onSending, onOpenSession }: {
  connection: Connection; decision: SessionQueueDecision; me: Pick<Me, "role" | "capabilities"> | undefined; online: boolean;
  onAccessChanged?: (me: Me) => void; onClosed: () => void; onSending: (sending: boolean) => void; onOpenSession: () => void;
}) {
  const id = decision.origin.id;
  const summaryOnly = Boolean(decision.terminalOnly || (me?.role === "controller" && ownerPrompt(decision.prompt)));
  const permitted = !!me && me.role !== "viewer" && me.capabilities?.answer !== false && !summaryOnly;
  const focused = useIsFocused();
  const [warning, setWarning] = useState("");
  const control = useSessionControl(connection, id);
  const poll = usePoll(async () => {
    if (summaryOnly) return null;
    const revision = control.generation();
    const session = await api<SessionDetail>(connection, `/sessions/${id}`);
    return { session, revision };
  }, QUEUE_SESSION_POLL_MS, [connection, id, summaryOnly]);
  useControlSync(control, poll.data, poll.stale);
  const session = poll.data?.session ?? null;
  const requiresControl = session?.capabilities?.inputControl === 1 && !session.managedBy;
  const running = session?.status === "running";
  const live = session?.attention.state === "needs-you" ? session.attention.prompt : undefined;
  const current = samePrompt(decision.prompt, live);
  const available = permitted && online && focused && poll.online && running && current;
  const step = controlStep({ requiresControl, hasLease: Boolean(control.lease), holderLabel: control.holder?.label });
  const canClaim = step.kind === "take" && !step.takeover;
  const answering = useAnswer(connection, id, decision.prompt, control, {
    available, requiresControl, claim: canClaim, refresh: poll.refresh, onAccessChanged,
  });
  const sending = answering.checking || answering.status.kind === "sending";
  const sent = answering.status.kind === "sent";
  const { lease, forget } = control;
  const closed = useRef(false);
  const handlers = useRef({ onClosed, onSending });
  useEffect(() => { handlers.current = { onClosed, onSending }; });
  const unconfirmed = answering.status.kind === "error" && answering.status.retry;
  const stale = answering.status.kind === "stale" || (unconfirmed && session !== null && !current);
  useEffect(() => { handlers.current.onSending(permitted && !stale && (sending || unconfirmed)); }, [permitted, sending, unconfirmed, stale]);
  useEffect(() => () => handlers.current.onSending(false), []);
  useEffect(() => {
    if (!sent || closed.current) return;
    closed.current = true;
    if (lease) forget(true);
    handlers.current.onClosed();
  }, [sent, lease, forget]);

  const choices = permissionChoices(decision.prompt);
  const enabled = available && !answering.forbidden && !control.busy && !sending && !sent && !stale && (step.kind !== "take" || canClaim);

  function submit(option?: number, text?: string) {
    if (!enabled || unconfirmed) return;
    setWarning("");
    void answering.answer(option, text);
  }

  const confirmed = useRef<{ prompt: Prompt; submit: typeof submit } | undefined>(undefined);
  useLayoutEffect(() => {
    confirmed.current = { prompt: decision.prompt, submit };
    return () => { confirmed.current = undefined; };
  });

  function choose(option?: number, text?: string) {
    const asked = decision.prompt;
    const confirm = enabled ? answerConfirmation(asked, option, text) : undefined;
    if (!confirm) return void submit(option, text);
    Alert.alert(confirm.title, confirm.message, [
      { text: "Cancel", style: "cancel" },
      { text: confirm.action, onPress: () => {
        const now = confirmed.current;
        if (!now) return;
        if (samePrompt(asked, now.prompt)) void now.submit(option, text);
        else setWarning("The request changed while you confirmed. No answer was sent.");
      } },
    ]);
  }

  if (summaryOnly) return <>
    <RequestSummary prompt={decision.prompt} titleStyle={s.question} detailStyle={t.mono} />
    {unconfirmed ? <Text accessibilityRole="alert" style={t.warning}>Your earlier answer is still unconfirmed.</Text> : null}
  </>;

  const gate = !session ? (poll.loading ? "Checking the session…" : "The session could not be read. Answers stay off until it can.")
    : !running ? "The session is not running."
    : !current ? "The prompt changed. Waiting for the current request."
    : !poll.online ? "Waiting for the session to reconnect."
    : answering.checking ? "Checking the current request…"
    : canClaim ? "Your choice takes control for this answer only." : undefined;
  return <View style={s.wrap}>
    {warning ? <Text accessibilityRole="alert" style={t.warning}>{warning}</Text> : null}
    {control.message && !control.lease ? <Text style={t.note}>{control.message}</Text> : null}
    {permitted && running && step.kind === "take" && step.takeover ? <View style={s.control}>
      <Text style={t.note}>{control.holder?.label} has control of this session.</Text>
      <Button compact title="Take over" disabled={!available || answering.forbidden || control.busy || sending} onPress={() => void control.claim(true)} />
    </View> : null}
    <DecisionCard key={decision.prompt.id} prompt={decision.prompt} backend={session?.backend}
      status={stale ? { kind: "stale" } : answering.status}
      queue choices={choices} canAnswer={enabled} readOnly={!permitted || answering.forbidden}
      gate={gate} onAnswer={choose} onRetry={answering.retry} onOpenTerminal={onOpenSession} />
    <FloatingNotice position="bottom" offset={0} message={answering.notice} accessibilityRole="alert" onDismiss={answering.dismissNotice} />
  </View>;
}

const s = StyleSheet.create({
  wrap: { gap: theme.space.compact, position: "relative" },
  control: { gap: theme.space.compact },
  question: { ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
});
