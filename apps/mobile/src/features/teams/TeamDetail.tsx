import { useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import { searchAttempts } from "@infinite/attention";
import { api, connectionKey, listSessions, type Board as BoardData, type BoardItem, type Connection, type Me } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { useLive } from "../../api/useLive";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { Card, Chip, GlassButton, GroupHeader, LiveStatus, ProgressBar, Segmented, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { FloatingNotice } from "../../components/FloatingNotice";
import { HaltBanner } from "../halt/HaltBanner";
import { FuseBanner } from "../halt/FuseBanner";
import type { StatusKind } from "../../status";
import { theme } from "../../theme";
import { useDockLayout } from "../../components/keyboard";
import { FormScrollView } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import {
  directionSourceLabel, MEMBER_LABELS, memberKind, memberPlace, newer, openDecisions, pendingApprovals, ROLE_NAMES, shortDate, TEAM_LABELS, taskGroups, taskKind, canContinueBlockedTeam, teamControls, teamKind, teamPhases, teamProgress, workerStatus,
  type ModelProfile, type PhaseState, type TeamCheck, type TeamDecision, type TeamMember, type TeamTask, type TeamView,
} from "./model";
import { Clamp, Disclosure, LinearChip, LinearIssueDetail, LineupView, ProfileLine, providerName, RunDock, Section, SteerBox, t } from "./parts";
import { DecisionOptions, OutcomeNote, RecommendationBlock } from "./Recommendation";
import { useRunRequest } from "./useRunRequest";
import { AgentApproval } from "./TeamApprovals";
import { TeamEvidenceSection } from "./TeamEvidenceSection";
import { TeamOverviewGroups } from "./TeamOverviewGroups";
import { TeamUsageCard } from "./TeamUsage";
import { AgentLog, UnderstandingSummary } from "./TeamSummary";
import { memberScreenNotices, partitionMobileRoster } from "./inspector-model";
import { orderedMembers } from "./summary";
import { CostLine, RatingControl, RubricLine } from "../cost/parts";
import { useTaskRating } from "../cost/useCost";
import { MissionManagedLine } from "../board/MissionManagedLine";
import { Attempts } from "../board/Attempts";
import { attemptLabel, attemptsOf, findBoardItem } from "../board/model";

type Tab = "overview" | "tasks" | "agents" | "activity";
const CHECK_KIND: Record<TeamCheck["status"], StatusKind> = { running: "progress", passed: "done", failed: "blocked", interrupted: "stopped" };
const live = (member: TeamMember) => member.status === "running" || member.status === "waiting";

export function TeamDetail({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const poll = useLive<TeamView>(connection, {
    topics: ["teams"], intervalMs: 2000, deps: [id],
    load: () => api<TeamView>(connection, `/teams/${id}`),
    select: (topic, payload) => topic === "teams" ? (payload as { teams: TeamView[] }).teams.find(team => team.id === id) : undefined,
  });
  const rating = useTaskRating(connection, id, poll.refresh);
  const { data: me } = usePoll(() => api<Me>(connection, "/me"), 10000, [connection]);
  const sessionsPoll = usePoll(() => listSessions(connection), 4000, [connection]);
  const sessions = sessionsPoll.data;
  const boardPoll = usePoll(() => api<BoardData>(connection, "/board").then(value => ({ items: value.items, at: Date.now() })).catch(() => ({ items: [] as BoardItem[], at: Date.now() })), 4000, [connection]);
  const [recorded, setRecorded] = useState<TeamView | null>(null);
  const team = poll.data ? newer(recorded, poll.data) : recorded;
  const [direction, setDirection] = useState("");
  const [tab, setTab] = useState<Tab>("overview");
  const [agentId, setAgentId] = useState("");
  const [finishedOpen, setFinishedOpen] = useState(false);
  const [agentStale, setAgentStale] = useState(false);
  const layout = useDockLayout();
  const [taskId, setTaskId] = useState("");
  const request = useRunRequest<TeamView>(connection, `${machine}/team/${id}`, {
    accepted: (result, sent) => { setRecorded(result); if (sent.path.endsWith("/steer") || sent.path.endsWith("/continue")) setDirection(""); poll.refresh(); },
    refused: poll.refresh,
  });
  const fresh = poll.online;
  const dictation = useDictation({
    connection,
    value: direction,
    onChange: setDirection,
    maxLength: 8000,
    disabled: !team || !teamControls(team, me?.role, fresh).steer || request.busy || Boolean(request.pending),
  });
  function back() {
    if (router.canGoBack()) router.back();
    else router.replace({ pathname: "/(tabs)/sessions", params: { machine, view: "teams" } });
  }
  const openSession = (sessionId: string) => router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } });
  const owns = me?.role === "owner" && team && !team.goal && !team.missionId && team.status !== "cancelled";
  const top = <TopBar onLayout={layout.onHeaderLayout} backLabel="Teams" onBack={back} right={<LiveStatus online={fresh} loading={poll.loading} seen={poll.seen} stale={poll.stale} />} />;
  if (!team) return <View style={s.fill}>{top}<FloatingNotice position="inline" message={poll.stale ? "Can't reach this machine." : null} actions={poll.stale ? <Button compact title="Refresh" secondary onPress={poll.refresh} /> : null} /><View style={s.empty}><ActivityIndicator /><Text style={t.note}>{poll.loading ? "Loading…" : "Could not load the team."}</Text></View></View>;

  const controls = teamControls(team, me?.role, fresh);
  const offered = teamControls(team, me?.role, true);
  const canContinue = canContinueBlockedTeam(team, me?.role);
  const offerResume = (team.status === "paused" || team.resumable) && !team.deliveryReceipt && !canContinue;
  const board = boardPoll.data?.items ?? [];
  const boardNow = boardPoll.data?.at ?? 0;
  const boardItem = findBoardItem(board, "team", id);
  const attempts = boardItem ? attemptsOf(board, boardItem) : [];
  const attemptChip = boardItem ? attemptLabel(boardItem) : undefined;
  const cancelOrphan = !owns && offered.cancel && team.status === "blocked";
  const cancelAlert = (body: string) => Alert.alert("Cancel this team?", body, [
    { text: "Keep running", style: "cancel" },
    { text: "Cancel team", style: "destructive", onPress: () => send("/cancel", "Cancellation") },
  ]);
  const continuationEligible = team.status === "blocked" && team.continuable === true && !team.goal && !team.missionId && !team.deliveryReceipt && !team.pullRequest;
  const locked = request.busy || Boolean(request.pending);
  const decisions: TeamDecision[] = team.missionId ? [] : openDecisions(team);
  const listed = new Map((sessions ?? []).map(session => [session.id, session]));
  const project = me?.projects?.find(value => value.id === team.projectId)?.name ?? team.projectId;
  const send = (path: string, label: string, fields?: Record<string, string | number>) => request.send(`/teams/${id}${path}`, label, team.revision, fields);
  const rawRoster = partitionMobileRoster(team.members, team.revision);
  const memberById = new Map(team.members.map(member => [member.memberId, member]));
  const replacedByMap = new Map(
    [...rawRoster.active, ...rawRoster.finished]
      .filter(entry => entry.replacedByMemberId)
      .map(entry => [entry.member.memberId, entry.replacedByMemberId!]),
  );
  const activeIds = new Set(rawRoster.active.map(entry => entry.member.memberId));
  const members = orderedMembers(team.members, team.revision);
  const current = members.filter(member => member.revision === team.revision);
  const activeRosterMembers = members.filter(member => activeIds.has(member.memberId));
  const finishedRosterMembers = members.filter(member => !activeIds.has(member.memberId));
  const isFailedOrStopped = (member: TeamMember) =>
    member.status === "stopped" || member.status === "unavailable" || Boolean(member.stoppedReason) || Boolean(member.stalledAt);
  const approvals = pendingApprovals(team, sessions ?? []);
  const coordinatorHandling = current.filter(member => live(member) && listed.get(member.sessionId)?.attention.state === "needs-you").length - approvals.length;
  const working = current.filter(live);
  const { kind, fraction } = teamKind(team, approvals.length);
  const coordinator = current.find(member => member.role === "project-manager");
  const coordinatorNow = coordinator ? listed.get(coordinator.sessionId)?.attention.now : undefined;
  const latest = coordinatorNow || team.events.at(-1)?.text;
  const checksNow = team.checks.filter(check => check.revision === team.revision);
  const failedChecks = checksNow.filter(check => check.status === "failed").length;
  const { done, total } = teamProgress(team);
  const profileOf = (member?: TeamMember, task?: TeamTask): ModelProfile | undefined => member?.modelProfile
    ?? [...(team.lineup?.implementers ?? []), ...(team.lineup?.escalations ?? [])].find(value => value.id === task?.agentProfileId);
  const agentLabel = (member: TeamMember) => member.modelProfile?.label ?? providerName(member.provider ?? team.provider);
  const personOwned = new Set(approvals.map(item => item.member.memberId));
  const coordinatorOwned = (member: TeamMember) => member.revision === team.revision && live(member) && listed.get(member.sessionId)?.attention.state === "needs-you" && !personOwned.has(member.memberId);
  const agentState = (member: TeamMember) => personOwned.has(member.memberId) ? "attention" as const : coordinatorOwned(member) || member.status === "running" ? "live" as const : undefined;
  const approvalCard = ({ member, session }: (typeof approvals)[number]) => <AgentApproval key={`${member.memberId}/${session.attention.prompt?.id ?? "open"}`} connection={connection} member={member} me={me ?? null}
    agent={agentLabel(member)} provider={member.modelProfile?.provider ?? member.provider ?? team.provider}
    decision={[...(team.permissionDecisions ?? [])].reverse().find(item => item.targetSessionId === member.sessionId && item.promptId === session.attention.prompt?.id)}
    onOpenSession={() => openSession(member.sessionId)} />;
  const taskOf = (member: TeamMember) => team.tasks.find(task => task.id === member.taskId);
  const work = (member: TeamMember) => {
    const task = taskOf(member)?.title;
    if (task) return task;
    const title = member.title.replace(/^[a-z-]+:\s*/, "");
    return title === team.title ? "" : title;
  };
  const showAgent = (member: TeamMember) => {
    setTab("agents");
    setAgentId(member.memberId);
    if (!activeIds.has(member.memberId)) setFinishedOpen(true);
  };
  const answered = team.decisions.filter(decision => decision.answer != null);
  const lead = team.lineup?.coordinator;
  const searches = searchAttempts(team);

  const agentRow = (member: TeamMember) => {
    const open = agentId === member.memberId;
    const session = listed.get(member.sessionId);
    const approval = approvals.find(item => item.member.memberId === member.memberId);
    const workTitle = work(member);
    const notices = memberScreenNotices(member);
    const place = memberPlace(member);
    const accessibilityParts = [
      `${ROLE_NAMES[member.role]}${workTitle ? `, ${workTitle}` : ""}`,
      MEMBER_LABELS[member.status] ?? member.status,
      place === "Sprite" ? "Runs in a Sprite" : place ? "Runs on the host" : undefined,
      ...notices.map(notice => notice.text),
      member.stoppedReason ? `Stopped: ${member.stoppedReason}` : undefined,
      `${open ? "Hide" : "Show"} log`,
    ].filter(Boolean);
    return <View key={member.memberId}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={accessibilityParts.join(". ")}
        onPress={() => setAgentId(open ? "" : member.memberId)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
        <Avatar label={agentLabel(member)} provider={member.modelProfile?.provider ?? member.provider ?? team.provider} size={theme.size.avatarMedium} state={agentState(member)} />
        <View style={s.main}>
          <View style={s.line}>
            <Text style={s.rowTitle} numberOfLines={1}>{ROLE_NAMES[member.role]}</Text>
            <StatusIcon kind={memberKind(member.status)} size={theme.icon.inline} />
            <Text style={s.state}>{MEMBER_LABELS[member.status] ?? member.status}</Text>
            {place ? <Text style={t.note}>{place}</Text> : null}
            {member.revision !== team.revision ? <Text style={t.note}>rev {member.revision}</Text> : null}
          </View>
          <Text style={t.note} numberOfLines={1}>{[workTitle, agentLabel(member)].filter(Boolean).join(" · ")}</Text>
          {coordinatorOwned(member) ? <Text style={t.note} numberOfLines={2}>{`Coordinator reviewing${session?.attention.now ? `: ${session.attention.now}` : ""}`}</Text>
            : session?.attention.now ? <Text style={[s.now, personOwned.has(member.memberId) && s.attentionText]} numberOfLines={2}>{session.attention.now}</Text> : null}
          {notices.map(notice => (
            <Text key={notice.kind} style={notice.tone === "error" ? t.error : t.warning} numberOfLines={2}>
              {notice.text}
            </Text>
          ))}
          {member.stoppedReason ? <Text style={t.warning} numberOfLines={2}>Stopped: {member.stoppedReason}</Text> : null}
        </View>
        <Glyph name={open ? "down" : "forward"} size={theme.icon.inline} color={theme.colors.mutedInk} />
      </Pressable>
      {open ? <>
        {approval ? <View style={s.approval}>{approvalCard(approval)}</View> : null}
        {(() => {
          const replacementId = replacedByMap.get(member.memberId);
          const replacement = replacementId && isFailedOrStopped(member) ? memberById.get(replacementId) : undefined;
          const replacementWork = replacement ? work(replacement) : "";
          return replacement ? <View style={s.approval}>
            <Button
              compact
              secondary
              glyph="forward"
              title="Jump to replacement"
              accessibilityLabel={`Jump to replacement ${ROLE_NAMES[replacement.role]}${replacementWork ? `, ${replacementWork}` : ""}`}
              onPress={() => showAgent(replacement)}
            />
          </View> : null;
        })()}
        <AgentLog connection={connection} member={member} live={live(member)} onOpen={() => openSession(member.sessionId)} onStaleChange={setAgentStale} />
      </> : null}
    </View>;
  };

  return <View style={s.fill} onLayout={layout.onLayout}>
    {top}
    <FormScrollView style={layout.record} dictation={dictation} contentContainerStyle={s.body}
      message={poll.stale ? "Offline · last received state. Controls paused." : agentStale ? "Agent screen may be stale." : null} stickyHeaderIndices={[1]}
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={poll.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.head}>
        <Text style={t.title} accessibilityRole="header">{team.title}</Text>
        <Text style={s.crumb}>{project}{team.goal ? ` · goal cycle ${team.goal.cycle}` : ""} · {shortDate(team.createdAt)}</Text>
        <View style={s.chips}>
          <Chip kind={kind} fraction={fraction} label={TEAM_LABELS[team.status]} tone={kind === "attention" || kind === "paused" ? "attention" : kind === "blocked" ? "error" : undefined} accessibilityLabel={`State: ${TEAM_LABELS[team.status]}`} />
          {attemptChip ? <Chip label={attemptChip} /> : null}
          <Chip icon={<Avatar label={lead?.label ?? providerName(team.provider)} provider={lead?.provider ?? team.provider} size={theme.size.avatarSmall} />} label={lead?.label ?? providerName(team.provider)} accessibilityLabel={`Lead: ${lead?.label ?? providerName(team.provider)}`} />
          <LinearChip tracking={team.linear} fresh={fresh} />
        </View>
        <HaltBanner connection={connection} place={{ projectIds: [team.projectId] }} role={me?.role} online={fresh} names={projectId => me?.projects?.find(value => value.id === projectId)?.name} />
        <FuseBanner connection={connection} projectId={team.projectId} role={me?.role} online={fresh} names={projectId => me?.projects?.find(value => value.id === projectId)?.name} />
        <Text style={s.workerStatus}>{workerStatus(team)}</Text>
        {team.linear?.reason ? <Text style={t.warning}>{team.linear.reason}</Text> : null}
      </View>
      <View style={s.sticky}>
        <Segmented value={tab} onChange={setTab} options={[
          { value: "overview", label: "Overview", count: decisions.length + approvals.length, attention: true },
          { value: "tasks", label: "Tasks", count: team.tasks.length },
          { value: "agents", label: "Agents", count: current.length },
          { value: "activity", label: "Activity" },
        ]} />
      </View>

      {tab === "overview" ? <View>
        {owns && offerResume ? <Button compact busy={Boolean(request.pending?.label === "Resume" && request.busy)} glyph="play" title="Resume" disabled={!controls.resume || locked} onPress={() => send("/resume", "Resume")} /> : null}
        {decisions.length || approvals.length ? <Section title="Needs you" count={decisions.length + approvals.length}>
          {decisions.map(decision => <DecisionCard key={decision.id} decision={decision} member={team.members.find(member => member.memberId === decision.memberId)}
            disabled={!controls.answer || locked} onAnswer={text => send(`/decisions/${decision.id}/answer`, "Answer", { text })} />)}
          {team.status === "paused" && decisions.length ? <Text style={t.note}>Resume to answer.</Text> : null}
          {approvals.map(approvalCard)}
        </Section> : null}
        <Card style={s.console}>
          {latest ? <View style={s.lead}>
            <Avatar label={lead?.label ?? providerName(team.provider)} provider={lead?.provider ?? team.provider} size={theme.size.avatarSmall} state={coordinator && live(coordinator) ? "live" : undefined} />
            <Text style={[t.body, s.fill]} numberOfLines={2}>{latest}</Text>
          </View> : null}
          {team.reason && !approvals.length && !sessionsPoll.loading ? <Text style={kind === "blocked" ? t.error : t.warning}>{team.reason}</Text> : null}
          <Disclosure title={`Progress · ${done}/${total} tasks · ${working.length}/${current.length} agents working${failedChecks ? ` · ${failedChecks} failed checks` : ""}`}>
            <PhaseTrack phases={teamPhases(team)} kind={kind} />
            <View style={s.stats}>
              <Stat icon={<ProgressBar done={done} total={total} width={theme.size.progressShort} />} value={total ? `${done}/${total}` : "—"} caption="Tasks" label={`${done} of ${total} tasks integrated`} />
              <Stat icon={<Glyph name="people" size={theme.icon.small} color={theme.colors.mutedInk} />} value={`${working.length}/${current.length}`} caption="Agents" label={`${working.length} of ${current.length} agents working`} onPress={() => setTab("agents")} />
              {checksNow.length ? <Stat icon={<StatusIcon kind={checksNow.some(check => check.status === "failed") ? "blocked" : "done"} size={theme.icon.inline} />} value={`${checksNow.filter(check => check.status === "passed").length}/${checksNow.length}`} caption="Checks" label={`${checksNow.filter(check => check.status === "passed").length} of ${checksNow.length} checks passed`} onPress={() => setTab("activity")} /> : null}
              <Text style={s.rev}>rev {team.revision}</Text>
            </View>
          </Disclosure>
          {owns ? <Disclosure title="Team actions">
            <View style={s.controls}>
              {!offerResume && offered.pause ? <Button compact busy={Boolean(request.pending?.label === "Pause" && request.busy)} secondary glyph="pause" title="Pause" disabled={!controls.pause || locked} onPress={() => send("/pause", "Pause")} /> : null}
              <Button compact busy={Boolean(request.pending?.label === "Cancellation" && request.busy)} secondary glyph="close" title="Cancel…" disabled={!controls.cancel || locked} onPress={() => Alert.alert("Cancel this team?", "Stops its agents. Work and evidence stay.", [
                { text: "Keep running", style: "cancel" },
                { text: "Cancel team", style: "destructive", onPress: () => send("/cancel", "Cancellation") },
              ])} />
            </View>
          </Disclosure> : team.goal || cancelOrphan ? <View style={s.controls}>
            {team.goal ? <Button compact secondary glyph="target" title={`Goal cycle ${team.goal.cycle}`} onPress={() => router.push({ pathname: "/goal/[id]", params: { id: team.goal!.id, machine } })} /> : null}
            {cancelOrphan ? <Button compact secondary glyph="close" title="Cancel…" busy={Boolean(request.pending?.label === "Cancellation" && request.busy)} disabled={!controls.cancel || locked}
              onPress={() => cancelAlert("Stops this blocked run. Work and evidence stay. A run still controlled by a live goal or mission cannot be cancelled here.")} /> : null}
          </View> : null}
        </Card>

        {attempts.length ? <Attempts attempts={attempts} current={id} machine={machine} now={boardNow} /> : null}
        {canContinue ? <Card style={s.gapTop}>
          <Text style={t.strong}>Continue this blocked run</Text>
          <Text style={t.note}>A fresh plan preserves the current work, linked issue, policies, and evidence. Required checks still apply. If delivery is uncertain, retry the same request instead of starting another.</Text>
          <Text style={t.label}>Direction for continuation (optional)</Text>
          <TextInput accessibilityLabel="Direction for continuation" value={direction} onChangeText={setDirection} editable={fresh && !locked} multiline maxLength={8000}
            placeholder="Add direction for the next plan…" placeholderTextColor={theme.colors.placeholder} style={s.answerInput} />
          <Button title="Continue development" glyph="play" busy={Boolean(request.pending?.label === "Continue development" && request.busy)} disabled={!fresh || locked}
            onPress={() => send("/continue", "Continue development", direction.trim() ? { text: direction.trim() } : {})} />
        </Card> : null}
        {team.status === "ready-for-review" ? <Card style={s.gapTop}>
          <View style={s.line}><StatusIcon kind="review" size={theme.icon.small} /><Text style={[t.strong, s.fill]}>Ready for your review</Text><Text style={t.note}>team report</Text></View>
          <Button compact secondary title="Evidence" onPress={() => setTab("activity")} />
        </Card> : null}
        {team.deliveryReceipt ? <Card style={s.gapTop}>
          <View style={s.line}><StatusIcon kind="review" size={theme.icon.small} /><Text style={[t.strong, s.fill]}>Merge reported</Text><Text style={t.note}>agent claim · unverified</Text></View>
          <Clamp text={team.deliveryReceipt.summary} lines={3} />
          <Text style={t.note}>Revision {team.deliveryReceipt.revision} · {shortDate(team.deliveryReceipt.reportedAt)}</Text>
          <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">head {team.deliveryReceipt.headCommit}</Text>
          <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">merge {team.deliveryReceipt.mergeCommit}</Text>
          {/^https:\/\//.test(team.deliveryReceipt.pullRequestUrl) ? <Button compact secondary title="Open pull request" onPress={() => void Linking.openURL(team.deliveryReceipt!.pullRequestUrl)} /> : null}
        </Card> : null}

        {team.pullRequest ? <Card style={s.gapTop}>
          <View style={s.line}><StatusIcon kind="review" size={theme.icon.small} /><Text style={[t.strong, s.fill]}>Pull request open for the reviewed commit.</Text><Text style={t.note}>agent claim · unverified</Text></View>
          <Clamp text={team.pullRequest.summary} lines={3} />
          <Text style={t.note}>Revision {team.pullRequest.revision} · {shortDate(team.pullRequest.reportedAt)}</Text>
          <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">head {team.pullRequest.headCommit}</Text>
          {/^https:\/\//.test(team.pullRequest.pullRequestUrl) ? <Button compact secondary title="Open pull request" onPress={() => void Linking.openURL(team.pullRequest!.pullRequestUrl)} /> : null}
        </Card> : null}

        {coordinatorHandling > 0 ? <Text style={[t.note, s.gapTop]}>Coordinator reviewing {coordinatorHandling === 1 ? "1 request" : `${coordinatorHandling} requests`}</Text> : null}

        {team.noChange ? <Section title="No change proposed">
          <Clamp text={team.noChange.summary} lines={4} />
          {team.noChange.evidence.map((item, index) => <Text key={index} style={t.note}>{item.source}: {item.observation}</Text>)}
        </Section> : null}

        {working.length ? <Section title="Now" count={working.length} right={<Pressable accessibilityRole="button" onPress={() => setTab("agents")} style={s.linkButton}><Text style={s.link}>All agents</Text></Pressable>}>
          <View>
            {working.map((member, index) => <Pressable key={member.memberId} accessibilityRole="button" accessibilityLabel={`${ROLE_NAMES[member.role]}${work(member) ? `: ${work(member)}` : ""}. Show log`}
              onPress={() => showAgent(member)} style={({ pressed }) => [s.nowRow, index > 0 && s.nowRule, pressed && s.pressed]}>
              <Avatar label={agentLabel(member)} provider={member.modelProfile?.provider ?? member.provider ?? team.provider} size={theme.size.avatarSmall} state={agentState(member)} />
              <View style={s.main}>
                <Text style={s.nowTitle} numberOfLines={1}><Text style={s.role}>{ROLE_NAMES[member.role]}</Text>{work(member) ? ` · ${work(member)}` : ""}</Text>
                <Text style={t.note} numberOfLines={1}>{listed.get(member.sessionId)?.attention.now || MEMBER_LABELS[member.status] || member.status}</Text>
              </View>
            </Pressable>)}
          </View>
        </Section> : null}

        <TeamOverviewGroups team={team} onSelectMember={showAgent} />

        <Disclosure title="Brief"><UnderstandingSummary connection={connection} team={team} /></Disclosure>
        <LinearIssueDetail tracking={team.linear} fresh={fresh} />
      </View> : null}

      {tab === "tasks" ? <View>
        <TeamUsageCard usage={(team as TeamView & { usage?: unknown }).usage} enabled={me?.usage?.enabled === true} />
        {team.tasks.length ? taskGroups(team.tasks).map(group => <View key={group.status}>
          <GroupHeader kind={taskKind(group.tasks[0]!, team.tasks)} title={group.title} count={group.tasks.length} />
          {group.tasks.map(task => {
            const member = team.members.find(value => value.memberId === task.memberId);
            const profile = profileOf(member, task);
            const open = taskId === task.id;
            const after = task.dependsOn.map(dependency => team.tasks.find(value => value.id === dependency)?.title ?? dependency);
            const assignee = profile?.label ?? (member ? agentLabel(member) : undefined);
            return <View key={task.id}>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`${task.title}, ${group.title}${assignee ? `, assigned to ${assignee}` : ", unassigned"}`}
                onPress={() => setTaskId(open ? "" : task.id)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
                <View style={s.icon}><StatusIcon kind={taskKind(task, team.tasks)} size={theme.icon.small} /></View>
                <View style={s.main}>
                  <Text style={s.rowTitle} numberOfLines={open ? undefined : 2}>{task.title}</Text>
                  <Text style={t.note} numberOfLines={1}>{[task.id, after.length ? `after ${after.join(", ")}` : "", assignee].filter(Boolean).join(" · ")}</Text>
                  <CostLine usage={task.usage} />
                  {task.escalation ? <Text style={t.warning} numberOfLines={open ? undefined : 1}>Escalated to {task.escalation.toProfileId}: {task.escalation.reason}</Text> : null}
                </View>
                {assignee ? <Avatar label={assignee} provider={profile?.provider ?? member?.provider ?? team.provider} size={theme.size.avatarSmall} state={member ? agentState(member) : undefined} /> : <View style={s.unassigned} accessible accessibilityLabel="Unassigned" />}
              </Pressable>
              {open ? <View style={s.detail}>
                {task.summary ? <><Text style={t.label}>Reported</Text><Clamp text={task.summary} lines={4} /></> : null}
                <Text style={t.label}>Instructions</Text>
                <Clamp text={task.instructions} lines={5} />
                {task.paths.length ? <><Text style={t.label}>Owned paths</Text>{task.paths.map(path => <Text key={path} selectable style={t.mono}>{path}</Text>)}</> : null}
                {profile ? <ProfileLine profile={profile} /> : null}
                {task.rubric ? <RubricLine rubric={task.rubric} /> : null}
                {me?.role === "owner" && !team.missionId ? <RatingControl value={task.ownerRating}
                  {...rating.forTask(task, fresh)} /> : task.ownerRating ? <Text style={t.note}>Owner rating · {task.ownerRating.score}/5 · {shortDate(task.ownerRating.at)}</Text> : null}
                {task.commit ? <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">commit {task.commit}</Text> : null}
                {member ? <Button compact secondary glyph="people" title={`${ROLE_NAMES[member.role]} log`} onPress={() => showAgent(member)} /> : null}
              </View> : null}
            </View>;
          })}
        </View>) : <Text style={[t.note, s.gapTop]}>No plan yet.</Text>}
        {searches.length ? <Disclosure title={`Search attempts (${searches.reduce((sum, search) => sum + search.attempts.length, 0)})`}>
          {searches.map(search => <View key={search.id} style={s.record}>
            <Text style={t.strong}>{search.title}</Text>
            <Text style={t.note}>{search.state}</Text>
            {search.attempts.map(attempt => <Text key={attempt} style={t.body}>{attempt}</Text>)}
          </View>)}
        </Disclosure> : null}
      </View> : null}

      {tab === "agents" ? <View>
        {activeRosterMembers.length ? activeRosterMembers.map(agentRow) : <Text style={[t.note, s.gapTop]}>No active agents.</Text>}
        {finishedRosterMembers.length ? <Disclosure title={`Finished (${finishedRosterMembers.length})`} expanded={finishedOpen} onToggle={() => setFinishedOpen(open => !open)}>{finishedRosterMembers.map(agentRow)}</Disclosure> : null}
        {team.lineup ? <Disclosure title="Recorded lineup">
          <Text style={t.note}>Requested; providers may override.</Text>
          <LineupView lineup={team.lineup} />
        </Disclosure> : null}
      </View> : null}

      {tab === "activity" ? <View>
        <TeamEvidenceSection connection={connection} team={team} onOpenSession={openSession} />
        <Section title="Checks" count={team.checks.length}>
          {team.checks.length ? team.checks.map((check, index) => <CheckRow key={`${check.startedAt}/${index}`} check={check} />) : <Text style={t.note}>None yet.</Text>}
        </Section>
        <Section title="Review">
          {team.review ? <>
            <Chip kind={team.review.verdict === "approved" ? "review" : "attention"} tone={team.review.verdict === "approved" ? undefined : "attention"}
              label={`${team.review.verdict === "approved" ? "Approved" : "Changes requested"} · rev ${team.review.revision} · agent claim`} />
            <Clamp text={team.review.summary} lines={4} />
            {team.review.uiEvidence ? <Disclosure title="Interface evidence"><Text style={t.body}>{team.review.uiEvidence}</Text></Disclosure> : null}
          </> : <Text style={t.note}>None yet.</Text>}
        </Section>
        <Disclosure title="Changes">
          <View style={s.keys}>
            {([["Branch", team.branch], ["Head", team.headCommit], ["Base", team.baseCommit], ["Workspace", team.workspace]] as const).filter(([, value]) => value).map(([label, value]) =>
              <View key={label} style={s.key}><Text style={s.keyLabel}>{label}</Text><Text selectable style={[t.mono, s.fill]} numberOfLines={1} ellipsizeMode="middle">{value}</Text></View>)}
          </View>
        </Disclosure>
        <Disclosure title="Request">
          <Clamp text={team.objective} lines={4} />
          {team.brief ? <Disclosure title="Opportunity brief · agent proposal">
            <Text style={t.strong}>{team.brief.title}</Text>
            <Clamp text={team.brief.problem} lines={4} />
            <Text style={t.label}>Acceptance</Text>
            {team.brief.acceptance.map((item, index) => <Text key={index} style={t.body}>• {item}</Text>)}
            <Text style={t.label}>Expected outcome</Text>
            <Text style={t.body}>{team.brief.expectedOutcome}</Text>
            {team.brief.evidence.map((item, index) => <Text key={index} style={t.note}>{item.source}: {item.observation}</Text>)}
          </Disclosure> : null}
        </Disclosure>
        {team.continuations?.length ? <Disclosure title={`Earlier blocked revisions (${team.continuations.length})`}>
          {team.continuations.map(continuation => <View key={continuation.requestId} style={s.record}>
            <Text style={t.note}>Revision {continuation.revision} · continued {shortDate(continuation.at)}</Text>
            <Text style={t.body}>{continuation.reason}</Text>
            <Text selectable style={t.mono}>Preserved head commit · {continuation.headCommit}</Text>
            <Disclosure title={`${continuation.tasks.length} preserved tasks`}>
              {continuation.tasks.map(task => <View key={task.id} style={s.record}>
                <Text style={t.strong}>{task.title} · {task.status}</Text>
                {task.summary ? <Clamp text={task.summary} lines={4} /> : null}
                <Text style={t.note}>{task.instructions}</Text>
                {task.paths.length ? <Text selectable style={t.mono}>{task.paths.join(", ")}</Text> : null}
                {task.commit ? <Text selectable style={t.mono}>Integrated commit · {task.commit}</Text> : null}
              </View>)}
            </Disclosure>
            {continuation.review ? <Disclosure title={`Reviewer assessment · ${continuation.review.verdict}`}><Text style={t.body}>{continuation.review.summary}</Text>{continuation.review.uiEvidence ? <Text style={t.note}>{continuation.review.uiEvidence}</Text> : null}</Disclosure> : null}
            {continuation.brief ? <Disclosure title="Preserved opportunity brief"><Text style={t.strong}>{continuation.brief.title}</Text><Clamp text={continuation.brief.problem} lines={4} />{continuation.brief.evidence.map((item, index) => <Text key={index} style={t.note}>{item.source}: {item.observation}</Text>)}</Disclosure> : null}
          </View>)}
        </Disclosure> : null}
        {team.steering.length || answered.length ? <Disclosure title={`Directions and decisions (${team.steering.length + answered.length})`}>
          {team.steering.map((entry, index) => <View key={`${entry.at}/${index}`} style={s.record}><Text style={t.note}>{directionSourceLabel(entry.source)} · direction · rev {entry.revision} · {shortDate(entry.at)}</Text><Clamp text={entry.text} lines={3} /></View>)}
          {answered.map(decision => <View key={decision.id} style={s.record}><Text style={t.note}>Decision · rev {decision.revision}</Text><Text style={t.body}>{decision.question}</Text><Text style={t.strong}>{decision.answeredBy === "connector" ? decision.source?.name ?? "Connector" : decision.answeredBy === "coordinator" ? "Mission coordinator" : "You"}: {decision.answer}</Text><OutcomeNote recommendation={decision.recommendation} /></View>)}
        </Disclosure> : null}
        {team.events.length ? <Disclosure title={`History (${team.events.length})`}>
          {[...team.events].reverse().slice(0, 6).map((event, index) => <HistoryRow key={`${event.at}/${index}`} at={event.at} day={team.updatedAt} text={event.text} />)}
          {team.events.length > 6 ? <Disclosure title={`Earlier · ${team.events.length - 6}`}>
            {[...team.events].reverse().slice(6).map((event, index) => <HistoryRow key={`${event.at}/${index}`} at={event.at} day={team.updatedAt} text={event.text} />)}
          </Disclosure> : null}
        </Disclosure> : null}
      </View> : null}
    </FormScrollView>
    <RunDock style={layout.dock} request={request}
      canRetry={fresh && me?.role !== undefined && me.role !== "viewer" && (me.role === "owner" || /\/(steer|answer)$/.test(request.pending?.path ?? ""))}>
      {team.missionId ? <MissionManagedLine missionId={team.missionId} machine={machine} /> : continuationEligible ? <Text style={t.note}>{me?.role === "owner" ? "Continue this run from Overview." : "Only an owner can continue this blocked run."}</Text> : <SteerBox value={direction} onChange={setDirection} dictation={dictation} placeholder="Direct the team…"
        enabled={controls.steer && !locked} busy={request.busy}
        note={team.status === "delivering" || team.status === "merged" || team.deliveryReceipt ? "Delivery started · check its PR first."
          : me?.role === "viewer" ? "View only."
          : team.goal ? "Steer from its goal."
          : team.status === "cancelled" ? "Cancelled." : undefined}
        onSend={() => { const text = direction.trim(); if (text) send("/steer", "Direction", { text }); }} />}
    </RunDock>
  </View>;
}

function Stat({ icon, value, caption, label, onPress }: { icon: ReactNode; value: string; caption: string; label: string; onPress?: () => void }) {
  const body = <>
    <View style={s.line}>{icon}<Text style={s.statValue}>{value}</Text></View>
    <Text style={t.note}>{caption}</Text>
  </>;
  return onPress
    ? <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [s.stat, pressed && s.pressed]}>{body}</Pressable>
    : <View accessible accessibilityLabel={label} style={s.stat}>{body}</View>;
}

const PHASE_TONE: Partial<Record<string, string>> = { attention: theme.colors.warningInk, paused: theme.colors.warningInk, blocked: theme.colors.error, cancelled: theme.colors.placeholder, stopped: theme.colors.placeholder };

function PhaseTrack({ phases, kind }: { phases: { label: string; state: PhaseState }[]; kind: string }) {
  const tone = PHASE_TONE[kind] ?? theme.colors.running;
  const now = phases.find(phase => phase.state === "current");
  return <View accessible accessibilityLabel={`Phase: ${now?.label ?? "complete"}. ${phases.filter(phase => phase.state === "done").map(phase => phase.label).join(", ") || "Nothing"} done.`} style={s.track}>
    {phases.map((phase, index) => <View key={phase.label} style={s.step}>
      <View style={s.stepLine}>
        <View style={[s.rail, index === 0 && s.railHidden, phase.state !== "todo" && s.railDone]} />
        <View style={[s.node, phase.state === "done" && s.nodeDone, phase.state === "current" && { borderColor: tone, backgroundColor: theme.colors.white }]}>
          {phase.state === "done" ? <Glyph name="check" size={theme.icon.inline} color={theme.colors.white} /> : phase.state === "current" ? <View style={[s.nodeCore, { backgroundColor: tone }]} /> : null}
        </View>
        <View style={[s.rail, index === phases.length - 1 && s.railHidden, phase.state === "done" && s.railDone]} />
      </View>
      <Text style={[s.stepLabel, phase.state === "current" && { color: tone, fontWeight: "700" }, phase.state === "done" && s.stepDone]}>{phase.label}</Text>
    </View>)}
  </View>;
}

function DecisionCard({ decision, member, disabled, onAnswer }: { decision: TeamDecision; member?: TeamMember; disabled: boolean; onAnswer: (text: string) => void }) {
  const [text, setText] = useState("");
  return <Card attention>
    <Text style={s.decisionMeta}>{member ? ROLE_NAMES[member.role] : "Team"} · rev {decision.revision} · {shortDate(decision.createdAt)}</Text>
    <Text selectable style={t.body}>{decision.question}</Text>
    {decision.recommendation ? <RecommendationBlock recommendation={decision.recommendation} /> : null}
    {decision.options.length || decision.recommendation ? <View style={s.options}>
      <DecisionOptions options={decision.options} recommendation={decision.recommendation} disabled={disabled} onAnswer={onAnswer} />
    </View> : null}
    <View style={s.answer}>
      <TextInput accessibilityLabel="Your answer" value={text} onChangeText={setText} editable={!disabled} multiline maxLength={8000}
        placeholder={decision.options.length ? "Or write an answer…" : "Write your answer…"} placeholderTextColor={theme.colors.placeholder} style={s.answerInput} />
      <GlassButton primary glyph="send" size={theme.size.iconButton} label="Send answer" disabled={disabled || !text.trim()} onPress={() => onAnswer(text.trim())} />
    </View>
  </Card>;
}

function CheckRow({ check }: { check: TeamCheck }) {
  const [open, setOpen] = useState(false);
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`Check ${check.status}: ${[check.command.command, ...check.command.args].join(" ")}`}
      onPress={() => setOpen(value => !value)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
      <View style={s.icon}><StatusIcon kind={CHECK_KIND[check.status]} size={theme.icon.small} /></View>
      <View style={s.main}>
        <Text style={t.mono} numberOfLines={open ? undefined : 1}>{[open ? check.command.command : check.command.command.split("/").pop(), ...check.command.args].join(" ")}</Text>
        <Text style={check.status === "failed" ? t.error : t.note}>{check.phase === "setup" ? "Setup · " : ""}{check.status} · rev {check.revision} · {shortDate(check.startedAt)}{check.exitCode !== undefined ? ` · exit ${String(check.exitCode)}` : ""}</Text>
      </View>
      <Glyph name={open ? "down" : "forward"} size={theme.icon.inline} color={theme.colors.mutedInk} />
    </Pressable>
    {open ? <ScrollView horizontal style={s.output} contentContainerStyle={s.outputContent}>
      <Text selectable style={s.outputText}>{check.output ? check.output.slice(-6000) : "No output recorded."}</Text>
    </ScrollView> : null}
  </View>;
}

function HistoryRow({ at, day, text }: { at: string; day: string; text: string }) {
  const when = new Date(at);
  const clock = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const label = when.toDateString() === new Date(day).toDateString() ? clock : `${when.toLocaleDateString([], { month: "short", day: "numeric" })}, ${clock}`;
  return <View style={s.history} accessible accessibilityLabel={`${shortDate(at)}: ${text}`}><Text style={s.historyTime}>{label}</Text><Text style={[t.note, s.fill]}>{text}</Text></View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  empty: { padding: theme.space.block, gap: theme.space.inset, alignItems: "center" },
  body: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.section },
  head: { gap: theme.space.compact, paddingBottom: theme.space.row },
  workerStatus: { ...theme.type.label, color: theme.colors.mutedInk },
  crumb: { ...theme.type.label, color: theme.colors.mutedInk },
  chips: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.iconGap },
  sticky: { backgroundColor: theme.colors.paper, paddingVertical: theme.space.iconGap },
  gapTop: { marginTop: theme.space.row },
  line: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  row: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.field, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  icon: { width: theme.icon.action, alignItems: "center" },
  main: { flex: 1, gap: theme.space.micro },
  rowTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, flexShrink: 1 },
  state: { ...theme.type.label, fontWeight: "600", color: theme.colors.secondaryInk },
  now: { ...theme.type.label, color: theme.colors.ink },
  attentionText: { color: theme.colors.warningInk },
  approval: { paddingBottom: theme.space.row },
  role: { fontWeight: "700", color: theme.colors.ink },
  link: { ...theme.type.label, fontWeight: "600", color: theme.colors.forest },
  linkButton: { minHeight: theme.size.target, minWidth: theme.size.target, justifyContent: "center" },
  unassigned: { width: theme.icon.tab, height: theme.icon.tab, borderRadius: theme.radius.panel, borderWidth: theme.stroke.outline, borderStyle: "dashed", borderColor: theme.colors.fieldRule },
  detail: { gap: theme.space.iconGap, paddingLeft: theme.space.block, paddingBottom: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  nowRow: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.field, paddingVertical: theme.space.row },
  nowRule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  nowTitle: { ...theme.type.compact, color: theme.colors.ink },
  keys: { gap: 0 },
  key: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  keyLabel: { width: theme.size.keyColumn, ...theme.type.caption, color: theme.colors.mutedInk },
  record: { gap: theme.space.tight, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  history: { flexDirection: "row", gap: theme.space.compact, paddingVertical: theme.space.tight },
  historyTime: { width: theme.size.compactColumn, ...theme.type.caption, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  output: { borderRadius: theme.radius.panel, backgroundColor: theme.colors.terminalSurface, maxHeight: theme.size.recordMax, marginBottom: theme.space.compact },
  outputContent: { padding: theme.space.row },
  outputText: { fontFamily: theme.mono, ...theme.type.caption, color: theme.colors.terminalInk },
  decisionMeta: { ...theme.type.label, fontWeight: "600", color: theme.colors.warningInk },
  options: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.iconGap },
  answer: { flexDirection: "row", alignItems: "flex-end", gap: theme.space.compact, padding: theme.space.tight, paddingLeft: theme.space.tight, borderRadius: theme.radius.panel, backgroundColor: theme.colors.white },
  answerInput: { flex: 1, minHeight: theme.size.target, maxHeight: theme.size.editorMax, paddingHorizontal: theme.space.row, paddingVertical: theme.space.compact, ...theme.type.compact, color: theme.colors.ink },
  console: { gap: theme.space.compact, marginTop: theme.space.compact },
  stats: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.row },
  stat: { justifyContent: "center", minHeight: theme.size.target, minWidth: theme.size.compactColumn, gap: theme.space.micro },
  statValue: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  rev: { ...theme.type.caption, color: theme.colors.mutedInk },
  lead: { flexDirection: "row", alignItems: "flex-start", gap: theme.space.compact },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  track: { flexDirection: "row" },
  step: { flex: 1, alignItems: "center", gap: theme.space.tight },
  stepLine: { flexDirection: "row", alignItems: "center", alignSelf: "stretch" },
  rail: { flex: 1, height: theme.stroke.emphasis, backgroundColor: theme.colors.rule },
  railDone: { backgroundColor: theme.colors.running },
  railHidden: { opacity: 0 },
  node: { width: theme.icon.small, height: theme.icon.small, borderRadius: theme.radius.capsule, borderWidth: theme.stroke.emphasis, borderColor: theme.colors.fieldRule, alignItems: "center", justifyContent: "center" },
  nodeDone: { backgroundColor: theme.colors.running, borderColor: theme.colors.running },
  nodeCore: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.capsule },
  stepLabel: { ...theme.type.caption, textAlign: "center", color: theme.colors.mutedInk },
  stepDone: { color: theme.colors.secondaryInk },
});
