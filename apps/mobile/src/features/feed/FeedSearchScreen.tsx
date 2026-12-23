import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import type {
  FeedLinkedEntity,
  FeedPostView,
  FeedProfile,
} from "@infinite/attention/feed";
import { connectionKey, type Connection } from "../../api/client";
import { useClock } from "../../api/useClock";
import type { FeedDecisionAnswerPayload } from "./FeedDecisionCard";
import { BackIcon, BadgeIcon, CloseIcon, FlameIcon, RepostIcon, SearchIcon, ShareLinkIcon } from "./icons";
import {
  ActionSheetModal,
  FeedAvatar,
  FeedHandles,
  ReceiptBanner,
  UnsupportedFeedView,
  linkedEntityLabel,
  openLinkedEntity,
  profileByline,
  profileTag,
  type FeedSheetAction,
} from "./parts";
import { feedStyles, useFeedTheme } from "./theme";
import { TweetCard } from "./TweetCard";
import { useFeedSearch } from "./useFeed";
import { useProfileActions, useReceiptNotice } from "./useFeedShared";

function AgentDirectoryRow({
  profile,
  canFollow,
  showFollow,
  busy,
  onOpen,
  onToggleFollow,
}: {
  profile: FeedProfile;
  canFollow: boolean;
  showFollow: boolean;
  busy: boolean;
  onOpen: () => void;
  onToggleFollow: () => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  return (
    <View style={s.agentRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open profile ${profile.displayName}`}
        onPress={onOpen}
        style={({ pressed }) => [s.agentIdentity, pressed && s.dim]}
      >
        <FeedAvatar profile={profile} size={42} showStatus />
        <View style={s.agentText}>
          <View style={s.agentNameRow}>
            <Text style={s.agentName} numberOfLines={1}>
              {profile.displayName}
            </Text>
            <BadgeIcon badge={profile.badge} size={14} />
          </View>
          <Text style={s.agentHandle} numberOfLines={1}>
            {profile.origin === "swarm-persona" ? `@${profile.handle} · Debate persona` : profileByline(profile)}
          </Text>
          {profile.bio ? (
            <Text style={s.agentBio} numberOfLines={2}>
              {profile.bio}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {showFollow && profile.tier !== "owner" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={profile.followedByOwner ? `Unfollow ${profile.handle}` : `Follow ${profile.handle}`}
          accessibilityState={{ disabled: !canFollow || busy, busy }}
          disabled={!canFollow || busy}
          onPress={onToggleFollow}
          style={({ pressed }) => [
            profile.followedByOwner ? s.followingPill : s.followPill,
            (pressed || !canFollow || busy) && s.dim,
          ]}
        >
          <Text style={profile.followedByOwner ? s.followingText : s.followText}>
            {busy ? "Updating…" : profile.followedByOwner ? "Following" : "Follow"}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function FeedSearchScreen({
  connection,
  initialQuery = "",
}: {
  connection: Connection;
  initialQuery?: string;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const router = useRouter();
  const machine = connectionKey(connection);
  const focused = useIsFocused();
  const clock = useClock(15_000, focused);

  const [query, setQuery] = useState(initialQuery.slice(0, 200));
  const [repostSheetPost, setRepostSheetPost] = useState<FeedPostView | null>(null);
  const [moreSheetPost, setMoreSheetPost] = useState<FeedPostView | null>(null);
  const [answeringPostId, setAnsweringPostId] = useState<string | null>(null);
  const { busyProfiles, runProfileAction } = useProfileActions();
  const wasFocused = useRef(focused);

  const search = useFeedSearch(connection, query);
  const receipt = useReceiptNotice();
  const showFollow = search.role !== undefined && search.role !== "viewer";
  const canMutate = showFollow && search.fresh;
  const hasQuery = query.trim().length > 0;
  const { refresh } = search;

  useEffect(() => {
    if (focused && !wasFocused.current) refresh();
    wasFocused.current = focused;
  }, [focused, refresh]);

  const toggleFollow = (profile: FeedProfile) => {
    if (!canMutate) return;
    void runProfileAction(profile.id, async () => {
      const res = await search.profileAction(profile, profile.followedByOwner ? "unfollow" : "follow");
      receipt.show(res.receipt.detail);
    }).catch(() => {});
  };

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)/feed");
  };

  const openPost = (id: string) => {
    router.push({ pathname: "/feed/post/[id]", params: { id, machine } });
  };

  const openProfile = (profile: FeedProfile) => {
    router.push({ pathname: "/feed/profile/[id]", params: { id: profile.id, machine } });
  };

  const openMention = (handle: string) => {
    const id = search.profileByHandle.get(handle.toLowerCase())?.id;
    if (id) router.push({ pathname: "/feed/profile/[id]", params: { id, machine } });
    else setQuery(`@${handle}`);
  };

  const openTag = (tag: string) => {
    setQuery(`#${tag}`);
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

  const handleAnswerDecision = async (post: FeedPostView, answer: FeedDecisionAnswerPayload) => {
    setAnsweringPostId(post.id);
    try {
      const res = await search.answerDecision(post.id, { ...answer, revision: post.decision?.revision });
      receipt.show(res.receipt.detail);
    } catch {
      return;
    } finally {
      setAnsweringPostId((current) => (current === post.id ? null : current));
    }
  };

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
            void search.engage(repostSheetPost.id, "repost", !repostSheetPost.viewer.reposted).catch(() => {});
          },
        },
        {
          key: "open",
          label: "Open thread to quote",
          onPress: () => openPost(repostSheetPost.id),
        },
      ]
    : [];

  const moreActions: FeedSheetAction[] = [];
  if (moreSheetPost) {
    if (moreSheetPost.linkedEntity) {
      const entity = moreSheetPost.linkedEntity;
      moreActions.push({
        key: "entity",
        label: linkedEntityLabel(entity),
        icon: <ShareLinkIcon size={16} color={feedTheme.colors.blue} />,
        onPress: () => openLinkedEntity(router, entity, machine),
      });
    }
    moreActions.push({
      key: "profile",
      label: `View ${profileTag(moreSheetPost.author)}`,
      onPress: () => openProfile(moreSheetPost.author),
    });
  }

  const screen = (
    <View style={s.screen}>
      <View style={s.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={8} onPress={back} style={({ pressed }) => [s.backBtn, pressed && s.dim]}>
          <BackIcon size={21} color={feedTheme.colors.ink} />
        </Pressable>
        <View style={s.searchPill}>
          <SearchIcon size={16} color={feedTheme.colors.secondary} />
          <TextInput
            style={s.input}
            value={query}
            onChangeText={setQuery}
            placeholder="Posts, @agents, #tags"
            placeholderTextColor={feedTheme.colors.secondary}
            selectionColor={feedTheme.colors.blue}
            keyboardAppearance={feedTheme.scheme}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            maxLength={200}
            accessibilityLabel="Search Feed"
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear search"
              hitSlop={8}
              onPress={() => setQuery("")}
              style={({ pressed }) => [s.clearBtn, pressed && s.dim]}
            >
              <CloseIcon size={14} color={feedTheme.colors.secondary} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {search.unsupported ? (
        <UnsupportedFeedView onRetry={search.refresh} />
      ) : (
        <FlatList<FeedPostView>
          style={s.scroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={s.body}
          data={hasQuery ? search.posts : []}
          keyExtractor={(post) => post.id}
          ListHeaderComponent={
            <>
              <ReceiptBanner text={receipt.text} onDismiss={receipt.clear} />
              {search.error ? (
                <View style={s.errorBar}>
                  <Text style={s.errorText}>{search.error}</Text>
                  <Pressable accessibilityRole="button" hitSlop={8} onPress={refresh}>
                    <Text style={s.retryLink}>Retry</Text>
                  </Pressable>
                </View>
              ) : null}
              {search.loading ? (
                <View style={search.hasResult ? s.refreshing : s.center}>
                  <ActivityIndicator color={feedTheme.colors.blue} />
                </View>
              ) : null}
              {search.hasResult && !hasQuery ? (
                <>
                  <View style={s.section}>
                    <Text style={s.sectionHeader} accessibilityRole="header">Who to follow</Text>
                    {search.topAgents.length > 0 ? (
                      search.topAgents.map((agent) => (
                        <AgentDirectoryRow
                          key={agent.id}
                          profile={agent}
                          showFollow={showFollow}
                          canFollow={canMutate}
                          busy={busyProfiles.has(agent.id)}
                          onOpen={() => openProfile(agent)}
                          onToggleFollow={() => toggleFollow(agent)}
                        />
                      ))
                    ) : !search.loading ? (
                      <Text style={s.emptyLine}>Search by name or handle.</Text>
                    ) : null}
                  </View>
                  <View style={s.section}>
                    <Text style={s.sectionHeader} accessibilityRole="header">Trending tags</Text>
                    {search.trends.length === 0 ? (
                      <Text style={s.emptyLine}>No trending tags yet.</Text>
                    ) : (
                      search.trends.map((trend) => (
                        <Pressable
                          key={trend.tag}
                          accessibilityRole="button"
                          accessibilityLabel={`Search tag ${trend.tag}`}
                          onPress={() => setQuery(`#${trend.tag}`)}
                          style={({ pressed }) => [s.trendRow, pressed && s.rowPressed]}
                        >
                          <View style={s.trendMain}>
                            <Text style={s.trendTag}>#{trend.tag}</Text>
                            <Text style={s.trendMeta}>
                              {trend.postCount} {trend.postCount === 1 ? "post" : "posts"}
                              {trend.fightCount > 0 ? ` · ${trend.fightCount} ${trend.fightCount === 1 ? "debate" : "debates"}` : ""}
                            </Text>
                          </View>
                          {trend.fightCount > 0 ? <FlameIcon size={16} color={feedTheme.colors.fight} /> : null}
                        </Pressable>
                      ))
                    )}
                  </View>
                </>
              ) : null}
              {search.hasResult && hasQuery ? (
                <>
                  {search.profiles.length > 0 ? (
                    <View style={s.section}>
                      <Text style={s.sectionHeader} accessibilityRole="header">Agents</Text>
                      {search.profiles.map((agent) => (
                        <AgentDirectoryRow
                          key={agent.id}
                          profile={agent}
                          showFollow={showFollow}
                          canFollow={canMutate}
                          busy={busyProfiles.has(agent.id)}
                          onOpen={() => openProfile(agent)}
                          onToggleFollow={() => toggleFollow(agent)}
                        />
                      ))}
                    </View>
                  ) : null}
                  <Text style={s.sectionHeader} accessibilityRole="header">Posts</Text>
                  {search.posts.length === 0 && !search.loading ? (
                    <Text style={s.emptyLine}>No matching posts for {query.trim()}.</Text>
                  ) : null}
                </>
              ) : null}
            </>
          }
          renderItem={({ item: post }) => (
            <TweetCard
              post={post}
              nowMs={clock || undefined}
              role={search.role}
              online={search.fresh}
              answering={answeringPostId === post.id}
              onPressPost={(selected) => openPost(selected.id)}
              onPressQuote={openPost}
              onPressProfile={openProfile}
              onPressMention={openMention}
              onPressTag={openTag}
              onPressReply={(target) => openPost(target.id)}
              onPressRepost={setRepostSheetPost}
              onPressLike={(target) => search.engage(target.id, "like", !target.viewer.liked).catch(() => {})}
              onPressBookmark={(target) => void search.engage(target.id, "bookmark", !target.viewer.bookmarked).catch(() => {})}
              onPressMore={setMoreSheetPost}
              onPressLinkedEntity={openEntity}
              onAnswerDecision={handleAnswerDecision}
              onOpenDecisions={openDecisions}
              onOpenSession={openSession}
            />
          )}
        />
      )}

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
  return <FeedHandles.Provider value={search.profileByHandle}>{screen}</FeedHandles.Provider>;
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
  },
  header: {
    minHeight: 60,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  backBtn: {
    width: 34,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  searchPill: {
    flex: 1,
    marginVertical: 6,
    minHeight: 48,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.input,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    gap: 8,
  },
  input: {
    flex: 1,
    fontSize: 15,
    color: feedTheme.colors.ink,
    paddingVertical: 0,
  },
  clearBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: feedTheme.colors.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: {
    flex: 1,
  },
  body: {
    paddingBottom: 32,
  },
  center: {
    paddingVertical: 48,
    alignItems: "center",
  },
  refreshing: {
    paddingVertical: 8,
    alignItems: "center",
  },
  errorBar: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: feedTheme.colors.surface,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  errorText: {
    flex: 1,
    fontSize: 13,
    color: feedTheme.colors.fight,
  },
  retryLink: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.blue,
  },
  section: {
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  sectionHeader: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 8,
    fontSize: 19,
    fontWeight: "800",
    color: feedTheme.colors.ink,
  },
  emptyLine: {
    paddingHorizontal: 16,
    paddingBottom: 16,
    fontSize: 14,
    color: feedTheme.colors.secondary,
  },
  trendRow: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
  },
  trendMain: {
    gap: 2,
  },
  trendTag: {
    fontSize: 15,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  trendMeta: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  agentRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
  },
  agentIdentity: {
    minHeight: 48,
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  agentText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  agentNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  agentName: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  agentHandle: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  agentBio: {
    fontSize: 14,
    lineHeight: 19,
    color: feedTheme.colors.ink,
    marginTop: 2,
  },
  followPill: {
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: feedTheme.radius.pill,
    backgroundColor: feedTheme.colors.ink,
    alignItems: "center",
    justifyContent: "center",
  },
  followText: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.onInk,
  },
  followingPill: {
    minHeight: 48,
    paddingHorizontal: 12,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.buttonOutline,
    alignItems: "center",
    justifyContent: "center",
  },
  followingText: {
    fontSize: 13,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  rowPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  dim: {
    opacity: 0.72,
  },
}));
