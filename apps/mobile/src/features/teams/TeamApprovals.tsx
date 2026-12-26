import { StyleSheet, Text, View } from "react-native";
import { api, type Connection, type Me, type SessionDetail } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Avatar } from "../../components/Avatar";
import { DecisionCard } from "../../components/DecisionCard";
import { FloatingNotice } from "../../components/FloatingNotice";
import { theme } from "../../theme";
import { ownerPrompt } from "../queue/model";
import { useAnswer } from "../session/useAnswer";
import { useControlSync, useSessionControl } from "../session/useSessionControl";
import { ROLE_NAMES, type PermissionDecision, type TeamMember } from "./model";
import { t } from "./parts";

export function AgentApproval({ connection, member, agent, provider, decision, me, onOpenSession }: {
  connection: Connection; member: TeamMember; agent: string; provider?: string; decision?: PermissionDecision; me: Me | null; onOpenSession: () => void;
}) {
  const id = member.sessionId;
  const control = useSessionControl(connection, id);
  const poll = usePoll(async () => {
    const revision = control.generation();
    const session = await api<SessionDetail>(connection, `/sessions/${id}`);
    return { session, revision, receivedAt: Date.now() };
  }, 2000, [connection, id]);
  useControlSync(control, poll.data, poll.stale);
  const session = poll.data?.session ?? null;
  const requiresControl = session?.capabilities?.inputControl === 1 && !session.managedBy;
  const prompt = session?.attention.state === "needs-you" ? session.attention.prompt : undefined;
  const ownerOnly = me?.role === "controller" && prompt && ownerPrompt(prompt);
  const permitted = me !== null && me.role !== "viewer" && me.capabilities?.answer !== false;
  const running = session?.status === "running";
  const available = permitted && poll.online && running && !ownerOnly;
  const answering = useAnswer(connection, id, prompt, control, {
    available, requiresControl, claim: true, refresh: poll.refresh,
  });

  return <View style={s.wrap}>
    <View style={s.head}>
      <Avatar label={agent} provider={provider} size={theme.size.avatarSmall} state="attention" />
      <Text style={s.who} numberOfLines={1}>{ROLE_NAMES[member.role]}</Text>
    </View>
    {decision?.status === "escalated" || decision?.status === "stale" || decision?.status === "uncertain"
      ? <Text style={s.reason} numberOfLines={3}>{decision.status === "escalated" ? "Escalated" : decision.status === "stale" ? "Coordinator's decision went stale" : "Coordinator unsure it landed"}{decision.reason ? `: ${decision.reason}` : ""}</Text> : null}
    {control.message && !control.lease ? <Text style={t.note}>{control.message}</Text> : null}
    {prompt ? <DecisionCard key={prompt.id} prompt={prompt} backend={session?.backend} status={answering.status}
      canAnswer={available && !answering.forbidden && !control.busy && !answering.checking}
      readOnly={answering.forbidden || (!permitted && me !== null)} gate={ownerOnly ? "Only the owner can answer this request." : undefined}
      onAnswer={answering.answer} onRetry={answering.retry} onOpenTerminal={onOpenSession} />
      : <Text style={t.note}>{poll.loading ? "Loading…" : "No longer open."}</Text>}
    <FloatingNotice position="bottom" offset={0} message={answering.notice} accessibilityRole="alert" onDismiss={answering.dismissNotice} />
  </View>;
}

const s = StyleSheet.create({
  wrap: { gap: theme.space.compact, position: "relative" },
  head: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  who: { flex: 1, ...theme.type.caption, fontWeight: "700", color: theme.colors.warningInk },
  reason: { ...theme.type.label, color: theme.colors.warningInk },
});
