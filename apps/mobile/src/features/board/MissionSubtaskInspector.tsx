import { useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import {
  api, connectionKey, getMissionProgress,
  type Connection, type Me, type Mission, type MissionProgressCheck, type MissionProgressLinkedChild, type MissionProgressMember, type MissionSubtask,
} from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { FloatingNotice } from "../../components/FloatingNotice";
import { Card, Chip, LiveStatus, Segmented, TopBar } from "../../components/Glass";
import { StatusIcon } from "../../components/Icon";
import type { StatusKind } from "../../status";
import { theme } from "../../theme";
import { ROLE_NAMES, shortDate, TEAM_LABELS } from "../teams/model";
import { Clamp, Disclosure, Section, t } from "../teams/parts";
import { TeamEvidenceSection } from "../teams/TeamEvidenceSection";
import { missionSubtaskLabel } from "./model";
import {
  compactAssignments, finalEvidenceOf, recordedLabel, resolveMissionChild, subtaskMetaLine, unlinkedChildText, workerTone,
  type ResolvedMissionChild,
} from "./mission-subtask-model";

type Tab = "entries" | "status";

const SUBTASK_KIND: Record<MissionSubtask["status"], StatusKind> = { done: "done", running: "progress", blocked: "blocked", cancelled: "cancelled", queued: "todo" };
const CHECK_KIND: Record<MissionProgressCheck["status"], StatusKind> = { running: "progress", passed: "done", failed: "blocked", interrupted: "stopped" };

export function MissionSubtaskInspector({ connection, missionId, subtaskId }: { connection: Connection; missionId: string; subtaskId: string }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const missionPoll = usePoll(async () => {
    const [mission, me] = await Promise.all([api<Mission>(connection, `/missions/${missionId}`), api<Me>(connection, "/me")]);
    return { mission, me };
  }, 5000, [connection, missionId]);
  const [progressError, setProgressError] = useState("");
  const progressPoll = usePoll(async () => {
    try {
      const page = await getMissionProgress(connection, missionId);
      setProgressError("");
      return page.missionId === missionId ? page.snapshot : null;
    } catch (error) {
      setProgressError(error instanceof Error ? error.message : "Request failed.");
      throw error;
    }
  }, 4000, [connection, missionId]);
  const [chosenTab, setChosenTab] = useState<Tab | null>(null);

  const back = () => router.canGoBack() ? router.back() : router.replace({ pathname: "/mission/[id]", params: { id: missionId, machine } });
  const refresh = () => { void missionPoll.refresh(); void progressPoll.refresh(); };
  const top = <TopBar backLabel="Mission" onBack={back} right={<LiveStatus online={missionPoll.online && progressPoll.online} loading={missionPoll.loading} seen={missionPoll.seen} stale={missionPoll.stale || progressPoll.stale} />} />;
  const mission = missionPoll.data?.mission;
  const subtask = mission?.subtasks.find(item => item.id === subtaskId);

  if (!mission || !subtask) return <View style={s.fill}>
    {top}
    <View style={s.empty}>
      {missionPoll.loading ? <ActivityIndicator color={theme.colors.forest} /> : null}
      <Text style={t.note}>{missionPoll.loading ? "Loading…" : mission ? "This subtask is no longer part of the mission." : "Could not load the mission."}</Text>
      {!missionPoll.loading && !mission ? <Button compact secondary title="Retry" onPress={refresh} /> : null}
    </View>
  </View>;

  const me = missionPoll.data?.me;
  const repoName = (projectId: string) => me?.projects?.find(project => project.id === projectId)?.name ?? projectId;
  const titleOf = (id: string) => mission.subtasks.find(item => item.id === id)?.title ?? id;
  const resolved = resolveMissionChild(mission.id, subtask, progressPoll.data ?? undefined, { progressError, progressLoading: progressPoll.loading });
  const teamId = resolved.kind === "linked" ? resolved.verifiedTeamId : undefined;
  const tab: Tab = teamId ? chosenTab ?? "entries" : "status";
  const openTeam = () => { if (teamId) router.push({ pathname: "/team/[id]", params: { id: teamId, machine } }); };
  const openSession = (sessionId: string) => router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } });
  const label = missionSubtaskLabel(subtask.status);

  return <View style={s.fill}>
    {top}
    <FloatingNotice position="top" offset={58} message={missionPoll.stale ? "Offline · last received state." : null} />
    <ScrollView style={s.fill} contentContainerStyle={s.body}
      refreshControl={<RefreshControl refreshing={missionPoll.refreshing} onRefresh={refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.head}>
        <Text style={s.crumb} numberOfLines={1}>{mission.title} · subtask</Text>
        <Text style={t.title} numberOfLines={3}>{subtask.title}</Text>
        <View style={s.chips}>
          <Chip kind={SUBTASK_KIND[subtask.status]} label={label} tone={subtask.status === "blocked" ? "error" : undefined} accessibilityLabel={`Subtask state: ${label}`} />
          {resolved.kind === "linked" ? <Chip label={`Team ${TEAM_LABELS[resolved.child.status] ?? resolved.child.status}`} /> : null}
        </View>
        <Text style={t.note}>{subtaskMetaLine(subtask, repoName(subtask.repoProjectId), titleOf)}</Text>
        {teamId ? <Button compact secondary glyph="forward" title="Open team" onPress={openTeam} /> : null}
      </View>

      {teamId ? <Segmented value={tab} onChange={setChosenTab} options={[
        { value: "entries", label: "Entries" },
        { value: "status", label: "Workers and checks" },
      ]} /> : null}

      {tab === "entries" && teamId && resolved.kind === "linked" ? <View>
        <Text style={[t.note, s.gapTop]}>Blackboard entries for subteam {teamId.slice(0, 8)}. Entry sequence numbers count blackboard entries, separate from mission progress.</Text>
        <TeamEvidenceSection connection={connection} team={{ id: teamId, members: resolved.child.assignments }} onOpenSession={openSession} title="Entries" />
      </View> : <ChildStatus resolved={resolved} subtask={subtask} />}

      {subtask.objective ? <Section title="Objective"><Clamp text={subtask.objective} lines={5} /></Section> : null}
    </ScrollView>
  </View>;
}

function ChildStatus({ resolved, subtask }: { resolved: ResolvedMissionChild; subtask: MissionSubtask }) {
  if (resolved.kind !== "linked") {
    const evidence = finalEvidenceOf(subtask);
    return <View style={s.gapTop}>
      {resolved.kind === "loading" ? <ActivityIndicator style={s.loader} color={theme.colors.forest} /> : null}
      <Text style={resolved.kind === "mismatched" || resolved.kind === "missing" ? t.warning : t.note}>{unlinkedChildText(resolved)}</Text>
      {evidence?.reason ? <Text style={t.note}>Final reason: {evidence.reason}</Text> : null}
      {evidence?.headCommit ? <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">Final head {evidence.headCommit}</Text> : null}
    </View>;
  }
  return <LinkedChild child={resolved.child} />;
}

function LinkedChild({ child }: { child: MissionProgressLinkedChild }) {
  const { active, finished } = compactAssignments(child.assignments);
  return <View>
    <Text style={[t.note, s.gapTop]}>Subteam {child.runId.slice(0, 8)} · {TEAM_LABELS[child.status] ?? child.status} · revision {child.revision}</Text>
    {child.assignmentsTruncated || child.checksTruncated ? <Text style={t.warning}>The snapshot leaves out some older assignments or checks. Open the team for full records.</Text> : null}
    <Section title="Active assignments" count={active.length}>
      {active.length ? <Card style={s.listCard}>
        {active.map(({ member, priorAttempts }, index) => <View key={member.memberId} style={[s.item, index > 0 && s.rule]}>
          <AssignmentLine member={member} />
          {priorAttempts.map(prior => <Text key={prior.memberId} style={t.note}>
            Earlier attempt · {prior.recordedStatus} · rev {prior.revision}{prior.exitConfirmedAt ? ` · exited ${shortDate(prior.exitConfirmedAt)}` : ""}
          </Text>)}
        </View>)}
      </Card> : <Text style={t.note}>No active assignments on this revision.</Text>}
    </Section>
    {finished.length ? <Disclosure title={`Finished (${finished.length})`}>
      {finished.map(member => <View key={member.memberId} style={s.finished}>
        <AssignmentLine member={member} />
        {member.exitConfirmedAt ? <Text style={t.note}>Exit confirmed {shortDate(member.exitConfirmedAt)}</Text> : null}
      </View>)}
    </Disclosure> : null}
    <Section title="Host checks" count={child.checks.length}>
      {child.checks.length ? <Card style={s.listCard}>
        {child.checks.map((check, index) => <View key={`${check.startedAt}/${index}`} style={[s.checkRow, index > 0 && s.rule]}
          accessible accessibilityLabel={`Check ${check.status}, revision ${check.revision}${check.exitCode !== undefined && check.exitCode !== null ? `, exit ${check.exitCode}` : ""}`}>
          <StatusIcon kind={CHECK_KIND[check.status]} size={15} />
          <View style={s.fill}>
            <Text style={check.status === "failed" ? t.error : t.strong}>{check.status} · rev {check.revision}{check.round !== undefined ? ` · round ${check.round}` : ""}{check.exitCode !== undefined && check.exitCode !== null ? ` · exit ${check.exitCode}` : ""}</Text>
            <Text style={t.note}>{check.headCommit ? `${check.headCommit.slice(0, 8)} · ` : ""}{shortDate(check.finishedAt ?? check.startedAt)}</Text>
          </View>
        </View>)}
      </Card> : <Text style={t.note}>No host checks recorded for this revision yet.</Text>}
    </Section>
  </View>;
}

function AssignmentLine({ member }: { member: MissionProgressMember }) {
  const tone = workerTone(member.workerStatus);
  return <View style={s.assignment}>
    <Text style={t.strong} numberOfLines={1}>{ROLE_NAMES[member.role] ?? member.role}{member.taskId ? ` · ${member.taskId}` : ""}</Text>
    <View style={s.chips}>
      <Chip label={`recorded ${recordedLabel(member)}`} tone={recordedLabel(member) !== member.recordedStatus ? "attention" : undefined} />
      <Chip kind={tone === "live" ? "progress" : undefined} label={`worker ${member.workerStatus}`} tone={tone === "error" ? "error" : tone === "attention" ? "attention" : undefined} />
      <Chip label={`rev ${member.revision}`} />
    </View>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  empty: { padding: 30, gap: 14, alignItems: "center" },
  body: { paddingHorizontal: 16, paddingBottom: 28, gap: 10 },
  head: { gap: 8, paddingBottom: 4 },
  crumb: { fontSize: 12, color: theme.colors.mutedInk },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  gapTop: { marginTop: 8, gap: 6 },
  loader: { paddingVertical: 10 },
  listCard: { padding: 0, gap: 0, overflow: "hidden" },
  item: { gap: 6, paddingHorizontal: 14, paddingVertical: 12 },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  assignment: { gap: 6 },
  finished: { gap: 4, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  checkRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 14, paddingVertical: 10 },
});
