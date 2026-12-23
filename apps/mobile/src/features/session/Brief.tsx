import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import { PROVIDER_NAMES, deriveMoments } from "@infinite/attention";
import {
  api,
  connectionKey,
  type Connection,
  type Me,
  type SessionDetail,
} from "../../api/client";
import { useLive } from "../../api/useLive";
import { Button } from "../../components/Button";
import { useKeyboardPadding } from "../../components/keyboard";
import { Composer, ControlDock, type ComposerAccess } from "../../components/Composer";
import { DecisionCard } from "../../components/DecisionCard";
import { MomentRow } from "../../components/MomentRow";
import { FloatingNotice } from "../../components/FloatingNotice";
import { NowCard } from "../../components/NowCard";
import { Chip, GlassButton, LiveStatus, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { StatePill } from "../../components/StatePill";
import { theme } from "../../theme";
import { DictationNotice } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import { ROLE_NAMES } from "../teams/model";
import { ChoicePicker } from "../teams/parts";
import { MissionManagedLine } from "../board/MissionManagedLine";
import { HaltBanner } from "../halt/HaltBanner";
import { Context } from "./Context";
import { Conversation } from "./Conversation";
import { Files } from "./Files";
import { Lifecycle } from "./Lifecycle";
import { useAnswer } from "./useAnswer";
import { useControlSync, useSessionControl } from "./useSessionControl";
import { useSignals } from "./useSignals";
import { useSteering } from "./useSteering";

const views = ["chat", "activity", "files", "context", "details"] as const;
const viewNames = { chat: "Chat", activity: "Activity", files: "Files", context: "Context", details: "Details" };

export function Brief({
  connection,
  id,
}: {
  connection: Connection;
  id: string;
}) {
  const router = useRouter();
  const keyboardPadding = useKeyboardPadding();
  const body = useRef<ScrollView>(null);
  const [tab, setTab] = useState<typeof views[number]>("chat");
  const [conversationStale, setConversationStale] = useState(false);
  const [composerHeight, setComposerHeight] = useState(0);
  const control = useSessionControl(connection, id);
  const {
    data: poll,
    online,
    stale,
    seen,
    refresh,
  } = useLive(connection, {
    topics: [`session/${id}`],
    intervalMs: 1500,
    deps: [id],
    load: async () => {
      const revision = control.generation();
      const session = await api<SessionDetail>(connection, `/sessions/${id}`);
      return { session, revision, receivedAt: Date.now() };
    },
    select: (topic, payload) => topic === `session/${id}`
      ? { session: (payload as { state: SessionDetail }).state, revision: control.generation(), receivedAt: Date.now() }
      : undefined,
  });
  const session = poll?.session ?? null;
  useControlSync(control, poll, stale);
  const missionId = session?.managedBy?.missionId;
  const needsYou = session?.attention.state === "needs-you";
  const missionLocked = Boolean(missionId) && !needsYou;
  const { forget } = control;
  useEffect(() => {
    if (missionLocked) forget(true);
  }, [forget, missionLocked]);
  const [me, setMe] = useState<Me | null>(null);
  const needMe = me === null && online;
  useEffect(() => {
    if (!needMe) return;
    let active = true;
    api<Me>(connection, "/me").then(
      (value) => {
        if (active) setMe(value);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [connection, needMe, seen]);

  const { events: signals } = useSignals(connection, id);
  const moments = useMemo(() => deriveMoments(signals), [signals]);
  const requiresControl = !missionLocked && session?.capabilities?.inputControl === 1;
  const steering = useSteering(connection, id, refresh, control, {
    draftKey: `${connectionKey(connection)}/${id}/brief`,
    requiresControl,
    managed: missionLocked,
  });
  const prompt =
    session?.attention.state === "needs-you"
      ? session.attention.prompt
      : undefined;
  const answering = useAnswer(
    connection,
    id,
    prompt,
    refresh,
    control,
    requiresControl,
  );

  const running = session?.status === "running";
  const controlled = !requiresControl || control.lease !== null;
  const permitted =
    me !== null &&
    me.role !== "viewer" &&
    me.capabilities?.answer !== false &&
    !answering.forbidden;
  const readOnly = answering.forbidden || (me !== null && !permitted);
  const canAnswer = permitted && online && running && controlled;
  const canSteer =
    online && running && me !== null && me.role !== "viewer" && controlled && !missionLocked;
  const blocked = session?.attention.prompt
    ? "Answer the prompt above, or reply instead."
    : running && session?.attention.state === "unavailable"
      ? "This session predates the Brief. Use the terminal to type."
      : undefined;
  const canSend = canSteer && !session?.team && !blocked && !steering.busy && Boolean(steering.text.trim());
  const composerShown = me !== null && me.role !== "viewer" && running && !missionId && !session?.team;
  const fieldShown = composerShown && controlled;
  const dictation = useDictation({
    connection,
    value: steering.text,
    onChange: steering.setText,
    maxLength: 32000,
    disabled: !fieldShown || Boolean(blocked) || steering.busy || steering.pending,
  });
  function send() {
    if (!canSend) return;
    void steering.send();
  }
  const controlGate =
    online && running && !controlled
      ? control.holder
        ? `${control.holder.label} has control. Take over below to answer here.`
        : "Take control below to answer from this phone."
      : undefined;

  async function takeControl(takeover: boolean) {
    await control.claim(takeover);
    refresh();
  }
  const access: ComposerAccess | undefined = !requiresControl
    ? undefined
    : control.lease
      ? { kind: "held", onRelease: () => { control.forget(true); refresh(); } }
      : { kind: "take", holder: control.holder?.label, busy: control.busy, disabled: !online, onTake: () => void takeControl(Boolean(control.holder)) };
  function back() {
    if (router.canGoBack()) router.back();
    else router.replace({ pathname: "/(tabs)/sessions", params: { machine: connectionKey(connection) } });
  }
  function openTerminal() {
    router.push({ pathname: "/session/[id]/terminal", params: { id, machine: connectionKey(connection) } });
  }

  const toolsOn = (session?.execution?.location ?? session?.executionLocation) === "laptop" ? "your laptop" : me?.machine?.label || connection.label || "this machine";
  const execution = session?.execution;
  const tools = execution ? [
    `${online ? "" : "Last received: "}${execution.location === "cloud" ? "Cloud" : "Laptop"} ${execution.state === "online" ? "connected" : execution.state}`,
    execution.location === "cloud" ? "Cloud handoff complete" : execution.cloudReady ? "Ready for cloud handoff" : "Preparing cloud handoff",
    execution.checkpoint ? `Checkpoint ${Math.max(0, Math.floor(((poll?.receivedAt ?? 0) - Date.parse(execution.checkpoint.capturedAt)) / 1000))}s ago` : "",
    execution.reason ?? "",
    execution.reconciliation ? "Laptop edits are saved. You can reconcile them with the cloud copy." : "",
  ].filter(Boolean).join(" · ") : "";

  return (
    <View style={[s.fill, s.overlayRoot, { paddingBottom: keyboardPadding }]}>
      <TopBar backLabel="Sessions" onBack={back} title={session ? (
        <ChoicePicker title="Session view" values={views} selected={tab} inlineLabel={viewNames[tab]}
          onSelect={next => {
            if (next === tab) return;
            setTab(next);
            body.current?.scrollTo({ y: 0, animated: false });
          }}
          label={value => value === "activity" ? `Activity (${moments.length})`
            : value === "details" && me?.role === "owner" && !session.team && !missionId ? "Details and session actions" : viewNames[value]} />
      ) : undefined} right={<>
        <LiveStatus online={online} seen={seen} stale={stale} />
        <GlassButton glyph="terminal" label="Open terminal" onPress={openTerminal} />
      </>} />
      <FloatingNotice position="top" offset={58}
        message={stale ? session ? "Offline · last received view. Input is paused." : "Can't reach this machine." : tab === "chat" && conversationStale ? "Conversation may be stale." : null}
        actions={stale && !session ? <Button compact title="Refresh" secondary onPress={refresh} /> : null} />
      {!session ? (
        <View style={s.empty}>
          <ActivityIndicator />
          <Text style={s.small}>Waiting for this session…</Text>
        </View>
      ) : (
        <>
          <ScrollView
            ref={body}
            style={s.fill}
            contentContainerStyle={s.scrollBody}
            keyboardShouldPersistTaps="handled"
            refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}
          >
            <View style={s.head}>
              <Text style={s.title} accessibilityRole="header" numberOfLines={3}>
                {session.reading?.title?.text ?? session.title}
              </Text>
              {prompt || session.team || session.archivedAt || me?.role === "viewer" ? <View style={s.chips}>
                {prompt ? <StatePill state={session.attention.state} /> : null}
                {session.team ? <Chip icon={<Glyph name="people" size={13} color={theme.colors.mutedInk} />} label={`${ROLE_NAMES[session.team.role]} · rev ${session.team.revision}`}
                  accessibilityLabel={`${ROLE_NAMES[session.team.role]} in a team. Open team`}
                  onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} /> : null}
                {session.archivedAt ? <Chip kind="backlog" label="Archived" /> : null}
                {me?.role === "viewer" ? <Text style={s.small}>View only</Text> : null}
              </View> : null}
              <Text style={s.small}>
                {PROVIDER_NAMES[session.provider]}{session.backend === "cmux" ? " · cmux" : ""} · {new URL(connection.url).host} · {online ? seen : seen ? `cached ${seen}` : "waiting…"}
                {execution ? ` · ${execution.location === "cloud" ? "Cloud" : "Laptop"} ${execution.state === "online" ? "connected" : execution.state}` : ""}
              </Text>
              {execution?.reason ? <Text style={s.notice}>{execution.reason}</Text> : null}
              {execution?.reconciliation ? <Text style={s.notice}>Laptop edits preserved; cloud copy available for reconciliation</Text> : null}
              <HaltBanner connection={connection} place={{ projectIds: session.projectId ? [session.projectId] : [] }} style={s.halt} />
            </View>
            {prompt && session.team && !missionId ? (
              <View style={s.pointer}>
                <View style={s.pointerHead}>
                  <StatusIcon kind="attention" size={16} />
                  <Text style={[s.pointerTitle, s.fill]}>Waiting on approval</Text>
                </View>
                <Button compact title="Open team" onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} />
              </View>
            ) : prompt ? (
              <DecisionCard
                key={prompt.id}
                prompt={prompt}
                backend={session.backend}
                status={answering.status}
                canAnswer={canAnswer}
                readOnly={readOnly}
                gate={controlGate}
                onAnswer={answering.answer}
                onRetry={answering.retry}
                onOpenTerminal={openTerminal}
              />
            ) : (
              <NowCard
                key={session.attention.since}
                attention={session.attention}
                provider={session.provider}
                pickedLine={session.reading?.now?.text}
                exitCode={session.exitCode}
                outputTailIncomplete={session.outputTailIncomplete}
                onOpenTerminal={openTerminal}
              />
            )}
            {session.team || missionId ? null : <Lifecycle connection={connection} session={session} role={me?.role} online={online} control={control.lease?.id} refresh={refresh} actionsShown={tab === "details"} />}
            {tab === "chat" ? <Conversation connection={connection} id={id} onStaleChange={setConversationStale} /> : tab === "files" ? <Files connection={connection} id={id} online={online} /> : tab === "context" ? <Context connection={connection} session={session} role={me?.role} online={online} /> : tab === "details" ? <View style={s.source}>
              <Text selectable style={s.small}>{session.title}</Text>
              <Text selectable style={s.small}>Session ID · {id}</Text>
              <Text style={s.small}>Status · {sourceLabel(session.attention.hooks, session.attention.source)}</Text>
              <Text style={s.small}>Runs on {toolsOn}{session.pid ? ` · PID ${session.pid}` : ""}</Text>
              {tools ? <Text style={s.small}>{tools}</Text> : null}
            </View> : <>
            {moments.length ? (
              <View>
                {moments.map((m) => (
                  <MomentRow key={m.id} moment={m} />
                ))}
              </View>
            ) : (
              <View style={s.emptyTimeline}>
                <Text style={s.placeholder}>
                  No activity recorded yet.
                </Text>
                {session.attention.hooks === "none" && session.attention.source !== "protocol" ? (
                  <Text style={s.placeholder}>
                    This provider reports through the screen only.
                  </Text>
                ) : null}
              </View>
            )}
            </>}
          </ScrollView>
          <View onLayout={(event) => setComposerHeight(event.nativeEvent.layout.height)}>
          {missionId ? (
            <>
              {needsYou && access && me && me.role !== "viewer" && running ? <ControlDock access={access} /> : null}
              <MissionManagedLine missionId={missionId} machine={connectionKey(connection)} style={s.managedLine} />
            </>
          ) : session.team ? (
            <View style={s.managed}>
              <Glyph name="people" size={16} color={theme.colors.secondaryInk} />
              <Text style={s.managedText}>Run by the coordinator</Text>
              <Button compact title="Team" onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} />
            </View>
          ) : composerShown ? (
            <Composer
              canSteer={canSteer}
              access={access}
              blocked={blocked}
              blockedPlaceholder={
                session.attention.prompt ? undefined : "Type in the terminal"
              }
              busy={steering.busy}
              pending={steering.pending}
              text={steering.text}
              onChangeText={steering.setText}
              onSend={send}
              onInterrupt={() => void steering.sendKey("interrupt")}
              dictation={dictation}
            />
          ) : null}
          </View>
        </>
      )}
      <DictationNotice dictation={dictation} position="top" offset={110} />
      <FloatingNotice position="bottom" offset={composerHeight + 10}
        message={answering.notice || control.message || (steering.error ? steering.error : steering.pending && !steering.busy ? "Delivery is unconfirmed. Retry sends the same request ID." : steering.receipt)}
        kind={steering.error || (control.message && !answering.notice) ? "error" : steering.receipt && !answering.notice ? "success" : "warning"}
        accessibilityRole={answering.notice ? "alert" : undefined}
        onDismiss={answering.notice ? answering.dismissNotice : control.message ? control.dismiss : steering.error || steering.receipt ? steering.dismissStatus : undefined}
        actions={steering.pending && !steering.busy && !answering.notice ? <View style={s.noticeActions}>
          <Button compact title="Retry" disabled={!canSend} onPress={send} />
          <Button compact title="Clear…" secondary onPress={() => Alert.alert("Clear the unconfirmed delivery?", "The host may have received it. Clearing only forgets the request on this phone.", [
            { text: "Keep pending", style: "cancel" },
            { text: "Clear", style: "destructive", onPress: steering.clearPending },
          ])} />
        </View> : null} />
    </View>
  );
}

function sourceLabel(hooks: SessionDetail["attention"]["hooks"], source: SessionDetail["attention"]["source"]) {
  return source === "protocol" ? "Provider events" : source === "screen" ? "Read from screen" : hooks === "active" ? "Hooks active" : "No hooks · reads screen";
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  overlayRoot: { position: "relative" },
  noticeActions: { flexDirection: "row", gap: 6 },
  small: { fontSize: 13, lineHeight: 19, color: theme.colors.mutedInk },
  empty: { padding: 30, gap: 15, alignItems: "center" },
  head: { paddingBottom: 6, gap: 5 },
  halt: { marginTop: 3 },
  source: { gap: 6, paddingVertical: 8 },
  title: { fontSize: 22, lineHeight: 27, fontWeight: "600", color: theme.colors.ink, letterSpacing: -0.4 },
  chips: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 7 },
  scrollBody: { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 16, gap: 8 },
  notice: { fontSize: 13, lineHeight: 19, color: theme.colors.warningInk },
  emptyTimeline: { gap: 4, paddingVertical: 8 },
  placeholder: { fontSize: 13, lineHeight: 20, color: theme.colors.mutedInk },
  managed: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    marginHorizontal: 12,
    marginBottom: 10,
    marginTop: 6,
    paddingVertical: 6,
    paddingLeft: 14,
    paddingRight: 6,
    borderRadius: 26,
    backgroundColor: theme.colors.glass,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.glassRim,
    ...theme.lift,
  },
  managedText: { flex: 1, fontSize: 13, lineHeight: 18, color: theme.colors.secondaryInk },
  managedLine: { marginHorizontal: 12, marginBottom: 10, marginTop: 6 },
  pointer: { gap: 8, padding: 14, borderRadius: theme.radius.card, backgroundColor: theme.colors.warningSurface, alignItems: "flex-start" },
  pointerHead: { flexDirection: "row", alignItems: "center", gap: 8 },
  pointerTitle: { fontSize: 15, fontWeight: "600", color: theme.colors.ink },
});
