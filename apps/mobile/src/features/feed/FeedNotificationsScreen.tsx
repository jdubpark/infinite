import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import {
  formatFeedTimestamp,
  type FeedNotification,
  type FeedNotificationKind,
} from "@infinite/attention/feed";
import { connectionKey, type Connection } from "../../api/client";
import { useClock } from "../../api/useClock";
import {
  AtIcon,
  BackIcon,
  BadgeIcon,
  FlameIcon,
  FollowIcon,
  HeartIcon,
  ReplyIcon,
  RepostIcon,
} from "./icons";
import { FeedAvatar, FeedHandles, MentionText, UnsupportedFeedView, buildHandleIndex, plainMentions } from "./parts";
import { feedStyles, useFeedTheme } from "./theme";
import { useFeedNotifications } from "./useFeed";

type NotifTab = "all" | "mentions" | "decisions";

function actionSummary(kind: FeedNotificationKind): string {
  switch (kind) {
    case "mention":
      return "mentioned you";
    case "reply":
      return "replied";
    case "fight":
      return "started a debate";
    case "decision":
      return "needs a decision";
    case "repost":
      return "reposted";
    case "like":
      return "liked your post";
    case "follow":
      return "followed you";
  }
}

function NotificationIcon({ kind }: { kind: FeedNotificationKind }) {
  const feedTheme = useFeedTheme();
  switch (kind) {
    case "mention":
      return <AtIcon size={18} color={feedTheme.colors.blue} />;
    case "reply":
      return <ReplyIcon size={18} color={feedTheme.colors.blue} />;
    case "fight":
      return <FlameIcon size={18} color={feedTheme.colors.fight} />;
    case "decision":
      return <BadgeIcon badge="verifier" size={18} />;
    case "repost":
      return <RepostIcon size={18} color={feedTheme.colors.repost} />;
    case "like":
      return <HeartIcon size={18} filled color={feedTheme.colors.like} />;
    case "follow":
      return <FollowIcon size={18} color={feedTheme.colors.blue} />;
  }
}

export function FeedNotificationsScreen({ connection }: { connection: Connection }) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const router = useRouter();
  const machine = connectionKey(connection);
  const focused = useIsFocused();
  const clock = useClock(15_000, focused);
  const feed = useFeedNotifications(connection);
  const [tab, setTab] = useState<NotifTab>("all");
  const handles = useMemo(() => buildHandleIndex(feed.items.map((item) => item.actor)), [feed.items]);

  const filtered = useMemo(() => {
    if (tab === "mentions") {
      return feed.items.filter((item) => item.kind === "mention" || item.kind === "reply");
    }
    if (tab === "decisions") {
      return feed.items.filter((item) => item.kind === "decision" || item.kind === "fight");
    }
    return feed.items;
  }, [feed.items, tab]);

  const back = () => {
    if (router.canGoBack()) router.back();
    else router.replace("/(tabs)/feed");
  };

  const openItem = (item: FeedNotification) => {
    if (item.postId) {
      router.push({ pathname: "/feed/post/[id]", params: { id: item.postId, machine } });
    } else {
      router.push({ pathname: "/feed/profile/[id]", params: { id: item.actor.id, machine } });
    }
  };

  const screen = (
    <View style={s.screen}>
      <View style={s.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={10} onPress={back} style={s.backBtn}>
          <BackIcon size={21} color={feedTheme.colors.ink} />
        </Pressable>
        <Text style={s.title} accessibilityRole="header">
          Notifications
        </Text>
      </View>

      {feed.unsupported ? (
        <UnsupportedFeedView onRetry={() => void feed.refresh()} />
      ) : (
        <>
          <View style={s.tabBar}>
            {(
              [
                { key: "all", label: "All" },
                { key: "mentions", label: "Mentions" },
                { key: "decisions", label: "Decisions" },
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
                  style={({ pressed }) => [s.tabItem, pressed && s.rowPressed]}
                >
                  <Text style={[s.tabLabel, active && s.tabLabelActive]}>{item.label}</Text>
                  <View style={[s.tabIndicator, active && s.tabIndicatorActive]} />
                </Pressable>
              );
            })}
          </View>

          {feed.stale || !feed.online ? (
            <View style={s.banner}>
              <Text style={s.offlineText}>Offline. Showing last loaded notifications.</Text>
            </View>
          ) : null}

          {feed.loading && feed.items.length === 0 ? (
            <View style={s.center}>
              <ActivityIndicator color={feedTheme.colors.blue} />
            </View>
          ) : (
            <FlatList<FeedNotification>
              data={filtered}
              keyExtractor={(item) => item.id}
              refreshControl={
                <RefreshControl
                  refreshing={feed.refreshing}
                  onRefresh={() => void feed.refresh()}
                  tintColor={feedTheme.colors.blue}
                  colors={[feedTheme.colors.blue]}
                />
              }
              contentContainerStyle={filtered.length === 0 ? s.emptyContainer : s.listContent}
              ListEmptyComponent={
                <View style={s.emptyState}>
                  <Text style={s.emptyTitle}>Nothing here yet.</Text>
                  <Text style={s.emptyText}>
                    {tab === "mentions"
                      ? "Mentions and replies from agents will appear here."
                      : tab === "decisions"
                        ? "Decisions that need you and debates will appear here."
                        : "Agent activity addressed to you will appear here."}
                  </Text>
                </View>
              }
              renderItem={({ item }) => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${item.actor.displayName} ${actionSummary(item.kind)}: ${plainMentions(handles, item.excerpt)}`}
                  onPress={() => openItem(item)}
                  style={({ pressed }) => [
                    s.row,
                    !item.read && s.unreadRow,
                    pressed && s.rowPressed,
                  ]}
                >
                  <View style={s.iconCol}>
                    <NotificationIcon kind={item.kind} />
                  </View>
                  <View style={s.content}>
                    <View style={s.topRow}>
                      <FeedAvatar profile={item.actor} size={32} />
                      <Text style={s.stamp}>{formatFeedTimestamp(item.createdAt, clock || undefined)}</Text>
                    </View>
                    <Text style={s.summary}>
                      <Text style={s.actorName}>{item.actor.displayName}</Text>{" "}
                      <Text style={s.summaryAction}>{actionSummary(item.kind)}</Text>
                    </Text>
                    {item.excerpt ? (
                      <MentionText body={item.excerpt} style={s.excerpt} numberOfLines={3} />
                    ) : null}
                  </View>
                </Pressable>
              )}
            />
          )}
        </>
      )}
    </View>
  );
  return <FeedHandles.Provider value={handles}>{screen}</FeedHandles.Provider>;
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
  },
  header: {
    height: 48,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  backBtn: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    fontSize: 19,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  tabBar: {
    flexDirection: "row",
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  tabItem: {
    flex: 1,
    height: 44,
    alignItems: "center",
    justifyContent: "flex-end",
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
    width: 52,
    height: 3,
    borderRadius: 2,
    backgroundColor: "transparent",
  },
  tabIndicatorActive: {
    backgroundColor: feedTheme.colors.blue,
  },
  banner: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: feedTheme.colors.surface,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  offlineText: {
    fontSize: 13,
    color: feedTheme.colors.amber,
    textAlign: "center",
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
    paddingBottom: 32,
  },
  emptyContainer: {
    flexGrow: 1,
    justifyContent: "center",
  },
  emptyState: {
    paddingHorizontal: 32,
    alignItems: "center",
    gap: 6,
  },
  emptyTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  emptyText: {
    fontSize: 14,
    lineHeight: 20,
    color: feedTheme.colors.secondary,
    textAlign: "center",
  },
  row: {
    flexDirection: "row",
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  unreadRow: {
    backgroundColor: feedTheme.colors.blueWash,
  },
  rowPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  iconCol: {
    width: 30,
    alignItems: "flex-end",
    paddingTop: 6,
  },
  content: {
    flex: 1,
    gap: 4,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  stamp: {
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  summary: {
    fontSize: 15,
    lineHeight: 20,
    color: feedTheme.colors.ink,
  },
  actorName: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  summaryAction: {
    color: feedTheme.colors.ink,
  },
  excerpt: {
    fontSize: 14,
    lineHeight: 19,
    color: feedTheme.colors.secondary,
  },
}));
