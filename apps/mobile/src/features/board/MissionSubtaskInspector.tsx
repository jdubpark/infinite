import { useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import {
  api, connectionKey, getMissionProgress,
  type Connection, type Me, type Mission, type MissionProgressCheck, type MissionProgressLinkedChild, type MissionProgressMember, type MissionSubtask,
} from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { FloatingNotice } from "../../components/FloatingNotice";
import { LiveStatus, Segmented, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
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
    <FloatingNotice position="inline" message={missionPoll.stale ? "Offline · last received state." : progressPoll.stale && progressPoll.data ? "Last received subteam progress" : null} />
    <ScrollView style={s.fill} contentContainerStyle={s.body}
      refreshControl={<RefreshControl refreshing={missionPoll.refreshing} onRefresh={refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.head}>
        <Text style={t.title} accessibilityRole="header">{subtask.title}</Text>
        <Text style={s.crumb} numberOfLines={2}>{mission.title}</Text>
        <View style={s.statusLine}>
          <StatusIcon kind={SUBTASK_KIND[subtask.status]} size={theme.icon.action} />
          <Text accessibilityLabel={`Subtask state: ${label}`} style={[s.statusText, subtask.status === "blocked" && s.error]}>{label}</Text>
        </View>
        <Text style={s.note}>{subtaskMetaLine(subtask, repoName(subtask.repoProjectId), titleOf)}</Text>
        {teamId && resolved.kind === "linked" ? <Pressable accessibilityRole="button" onPress={openTeam} style={({ pressed }) => [s.openTeam, pressed && s.pressed]}>
          <Glyph name="people" size={theme.icon.action} color={theme.colors.forest} />
          <View style={s.fill}>
            <Text style={s.itemTitle}>Open team</Text>
            <Text style={s.note}>{TEAM_LABELS[resolved.child.status] ?? resolved.child.status}</Text>
          </View>
          <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
        </Pressable> : null}
      </View>

      {teamId ? <Segmented value={tab} onChange={setChosenTab} options={[
        { value: "entries", label: "Entries" },
        { value: "status", label: "Workers & checks" },
      ]} /> : null}

      {tab === "entries" && teamId && resolved.kind === "linked" ? <View>
        <Text style={[t.note, s.gapTop]}>Subteam {teamId.slice(0, 8)} · sequence counts blackboard entries</Text>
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
    {child.assignmentsTruncated || child.checksTruncated ? <Text style={t.warning}>Snapshot truncated. Open the team for full records.</Text> : null}
    <Section title="Active assignments" count={active.length}>
      {active.length ? <View>
        {active.map(({ member, priorAttempts }, index) => <View key={member.memberId} style={[s.item, index > 0 && s.rule]}>
          <AssignmentLine member={member} />
          {priorAttempts.length ? <Disclosure title={`Earlier attempts (${priorAttempts.length})`}>
            {priorAttempts.map(prior => <Text key={prior.memberId} style={s.note}>
              {prior.recordedStatus} · rev {prior.revision}{prior.exitConfirmedAt ? ` · exited ${shortDate(prior.exitConfirmedAt)}` : ""}
            </Text>)}
          </Disclosure> : null}
        </View>)}
      </View> : <Text style={t.note}>No active assignments on this revision.</Text>}
    </Section>
    {finished.length ? <Disclosure title={`Finished (${finished.length})`}>
      {finished.map(member => <View key={member.memberId} style={s.finished}>
        <AssignmentLine member={member} />
        {member.exitConfirmedAt ? <Text style={t.note}>Exit confirmed {shortDate(member.exitConfirmedAt)}</Text> : null}
      </View>)}
    </Disclosure> : null}
    <Section title="Host checks" count={child.checks.length}>
      {child.checks.length ? <View>
        {child.checks.map((check, index) => <View key={`${check.startedAt}/${index}`} style={[s.checkRow, index > 0 && s.rule]}
          accessible accessibilityLabel={`Check ${check.status}, revision ${check.revision}${check.exitCode !== undefined && check.exitCode !== null ? `, exit ${check.exitCode}` : ""}`}>
          <StatusIcon kind={CHECK_KIND[check.status]} size={theme.icon.small} />
          <View style={s.fill}>
            <Text style={check.status === "failed" ? t.error : t.strong}>{check.status} · rev {check.revision}{check.round !== undefined ? ` · round ${check.round}` : ""}{check.exitCode !== undefined && check.exitCode !== null ? ` · exit ${check.exitCode}` : ""}</Text>
            <Text style={t.note}>{check.headCommit ? `${check.headCommit.slice(0, 8)} · ` : ""}{shortDate(check.finishedAt ?? check.startedAt)}</Text>
          </View>
        </View>)}
      </View> : <Text style={t.note}>No host checks recorded for this revision.</Text>}
    </Section>
  </View>;
}

function AssignmentLine({ member }: { member: MissionProgressMember }) {
  const tone = workerTone(member.workerStatus);
  return <View style={s.assignment}>
    <Text style={s.itemTitle}>{ROLE_NAMES[member.role] ?? member.role}{member.taskId ? ` · ${member.taskId}` : ""}</Text>
    <Text style={s.note}>
      <Text style={recordedLabel(member) !== member.recordedStatus && s.attention}>Recorded {recordedLabel(member)}</Text>
      {" · "}<Text style={tone === "error" ? s.error : tone === "attention" ? s.attention : tone === "live" ? s.live : undefined}>Worker {member.workerStatus}</Text>
      {` · rev ${member.revision}`}
    </Text>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  empty: { padding: theme.space.block, gap: theme.space.inset, alignItems: "center" },
  body: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.roomy, gap: theme.space.compact },
  head: { gap: theme.space.compact, paddingBottom: theme.space.tight },
  crumb: { ...theme.type.label, color: theme.colors.mutedInk },
  statusLine: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  statusText: { flex: 1, ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  note: { ...theme.type.label, color: theme.colors.mutedInk },
  error: { color: theme.colors.error },
  attention: { color: theme.colors.warningInk },
  live: { color: theme.colors.forest },
  openTeam: { minHeight: theme.size.field, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  gapTop: { marginTop: theme.space.compact, gap: theme.space.iconGap },
  loader: { paddingVertical: theme.space.row },
  item: { gap: theme.space.iconGap, paddingVertical: theme.space.row },
  itemTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  assignment: { gap: theme.space.iconGap },
  finished: { gap: theme.space.tight, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  checkRow: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row },
});
