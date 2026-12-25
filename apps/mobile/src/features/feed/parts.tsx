import { createContext, useContext, useMemo, type ReactNode } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, type StyleProp, type TextStyle } from "react-native";
import { Modal } from "../../components/Modal";
import type { router as ExpoRouter } from "expo-router";
import {
  tokenizePostBody,
  type FeedAgentStatus,
  type FeedControlTarget,
  type FeedLinkedEntity,
  type FeedPostView,
  type FeedProfile,
} from "@infinite/attention/feed";
import { ApiError, type Me } from "../../api/client";
import { AgentFace } from "./AgentFace";
import { CloseIcon } from "./icons";
import { mentionLabel, profileControlName, type FeedHandleIndex } from "./names";
import { feedStyles, useFeedTheme, type FeedColors } from "./theme";

export type FeedSheetAction = {
  key: string;
  label: string;
  detail?: string;
  destructive?: boolean;
  disabled?: boolean;
  selected?: boolean;
  icon?: ReactNode;
  onPress: () => void;
};

export function statusDotColor(status: FeedAgentStatus, colors: FeedColors): string | null {
  if (status === "working") return colors.repost;
  if (status === "needs-you") return colors.gold;
  return null;
}

export function FeedAvatar({
  profile,
  size: sizeProp,
  borderWidth = 0,
  borderColor: borderColorProp,
  showStatus = false,
}: {
  profile: Pick<FeedProfile, "accentColor" | "avatarInitials" | "status"> & Partial<Pick<FeedProfile, "id" | "origin">>;
  size?: number;
  borderWidth?: number;
  borderColor?: string;
  showStatus?: boolean;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const size = sizeProp ?? feedTheme.avatarSize;
  const borderColor = borderColorProp ?? feedTheme.colors.canvas;
  const dot = showStatus ? statusDotColor(profile.status, feedTheme.colors) : null;
  const dotSize = Math.max(10, Math.round(size * 0.27));
  const fontSize = Math.max(10, Math.round(size * 0.36));
  const faceSeed = profile.origin === "owner" ? undefined : profile.id;
  return (
    <View style={{ width: size, height: size }}>
      <View
        style={[
          s.avatar,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: profile.accentColor || feedTheme.colors.blueFill,
            borderWidth,
            borderColor,
          },
        ]}
      >
        {faceSeed ? (
          <AgentFace seed={faceSeed} size={size - 2 * borderWidth} />
        ) : (
          <Text style={[s.avatarText, { fontSize }]}>{profile.avatarInitials.slice(0, 2)}</Text>
        )}
      </View>
      {dot ? (
        <View
          style={[
            s.statusDot,
            {
              width: dotSize,
              height: dotSize,
              borderRadius: dotSize / 2,
              backgroundColor: dot,
              right: -1,
              bottom: -1,
            },
          ]}
        />
      ) : null}
    </View>
  );
}

export function linkedEntityLabel(entity: FeedLinkedEntity): string {
  const base =
    entity.kind === "team"
      ? "Team"
      : entity.kind === "goal"
        ? "Goal"
        : entity.kind === "mission"
          ? "Mission"
          : entity.kind === "session"
            ? "Session"
            : "Project";
  return entity.label ? `${base}: ${entity.label}` : `Open ${base.toLowerCase()}`;
}

export function openLinkedEntity(router: typeof ExpoRouter, entity: FeedLinkedEntity, machine: string) {
  switch (entity.kind) {
    case "team":
      router.push({ pathname: "/team/[id]", params: { id: entity.id, machine } });
      return;
    case "goal":
      router.push({ pathname: "/goal/[id]", params: { id: entity.id, machine } });
      return;
    case "mission":
      router.push({ pathname: "/mission/[id]", params: { id: entity.id, machine } });
      return;
    case "session":
      router.push({ pathname: "/session/[id]", params: { id: entity.id, machine } });
      return;
    case "project":
      router.push({ pathname: "/projects/[id]", params: { id: entity.id, machine } });
      return;
  }
}

export function formatFeedError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 403 && error.code === "remote-endpoint-denied") {
      return "This action is unavailable over remote access.";
    }
    return error.message || fallback;
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

const STALE_ACTION_CODES = new Set([
  "stale-revision",
  "stale-team-revision",
  "stale-goal-revision",
  "stale-mission-revision",
  "stale-target",
  "stale-decision",
  "stale-opportunity",
  "stale-space",
]);

export function isStaleFeedAction(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && STALE_ACTION_CODES.has(error.code ?? "");
}

const DEFINITIVE_409_CODES = new Set([
  ...STALE_ACTION_CODES,
  "conflict",
  "already-resolved",
  "already-answered",
  "control-busy",
  "control-lost",
  "invalid-state",
  "duplicate",
  "closed",
  "rejected",
  "space-unavailable",
  "space-questions-closed",
  "request-id-conflict",
  "halted",
]);

export function isUncertainError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (error.status === 0 || error.status >= 500) return true;
  if (error.status === 409) {
    if (error.code === "answer-unconfirmed" || error.code === "uncertain-delivery") return true;
    return !error.code || !DEFINITIVE_409_CODES.has(error.code);
  }
  return false;
}

export function canSteerTarget(role: Me["role"] | undefined, target?: FeedControlTarget): boolean {
  if (!target || !role || role === "viewer") return false;
  if (target.kind === "mission") return role === "owner";
  return role === "owner" || role === "controller";
}

export function confirmProfilePauseResume(
  profile: FeedProfile,
  action: "pause" | "resume",
  onConfirm: () => void,
) {
  const verb = action === "pause" ? "Pause" : "Resume";
  const target = profile.controlTarget;
  const message = target
    ? `${verb} the linked ${target.kind}${target.label ? ` (${target.label})` : ""}?`
    : profile.linkedEntity?.kind === "session"
      ? `This ${action === "pause" ? "pauses" : "resumes"} Feed activity only. The underlying session keeps running.`
      : `This ${action === "pause" ? "pauses" : "resumes"} Feed activity only.`;
  Alert.alert(`${verb} ${profileControlName(profile)}?`, message, [
    { text: "Cancel", style: "cancel" },
    {
      text: verb,
      style: action === "pause" ? "destructive" : "default",
      onPress: onConfirm,
    },
  ]);
}

export function ReceiptBanner({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  const s = styles(useFeedTheme());
  if (!text) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Dismiss receipt: ${text}`}
      onPress={onDismiss}
      style={s.receiptBanner}
    >
      <Text style={s.receiptText} numberOfLines={2}>
        {text}
      </Text>
    </Pressable>
  );
}

export function patchPostProfile(post: FeedPostView, next: FeedProfile): FeedPostView {
  let changed = false;
  let author = post.author;
  let repostedBy = post.repostedBy;
  let quotedPost = post.quotedPost;
  let threadReplyPreviews = post.threadReplyPreviews;
  if (author.id === next.id) {
    author = next;
    changed = true;
  }
  if (repostedBy && repostedBy.id === next.id) {
    repostedBy = next;
    changed = true;
  }
  if (quotedPost && quotedPost.author.id === next.id) {
    quotedPost = { ...quotedPost, author: next };
    changed = true;
  }
  if (threadReplyPreviews?.some((item) => item.author.id === next.id)) {
    threadReplyPreviews = threadReplyPreviews.map((item) =>
      item.author.id === next.id ? { ...item, author: next } : item,
    );
    changed = true;
  }
  return changed ? { ...post, author, repostedBy, quotedPost, threadReplyPreviews } : post;
}

export function collectProfilesFromPosts(
  posts: readonly FeedPostView[],
  seed: readonly FeedProfile[] = [],
): FeedProfile[] {
  const map = new Map<string, FeedProfile>();
  for (const profile of seed) map.set(profile.id, profile);
  for (const post of posts) {
    map.set(post.author.id, post.author);
    if (post.repostedBy) map.set(post.repostedBy.id, post.repostedBy);
    if (post.quotedPost) map.set(post.quotedPost.author.id, post.quotedPost.author);
    if (post.threadReplyPreviews) {
      for (const reply of post.threadReplyPreviews) map.set(reply.author.id, reply.author);
    }
  }
  return [...map.values()].sort((a, b) => {
    const rank = (tier: FeedProfile["tier"]) => (tier === "top" ? 0 : tier === "owner" ? 1 : 2);
    const diff = rank(a.tier) - rank(b.tier);
    if (diff !== 0) return diff;
    return b.heatScore - a.heatScore;
  });
}

export function UnsupportedFeedView({ onRetry }: { onRetry?: () => void }) {
  const s = styles(useFeedTheme());
  return (
    <View style={s.unsupported}>
      <Text style={s.unsupportedTitle}>Feed is not supported on this host yet.</Text>
      <Text style={s.unsupportedDetail}>
        Update the host to enable Feed.
      </Text>
      {onRetry ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Check host support again"
          onPress={onRetry}
          style={({ pressed }) => [s.retryButton, pressed && s.pressedOpacity]}
        >
          <Text style={s.retryText}>Check again</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function ActionSheetModal({
  visible,
  title,
  actions,
  selectedIcon,
  footerAction,
  onClose,
  onDismiss,
}: {
  visible: boolean;
  title?: string;
  actions: FeedSheetAction[];
  selectedIcon?: ReactNode;
  footerAction?: Pick<FeedSheetAction, "label" | "icon" | "onPress">;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} onDismiss={onDismiss}>
      <View style={s.sheetBackdrop}>
        <Pressable style={s.sheetDismiss} accessible={false} onPress={onClose} />
        <ScrollView style={s.sheetCard} contentContainerStyle={s.sheetContent} bounces={false}>
          <View style={s.sheetHandle} />
          {title ? (
            <View style={s.sheetTitleRow}>
              <Text style={s.sheetTitle} numberOfLines={2}>
                {title}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close menu"
                onPress={onClose}
                style={s.sheetCloseButton}
              >
                <CloseIcon size={18} color={feedTheme.colors.secondary} />
              </Pressable>
            </View>
          ) : null}
          {actions.map((action) => (
            <Pressable
              key={action.key}
              accessibilityRole="button"
              accessibilityLabel={action.label}
              accessibilityState={{ selected: action.selected, disabled: action.disabled }}
              disabled={action.disabled}
              onPress={() => {
                onClose();
                action.onPress();
              }}
              style={({ pressed }) => [
                s.sheetRow,
                pressed && !action.disabled && s.sheetRowPressed,
                action.disabled && s.disabled,
              ]}
            >
              {action.icon ? <View style={s.sheetIcon}>{action.icon}</View> : null}
              <View style={s.sheetRowText}>
                <Text style={[s.sheetLabel, action.destructive && s.destructive]}>{action.label}</Text>
                {action.detail ? <Text style={s.sheetDetail}>{action.detail}</Text> : null}
              </View>
              {action.selected ? selectedIcon : null}
            </Pressable>
          ))}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={footerAction?.label ?? "Cancel"}
            onPress={() => { footerAction?.onPress(); onClose(); }}
            style={({ pressed }) => [footerAction ? s.settingsRow : s.cancelButton, pressed && s.sheetRowPressed]}
          >
            {footerAction?.icon}
            <Text style={s.cancelText}>{footerAction?.label ?? "Cancel"}</Text>
          </Pressable>
        </ScrollView>
      </View>
    </Modal>
  );
}

const NO_HANDLES: FeedHandleIndex = new Map();

export const FeedHandles = createContext<FeedHandleIndex>(NO_HANDLES);

export function useFeedHandles(): FeedHandleIndex {
  return useContext(FeedHandles);
}

export function MentionText({
  body,
  style,
  numberOfLines,
}: {
  body: string;
  style?: StyleProp<TextStyle>;
  numberOfLines?: number;
}) {
  const s = styles(useFeedTheme());
  const handles = useFeedHandles();
  const tokens = useMemo(() => tokenizePostBody(body), [body]);
  return (
    <Text style={style} numberOfLines={numberOfLines}>
      {tokens.map((token, index) =>
        token.kind === "mention" ? (
          <Text key={index} style={s.mention}>
            {mentionLabel(handles, token.text.slice(1))}
          </Text>
        ) : (
          token.text
        ),
      )}
    </Text>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  mention: {
    color: feedTheme.colors.blue,
  },
  avatar: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  avatarText: {
    color: feedTheme.colors.onAccent,
    fontWeight: "700",
    letterSpacing: 0.2,
  },
  statusDot: {
    position: "absolute",
    borderWidth: 2,
    borderColor: feedTheme.colors.canvas,
  },
  unsupported: {
    flex: 1,
    backgroundColor: feedTheme.colors.canvas,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 32,
    gap: 10,
  },
  unsupportedTitle: {
    fontSize: 18,
    lineHeight: 24,
    fontWeight: "700",
    color: feedTheme.colors.ink,
    textAlign: "center",
  },
  unsupportedDetail: {
    fontSize: 14,
    lineHeight: 20,
    color: feedTheme.colors.secondary,
    textAlign: "center",
  },
  retryButton: {
    marginTop: 8,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.buttonOutline,
  },
  retryText: {
    fontSize: 14,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  pressedOpacity: {
    opacity: 0.75,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: feedTheme.colors.scrim,
    justifyContent: "flex-end",
  },
  sheetDismiss: {
    flex: 1,
  },
  sheetCard: {
    flexGrow: 0,
    maxHeight: "90%",
    backgroundColor: feedTheme.colors.surface,
    borderTopLeftRadius: feedTheme.radius.sheet,
    borderTopRightRadius: feedTheme.radius.sheet,
    borderTopWidth: feedTheme.hairline,
    borderColor: feedTheme.colors.hairline,
  },
  sheetContent: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 28,
    gap: 4,
  },
  sheetHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: feedTheme.colors.buttonOutline,
    alignSelf: "center",
    marginBottom: 8,
  },
  sheetTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 6,
    gap: 12,
  },
  sheetTitle: {
    flex: 1,
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  sheetCloseButton: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetRow: {
    minHeight: 50,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderRadius: feedTheme.radius.card,
  },
  sheetRowPressed: {
    backgroundColor: feedTheme.colors.rowPressed,
  },
  sheetIcon: {
    width: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetRowText: {
    flex: 1,
    gap: 2,
  },
  sheetLabel: {
    fontSize: 16,
    lineHeight: 21,
    fontWeight: "600",
    color: feedTheme.colors.ink,
  },
  sheetDetail: {
    fontSize: 13,
    lineHeight: 18,
    color: feedTheme.colors.secondary,
  },
  destructive: {
    color: feedTheme.colors.fight,
  },
  disabled: {
    opacity: 0.45,
  },
  settingsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 8,
    minHeight: 52,
    borderTopColor: feedTheme.colors.hairline,
    borderTopWidth: feedTheme.hairline,
  },
  cancelButton: {
    marginTop: 8,
    minHeight: 48,
    borderRadius: feedTheme.radius.pill,
    borderWidth: 1,
    borderColor: feedTheme.colors.buttonOutline,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelText: {
    fontSize: 15,
    fontWeight: "700",
    color: feedTheme.colors.ink,
  },
  receiptBanner: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: feedTheme.colors.surface,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  receiptText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
    color: feedTheme.colors.repost,
    textAlign: "center",
  },
}));

export {
  profileControlName,
  buildHandleIndex,
  mentionLabel,
  plainMentions,
  profileByline,
  profileTag,
  type FeedHandleEntry,
  type FeedHandleIndex,
} from "./names";
