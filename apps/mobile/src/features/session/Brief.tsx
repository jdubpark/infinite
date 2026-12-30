import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import { deriveMoments } from "@infinite/attention";
import {
  api,
  connectionHost,
  connectionKey,
  type Connection,
  type Me,
  type SessionDetail,
} from "../../api/client";
import { useLive } from "../../api/useLive";
import { Button } from "../../components/Button";
import { Composer, type ComposerAccess } from "../../components/Composer";
import { DecisionCard } from "../../components/DecisionCard";
import { MomentRow } from "../../components/MomentRow";
import { NowCard } from "../../components/NowCard";
import { Chip, GlassButton, LiveStatus, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { StatePill } from "../../components/StatePill";
import { theme } from "../../theme";
import { providerName } from "../../status";
import { InputNotices } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import { ROLE_NAMES } from "../teams/model";
import { ownerPrompt } from "../queue/model";
import { ChoicePicker } from "../teams/parts";
import { MissionManagedLine } from "../board/MissionManagedLine";
import { HaltBanner } from "../halt/HaltBanner";
import { Context } from "./Context";
import { Conversation } from "./Conversation";
import { Files } from "./Files";
import { Lifecycle } from "./Lifecycle";
import { useAnswer } from "./useAnswer";
import { useDockLayout } from "../../components/keyboard";
import { SessionDock } from "./SessionDock";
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
  const body = useRef<ScrollView>(null);
  const [tab, setTab] = useState<typeof views[number]>("chat");
  const [conversationStale, setConversationStale] = useState(false);
  const layout = useDockLayout();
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
  const missionLocked = Boolean(missionId);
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
  const ownerOnly = me?.role === "controller" && prompt && ownerPrompt(prompt);
  const running = session?.status === "running";
  const controlled = !requiresControl || control.lease !== null;
  const permitted = me !== null && me.role !== "viewer" && me.capabilities?.answer !== false;
  const available = permitted && online && running && controlled && !ownerOnly;
  const answering = useAnswer(connection, id, prompt, control, {
    available, requiresControl, claim: false, refresh, onAccessChanged: setMe,
  });

  const readOnly = answering.forbidden || (me !== null && !permitted);
  const canAnswer = available && !answering.forbidden && !answering.checking;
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
  ].filter(Boolean).join(" · ") : "";

  const status = stale ? session ? "Offline · last received view. Input is paused." : "Can't reach this machine." : tab === "chat" && conversationStale ? "Conversation may be stale." : null;
  const notices = status || dictation.notice ? <InputNotices dictation={dictation} message={status}
    embedded={layout.short && !!session} onRefresh={stale && !session ? refresh : undefined} /> : null;
  return (
    <View style={s.fill} onLayout={layout.onLayout}>
      <TopBar onLayout={layout.onHeaderLayout} backLabel="Sessions" onBack={back} title={session ? (
        <View style={s.pickerSlot}>
          <ChoicePicker title="Session view" values={views} selected={tab} inlineLabel={viewNames[tab]}
            onSelect={next => {
              if (next === tab) return;
              setTab(next);
              body.current?.scrollTo({ y: 0, animated: false });
            }}
            label={value => value === "activity" ? `Activity (${moments.length})`
              : value === "details" && me?.role === "owner" && !session.team && !missionId ? "Details and session actions" : viewNames[value]} />
        </View>
      ) : undefined} right={<>
        <LiveStatus online={online} seen={seen} stale={stale} />
        <GlassButton glyph="terminal" label="Open terminal" onPress={openTerminal} />
      </>} />
      {!layout.short || !session ? notices : null}
      {!session ? (
        <View style={s.empty}>
          <ActivityIndicator />
          <Text style={s.small}>Waiting for this session…</Text>
        </View>
      ) : (
        <>
          <ScrollView
            ref={body}
            style={layout.record}
            contentContainerStyle={s.scrollBody}
            keyboardShouldPersistTaps="handled"
            refreshControl={<RefreshControl refreshing={false} onRefresh={() => { setMe(null); refresh(); }} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}
          >
            <View style={s.head}>
              <Text style={s.title} accessibilityRole="header" numberOfLines={3}>
                {session.reading?.title?.text ?? session.title}
              </Text>
              {prompt || session.team || session.archivedAt || me?.role === "viewer" ? <View style={s.chips}>
                {prompt ? <StatePill state={session.attention.state} /> : null}
                {session.team ? <Chip icon={<Glyph name="people" size={theme.icon.inline} color={theme.colors.mutedInk} />} label={`${ROLE_NAMES[session.team.role]} · rev ${session.team.revision}`}
                  accessibilityLabel={`${ROLE_NAMES[session.team.role]} in a team. Open team`}
                  onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} /> : null}
                {session.archivedAt ? <Chip kind="backlog" label="Archived" /> : null}
                {me?.role === "viewer" ? <Text style={s.small}>View only</Text> : null}
              </View> : null}
              <Text style={s.small}>
                {providerName(session.provider)}{session.backend === "cmux" ? " · cmux" : ""} · {connectionHost(connection)} · {online ? seen : seen ? `cached ${seen}` : "waiting…"}
                {execution ? ` · ${execution.location === "cloud" ? "Cloud" : "Laptop"} ${execution.state === "online" ? "connected" : execution.state}` : ""}
              </Text>
              {execution?.reason ? <Text style={s.notice}>{execution.reason}</Text> : null}
              {execution?.reconciliation ? <Text style={s.notice}>Laptop edits are saved. You can reconcile them with the cloud copy.</Text> : null}
              <HaltBanner connection={connection} place={{ projectIds: session.projectId ? [session.projectId] : [] }} style={s.halt} />
            </View>
            {prompt && session.team && !missionId ? (
              <View style={s.pointer}>
                <View style={s.pointerHead}>
                  <StatusIcon kind="attention" size={theme.icon.small} />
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
                gate={ownerOnly ? "Only the owner can answer this request." : controlGate}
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
          <SessionDock style={layout.dock} notices={layout.short ? notices : null} control={control} steering={steering} answering={answering} canSend={canSend} send={send}>
            {missionId ? (
              <MissionManagedLine missionId={missionId} machine={connectionKey(connection)} style={s.managedLine} />
            ) : session.team ? (
              <View style={s.managed}>
                <Glyph name="people" size={theme.icon.small} color={theme.colors.secondaryInk} />
                <Text style={s.managedText}>Run by the coordinator</Text>
                <Button compact title="Team" onPress={() => router.push({ pathname: "/team/[id]", params: { id: session.team!.runId, machine: connectionKey(connection) } })} />
              </View>
            ) : composerShown ? (
              <Composer
                compact={layout.compact}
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
          </SessionDock>
        </>
      )}
    </View>
  );
}

function sourceLabel(hooks: SessionDetail["attention"]["hooks"], source: SessionDetail["attention"]["source"]) {
  return source === "protocol" ? "Provider events" : source === "screen" ? "Read from screen" : hooks === "active" ? "Hooks active" : "No hooks · reads screen";
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  pickerSlot: { flexGrow: 1, flexShrink: 1, minWidth: theme.size.labelColumn },
  small: { ...theme.type.label, color: theme.colors.mutedInk },
  empty: { padding: theme.space.block, gap: theme.space.inset, alignItems: "center" },
  head: { paddingBottom: theme.space.iconGap, gap: theme.space.tight },
  halt: { marginTop: theme.space.tight },
  source: { gap: theme.space.iconGap, paddingVertical: theme.space.compact },
  title: { ...theme.type.title, fontWeight: "600", color: theme.colors.ink },
  chips: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: theme.space.compact },
  scrollBody: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.tight, paddingBottom: theme.space.inset, gap: theme.space.compact },
  notice: { ...theme.type.label, color: theme.colors.warningInk },
  emptyTimeline: { gap: theme.space.tight, paddingVertical: theme.space.compact },
  placeholder: { ...theme.type.label, color: theme.colors.mutedInk },
  managed: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.compact,
    marginHorizontal: theme.space.row,
    marginBottom: theme.space.compact,
    marginTop: theme.space.iconGap,
    paddingVertical: theme.space.iconGap,
    paddingLeft: theme.space.inset,
    paddingRight: theme.space.iconGap,
    borderRadius: theme.radius.capsule,
    backgroundColor: theme.colors.glass,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.glassRim,
    ...theme.lift,
  },
  managedText: { flex: 1, ...theme.type.label, color: theme.colors.secondaryInk },
  managedLine: { marginHorizontal: theme.space.row, marginBottom: theme.space.compact, marginTop: theme.space.iconGap },
  pointer: { gap: theme.space.compact, padding: theme.space.inset, borderRadius: theme.radius.panel, backgroundColor: theme.colors.warningSurface, alignItems: "flex-start" },
  pointerHead: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  pointerTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
});
