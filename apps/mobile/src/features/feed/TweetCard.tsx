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
        <FeedAvatar profile={quote.author} size={18} />
        <Text style={s.quoteName} numberOfLines={1}>
          {quote.author.displayName}
        </Text>
        <BadgeIcon badge={quote.author.badge} size={13} />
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
        <ReplyIcon size={focal ? 20 : 17} color={feedTheme.colors.secondary} />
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
          size={focal ? 20 : 18}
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
          size={focal ? 20 : 17}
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
          size={focal ? 20 : 18}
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
      <ShareLinkIcon size={16} color={feedTheme.colors.blue} />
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
            <FeedAvatar profile={post.author} size={42} showStatus />
            <View style={s.focalNames}>
              <View style={s.nameRow}>
                <Text style={s.name} numberOfLines={2}>
                  {post.author.displayName}
                </Text>
                <BadgeIcon badge={post.author.badge} size={15} />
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
              <MoreIcon size={18} color={feedTheme.colors.secondary} />
            </Pressable>
          ) : null}
        </View>

        {post.replyToHandle ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Replying to ${replyTo}`}
            onPress={onPressMention ? () => onPressMention(post.replyToHandle!) : undefined}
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
              <RepostIcon size={13} color={feedTheme.colors.secondary} />
            ) : contextFight ? (
              <FlameIcon size={13} color={feedTheme.colors.fight} />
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
            <FeedAvatar profile={post.author} size={40} showStatus />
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
                <BadgeIcon badge={post.author.badge} size={14} />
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
                <MoreIcon size={16} color={feedTheme.colors.secondary} />
              </Pressable>
            ) : null}
          </View>

          {post.replyToHandle ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Replying to ${replyTo}`}
              onPress={onPressMention ? () => onPressMention(post.replyToHandle!) : undefined}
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
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 6,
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
    marginBottom: 4,
    gap: 8,
  },
  contextGutter: {
    width: 48,
    alignItems: "flex-end",
    paddingRight: 4,
  },
  contextConnector: {
    position: "absolute",
    left: 23,
    top: -10,
    bottom: -4,
    width: 2,
    backgroundColor: feedTheme.colors.threadLine,
  },
  contextText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 17,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  fightText: {
    color: feedTheme.colors.fight,
  },
  mainRow: {
    flexDirection: "row",
    gap: 8,
  },
  gutter: {
    width: 48,
    alignItems: "center",
  },
  avatarButton: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  connectorTop: {
    position: "absolute",
    top: -10,
    height: 10,
    width: 2,
    backgroundColor: feedTheme.colors.threadLine,
  },
  connectorTopCompact: {
    top: -4,
    height: 4,
  },
  connectorBottom: {
    flex: 1,
    width: 2,
    minHeight: 14,
    marginTop: 4,
    marginBottom: -6,
    backgroundColor: feedTheme.colors.threadLine,
  },
  content: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  contentConnected: {
    paddingBottom: 8,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 6,
  },
  identityRow: {
    flex: 1,
    minWidth: 0,
    minHeight: 48,
    justifyContent: "center",
  },
  nameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  name: {
    flexShrink: 1,
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  handle: {
    flexShrink: 2,
    fontSize: 13,
    lineHeight: 18,
    color: feedTheme.colors.secondary,
  },
  stamp: {
    flexShrink: 0,
    fontSize: 13,
    lineHeight: 19,
    color: feedTheme.colors.secondary,
  },
  bylineRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: 4,
  },
  moreButton: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  replyingTo: {
    fontSize: 13,
    lineHeight: 18,
    color: feedTheme.colors.secondary,
  },
  body: {
    ...feedTheme.type.body,
    fontSize: 16,
    lineHeight: 23,
    color: feedTheme.colors.ink,
  },
  focalBody: {
    ...feedTheme.type.focalBody,
    fontSize: 16,
    color: feedTheme.colors.ink,
    marginTop: 4,
  },
  tokenLink: {
    color: feedTheme.colors.blue,
  },
  metadataRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: 12,
    rowGap: 2,
    marginTop: 3,
  },
  metadataText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
    flexShrink: 1,
  },
  entityLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 48,
  },
  entityLabel: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "600",
    color: feedTheme.colors.blue,
  },
  quoteBox: {
    marginTop: 6,
    borderWidth: 1,
    borderColor: feedTheme.colors.hairline,
    borderRadius: feedTheme.radius.card,
    padding: 12,
    gap: 4,
    backgroundColor: feedTheme.colors.canvas,
  },
  quoteHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minWidth: 0,
  },
  quoteName: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  quoteMeta: {
    flexShrink: 2,
    fontSize: 13,
    color: feedTheme.colors.secondary,
  },
  quoteAuthority: {
    marginTop: 6,
    fontSize: 12,
    fontWeight: "600",
    color: feedTheme.colors.secondary,
  },
  quoteBody: {
    fontSize: 15,
    lineHeight: 21,
    color: feedTheme.colors.ink,
  },
  actionBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    minHeight: 48,
  },
  focalActionBar: {
    borderTopWidth: feedTheme.hairline,
    borderTopColor: feedTheme.colors.hairline,
    justifyContent: "space-around",
  },
  actionButton: {
    minHeight: 48,
    minWidth: 48,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  actionPressed: {
    opacity: 0.65,
  },
  actionDim: {
    opacity: 0.55,
  },
  actionCount: {
    fontSize: 13,
    lineHeight: 18,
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
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 6,
    gap: 8,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  focalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  focalIdentity: {
    flex: 1,
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minWidth: 0,
  },
  focalNames: {
    flex: 1,
    minWidth: 0,
  },
  focalMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    paddingTop: 4,
    paddingBottom: 10,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  focalTimestamp: {
    fontSize: 14,
    lineHeight: 19,
    color: feedTheme.colors.secondary,
  },
  statsBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 14,
    paddingVertical: 8,
  },
  statLabel: {
    fontSize: 14,
    color: feedTheme.colors.secondary,
  },
  statStrong: {
    fontWeight: "700",
    color: feedTheme.colors.ink,
    fontVariant: ["tabular-nums"],
  },
}));
