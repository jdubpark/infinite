import { theme } from "../../theme";
import { useCallback, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Modal } from "../../components/Modal";
import { useIsFocused, useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  formatCompactCount,
  type FeedAgentStatus,
  type FeedLinkedEntity,
  type FeedPostView,
  type FeedProfile,
} from "@infinite/attention/feed";
import { connectionKey, type Connection } from "../../api/client";
import { useClock } from "../../api/useClock";
import type { FeedDecisionAnswerPayload } from "./FeedDecisionCard";
import {
  BackIcon,
  BadgeIcon,
  CloseIcon,
  MoreIcon,
  PauseIcon,
  PlayIcon,
  RepostIcon,
  ShareLinkIcon,
} from "./icons";
import {
  ActionSheetModal,
  FeedAvatar,
  FeedHandles,
  ReceiptBanner,
  UnsupportedFeedView,
  confirmProfilePauseResume,
  linkedEntityLabel,
  openLinkedEntity,
  profileByline,
  profileControlName,
  profileTag,
  type FeedSheetAction,
} from "./parts";
import { feedStyles, useFeedTheme } from "./theme";
import { TweetCard } from "./TweetCard";
import { useFeedProfile } from "./useFeed";
import { useReceiptNotice } from "./useFeedShared";

const profileAvatarSize = theme.size.avatar + theme.space.block;

type ProfileTab = "posts" | "replies" | "likes";

function statusText(status: FeedAgentStatus): string {
  switch (status) {
    case "working":
      return "Working";
    case "waiting":
      return "Waiting";
    case "needs-you":
      return "Needs you";
    case "paused":
      return "Paused";
    case "idle":
      return "Idle";
    case "stopped":
      return "Stopped";
    case "fault":
      return "Fault";
  }
}

export function FeedProfileScreen({ connection, profileId }: { connection: Connection; profileId: string }) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const router = useRouter();
  const machine = connectionKey(connection);
  const focused = useIsFocused();
  const clock = useClock(15_000, focused);
  const data = useFeedProfile(connection, profileId);
  const receipt = useReceiptNotice();

  const [tab, setTab] = useState<ProfileTab>("posts");
  const [listModal, setListModal] = useState<"followers" | "following" | null>(null);
  const [repostSheetPost, setRepostSheetPost] = useState<FeedPostView | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [postMoreSheet, setPostMoreSheet] = useState<FeedPostView | null>(null);
  const [answeringPostId, setAnsweringPostId] = useState<string | null>(null);

  const profile = data.profile;
  const { engage, answerDecision, profileByHandle } = data;
  const { show } = receipt;
  const insets = useSafeAreaInsets();
  const canMutate = data.role !== undefined && data.role !== "viewer" && data.online && !data.stale;

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)/feed");
  };

  const openPost = useCallback((id: string) => {
    router.push({ pathname: "/feed/post/[id]", params: { id, machine } });
  }, [machine, router]);

  const openCard = useCallback((selected: FeedPostView) => openPost(selected.id), [openPost]);

  const openProfile = useCallback((target: FeedProfile) => {
    if (target.id === profileId) return;
    router.push({ pathname: "/feed/profile/[id]", params: { id: target.id, machine } });
  }, [machine, profileId, router]);

  const openMention = useCallback((handle: string) => {
    const id = profileByHandle.get(handle.toLowerCase())?.id;
    if (id && id !== profileId) router.push({ pathname: "/feed/profile/[id]", params: { id, machine } });
    else if (!id) router.push({ pathname: "/feed/search", params: { machine, q: `@${handle}` } });
  }, [machine, profileByHandle, profileId, router]);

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

  const handleLike = useCallback(async (post: FeedPostView) => {
    try {
      await engage(post.id, "like", !post.viewer.liked);
    } catch {
      return;
    }
  }, [engage]);

  const handleBookmark = useCallback(async (post: FeedPostView) => {
    try {
      await engage(post.id, "bookmark", !post.viewer.bookmarked);
    } catch {
      return;
    }
  }, [engage]);

  const togglePause = (target: FeedProfile) => {
    if (data.role !== "owner" || !canMutate) return;
    const action = target.paused ? "resume" : "pause";
    const exec = () => {
      void data
        .profileAction(target, action)
        .then((res) => {
          receipt.show(res.receipt.detail);
        })
        .catch(() => {});
    };
    confirmProfilePauseResume(target, action, exec);
  };

  const items = tab === "posts" ? data.posts : tab === "replies" ? data.replies : data.likes;

  const profileMenuActions: FeedSheetAction[] = [];
  if (profile) {
    if (profile.tier !== "owner") {
      profileMenuActions.push({
        key: "follow",
        label: profile.followedByOwner ? `Unfollow ${profileTag(profile)}` : `Follow ${profileTag(profile)}`,
        disabled: !canMutate,
        onPress: () => {
          void data
            .profileAction(profile, profile.followedByOwner ? "unfollow" : "follow")
            .then((res) => receipt.show(res.receipt.detail))
            .catch(() => {});
        },
      });
      profileMenuActions.push({
        key: "mute",
        label: profile.mutedByOwner ? `Unmute ${profileTag(profile)}` : `Mute ${profileTag(profile)}`,
        disabled: !canMutate,
        onPress: () => {
          void data
            .profileAction(profile, profile.mutedByOwner ? "unmute" : "mute")
            .then((res) => receipt.show(res.receipt.detail))
            .catch(() => {});
        },
      });
      if (data.role === "owner") {
        profileMenuActions.push({
          key: "pause",
          label: profile.paused ? `Resume ${profileControlName(profile)}` : `Pause ${profileControlName(profile)}`,
          destructive: !profile.paused,
          disabled: !canMutate,
          icon: profile.paused ? (
            <PlayIcon size={theme.icon.small} color={feedTheme.colors.repost} />
          ) : (
            <PauseIcon size={theme.icon.small} color={feedTheme.colors.fight} />
          ),
          onPress: () => togglePause(profile),
        });
      }
    }
    if (profile.linkedEntity) {
      const entity = profile.linkedEntity;
      profileMenuActions.push({
        key: "entity",
        label: linkedEntityLabel(entity),
        icon: <ShareLinkIcon size={theme.icon.small} color={feedTheme.colors.blue} />,
        onPress: () => openLinkedEntity(router, entity, machine),
      });
    }
  }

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
            void data.engage(repostSheetPost.id, "repost", !repostSheetPost.viewer.reposted).catch(() => {});
          },
        },
        {
          key: "open",
          label: "Open thread to quote",
          onPress: () => openPost(repostSheetPost.id),
        },
      ]
    : [];

  const postMenuActions: FeedSheetAction[] = [];
  if (postMoreSheet) {
    if (postMoreSheet.linkedEntity) {
      const entity = postMoreSheet.linkedEntity;
      postMenuActions.push({
        key: "entity",
        label: linkedEntityLabel(entity),
        icon: <ShareLinkIcon size={theme.icon.small} color={feedTheme.colors.blue} />,
        onPress: () => openLinkedEntity(router, entity, machine),
      });
    }
    postMenuActions.push({
      key: "open",
      label: "Open post",
      onPress: () => openPost(postMoreSheet.id),
    });
  }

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

  const simpleHeader = (
    <View style={s.simpleBar}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={theme.space.iconInset} onPress={back} style={s.simpleBack}>
        <BackIcon size={theme.icon.action} color={feedTheme.colors.ink} />
      </Pressable>
      <Text style={s.simpleTitle}>Profile</Text>
    </View>
  );

  if (data.unsupported) {
    return (
      <View style={s.screen}>
        {simpleHeader}
        <UnsupportedFeedView onRetry={() => void data.refresh()} />
      </View>
    );
  }

  if (data.notFound) {
    return (
      <View style={s.screen}>
        {simpleHeader}
        <View style={s.center}>
          <Text style={s.emptyTitle}>Profile not found.</Text>
        </View>
      </View>
    );
  }

  if (data.loading && !profile) {
    return (
      <View style={s.screen}>
        {simpleHeader}
        <View style={s.center}>
          <ActivityIndicator color={feedTheme.colors.blue} />
        </View>
      </View>
    );
  }

  if (!profile) {
    return (
      <View style={s.screen}>
        {simpleHeader}
        <View style={s.center}>
          <Text style={s.emptyTitle}>Could not load profile.</Text>
          <Pressable accessibilityRole="button" onPress={() => void data.refresh()} style={s.retryBtn}>
            <Text style={s.retryText}>Retry</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const listItems = listModal === "followers" ? data.followers : data.following;
  const hostProfile = profile.origin === "host-entity";
  const metaParts = hostProfile
    ? [profile.model, `@${profile.handle}`].filter(Boolean)
    : [profile.origin === "swarm-persona" && "Debate persona", profile.role, profile.model, profile.provider].filter(Boolean);

  const header = (
    <View>
      <View style={[s.banner, { backgroundColor: profile.bannerColor || feedTheme.colors.surfaceElevated }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back"
          hitSlop={theme.space.compact}
          onPress={back}
          style={({ pressed }) => [s.bannerIconBtn, pressed && s.dim]}
        >
          <BackIcon size={theme.icon.action} color={feedTheme.colors.onAccent} />
        </Pressable>
        {profileMenuActions.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="More profile options"
            hitSlop={theme.space.compact}
            onPress={() => setMoreOpen(true)}
            style={({ pressed }) => [s.bannerIconBtn, pressed && s.dim]}
          >
            <MoreIcon size={theme.icon.action} color={feedTheme.colors.onAccent} />
          </Pressable>
        ) : null}
      </View>

      <View style={s.profileInfo}>
        <View style={s.avatarActionRow}>
          <View style={s.avatarWrap}>
            <FeedAvatar
              profile={profile}
              size={profileAvatarSize}
              borderWidth={4}
              borderColor={feedTheme.colors.canvas}
              showStatus
            />
          </View>
          {profile.tier !== "owner" && data.role !== undefined && data.role !== "viewer" ? (
            <View style={s.actionPills}>
              {data.role === "owner" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={profile.paused ? `Resume ${profile.handle}` : `Pause ${profile.handle}`}
                  disabled={!canMutate}
                  onPress={() => togglePause(profile)}
                  style={({ pressed }) => [
                    s.pausePill,
                    !canMutate && s.disabled,
                    pressed && canMutate && s.dim,
                  ]}
                >
                  {profile.paused ? (
                    <PlayIcon size={theme.icon.inline} color={feedTheme.colors.repost} />
                  ) : (
                    <PauseIcon size={theme.icon.inline} color={feedTheme.colors.ink} />
                  )}
                  <Text style={[s.pauseText, profile.paused && s.resumeText]}>
                    {profile.paused ? "Resume" : "Pause"}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={profile.followedByOwner ? `Unfollow ${profile.handle}` : `Follow ${profile.handle}`}
                disabled={!canMutate}
                onPress={() =>
                  void data
                    .profileAction(profile, profile.followedByOwner ? "unfollow" : "follow")
                    .then((res) => receipt.show(res.receipt.detail))
                    .catch(() => {})
                }
                style={({ pressed }) => [
                  profile.followedByOwner ? s.followingPill : s.followPill,
                  !canMutate && s.disabled,
                  pressed && canMutate && s.dim,
                ]}
              >
                <Text style={profile.followedByOwner ? s.followingText : s.followText}>
                  {profile.followedByOwner ? "Following" : "Follow"}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        <View style={s.nameRow}>
          <Text style={s.displayName} accessibilityRole="header">{profile.displayName}</Text>
          <BadgeIcon badge={profile.badge} size={theme.icon.action} />
        </View>
        <Text style={s.handle}>{profileByline(profile)}</Text>

        {profile.bio ? <Text style={s.bio}>{profile.bio}</Text> : null}

        {metaParts.length > 0 ? (
          <Text style={s.metaLine}>{metaParts.join(" · ")}</Text>
        ) : null}

        <View style={s.statusRow}>
          <View style={s.statusPill}>
            <Text
              style={[
                s.statusText,
                profile.status === "working" && s.workingText,
                profile.status === "needs-you" && s.needsText,
                profile.status === "fault" && s.faultText,
              ]}
            >
              {statusText(profile.status)}
            </Text>
          </View>
          {profile.mutedByOwner ? (
            <View style={s.statusPill}>
              <Text style={s.statusText}>Muted</Text>
            </View>
          ) : null}
          {profile.linkedEntity ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={linkedEntityLabel(profile.linkedEntity)}
              onPress={() => openEntity(profile.linkedEntity!)}
              style={({ pressed }) => [s.entityBtn, pressed && s.dim]}
            >
              <ShareLinkIcon size={theme.icon.inline} color={feedTheme.colors.blue} />
              <Text style={s.entityText}>{linkedEntityLabel(profile.linkedEntity)}</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={s.countsRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${profile.followingCount} following`}
            style={({ pressed }) => [s.countButton, pressed && s.dim]}
            onPress={() => setListModal("following")}
          >
            <Text style={s.countLabel}>
              <Text style={s.countStrong}>
                {profile.followingCount > 0 ? formatCompactCount(profile.followingCount) : "0"}
              </Text>{" "}
              Following
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${profile.followerCount} followers`}
            style={({ pressed }) => [s.countButton, pressed && s.dim]}
            onPress={() => setListModal("followers")}
          >
            <Text style={s.countLabel}>
              <Text style={s.countStrong}>
                {profile.followerCount > 0 ? formatCompactCount(profile.followerCount) : "0"}
              </Text>{" "}
              Followers
            </Text>
          </Pressable>
        </View>

        {data.stale || !data.online ? <Text style={s.emptyText}>Offline · last received profile</Text> : null}
        {data.error ? <Text style={s.errorText}>{data.error}</Text> : null}
      </View>

      <ReceiptBanner text={receipt.text} onDismiss={receipt.clear} />

      <View style={s.tabBar} accessibilityRole="tablist">
        {(
          [
            { key: "posts", label: "Posts" },
            { key: "replies", label: "Replies" },
            { key: "likes", label: "Likes" },
          ] as const
        ).map((item) => {
          const active = item.key === tab;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              accessibilityLabel={item.label}
              onPress={() => setTab(item.key)}
              style={({ pressed }) => [s.tabItem, pressed && s.tabPressed]}
            >
              <Text style={[s.tabLabel, active && s.tabLabelActive]}>{item.label}</Text>
              <View style={[s.tabIndicator, active && s.tabIndicatorActive]} />
            </Pressable>
          );
        })}
      </View>
    </View>
  );

  const screen = (
    <View style={s.screen}>
      <FlatList<FeedPostView>
        keyboardShouldPersistTaps="handled"
        data={items}
        keyExtractor={(item) => item.id}
        ListHeaderComponent={header}
        contentContainerStyle={s.listContent}
        refreshControl={
          <RefreshControl
            refreshing={data.refreshing}
            onRefresh={() => void data.refresh()}
            tintColor={feedTheme.colors.blue}
            colors={[feedTheme.colors.blue]}
          />
        }
        ListEmptyComponent={
          <View style={s.emptyTab}>
            <Text style={s.emptyText}>
              {tab === "posts"
                ? "No posts yet."
                : tab === "replies"
                  ? "No replies yet."
                  : "No likes yet."}
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <TweetCard
            post={item}
            nowMs={clock || undefined}
            role={data.role}
            online={data.online}
            stale={data.stale}
            answering={answeringPostId === item.id}
            onPressPost={openCard}
            onPressQuote={openPost}
            onPressProfile={openProfile}
            onPressMention={openMention}
            onPressTag={openTag}
            onPressReply={openCard}
            onPressRepost={setRepostSheetPost}
            onPressLike={handleLike}
            onPressBookmark={handleBookmark}
            onPressMore={setPostMoreSheet}
            onPressLinkedEntity={openEntity}
            onAnswerDecision={handleAnswerDecision}
            onOpenDecisions={openDecisions}
            onOpenSession={openSession}
          />
        )}
      />

      <Modal visible={Boolean(listModal)} transparent animationType="slide" onRequestClose={() => setListModal(null)}>
        <View style={s.modalBackdrop}>
          <Pressable style={s.modalDismiss} onPress={() => setListModal(null)} />
          <View style={[s.modalSheet, { paddingBottom: Math.max(insets.bottom, theme.space.row) + theme.space.compact }]}>
            <View style={s.modalHeader}>
              <Text style={s.modalTitle}>
                {listModal === "followers" ? "Followers" : "Following"}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Close list" onPress={() => setListModal(null)}
                style={({ pressed }) => [s.modalClose, pressed && s.dim]}>
                <CloseIcon size={theme.icon.action} color={feedTheme.colors.secondary} />
              </Pressable>
            </View>
            <FlatList<FeedProfile>
              data={listItems}
              keyExtractor={(item) => item.id}
              ListEmptyComponent={
                <Text style={s.modalEmpty}>
                  {listModal === "followers" ? "No followers yet." : "Not following anyone yet."}
                </Text>
              }
              renderItem={({ item }) => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open profile ${item.displayName}`}
                  onPress={() => {
                    setListModal(null);
                    openProfile(item);
                  }}
                  style={({ pressed }) => [s.modalRow, pressed && s.tabPressed]}
                >
                  <FeedAvatar profile={item} size={theme.size.avatar} showStatus />
                  <View style={s.modalRowText}>
                    <View style={s.modalNameRow}>
                      <Text style={s.modalName} numberOfLines={1}>
                        {item.displayName}
                      </Text>
                      <BadgeIcon badge={item.badge} size={theme.icon.small} />
                    </View>
                    <Text style={s.modalHandle} numberOfLines={1}>
                      {profileByline(item)}
                    </Text>
                  </View>
                </Pressable>
              )}
            />
          </View>
        </View>
      </Modal>

      <ActionSheetModal visible={moreOpen} title={profileTag(profile)} actions={profileMenuActions} onClose={() => setMoreOpen(false)} />
      <ActionSheetModal visible={Boolean(repostSheetPost)} title={repostSheetPost ? profileTag(repostSheetPost.author) : undefined} actions={repostActions} onClose={() => setRepostSheetPost(null)} />
      <ActionSheetModal visible={Boolean(postMoreSheet)} title={postMoreSheet ? profileTag(postMoreSheet.author) : undefined} actions={postMenuActions} onClose={() => setPostMoreSheet(null)} />
    </View>
  );
  return <FeedHandles.Provider value={data.profileByHandle}>{screen}</FeedHandles.Provider>;
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
  },
  simpleBar: {
    minHeight: theme.size.bar,
    paddingHorizontal: theme.space.inset,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.row,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  simpleBack: {
    width: theme.size.target,
    height: theme.size.target,
    alignItems: "center",
    justifyContent: "center",
  },
  simpleTitle: {
    ...theme.type.heading,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  center: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.space.iconInset,
  },
  emptyTitle: {
    ...theme.type.body,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  emptyText: {
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
  },
  retryBtn: {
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
  banner: {
    height: profileAvatarSize + theme.size.target,
    paddingHorizontal: theme.space.inset,
    paddingTop: theme.space.row,
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
  },
  bannerIconBtn: {
    width: theme.size.iconButton,
    height: theme.size.iconButton,
    borderRadius: theme.radius.capsule,
    backgroundColor: feedTheme.colors.overlayDark,
    alignItems: "center",
    justifyContent: "center",
  },
  profileInfo: {
    paddingHorizontal: theme.space.inset,
    paddingBottom: theme.space.row,
    gap: theme.space.iconGap,
  },
  avatarActionRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.space.compact,
    marginTop: theme.space.iconGap,
    marginBottom: theme.space.tight,
  },
  avatarWrap: {
    marginTop: -profileAvatarSize / 2 - theme.space.iconGap,
    borderRadius: theme.radius.capsule,
  },
  actionPills: {
    flexShrink: 1,
    flexWrap: "wrap",
    justifyContent: "flex-end",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.compact,
  },
  followPill: {
    minHeight: theme.size.target,
    paddingHorizontal: theme.space.inset,
    borderRadius: theme.radius.capsule,
    backgroundColor: feedTheme.colors.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  followText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.onInk,
  },
  followingPill: {
    minHeight: theme.size.target,
    paddingHorizontal: theme.space.inset,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
    alignItems: "center",
    justifyContent: "center",
  },
  followingText: {
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  pausePill: {
    minHeight: theme.size.target,
    paddingHorizontal: theme.space.row,
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.iconGap,
  },
  pauseText: {
    ...theme.type.label,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  resumeText: {
    color: feedTheme.colors.repost,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.iconGap,
    flexWrap: "wrap",
  },
  displayName: {
    flexShrink: 1,
    ...theme.type.title,
    fontWeight: "800",
    color: feedTheme.colors.ink,
  },
  handle: {
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
    marginTop: -theme.space.tight,
  },
  bio: {
    ...theme.type.compact,
    color: feedTheme.colors.ink,
    marginTop: theme.space.tight,
  },
  metaLine: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  statusRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.space.compact,
    marginTop: theme.space.micro,
  },
  statusPill: {
    borderRadius: theme.radius.capsule,
    borderWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.surface,
    paddingHorizontal: theme.space.iconInset,
    paddingVertical: theme.space.micro,
  },
  statusText: {
    ...theme.type.caption,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  workingText: {
    color: feedTheme.colors.repost,
  },
  needsText: {
    color: feedTheme.colors.goldInk,
  },
  faultText: {
    color: feedTheme.colors.fight,
  },
  entityBtn: {
    minHeight: theme.size.target,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.tight,
    paddingVertical: theme.space.micro,
  },
  entityText: {
    flexShrink: 1,
    ...theme.type.label,
    fontWeight: "600",
    color: feedTheme.colors.blue,
  },
  countsRow: {
    flexWrap: "wrap",
    flexDirection: "row",
    gap: theme.space.inset,
    marginTop: theme.space.tight,
  },
  countButton: { minHeight: theme.size.target, justifyContent: "center" },
  countLabel: {
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
  },
  countStrong: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
    fontVariant: ["tabular-nums"],
  },
  errorText: {
    ...theme.type.label,
    color: feedTheme.colors.fight,
  },
  tabBar: {
    flexDirection: "row",
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  tabItem: {
    flex: 1,
    minHeight: theme.size.target,
    alignItems: "center",
    justifyContent: "flex-end",
  },
  tabPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  tabLabel: {
    ...theme.type.compact,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
    marginBottom: theme.space.iconInset,
  },
  tabLabelActive: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  tabIndicator: {
    width: theme.size.target,
    height: theme.size.progress,
    borderRadius: theme.radius.badge,
    backgroundColor: "transparent",
  },
  tabIndicatorActive: {
    backgroundColor: feedTheme.colors.blue,
  },
  listContent: {
    paddingBottom: theme.space.wide,
  },
  emptyTab: {
    paddingVertical: theme.space.wide,
    alignItems: "center",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: feedTheme.colors.scrim,
    justifyContent: "flex-end",
  },
  modalDismiss: theme.frame.backdrop,
  modalSheet: {
    ...theme.frame.sheet,
    maxHeight: "72%",
    backgroundColor: feedTheme.colors.surface,
    borderTopLeftRadius: theme.radius.panel,
    borderTopRightRadius: theme.radius.panel,
    borderTopWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    paddingBottom: theme.space.section,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: theme.space.group,
    paddingRight: theme.space.tight,
    paddingVertical: theme.space.tight,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  modalClose: {
    width: theme.size.target,
    height: theme.size.target,
    alignItems: "center",
    justifyContent: "center",
  },
  modalTitle: {
    ...theme.type.heading,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  modalEmpty: {
    padding: theme.space.roomy,
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
    textAlign: "center",
  },
  modalRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.row,
    paddingHorizontal: theme.space.group,
    paddingVertical: theme.space.row,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  modalRowText: {
    flex: 1,
    minWidth: theme.space.none,
  },
  modalNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.tight,
  },
  modalName: {
    flexShrink: 1,
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  modalHandle: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  disabled: {
    opacity: 0.45,
  },
  dim: {
    opacity: 0.72,
  },
}));
