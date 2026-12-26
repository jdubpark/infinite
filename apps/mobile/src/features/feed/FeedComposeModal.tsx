import { theme } from "../../theme";
import { useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Modal } from "../../components/Modal";
import { Glyph } from "../../components/Icon";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle } from "react-native-svg";
import {
  FEED_MAX_POST_LENGTH,
  authorityLabel,
  formatDetailedTimestamp,
  formatFeedTimestamp,
  type FeedCreatePostRequest,
  type FeedDispatchMode,
  type FeedOpportunity,
  type FeedPostView,
  type FeedProfile,
} from "@infinite/attention/feed";
import type { Me } from "../../api/client";
import { teamReady, type TeamProject } from "../teams/model";
import { BadgeIcon } from "./icons";
import { FeedAvatar, MentionText, formatFeedError, profileByline, profileTag } from "./parts";
import { useFeedSteering } from "./useFeedShared";
import { feedStyles, useFeedTheme } from "./theme";

type MentionMatch = {
  start: number;
  end: number;
  query: string;
};

function findMentionToken(text: string, cursor: number): MentionMatch | null {
  const before = text.slice(0, cursor);
  const match = /(^|\s)@([a-zA-Z0-9_]*)$/.exec(before);
  if (!match) return null;
  const query = match[2] ?? "";
  return {
    start: cursor - query.length - 1,
    end: cursor,
    query: query.toLowerCase(),
  };
}

function CharacterRing({ count, max }: { count: number; max: number }) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const remaining = max - count;
  const warn = count >= max - 50;
  const over = count > max;
  const size = theme.icon.tab;
  const stroke = 2.4;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const progress = Math.min(1, count / max);
  const strokeColor = over
    ? feedTheme.colors.fight
    : warn
      ? feedTheme.colors.amber
      : feedTheme.colors.blue;
  return (
    <View style={s.counterWrap} accessible accessibilityLabel={`${remaining} characters remaining`}>
      <Svg key={`${feedTheme.scheme}/${count}`} width={size} height={size}>
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={feedTheme.colors.hairline}
          strokeWidth={stroke}
          fill="none"
        />
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={strokeColor}
          strokeWidth={stroke}
          strokeDasharray={`${circumference} ${circumference}`}
          strokeDashoffset={circumference * (1 - progress)}
          strokeLinecap="round"
          fill="none"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </Svg>
      {warn ? (
        <Text style={[s.counterNum, over ? s.overText : s.warnText]}>
          {remaining}
        </Text>
      ) : null}
    </View>
  );
}

const DISPATCH_OPTIONS: { mode: FeedDispatchMode; label: string }[] = [
  { mode: "broadcast", label: "Broadcast" },
  { mode: "goal", label: "Goal" },
  { mode: "team", label: "Team" },
];

export type OpportunityDraft = {
  item: FeedOpportunity;
  mode: "broadcast" | "team" | "goal";
};

function proposalText({ item, mode }: OpportunityDraft) {
  const proposal = `${item.question}\n\n${item.nextStep}`;
  if (mode === "broadcast") return proposal;
  const scope = mode === "team"
    ? "Build a small prototype and report what it shows."
    : "Test this idea and report a measurable outcome.";
  return `${item.question}\n\n${scope} Do not deploy. Treat the following as a suggestion to assess.\n\n${item.nextStep}`;
}

const OPPORTUNITY_ACTIONS: Record<OpportunityDraft["mode"], { title: string; detail?: string }> = {
  broadcast: {
    title: "Reply to the source post",
  },
  team: {
    title: "Start a team prototype",
    detail: "Runs under this project’s usual delivery settings.",
  },
  goal: {
    title: "Start a goal",
    detail: "Define success in the draft before you start.",
  },
};

function sourceLine({ authority, createdAt }: FeedOpportunity["source"]) {
  const label = authority === "evaluator-assessment" ? "Evaluator assessment" : authorityLabel(authority);
  return [label, formatDetailedTimestamp(createdAt)].filter(Boolean).join(" · ");
}

export function FeedComposeModal({
  visible,
  ownerProfile,
  profiles,
  projects,
  goalsEnabled = false,
  teamsEnabled = false,
  role,
  online,
  replyTo,
  quotePost,
  opportunity,
  onClose,
  onSubmit,
}: {
  visible: boolean;
  ownerProfile: FeedProfile | null;
  profiles: FeedProfile[];
  projects: TeamProject[];
  goalsEnabled?: boolean;
  teamsEnabled?: boolean;
  role?: Me["role"];
  online: boolean;
  replyTo?: FeedPostView | null;
  quotePost?: FeedPostView | null;
  opportunity?: OpportunityDraft & { blocked?: string; retryBody?: string; refreshing: boolean };
  onClose: () => void;
  onSubmit: (payload: Omit<FeedCreatePostRequest, "requestId">) => Promise<unknown>;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const insets = useSafeAreaInsets();
  const [body, setBody] = useState(() => opportunity ? proposalText(opportunity) : "");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [dispatchMode, setDispatchMode] = useState<FeedDispatchMode>("broadcast");
  const steering = useFeedSteering(role, opportunity ? null : replyTo);
  const [projectId, setProjectId] = useState<string>("");
  const sending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const readyProjects = useMemo(() => projects.filter((project) => teamReady(project)), [projects]);
  const selectedProject = readyProjects.find((project) => project.id === projectId);
  const effectiveProjectId = selectedProject?.id ?? "";
  const isReply = opportunity ? opportunity.mode === "broadcast" : Boolean(replyTo);
  const isOwner = role === "owner";
  const retry = !!opportunity?.retryBody;
  const draftText = opportunity?.retryBody ?? body;
  const showError = Boolean(error) && !retry;
  const hasNotice = retry || Boolean(opportunity?.blocked) || !online || showError;

  const availableModes = useMemo(() => {
    if (!isOwner || isReply || quotePost) return [];
    return DISPATCH_OPTIONS.filter((option) => {
      if (option.mode === "goal") return goalsEnabled;
      if (option.mode === "team") return teamsEnabled;
      return true;
    });
  }, [goalsEnabled, isOwner, isReply, quotePost, teamsEnabled]);

  const showDispatch = !opportunity && availableModes.length > 1;
  const effectiveDispatchMode: FeedDispatchMode = availableModes.some((item) => item.mode === dispatchMode)
    ? dispatchMode
    : "broadcast";
  const launchMode = effectiveDispatchMode === "goal" || effectiveDispatchMode === "team";
  const startMode = opportunity ? opportunity.mode : effectiveDispatchMode;
  const submitLabel = retry ? "Retry" : isReply ? "Reply" :
    startMode === "team" ? "Start team" : startMode === "goal" ? "Start goal" : "Post";
  const launchUnavailable = dispatchMode !== effectiveDispatchMode;
  const { target: steerTarget, enabled: effectiveSteer } = steering;

  const activeMention = useMemo(
    () => findMentionToken(body, selection.end),
    [body, selection.end],
  );

  const suggestions = useMemo(() => {
    if (!activeMention) return [];
    const q = activeMention.query;
    return profiles
      .filter((profile) => profile.tier !== "owner")
      .filter((profile) => !q || profile.handle.toLowerCase().includes(q) || profile.displayName.toLowerCase().includes(q))
      .slice(0, 6);
  }, [activeMention, profiles]);

  const trimmed = body.trim();
  const tooLong = body.length > FEED_MAX_POST_LENGTH;
  const missingLaunchProject = showDispatch && launchMode && !effectiveProjectId;
  const canPost =
    trimmed.length > 0 &&
    !tooLong &&
    !submitting &&
    online &&
    (!opportunity || (isOwner && !opportunity.blocked && !opportunity.refreshing)) &&
    role !== "viewer" &&
    role !== undefined &&
    !steering.changed &&
    !launchUnavailable &&
    !missingLaunchProject;

  const resetAndClose = () => {
    if (sending.current) return;
    setBody("");
    setSelection({ start: 0, end: 0 });
    setDispatchMode("broadcast");
    steering.reset();
    setError("");
    onClose();
  };

  const insertMention = (handle: string) => {
    if (!activeMention) return;
    const prefix = body.slice(0, activeMention.start);
    const suffix = body.slice(activeMention.end);
    const insertion = `@${handle} `;
    const next = `${prefix}${insertion}${suffix}`;
    const caret = prefix.length + insertion.length;
    setBody(next);
    setSelection({ start: caret, end: caret });
  };

  const handleSelection = (event: { nativeEvent: { selection: { start: number; end: number } } }) => {
    setSelection(event.nativeEvent.selection);
  };

  const submit = async () => {
    if (!canPost || sending.current) return;
    sending.current = true;
    setSubmitting(true);
    setError("");
    const mode: FeedDispatchMode = isReply
      ? effectiveSteer
        ? "steer"
        : "broadcast"
      : quotePost
        ? "broadcast"
        : effectiveDispatchMode;
    try {
      await onSubmit(opportunity ? {
        body: trimmed,
        opportunityId: opportunity.item.id,
        dispatchMode: opportunity.mode,
        ...(isReply ? { replyToId: opportunity.item.source.postId } : { projectId: opportunity.item.projectId }),
      } : {
        body: trimmed,
        replyToId: replyTo?.id,
        quotePostId: quotePost?.id,
        dispatchMode: mode,
        expectedTarget: effectiveSteer && steerTarget ? { kind: steerTarget.kind, id: steerTarget.id } : undefined,
        projectId: launchMode && effectiveProjectId ? effectiveProjectId : undefined,
      });
      setBody("");
      setSelection({ start: 0, end: 0 });
      setDispatchMode("broadcast");
      steering.reset();
      onClose();
    } catch (err) {
      setError(formatFeedError(err, "Could not publish post."));
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  const avatarFallback = ownerProfile ?? {
    accentColor: feedTheme.colors.blueFill,
    avatarInitials: "YO",
    status: "idle" as const,
  };

  const input = (
    <TextInput
      style={[opportunity ? s.draftInput : s.input, retry && s.draftLocked]}
      value={draftText}
      onChangeText={setBody}
      editable={!submitting && !retry}
      onSelectionChange={handleSelection}
      multiline
      autoFocus={!opportunity}
      placeholder={
        opportunity ? "Edit the proposal" : replyTo
          ? effectiveSteer && steerTarget
            ? `Steer ${steerTarget.kind}`
            : "Write a reply"
          : effectiveDispatchMode === "goal"
            ? "Describe the goal"
            : effectiveDispatchMode === "team"
              ? "Describe the team task"
              : "Post to your agents"
      }
      placeholderTextColor={feedTheme.colors.secondary}
      selectionColor={feedTheme.colors.blue}
      keyboardAppearance={feedTheme.scheme}
      textAlignVertical="top"
      accessibilityLabel="Post text"
    />
  );

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={resetAndClose}>
      <View style={s.screen}>
        <KeyboardAvoidingView
          style={[s.screen, theme.frame.reading, { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right }]}
          behavior={Platform.OS === "ios" ? "padding" : "height"}
        >
          <View style={s.header}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              disabled={submitting}
              onPress={resetAndClose}
              style={({ pressed }) => [s.cancelBtn, pressed && s.dim]}
            >
              <Text style={s.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={submitLabel}
              accessibilityState={{ disabled: !canPost }}
              disabled={!canPost}
              onPress={() => void submit()}
              style={({ pressed }) => [
                s.postBtn,
                !canPost && s.postBtnDisabled,
                pressed && canPost && s.postBtnPressed,
              ]}
            >
              {submitting ? (
                <ActivityIndicator size="small" color={feedTheme.colors.onAccent} />
              ) : (
                <Text style={s.postText}>{submitLabel}</Text>
              )}
            </Pressable>
          </View>

          <ScrollView style={s.scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={s.scrollBody}>
            {opportunity && hasNotice ? (
              <View style={s.notices}>
                {retry ? (
                  <Text style={s.notice} accessibilityRole="alert">
                    The host may have accepted this request. Retry sends the same draft with the same request ID.
                  </Text>
                ) : null}
                {opportunity.blocked ? <Text style={s.notice} accessibilityRole="alert">{opportunity.blocked}</Text> : null}
                {!online ? <Text style={s.notice}>Offline. Connect before posting.</Text> : null}
                {showError ? <Text style={s.noticeError} accessibilityRole="alert">{error}</Text> : null}
              </View>
            ) : null}
            {opportunity ? (
              <View style={s.brief}>
                <View style={s.briefRow}>
                  <Text style={s.briefLabel}>Action</Text>
                  <Text style={s.briefTitle}>{OPPORTUNITY_ACTIONS[opportunity.mode].title}</Text>
                  {OPPORTUNITY_ACTIONS[opportunity.mode].detail ? <Text style={s.briefMeta}>{OPPORTUNITY_ACTIONS[opportunity.mode].detail}</Text> : null}
                </View>
                <View style={s.briefRow}>
                  <Text style={s.briefLabel}>Project</Text>
                  <Text style={s.briefValue}>{opportunity.item.projectName}</Text>
                </View>
                <View style={s.briefRow}>
                  <Text style={s.briefLabel}>Evidence</Text>
                  <Text style={s.briefMeta}>{sourceLine(opportunity.item.source)}</Text>
                  <Text style={s.briefValue} numberOfLines={6}>{opportunity.item.source.body}</Text>
                </View>
              </View>
            ) : null}
            {replyTo ? (
              <View style={s.replyContext}>
                <View style={s.replyGutter}>
                  <FeedAvatar profile={replyTo.author} size={theme.size.avatar} />
                  <View style={s.replyLine} />
                </View>
                <View style={s.replyContent}>
                  <View style={s.nameRow}>
                    <Text style={s.replyName} numberOfLines={1}>
                      {replyTo.author.displayName}
                    </Text>
                    <BadgeIcon badge={replyTo.author.badge} size={theme.icon.inline} />
                    <Text style={s.replyMeta} numberOfLines={1}>
                      {profileByline(replyTo.author)} · {formatFeedTimestamp(replyTo.createdAt)}
                    </Text>
                  </View>
                  <MentionText body={replyTo.body} style={s.replyBody} numberOfLines={4} />
                  <Text style={s.previewAuthority}>{authorityLabel(replyTo.authority)}</Text>
                  <Text style={s.replyingTo}>
                    Replying to <Text style={s.blueText}>{profileTag(replyTo.author)}</Text>
                  </Text>
                </View>
              </View>
            ) : null}

            {opportunity ? (
              <View style={s.draft}>
                <Text style={s.briefLabel}>{retry ? "Draft · locked for retry" : "Draft · edit before you send"}</Text>
                {input}
              </View>
            ) : (
              <View style={s.composeRow}>
                <FeedAvatar profile={avatarFallback} size={theme.size.avatar} />
                {input}
              </View>
            )}

            {quotePost ? (
              <View style={s.quotePreview}>
                <View style={s.nameRow}>
                  <FeedAvatar profile={quotePost.author} size={theme.size.badge} />
                  <Text style={s.quoteName} numberOfLines={1}>
                    {quotePost.author.displayName}
                  </Text>
                  <BadgeIcon badge={quotePost.author.badge} size={theme.icon.inline} />
                  <Text style={s.replyMeta} numberOfLines={1}>
                    {profileByline(quotePost.author)}
                  </Text>
                </View>
                <MentionText body={quotePost.body} style={s.quoteBody} numberOfLines={4} />
                <Text style={s.previewAuthority}>{authorityLabel(quotePost.authority)}</Text>
              </View>
            ) : null}

            {missingLaunchProject ? (
              <Text style={s.error}>
                {readyProjects.length ? "Choose a project." : "No project has the required team checks yet."}
              </Text>
            ) : null}
            {!opportunity && !online ? <Text style={s.error}>Offline. Connect before posting.</Text> : null}
            {!opportunity && error ? <Text style={s.error} accessibilityRole="alert">{error}</Text> : null}
          </ScrollView>

          {!submitting && !retry && suggestions.length > 0 ? (
            <View style={s.mentionBar}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" contentContainerStyle={s.mentionList}>
                {suggestions.map((profile) => (
                  <Pressable
                    key={profile.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Mention ${profile.handle}`}
                    onPress={() => insertMention(profile.handle)}
                    style={({ pressed }) => [s.mentionChip, pressed && s.dim]}
                  >
                    <FeedAvatar profile={profile} size={theme.size.badge} />
                    <Text style={s.mentionName} numberOfLines={1}>
                      {profile.displayName}
                    </Text>
                    <BadgeIcon badge={profile.badge} size={theme.icon.inline} />
                    <Text style={s.mentionHandle}>@{profile.handle}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          ) : null}

          <View style={[s.toolbar, { paddingBottom: Math.max(insets.bottom, theme.space.tight) }]}>
            {steering.changed || launchUnavailable ? (
              <View style={s.dispatchArea}>
                <Pressable
                  accessibilityRole="button"
                  disabled={submitting}
                  onPress={() => {
                    steering.reset();
                    setDispatchMode("broadcast");
                  }}
                  style={({ pressed }) => [s.modePill, s.modePillFit, pressed && s.dim]}
                >
                  <Text style={s.modeText}>{steering.changed ? "Target changed. Clear steering" : "Launch unavailable. Switch to broadcast"}</Text>
                </Pressable>
              </View>
            ) : steerTarget ? (
              <View style={s.dispatchArea}>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: effectiveSteer }}
                  accessibilityLabel={`Steer ${steerTarget.kind}`}
                  disabled={submitting}
                  onPress={steering.toggle}
                  style={({ pressed }) => [
                    s.modePill,
                    s.modePillFit,
                    effectiveSteer && s.modePillActive,
                    pressed && s.dim,
                  ]}
                >
                  {effectiveSteer ? <Glyph name="check" size={theme.icon.small} color={feedTheme.colors.blue} /> : null}
                  <Text style={[s.modeText, effectiveSteer && s.modeTextActive]}>
                    Steer {steerTarget.kind}
                  </Text>
                </Pressable>
              </View>
            ) : showDispatch ? (
              <View style={s.dispatchArea}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always" contentContainerStyle={s.modeRow}>
                  {availableModes.map((option) => {
                    const active = effectiveDispatchMode === option.mode;
                    return (
                      <Pressable
                        key={option.mode}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={`Mode ${option.label}`}
                        disabled={submitting}
                        onPress={() => {
                          setDispatchMode(option.mode);
                          if (option.mode !== "broadcast" && !selectedProject) setProjectId(readyProjects[0]?.id ?? "");
                        }}
                        style={({ pressed }) => [
                          s.modePill,
                          active && s.modePillActive,
                          pressed && s.dim,
                        ]}
                      >
                        <Text style={[s.modeText, active && s.modeTextActive]}>{option.label}</Text>
                      </Pressable>
                    );
                  })}
                  {launchMode && readyProjects.length > 0 ? (
                    readyProjects.map((project) => {
                      const selected = project.id === effectiveProjectId;
                      return (
                        <Pressable
                          key={project.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          accessibilityLabel={`Project ${project.name}`}
                          disabled={submitting}
                          onPress={() => setProjectId(project.id)}
                          style={({ pressed }) => [
                            s.projectPill,
                            selected && s.projectPillActive,
                            pressed && s.dim,
                          ]}
                        >
                          <Text style={[s.projectText, selected && s.projectTextActive]} numberOfLines={1}>
                            {project.name}
                          </Text>
                        </Pressable>
                      );
                    })
                  ) : null}
                </ScrollView>
              </View>
            ) : (
              <View style={s.spacer} />
            )}
            <CharacterRing count={draftText.length} max={FEED_MAX_POST_LENGTH} />
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
  },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.space.inset,
    paddingVertical: theme.space.iconInset,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  cancelBtn: {
    minHeight: theme.size.target,
    minWidth: theme.size.target,
    justifyContent: "center",
    paddingHorizontal: theme.space.tight,
  },
  cancelText: {
    ...theme.type.body,
    color: feedTheme.colors.ink,
  },
  postBtn: {
    minHeight: theme.size.target,
    minWidth: theme.size.target + theme.space.section,
    maxWidth: "100%",
    paddingHorizontal: theme.space.inset,
    borderRadius: theme.radius.capsule,
    backgroundColor: feedTheme.colors.blueFill,
    alignItems: "center",
    justifyContent: "center",
  },
  postBtnPressed: {
    backgroundColor: feedTheme.colors.bluePressed,
  },
  postBtnDisabled: {
    opacity: 0.45,
  },
  postText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
  },
  notices: {
    gap: theme.space.tight,
  },
  notice: {
    ...theme.type.compact,
    color: feedTheme.colors.amber,
  },
  noticeError: {
    ...theme.type.compact,
    color: feedTheme.colors.fight,
  },
  brief: {
    gap: theme.space.row,
    paddingBottom: theme.space.row,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  briefRow: {
    gap: theme.space.micro,
  },
  briefLabel: {
    ...theme.type.caption,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  briefTitle: {
    ...theme.type.body,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  briefValue: {
    ...theme.type.compact,
    color: feedTheme.colors.ink,
  },
  briefMeta: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  draft: {
    gap: theme.space.iconGap,
  },
  draftInput: {
    minHeight: theme.size.editorMin,
    ...theme.type.body,
    color: feedTheme.colors.ink,
    paddingHorizontal: theme.space.row,
    paddingTop: theme.space.row,
    paddingBottom: theme.space.row,
    borderRadius: theme.radius.panel,
    backgroundColor: feedTheme.colors.input,
  },
  draftLocked: {
    color: feedTheme.colors.secondary,
  },
  scroll: {
    flex: 1,
  },
  scrollBody: {
    paddingHorizontal: theme.space.inset,
    paddingTop: theme.space.row,
    paddingBottom: theme.space.section,
    gap: theme.space.row,
  },
  replyContext: {
    flexDirection: "row",
    gap: theme.space.iconInset,
  },
  replyGutter: {
    width: theme.size.avatar,
    alignItems: "center",
  },
  replyLine: {
    flex: 1,
    width: theme.space.micro,
    minHeight: theme.size.badge,
    marginTop: theme.space.tight,
    backgroundColor: feedTheme.colors.threadLine,
  },
  replyContent: {
    flex: 1,
    gap: theme.space.tight,
    paddingBottom: theme.space.compact,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.tight,
    minWidth: theme.space.none,
  },
  replyName: {
    flexShrink: 1,
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  replyMeta: {
    flexShrink: 2,
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  previewAuthority: {
    marginTop: theme.space.tight,
    ...theme.type.caption,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  replyBody: {
    ...theme.type.compact,
    color: feedTheme.colors.ink,
  },
  replyingTo: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
    marginTop: theme.space.tight,
  },
  blueText: {
    color: feedTheme.colors.blue,
  },
  composeRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.space.iconInset,
  },
  input: {
    flex: 1,
    minHeight: theme.size.editorMin,
    ...theme.type.heading,
    color: feedTheme.colors.ink,
    paddingTop: theme.space.iconGap,
    paddingBottom: theme.space.compact,
  },
  quotePreview: {
    marginLeft: theme.size.avatar + theme.space.iconInset,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.hairline,
    borderRadius: theme.radius.panel,
    padding: theme.space.row,
    gap: theme.space.tight,
  },
  quoteName: {
    flexShrink: 1,
    ...theme.type.label,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  quoteBody: {
    ...theme.type.compact,
    color: feedTheme.colors.ink,
  },
  error: {
    marginLeft: theme.size.avatar + theme.space.iconInset,
    ...theme.type.label,
    color: feedTheme.colors.fight,
  },
  mentionBar: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.surface,
  },
  mentionList: {
    alignItems: "center",
    paddingHorizontal: theme.space.row,
    paddingVertical: theme.space.iconGap,
    gap: theme.space.compact,
  },
  mentionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.iconGap,
    minHeight: theme.size.target,
    paddingHorizontal: theme.space.iconInset,
    paddingVertical: theme.space.iconGap,
    borderRadius: theme.radius.capsule,
    backgroundColor: feedTheme.colors.input,
  },
  mentionName: {
    ...theme.type.label,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  mentionHandle: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.space.iconInset,
    paddingHorizontal: theme.space.row,
    paddingTop: theme.space.tight,
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.canvas,
  },
  dispatchArea: {
    flex: 1,
    minWidth: theme.space.none,
    minHeight: theme.size.target,
    justifyContent: "center",
  },
  modeRow: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: theme.size.target,
    gap: theme.space.iconGap,
    paddingRight: theme.space.compact,
  },
  modePill: {
    minHeight: theme.size.target,
    justifyContent: "center",
    paddingHorizontal: theme.space.row,
    paddingVertical: theme.space.iconGap,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.canvas,
  },
  modePillFit: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.tight,
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  modePillActive: {
    borderColor: feedTheme.colors.blue,
    backgroundColor: feedTheme.colors.blueTint,
  },
  modeText: {
    ...theme.type.label,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  modeTextActive: {
    color: feedTheme.colors.blue,
  },
  projectPill: {
    minWidth: theme.size.target,
    minHeight: theme.size.target,
    justifyContent: "center",
    paddingHorizontal: theme.space.iconInset,
    paddingVertical: theme.space.iconGap,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.hairline,
    maxWidth: theme.size.statusMax,
  },
  projectPillActive: {
    borderColor: feedTheme.colors.gold,
    backgroundColor: feedTheme.colors.goldTint,
  },
  projectText: {
    ...theme.type.caption,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  projectTextActive: {
    color: feedTheme.colors.goldInk,
  },
  spacer: {
    flex: 1,
  },
  counterWrap: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: theme.size.target,
    gap: theme.space.iconGap,
  },
  counterNum: {
    ...theme.type.caption,
    fontWeight: "700",
    fontVariant: ["tabular-nums"],
  },
  warnText: {
    color: feedTheme.colors.amber,
  },
  overText: {
    color: feedTheme.colors.fight,
  },
  dim: {
    opacity: 0.7,
  },
}));
