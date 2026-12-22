import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useIsFocused } from "expo-router";
import { Alert, StyleSheet, Text, View } from "react-native";
import type { Prompt } from "@infinite/attention";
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
import { answerConfirmation, permissionChoices, promptKey, samePrompt } from "./permissionChoices";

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
  const seen = useRef<Prompt | undefined>(undefined);
  const answered = useRef<Prompt | undefined>(undefined);
  const [seenChange, setSeenChange] = useState(false);
  const observe = (read: SessionDetail) => {
    seen.current = read.attention.state === "needs-you" ? read.attention.prompt : undefined;
    if (answered.current && !samePrompt(answered.current, seen.current)) setSeenChange(true);
    return read;
  };
  const poll = usePoll(async () => {
    const revision = control.generation();
    const session = observe(await api<SessionDetail>(connection, `/sessions/${id}`));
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
  const [sentFor, setSentFor] = useState<Prompt>();
  const handlers = useRef({ onClosed, onSending });
  useEffect(() => { handlers.current = { onClosed, onSending }; });
  const unconfirmed = answering.status.kind === "error" && answering.status.retry;
  const stale = unconfirmed && sentFor !== undefined && (seenChange || !samePrompt(sentFor, decision.prompt));
  useEffect(() => { handlers.current.onSending(!stale && (sending || unconfirmed)); }, [sending, unconfirmed, stale]);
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
  const current = samePrompt(decision.prompt, live);
  const available = permitted && online && focused && poll.online && running && current && !answering.forbidden;
  const canClaim = step.kind === "take" && !step.takeover;
  const enabled = available && !control.busy && !sending && !sent && !stale && (step.kind !== "take" || canClaim);

  const shown = promptKey(decision.prompt);
  useLayoutEffect(() => {
    const invalidate = () => { generation.current++; };
    const unsubscribe = onForegroundChange(invalidate);
    return () => { invalidate(); unsubscribe(); };
  }, [connection, decision.key, shown, available, stale]);

  async function submit(option?: number, text?: string, retry = false): Promise<void> {
    const asked = retry ? sentFor : decision.prompt;
    if (!asked || !enabled || !inForeground() || inFlight.current || (unconfirmed && !retry)) return;
    const attempt = generation.current;
    inFlight.current = true;
    setWarning("");
    setChecking(true);
    let acquired: string | undefined;
    try {
      if (canClaim) {
        acquired = await control.claim(false);
        if (!acquired || generation.current !== attempt) return;
      }
      const [fresh, me] = await Promise.all([
        api<SessionDetail>(connection, `/sessions/${id}`).then(observe),
        api<Me>(connection, "/me"),
      ]);
      if (generation.current !== attempt || !inForeground()) return;
      const held = acquired ?? control.leaseId();
      if (me.capabilities?.answer === false || (me.role !== "owner" && (me.role !== "controller" || ownerPrompt(asked)))) {
        setWarning("Your access changed. No answer was sent.");
        return;
      }
      if (fresh.status !== "running" || fresh.id !== id ||
          (requiresControl && (!held || fresh.control?.id !== held || control.leaseId() !== held)) ||
          (fresh.capabilities?.inputControl === 1 && !fresh.managedBy) !== requiresControl ||
          fresh.attention.state !== "needs-you" || !samePrompt(asked, fresh.attention.prompt) ||
          !samePrompt(asked, seen.current) || !samePrompt(asked, confirmed.current?.prompt)) {
        setWarning("The request or control changed. No answer was sent.");
        return;
      }
      setChecking(false);
      if (retry) await answering.retry();
      else {
        answered.current = asked;
        setSentFor(asked);
        setSeenChange(false);
        await answering.answer(option, text);
      }
    } catch {
      setWarning("Could not check the session. No answer was sent.");
    } finally {
      if (acquired && control.leaseId() === acquired) forget(true);
      setChecking(false);
      if (generation.current === attempt) void poll.refresh();
      inFlight.current = false;
    }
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

  const gate = !session ? (poll.loading ? "Checking the session…" : "The session could not be read. Answers stay off until it can.")
    : !running ? "The session is not running."
    : !current ? "The prompt changed. Waiting for the current request."
    : !poll.online ? "Waiting for the session to reconnect."
    : checking ? "Checking the current request…"
    : canClaim ? "Your choice takes control for this answer only." : undefined;
  return <View style={s.wrap}>
    {warning ? <Text accessibilityRole="alert" style={t.warning}>{warning}</Text> : null}
    {control.message && !control.lease ? <Text style={t.note}>{control.message}</Text> : null}
    {permitted && running && step.kind === "take" && step.takeover ? <View style={s.control}>
      <Text style={t.note}>{control.holder?.label} has control of this session.</Text>
      <Button compact title="Take over" disabled={!available || control.busy || sending} onPress={() => void control.claim(true)} />
    </View> : null}
    <DecisionCard key={decision.prompt.id} prompt={decision.prompt} backend={session?.backend}
      status={stale ? { kind: "error", message: "The request changed after your answer. Open the session to check whether it arrived.", retry: false } : answering.status}
      queue choices={choices} canAnswer={enabled} readOnly={!permitted || answering.forbidden}
      gate={gate} onAnswer={choose} onRetry={() => void submit(undefined, undefined, true)} onOpenTerminal={onOpenSession} />
    <FloatingNotice position="bottom" offset={0} message={answering.notice} accessibilityRole="alert" onDismiss={answering.dismissNotice} />
  </View>;
}

const s = StyleSheet.create({ wrap: { gap: 8, position: "relative" }, control: { gap: 8 } });
