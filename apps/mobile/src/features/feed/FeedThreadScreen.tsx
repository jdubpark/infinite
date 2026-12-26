import { theme } from "../../theme";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Glyph } from "../../components/Icon";
import { useIsFocused, useRouter } from "expo-router";
import {
  FEED_MAX_POST_LENGTH,
  type FeedLinkedEntity,
  type FeedPostView,
  type FeedProfile,
} from "@infinite/attention/feed";
import { connectionKey, type Connection } from "../../api/client";
import { useClock } from "../../api/useClock";
import { FeedComposeModal } from "./FeedComposeModal";
import type { FeedDecisionAnswerPayload } from "./FeedDecisionCard";
import { BackIcon, ComposeIcon, PauseIcon, PlayIcon, RepostIcon, ShareLinkIcon } from "./icons";
import {
  ActionSheetModal,
  FeedHandles,
  ReceiptBanner,
  UnsupportedFeedView,
  confirmProfilePauseResume,
  formatFeedError,
  linkedEntityLabel,
  openLinkedEntity,
  profileControlName,
  profileTag,
  type FeedSheetAction,
} from "./parts";
import { feedStyles, useFeedTheme } from "./theme";
import { TweetCard } from "./TweetCard";
import { useFeedThread } from "./useFeed";
import { useFeedSteering, useReceiptNotice } from "./useFeedShared";

export function FeedThreadScreen({ connection, postId }: { connection: Connection; postId: string }) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const router = useRouter();
  const machine = connectionKey(connection);
  const focused = useIsFocused();
  const clock = useClock(15_000, focused);
  const thread = useFeedThread(connection, postId);
  const receipt = useReceiptNotice();

  const [ancestorsExpanded, setAncestorsExpanded] = useState<boolean>();
  const [replyText, setReplyText] = useState("");
  const [sending, setSending] = useState(false);
  const [replyError, setReplyError] = useState("");
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null);
  const [quoteTarget, setQuoteTarget] = useState<FeedPostView | null>(null);
  const [repostSheetPost, setRepostSheetPost] = useState<FeedPostView | null>(null);
  const [moreSheetPost, setMoreSheetPost] = useState<FeedPostView | null>(null);
  const [answeringPostId, setAnsweringPostId] = useState<string | null>(null);

  const canMutate = thread.role !== undefined && thread.role !== "viewer" && thread.online && !thread.stale;
  const { ancestors, focal, replies, engage, answerDecision, profileByHandle } = thread;
  const { show } = receipt;
  const openDecisionsCount = ancestors.filter(post => post.decision && !post.decision.resolved).length;
  const showAncestors = ancestorsExpanded ?? openDecisionsCount > 0;
  const targetPost = useMemo(() => {
    const allPosts = [...ancestors, ...(focal ? [focal] : []), ...replies];
    if (!replyTargetId) return focal;
    return allPosts.find((item) => item.id === replyTargetId) ?? null;
  }, [ancestors, focal, replies, replyTargetId]);
  const targetMissing = Boolean(replyTargetId && !targetPost);
  const steering = useFeedSteering(thread.role, targetPost);
  const { target: steerTarget, enabled: effectiveSteer } = steering;
  const resetSteeringRef = useRef(steering.reset);
  useEffect(() => {
    resetSteeringRef.current = steering.reset;
  }, [steering.reset]);

  const selectReplyTarget = useCallback((id: string | null) => {
    if (sending) return;
    setReplyTargetId(id);
    resetSteeringRef.current();
  }, [sending]);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)/feed");
  };

  const openPost = useCallback((id: string) => {
    if (id === postId) return;
    router.push({ pathname: "/feed/post/[id]", params: { id, machine } });
  }, [machine, postId, router]);

  const openCard = useCallback((selected: FeedPostView) => openPost(selected.id), [openPost]);

  const openProfile = useCallback((profile: FeedProfile) => {
    router.push({ pathname: "/feed/profile/[id]", params: { id: profile.id, machine } });
  }, [machine, router]);

  const openMention = useCallback((handle: string) => {
    const id = profileByHandle.get(handle.toLowerCase())?.id;
    if (id) router.push({ pathname: "/feed/profile/[id]", params: { id, machine } });
    else router.push({ pathname: "/feed/search", params: { machine, q: `@${handle}` } });
  }, [machine, profileByHandle, router]);

  const openTag = useCallback((tag: string) => {
    router.push({ pathname: "/feed/search", params: { machine, q: `#${tag}` } });
  }, [machine, router]);

  const openEntity = useCallback((entity: FeedLinkedEntity) => {
    openLinkedEntity(router, entity, machine);
  }, [machine, router]);

  const openDecisions = useCallback((decision: string) => {
    router.push({ pathname: "/decisions", params: { machine, decision } });
  }, [machine, router]);

  const openSession = useCallback((sessionId: string) => {
    router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } });
  }, [machine, router]);

  const handleReply = useCallback((target: FeedPostView) => {
    selectReplyTarget(target.id);
  }, [selectReplyTarget]);

  const handleLike = useCallback(async (target: FeedPostView) => {
    try {
      await engage(target.id, "like", !target.viewer.liked);
    } catch {
      return;
    }
  }, [engage]);

  const handleBookmark = useCallback(async (target: FeedPostView) => {
    try {
      await engage(target.id, "bookmark", !target.viewer.bookmarked);
    } catch {
      return;
    }
  }, [engage]);

  const canSendReply =
    Boolean(targetPost) &&
    !targetMissing &&
    !steering.changed &&
    canMutate &&
    replyText.trim().length > 0 &&
    replyText.length <= FEED_MAX_POST_LENGTH &&
    !sending;

  const sendReply = async () => {
    const trimmed = replyText.trim();
    if (!targetPost || !canSendReply) return;
    setSending(true);
    setReplyError("");
    try {
      const res = await thread.createPost({
        body: trimmed,
        replyToId: targetPost.id,
        dispatchMode: effectiveSteer ? "steer" : "broadcast",
        expectedTarget: effectiveSteer && steerTarget ? { kind: steerTarget.kind, id: steerTarget.id } : undefined,
      });
      setReplyText("");
      setReplyTargetId(null);
      steering.reset();
      receipt.show(res.receipt.detail);
    } catch (err) {
      setReplyError(formatFeedError(err, "Could not send reply."));
    } finally {
      setSending(false);
    }
  };

  const handleAnswerDecision = useCallback(async (post: FeedPostView, answer: FeedDecisionAnswerPayload) => {
    setAnsweringPostId(post.id);
    try {
      const res = await answerDecision(post.id, { ...answer, revision: post.decision?.revision });
      show(res.receipt.detail);
    } catch {
      return;
    } finally {
      setAnsweringPostId((current) => (current === post.id ? null : current));
    }
  }, [answerDecision, show]);

  const runAuthorAction = (post: FeedPostView, action: "follow" | "unfollow" | "mute" | "unmute" | "pause" | "resume") => {
    const exec = () => {
      void thread
        .profileAction(post.author, action)
        .then((res) => {
          receipt.show(res.receipt.detail);
        })
        .catch(() => {});
    };
    if (action === "pause" || action === "resume") {
      confirmProfilePauseResume(post.author, action, exec);
      return;
    }
    exec();
  };

  const repostActions: FeedSheetAction[] = repostSheetPost
    ? [
        {
          key: "repost",
          label: repostSheetPost.viewer.reposted ? "Undo repost" : "Repost & boost priority",
          icon: (
            <RepostIcon
              size={theme.icon.action}
              color={repostSheetPost.viewer.reposted ? feedTheme.colors.repost : feedTheme.colors.ink}
            />
          ),
          disabled: !canMutate,
          onPress: () => {
            void thread.engage(repostSheetPost.id, "repost", !repostSheetPost.viewer.reposted).catch(() => {});
          },
        },
        {
          key: "quote",
          label: "Quote post",
          icon: <ComposeIcon size={theme.icon.small} color={feedTheme.colors.blue} />,
          disabled: !canMutate,
          onPress: () => setQuoteTarget(repostSheetPost),
        },
      ]
    : [];

  const moreActions: FeedSheetAction[] = [];
  if (moreSheetPost) {
    const author = moreSheetPost.author;
    if (author.tier !== "owner") {
      moreActions.push({
        key: "follow",
        label: author.followedByOwner ? `Unfollow ${profileTag(author)}` : `Follow ${profileTag(author)}`,
        disabled: !canMutate,
        onPress: () => runAuthorAction(moreSheetPost, author.followedByOwner ? "unfollow" : "follow"),
      });
      moreActions.push({
        key: "mute",
        label: author.mutedByOwner ? `Unmute ${profileTag(author)}` : `Mute ${profileTag(author)}`,
        disabled: !canMutate,
        onPress: () => runAuthorAction(moreSheetPost, author.mutedByOwner ? "unmute" : "mute"),
      });
      if (thread.role === "owner") {
        moreActions.push({
          key: "pause",
          label: author.paused ? `Resume ${profileControlName(author)}` : `Pause ${profileControlName(author)}`,
          destructive: !author.paused,
          disabled: !canMutate,
          icon: author.paused ? (
            <PlayIcon size={theme.icon.small} color={feedTheme.colors.repost} />
          ) : (
            <PauseIcon size={theme.icon.small} color={feedTheme.colors.fight} />
          ),
          onPress: () => runAuthorAction(moreSheetPost, author.paused ? "resume" : "pause"),
        });
      }
    }
    if (moreSheetPost.linkedEntity) {
      const target = moreSheetPost.linkedEntity;
      moreActions.push({
        key: "open-entity",
        label: linkedEntityLabel(target),
        icon: <ShareLinkIcon size={theme.icon.small} color={feedTheme.colors.blue} />,
        onPress: () => openLinkedEntity(router, target, machine),
      });
    }
    moreActions.push({
      key: "open-profile",
      label: `View ${profileTag(author)}`,
      onPress: () => openProfile(author),
    });
  }

  const screen = (
    <View style={s.screen}>
      <View style={s.header}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          onPress={back}
          style={({ pressed }) => [s.backBtn, pressed && s.dim]}
        >
          <BackIcon size={theme.icon.action} color={feedTheme.colors.ink} />
        </Pressable>
        <Text style={s.headerTitle} accessibilityRole="header">
          Post
        </Text>
      </View>

      {thread.unsupported ? (
        <UnsupportedFeedView onRetry={() => void thread.refresh()} />
      ) : thread.notFound ? (
        <View style={s.center}>
          <Text style={s.emptyTitle}>Post not found.</Text>
          <Text style={s.emptyText}>It may have been removed or belongs to another host.</Text>
        </View>
      ) : thread.loading && !thread.focal ? (
        <View style={s.center}>
          <ActivityIndicator color={feedTheme.colors.blue} />
        </View>
      ) : !thread.focal ? (
        <View style={s.center}>
          <Text style={s.emptyTitle}>Could not load post.</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void thread.refresh()}
            style={({ pressed }) => [s.retryBtn, pressed && s.dim]}
          >
            <Text style={s.retryText}>Retry</Text>
          </Pressable>
        </View>
      ) : (
        <>
          {thread.stale || !thread.online ? (
            <View style={s.banner}>
              <Text style={s.offlineText}>Offline · last received thread</Text>
            </View>
          ) : thread.error ? (
            <Pressable accessibilityRole="button" accessibilityHint="Dismiss error" onPress={thread.clearError} style={s.banner}>
              <Text style={s.errorText}>{thread.error}</Text>
            </Pressable>
          ) : null}

          <ReceiptBanner text={receipt.text} onDismiss={receipt.clear} />

          <ScrollView
            style={s.scroll}
            contentContainerStyle={s.scrollBody}
            keyboardShouldPersistTaps="handled"
            refreshControl={
              <RefreshControl
                refreshing={thread.refreshing}
                onRefresh={() => void thread.refresh()}
                tintColor={feedTheme.colors.blue}
                colors={[feedTheme.colors.blue]}
              />
            }
          >
            {ancestors.length ? (
              <Pressable accessibilityRole="button" accessibilityState={{ expanded: showAncestors }}
                onPress={() => setAncestorsExpanded(!showAncestors)}
                style={({ pressed }) => [s.ancestorToggle, pressed && s.dim]}>
                <Text style={s.ancestorLabel}>Earlier posts ({ancestors.length}){openDecisionsCount ? ` · ${openDecisionsCount} pending` : ""}</Text>
                <Glyph name={showAncestors ? "up" : "down"} size={theme.icon.small} color={feedTheme.colors.secondary} />
              </Pressable>
            ) : null}
            {showAncestors || openDecisionsCount > 0 ? (
              <View style={!showAncestors && s.collapsed}>
                {ancestors.map((ancestor, idx) => (
                  <TweetCard
                    key={ancestor.id}
                    post={ancestor}
                    connectAbove={idx > 0}
                    connectBelow
                    nowMs={clock || undefined}
                    role={thread.role}
                    online={thread.online}
                    stale={thread.stale}
                    answering={answeringPostId === ancestor.id}
                    onPressPost={openCard}
                    onPressQuote={openPost}
                    onPressProfile={openProfile}
                    onPressMention={openMention}
                    onPressTag={openTag}
                    onPressReply={handleReply}
                    onPressRepost={setRepostSheetPost}
                    onPressLike={handleLike}
                    onPressBookmark={handleBookmark}
                    onPressMore={setMoreSheetPost}
                    onPressLinkedEntity={openEntity}
                    onAnswerDecision={handleAnswerDecision}
                    onOpenDecisions={openDecisions}
                    onOpenSession={openSession}
                  />
                ))}
              </View>
            ) : null}

            <TweetCard
              post={thread.focal}
              variant="focal"
              nowMs={clock || undefined}
              role={thread.role}
              online={thread.online}
              stale={thread.stale}
              answering={answeringPostId === thread.focal.id}
              onPressQuote={openPost}
              onPressProfile={openProfile}
              onPressMention={openMention}
              onPressTag={openTag}
              onPressReply={handleReply}
              onPressRepost={setRepostSheetPost}
              onPressLike={handleLike}
              onPressBookmark={handleBookmark}
              onPressMore={setMoreSheetPost}
              onPressLinkedEntity={openEntity}
              onAnswerDecision={handleAnswerDecision}
              onOpenDecisions={openDecisions}
              onOpenSession={openSession}
            />

            {thread.replies.map((item, idx) => {
              const prev = idx > 0 ? thread.replies[idx - 1] : undefined;
              const next = idx < thread.replies.length - 1 ? thread.replies[idx + 1] : undefined;
              const connectAbove = Boolean(prev && item.parentId === prev.id);
              const connectBelow = Boolean(next && next.parentId === item.id);
              return (
                <TweetCard
                  key={item.id}
                  post={item}
                  connectAbove={connectAbove}
                  connectBelow={connectBelow}
                  nowMs={clock || undefined}
                  role={thread.role}
                  online={thread.online}
                  stale={thread.stale}
                  answering={answeringPostId === item.id}
                  onPressPost={openCard}
                  onPressQuote={openPost}
                  onPressProfile={openProfile}
                  onPressMention={openMention}
                  onPressTag={openTag}
                  onPressReply={handleReply}
                  onPressRepost={setRepostSheetPost}
                  onPressLike={handleLike}
                  onPressBookmark={handleBookmark}
                  onPressMore={setMoreSheetPost}
                  onPressLinkedEntity={openEntity}
                  onAnswerDecision={handleAnswerDecision}
                  onOpenDecisions={openDecisions}
                  onOpenSession={openSession}
                />
              );
            })}

            {thread.replies.length === 0 ? (
              <View style={s.noReplies}>
                <Text style={s.emptyText}>No replies yet.</Text>
              </View>
            ) : null}
          </ScrollView>

          {thread.role === "viewer" ? (
            <View style={s.readOnlyBar}>
              <Text style={s.readOnlyText}>View only · replies disabled</Text>
            </View>
          ) : (
            <View style={s.composerBar}>
              {targetMissing ? (
                <View style={s.targetRow}>
                  <Text style={s.errorText}>That post left the thread.</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel="Reply to main post" style={s.resetButton} onPress={() => selectReplyTarget(null)}>
                    <Text style={s.resetTarget}>Main post</Text>
                  </Pressable>
                </View>
              ) : targetPost ? (
                <View style={s.targetRow}>
                  <Text style={s.targetLabel}>
                    Replying to <Text style={s.blueText}>{profileTag(targetPost.author)}</Text>
                  </Text>
                  <View style={s.targetControls}>
                    {steerTarget && !steering.changed ? (
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: effectiveSteer }}
                        accessibilityLabel={`Steer ${steerTarget.kind}`}
                        disabled={sending}
                        onPress={steering.toggle}
                        style={({ pressed }) => [s.steerChip, effectiveSteer && s.steerChipActive, pressed && s.dim]}
                      >
                        {effectiveSteer ? <Glyph name="check" size={theme.icon.small} color={feedTheme.colors.blue} /> : null}
                        <Text style={[s.steerChipText, effectiveSteer && s.steerChipTextActive]}>
                          Steer {steerTarget.kind}
                        </Text>
                      </Pressable>
                    ) : null}
                    {replyTargetId && replyTargetId !== thread.focal.id ? (
                      <Pressable accessibilityRole="button" accessibilityLabel="Reply to main post" style={s.resetButton} onPress={() => selectReplyTarget(null)}>
                        <Text style={s.resetTarget}>Main post</Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              ) : null}
              {steering.changed && !targetMissing ? (
                <View style={s.targetRow}>
                  <Text style={s.errorText}>Steering target changed.</Text>
                  <Pressable accessibilityRole="button" style={s.resetButton} onPress={steering.reset}>
                    <Text style={s.resetTarget}>Clear steering</Text>
                  </Pressable>
                </View>
              ) : null}
              {replyError ? <Text style={s.errorText}>{replyError}</Text> : null}
              <View style={s.inputRow}>
                <TextInput
                  style={s.input}
                  value={replyText}
                  onChangeText={setReplyText}
                  placeholder={effectiveSteer && steerTarget ? `Steer ${steerTarget.kind}` : "Write a reply"}
                  placeholderTextColor={feedTheme.colors.secondary}
                  selectionColor={feedTheme.colors.blue}
                  keyboardAppearance={feedTheme.scheme}
                  multiline
                  maxLength={FEED_MAX_POST_LENGTH + 40}
                  editable={canMutate && !sending && !targetMissing}
                  accessibilityLabel="Reply text"
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Send reply"
                  disabled={!canSendReply}
                  onPress={() => void sendReply()}
                  style={({ pressed }) => [
                    s.replyBtn,
                    !canSendReply && s.disabled,
                    pressed && canSendReply && s.replyBtnPressed,
                  ]}
                >
                  {sending ? (
                    <ActivityIndicator size="small" color={feedTheme.colors.onAccent} />
                  ) : (
                    <Text style={s.replyBtnText}>Reply</Text>
                  )}
                </Pressable>
              </View>
              {replyText.length >= FEED_MAX_POST_LENGTH - 50 ? (
                <Text
                  style={[
                    s.counterText,
                    replyText.length > FEED_MAX_POST_LENGTH && s.errorText,
                  ]}
                >
                  {FEED_MAX_POST_LENGTH - replyText.length} left
                </Text>
              ) : null}
            </View>
          )}
        </>
      )}

      <FeedComposeModal
        visible={Boolean(quoteTarget)}
        ownerProfile={null}
        profiles={thread.knownProfiles}
        projects={thread.projects}
        role={thread.role}
        online={thread.online && !thread.stale}
        quotePost={quoteTarget}
        onClose={() => setQuoteTarget(null)}
        onSubmit={async (payload) => {
          const res = await thread.createPost({
            body: payload.body,
            quotePostId: payload.quotePostId,
            dispatchMode: "broadcast",
          });
          receipt.show(res.receipt.detail);
        }}
      />

      <ActionSheetModal
        visible={Boolean(repostSheetPost)}
        title={repostSheetPost ? profileTag(repostSheetPost.author) : undefined}
        actions={repostActions}
        onClose={() => setRepostSheetPost(null)}
      />

      <ActionSheetModal
        visible={Boolean(moreSheetPost)}
        title={moreSheetPost ? profileTag(moreSheetPost.author) : undefined}
        actions={moreActions}
        onClose={() => setMoreSheetPost(null)}
      />
    </View>
  );
  return <FeedHandles.Provider value={thread.profileByHandle}>{screen}</FeedHandles.Provider>;
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
  },
  header: {
    minHeight: theme.size.bar,
    paddingHorizontal: theme.space.inset,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.inset,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  backBtn: {
    width: theme.size.target,
    height: theme.size.target,
    alignItems: "center",
    justifyContent: "center",
  },
  headerTitle: {
    ...theme.type.heading,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  banner: {
    paddingHorizontal: theme.space.inset,
    paddingVertical: theme.space.compact,
    backgroundColor: feedTheme.colors.surface,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  offlineText: {
    ...theme.type.label,
    color: feedTheme.colors.amber,
    textAlign: "center",
  },
  errorText: {
    ...theme.type.label,
    color: feedTheme.colors.fight,
  },
  scroll: {
    flex: 1,
  },
  scrollBody: {
    paddingBottom: theme.space.section,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.space.block,
    gap: theme.space.compact,
  },
  emptyTitle: {
    ...theme.type.heading,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  emptyText: {
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
    textAlign: "center",
  },
  retryBtn: {
    marginTop: theme.space.compact,
    minHeight: theme.size.target,
    justifyContent: "center",
    paddingHorizontal: theme.space.group,
    paddingVertical: theme.space.compact,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
  },
  retryText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  ancestorToggle: {
    minHeight: theme.size.target,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.space.compact,
    paddingHorizontal: theme.space.inset,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  ancestorLabel: {
    color: feedTheme.colors.secondary,
    ...theme.type.compact,
    fontWeight: "600",
    flexShrink: 1,
  },
  collapsed: {
    display: "none",
  },
  noReplies: {
    paddingVertical: theme.space.block,
    alignItems: "center",
  },
  composerBar: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.canvas,
    paddingHorizontal: theme.space.inset,
    paddingTop: theme.space.compact,
    paddingBottom: theme.space.iconInset,
    gap: theme.space.iconGap,
  },
  targetRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.space.compact,
  },
  targetControls: {
    flexDirection: "row",
    flexWrap: "wrap",
    maxWidth: "100%",
    alignItems: "center",
    gap: theme.space.compact,
  },
  steerChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.tight,
    minHeight: theme.size.target,
    maxWidth: "100%",
    justifyContent: "center",
    paddingHorizontal: theme.space.iconInset,
    paddingVertical: theme.space.tight,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.canvas,
  },
  steerChipActive: {
    borderColor: feedTheme.colors.blue,
    backgroundColor: feedTheme.colors.blueTint,
  },
  steerChipText: {
    flexShrink: 1,
    ...theme.type.label,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  steerChipTextActive: {
    color: feedTheme.colors.blue,
  },
  targetLabel: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 2 * theme.size.target + theme.space.inset,
    minWidth: theme.space.none,
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  resetButton: {
    minHeight: theme.size.target,
    minWidth: theme.size.target,
    justifyContent: "center",
  },
  resetTarget: {
    ...theme.type.label,
    fontWeight: "600",
    color: feedTheme.colors.blue,
  },
  blueText: {
    color: feedTheme.colors.blue,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: theme.space.iconInset,
  },
  input: {
    flex: 1,
    minHeight: theme.size.target,
    maxHeight: theme.size.editorMax,
    ...theme.type.body,
    color: feedTheme.colors.ink,
    backgroundColor: feedTheme.colors.input,
    borderRadius: theme.radius.capsule,
    paddingHorizontal: theme.space.inset,
    paddingTop: theme.space.compact,
    paddingBottom: theme.space.compact,
  },
  replyBtn: {
    minHeight: theme.size.target,
    minWidth: theme.size.target + theme.space.group,
    paddingHorizontal: theme.space.inset,
    borderRadius: theme.radius.capsule,
    backgroundColor: feedTheme.colors.blueFill,
    alignItems: "center",
    justifyContent: "center",
  },
  replyBtnPressed: {
    backgroundColor: feedTheme.colors.bluePressed,
  },
  replyBtnText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
  },
  counterText: {
    ...theme.type.caption,
    color: feedTheme.colors.amber,
    textAlign: "right",
  },
  readOnlyBar: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    paddingVertical: theme.space.row,
    paddingHorizontal: theme.space.inset,
    alignItems: "center",
  },
  readOnlyText: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  disabled: {
    opacity: 0.45,
  },
  dim: {
    opacity: 0.7,
  },
}));
