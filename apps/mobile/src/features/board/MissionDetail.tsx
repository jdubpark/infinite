import { useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionKey, type Board as BoardData, type Connection, type Me, type Mission, type ProjectGroupList } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { FloatingNotice } from "../../components/FloatingNotice";
import { HaltBanner } from "../halt/HaltBanner";
import { Button } from "../../components/Button";
import { LiveStatus, SheetRow, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { age } from "../../status";
import { theme } from "../../theme";
import { directionSourceLabel, newer } from "../teams/model";
import { Clamp, Disclosure, RequestStatus, Section, SteerBox, t } from "../teams/parts";
import { useRunRequest } from "../teams/useRunRequest";
import { attemptLabel, attemptsOf, findBoardItem, missionControls, missionExtendChoices, missionShowsReason, missionStatusLabel, missionStopLine, missionStoppedAtLimit, missionSubtaskLabel, missionTimeLeftMs, openMissionDecisions } from "./model";
import { DecisionOptions, OutcomeNote, RecommendationBlock, type DecisionRecommendation } from "../teams/Recommendation";
import { Attempts } from "./Attempts";
import { MissionProgressSection } from "./MissionProgressSection";

export function MissionDetail({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const poll = usePoll(async () => {
    const [mission, me, projects, board] = await Promise.all([
      api<Mission>(connection, `/missions/${id}`), api<Me>(connection, "/me"), api<ProjectGroupList>(connection, "/project-groups"),
      api<BoardData>(connection, "/board").catch(() => null),
    ]);
    return { mission, me, projects, board: board?.items ?? [], at: Date.now() };
  }, 2500, [connection, id]);
  const [recordedState, setRecordedState] = useState<{ id: string; mission: Mission } | null>(null);
  const recorded = recordedState?.id === id ? recordedState.mission : null;
  const [direction, setDirection] = useState("");
  const [dockHeight, setDockHeight] = useState(0);
  const [extendOpen, setExtendOpen] = useState(false);
  const mission = poll.data ? newer(recorded, poll.data.mission) : recorded;
  const request = useRunRequest<Mission>(connection, `${machine}/mission/${id}`, {
    accepted: (result, sent) => {
      setRecordedState(previous => ({
        id,
        mission: newer(previous?.id === id ? previous.mission : null, result),
      }));
      if (sent.path === `/missions/${id}/steer`) {
        setDirection(current => current.trim() === String(sent.fields.text ?? "") ? "" : current);
      }
      poll.refresh();
    },
    refused: poll.refresh,
  });
  const fresh = poll.online;
  const back = () => router.canGoBack() ? router.back() : router.replace({ pathname: "/", params: { machine } });
  const top = <TopBar backLabel="Board" onBack={back} right={<LiveStatus online={poll.online} loading={poll.loading} stale={poll.stale} seen={poll.seen} />} />;
  if (!mission) return <View style={s.fill}>{top}<View style={s.empty}>
    {poll.loading ? <ActivityIndicator color={theme.colors.forest} /> : <>
      <Text style={t.note}>Could not load the mission.</Text>
      <Button secondary title="Retry" onPress={poll.refresh} />
    </>}
  </View></View>;

  const me = poll.data?.me;
  const now = poll.data?.at ?? 0;
  const board = poll.data?.board ?? [];
  const boardItem = findBoardItem(board, "mission", id);
  const attempts = boardItem ? attemptsOf(board, boardItem) : [];
  const attemptChip = boardItem ? attemptLabel(boardItem) : undefined;
  const controls = missionControls(mission, me?.role, fresh, now);
  const locked = request.busy || Boolean(request.pending);
  const stoppedAtLimit = missionStoppedAtLimit(mission);
  const timeLeft = missionTimeLeftMs(mission, now);
  const stopLine = missionStopLine(mission, now);
  const needsExtension = controls.extend && (stoppedAtLimit || timeLeft <= 0);
  const decisions = openMissionDecisions(mission);
  const answered = mission.decisions.filter(decision => decision.answer != null);
  const titleOf = (subtaskId: string) => mission.subtasks.find(subtask => subtask.id === subtaskId)?.title ?? subtaskId;
  const group = poll.data?.projects.groups.find(value => value.id === mission.groupId);
  const projectName = group?.name ?? mission.groupName;
  const repoName = (projectId: string) => me?.projects?.find(project => project.id === projectId)?.name
    ?? group?.repos.find(repo => repo.projectId === projectId)?.name ?? projectId;
  const openSubtask = (subtaskId: string) => router.push({ pathname: "/mission/subtask", params: { id, subtask: subtaskId, machine } });
  const send = (action: string, label: string, fields?: Record<string, string | number>) => request.send(`/missions/${id}/${action}`, label, mission.revision, fields);
  const extend = (minutes: number) => { setExtendOpen(false); send("extend", "Time extension", { minutes }); };
  const extendChoices = (secondary: boolean) => <View style={s.controls}>
    {missionExtendChoices(mission.maxMinutes).map(choice => <Button key={choice.minutes} compact secondary={secondary} title={choice.label} accessibilityLabel={choice.spoken} disabled={locked} onPress={() => extend(choice.minutes)} />)}
  </View>;
  const answer = (decisionId: string, text: string) => {
    const value = text.trim();
    if (value) send(`answer/${decisionId}`, "Answer", { text: value });
  };
  const statusIcon = mission.status === "needs-input" ? "attention" : mission.status === "blocked" ? "blocked"
    : mission.status === "paused" ? "paused" : mission.status === "ready-for-review" ? "review"
      : mission.status === "cancelled" ? "cancelled" : "progress";

  return <View style={s.fill}>
    {top}
    <FloatingNotice position="inline" message={poll.stale ? "Offline · last received state. Controls paused." : null} />
    <ScrollView style={s.fill} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={poll.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.heading}>
        <Text accessibilityRole="header" style={t.title}>{mission.title}</Text>
        <View style={s.statusLine}>
          <StatusIcon kind={statusIcon} size={theme.icon.action} />
          <Text style={[s.statusText, mission.status === "needs-input" || mission.status === "paused" ? s.statusWarning : mission.status === "blocked" ? s.statusError : undefined]}>{missionStatusLabel(mission.status, mission.stopReason)}</Text>
        </View>
        <Text style={s.rowNote}>{projectName}{attemptChip ? ` · ${attemptChip}` : ""} · Updated {age(mission.updatedAt, now)} · rev {mission.revision}</Text>
        {me && me.role !== "owner" ? <Text style={s.rowNote}>View only</Text> : null}
        {mission.status === "ready-for-review" ? <Text style={s.rowNote}>Coordinator report · acceptance and delivery unconfirmed</Text> : null}
        {stopLine ? <Text style={stoppedAtLimit || timeLeft <= 0 ? t.warning : s.rowNote}>{stopLine}</Text> : null}
        {missionShowsReason(mission) ? <Text style={mission.status === "blocked" ? t.error : t.warning}>{mission.reason}</Text> : null}
        <HaltBanner connection={connection} place={{ projectIds: mission.repoProjectIds }} names={repoName} />
      </View>

      {decisions.length ? <View style={s.decisions}>
        {decisions.length > 1 ? <Text accessibilityRole="header" style={t.strong}>{decisions.length} open decisions</Text> : null}
        {decisions.map(decision => <Decision key={decision.id} question={decision.question} options={decision.options} recommendation={decision.recommendation}
          enabled={controls.answer && !locked} onAnswer={value => answer(decision.id, value)} />)}
      </View> : null}

      {controls.resume ? <View style={s.primaryAction}><Button title="Resume mission" glyph="play" disabled={locked} onPress={() => send("resume", "Resume")} /></View> : null}
      {needsExtension ? <Section title="Extend mission">{extendChoices(false)}</Section> : null}
      {me?.role === "owner" && (controls.pause || (controls.extend && !needsExtension) || controls.cancel) ? <Disclosure title="Mission controls">
        {controls.pause ? <SheetRow glyph="pause" label="Pause mission" disabled={locked} onPress={() => send("pause", "Pause")} /> : null}
        {controls.extend && !needsExtension ? <>
          <SheetRow glyph="clock" label={extendOpen ? "Hide extension choices" : "Extend mission"} disabled={locked} onPress={() => setExtendOpen(open => !open)} />
          {extendOpen ? extendChoices(true) : null}
        </> : null}
        {controls.cancel ? <SheetRow glyph="close" destructive label="Cancel mission…" disabled={locked} onPress={() => Alert.alert("Cancel this mission?", "Stops the coordinator and active subtasks. Recorded work stays.", [
          { text: "Keep running", style: "cancel" }, { text: "Cancel mission", style: "destructive", onPress: () => send("cancel", "Cancellation") },
        ])} /> : null}
      </Disclosure> : null}

      {mission.result ? <Section title="Reported result"><Text style={s.rowNote}>Coordinator report · independent review unconfirmed</Text><Clamp text={mission.result.summary} lines={5} /></Section> : null}

      <MissionProgressSection
        connection={connection}
        missionId={id}
        repoName={repoName}
        onOpenTeam={teamId => router.push({ pathname: "/team/[id]", params: { id: teamId, machine } })}
        onOpenSession={sessionId => router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } })}
        onOpenSubtask={openSubtask}
      />

      <Disclosure title={`Recorded subtasks (${mission.subtasks.length})`}>
        {mission.subtasks.length ? mission.subtasks.map(subtask => {
          const label = missionSubtaskLabel(subtask.status);
          return <Pressable key={subtask.id} accessibilityRole="button"
            accessibilityLabel={`${subtask.title}, ${repoName(subtask.repoProjectId)}, ${label}. Inspect subtask`}
            onPress={() => openSubtask(subtask.id)}
            style={({ pressed }) => [s.subtask, pressed && s.pressed]}>
            <View style={s.subtaskIcon}><StatusIcon kind={subtask.status === "done" ? "done" : subtask.status === "running" ? "progress" : subtask.status === "blocked" ? "blocked" : subtask.status === "cancelled" ? "cancelled" : "todo"} size={theme.icon.small} /></View>
            <View style={s.subtaskMain}>
              <Text style={s.subtaskTitle} numberOfLines={2}>{subtask.title}</Text>
              <Text style={s.rowNote}>{repoName(subtask.repoProjectId)} · {subtask.size} · {label}{subtask.size === "team" ? ` · ${subtask.parallelism} parallel` : ""}{subtask.dependsOn.length ? ` · after ${subtask.dependsOn.map(titleOf).join(", ")}` : ""}</Text>
            </View>
            <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
          </Pressable>;
        }) : <Text style={t.note}>No subtasks dispatched.</Text>}
      </Disclosure>

      {mission.dispatchSummary ? <Section title="Coordinator update"><Clamp text={mission.dispatchSummary} lines={5} /></Section> : null}

      {attempts.length ? <Attempts attempts={attempts} current={id} machine={machine} now={now} /> : null}
      {mission.steering.length || answered.length ? <Disclosure title={`Directions and decisions (${mission.steering.length + answered.length})`}>
          {[...mission.steering].reverse().map((entry, index) => <View style={s.record} key={`${entry.at}/${index}`}><Text style={t.note}>{directionSourceLabel(entry.source)} · direction · revision {entry.revision} · {age(entry.at, now)}</Text><Text style={t.body}>{entry.text}</Text></View>)}
          {[...answered].reverse().map(decision => <View style={s.record} key={decision.id}>
            <Text style={t.note}>Decision · answered by {decision.answeredBy === "connector" ? decision.source?.name ?? "Connector" : decision.answeredBy === "coordinator" ? "the coordinator" : "you"}{decision.answeredAt ? ` · ${age(decision.answeredAt, now)}` : ""}</Text>
            <Text style={t.body}>{decision.question}</Text>
            <Text style={t.strong}>Answer: {decision.answer}</Text>
            <OutcomeNote recommendation={decision.recommendation} />
          </View>)}
      </Disclosure> : null}

      <Disclosure title={`Events (${mission.events.length})`}>
        <Text style={t.note}>Created {age(mission.createdAt, now)}</Text>
        {mission.events.length ? [...mission.events].reverse().map((event, index) => <View key={`${event.at}/${index}`} style={s.event}>
          <Text style={s.eventTime}>{age(event.at, now)}</Text><Text style={s.eventText}>{event.text}</Text>
        </View>) : <Text style={t.note}>No events recorded.</Text>}
      </Disclosure>
    </ScrollView>
    {me?.role === "owner" ? <View style={s.dock} onLayout={event => setDockHeight(event.nativeEvent.layout.height)}>
      <SteerBox value={direction} onChange={setDirection} placeholder="Steer the coordinator…"
        enabled={controls.steer && !locked} busy={request.busy}
        note={mission.status === "paused" ? "Resume to steer." : !fresh ? "Offline · steering paused" : !controls.steer ? "Steering unavailable." : undefined}
        onSend={() => { const text = direction.trim(); if (text) send("steer", "Direction", { text }); }} />
    </View> : null}
    {me?.role === "owner" ? <RequestStatus request={request} bottom={dockHeight + theme.space.iconInset} canRetry={fresh} /> : null}
  </View>;
}

function Decision({ question, options, recommendation, enabled, onAnswer }: { question: string; options: string[]; recommendation?: DecisionRecommendation; enabled: boolean; onAnswer: (text: string) => void }) {
  const [text, setText] = useState("");
  const draft = text.trim();
  return <View style={s.decision}>
    <Text accessibilityRole="header" style={s.decisionQuestion}>{question}</Text>
    {recommendation ? <RecommendationBlock recommendation={recommendation} /> : null}
    <DecisionOptions options={options} recommendation={recommendation} disabled={!enabled} onAnswer={onAnswer} />
    <TextInput accessibilityLabel="Write an answer" value={text} onChangeText={setText} multiline maxLength={8000}
      placeholder={options.length ? "Or write an answer…" : "Write your answer…"} placeholderTextColor={theme.colors.placeholder} editable={enabled} style={s.answerInput} />
    {draft ? <Button compact title="Send answer" disabled={!enabled} onPress={() => onAnswer(draft)} /> : null}
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  empty: { alignItems: "center", gap: theme.space.row, padding: theme.space.roomy },
  body: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.roomy },
  heading: { gap: theme.space.compact, paddingTop: theme.space.tight },
  statusLine: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  statusText: { flex: 1, ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  statusWarning: { color: theme.colors.warningInk },
  statusError: { color: theme.colors.error },
  primaryAction: { marginTop: theme.space.row, alignItems: "flex-start" },
  controls: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.compact },
  decisions: { marginTop: theme.space.inset, gap: theme.space.inset },
  decision: { gap: theme.space.compact, paddingBottom: theme.space.inset, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  decisionQuestion: { ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  answerInput: { minHeight: theme.size.field, maxHeight: theme.size.editorMax, borderWidth: theme.stroke.thin, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.control, padding: theme.space.row, color: theme.colors.ink, backgroundColor: theme.colors.paper, ...theme.type.compact },
  subtask: { minHeight: theme.size.row, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  subtaskIcon: { width: theme.icon.action, alignItems: "center" },
  subtaskMain: { flex: 1, minWidth: 0, gap: theme.space.micro },
  subtaskTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  rowNote: { ...theme.type.label, color: theme.colors.mutedInk },
  record: { gap: theme.space.iconGap, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  event: { flexDirection: "row", gap: theme.space.compact, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  eventTime: { minWidth: theme.size.iconButton, maxWidth: "28%", ...theme.type.label, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  eventText: { flex: 1, ...theme.type.compact, color: theme.colors.ink },
  dock: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.iconGap, paddingBottom: theme.space.compact, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule, backgroundColor: theme.colors.paper },
});
