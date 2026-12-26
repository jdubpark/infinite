import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionKey, type Connection, type Me } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { useClock } from "../../api/useClock";
import { Button } from "../../components/Button";
import { LiveStatus, TopBar } from "../../components/Glass";
import { age } from "../../status";
import { theme } from "../../theme";
import { runRequests } from "../../store/requests";
import { decisionLogAvailable } from "../permissions/model";
import { useRunRequest } from "../teams/useRunRequest";
import { t } from "../teams/parts";
import { answerGate, answerSend, createQueueState, decisionForPath, kindLabel, moveQueue, queueRequestKey, QUEUE_ME_POLL_MS, reconcileQueue, removeAnswered, SWAP_GUARD_MS, toggleChoice, type QueueDecision } from "./model";
import { QueueChoices } from "./QueueChoices";
import { QueueSessionAnswer } from "./QueueSessionAnswer";
import { useDecisionQueue } from "./useDecisionQueue";


export function DecisionQueueScreen({ connection, requested }: { connection: Connection; requested?: string }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const feed = useDecisionQueue(connection);
  const [denied, setDenied] = useState<Me>();
  const access = usePoll(async () => ({
    afterDenial: denied,
    user: await api<Me>(connection, "/me"),
  }), QUEUE_ME_POLL_MS, [connection, denied]);
  const me = access.data?.afterDenial === denied ? access.data?.user : denied;
  const [state, setState] = useState(() => createQueueState([], requested));
  const [sessionSending, setSessionSending] = useState(false);
  const known = useRef<string[]>([]);
  const [recorded, setRecorded] = useState("");
  const [armedKey, setArmedKey] = useState<string>();
  const scroll = useRef<ScrollView>(null);
  const now = useClock(QUEUE_ME_POLL_MS);
  const [seenDecisions, setSeenDecisions] = useState<QueueDecision[] | null>(null);
  if (feed.decisions !== seenDecisions) {
    setSeenDecisions(feed.decisions);
    if (feed.decisions) setState(previous => reconcileQueue(previous, feed.decisions ?? []));
  }
  const active = state.decisions.find(decision => decision.key === state.activeKey);
  const role = me?.role;
  const projects = me?.projects;

  useEffect(() => {
    if (!feed.decisions) return;
    const listed = new Set(feed.decisions.map(decision => decision.key));
    for (const key of known.current) if (!listed.has(key)) runRequests.clear(queueRequestKey(machine, key));
    known.current = [...listed];
  }, [feed.decisions, machine]);

  const { confirmAnswered, refresh } = feed;
  const activeKey = active && JSON.stringify([machine, active.key,
    active.kind === "session" ? active.prompt.hash : active.revision]);
  if (armedKey !== undefined && armedKey !== activeKey) setArmedKey(undefined);
  useEffect(() => {
    if (!activeKey) return;
    scroll.current?.scrollTo({ y: 0, animated: false });
    const timer = setTimeout(() => setArmedKey(activeKey), SWAP_GUARD_MS);
    return () => clearTimeout(timer);
  }, [activeKey]);
  const settle = useCallback((key: string) => {
    setRecorded("Answer recorded.");
    setTimeout(() => setRecorded(""), 5000);
    confirmAnswered(key);
    setState(previous => removeAnswered(previous, key));
    refresh();
  }, [confirmAnswered, refresh]);
  const run = useRunRequest<{ id: string; revision: number }>(connection, queueRequestKey(machine, active?.key ?? ""), {
    accepted: (_result, request) => {
      const answered = decisionForPath(state.decisions, request.path);
      if (answered) settle(answered.key);
    },
    refused: feed.refresh,
  });

  const promptAnswers = me?.capabilities?.answer !== false;
  const gate = active && me ? answerGate({ decision: active, role, promptAnswers, online: feed.online && access.online }) : undefined;
  const canAnswer = gate?.kind === "answer" && armedKey === activeKey;
  const navigationLocked = run.busy || sessionSending;
  const index = active ? state.decisions.findIndex(decision => decision.key === active.key) : -1;
  const waited = active && now ? age(active.since, now).replace(/^now$/, "under a minute") : "";
  const back = () => { if (router.canGoBack()) router.back(); else router.replace({ pathname: "/", params: { machine } }); };
  const openSession = (id: string) => router.push({ pathname: "/session/[id]", params: { id, machine } });
  const projectName = (id?: string) => id ? projects?.find(project => project.id === id)?.name ?? id : "";
  const sendText = (decision: Exclude<QueueDecision, { kind: "session" }>, text: string) => {
    const send = answerSend(decision, text);
    if (decision.key === active?.key && canAnswer && send) run.send(send.path, send.label, send.revision, send.fields);
  };

  const source = active && [projectName(active.origin.projectId), active.origin.team?.title].filter(Boolean).join(" · ");
  return <View style={s.fill}>
    <TopBar backLabel="Home" onBack={back} right={<LiveStatus online={feed.online} loading={feed.loading} seen={feed.seen} stale={feed.stale} />} />
    {feed.stale && feed.decisions ? <Text style={t.banner}>Offline · answers stay off until the queue refreshes.</Text> : null}
    <ScrollView ref={scroll} style={s.fill} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={feed.refreshing} onRefresh={feed.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <Text style={s.title} accessibilityRole="header">Decisions</Text>
      {recorded ? <Text style={t.note} accessibilityRole="alert" accessibilityLiveRegion="polite">{recorded}</Text> : null}
      {feed.unavailable ? <Text style={t.body} accessibilityRole="alert">Update the host to use the decision queue.</Text>
        : !feed.decisions ? <Text style={t.note} accessibilityRole="alert">{feed.loading ? "Reading decisions…" : "Could not load decisions. Pull down to retry."}</Text>
        : state.openingKey ? <>
          <Text style={t.body} accessibilityRole="alert">This request is no longer in the queue.</Text>
          {state.decisions.length ? <Button title="Review remaining decisions" onPress={() => setState(createQueueState(state.decisions))} /> : null}
        </>
        : !active ? <Text style={s.empty}>No pending decisions.</Text>
        : <>
          <Text style={s.count} accessibilityLiveRegion="polite">{index + 1} of {state.decisions.length}{waited ? ` · waiting ${waited}` : ""}</Text>
          <View style={s.card}>
            <Text style={s.kind}>{kindLabel(active)}</Text>
            <Text style={s.origin} numberOfLines={2}>{active.origin.title}</Text>
            {source ? <Text style={t.note}>{source}</Text> : null}
            {active.kind === "team" && active.held ? <Text style={t.warning}>Team halted. Your answer is saved until work resumes.</Text> : null}
            {gate?.kind === "blocked" ? <Text style={t.warning} accessibilityRole="alert">{gate.note}</Text> : null}
            {active.kind === "session" ? <>
              {active.reviewReason ? <Text style={t.note}>{active.reviewReason}</Text> : null}
              <QueueSessionAnswer key={activeKey} connection={connection} decision={active} me={me} online={canAnswer}
                onAccessChanged={setDenied} onClosed={() => settle(active.key)} onSending={setSessionSending}
                onOpenSession={() => openSession(active.origin.id)} />
              <Button compact secondary glyph="terminal" title="Open session" onPress={() => openSession(active.origin.id)} />
              {active.prompt.kind === "permission" && me && decisionLogAvailable(me)
                ? <Button compact secondary glyph="shield" title="Permission agent status" disabled={navigationLocked}
                  onPress={() => router.push({ pathname: "/permissions", params: { machine } })} />
                : null}
            </> : <>
              <QueueChoices key={active.key} record={active.decision} selected={state.selected} enabled={canAnswer && !run.busy && !run.pending}
                onToggle={value => setState(previous => toggleChoice(previous, value))} onAnswer={text => sendText(active, text)} />
              {run.pending ? <View style={s.unconfirmed}>
                <Text style={t.warning}>Unconfirmed answer: {String(run.pending.fields.text ?? "").slice(0, 140)}</Text>
                <Button compact title="Retry the same answer" disabled={!canAnswer || run.busy} onPress={run.retry} />
              </View> : null}
              {run.message ? <View style={s.unconfirmed}>
                <Text style={run.recorded ? t.note : t.warning} accessibilityRole="alert">{run.message}</Text>
                <Button compact secondary title="Dismiss" onPress={run.dismissMessage} />
              </View> : null}
            </>}
          </View>
          {state.activeLeft ? <Text style={t.note} accessibilityRole="alert">The previous request left the queue.</Text> : null}
          {state.decisions.length > 1 ? <View style={s.nav}>
            <View style={s.navButton}><Button secondary glyph="back" title="Previous" disabled={index <= 0 || navigationLocked} onPress={() => setState(previous => moveQueue(previous, -1))} /></View>
            <View style={s.navButton}><Button secondary title="Skip" disabled={index >= state.decisions.length - 1 || navigationLocked} onPress={() => setState(previous => moveQueue(previous, 1))} /></View>
          </View> : null}
        </>}
    </ScrollView>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.block, gap: theme.space.compact },
  title: { ...theme.type.screen, fontWeight: "700", color: theme.colors.ink, marginTop: theme.space.tight },
  empty: { paddingVertical: theme.space.block, ...theme.type.compact, color: theme.colors.mutedInk, textAlign: "center" },
  count: { ...theme.type.label, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"], marginTop: theme.space.iconGap },
  card: { gap: theme.space.compact, paddingVertical: theme.space.inset, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  kind: { ...theme.type.caption, fontWeight: "700", color: theme.colors.warningInk },
  origin: { ...theme.type.heading, fontWeight: "600", color: theme.colors.ink },
  unconfirmed: { gap: theme.space.compact },
  nav: { flexDirection: "row", gap: theme.space.compact },
  navButton: { flex: 1 },
});
