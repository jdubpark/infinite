import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle } from "react-native-svg";
import {
  FEED_MAX_POST_LENGTH,
  authorityLabel,
  formatFeedTimestamp,
  type FeedCreatePostRequest,
  type FeedDispatchMode,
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
  const size = 24;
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
  onClose: () => void;
  onSubmit: (payload: Omit<FeedCreatePostRequest, "requestId">) => Promise<unknown>;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const insets = useSafeAreaInsets();
  const [body, setBody] = useState("");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [dispatchMode, setDispatchMode] = useState<FeedDispatchMode>("broadcast");
  const steering = useFeedSteering(role, replyTo);
  const [projectId, setProjectId] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const readyProjects = useMemo(() => projects.filter((project) => teamReady(project)), [projects]);
  const selectedProject = readyProjects.find((project) => project.id === projectId);
  const effectiveProjectId = selectedProject?.id ?? "";
  const isReply = Boolean(replyTo);
  const isOwner = role === "owner";

  const availableModes = useMemo(() => {
    if (!isOwner || isReply || quotePost) return [];
    return DISPATCH_OPTIONS.filter((option) => {
      if (option.mode === "goal") return goalsEnabled;
      if (option.mode === "team") return teamsEnabled;
      return true;
    });
  }, [goalsEnabled, isOwner, isReply, quotePost, teamsEnabled]);

  const showDispatch = availableModes.length > 1;
  const effectiveDispatchMode: FeedDispatchMode = availableModes.some((item) => item.mode === dispatchMode)
    ? dispatchMode
    : "broadcast";
  const launchMode = effectiveDispatchMode === "goal" || effectiveDispatchMode === "team";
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
    role !== "viewer" &&
    role !== undefined &&
    !steering.changed &&
    !launchUnavailable &&
    !missingLaunchProject;

  const resetAndClose = () => {
    if (submitting) return;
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
    if (!canPost) return;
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
      await onSubmit({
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
      setSubmitting(false);
    }
  };

  const avatarFallback = ownerProfile ?? {
    accentColor: feedTheme.colors.blue,
    avatarInitials: "YO",
    status: "idle" as const,
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={resetAndClose}>
      <KeyboardAvoidingView
        style={[s.screen, { paddingTop: insets.top }]}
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
            accessibilityLabel={isReply ? "Reply" : "Post"}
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
              <Text style={s.postText}>{isReply ? "Reply" : "Post"}</Text>
            )}
          </Pressable>
        </View>

        <ScrollView style={s.scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={s.scrollBody}>
          {replyTo ? (
            <View style={s.replyContext}>
              <View style={s.replyGutter}>
                <FeedAvatar profile={replyTo.author} size={36} />
                <View style={s.replyLine} />
              </View>
              <View style={s.replyContent}>
                <View style={s.nameRow}>
                  <Text style={s.replyName} numberOfLines={1}>
                    {replyTo.author.displayName}
                  </Text>
                  <BadgeIcon badge={replyTo.author.badge} size={13} />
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

          <View style={s.composeRow}>
            <FeedAvatar profile={avatarFallback} size={40} />
            <TextInput
              style={s.input}
              value={body}
              onChangeText={setBody}
              editable={!submitting}
              onSelectionChange={handleSelection}
              multiline
              autoFocus
              placeholder={
                replyTo
                  ? effectiveSteer && steerTarget
                    ? `Steer ${steerTarget.kind}`
                    : "Post your reply"
                  : effectiveDispatchMode === "goal"
                    ? "Describe the goal to launch"
                    : effectiveDispatchMode === "team"
                      ? "Describe the team task to launch"
                      : "Post to your agents..."
              }
              placeholderTextColor={feedTheme.colors.secondary}
              selectionColor={feedTheme.colors.blue}
              keyboardAppearance={feedTheme.scheme}
              textAlignVertical="top"
              accessibilityLabel="Post text"
            />
          </View>

          {quotePost ? (
            <View style={s.quotePreview}>
              <View style={s.nameRow}>
                <FeedAvatar profile={quotePost.author} size={18} />
                <Text style={s.quoteName} numberOfLines={1}>
                  {quotePost.author.displayName}
                </Text>
                <BadgeIcon badge={quotePost.author.badge} size={13} />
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
              {readyProjects.length ? "Select a project to launch this work." : "No project has required team checks yet."}
            </Text>
          ) : null}
          {!online ? <Text style={s.error}>Offline. Connect before posting.</Text> : null}
          {error ? <Text style={s.error}>{error}</Text> : null}
        </ScrollView>

        {!submitting && suggestions.length > 0 ? (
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
                  <FeedAvatar profile={profile} size={20} />
                  <Text style={s.mentionName} numberOfLines={1}>
                    {profile.displayName}
                  </Text>
                  <BadgeIcon badge={profile.badge} size={12} />
                  <Text style={s.mentionHandle}>@{profile.handle}</Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        ) : null}

        <View style={[s.toolbar, { paddingBottom: Math.max(insets.bottom, 10) }]}>
          {steering.changed || launchUnavailable ? (
            <Pressable
              accessibilityRole="button"
              disabled={submitting}
              onPress={() => {
                steering.reset();
                setDispatchMode("broadcast");
              }}
              style={s.modePill}
            >
              <Text style={s.modeText}>{steering.changed ? "Target changed. Clear steering" : "Launch unavailable. Switch to broadcast"}</Text>
            </Pressable>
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
                  effectiveSteer && s.modePillActive,
                  pressed && s.dim,
                ]}
              >
                <Text style={[s.modeText, effectiveSteer && s.modeTextActive]}>
                  {effectiveSteer ? "✓ " : ""}Steer {steerTarget.kind}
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
          <CharacterRing count={body.length} max={FEED_MAX_POST_LENGTH} />
        </View>
      </KeyboardAvoidingView>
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
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  cancelBtn: {
    minHeight: 36,
    justifyContent: "center",
    paddingHorizontal: 4,
  },
  cancelText: {
    fontSize: 16,
    color: feedTheme.colors.ink,
  },
  postBtn: {
    minHeight: 34,
    minWidth: 72,
    paddingHorizontal: 18,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.blue,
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
    fontSize: 15,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
  },
  scroll: {
    flex: 1,
  },
  scrollBody: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 24,
    gap: 12,
  },
  replyContext: {
    flexDirection: "row",
    gap: 10,
  },
  replyGutter: {
    width: 40,
    alignItems: "center",
  },
  replyLine: {
    flex: 1,
    width: 2,
    minHeight: 20,
    marginTop: 4,
    backgroundColor: feedTheme.colors.threadLine,
  },
  replyContent: {
    flex: 1,
    gap: 4,
    paddingBottom: 8,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  replyName: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  replyMeta: {
    flexShrink: 2,
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  previewAuthority: {
    marginTop: 4,
    fontSize: 12,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  replyBody: {
    fontSize: 14,
    lineHeight: 20,
    color: feedTheme.colors.ink,
  },
  replyingTo: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
    marginTop: 4,
  },
  blueText: {
    color: feedTheme.colors.blue,
  },
  composeRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  input: {
    flex: 1,
    minHeight: 140,
    fontSize: 18,
    lineHeight: 25,
    color: feedTheme.colors.ink,
    paddingTop: 6,
    paddingBottom: 8,
  },
  quotePreview: {
    marginLeft: 50,
    borderWidth: 1,
    borderColor: feedTheme.colors.hairline,
    borderRadius: feedTheme.radius.card,
    padding: 12,
    gap: 5,
  },
  quoteName: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  quoteBody: {
    fontSize: 14,
    lineHeight: 19,
    color: feedTheme.colors.ink,
  },
  error: {
    marginLeft: 50,
    fontSize: 13,
    lineHeight: 18,
    color: feedTheme.colors.fight,
  },
  mentionBar: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.surface,
  },
  mentionList: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  mentionChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.input,
  },
  mentionName: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  mentionHandle: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    paddingHorizontal: 14,
    paddingTop: 10,
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.canvas,
  },
  dispatchArea: {
    flex: 1,
    minWidth: 0,
  },
  modeRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingRight: 8,
  },
  modePill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.canvas,
  },
  modePillActive: {
    borderColor: feedTheme.colors.blue,
    backgroundColor: feedTheme.colors.blueTint,
  },
  modeText: {
    fontSize: 13,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  modeTextActive: {
    color: feedTheme.colors.blue,
  },
  projectPill: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.hairline,
    maxWidth: 140,
  },
  projectPillActive: {
    borderColor: feedTheme.colors.gold,
    backgroundColor: feedTheme.colors.goldTint,
  },
  projectText: {
    fontSize: 12,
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
    gap: 6,
  },
  counterNum: {
    fontSize: 12,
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
