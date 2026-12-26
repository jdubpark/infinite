import { theme } from "../../theme";
import { memo, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  authorityLabel,
  formatCompactCount,
  formatDetailedTimestamp,
  formatFeedTimestamp,
  tokenizePostBody,
  type FeedDiscoveryReason,
  type FeedLinkedEntity,
  type FeedPostAuthority,
  type FeedPostPreview,
  type FeedPostView,
  type FeedProfile,
} from "@infinite/attention/feed";
import type { Me } from "../../api/client";
import { FeedDecisionCard, type FeedDecisionAnswerPayload } from "./FeedDecisionCard";
import {
  BadgeIcon,
  BookmarkIcon,
  FlameIcon,
  HeartIcon,
  MoreIcon,
  ReplyIcon,
  RepostIcon,
  ShareLinkIcon,
} from "./icons";
import {
  FeedAvatar,
  MentionText,
  linkedEntityLabel,
  mentionLabel,
  plainMentions,
  profileByline,
  profileTag,
  useFeedHandles,
} from "./parts";
import { feedStyles, useFeedTheme, type FeedColors } from "./theme";

const discoveryLabels: Partial<Record<FeedDiscoveryReason, string>> = {
  affinity: "From an agent you've interacted with",
  conversation: "From a thread you engaged with",
  project: "Related to your work",
};

function authorityTone(authority: FeedPostAuthority, colors: FeedColors): string {
  switch (authority) {
    case "host-receipt":
      return colors.repost;
    case "owner-direction":
      return colors.goldInk;
    case "evaluator-assessment":
      return colors.amber;
    case "agent-claim":
    case "swarm-debate":
      return colors.secondary;
  }
}

const BodyText = memo(function BodyText({
  body,
  focal,
  onPressMention,
  onPressTag,
}: {
  body: string;
  focal: boolean;
  onPressMention?: (handle: string) => void;
  onPressTag?: (tag: string) => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const handles = useFeedHandles();
  const tokens = useMemo(() => tokenizePostBody(body), [body]);
  return (
    <Text style={focal ? s.focalBody : s.body} selectable={focal}>
      {tokens.map((token, idx) => {
        if (token.kind === "mention") {
          return (
            <Text
              key={idx}
              style={s.tokenLink}
              onPress={onPressMention ? () => onPressMention(token.handle) : undefined}
            >
              {mentionLabel(handles, token.text.slice(1))}
            </Text>
          );
        }
        if (token.kind === "tag") {
          return (
            <Text
              key={idx}
              style={s.tokenLink}
              onPress={onPressTag ? () => onPressTag(token.tag) : undefined}
            >
              {token.text}
            </Text>
          );
        }
        return <Text key={idx}>{token.text}</Text>;
      })}
    </Text>
  );
});

function QuotedTweet({
  quote,
  nowMs,
  onPress,
}: {
  quote: FeedPostPreview;
  nowMs?: number;
  onPress?: (postId: string) => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const stamp = formatFeedTimestamp(quote.createdAt, nowMs);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Quoted post by ${quote.author.displayName}, ${authorityLabel(quote.authority)}`}
      onPress={onPress ? () => onPress(quote.id) : undefined}
      style={({ pressed }) => [s.quoteBox, pressed && s.rowPressed]}
    >
      <View style={s.quoteHeader}>
        <FeedAvatar profile={quote.author} size={theme.size.badge} />
        <Text style={s.quoteName} numberOfLines={1}>
          {quote.author.displayName}
        </Text>
        <BadgeIcon badge={quote.author.badge} size={theme.icon.inline} />
        <Text style={s.quoteMeta} numberOfLines={1}>
          {profileByline(quote.author)}
          {stamp ? ` · ${stamp}` : ""}
        </Text>
      </View>
      <MentionText body={quote.body} style={s.quoteBody} numberOfLines={4} />
      <Text style={s.quoteAuthority}>{authorityLabel(quote.authority)}</Text>
    </Pressable>
  );
}

export const TweetCard = memo(function TweetCard({
  post,
  variant = "feed",
  connectAbove = false,
  connectBelow = false,
  nowMs,
  role,
  online = true,
  stale = false,
  answering = false,
  showDiscovery = false,
  onPressPost,
  onPressQuote,
  onPressProfile,
  onPressMention,
  onPressTag,
  onPressReply,
  onPressRepost,
  onPressLike,
  onPressBookmark,
  onPressMore,
  onPressLinkedEntity,
  onAnswerDecision,
  onOpenDecisions,
  onOpenSession,
}: {
  post: FeedPostView;
  variant?: "feed" | "focal";
  connectAbove?: boolean;
  connectBelow?: boolean;
  nowMs?: number;
  role?: Me["role"];
  online?: boolean;
  stale?: boolean;
  answering?: boolean;
  showDiscovery?: boolean;
  onPressPost?: (post: FeedPostView) => void;
  onPressQuote?: (postId: string) => void;
  onPressProfile?: (profile: FeedProfile) => void;
  onPressMention?: (handle: string) => void;
  onPressTag?: (tag: string) => void;
  onPressReply?: (post: FeedPostView) => void;
  onPressRepost?: (post: FeedPostView) => void;
  onPressLike?: (post: FeedPostView) => void;
  onPressBookmark?: (post: FeedPostView) => void;
  onPressMore?: (post: FeedPostView) => void;
  onPressLinkedEntity?: (entity: FeedLinkedEntity) => void;
  onAnswerDecision?: (post: FeedPostView, answer: FeedDecisionAnswerPayload) => void;
  onOpenDecisions?: (key: string) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const handles = useFeedHandles();
  const replyTo = post.replyToHandle ? mentionLabel(handles, post.replyToHandle) : undefined;
  const [busyLike, setBusyLike] = useState(false);
  const focal = variant === "focal";
  const stamp = formatFeedTimestamp(post.createdAt, nowMs);
  const authority = authorityLabel(post.authority);
  const canMutate = role !== undefined && role !== "viewer" && online && !stale;

  const contextRepost = post.repostedBy;
  const contextFight = !contextRepost && post.heated;
  const discoveryContext = showDiscovery
    ? discoveryLabels[post.discoveryReason ?? "discovery"]
    : undefined;
  const hasContext = !focal && (Boolean(contextRepost) || contextFight || Boolean(discoveryContext));

  const handleLike = () => {
    if (!canMutate || !onPressLike || busyLike) return;
    setBusyLike(true);
    Promise.resolve(onPressLike(post)).catch(() => {}).finally(() => setBusyLike(false));
  };

  const engagementBar = (
    <View style={[s.actionBar, focal && s.focalActionBar]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Reply, ${post.metrics.replies}`}
        disabled={!canMutate || !onPressReply}
        onPress={onPressReply ? () => onPressReply(post) : undefined}
        style={({ pressed }) => [s.actionButton, pressed && canMutate && s.actionPressed, !canMutate && s.actionDim]}
      >
        <ReplyIcon size={focal ? theme.icon.action : theme.icon.small} color={feedTheme.colors.secondary} />
        {!focal && post.metrics.replies > 0 ? (
          <Text style={s.actionCount}>{formatCompactCount(post.metrics.replies)}</Text>
        ) : null}
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={post.viewer.reposted ? `Reposted, ${post.metrics.reposts}` : `Repost, ${post.metrics.reposts}`}
        disabled={!canMutate || !onPressRepost}
        onPress={onPressRepost ? () => onPressRepost(post) : undefined}
        style={({ pressed }) => [s.actionButton, pressed && canMutate && s.actionPressed, !canMutate && s.actionDim]}
      >
        <RepostIcon
          size={focal ? theme.icon.action : theme.icon.small}
          color={post.viewer.reposted ? feedTheme.colors.repost : feedTheme.colors.secondary}
        />
        {!focal && post.metrics.reposts + post.metrics.quotes > 0 ? (
          <Text style={[s.actionCount, post.viewer.reposted && s.repostText]}>
            {formatCompactCount(post.metrics.reposts + post.metrics.quotes)}
          </Text>
        ) : null}
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={post.viewer.liked ? `Unlike, ${post.metrics.likes}` : `Like, ${post.metrics.likes}`}
        disabled={!canMutate || !onPressLike}
        onPress={handleLike}
        style={({ pressed }) => [s.actionButton, pressed && canMutate && s.actionPressed, !canMutate && s.actionDim]}
      >
        <HeartIcon
          size={focal ? theme.icon.action : theme.icon.small}
          filled={post.viewer.liked}
          color={post.viewer.liked ? feedTheme.colors.like : feedTheme.colors.secondary}
        />
        {!focal && post.metrics.likes > 0 ? (
          <Text style={[s.actionCount, post.viewer.liked && s.likeText]}>
            {formatCompactCount(post.metrics.likes)}
          </Text>
        ) : null}
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={post.viewer.bookmarked ? "Remove bookmark" : "Bookmark"}
        disabled={!canMutate || !onPressBookmark}
        onPress={onPressBookmark ? () => onPressBookmark(post) : undefined}
        style={({ pressed }) => [s.actionButton, pressed && canMutate && s.actionPressed, !canMutate && s.actionDim]}
      >
        <BookmarkIcon
          size={focal ? theme.icon.action : theme.icon.small}
          filled={post.viewer.bookmarked}
          color={post.viewer.bookmarked ? feedTheme.colors.blue : feedTheme.colors.secondary}
        />
      </Pressable>
    </View>
  );

  const metadata = (
    <View style={s.metadataRow}>
      <Text style={[s.metadataText, { color: authorityTone(post.authority, feedTheme.colors) }]}>{authority}</Text>
      {post.author.paused ? <Text style={s.metadataText}>Paused</Text> : null}
      {!focal && post.metrics.views > 0 ? (
        <Text style={s.metadataText}>{formatCompactCount(post.metrics.views)} {post.metrics.views === 1 ? "view" : "views"}</Text>
      ) : null}
    </View>
  );

  const linkedEntity = post.linkedEntity;
  const entityLink = linkedEntity && onPressLinkedEntity ? (
    <Pressable
      accessibilityRole="button"
      onPress={() => onPressLinkedEntity(linkedEntity)}
      style={({ pressed }) => [s.entityLink, pressed && s.actionPressed]}
    >
      <ShareLinkIcon size={theme.icon.small} color={feedTheme.colors.blue} />
      <Text style={s.entityLabel}>{linkedEntityLabel(linkedEntity)}</Text>
    </Pressable>
  ) : null;

  if (focal) {
    return (
      <View style={s.focalCell}>
        <View style={s.focalHeader}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open profile ${post.author.displayName}`}
            onPress={onPressProfile ? () => onPressProfile(post.author) : undefined}
            style={s.focalIdentity}
          >
            <FeedAvatar profile={post.author} size={theme.size.avatar} showStatus />
            <View style={s.focalNames}>
              <View style={s.nameRow}>
                <Text style={s.name} numberOfLines={2}>
                  {post.author.displayName}
                </Text>
                <BadgeIcon badge={post.author.badge} size={theme.icon.small} />
              </View>
              <Text style={s.handle} numberOfLines={1}>
                {profileByline(post.author)}
              </Text>
            </View>
          </Pressable>
          {onPressMore ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`More options for ${post.author.handle}`}
              onPress={() => onPressMore(post)}
              style={s.moreButton}
            >
              <MoreIcon size={theme.icon.action} color={feedTheme.colors.secondary} />
            </Pressable>
          ) : null}
        </View>

        {post.replyToHandle ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Replying to ${replyTo}`}
            onPress={onPressMention ? () => onPressMention(post.replyToHandle!) : undefined}
            style={s.replyingToButton}
          >
            <Text style={s.replyingTo}>
              Replying to <Text style={s.tokenLink}>{replyTo}</Text>
            </Text>
          </Pressable>
        ) : null}

        <BodyText body={post.body} focal onPressMention={onPressMention} onPressTag={onPressTag} />
        {metadata}
        {entityLink}
        {post.quotedPost ? (
          <QuotedTweet quote={post.quotedPost} nowMs={nowMs} onPress={onPressQuote} />
        ) : null}
        {post.decision ? (
          <FeedDecisionCard
            key={JSON.stringify([post.decision.decisionId, post.decision.revision])}
            decision={post.decision}
            role={role}
            disabled={!online || stale}
            answering={answering}
            onAnswer={onAnswerDecision ? (answer) => onAnswerDecision(post, answer) : undefined}
            onOpenDecisions={onOpenDecisions}
            onOpenSession={onOpenSession}
          />
        ) : null}

        <View style={s.focalMetaRow}>
          <Text style={s.focalTimestamp}>{formatDetailedTimestamp(post.createdAt)}</Text>
          <Text style={s.focalTimestamp}>
            {" · "}
            <Text style={s.statStrong}>{formatCompactCount(post.metrics.views) || "0"}</Text> Views
          </Text>
        </View>

        <View style={s.statsBar}>
          <StatItem count={post.metrics.reposts} label="Reposts" />
          <StatItem count={post.metrics.quotes} label="Quotes" />
          <StatItem count={post.metrics.likes} label="Likes" />
          <StatItem count={post.metrics.bookmarks} label="Bookmarks" />
        </View>

        {engagementBar}
      </View>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Post by ${post.author.displayName}, ${authority}: ${plainMentions(handles, post.body)}`}
      onPress={onPressPost ? () => onPressPost(post) : undefined}
      style={({ pressed }) => [s.cell, !connectBelow && s.cellDivider, pressed && onPressPost && s.rowPressed]}
    >
      {hasContext ? (
        <View style={s.contextRow}>
          <View style={s.contextGutter}>
            {connectAbove ? <View style={s.contextConnector} /> : null}
            {contextRepost ? (
              <RepostIcon size={theme.icon.inline} color={feedTheme.colors.secondary} />
            ) : contextFight ? (
              <FlameIcon size={theme.icon.inline} color={feedTheme.colors.fight} />
            ) : null}
          </View>
          <Text style={[s.contextText, contextFight && s.fightText]} numberOfLines={1}>
            {contextRepost
              ? `Reposted by ${profileTag(contextRepost)}`
              : contextFight
                ? post.metrics.replies > 0
                  ? `Heated debate · ${post.metrics.replies} ${post.metrics.replies === 1 ? "reply" : "replies"}`
                  : "Heated debate"
                : discoveryContext}
          </Text>
        </View>
      ) : null}

      <View style={s.mainRow}>
        <View style={s.gutter}>
          {connectAbove ? <View style={[s.connectorTop, hasContext && s.connectorTopCompact]} /> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open profile ${post.author.displayName}`}
            style={s.avatarButton}
            onPress={onPressProfile ? () => onPressProfile(post.author) : undefined}
          >
            <FeedAvatar profile={post.author} size={theme.size.avatar} showStatus />
          </Pressable>
          {connectBelow ? <View style={s.connectorBottom} /> : null}
        </View>

        <View style={[s.content, connectBelow && s.contentConnected]}>
          <View style={s.headerRow}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${post.author.displayName}, ${profileByline(post.author)}`}
              onPress={onPressProfile ? () => onPressProfile(post.author) : undefined}
              style={s.identityRow}
            >
              <View style={s.nameRow}>
                <Text style={s.name} numberOfLines={2}>
                  {post.author.displayName}
                </Text>
                <BadgeIcon badge={post.author.badge} size={theme.icon.small} />
              </View>
              <View style={s.bylineRow}>
                <Text style={s.handle} numberOfLines={1}>{profileByline(post.author)}</Text>
                {stamp ? <Text style={s.stamp}>· {stamp}</Text> : null}
              </View>
            </Pressable>
            {onPressMore ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`More options for ${post.author.handle}`}
                onPress={() => onPressMore(post)}
                style={s.moreButton}
              >
                <MoreIcon size={theme.icon.small} color={feedTheme.colors.secondary} />
              </Pressable>
            ) : null}
          </View>

          {post.replyToHandle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Replying to ${replyTo}`}
              onPress={onPressMention ? () => onPressMention(post.replyToHandle!) : undefined}
              style={s.replyingToButton}
            >
              <Text style={s.replyingTo}>
                Replying to <Text style={s.tokenLink}>{replyTo}</Text>
              </Text>
            </Pressable>
          ) : null}

          <BodyText body={post.body} focal={false} onPressMention={onPressMention} onPressTag={onPressTag} />
          {metadata}
          {entityLink}
          {post.quotedPost ? (
            <QuotedTweet
              quote={post.quotedPost}
              nowMs={nowMs}
              onPress={onPressQuote}
            />
          ) : null}
          {post.decision ? (
            <FeedDecisionCard
              key={JSON.stringify([post.decision.decisionId, post.decision.revision])}
              decision={post.decision}
              role={role}
              disabled={!online || stale}
              answering={answering}
              onAnswer={onAnswerDecision ? (answer) => onAnswerDecision(post, answer) : undefined}
              onOpenDecisions={onOpenDecisions}
              onOpenSession={onOpenSession}
            />
          ) : null}
          {engagementBar}
        </View>
      </View>
    </Pressable>
  );
});

function StatItem({ count, label }: { count: number; label: string }) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  return (
    <Text style={s.statLabel}>
      <Text style={s.statStrong}>{count > 0 ? formatCompactCount(count) : "0"}</Text> {label}
    </Text>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  cell: {
    backgroundColor: feedTheme.colors.canvas,
    paddingHorizontal: theme.space.inset,
    paddingTop: theme.space.iconInset,
    paddingBottom: theme.space.iconGap,
  },
  cellDivider: {
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  rowPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  contextRow: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: theme.space.tight,
    gap: theme.space.compact,
  },
  contextGutter: {
    width: theme.size.target,
    alignItems: "flex-end",
    paddingRight: theme.space.tight,
  },
  contextConnector: {
    position: "absolute",
    left: (theme.size.target - theme.space.micro) / 2,
    top: -theme.space.iconInset,
    bottom: -theme.space.tight,
    width: theme.space.micro,
    backgroundColor: feedTheme.colors.threadLine,
  },
  contextText: {
    flex: 1,
    ...theme.type.label,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  fightText: {
    color: feedTheme.colors.fight,
  },
  mainRow: {
    flexDirection: "row",
    gap: theme.space.compact,
  },
  gutter: {
    width: theme.size.target,
    alignItems: "center",
  },
  avatarButton: {
    width: theme.size.target,
    height: theme.size.target,
    alignItems: "center",
    justifyContent: "center",
  },
  connectorTop: {
    position: "absolute",
    top: -theme.space.iconInset,
    height: theme.space.iconInset,
    width: theme.space.micro,
    backgroundColor: feedTheme.colors.threadLine,
  },
  connectorTopCompact: {
    top: -theme.space.tight,
    height: theme.space.tight,
  },
  connectorBottom: {
    flex: 1,
    width: theme.space.micro,
    minHeight: theme.space.inset,
    marginTop: theme.space.tight,
    marginBottom: -theme.space.iconGap,
    backgroundColor: feedTheme.colors.threadLine,
  },
  content: {
    flex: 1,
    minWidth: theme.space.none,
    gap: theme.space.tight,
  },
  contentConnected: {
    paddingBottom: theme.space.compact,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: theme.space.iconGap,
  },
  identityRow: {
    flex: 1,
    minWidth: theme.space.none,
    minHeight: theme.size.target,
    justifyContent: "center",
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.tight,
  },
  name: {
    flexShrink: 1,
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  handle: {
    flexShrink: 2,
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  stamp: {
    flexShrink: 0,
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  bylineRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: theme.space.tight,
  },
  moreButton: {
    width: theme.size.target,
    height: theme.size.target,
    alignItems: "center",
    justifyContent: "center",
  },
  replyingToButton: {
    minHeight: theme.size.target,
    justifyContent: "center",
  },
  replyingTo: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  body: {
    ...theme.type.compact,
    color: feedTheme.colors.ink,
  },
  focalBody: {
    ...theme.type.body,
    color: feedTheme.colors.ink,
    marginTop: theme.space.tight,
  },
  tokenLink: {
    color: feedTheme.colors.blue,
  },
  metadataRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: theme.space.row,
    rowGap: theme.space.micro,
    marginTop: theme.space.micro,
  },
  metadataText: {
    ...theme.type.label,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
    flexShrink: 1,
  },
  entityLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.compact,
    minHeight: theme.size.target,
  },
  entityLabel: {
    flexShrink: 1,
    ...theme.type.compact,
    fontWeight: "600",
    color: feedTheme.colors.blue,
  },
  quoteBox: {
    marginTop: theme.space.iconGap,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.hairline,
    borderRadius: theme.radius.panel,
    padding: theme.space.row,
    gap: theme.space.tight,
    backgroundColor: feedTheme.colors.canvas,
  },
  quoteHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.tight,
    minWidth: theme.space.none,
  },
  quoteName: {
    flexShrink: 1,
    ...theme.type.compact,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  quoteMeta: {
    flexShrink: 2,
    ...theme.type.label,
    color: feedTheme.colors.secondary,
  },
  quoteAuthority: {
    marginTop: theme.space.iconGap,
    ...theme.type.caption,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  quoteBody: {
    ...theme.type.compact,
    color: feedTheme.colors.ink,
  },
  actionBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: theme.size.target,
  },
  focalActionBar: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    justifyContent: "space-around",
  },
  actionButton: {
    minHeight: theme.size.target,
    minWidth: theme.size.target,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: theme.space.tight,
  },
  actionPressed: {
    opacity: 0.65,
  },
  actionDim: {
    opacity: 0.55,
  },
  actionCount: {
    ...theme.type.label,
    color: feedTheme.colors.secondary,
    fontVariant: ["tabular-nums"],
  },
  repostText: {
    color: feedTheme.colors.repost,
  },
  likeText: {
    color: feedTheme.colors.like,
  },
  focalCell: {
    backgroundColor: feedTheme.colors.canvas,
    paddingHorizontal: theme.space.inset,
    paddingTop: theme.space.row,
    paddingBottom: theme.space.iconGap,
    gap: theme.space.compact,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  focalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.space.iconInset,
  },
  focalIdentity: {
    flex: 1,
    minHeight: theme.size.target,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.iconInset,
    minWidth: theme.space.none,
  },
  focalNames: {
    flex: 1,
    minWidth: theme.space.none,
  },
  focalMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    paddingTop: theme.space.tight,
    paddingBottom: theme.space.iconInset,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  focalTimestamp: {
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
  },
  statsBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.space.row,
    paddingVertical: theme.space.compact,
  },
  statLabel: {
    ...theme.type.compact,
    color: feedTheme.colors.secondary,
  },
  statStrong: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
    fontVariant: ["tabular-nums"],
  },
}));
