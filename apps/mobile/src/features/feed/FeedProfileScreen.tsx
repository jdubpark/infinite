import { useState } from "react";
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
  const canMutate = data.role !== undefined && data.role !== "viewer" && data.online && !data.stale;

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)/feed");
  };

  const openPost = (id: string) => {
    router.push({ pathname: "/feed/post/[id]", params: { id, machine } });
  };

  const openProfile = (target: FeedProfile) => {
    if (target.id === profileId) return;
    router.push({ pathname: "/feed/profile/[id]", params: { id: target.id, machine } });
  };

  const openMention = (handle: string) => {
    const id = data.profileByHandle.get(handle.toLowerCase())?.id;
    if (id && id !== profileId) router.push({ pathname: "/feed/profile/[id]", params: { id, machine } });
    else if (!id) router.push({ pathname: "/feed/search", params: { machine, q: `@${handle}` } });
  };

  const openTag = (tag: string) => {
    router.push({ pathname: "/feed/search", params: { machine, q: `#${tag}` } });
  };

  const openEntity = (entity: FeedLinkedEntity) => {
    openLinkedEntity(router, entity, machine);
  };

  const openDecisions = (decision: string) => {
    router.push({ pathname: "/decisions", params: { machine, decision } });
  };

  const openSession = (sessionId: string) => {
    router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } });
  };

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
            <PlayIcon size={14} color={feedTheme.colors.repost} />
          ) : (
            <PauseIcon size={14} color={feedTheme.colors.fight} />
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
        icon: <ShareLinkIcon size={16} color={feedTheme.colors.blue} />,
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
              size={18}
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
        icon: <ShareLinkIcon size={16} color={feedTheme.colors.blue} />,
        onPress: () => openLinkedEntity(router, entity, machine),
      });
    }
    postMenuActions.push({
      key: "open",
      label: "Open post",
      onPress: () => openPost(postMoreSheet.id),
    });
  }

  const handleAnswerDecision = async (post: FeedPostView, answer: FeedDecisionAnswerPayload) => {
    setAnsweringPostId(post.id);
    try {
      const res = await data.answerDecision(post.id, { ...answer, revision: post.decision?.revision });
      receipt.show(res.receipt.detail);
    } catch {
      return;
    } finally {
      setAnsweringPostId((current) => (current === post.id ? null : current));
    }
  };

  const simpleHeader = (
    <View style={s.simpleBar}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={10} onPress={back} style={s.simpleBack}>
        <BackIcon size={21} color={feedTheme.colors.ink} />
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
          hitSlop={8}
          onPress={back}
          style={({ pressed }) => [s.bannerIconBtn, pressed && s.dim]}
        >
          <BackIcon size={19} color={feedTheme.colors.onAccent} />
        </Pressable>
        {profileMenuActions.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="More profile options"
            hitSlop={8}
            onPress={() => setMoreOpen(true)}
            style={({ pressed }) => [s.bannerIconBtn, pressed && s.dim]}
          >
            <MoreIcon size={19} color={feedTheme.colors.onAccent} />
          </Pressable>
        ) : null}
      </View>

      <View style={s.profileInfo}>
        <View style={s.avatarActionRow}>
          <View style={s.avatarWrap}>
            <FeedAvatar
              profile={profile}
              size={72}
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
                    <PlayIcon size={12} color={feedTheme.colors.repost} />
                  ) : (
                    <PauseIcon size={12} color={feedTheme.colors.ink} />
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
          <BadgeIcon badge={profile.badge} size={18} />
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
              <ShareLinkIcon size={13} color={feedTheme.colors.blue} />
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
            onPressPost={(selected) => openPost(selected.id)}
            onPressQuote={openPost}
            onPressProfile={openProfile}
            onPressMention={openMention}
            onPressTag={openTag}
            onPressReply={(target) => openPost(target.id)}
            onPressRepost={(target) => setRepostSheetPost(target)}
            onPressLike={(target) => void data.engage(target.id, "like", !target.viewer.liked).catch(() => {})}
            onPressBookmark={(target) => void data.engage(target.id, "bookmark", !target.viewer.bookmarked).catch(() => {})}
            onPressMore={(target) => setPostMoreSheet(target)}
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
          <View style={s.modalSheet}>
            <View style={s.modalHeader}>
              <Text style={s.modalTitle}>
                {listModal === "followers" ? "Followers" : "Following"}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Close list" hitSlop={10} onPress={() => setListModal(null)}>
                <CloseIcon size={18} color={feedTheme.colors.secondary} />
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
                  <FeedAvatar profile={item} size={38} showStatus />
                  <View style={s.modalRowText}>
                    <View style={s.modalNameRow}>
                      <Text style={s.modalName} numberOfLines={1}>
                        {item.displayName}
                      </Text>
                      <BadgeIcon badge={item.badge} size={14} />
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
    minHeight: 48,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  simpleBack: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  simpleTitle: {
    fontSize: 19,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  center: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  emptyText: {
    fontSize: 14,
    color: feedTheme.colors.secondary,
  },
  retryBtn: {
    paddingHorizontal: 20,
    paddingVertical: 9,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.buttonOutline,
  },
  retryText: {
    fontSize: 14,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  banner: {
    height: 120,
    paddingHorizontal: 14,
    paddingTop: 12,
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
  },
  bannerIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: feedTheme.colors.overlayDark,
    alignItems: "center",
    justifyContent: "center",
  },
  profileInfo: {
    paddingHorizontal: 16,
    paddingBottom: 12,
    gap: 6,
  },
  avatarActionRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
    marginTop: 6,
    marginBottom: 4,
  },
  avatarWrap: {
    marginTop: -42,
    borderRadius: 40,
  },
  actionPills: {
    flexShrink: 1,
    flexWrap: "wrap",
    justifyContent: "flex-end",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  followPill: {
    minHeight: 48,
    paddingHorizontal: 18,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  followText: {
    fontSize: 14,
    fontWeight: "700",
    color: feedTheme.colors.onInk,
  },
  followingPill: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.buttonOutline,
    alignItems: "center",
    justifyContent: "center",
  },
  followingText: {
    fontSize: 14,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  pausePill: {
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.buttonOutline,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  pauseText: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  resumeText: {
    color: feedTheme.colors.repost,
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  displayName: {
    flexShrink: 1,
    fontSize: 22,
    lineHeight: 26,
    fontWeight: "800",
    color: feedTheme.colors.ink,
  },
  handle: {
    fontSize: 15,
    color: feedTheme.colors.secondary,
    marginTop: -4,
  },
  bio: {
    fontSize: 15,
    lineHeight: 21,
    color: feedTheme.colors.ink,
    marginTop: 4,
  },
  metaLine: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  statusRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    marginTop: 2,
  },
  statusPill: {
    borderRadius: feedTheme.radius.pill,
    borderWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.surface,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  statusText: {
    fontSize: 12,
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
    minHeight: 48,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingVertical: 3,
  },
  entityText: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "600",
    color: feedTheme.colors.blue,
  },
  countsRow: {
    flexWrap: "wrap",
    flexDirection: "row",
    gap: 16,
    marginTop: 4,
  },
  countButton: { minHeight: 48, justifyContent: "center" },
  countLabel: {
    fontSize: 14,
    color: feedTheme.colors.secondary,
  },
  countStrong: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
    fontVariant: ["tabular-nums"],
  },
  errorText: {
    fontSize: 13,
    color: feedTheme.colors.fight,
  },
  tabBar: {
    flexDirection: "row",
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  tabItem: {
    flex: 1,
    minHeight: 48,
    alignItems: "center",
    justifyContent: "flex-end",
  },
  tabPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  tabLabel: {
    fontSize: 15,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
    marginBottom: 10,
  },
  tabLabelActive: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  tabIndicator: {
    width: 48,
    height: 3,
    borderRadius: 2,
    backgroundColor: "transparent",
  },
  tabIndicatorActive: {
    backgroundColor: feedTheme.colors.blue,
  },
  listContent: {
    paddingBottom: 40,
  },
  emptyTab: {
    paddingVertical: 40,
    alignItems: "center",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: feedTheme.colors.scrim,
    justifyContent: "flex-end",
  },
  modalDismiss: {
    flex: 1,
  },
  modalSheet: {
    maxHeight: "72%",
    backgroundColor: feedTheme.colors.surface,
    borderTopLeftRadius: feedTheme.radius.sheet,
    borderTopRightRadius: feedTheme.radius.sheet,
    borderTopWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
    paddingBottom: 24,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  modalEmpty: {
    padding: 28,
    fontSize: 14,
    color: feedTheme.colors.secondary,
    textAlign: "center",
  },
  modalRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  modalRowText: {
    flex: 1,
    minWidth: 0,
  },
  modalNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  modalName: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  modalHandle: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  disabled: {
    opacity: 0.45,
  },
  dim: {
    opacity: 0.72,
  },
}));
