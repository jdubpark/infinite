import { useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionKey, type Connection, type GoalAssessment, type GoalMetricsView, type Me } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { useKeyboardPadding } from "../../components/keyboard";
import { Card, Chip, LiveStatus, ProgressBar, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { FloatingNotice } from "../../components/FloatingNotice";
import { HaltBanner } from "../halt/HaltBanner";
import { FuseBanner } from "../halt/FuseBanner";
import { theme } from "../../theme";
import { DictationNotice } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import {
  GOAL_LABELS, goalControls, goalExtendable, goalKind, goalStopped, newer, openDecisions, OUTCOME_LABELS, shortDate, TEAM_LABELS, teamKind, teamTone, workerStatus,
  type GoalResult, type ProductGoal, type TeamStatus, type TeamView,
} from "./model";
import { Choices, Clamp, Disclosure, LinearChip, LineupView, RequestStatus, RunPill, Section, SteerBox, t } from "./parts";
import { useRunRequest } from "./useRunRequest";
import { buildCurves, NO_NUMBERS_NOTE, omittedText } from "./goal-curve";
import { CurveRow } from "./GoalCurves";
import { CostLine, MoneyText } from "../cost/parts";
import { TeamUsageCard } from "./TeamUsage";
import { ASSESSMENT_LABEL, awaitsProvisionalAnswer, countsText, newestVerdictId, outcomeParts, ownerOutcomeLabel, resultText, type AssessedGoal } from "./goal-verdicts";
import { CycleCriteria, GoalCriteriaPanel } from "./GoalCriteriaPanel";
import { missionExtendChoices } from "../board/model";

export function GoalDetail({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const keyboardPadding = useKeyboardPadding();
  const machine = connectionKey(connection);
  const poll = usePoll(async () => ({ goal: await api<ProductGoal>(connection, `/goals/${id}`), receivedAt: Date.now() }), 2000, [connection, id]);
  const curve = usePoll(() => api<GoalMetricsView>(connection, `/goals/${id}/metrics`), 10000, [connection, id]);
  const { data: me } = usePoll(() => api<Me>(connection, "/me"), 10000, [connection]);
  const [recorded, setRecorded] = useState<ProductGoal | null>(null);
  const goal: AssessedGoal | null = poll.data ? newer(recorded, poll.data.goal) : recorded;
  const activeId = goal?.activeTeamId;
  const active = usePoll(() => activeId ? api<TeamView>(connection, `/teams/${activeId}`) : Promise.resolve(null), 4000, [connection, activeId]);
  const activeTeam = active.data?.id === activeId ? active.data : null;
  const [direction, setDirection] = useState("");
  const [extendOpen, setExtendOpen] = useState(false);
  const [dockHeight, setDockHeight] = useState(0);
  const request = useRunRequest<ProductGoal>(connection, `${machine}/goal/${id}`, {
    accepted: (result, sent) => { setRecorded(result); if (sent.path.endsWith("/steer")) setDirection(""); poll.refresh(); },
    refused: poll.refresh,
  });
  const fresh = poll.online;
  const dictation = useDictation({
    connection,
    value: direction,
    onChange: setDirection,
    maxLength: 8000,
    disabled: !goal || !goalControls(goal, me?.role, fresh, poll.data?.receivedAt).steer || request.busy || Boolean(request.pending),
  });
  function back() {
    if (router.canGoBack()) router.back();
    else router.replace({ pathname: "/(tabs)/sessions", params: { machine, view: "goals" } });
  }
  const openTeam = (teamId: string) => router.push({ pathname: "/team/[id]", params: { id: teamId, machine } });
  const owns = me?.role === "owner" && goal && !["cancelled", "achieved"].includes(goal.status);
  const header = <TopBar backLabel="Goals" onBack={back} right={<LiveStatus online={fresh} loading={poll.loading} seen={poll.seen} stale={poll.stale} />} />;
  if (!goal) return <View style={[s.fill, s.overlayRoot]}>{header}<FloatingNotice position="top" offset={58} message={poll.stale ? "Can't reach this machine." : null} actions={poll.stale ? <Button compact title="Refresh" secondary onPress={poll.refresh} /> : null} /><View style={s.empty}><ActivityIndicator /><Text style={t.note}>{poll.loading ? "Loading goal…" : "The goal could not be loaded. Check the machine and try again."}</Text></View></View>;

  const controls = goalControls(goal, me?.role, fresh, poll.data?.receivedAt);
  const expired = !goal.standing && Date.parse(goal.deadlineAt) <= (poll.data?.receivedAt ?? 0);
  const locked = request.busy || Boolean(request.pending);
  const decisions = activeTeam ? openDecisions(activeTeam) : [];
  const previous = goal.cycles.filter(cycle => cycle.teamId !== goal.activeTeamId);
  const project = me?.projects?.find(value => value.id === goal.projectId)?.name ?? goal.projectId;
  const send = (action: string, label: string, fields?: Record<string, string | number | boolean>) => request.send(`/goals/${id}/${action}`, label, goal.revision, fields as Record<string, string | number> | undefined);
  const verdictId = newestVerdictId(goal.cycles);
  const provisional = awaitsProvisionalAnswer(goal);
  const curves = curve.data ? buildCurves(curve.data, goal.cycles) : [];

  return <View style={[s.fill, s.overlayRoot, { paddingBottom: keyboardPadding }]}>
    {header}
    <FloatingNotice position="top" offset={58} message={poll.stale ? "Offline · last received state. Controls paused." : active.stale ? activeTeam ? "Active cycle may be out of date." : "Can't load the active cycle." : null} />
    <DictationNotice dictation={dictation} position="top" offset={110} />
    <ScrollView style={s.fill} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={() => { poll.refresh(); curve.refresh(); }} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.titleBlock}>
        <Text style={t.title} accessibilityRole="header">{goal.title}</Text>
        <Text style={t.note}>{project}</Text>
        <View style={s.metaRow}>
          <Chip kind={goalKind(goal).kind} fraction={goalKind(goal).fraction} label={GOAL_LABELS[goal.status]} accessibilityLabel={`State: ${GOAL_LABELS[goal.status]}`}
            tone={goalKind(goal).kind === "attention" || goalKind(goal).kind === "paused" ? "attention" : goalKind(goal).kind === "blocked" ? "error" : undefined} />
          <LinearChip tracking={goal.linear} fresh={fresh} />
          <Text style={t.note}>Revision {goal.revision}</Text>
        </View>
        <View style={s.metaRow}>
          {goal.maxRuns !== undefined ? <ProgressBar done={goal.cycles.length} total={goal.maxRuns} width={38} /> : null}
          <Text style={t.note}>{goal.maxRuns !== undefined ? `${goal.cycles.length}/${goal.maxRuns} cycles` : `${goal.cycles.length} cycles · standing`} · {goal.memberCount}/{goal.maxMembers} agents</Text>
        </View>
        <Text style={t.note}>{goal.standing ? `Every ${goal.standing.cadenceMinutes}m` : `Due ${shortDate(goal.deadlineAt)}`}</Text>
        {goal.linear?.reason ? <Text style={t.warning}>{goal.linear.reason}</Text> : null}
        <HaltBanner connection={connection} place={{ projectIds: [goal.projectId] }} role={me?.role} online={fresh} names={projectId => me?.projects?.find(value => value.id === projectId)?.name} />
        <FuseBanner connection={connection} projectId={goal.projectId} role={me?.role} online={fresh} names={projectId => me?.projects?.find(value => value.id === projectId)?.name} />
        {owns && goal.status === "paused" && !expired ? <Button compact busy={Boolean(request.pending?.label === "Resume" && request.busy)} glyph="play" title="Resume" disabled={!controls.resume || locked} onPress={() => send("resume", "Resume")} /> : null}
      </View>
      {goal.reason && !provisional ? <Card attention><Text style={t.warning}>{goal.reason}</Text></Card> : null}

      {goal.activeTeamId ? <Section title="Active cycle">
        <Card attention={decisions.length > 0}>
          <View style={s.metaRow}>
            {activeTeam ? <StatusIcon kind={teamKind(activeTeam).kind} fraction={teamKind(activeTeam).fraction} size={16} /> : null}
            <Text style={[t.strong, s.fill]}>{activeTeam?.title ?? "Team cycle"}</Text>
          </View>
          {activeTeam ? <Text style={t.note}>{TEAM_LABELS[activeTeam.status]} · {workerStatus(activeTeam)}</Text> : null}
          {decisions.length ? <>
            <Text style={t.warning}>{decisions.length === 1 ? "1 decision needs" : `${decisions.length} decisions need`} your input.</Text>
            {decisions.map(decision => <Text key={decision.id} style={t.body} numberOfLines={3}>{decision.question}</Text>)}
          </> : null}
          <Button compact title={decisions.length ? "Answer in the team" : "Open team"} secondary={!decisions.length} onPress={() => openTeam(goal.activeTeamId!)} />
        </Card>
      </Section> : null}

      {owns ? <Disclosure title={goalExtendable(goal) ? "Goal actions · Extend time" : "Goal actions"}>
        <View style={s.metaRow}>
          {["running", "needs-input"].includes(goal.status) ? <Button compact busy={Boolean(request.pending?.label === "Pause" && request.busy)} secondary glyph="pause" title="Pause" disabled={!controls.pause || locked} onPress={() => send("pause", "Pause")} /> : null}
          {goalExtendable(goal) ? <Button compact secondary glyph="plus" title="Extend time…" busy={Boolean(request.pending?.label === "Time extension" && request.busy)} disabled={!controls.extend || locked} onPress={() => setExtendOpen(open => !open)} /> : null}
          <Button compact busy={Boolean(request.pending?.label === "Cancellation" && request.busy)} secondary glyph="close" title="Cancel…" disabled={!controls.cancel || locked} onPress={() => Alert.alert("Cancel this goal?", "Stops active work. Cycles stay.", [
            { text: "Keep goal", style: "cancel" },
            { text: "Cancel goal", style: "destructive", onPress: () => send("cancel", "Cancellation") },
          ])} />
        </View>
        {extendOpen && controls.extend ? <View style={s.extend}>
          <Text style={t.note}>Add to the time limit. The new deadline starts from the later of now or the current deadline, and the total ceiling rises to cover it.</Text>
          <View style={s.metaRow}>{missionExtendChoices(goal.maxMinutes).map(choice => <Button key={choice.minutes} compact secondary title={choice.label} accessibilityLabel={choice.spoken} disabled={locked}
            onPress={() => { setExtendOpen(false); send("extend", "Time extension", { minutes: choice.minutes }); }} />)}</View>
        </View> : null}
      </Disclosure> : null}

      <Section title="Product outcome">
        {goal.outcomes.length ? goal.outcomes.map((outcome, index) => <View key={`${outcome.at}/${index}`} style={s.record}>
          <Text style={t.strong}>{ownerOutcomeLabel(outcome, OUTCOME_LABELS[outcome.result])} (human assessment)</Text>
          <Text style={t.note}>Revision {outcome.revision} · {shortDate(outcome.at)}</Text>
          <Clamp text={outcome.summary} lines={3} />
          <Text style={t.note}>Evidence</Text>
          <Clamp text={outcome.evidence} lines={3} />
        </View>) : <Text style={t.note}>Not assessed yet.</Text>}
        {provisional ? <Text style={t.note}>{ASSESSMENT_LABEL}. Only your assessment can record the goal as achieved.</Text> : null}
        {outcomeParts({ provisional, stopped: goalStopped(goal), role: me?.role, reason: goal.reason }).map(part => part === "reason" ? <Text key={part} style={t.warning}>{goal.reason}</Text>
          : part === "provisional-stop" ? <ProvisionalStop key={`${part}-${goal.outcomes.length}`} reason={goal.reason ?? ""} disabled={!controls.outcome || locked} busy={request.busy}
            onSubmit={value => send("outcome", "Your outcome assessment", verdictId ? { ...value, verdictId } : value)} />
          : part === "outcome-form" ? <OutcomeForm key={`${part}-${goal.outcomes.length}`} disabled={!controls.outcome || locked} busy={request.busy} onSubmit={value => send("outcome", "Your outcome assessment", provisional && verdictId ? { ...value, verdictId } : value)} />
          : <Text key={part} style={t.note}>Assess once the goal stops.</Text>)}
      </Section>

      <Disclosure title="Desired outcome and success criteria">
        <Clamp text={goal.objective} />
        <Text style={t.label}>Success criteria</Text>
        <Clamp text={goal.successCriteria} lines={4} />
        <Text style={t.note}>Only your assessment sets the outcome.</Text>
      </Disclosure>

      <GoalCriteriaPanel connection={connection} goalId={id} stamp={goal.updatedAt} checks={me?.projects?.find(value => value.id === goal.projectId)?.team?.checks ?? []} canEdit={fresh && me?.role === "owner"} />

      <Disclosure title="Work limits">
        <Text style={t.body}>{goal.maxRuns !== undefined ? `${goal.cycles.length}/${goal.maxRuns} cycles` : `${goal.cycles.length} cycles (standing)`} · {goal.memberCount}/{goal.maxMembers} agents · Workers {goal.activeTeamId ? workerStatus(activeTeam ?? { parallelism: goal.parallelism }) : "Agent-managed"}</Text>
        <Text style={t.note}>{goal.standing ? `Standing goal · repeats every ${goal.standing.cadenceMinutes} minutes.` : `Deadline ${shortDate(goal.deadlineAt)}: ${goal.maxMinutes} minutes from creation${goal.ceilingAt ? ` · ceiling ${shortDate(goal.ceilingAt)}` : ""}. Pausing does not extend it.`}</Text>
      </Disclosure>

      <Disclosure title="Reported numbers">
        {curves.length ? curves.map(value => <CurveRow key={value.key} curve={value} />) : curve.data || curve.loading ? <Text style={t.note}>{curve.loading ? "Loading…" : NO_NUMBERS_NOTE}</Text> : null}
        {curve.data ? omittedText(curve.data).map(line => <Text key={line} style={t.note}>{line}</Text>) : null}
        {!curve.data && !curve.loading ? <Text style={t.warning}>The reported numbers could not be loaded.</Text> : null}
        {curves.length ? <Text style={t.note}>Numbers reported by the goal’s checks, one point per cycle. A cycle with no point reported none.</Text> : null}
      </Disclosure>

      <Disclosure title={`Previous cycles (${previous.length})`}>
        {previous.length ? previous.map(cycle => <View key={cycle.teamId} style={s.record}>
          <Text style={t.strong}>Cycle {cycle.cycle}{cycle.brief ? ` · ${cycle.brief.title}` : ""}</Text>
          <RunPill label={TEAM_LABELS[cycle.status as TeamStatus] ?? cycle.status} tone={cycle.status in TEAM_LABELS ? teamTone(cycle.status as TeamStatus) : "muted"} />
          <Text style={t.note}>Goal revision {cycle.goalRevision} · {cycle.memberCount} members · {shortDate(cycle.startedAt)}</Text>
          {cycle.reason ? <Clamp text={cycle.reason} lines={3} /> : null}
          {cycle.assessment ? <CycleAssessment assessment={cycle.assessment} teamId={cycle.teamId} connection={connection} goalId={id} /> : null}
          {cycle.branch ? <Text selectable style={t.mono}>{cycle.branch}</Text> : null}
          <Button compact title="Review team" secondary onPress={() => openTeam(cycle.teamId)} />
        </View>) : <Text style={t.note}>No earlier cycles recorded.</Text>}
      </Disclosure>

      <TeamUsageCard usage={goal.usage} enabled={me?.usage?.enabled === true} title="Goal spend" />

      {goal.tasks?.length ? <Disclosure title={`Tasks (${goal.tasks.length})`}>
        <Text style={t.strong}>Total <MoneyText value={goal.tasks.reduce((total, task) => ({
          usd: total.usd + (task.usage?.usd ?? 0), unpriced: total.unpriced + (task.usage?.unpriced ?? 0), unmeasured: total.unmeasured + (task.usage ? 0 : 1),
        }), { usd: 0, unpriced: 0, unmeasured: 0 })} />{goal.tasks.some(task => !task.usage) ? <Text style={t.note}>  {goal.tasks.filter(task => !task.usage).length} unmeasured</Text> : null}</Text>
        {goal.tasks.map(task => <Pressable key={`${task.teamId}/${task.taskId}`} accessibilityRole="button" accessibilityLabel={`Open ${task.title}`} onPress={() => openTeam(task.teamId)} hitSlop={5}
          style={({ pressed }) => [s.taskRow, pressed && s.taskPressed]}>
          <View style={s.taskMain}><Text style={s.taskTitle} numberOfLines={2}>{task.title}</Text><CostLine usage={task.usage} /></View>
          <Glyph name="forward" size={12} color={theme.colors.mutedInk} />
        </Pressable>)}
      </Disclosure> : null}

      <Disclosure title="Scope and evidence">
        <Text style={t.label}>Allowed files and folders</Text>
        {goal.allowedPaths.map(path => <Text key={path} style={t.mono}>{path === "." ? ". (entire project)" : path}</Text>)}
        {goal.nonGoals.length ? <><Text style={t.label}>Non-goals</Text>{goal.nonGoals.map((value, index) => <Text key={index} style={t.body}>• {value}</Text>)}</> : null}
        <Text style={t.label}>Provided evidence</Text>
        {goal.evidence.length ? goal.evidence.map((value, index) => <Text key={index} selectable style={t.body}>• {value}</Text>) : <Text style={t.note}>No external evidence was supplied.</Text>}
        <Disclosure title="Recorded agents and data use"><LineupView lineup={goal.lineup} /></Disclosure>
      </Disclosure>

      {goal.steering.length ? <Disclosure title="Your directions">
        {goal.steering.map((entry, index) => <View key={`${entry.at}/${index}`} style={s.record}><Text style={t.note}>Revision {entry.revision} · {shortDate(entry.at)}</Text><Clamp text={entry.text} lines={3} /></View>)}
      </Disclosure> : null}

      {goal.events.length ? <Disclosure title={`Goal history (${goal.events.length})`}>
        {[...goal.events].reverse().map((event, index) => <Text key={`${event.at}/${index}`} style={t.note}>{shortDate(event.at)} · {event.text}</Text>)}
      </Disclosure> : null}

    </ScrollView>
    <View style={s.dock} onLayout={(event) => setDockHeight(event.nativeEvent.layout.height)}>
      <SteerBox value={direction} onChange={setDirection} dictation={dictation} placeholder="Update the goal’s direction or add evidence…"
        enabled={controls.steer && !locked} busy={request.busy}
        note={me?.role === "viewer" ? "View only."
          : goal.status === "paused" ? !expired ? "Resume to steer." : me?.role === "owner" ? "The time limit has passed. Extend time, then resume to steer." : "This goal’s time limit has passed. An owner can extend it."
            : !["running", "needs-input"].includes(goal.status) ? goal.status === "achieved" ? "The achieved outcome was recorded by a person." : "This goal will start no further cycles. Start a new goal to approve further changes." : undefined}
        onSend={() => { const text = direction.trim(); if (text) send("steer", "Direction", { text }); }} />
    </View>
    <RequestStatus request={request} bottom={dockHeight + 10} canRetry={fresh && me?.role !== undefined && me.role !== "viewer" && (me.role === "owner" || /\/(steer|outcome)$/.test(request.pending?.path ?? ""))} />
  </View>;
}

function CycleAssessment({ assessment, teamId, connection, goalId }: { assessment: GoalAssessment; teamId: string; connection: Connection; goalId: string }) {
  return <View style={s.record}>
    <Text style={t.strong}>{ASSESSMENT_LABEL}</Text>
    <Text style={t.body}>{resultText(assessment)}</Text>
    <Text style={t.note}>{countsText(assessment.counts)}</Text>
    <CycleCriteria connection={connection} goalId={goalId} teamId={teamId} verdictId={assessment.verdictId} />
  </View>;
}

function ProvisionalStop({ reason, disabled, busy, onSubmit }: { reason: string; disabled: boolean; busy: boolean; onSubmit: (value: { result: GoalResult; summary: string; evidence: string; continue?: boolean }) => void }) {
  const [summary, setSummary] = useState("");
  const [evidence, setEvidence] = useState("");
  const ready = Boolean(summary.trim() && evidence.trim());
  const value = { summary: summary.trim(), evidence: evidence.trim() };
  return <View style={s.record}>
    <Card attention><Text style={t.warning}>{reason}</Text></Card>
    <Text style={t.label}>Your assessment</Text>
    <TextInput accessibilityLabel="Your assessment" value={summary} onChangeText={setSummary} editable={!disabled} multiline maxLength={4000} style={[t.input, t.multiline]} />
    <Text style={t.label}>Evidence for your assessment</Text>
    <TextInput accessibilityLabel="Evidence for your assessment" value={evidence} onChangeText={setEvidence} editable={!disabled} multiline maxLength={8000} style={[t.input, t.multiline]} />
    <View style={s.metaRow}>
      <Button compact busy={busy} title="Achieved" disabled={disabled || !ready} onPress={() => onSubmit({ result: "achieved", ...value })} />
      <Button compact secondary title="Not achieved, continue" disabled={disabled || !ready} onPress={() => onSubmit({ result: "not-achieved", ...value, continue: true })} />
    </View>
    <Text style={t.note}>To record not achieved without continuing, or inconclusive, use “Record your assessment” below.</Text>
  </View>;
}

function OutcomeForm({ disabled, busy, onSubmit }: { disabled: boolean; busy: boolean; onSubmit: (value: { result: GoalResult; summary: string; evidence: string }) => void }) {
  const [result, setResult] = useState<GoalResult>("inconclusive");
  const [summary, setSummary] = useState("");
  const [evidence, setEvidence] = useState("");
  return <Disclosure title="Record your assessment">
    <Choices values={["achieved", "not-achieved", "inconclusive"] as const} selected={result} label={value => OUTCOME_LABELS[value]} disabled={disabled} onSelect={setResult} />
    <Text style={t.label}>Assessment</Text>
    <TextInput accessibilityLabel="Assessment" value={summary} onChangeText={setSummary} editable={!disabled} multiline maxLength={4000} style={[t.input, t.multiline]} />
    <Text style={t.label}>Evidence for your assessment</Text>
    <TextInput accessibilityLabel="Evidence for your assessment" value={evidence} onChangeText={setEvidence} editable={!disabled} multiline maxLength={8000}
      placeholder="Measured results, review notes, or links supporting your conclusion…" placeholderTextColor={theme.colors.placeholder} style={[t.input, t.multiline]} />
    <Button compact busy={busy} title="Record assessment" disabled={disabled || !summary.trim() || !evidence.trim()} onPress={() => onSubmit({ result, summary: summary.trim(), evidence: evidence.trim() })} />
  </Disclosure>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  overlayRoot: { position: "relative" },
  empty: { padding: 30, gap: 15, alignItems: "center" },
  titleBlock: { paddingBottom: 4, gap: 8 },
  metaRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  body: { paddingHorizontal: 16, paddingTop: 2, gap: 10, paddingBottom: 24 },
  extend: { gap: 6 },
  record: { gap: 4, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  dock: { gap: 6, paddingHorizontal: 12, paddingTop: 6, paddingBottom: 10 },
  taskRow: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 54, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  taskMain: { flex: 1, gap: 2 },
  taskTitle: { fontSize: 15, lineHeight: 21, fontWeight: "600", color: theme.colors.ink },
  taskPressed: { opacity: 0.55 },
});
