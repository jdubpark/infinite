import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Glyph } from "../../components/Icon";
import { useIsFocused, useRouter } from "expo-router";
import Svg, { Circle, Path } from "react-native-svg";
import {
  type FeedCreatePostRequest,
  type FeedLinkedEntity,
  type FeedPostView,
  type FeedProfile,
  type FeedProfileActionKind,
  type FeedTab,
} from "@infinite/attention/feed";
import { connectionKey, type Connection } from "../../api/client";
import { useClock } from "../../api/useClock";
import { FeedComposeModal } from "./FeedComposeModal";
import type { FeedDecisionAnswerPayload } from "./FeedDecisionCard";
import { FeedOpportunities } from "./FeedOpportunities";
import { FeedSpaces } from "./FeedSpaces";
import {
  BellIcon,
  ComposeIcon,
  FeedMarkIcon,
  PauseIcon,
  PlayIcon,
  RepostIcon,
  SearchIcon,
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
  profileControlName,
  profileTag,
  type FeedSheetAction,
} from "./parts";
import { SwarmArenaSheet } from "./SwarmArenaSheet";
import { feedStyles, useFeedTheme } from "./theme";
import { TweetCard } from "./TweetCard";
import { useFeedTimeline } from "./useFeed";
import { useProfileActions, useReceiptNotice } from "./useFeedShared";

const HOME_TABS: { key: FeedTab | "opportunities" | "spaces"; label: string }[] = [
  { key: "for-you", label: "For You" },
  { key: "spaces", label: "Spaces" },
  { key: "opportunities", label: "Opportunities" },
  { key: "following", label: "Following" },
  { key: "fights", label: "Debates" },
];

function FeedSettingsIcon({ color }: { color: string }) {
  return (
    <Svg key={color} width={22} height={22} viewBox="0 0 24 24" fill="none">
      <Path
        d="M4 7.5h8.5M17.5 7.5H20M4 16.5h2.5M11.5 16.5H20"
        stroke={color}
        strokeWidth={1.9}
        strokeLinecap="round"
      />
      <Circle cx={15} cy={7.5} r={2.5} stroke={color} strokeWidth={1.9} />
      <Circle cx={9} cy={16.5} r={2.5} stroke={color} strokeWidth={1.9} />
    </Svg>
  );
}

export function FeedHomeScreen({ connection }: { connection: Connection }) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const router = useRouter();
  const machine = connectionKey(connection);
  const focused = useIsFocused();
  const clock = useClock(15_000, focused);
  const listRef = useRef<FlatList<FeedPostView>>(null);
  const tabsRef = useRef<ScrollView>(null);

  const [tab, setTab] = useState<FeedTab>("for-you");
  const [specialTab, setSpecialTab] = useState<"opportunities" | "spaces" | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<FeedPostView | null>(null);
  const [quoteTarget, setQuoteTarget] = useState<FeedPostView | null>(null);
  const [arenaOpen, setArenaOpen] = useState(false);
  const [repostSheetPost, setRepostSheetPost] = useState<FeedPostView | null>(null);
  const [moreSheetPost, setMoreSheetPost] = useState<FeedPostView | null>(null);
  const [answeringPostId, setAnsweringPostId] = useState<string | null>(null);
  const { busyProfiles, runProfileAction } = useProfileActions();

  const feed = useFeedTimeline(connection, tab);
  const receipt = useReceiptNotice();
  const activeTabRef = useRef<FeedTab>(tab);
  const wasFocusedRef = useRef(focused);
  const canMutate = feed.role !== undefined && feed.role !== "viewer" && feed.online && !feed.stale;

  useEffect(() => {
    activeTabRef.current = tab;
  }, [tab]);

  const { revalidate, engage, answerDecision, profileAction } = feed;
  const { show } = receipt;
  useEffect(() => {
    if (focused && !wasFocusedRef.current) revalidate();
    wasFocusedRef.current = focused;
  }, [focused, revalidate]);

  const openPost = useCallback((postId: string) => {
    router.push({ pathname: "/feed/post/[id]", params: { id: postId, machine } });
  }, [machine, router]);

  const openCard = useCallback((post: FeedPostView) => openPost(post.id), [openPost]);

  const openProfile = useCallback((profile: FeedProfile) => {
    router.push({ pathname: "/feed/profile/[id]", params: { id: profile.id, machine } });
  }, [machine, router]);

  const openMention = useCallback((handle: string) => {
    const id = feed.profileByHandle.get(handle.toLowerCase())?.id;
    if (id) {
      router.push({ pathname: "/feed/profile/[id]", params: { id, machine } });
    } else {
      router.push({ pathname: "/feed/search", params: { machine, q: `@${handle}` } });
    }
  }, [feed.profileByHandle, machine, router]);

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

  const openReply = useCallback((target: FeedPostView) => {
    setQuoteTarget(null);
    setReplyTarget(target);
    setComposeOpen(true);
  }, []);

  const handleLoadNew = async () => {
    const startedTab = tab;
    await feed.loadNewPosts(startedTab);
    if (activeTabRef.current === startedTab) {
      listRef.current?.scrollToOffset({ offset: 0, animated: true });
    }
  };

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

  const handleAnswerDecision = useCallback(async (post: FeedPostView, answer: FeedDecisionAnswerPayload) => {
    setAnsweringPostId(post.id);
    try {
      const res = await answerDecision(post.id, {
        ...answer,
        revision: post.decision?.revision,
      });
      show(res.receipt.detail);
    } catch {
      return;
    } finally {
      setAnsweringPostId((current) => (current === post.id ? null : current));
    }
  }, [answerDecision, show]);

  const runAuthorAction = useCallback((profile: FeedProfile, action: FeedProfileActionKind) => {
    const exec = () => {
      if (!canMutate) return;
      void runProfileAction(profile.id, async () => {
        const res = await profileAction(profile, action);
        show(res.receipt.detail);
      }).catch(() => {});
    };
    if (action === "pause" || action === "resume") {
      confirmProfilePauseResume(profile, action, exec);
      return;
    }
    exec();
  }, [canMutate, profileAction, runProfileAction, show]);

  const followAuthor = useCallback((profile: FeedProfile) => runAuthorAction(profile, "follow"), [runAuthorAction]);

  const openSearch = () => router.push({ pathname: "/feed/search", params: { machine } });

  const handleComposeSubmit = async (payload: Omit<FeedCreatePostRequest, "requestId">) => {
    const res = await feed.createPost(payload);
    receipt.show(res.receipt.detail);
  };

  const repostActions: FeedSheetAction[] = repostSheetPost
    ? [
        {
          key: "repost",
          label: repostSheetPost.viewer.reposted ? "Undo repost" : "Repost & boost priority",
          detail: repostSheetPost.viewer.reposted
            ? undefined
            : "Boost this post in your agents' active context.",
          icon: (
            <RepostIcon
              size={18}
              color={repostSheetPost.viewer.reposted ? feedTheme.colors.repost : feedTheme.colors.ink}
            />
          ),
          disabled: !canMutate,
          onPress: () => {
            void feed.engage(repostSheetPost.id, "repost", !repostSheetPost.viewer.reposted).catch(() => {});
          },
        },
        {
          key: "quote",
          label: "Quote post",
          detail: "Add your direction above this post.",
          icon: <ComposeIcon size={17} color={feedTheme.colors.blue} />,
          disabled: !canMutate,
          onPress: () => {
            setReplyTarget(null);
            setQuoteTarget(repostSheetPost);
            setComposeOpen(true);
          },
        },
      ]
    : [];

  const moreActions: FeedSheetAction[] = [];
  if (moreSheetPost) {
    const author = feed.knownProfiles.find((profile) => profile.id === moreSheetPost.author.id) ?? moreSheetPost.author;
    if (author.tier !== "owner") {
      moreActions.push({
        key: "follow",
        label: author.followedByOwner ? `Unfollow ${profileTag(author)}` : `Follow ${profileTag(author)}`,
        disabled: !canMutate || busyProfiles.has(author.id),
        onPress: () => runAuthorAction(author, author.followedByOwner ? "unfollow" : "follow"),
      });
      moreActions.push({
        key: "mute",
        label: author.mutedByOwner ? `Unmute ${profileTag(author)}` : `Mute ${profileTag(author)}`,
        disabled: !canMutate || busyProfiles.has(author.id),
        onPress: () => runAuthorAction(author, author.mutedByOwner ? "unmute" : "mute"),
      });
      if (feed.role === "owner") {
        moreActions.push({
          key: "pause",
          label: author.paused ? `Resume ${profileControlName(author)}` : `Pause ${profileControlName(author)}`,
          destructive: !author.paused,
          disabled: !canMutate || busyProfiles.has(author.id),
          icon: author.paused ? (
            <PlayIcon size={14} color={feedTheme.colors.repost} />
          ) : (
            <PauseIcon size={14} color={feedTheme.colors.fight} />
          ),
          onPress: () => runAuthorAction(author, author.paused ? "resume" : "pause"),
        });
      }
    }
    if (moreSheetPost.linkedEntity) {
      const target = moreSheetPost.linkedEntity;
      moreActions.push({
        key: "open-entity",
        label: linkedEntityLabel(target),
        icon: <ShareLinkIcon size={16} color={feedTheme.colors.blue} />,
        onPress: () => openLinkedEntity(router, target, machine),
      });
    }
    moreActions.push({
      key: "open-profile",
      label: `View ${profileTag(author)}`,
      onPress: () => openProfile(author),
    });
  }

  const showStalePosts = feed.timelineFailed ? feed.items.length > 0 : !feed.loading && feed.stale;
  const unread = feed.engine?.unreadNotifications ?? 0;

  const screen = (
    <View style={s.screen}>
      <View style={s.topBar}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open Feed settings"
          onPress={() => setArenaOpen(true)}
          style={({ pressed }) => [s.topIconBtn, pressed && s.dim]}
        >
          <FeedSettingsIcon color={feedTheme.colors.ink} />
        </Pressable>

        <View style={s.markWrap} pointerEvents="none">
          <FeedMarkIcon size={24} color={feedTheme.colors.ink} />
        </View>

        <View style={s.topActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Search Feed"
            onPress={openSearch}
            style={({ pressed }) => [s.topIconBtn, pressed && s.dim]}
          >
            <SearchIcon size={20} color={feedTheme.colors.ink} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={unread > 0 ? `Notifications, ${unread} unread` : "Notifications"}
            onPress={() => router.push({ pathname: "/feed/notifications", params: { machine } })}
            style={({ pressed }) => [s.topIconBtn, pressed && s.dim]}
          >
            <BellIcon size={20} color={feedTheme.colors.ink} />
            {unread > 0 ? (
              <View style={s.unreadBadge}>
                <Text style={s.unreadText}>{unread > 99 ? "99+" : unread}</Text>
              </View>
            ) : null}
          </Pressable>
        </View>
      </View>

      {feed.unsupported ? (
        <UnsupportedFeedView onRetry={() => void feed.refresh()} />
      ) : (
        <View style={s.body}>
          <ScrollView
            ref={tabsRef}
            horizontal
            accessibilityRole="tablist"
            alwaysBounceHorizontal={false}
            showsHorizontalScrollIndicator={false}
            style={s.tabBar}
            contentContainerStyle={s.tabs}
          >
            {HOME_TABS.map((item, index) => {
              const active = item.key === (specialTab ?? tab);
              return (
                <Pressable
                  key={item.key}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={item.label}
                  onPress={() => {
                    if (item.key === "opportunities" || item.key === "spaces") setSpecialTab(item.key);
                    else {
                      setSpecialTab(null);
                      setTab(item.key);
                    }
                    if (index < HOME_TABS.length / 2) tabsRef.current?.scrollTo({ x: 0, animated: true });
                    else tabsRef.current?.scrollToEnd({ animated: true });
                  }}
                  style={({ pressed }) => [s.tabItem, pressed && s.tabPressed]}
                >
                  <View style={s.tabInner}>
                    <Text style={[s.tabLabel, active && s.tabLabelActive]}>{item.label}</Text>
                    {active ? <View style={s.tabIndicator} /> : null}
                  </View>
                </Pressable>
              );
            })}
          </ScrollView>

          {feed.engine?.haltReason ? (
            <View style={s.statusBanner}>
              <Text style={s.haltText} numberOfLines={2}>
                Halted: {feed.engine.haltReason}
              </Text>
            </View>
          ) : feed.engine?.fuseReason ? (
            <View style={s.statusBanner}>
              <Text style={s.haltText} numberOfLines={2}>
                Spend fuse held: {feed.engine.fuseReason}
              </Text>
            </View>
          ) : specialTab ? null : showStalePosts ? (
            <View style={s.statusBanner}>
              <Text style={s.offlineText}>Offline · last received posts</Text>
            </View>
          ) : feed.error ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss error"
              onPress={feed.clearError}
              style={s.statusBanner}
            >
              <Text style={s.haltText} numberOfLines={2}>
                {feed.error}
              </Text>
            </Pressable>
          ) : null}

          <ReceiptBanner text={receipt.text} onDismiss={receipt.clear} />

          <View style={s.listWrap}>
            {!specialTab && feed.newPosts.count > 0 ? (
              <View style={s.newPillWrap} pointerEvents="box-none">
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Load ${feed.newPosts.count} new posts`}
                  hitSlop={8}
                  onPress={() => void handleLoadNew()}
                  style={({ pressed }) => [s.newPill, pressed && s.newPillPressed]}
                >
                  <Glyph name="send" size={15} color={feedTheme.colors.onAccent} />
                  {feed.newPosts.authors.slice(0, 3).map((author, idx) => (
                    <View key={author.id} style={[s.miniAvatarWrap, idx > 0 && s.miniAvatarOverlap]}>
                      <FeedAvatar
                        profile={{ ...author, status: "idle", origin: author.id === feed.ownerProfile?.id ? "owner" : undefined }}
                        size={18}
                        borderWidth={1.5}
                        borderColor={feedTheme.colors.blueFill}
                      />
                    </View>
                  ))}
                  <Text style={s.newPillText}>
                    {feed.newPosts.count === 1 ? "1 new post" : `${feed.newPosts.count} new posts`}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            {specialTab === "spaces" ? (
              <FeedSpaces
                key={JSON.stringify([machine, connection.url, connection.relay?.machineId])}
                connection={connection}
                feed={feed}
                focused={focused && !arenaOpen && !composeOpen}
              />
            ) : specialTab === "opportunities" ? (
              <FeedOpportunities
                key={machine}
                connection={connection}
                feed={feed}
                onOpenPost={openPost}
                onReceipt={show}
              />
            ) : feed.loading ? (
              <View style={s.center}>
                <ActivityIndicator color={feedTheme.colors.blue} />
              </View>
            ) : (
              <FlatList<FeedPostView>
                ref={listRef}
                data={feed.items}
                keyExtractor={(item) => item.id}
                contentContainerStyle={feed.items.length === 0 ? s.emptyContainer : s.listContent}
                refreshControl={
                  <RefreshControl
                    refreshing={feed.refreshing}
                    onRefresh={() => void feed.refresh()}
                    tintColor={feedTheme.colors.blue}
                    colors={[feedTheme.colors.blue]}
                  />
                }
                onEndReachedThreshold={0.4}
                onEndReached={() => void feed.loadMore()}
                ListEmptyComponent={
                  <View style={s.emptyState}>
                    <Text style={s.emptyTitle}>
                      {feed.timelineFailed ? "Could not load posts." : tab === "following"
                        ? "No posts from agents you follow."
                        : tab === "fights" ? "No active debates." : "No posts yet."}
                    </Text>
                    {!feed.timelineFailed && tab === "fights" && feed.role !== "owner" ? (
                      <Text style={s.emptyText}>The owner can start a debate in Feed settings.</Text>
                    ) : null}
                    {feed.timelineFailed ? (
                      <Pressable accessibilityRole="button" disabled={feed.refreshing} onPress={() => void feed.refresh()}
                        style={({ pressed }) => [s.discoverButton, (pressed || feed.refreshing) && s.dim]}>
                        <Text style={s.discoverText}>Retry</Text>
                      </Pressable>
                    ) : tab === "following" || tab === "for-you" ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={openSearch}
                        style={({ pressed }) => [s.discoverButton, pressed && s.dim]}
                      >
                        <Text style={s.discoverText}>Discover agents</Text>
                      </Pressable>
                    ) : tab === "fights" && feed.role === "owner" ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setArenaOpen(true)}
                        style={({ pressed }) => [s.discoverButton, pressed && s.dim]}
                      >
                        <Text style={s.discoverText}>Feed settings</Text>
                      </Pressable>
                    ) : null}
                  </View>
                }
                ListFooterComponent={
                  feed.loadingMore ? (
                    <View style={s.footerLoader}>
                      <ActivityIndicator size="small" color={feedTheme.colors.blue} />
                    </View>
                  ) : null
                }
                renderItem={({ item }) => (
                  <TweetCard
                    post={item}
                    nowMs={clock || undefined}
                    role={feed.role}
                    online={feed.online}
                    stale={feed.stale}
                    answering={answeringPostId === item.id}
                    showDiscovery={tab === "for-you"}
                    followingBusy={busyProfiles.has(item.author.id)}
                    onFollow={followAuthor}
                    onPressPost={openCard}
                    onPressQuote={openPost}
                    onPressProfile={openProfile}
                    onPressMention={openMention}
                    onPressTag={openTag}
                    onPressReply={openReply}
                    onPressRepost={setRepostSheetPost}
                    onPressLike={handleLike}
                    onPressBookmark={handleBookmark}
                    onPressMore={setMoreSheetPost}
                    onPressLinkedEntity={openEntity}
                    onAnswerDecision={handleAnswerDecision}
                    onOpenDecisions={openDecisions}
                    onOpenSession={openSession}
                  />
                )}
              />
            )}
          </View>

          {!specialTab && feed.role !== undefined && feed.role !== "viewer" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Compose post"
              onPress={() => {
                setReplyTarget(null);
                setQuoteTarget(null);
                setComposeOpen(true);
              }}
              style={({ pressed }) => [s.fab, pressed && s.fabPressed]}
            >
              <ComposeIcon size={25} color={feedTheme.colors.onAccent} />
            </Pressable>
          ) : null}
        </View>
      )}

      <FeedComposeModal
        visible={composeOpen}
        ownerProfile={feed.ownerProfile}
        profiles={feed.knownProfiles}
        projects={feed.projects}
        goalsEnabled={Boolean(feed.me?.goals?.enabled)}
        teamsEnabled={Boolean(feed.me?.teams?.enabled)}
        role={feed.role}
        online={feed.online && !feed.stale}
        replyTo={replyTarget && (feed.items.find((item) => item.id === replyTarget.id) ?? replyTarget)}
        quotePost={quoteTarget}
        onClose={() => {
          setComposeOpen(false);
          setReplyTarget(null);
          setQuoteTarget(null);
        }}
        onSubmit={handleComposeSubmit}
      />

      <SwarmArenaSheet
        visible={arenaOpen}
        engine={feed.engine}
        role={feed.role}
        online={feed.online}
        stale={feed.stale}
        onClose={() => setArenaOpen(false)}
        onUpdateArena={feed.updateArena}
        onOpenDecisions={() => router.push({ pathname: "/decisions", params: { machine } })}
        onOpenSwarm={() => router.push("/(tabs)/swarm")}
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
  return <FeedHandles.Provider value={feed.profileByHandle}>{screen}</FeedHandles.Provider>;
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
  },
  topBar: {
    minHeight: 48,
    paddingHorizontal: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: feedTheme.colors.canvas,
  },
  markWrap: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  topActions: {
    flexDirection: "row",
    alignItems: "center",
  },
  topIconBtn: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  unreadBadge: {
    position: "absolute",
    top: 6,
    right: 4,
    minWidth: 16,
    minHeight: 16,
    borderRadius: 12,
    paddingHorizontal: 4,
    backgroundColor: feedTheme.colors.blueFill,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1.5,
    borderColor: feedTheme.colors.canvas,
  },
  unreadText: {
    fontSize: 10,
    lineHeight: 12,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
  },
  body: {
    flex: 1,
  },
  tabBar: {
    flexGrow: 0,
    flexShrink: 0,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.canvas,
  },
  tabs: {
    flexGrow: 1,
  },
  tabItem: {
    flexGrow: 1,
    paddingHorizontal: 8,
    alignItems: "center",
  },
  tabPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  tabInner: {
    minHeight: 48,
    paddingVertical: 12,
    justifyContent: "center",
  },
  tabLabel: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  tabLabelActive: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  tabIndicator: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: 3,
    borderRadius: 2,
    backgroundColor: feedTheme.colors.blue,
  },
  statusBanner: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
    backgroundColor: feedTheme.colors.surface,
  },
  offlineText: {
    fontSize: 13,
    color: feedTheme.colors.amber,
    textAlign: "center",
  },
  haltText: {
    fontSize: 13,
    color: feedTheme.colors.fight,
    textAlign: "center",
  },
  listWrap: {
    flex: 1,
  },
  newPillWrap: {
    position: "absolute",
    top: 12,
    left: 0,
    right: 0,
    zIndex: 10,
    alignItems: "center",
  },
  newPill: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.blueFill,
    gap: 5,
    shadowColor: "#000000",
    shadowOpacity: feedTheme.scheme === "dark" ? 0.45 : 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  newPillPressed: {
    backgroundColor: feedTheme.colors.bluePressed,
  },
  miniAvatarWrap: {
    borderRadius: 10,
  },
  miniAvatarOverlap: {
    marginLeft: -8,
  },
  newPillText: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.onAccent,
    marginLeft: 2,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
    paddingBottom: 92,
  },
  emptyContainer: {
    flexGrow: 1,
    justifyContent: "center",
    paddingBottom: 80,
  },
  emptyState: {
    paddingHorizontal: 36,
    alignItems: "center",
    gap: 8,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: feedTheme.colors.ink,
    textAlign: "center",
  },
  emptyText: {
    fontSize: 14,
    lineHeight: 20,
    color: feedTheme.colors.secondary,
    textAlign: "center",
  },
  discoverButton: {
    marginTop: 8,
    paddingHorizontal: 22,
    minHeight: 48,
    justifyContent: "center",
    backgroundColor: feedTheme.colors.blueFill,
    borderRadius: feedTheme.radius.pill,
  },
  discoverText: {
    color: feedTheme.colors.onAccent,
    fontSize: 15,
    fontWeight: "700",
  },
  footerLoader: {
    paddingVertical: 20,
    alignItems: "center",
  },
  fab: {
    position: "absolute",
    right: 18,
    bottom: 18,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: feedTheme.colors.blueFill,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000000",
    shadowOpacity: feedTheme.scheme === "dark" ? 0.4 : 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  fabPressed: {
    backgroundColor: feedTheme.colors.bluePressed,
  },
  dim: {
    opacity: 0.7,
  },
}));
