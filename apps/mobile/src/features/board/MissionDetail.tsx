import { useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionKey, type Board as BoardData, type Connection, type Me, type Mission, type ProjectGroupList } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { FloatingNotice } from "../../components/FloatingNotice";
import { HaltBanner } from "../halt/HaltBanner";
import { useKeyboardPadding } from "../../components/keyboard";
import { Button } from "../../components/Button";
import { Card, Chip, LiveStatus, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { age } from "../../status";
import { theme } from "../../theme";
import { directionSourceLabel, newer } from "../teams/model";
import { RequestStatus, Section, SteerBox, t } from "../teams/parts";
import { useRunRequest } from "../teams/useRunRequest";
import { attemptLabel, attemptsOf, findBoardItem, missionControls, missionExtendChoices, missionShowsReason, missionStatusLabel, missionStopLine, missionStoppedAtLimit, missionSubtaskLabel, missionTimeLeftMs, openMissionDecisions } from "./model";
import { DecisionOptions, OutcomeNote, RecommendationBlock, type DecisionRecommendation } from "../teams/Recommendation";
import { Attempts } from "./Attempts";
import { MissionProgressSection } from "./MissionProgressSection";

export function MissionDetail({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const keyboardPadding = useKeyboardPadding();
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

  return <View style={[s.fill, { paddingBottom: keyboardPadding }]}>
    {top}
    <ScrollView style={s.fill} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={poll.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.heading}>
        <Text accessibilityRole="header" style={t.title}>{mission.title}</Text>
        <Text style={t.note}>{projectName} · {age(mission.createdAt, now)}</Text>
        <View style={s.chips}><Chip kind={statusIcon} label={missionStatusLabel(mission.status, mission.stopReason)} tone={mission.status === "needs-input" || mission.status === "paused" ? "attention" : mission.status === "blocked" ? "error" : undefined} />
          {attemptChip ? <Chip label={attemptChip} /> : null}
        </View>
        <Text style={t.note}>Updated {age(mission.updatedAt, now)} · rev {mission.revision}</Text>
        {mission.status === "ready-for-review" ? <Text style={t.note}>Coordinator report · acceptance and delivery unconfirmed</Text> : null}
        {stopLine ? <Text style={stoppedAtLimit || timeLeft <= 0 ? t.warning : t.note}>{stopLine}</Text> : null}
        {missionShowsReason(mission) ? <Text style={mission.status === "blocked" ? t.error : t.warning}>{mission.reason}</Text> : null}
        <HaltBanner connection={connection} place={{ projectIds: mission.repoProjectIds }} names={repoName} />
      </View>

      {decisions.length ? <Section title="Needs your input" count={decisions.length}>
        {decisions.map(decision => <Decision key={decision.id} question={decision.question} options={decision.options} recommendation={decision.recommendation}
          enabled={controls.answer && !locked} onAnswer={value => answer(decision.id, value)} />)}
      </Section> : null}

      {attempts.length ? <Attempts attempts={attempts} current={id} machine={machine} now={now} /> : null}

      <MissionProgressSection
        connection={connection}
        missionId={id}
        repoName={repoName}
        onOpenTeam={teamId => router.push({ pathname: "/team/[id]", params: { id: teamId, machine } })}
        onOpenSession={sessionId => router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } })}
        onOpenSubtask={openSubtask}
      />

      <Section title="Subtasks" count={mission.subtasks.length}>
        {mission.subtasks.length ? mission.subtasks.map(subtask => {
          const label = missionSubtaskLabel(subtask.status);
          return <Pressable key={subtask.id} accessibilityRole="button"
            accessibilityLabel={`${subtask.title}, ${repoName(subtask.repoProjectId)}, ${label}. Inspect subtask`}
            onPress={() => openSubtask(subtask.id)}
            style={({ pressed }) => [s.subtask, pressed && s.pressed]}>
            <View style={s.subtaskIcon}><StatusIcon kind={subtask.status === "done" ? "done" : subtask.status === "running" ? "progress" : subtask.status === "blocked" ? "blocked" : subtask.status === "cancelled" ? "cancelled" : "todo"} size={15} /></View>
            <View style={s.subtaskMain}>
              <Text style={s.subtaskTitle} numberOfLines={2}>{subtask.title}</Text>
              <Text style={s.rowNote}>{repoName(subtask.repoProjectId)} · {subtask.size} · {label}{subtask.size === "team" ? ` · ${subtask.parallelism} parallel` : ""}{subtask.dependsOn.length ? ` · after ${subtask.dependsOn.map(titleOf).join(", ")}` : ""}</Text>
            </View>
            <Glyph name="forward" size={12} color={theme.colors.mutedInk} />
          </Pressable>;
        }) : <Text style={t.note}>No subtasks dispatched.</Text>}
      </Section>

      {mission.dispatchSummary ? <Section title="Coordinator update"><Text style={t.body}>{mission.dispatchSummary}</Text></Section> : null}
      {mission.result ? <Section title="Reported result"><Text style={t.note}>Coordinator report · independent review unconfirmed</Text><Text style={t.body}>{mission.result.summary}</Text></Section> : null}

      {me?.role === "owner" && (controls.pause || controls.resume || controls.extend || controls.cancel) ? <Section title="Mission controls">
        {controls.extend && stoppedAtLimit ? extendChoices(false) : null}
        <View style={s.controls}>
          {controls.resume ? <Button compact title="Resume" glyph="play" disabled={locked} onPress={() => send("resume", "Resume")} />
            : controls.pause ? <Button compact secondary title="Pause" glyph="pause" disabled={locked} onPress={() => send("pause", "Pause")} /> : null}
          {controls.extend && !stoppedAtLimit ? <Button compact secondary title="Extend…" glyph="plus" disabled={locked} onPress={() => setExtendOpen(open => !open)} /> : null}
          {controls.cancel ? <Button compact secondary title="Cancel…" glyph="close" disabled={locked} onPress={() => Alert.alert("Cancel this mission?", "Stops the coordinator and active subtasks. Recorded work stays.", [
            { text: "Keep running", style: "cancel" }, { text: "Cancel mission", style: "destructive", onPress: () => send("cancel", "Cancellation") },
          ])} /> : null}
        </View>
        {controls.extend && !stoppedAtLimit && extendOpen ? extendChoices(true) : null}
      </Section> : null}

      {mission.steering.length || answered.length ? <Section title="Directions and decisions" count={mission.steering.length + answered.length}>
          {[...mission.steering].reverse().map((entry, index) => <View style={s.record} key={`${entry.at}/${index}`}><Text style={t.note}>{directionSourceLabel(entry.source)} · direction · revision {entry.revision} · {age(entry.at, now)}</Text><Text style={t.body}>{entry.text}</Text></View>)}
          {[...answered].reverse().map(decision => <View style={s.record} key={decision.id}>
            <Text style={t.note}>Decision · answered by {decision.answeredBy === "connector" ? decision.source?.name ?? "Connector" : decision.answeredBy === "coordinator" ? "the coordinator" : "you"}{decision.answeredAt ? ` · ${age(decision.answeredAt, now)}` : ""}</Text>
            <Text style={t.body}>{decision.question}</Text>
            <Text style={t.strong}>Answer: {decision.answer}</Text>
            <OutcomeNote recommendation={decision.recommendation} />
          </View>)}
      </Section> : null}

      <Section title="Events" count={mission.events.length}>
        {mission.events.length ? [...mission.events].reverse().map((event, index) => <View key={`${event.at}/${index}`} style={s.event}>
          <Text style={s.eventTime}>{age(event.at, now)}</Text><Text style={s.eventText}>{event.text}</Text>
        </View>) : <Text style={t.note}>No events recorded.</Text>}
      </Section>
    </ScrollView>
    {me?.role === "owner" ? <View style={s.dock} onLayout={event => setDockHeight(event.nativeEvent.layout.height)}>
      <SteerBox value={direction} onChange={setDirection} placeholder="Steer the coordinator…"
        enabled={controls.steer && !locked} busy={request.busy}
        note={mission.status === "paused" ? "Resume to steer." : !fresh ? "Offline · steering paused" : !controls.steer ? "Steering unavailable." : undefined}
        onSend={() => { const text = direction.trim(); if (text) send("steer", "Direction", { text }); }} />
    </View> : null}
    {me?.role === "owner" ? <RequestStatus request={request} bottom={dockHeight + 10} canRetry={fresh} /> : null}
    <FloatingNotice position="top" offset={58} message={poll.stale ? "Offline · last received state. Controls paused." : null} />
  </View>;
}

function Decision({ question, options, recommendation, enabled, onAnswer }: { question: string; options: string[]; recommendation?: DecisionRecommendation; enabled: boolean; onAnswer: (text: string) => void }) {
  const [text, setText] = useState("");
  return <Card attention style={s.decision}>
    <Text style={s.decisionQuestion}>{question}</Text>
    {recommendation ? <RecommendationBlock recommendation={recommendation} /> : null}
    <DecisionOptions options={options} recommendation={recommendation} disabled={!enabled} onAnswer={onAnswer} />
    <TextInput accessibilityLabel="Write an answer" value={text} onChangeText={setText} multiline maxLength={8000}
      placeholder="Or write your answer…" placeholderTextColor={theme.colors.placeholder} editable={enabled} style={s.answerInput} />
    <Button compact title="Send answer" disabled={!enabled || !text.trim()} onPress={() => onAnswer(text.trim())} />
  </Card>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  empty: { alignItems: "center", gap: 12, padding: 28 },
  body: { paddingHorizontal: 16, paddingBottom: 28 },
  heading: { gap: 8, paddingTop: 4 },
  chips: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7 },
  controls: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  decision: { marginTop: 8, gap: 9 },
  decisionQuestion: { fontSize: 15, fontWeight: "600", lineHeight: 22, color: theme.colors.ink },
  answerInput: { minHeight: 54, maxHeight: 150, borderWidth: 1, borderColor: theme.colors.fieldRule, borderRadius: theme.radius.message, padding: 10, color: theme.colors.ink, backgroundColor: theme.colors.paper, fontSize: 14, lineHeight: 20 },
  subtask: { minHeight: 58, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  subtaskIcon: { width: 22, alignItems: "center" },
  subtaskMain: { flex: 1, minWidth: 0, gap: 2 },
  subtaskTitle: { fontSize: 15, fontWeight: "600", color: theme.colors.ink },
  rowNote: { fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
  record: { gap: 6, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  event: { flexDirection: "row", gap: 10, paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  eventTime: { minWidth: 42, maxWidth: "28%", fontSize: 12, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  eventText: { flex: 1, fontSize: 13, lineHeight: 19, color: theme.colors.ink },
  dock: { paddingHorizontal: 16, paddingTop: 6, paddingBottom: 8, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule, backgroundColor: theme.colors.paper },
});
