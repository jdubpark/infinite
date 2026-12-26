import { theme } from "../../theme";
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
      return <AtIcon size={theme.icon.action} color={feedTheme.colors.blue} />;
    case "reply":
      return <ReplyIcon size={theme.icon.action} color={feedTheme.colors.blue} />;
    case "fight":
      return <FlameIcon size={theme.icon.action} color={feedTheme.colors.fight} />;
    case "decision":
      return <BadgeIcon badge="verifier" size={theme.icon.action} />;
    case "repost":
      return <RepostIcon size={theme.icon.action} color={feedTheme.colors.repost} />;
    case "like":
      return <HeartIcon size={theme.icon.action} filled color={feedTheme.colors.like} />;
    case "follow":
      return <FollowIcon size={theme.icon.action} color={feedTheme.colors.blue} />;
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

  const offline = !feed.loading && (feed.stale || !feed.online);
  const screen = (
    <View style={s.screen}>
      <View style={s.header}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back" hitSlop={theme.space.iconInset} onPress={back} style={({ pressed }) => [s.backBtn, pressed && s.rowPressed]}>
          <BackIcon size={theme.icon.action} color={feedTheme.colors.ink} />
        </Pressable>
        <Text style={s.title} accessibilityRole="header">
          Notifications
        </Text>
      </View>

      {feed.unsupported ? (
        <UnsupportedFeedView onRetry={() => void feed.refresh()} />
      ) : (
        <>
          <View accessibilityRole="tablist" style={s.tabBar}>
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

          {offline && filtered.length > 0 ? (
            <View style={s.banner}>
              <Text style={s.offlineText}>Offline · last received notifications</Text>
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
                  <Text style={s.emptyTitle}>
                    {offline ? "Could not refresh notifications." : tab === "mentions"
                      ? "No mentions or replies."
                      : tab === "decisions" ? "No decisions or debates." : "No notifications."}
                  </Text>
                  {offline ? (
                    <Pressable accessibilityRole="button" onPress={() => void feed.refresh()} disabled={feed.refreshing}
                      style={({ pressed }) => [s.retry, pressed && s.rowPressed]}>
                      <Text style={s.retryText}>Retry</Text>
                    </Pressable>
                  ) : null}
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
                      <FeedAvatar profile={item.actor} size={theme.size.smallButton} />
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
    minHeight: theme.size.bar,
    paddingHorizontal: theme.space.inset,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.row,
  },
  backBtn: {
    width: theme.size.target,
    height: theme.size.target,
    alignItems: "center",
    justifyContent: "center",
  },
  title: {
    flexShrink: 1,
    ...theme.type.heading,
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
    minHeight: theme.size.target,
    alignItems: "center",
    justifyContent: "flex-end",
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
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
    paddingBottom: theme.space.block,
  },
  emptyContainer: {
    flexGrow: 1,
    justifyContent: "center",
  },
  emptyState: {
    paddingHorizontal: theme.space.block,
    alignItems: "center",
    gap: theme.space.iconGap,
  },
  emptyTitle: {
    textAlign: "center",
    ...theme.type.body,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  retry: { minHeight: theme.size.target, paddingHorizontal: theme.space.inset, justifyContent: "center" },
  retryText: { fontWeight: "600", color: feedTheme.colors.blue },
  row: {
    flexDirection: "row",
    gap: theme.space.iconInset,
    paddingHorizontal: theme.space.inset,
    paddingVertical: theme.space.row,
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
    width: theme.size.smallButton,
    alignItems: "flex-end",
    paddingTop: theme.space.iconGap,
  },
  content: {
    flex: 1,
    gap: theme.space.tight,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  stamp: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  summary: {
    ...theme.type.compact,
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
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
  },
}));
