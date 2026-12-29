import { Pressable, StyleSheet, Text, View } from "react-native";
import { MEMBER_LABELS } from "@infinite/attention";
import { Button } from "../../components/Button";
import { Card, Chip, ProgressBar } from "../../components/Glass";
import { StatusIcon } from "../../components/Icon";
import { theme } from "../../theme";
import {
  deriveMobileOutcomeGroups,
  deriveReviewerAcceptanceClaims,
  memberScreenNotices,
  orderMobileWaitReasons,
  partitionMobileRoster,
  waitReasonLabel,
  waitReasonTone,
} from "./inspector-model";
import { memberKind, ROLE_NAMES, shortDate, teamProgress, type TeamMember, type TeamView } from "./model";
import { Clamp, Disclosure, Section, t } from "./parts";

const ASSESSMENT_LABELS: Record<"met" | "not-met" | "inconclusive" | "pending-owner", string> = {
  met: "Met",
  "not-met": "Not met",
  inconclusive: "Inconclusive",
  "pending-owner": "Waiting for you",
};

const ACCEPTANCE_LABELS: Record<"verified" | "not-verified" | "inconclusive", string> = {
  verified: "Verified",
  "not-verified": "Not verified",
  inconclusive: "Inconclusive",
};

const isFailedOrStopped = (member: TeamMember) =>
  member.status === "stopped" || member.status === "unavailable" || Boolean(member.stoppedReason) || Boolean(member.stalledAt);

export function TeamOverviewGroups({
  team,
  onSelectMember,
}: {
  team: TeamView;
  onSelectMember: (member: TeamMember) => void;
}) {
  const waitReasons = orderMobileWaitReasons(team.waitReasons);
  const groups = deriveMobileOutcomeGroups(team);
  const reviewerClaims = deriveReviewerAcceptanceClaims(team);
  const pendingAssessments = groups.filter(group => group.provisionalAssessment?.state === "pending-owner").length;
  const negativeClaims = reviewerClaims.filter(claim => claim.verdict === "not-verified").length;
  const { active, finished } = partitionMobileRoster(team.members, team.revision);
  const memberById = new Map(team.members.map(member => [member.memberId, member]));
  const taskById = new Map(team.tasks.map(task => [task.id, task]));
  const progress = teamProgress(team);

  return <>
    {waitReasons.length ? <Section title="Waiting on" count={waitReasons.length}>
      <Card style={s.card}>
        {waitReasons.map((reason, index) => {
          const member = reason.memberId ? memberById.get(reason.memberId) : undefined;
          const memberRole = member ? (ROLE_NAMES[member.role] ?? member.role) : undefined;
          const memberTaskTitle = member?.taskId ? taskById.get(member.taskId)?.title : undefined;
          const since = shortDate(reason.since);
          const resetsAt = shortDate(reason.resetsAt);
          const timing = [
            since ? `Since ${since}` : undefined,
            resetsAt ? `Resets ${resetsAt}` : undefined,
          ].filter(Boolean).join(" · ");
          const blockedByTitles = (reason.blockedByTaskIds ?? [])
            .map(id => taskById.get(id)?.title)
            .filter((title): title is string => Boolean(title));
          return <View key={`${reason.kind}/${reason.decisionId ?? reason.memberId ?? reason.taskId ?? "run"}/${index}`} style={[s.waitRow, index > 0 && [s.waitRowGap, s.rowRule]]}>
            <View style={s.waitHead}>
              <Chip label={waitReasonLabel(reason.kind)} tone={waitReasonTone(reason.kind)} />
              {timing ? <Text style={[t.note, s.timing]}>{timing}</Text> : null}
            </View>
            <Clamp text={reason.summary} lines={3} />
            {blockedByTitles.length ? <Text style={t.note}>Blocked by: {blockedByTitles.join(", ")}</Text> : null}
            {member ? <View style={s.actions}>
              <Button
                compact
                secondary
                glyph="terminal"
                title="Open log"
                accessibilityLabel={`Open log for ${memberRole}${memberTaskTitle ? `, ${memberTaskTitle}` : ""}`}
                onPress={() => onSelectMember(member)}
              />
            </View> : null}
          </View>;
        })}
      </Card>
    </Section> : null}

    <Disclosure title={`Outcome groups (${groups.length})${pendingAssessments ? ` · ${pendingAssessments} waiting for you` : ""}`}>
      {groups.length ? <Card style={s.card}>
        {groups.map((group, index) => <View key={group.id} style={[s.groupRow, index > 0 && s.rowRule]}>
          <View style={s.rowHead}>
            <Text style={s.criterionId}>{group.id}</Text>
            <Text style={[t.note, s.fill]} numberOfLines={1}>{group.check}</Text>
            <ProgressBar done={group.done} total={group.total} width={theme.size.progressShort} />
          </View>
          <Clamp text={group.statement} lines={3} />
          <Text style={t.note}>{group.integrationSummary}</Text>
          {group.provisionalAssessment ? <View style={s.chips}>
            <Chip
              label={`${group.provisionalAssessment.label} · ${ASSESSMENT_LABELS[group.provisionalAssessment.state]}`}
              tone={group.provisionalAssessment.state === "not-met" ? "error" : group.provisionalAssessment.state === "pending-owner" || group.provisionalAssessment.state === "inconclusive" ? "attention" : undefined}
            />
          </View> : null}
        </View>)}
      </Card> : <Card style={s.card}>
        <View style={s.rowHead}>
          <ProgressBar done={progress.done} total={progress.total} width={theme.size.progressShort} />
          <Text style={t.strong}>{progress.done} of {progress.total} tasks integrated</Text>
        </View>
        <Text style={t.note}>No pinned goal criteria for this run.</Text>
      </Card>}
    </Disclosure>

    {reviewerClaims.length ? <Disclosure title={`Reviewer claims (${reviewerClaims.length})${negativeClaims ? ` · ${negativeClaims} not verified` : ""}`}>
      <Card style={s.card}>
        <Text style={t.note}>Reviewer claim · rev {reviewerClaims[0]!.revision}</Text>
        {reviewerClaims.map((item, index) => <View key={item.criterion} style={[s.claimItem, index > 0 && s.rowRule]}>
          <View style={s.rowHead}>
            <Text style={t.strong}>Acceptance #{item.criterion}</Text>
            <Chip
              label={`Reviewer claim · ${ACCEPTANCE_LABELS[item.verdict]}`}
              tone={item.verdict === "not-verified" ? "error" : item.verdict === "inconclusive" ? "attention" : undefined}
            />
          </View>
          {item.statement ? <Text style={t.body}>{item.statement}</Text> : null}
          <Text style={t.note}>{item.evidence}</Text>
        </View>)}
      </Card>
    </Disclosure> : null}

    <Section title="Compact roster" count={active.length}>
      {active.length ? <Card style={s.rosterCard}>
        {active.map(({ member }, index) => {
          const roleName = ROLE_NAMES[member.role] ?? member.role;
          const taskTitle = member.taskId ? taskById.get(member.taskId)?.title : undefined;
          const notices = memberScreenNotices(member);
          const accessibilityParts = [
            `${roleName}${taskTitle ? `, ${taskTitle}` : ""}`,
            MEMBER_LABELS[member.status] ?? member.status,
            ...notices.map(notice => notice.text),
            "Open agent log",
          ];
          return <Pressable
            key={member.memberId}
            accessibilityRole="button"
            accessibilityLabel={accessibilityParts.join(". ")}
            onPress={() => onSelectMember(member)}
            style={({ pressed }) => [s.rosterRow, index > 0 && s.rowRule, pressed && s.pressed]}
          >
            <StatusIcon kind={memberKind(member.status)} size={theme.icon.small} />
            <View style={s.fill}>
              <Text style={s.memberTitle} numberOfLines={1}>
                {roleName}{taskTitle ? ` · ${taskTitle}` : ""}
              </Text>
              <Text style={t.note} numberOfLines={1}>{MEMBER_LABELS[member.status] ?? member.status}</Text>
              {notices.map(notice => (
                <Text key={notice.kind} style={notice.tone === "error" ? t.error : t.warning} numberOfLines={2}>
                  {notice.text}
                </Text>
              ))}
            </View>
          </Pressable>;
        })}
      </Card> : <Text style={t.note}>No active or waiting agents in the current revision.</Text>}

      {finished.length ? <Disclosure title={`Finished (${finished.length})`}>
        {finished.map(({ member, replacedByMemberId }) => {
          const replacement = replacedByMemberId ? memberById.get(replacedByMemberId) : undefined;
          const roleName = ROLE_NAMES[member.role] ?? member.role;
          const taskTitle = member.taskId ? taskById.get(member.taskId)?.title : undefined;
          const replacementRole = replacement ? (ROLE_NAMES[replacement.role] ?? replacement.role) : undefined;
          const replacementTaskTitle = replacement?.taskId ? taskById.get(replacement.taskId)?.title : undefined;
          const notices = memberScreenNotices(member);
          return <View key={member.memberId} style={s.finishedRow}>
            <View style={s.rowHead}>
              <StatusIcon kind={memberKind(member.status)} size={theme.icon.inline} />
              <Text style={[s.memberTitle, s.fill]} numberOfLines={1}>
                {roleName}{taskTitle ? ` · ${taskTitle}` : ""}
              </Text>
              <Text style={t.note}>{MEMBER_LABELS[member.status] ?? member.status}{member.revision !== team.revision ? ` · rev ${member.revision}` : ""}</Text>
            </View>
            {notices.map(notice => (
              <Text key={notice.kind} style={notice.tone === "error" ? t.error : t.warning} numberOfLines={2}>
                {notice.text}
              </Text>
            ))}
            {member.stoppedReason ? <Text style={t.warning} numberOfLines={2}>Stopped: {member.stoppedReason}</Text> : null}
            <View style={s.actions}>
              <Button
                compact
                secondary
                glyph="terminal"
                title="Open log"
                accessibilityLabel={`Open log for ${roleName}${taskTitle ? `, ${taskTitle}` : ""}`}
                onPress={() => onSelectMember(member)}
              />
              {replacement && isFailedOrStopped(member) ? <Button
                compact
                secondary
                glyph="forward"
                title="Jump to replacement"
                accessibilityLabel={`Jump to replacement ${replacementRole}${replacementTaskTitle ? `, ${replacementTaskTitle}` : ""}`}
                onPress={() => onSelectMember(replacement)}
              /> : null}
            </View>
          </View>;
        })}
      </Disclosure> : null}
    </Section>
  </>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  card: { gap: theme.space.compact },
  waitRow: { gap: theme.space.iconGap },
  waitRowGap: { paddingTop: theme.space.row },
  waitHead: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  timing: { flexShrink: 1 },
  groupRow: { gap: theme.space.iconGap, paddingTop: theme.space.compact },
  rowRule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  rowHead: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  criterionId: { fontFamily: theme.mono, ...theme.type.caption, fontWeight: "700", color: theme.colors.secondaryInk },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.iconGap },
  claimItem: { gap: theme.space.tight, paddingTop: theme.space.compact },
  rosterCard: { padding: 0, gap: 0, overflow: "hidden" },
  rosterRow: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingHorizontal: theme.space.row, paddingVertical: theme.space.row, minHeight: theme.size.target },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  memberTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  finishedRow: { gap: theme.space.iconGap, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.compact },
});
