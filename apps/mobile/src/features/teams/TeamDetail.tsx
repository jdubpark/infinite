import { useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, Linking, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionKey, listSessions, type Board as BoardData, type BoardItem, type Connection, type Me, type SessionRow } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { useLive } from "../../api/useLive";
import { Avatar } from "../../components/Avatar";
import { useKeyboardPadding } from "../../components/keyboard";
import { Button } from "../../components/Button";
import { Card, Chip, GlassButton, GroupHeader, LiveStatus, ProgressBar, Segmented, TopBar } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { FloatingNotice } from "../../components/FloatingNotice";
import { HaltBanner } from "../halt/HaltBanner";
import { FuseBanner } from "../halt/FuseBanner";
import type { StatusKind } from "../../status";
import { theme } from "../../theme";
import { DictationNotice } from "../../dictation/DictationControls";
import { useDictation } from "../../dictation/useDictation";
import {
  directionSourceLabel, MEMBER_LABELS, memberKind, newer, openDecisions, pendingApprovals, ROLE_NAMES, shortDate, TEAM_LABELS, taskGroups, taskKind, canContinueBlockedTeam, teamControls, teamKind, teamPhases, teamProgress, workerStatus,
  type ModelProfile, type PhaseState, type TeamCheck, type TeamDecision, type TeamMember, type TeamTask, type TeamView,
} from "./model";
import { Clamp, Disclosure, LinearChip, LineupView, ProfileLine, providerName, RequestStatus, Section, SteerBox, t } from "./parts";
import { DecisionOptions, OutcomeNote, RecommendationBlock } from "./Recommendation";
import { useRunRequest } from "./useRunRequest";
import { AgentApproval } from "./TeamApprovals";
import { TeamEvidenceSection } from "./TeamEvidenceSection";
import { TeamOverviewGroups } from "./TeamOverviewGroups";
import { AgentLog, UnderstandingSummary } from "./TeamSummary";
import { memberScreenNotices, partitionMobileRoster } from "./inspector-model";
import { orderedMembers } from "./summary";
import { CostLine, RatingControl, RubricLine } from "../cost/parts";
import { useTaskRating } from "../cost/useCost";
import { MissionManagedLine } from "../board/MissionManagedLine";
import { Attempts } from "../board/Attempts";
import { attemptLabel, attemptsOf, findBoardItem } from "../board/model";
import { safeSpritePreviewUrl } from "../session/WaveP2Sheet";

type Tab = "overview" | "tasks" | "agents" | "activity";
type HabitatKind = "infinitebox" | "sprite" | "laptop";
type SwarmHabitat = {
  key: string;
  kind: HabitatKind;
  label: string;
  sleeping: boolean;
  dashed: boolean;
  previewUrl?: string;
};
const CHECK_KIND: Record<TeamCheck["status"], StatusKind> = { running: "progress", passed: "done", failed: "blocked", interrupted: "stopped" };
const live = (member: TeamMember) => member.status === "running" || member.status === "waiting";

function formatSpriteLabel(spriteName?: string, ordinal = 2): string {
  if (!spriteName) return `Sprite ${ordinal}`;
  const num = /(\d+)$/.exec(spriteName);
  return num ? `Sprite ${num[1]}` : spriteName;
}

function resolveHabitat(session: SessionRow | undefined, me: Me | undefined, fresh: boolean, spriteOrdinal = 2): SwarmHabitat {
  const exec = session?.execution;
  const spriteName = (exec?.location === "sprite" ? exec.spriteName : undefined) ?? session?.spriteName;
  if (exec?.location === "sprite" || session?.executionLocation === "sprite" || spriteName) {
    const rawPreview = (exec?.location === "sprite" ? exec.previewUrl : undefined) ?? session?.spritePreviewUrl;
    const previewUrl = safeSpritePreviewUrl(rawPreview);
    const sleeping = exec?.location === "sprite" && (exec.state === "warm" || exec.state === "cold" || exec.state === "paused");
    const label = formatSpriteLabel(spriteName, spriteOrdinal);
    return { key: `sprite:${spriteName ?? label}`, kind: "sprite", label, sleeping, dashed: false, previewUrl };
  }
  const localMachine = me?.machine?.environment === "local" || me?.environment === "local";
  if (exec?.location === "laptop" || session?.executionLocation === "laptop" || (!session?.executionLocation && !exec && localMachine)) {
    const dashed = Boolean(me?.machine?.alwaysOn === false || (exec?.location === "laptop" && exec.state === "offline") || !fresh);
    return { key: `laptop:${dashed ? "dashed" : "solid"}`, kind: "laptop", label: "Laptop", sleeping: false, dashed };
  }
  return { key: "infinitebox", kind: "infinitebox", label: "InfiniteBox", sleeping: false, dashed: false };
}

function HabitatCapsule({ habitat }: { habitat: SwarmHabitat }) {
  return (
    <View
      style={[
        s.habitatPill,
        habitat.kind === "sprite" ? s.habitatSprite : habitat.kind === "laptop" ? s.habitatLaptop : s.habitatCloud,
        habitat.dashed && s.habitatDashed,
      ]}
      accessible
      accessibilityLabel={`Habitat: ${habitat.label}${habitat.sleeping ? ", sleeping zero dollars per hour" : ""}${habitat.previewUrl ? ", port 8080 preview available" : ""}`}
    >
      <Text style={[s.habitatText, habitat.kind === "sprite" && s.habitatSpriteText]}>{habitat.label}</Text>
      {habitat.sleeping ? <Text style={s.habitatSleep}>zzz $0/hr</Text> : null}
      {habitat.previewUrl ? (
        <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(habitat.previewUrl!)} hitSlop={6}>
          <Text style={s.habitatPreview}>:8080</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function HonestyBadge({ source }: { source: "host" | "agent" }) {
  return (
    <View style={[s.honestyBadge, source === "host" ? s.honestyHost : s.honestyAgent]}>
      <Text style={[s.honestyText, source === "host" ? s.honestyHostText : s.honestyAgentText]}>
        {source === "host" ? "[host receipt]" : "[agent claim]"}
      </Text>
    </View>
  );
}

function isStaleTeamCheck(check: { stale?: boolean }): boolean {
  return Boolean(check.stale);
}

function isTeamHostVerified(team: TeamView): boolean {
  const reviewApproved = team.review?.verdict === "approved" && team.review.revision === team.revision;
  if (!reviewApproved) return false;
  const currentChecks = team.checks.filter(check => check.revision === team.revision);
  const nonSetupPassed = currentChecks.some(check => !isStaleTeamCheck(check as { stale?: boolean }) && check.phase !== "setup" && check.status === "passed");
  const anyUnsettledOrFailing = currentChecks.some(check => isStaleTeamCheck(check as { stale?: boolean }) || check.status === "failed" || check.status === "running" || check.status === "interrupted");
  return nonSetupPassed && !anyUnsettledOrFailing;
}

function isReportedHostVerifiedMember(member: TeamMember, teamVerified: boolean): boolean {
  if (!teamVerified) return false;
  return member.role === "implementer" || member.role === "integrator";
}

export function TeamDetail({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const keyboardPadding = useKeyboardPadding();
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
  const [dockHeight, setDockHeight] = useState(0);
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
    else router.replace({ pathname: "/", params: { machine, view: "teams" } });
  }
  const openSession = (sessionId: string) => router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } });
  const owns = me?.role === "owner" && team && !team.goal && !team.missionId && team.status !== "cancelled";
  const top = <TopBar backLabel="Teams" onBack={back} right={<LiveStatus online={fresh} loading={poll.loading} seen={poll.seen} stale={poll.stale} />} />;
  if (!team) return <View style={[s.fill, s.overlayRoot]}>{top}<FloatingNotice position="top" offset={58} message={poll.stale ? "Can't reach this machine." : null} actions={poll.stale ? <Button compact title="Refresh" secondary onPress={poll.refresh} /> : null} /><View style={s.empty}><ActivityIndicator /><Text style={t.note}>{poll.loading ? "Loading…" : "Could not load the team."}</Text></View></View>;

  const controls = teamControls(team, me?.role, fresh);
  const offered = teamControls(team, me?.role, true);
  const canContinue = canContinueBlockedTeam(team, me?.role);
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
  const headerHabitats = (() => {
    const map = new Map<string, SwarmHabitat>();
    let spriteCount = 0;
    for (const member of current) {
      const session = listed.get(member.sessionId);
      const maybeSprite = session?.execution?.location === "sprite" || session?.executionLocation === "sprite" || Boolean(session?.spriteName);
      if (maybeSprite) spriteCount += 1;
      const hab = resolveHabitat(session, me ?? undefined, fresh, spriteCount + 1);
      if (!map.has(hab.key)) map.set(hab.key, hab);
    }
    if (!map.size) {
      const fallback = resolveHabitat(undefined, me ?? undefined, fresh, 2);
      map.set(fallback.key, fallback);
    }
    return [...map.values()];
  })();

  const teamVerified = isTeamHostVerified(team);

  const agentRow = (member: TeamMember, memberIndex = 0) => {
    const open = agentId === member.memberId;
    const session = listed.get(member.sessionId);
    const habitat = resolveHabitat(session, me ?? undefined, fresh, memberIndex + 1);
    const approval = approvals.find(item => item.member.memberId === member.memberId);
    const workTitle = work(member);
    const task = taskOf(member);
    const memberHasReport = Boolean(task?.summary || task?.status === "integrated" || member.reportedAt || member.stoppedReason);
    const memberAuthority = isReportedHostVerifiedMember(member, teamVerified) ? "host" : "agent";
    const notices = memberScreenNotices(member);
    const accessibilityParts = [
      `${ROLE_NAMES[member.role]}${workTitle ? `, ${workTitle}` : ""}`,
      MEMBER_LABELS[member.status] ?? member.status,
      habitat.label,
      ...notices.map(notice => notice.text),
      member.stoppedReason ? `Stopped: ${member.stoppedReason}` : undefined,
      `${open ? "Hide" : "Show"} log`,
    ].filter(Boolean);
    return <View key={member.memberId}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={accessibilityParts.join(". ")}
        onPress={() => setAgentId(open ? "" : member.memberId)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
        <Avatar label={agentLabel(member)} provider={member.modelProfile?.provider ?? member.provider ?? team.provider} size={30} state={agentState(member)} />
        <View style={s.main}>
          <View style={s.line}>
            <Text style={s.rowTitle} numberOfLines={1}>{ROLE_NAMES[member.role]}</Text>
            <StatusIcon kind={memberKind(member.status)} size={12} />
            <Text style={s.state}>{MEMBER_LABELS[member.status] ?? member.status}</Text>
            <HabitatCapsule habitat={habitat} />
            {memberHasReport ? <HonestyBadge source={memberAuthority} /> : null}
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
        <Glyph name={open ? "down" : "forward"} size={12} color={theme.colors.mutedInk} />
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

  return <View style={[s.fill, s.overlayRoot, { paddingBottom: keyboardPadding }]}>
    {top}
    <FloatingNotice position="top" offset={58} message={poll.stale ? "Offline · last received state. Controls paused." : agentStale ? "Agent screen may be stale." : null} />
    <DictationNotice dictation={dictation} position="top" offset={110} />
    <ScrollView style={s.fill} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" stickyHeaderIndices={[1]}
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={poll.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.head}>
        <Text style={s.crumb} numberOfLines={1}>{project}{team.goal ? ` · goal cycle ${team.goal.cycle}` : ""} · {shortDate(team.createdAt)}</Text>
        <Text style={t.title} numberOfLines={3}>{team.title}</Text>
        <View style={s.chips}>
          <Chip kind={kind} fraction={fraction} label={TEAM_LABELS[team.status]} tone={kind === "attention" || kind === "paused" ? "attention" : kind === "blocked" ? "error" : undefined} accessibilityLabel={`State: ${TEAM_LABELS[team.status]}`} />
          {attemptChip ? <Chip label={attemptChip} /> : null}
                    <Chip icon={<Avatar label={lead?.label ?? providerName(team.provider)} provider={lead?.provider ?? team.provider} size={16} />} label={lead?.label ?? providerName(team.provider)} accessibilityLabel={`Lead: ${lead?.label ?? providerName(team.provider)}`} />
          <LinearChip tracking={team.linear} fresh={fresh} />
          {headerHabitats.map(habitat => <HabitatCapsule key={habitat.key} habitat={habitat} />)}
          {teamVerified ? <HonestyBadge source="host" /> : null}
          {!teamVerified && (team.review || team.deliveryReceipt || team.pullRequest) ? <HonestyBadge source="agent" /> : null}
        </View>
        <HaltBanner connection={connection} place={{ projectIds: [team.projectId] }} role={me?.role} online={fresh} names={projectId => me?.projects?.find(value => value.id === projectId)?.name} />
        <FuseBanner connection={connection} projectId={team.projectId} role={me?.role} online={fresh} names={projectId => me?.projects?.find(value => value.id === projectId)?.name} />
        <Text style={s.workerStatus} numberOfLines={2}>{workerStatus(team)}</Text>
        <Text style={t.note}>The PM and coordinator adjust workers as work changes.</Text>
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
        <Card style={s.console}>
          <PhaseTrack phases={teamPhases(team)} kind={kind} />
          <View style={s.stats}>
            <Stat icon={<ProgressBar done={done} total={total} width={34} />} value={total ? `${done}/${total}` : "—"} label={`${done} of ${total} tasks integrated`} />
            <Stat icon={<Glyph name="people" size={14} color={theme.colors.mutedInk} />} value={`${working.length}/${current.length}`} label={`${working.length} of ${current.length} agents working`} onPress={() => setTab("agents")} />
            {checksNow.length ? <Stat icon={<StatusIcon kind={checksNow.some(check => check.status === "failed") ? "blocked" : "done"} size={13} />} value={`${checksNow.filter(check => check.status === "passed" && !isStaleTeamCheck(check as { stale?: boolean })).length}/${checksNow.length}`} label="checks passed" onPress={() => setTab("activity")} /> : null}
            {teamVerified ? <HonestyBadge source="host" /> : (team.review || team.deliveryReceipt || team.pullRequest) ? <HonestyBadge source="agent" /> : null}
            <Text style={s.rev}>rev {team.revision}</Text>
          </View>
          {latest ? <View style={s.lead}>
            <Avatar label={lead?.label ?? providerName(team.provider)} provider={lead?.provider ?? team.provider} size={22} state={coordinator && live(coordinator) ? "live" : undefined} />
            <Text style={[t.body, s.fill]} numberOfLines={2}>{latest}</Text>
          </View> : null}
          {team.reason && !approvals.length && !sessionsPoll.loading ? <Text style={kind === "blocked" ? t.error : t.warning}>{team.reason}</Text> : null}
          {owns ? <View style={s.controls}>
            {(team.status === "paused" || team.resumable) && !team.deliveryReceipt && !canContinue ? <Button compact busy={Boolean(request.pending?.label === "Resume" && request.busy)} glyph="play" title="Resume" disabled={!controls.resume || locked} onPress={() => send("/resume", "Resume")} />
              : offered.pause ? <Button compact busy={Boolean(request.pending?.label === "Pause" && request.busy)} secondary glyph="pause" title="Pause" disabled={!controls.pause || locked} onPress={() => send("/pause", "Pause")} /> : null}
            <Button compact busy={Boolean(request.pending?.label === "Cancellation" && request.busy)} secondary glyph="close" title="Cancel…" disabled={!controls.cancel || locked} onPress={() => Alert.alert("Cancel this team?", "Stops its agents. Work and evidence stay.", [
              { text: "Keep running", style: "cancel" },
              { text: "Cancel team", style: "destructive", onPress: () => send("/cancel", "Cancellation") },
            ])} />
          </View> : team.goal || cancelOrphan ? <View style={s.controls}>
            {team.goal ? <Button compact secondary glyph="target" title={`Goal cycle ${team.goal.cycle}`} onPress={() => router.push({ pathname: "/goal/[id]", params: { id: team.goal!.id, machine } })} /> : null}
            {cancelOrphan ? <Button compact secondary glyph="close" title="Cancel…" busy={Boolean(request.pending?.label === "Cancellation" && request.busy)} disabled={!controls.cancel || locked}
              onPress={() => cancelAlert("Stops this blocked run. Work and evidence stay. A run still controlled by a live goal or mission cannot be cancelled here.")} /> : null}
          </View> : null}
        </Card>
        {attempts.length ? <View style={s.gapTop}><Attempts attempts={attempts} current={id} machine={machine} now={boardNow} /></View> : null}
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
          <View style={s.line}><StatusIcon kind="review" size={16} /><Text style={[t.strong, s.fill]}>Ready for your review</Text><HonestyBadge source="agent" /></View>
          <Button compact secondary title="Evidence" onPress={() => setTab("activity")} />
        </Card> : null}
        {team.deliveryReceipt ? <Card style={s.gapTop}>
          <View style={s.line}><StatusIcon kind="review" size={16} /><Text style={[t.strong, s.fill]}>Merge reported</Text><HonestyBadge source="agent" /><Text style={t.note}>unverified</Text></View>
          <Clamp text={team.deliveryReceipt.summary} lines={3} />
          <Text style={t.note}>Revision {team.deliveryReceipt.revision} · {shortDate(team.deliveryReceipt.reportedAt)}</Text>
          <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">head {team.deliveryReceipt.headCommit}</Text>
          <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">merge {team.deliveryReceipt.mergeCommit}</Text>
          {/^https:\/\//.test(team.deliveryReceipt.pullRequestUrl) ? <Button compact secondary title="Open pull request" onPress={() => void Linking.openURL(team.deliveryReceipt!.pullRequestUrl)} /> : null}
        </Card> : null}

        {team.pullRequest ? <Card style={s.gapTop}>
          <View style={s.line}><StatusIcon kind="review" size={16} /><Text style={[t.strong, s.fill]}>Pull request open for the reviewed commit.</Text><HonestyBadge source="agent" /><Text style={t.note}>unverified</Text></View>
          <Clamp text={team.pullRequest.summary} lines={3} />
          <Text style={t.note}>Revision {team.pullRequest.revision} · {shortDate(team.pullRequest.reportedAt)}</Text>
          <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">head {team.pullRequest.headCommit}</Text>
          {/^https:\/\//.test(team.pullRequest.pullRequestUrl) ? <Button compact secondary title="Open pull request" onPress={() => void Linking.openURL(team.pullRequest!.pullRequestUrl)} /> : null}
        </Card> : null}

        {decisions.length || approvals.length ? <Section title="Needs you" count={decisions.length + approvals.length}>
          {decisions.map(decision => <DecisionCard key={decision.id} decision={decision} member={team.members.find(member => member.memberId === decision.memberId)}
            disabled={!controls.answer || locked} onAnswer={text => send(`/decisions/${decision.id}/answer`, "Answer", { text })} />)}
          {team.status === "paused" && decisions.length ? <Text style={t.note}>Resume to answer.</Text> : null}
          {approvals.map(approvalCard)}
        </Section> : null}
        {coordinatorHandling > 0 ? <Text style={[t.note, s.gapTop]}>Coordinator reviewing {coordinatorHandling === 1 ? "1 request" : `${coordinatorHandling} requests`}</Text> : null}

        {team.noChange ? <Section title="No change proposed">
          <Clamp text={team.noChange.summary} lines={4} />
          {team.noChange.evidence.map((item, index) => <Text key={index} style={t.note}>{item.source}: {item.observation}</Text>)}
        </Section> : null}

        {working.length ? <Section title="Now" count={working.length} right={<Pressable accessibilityRole="button" onPress={() => setTab("agents")} hitSlop={10}><Text style={s.link}>All agents</Text></Pressable>}>
          <Card style={s.nowCard}>
            {working.map((member, index) => <Pressable key={member.memberId} accessibilityRole="button" accessibilityLabel={`${ROLE_NAMES[member.role]}${work(member) ? `: ${work(member)}` : ""}. Show log`}
              onPress={() => showAgent(member)} style={({ pressed }) => [s.nowRow, index > 0 && s.nowRule, pressed && s.pressed]}>
              <Avatar label={agentLabel(member)} provider={member.modelProfile?.provider ?? member.provider ?? team.provider} size={24} state={agentState(member)} />
              <View style={s.main}>
                <Text style={s.nowTitle} numberOfLines={1}><Text style={s.role}>{ROLE_NAMES[member.role]}</Text>{work(member) ? ` · ${work(member)}` : ""}</Text>
                <Text style={t.note} numberOfLines={1}>{listed.get(member.sessionId)?.attention.now || MEMBER_LABELS[member.status] || member.status}</Text>
              </View>
            </Pressable>)}
          </Card>
        </Section> : null}

        <TeamOverviewGroups team={team} onSelectMember={showAgent} />

        <Section title="Brief"><UnderstandingSummary connection={connection} team={team} /></Section>
      </View> : null}

      {tab === "tasks" ? <View>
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
                <View style={s.icon}><StatusIcon kind={taskKind(task, team.tasks)} size={16} /></View>
                <View style={s.main}>
                  <Text style={s.rowTitle} numberOfLines={open ? undefined : 2}>{task.title}</Text>
                  <Text style={t.note} numberOfLines={1}>{[task.id, after.length ? `after ${after.join(", ")}` : "", assignee].filter(Boolean).join(" · ")}</Text>
                  <CostLine usage={task.usage} />
                  {task.escalation ? <Text style={t.warning} numberOfLines={open ? undefined : 1}>Escalated to {task.escalation.toProfileId}: {task.escalation.reason}</Text> : null}
                </View>
                {assignee ? <Avatar label={assignee} provider={profile?.provider ?? member?.provider ?? team.provider} size={24} state={member ? agentState(member) : undefined} /> : <View style={s.unassigned} accessible accessibilityLabel="Unassigned" />}
              </Pressable>
              {open ? <View style={s.detail}>
                {task.summary ? <><View style={s.line}><Text style={t.label}>Reported</Text><HonestyBadge source={member && isReportedHostVerifiedMember(member, teamVerified) ? "host" : "agent"} /></View><Clamp text={task.summary} lines={4} /></> : null}
                <Text style={t.label}>Instructions</Text>
                <Clamp text={task.instructions} lines={5} />
                {task.paths.length ? <><Text style={t.label}>Owned paths</Text>{task.paths.map(path => <Text key={path} selectable style={t.mono}>{path}</Text>)}</> : null}
                {profile ? <ProfileLine profile={profile} /> : null}
                {task.rubric ? <RubricLine rubric={task.rubric} /> : null}
                {me?.role === "owner" && !team.missionId ? <RatingControl value={task.ownerRating} disabled={!fresh} busy={rating.busy === task.id} error={rating.error}
                  onRate={score => void rating.rate(task.id, score)} /> : task.ownerRating ? <Text style={t.note}>Owner rating · {task.ownerRating.score}/5 · {shortDate(task.ownerRating.at)}</Text> : null}
                {task.commit ? <Text selectable style={t.mono} numberOfLines={1} ellipsizeMode="middle">commit {task.commit}</Text> : null}
                {member ? <Button compact secondary glyph="people" title={`${ROLE_NAMES[member.role]} log`} onPress={() => showAgent(member)} /> : null}
              </View> : null}
            </View>;
          })}
        </View>) : <Text style={[t.note, s.gapTop]}>No plan yet.</Text>}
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
        <Section title="Checks" count={team.checks.length} right={teamVerified ? <HonestyBadge source="host" /> : undefined}>
          {team.checks.length ? team.checks.map((check, index) => <CheckRow key={`${check.startedAt}/${index}`} check={check} />) : <Text style={t.note}>None yet.</Text>}
        </Section>
        <Section title="Review" right={team.review ? <HonestyBadge source="agent" /> : undefined}>
          {team.review ? <>
            <Chip kind={team.review.verdict === "approved" ? "review" : "attention"} tone={team.review.verdict === "approved" ? undefined : "attention"}
              label={`${team.review.verdict === "approved" ? "Approved" : "Changes requested"} · rev ${team.review.revision} · [agent claim]`} />
            <Clamp text={team.review.summary} lines={4} />
            {team.review.uiEvidence ? <Disclosure title="Interface evidence"><Text style={t.body}>{team.review.uiEvidence}</Text></Disclosure> : null}
          </> : <Text style={t.note}>None yet.</Text>}
        </Section>
        <Section title="Changes">
          <Card style={s.keys}>
            {([["Branch", team.branch], ["Head", team.headCommit], ["Base", team.baseCommit], ["Workspace", team.workspace]] as const).filter(([, value]) => value).map(([label, value]) =>
              <View key={label} style={s.key}><Text style={s.keyLabel}>{label}</Text><Text selectable style={[t.mono, s.fill]} numberOfLines={1} ellipsizeMode="middle">{value}</Text></View>)}
          </Card>
        </Section>
        <Section title="Request">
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
        </Section>
        {team.continuations?.length ? <Section title="Earlier blocked revisions" count={team.continuations.length}>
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
        </Section> : null}
        {team.steering.length || answered.length ? <Section title="Directions and decisions" count={team.steering.length + answered.length}>
          {team.steering.map((entry, index) => <View key={`${entry.at}/${index}`} style={s.record}><Text style={t.note}>{directionSourceLabel(entry.source)} · direction · rev {entry.revision} · {shortDate(entry.at)}</Text><Clamp text={entry.text} lines={3} /></View>)}
          {answered.map(decision => <View key={decision.id} style={s.record}><Text style={t.note}>Decision · rev {decision.revision}</Text><Text style={t.body}>{decision.question}</Text><Text style={t.strong}>{decision.answeredBy === "connector" ? decision.source?.name ?? "Connector" : decision.answeredBy === "coordinator" ? "Mission coordinator" : "You"}: {decision.answer}</Text><OutcomeNote recommendation={decision.recommendation} /></View>)}
        </Section> : null}
        {team.events.length ? <Section title="History" count={team.events.length}>
          {[...team.events].reverse().slice(0, 6).map((event, index) => <HistoryRow key={`${event.at}/${index}`} at={event.at} day={team.updatedAt} text={event.text} />)}
          {team.events.length > 6 ? <Disclosure title={`Earlier · ${team.events.length - 6}`}>
            {[...team.events].reverse().slice(6).map((event, index) => <HistoryRow key={`${event.at}/${index}`} at={event.at} day={team.updatedAt} text={event.text} />)}
          </Disclosure> : null}
        </Section> : null}
      </View> : null}
    </ScrollView>
    <View style={s.dock} onLayout={(event) => setDockHeight(event.nativeEvent.layout.height)}>
      {team.missionId ? <MissionManagedLine missionId={team.missionId} machine={machine} /> : continuationEligible ? <Text style={t.note}>{me?.role === "owner" ? "Continue this run from Overview." : "Only an owner can continue this blocked run."}</Text> : <SteerBox value={direction} onChange={setDirection} dictation={dictation} placeholder="Direct the team…"
        enabled={controls.steer && !locked} busy={request.busy}
        note={team.status === "delivering" || team.status === "merged" || team.deliveryReceipt ? "Delivery started · check its PR first."
          : me?.role === "viewer" ? "View only."
          : team.goal ? "Steer from its goal."
          : team.status === "cancelled" ? "Cancelled." : undefined}
        onSend={() => { const text = direction.trim(); if (text) send("/steer", "Direction", { text }); }} />}
    </View>
    <RequestStatus request={request} bottom={dockHeight + 10} canRetry={fresh && me?.role !== undefined && me.role !== "viewer" && (me.role === "owner" || /\/(steer|answer)$/.test(request.pending?.path ?? ""))} />
  </View>;
}

function Stat({ icon, value, label, onPress }: { icon: ReactNode; value: string; label: string; onPress?: () => void }) {
  const body = <>{icon}<Text style={s.statValue}>{value}</Text></>;
  return onPress
    ? <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={10} style={s.stat}>{body}</Pressable>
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
          {phase.state === "done" ? <Glyph name="check" size={9} color={theme.colors.white} /> : phase.state === "current" ? <View style={[s.nodeCore, { backgroundColor: tone }]} /> : null}
        </View>
        <View style={[s.rail, index === phases.length - 1 && s.railHidden, phase.state === "done" && s.railDone]} />
      </View>
      <Text style={[s.stepLabel, phase.state === "current" && { color: tone, fontWeight: "700" }, phase.state === "done" && s.stepDone]} numberOfLines={1}>{phase.label}</Text>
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
      <GlassButton primary glyph="send" size={38} label="Send answer" disabled={disabled || !text.trim()} onPress={() => onAnswer(text.trim())} />
    </View>
  </Card>;
}

function CheckRow({ check }: { check: TeamCheck }) {
  const [open, setOpen] = useState(false);
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={`Check ${check.status}: ${[check.command.command, ...check.command.args].join(" ")}`}
      onPress={() => setOpen(value => !value)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
      <View style={s.icon}><StatusIcon kind={CHECK_KIND[check.status]} size={16} /></View>
      <View style={s.main}>
        <View style={s.line}>
          <Text style={[t.mono, s.fill]} numberOfLines={open ? undefined : 1}>{[open ? check.command.command : check.command.command.split("/").pop(), ...check.command.args].join(" ")}</Text>
          {!isStaleTeamCheck(check as { stale?: boolean }) && (check.status === "passed" || check.status === "failed" || check.status === "interrupted") ? <HonestyBadge source="host" /> : null}
        </View>
        <Text style={check.status === "failed" ? t.error : t.note}>{check.phase === "setup" ? "Setup · " : ""}{check.status} · rev {check.revision} · {shortDate(check.startedAt)}{check.exitCode !== undefined ? ` · exit ${String(check.exitCode)}` : ""}</Text>
      </View>
      <Glyph name={open ? "down" : "forward"} size={12} color={theme.colors.mutedInk} />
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
  overlayRoot: { position: "relative" },
  empty: { padding: 30, gap: 15, alignItems: "center" },
  body: { paddingHorizontal: 16, paddingBottom: 24 },
  head: { gap: 8, paddingBottom: 12 },
  workerStatus: { minHeight: 34, fontSize: 12, lineHeight: 17, color: theme.colors.mutedInk },
  workerControl: { gap: 4 },
  crumb: { fontSize: 12, color: theme.colors.mutedInk },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  sticky: { backgroundColor: theme.colors.paper, paddingVertical: 6 },
  gapTop: { marginTop: 12 },
  line: { flexDirection: "row", alignItems: "center", gap: 7 },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  icon: { width: 18, alignItems: "center" },
  main: { flex: 1, gap: 2 },
  rowTitle: { fontSize: 14, lineHeight: 19, fontWeight: "600", color: theme.colors.ink, flexShrink: 1 },
  state: { fontSize: 12, fontWeight: "600", color: theme.colors.secondaryInk },
  now: { fontSize: 13, lineHeight: 18, color: theme.colors.ink },
  attentionText: { color: theme.colors.warningInk },
  approval: { paddingBottom: 10 },
  role: { fontWeight: "700", color: theme.colors.ink },
  link: { fontSize: 13, fontWeight: "600", color: theme.colors.forest },
  unassigned: { width: 24, height: 24, borderRadius: 12, borderWidth: 1.5, borderStyle: "dashed", borderColor: theme.colors.fieldRule },
  detail: { gap: 6, paddingLeft: 30, paddingBottom: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  prompt: { flexDirection: "row", alignItems: "center", gap: 12, padding: 12, borderRadius: theme.radius.card, backgroundColor: theme.colors.warningSurface },
  nowCard: { padding: 0, gap: 0, overflow: "hidden" },
  nowRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 10 },
  nowRule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  nowTitle: { fontSize: 13, lineHeight: 18, color: theme.colors.ink },
  keys: { gap: 0, paddingVertical: 4 },
  key: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 7 },
  keyLabel: { width: 76, fontSize: 12, color: theme.colors.mutedInk },
  record: { gap: 3, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  history: { flexDirection: "row", gap: 10, paddingVertical: 3 },
  historyTime: { width: 64, fontSize: 11, lineHeight: 17, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  output: { borderRadius: theme.radius.panel, backgroundColor: theme.colors.terminalSurface, maxHeight: 280, marginBottom: 8 },
  outputContent: { padding: 12 },
  outputText: { fontFamily: theme.mono, fontSize: 11, lineHeight: 16, color: theme.colors.terminalInk },
  decisionMeta: { fontSize: 12, fontWeight: "600", color: theme.colors.warningInk },
  options: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  answer: { flexDirection: "row", alignItems: "flex-end", gap: 8, padding: 4, paddingLeft: 4, borderRadius: 22, backgroundColor: theme.colors.white },
  answerInput: { flex: 1, minHeight: 38, maxHeight: 120, paddingHorizontal: 10, paddingVertical: 8, fontSize: 14, color: theme.colors.ink },
  dock: { gap: 6, paddingHorizontal: 12, paddingTop: 6, paddingBottom: 10 },
  console: { gap: 10, marginTop: 8 },
  stats: { flexDirection: "row", alignItems: "center", gap: 16 },
  stat: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28 },
  statValue: { fontSize: 13, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  rev: { marginLeft: "auto", fontSize: 12, color: theme.colors.mutedInk },
  lead: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  track: { flexDirection: "row" },
  step: { flex: 1, alignItems: "center", gap: 4 },
  stepLine: { flexDirection: "row", alignItems: "center", alignSelf: "stretch" },
  rail: { flex: 1, height: 2, backgroundColor: theme.colors.rule },
  railDone: { backgroundColor: theme.colors.running },
  railHidden: { opacity: 0 },
  node: { width: 16, height: 16, borderRadius: 8, borderWidth: 2, borderColor: theme.colors.fieldRule, alignItems: "center", justifyContent: "center" },
  nodeDone: { backgroundColor: theme.colors.running, borderColor: theme.colors.running },
  nodeCore: { width: 6, height: 6, borderRadius: 3 },
  stepLabel: { fontSize: 11, color: theme.colors.mutedInk },
  stepDone: { color: theme.colors.secondaryInk },
  habitatPill: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 8, paddingVertical: 3, borderRadius: theme.radius.capsule, borderWidth: 1, borderColor: theme.colors.fieldRule, backgroundColor: theme.colors.white },
  habitatCloud: { backgroundColor: theme.colors.screenSurface, borderColor: theme.colors.fieldRule },
  habitatSprite: { backgroundColor: theme.colors.secondarySurface, borderColor: theme.colors.focus },
  habitatLaptop: { backgroundColor: theme.colors.paper, borderColor: theme.colors.fieldRule },
  habitatDashed: { borderStyle: "dashed" },
  habitatText: { fontSize: 11, fontWeight: "600", color: theme.colors.ink },
  habitatSpriteText: { color: theme.colors.forest },
  habitatSleep: { fontSize: 10, fontWeight: "600", color: theme.colors.warningInk },
  habitatPreview: { fontSize: 11, fontWeight: "700", color: theme.colors.forest, textDecorationLine: "underline" },
  honestyBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: theme.radius.capsule, borderWidth: StyleSheet.hairlineWidth },
  honestyHost: { backgroundColor: theme.colors.secondarySurface, borderColor: theme.colors.running },
  honestyAgent: { backgroundColor: theme.colors.warningSurface, borderColor: theme.colors.warningInk },
  honestyText: { fontSize: 10, fontWeight: "700" },
  honestyHostText: { color: theme.colors.running },
  honestyAgentText: { color: theme.colors.warningInk },
});
