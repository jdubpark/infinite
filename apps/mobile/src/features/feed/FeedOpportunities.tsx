import { theme } from "../../theme";
import { useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from "react-native";
import {
  authorityLabel,
  formatDetailedTimestamp,
  type FeedCreatePostRequest,
  type FeedOpportunity,
  type FeedOpportunityActionRequest,
} from "@infinite/attention/feed";
import type { Connection, Me } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { teamReady } from "../teams/model";
import { getFeedOpportunities, isFeedUnsupported, runFeedOpportunityAction } from "./api";
import { FeedComposeModal, type OpportunityDraft } from "./FeedComposeModal";
import { formatFeedError, isUncertainError } from "./parts";
import { feedStyles, useFeedTheme } from "./theme";
import type { useFeedTimeline } from "./useFeed";
import { useFeedRequestIds } from "./useFeedShared";

type Action = FeedOpportunityActionRequest["action"];
type Tone = "accent" | "quiet" | "outline";
const kinds = { improvement: "Improvement", feature: "Feature", question: "Question" };
const draftHint = "Opens a draft. Nothing is sent until you confirm.";

function launchBlocked(me: Me | null, item: FeedOpportunity, mode: OpportunityDraft["mode"]) {
  if (mode === "broadcast") return;
  if (!teamReady(me?.projects?.find(project => project.id === item.projectId))) {
    return "This project needs team checks before work can start.";
  }
  if (mode === "team" && !me?.teams?.enabled) return "Teams are unavailable on this machine.";
  if (mode === "goal" && !me?.goals?.enabled) return "Goals are unavailable on this machine.";
}

export function FeedOpportunities({ connection, feed, onOpenPost, onReceipt }: {
  connection: Connection;
  feed: ReturnType<typeof useFeedTimeline>;
  onOpenPost: (id: string) => void;
  onReceipt: (text: string) => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const poll = usePoll(async () => {
    try {
      const data = await getFeedOpportunities(connection);
      return Array.isArray(data?.suggested) && Array.isArray(data.later) ? data : null;
    } catch (error) {
      if (isFeedUnsupported(error)) return null;
      throw error;
    }
  }, 30_000, [connection]);
  const requests = useFeedRequestIds(connection);
  const changing = useRef(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const [draft, setDraft] = useState<OpportunityDraft>();
  const [retry, setRetry] = useState<Omit<FeedCreatePostRequest, "requestId">>();
  const items = poll.data ? [...poll.data.suggested, ...poll.data.later] : [];
  const owner = feed.role === "owner";
  const online = feed.online && !feed.stale && feed.meCurrent && poll.online && !poll.stale;
  const canAct = owner && online && !!poll.data && !busy && !poll.refreshing;
  const unavailable = poll.online && !poll.data;

  const refresh = () => {
    setError("");
    void poll.refresh();
    void feed.refresh();
  };

  const act = async (id: string, action: Action) => {
    if (!canAct || changing.current) return;
    changing.current = true;
    setBusy(id);
    setError("");
    const key = JSON.stringify(["opportunity", id, action]);
    const requestId = requests.acquire(key);
    try {
      const result = await runFeedOpportunityAction(connection, id, { action, requestId });
      requests.release(key, requestId);
      onReceipt(result.receipt.detail);
    } catch (err) {
      requests.settleError(key, requestId, err);
      setError(isUncertainError(err)
        ? "The host did not confirm the change. Check the list before trying again."
        : formatFeedError(err, "Could not update the suggestion."));
    } finally {
      await poll.refresh();
      changing.current = false;
      setBusy(undefined);
    }
  };

  const currentDraft = draft && items.some(item => item.id === draft.item.id);
  const blocked = draft && (!owner ? "Only the owner can post this suggestion."
    : unavailable ? "Opportunities are unavailable on this machine."
    : !retry && !currentDraft ? "This suggestion changed. Close the draft and check the list."
    : launchBlocked(feed.me, draft.item, draft.mode));

  const notice = unavailable ? "Opportunities are unavailable on this machine."
    : !online && !poll.loading
      ? items.length ? "Offline. Showing the last suggestions." : "Could not load opportunities."
      : error;

  return (
    <View style={s.fill}>
      {notice ? (
        <View style={s.notice}>
          <Text style={s.noticeText} accessibilityRole="alert">{notice}</Text>
          <ActionButton label="Retry" onPress={refresh} disabled={poll.refreshing} />
        </View>
      ) : null}
      <FlatList
        data={items}
        keyExtractor={item => item.id}
        contentContainerStyle={s.list}
        refreshControl={
          <RefreshControl
            refreshing={poll.refreshing}
            onRefresh={refresh}
            tintColor={feedTheme.colors.blue}
            colors={[feedTheme.colors.blue]}
          />
        }
        ListEmptyComponent={
          <View style={s.empty}>
            {poll.loading ? <ActivityIndicator color={feedTheme.colors.blue} /> : !notice ? (
              <>
                <Text style={s.emptyTitle}>No opportunities yet</Text>
              </>
            ) : null}
          </View>
        }
        renderItem={({ item, index }) => (
          <>
            {index === poll.data?.suggested.length ? (
              <Text accessibilityRole="header" style={s.section}>Saved for later</Text>
            ) : null}
            <OpportunityRow
              item={item}
              later={index >= (poll.data?.suggested.length ?? 0)}
              me={feed.me}
              canAct={canAct}
              busy={busy === item.id}
              onOpenPost={onOpenPost}
              onDraft={setDraft}
              onAction={action => void act(item.id, action)}
            />
          </>
        )}
      />
      {draft ? (
        <FeedComposeModal
          visible
          ownerProfile={feed.ownerProfile}
          profiles={feed.knownProfiles}
          projects={feed.projects}
          role={feed.role}
          online={online}
          opportunity={{ ...draft, blocked, retryBody: retry?.body, refreshing: poll.refreshing }}
          onClose={() => {
            setRetry(undefined);
            setDraft(undefined);
          }}
          onSubmit={async payload => {
            if (!canAct || blocked) throw new Error(blocked ?? "Refresh before posting.");
            const request = retry ?? payload;
            try {
              const { receipt } = await feed.createPost(request);
              setError("");
              onReceipt(receipt.kind === "launched"
                ? `${receipt.targetKind === "team" ? "Team" : "Goal"} started in ${draft.item.projectName}. ${receipt.detail}`
                : receipt.detail);
            } catch (err) {
              setRetry(isUncertainError(err) ? request : undefined);
              throw err;
            } finally {
              void poll.refresh();
            }
          }}
        />
      ) : null}
    </View>
  );
}

function OpportunityRow({ item, later, me, canAct, busy, onOpenPost, onDraft, onAction }: {
  item: FeedOpportunity;
  later: boolean;
  me: Me | null;
  canAct: boolean;
  busy: boolean;
  onOpenPost: (id: string) => void;
  onDraft: (draft: OpportunityDraft) => void;
  onAction: (action: Action) => void;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const [expanded, setExpanded] = useState(false);
  const owner = me?.role === "owner";
  const teamBlock = launchBlocked(me, item, "team");
  const goalBlock = launchBlocked(me, item, "goal");
  const { source } = item;
  const authority = source.authority === "evaluator-assessment" ? "Evaluator assessment" : authorityLabel(source.authority);
  return (
    <View style={s.row}>
      <Text style={s.meta}>
        <Text style={s.kind}>{kinds[item.kind]}</Text> · {item.projectName}
      </Text>
      <Text style={s.question}>{item.question}</Text>
      <View style={s.field}>
        <Text style={s.caption}>Possible benefit</Text>
        <Text style={s.body}>{item.benefit}</Text>
      </View>
      <View style={s.triage}>
        <ActionButton
          label={expanded ? "Show less" : "Explore"}
          expanded={expanded}
          onPress={() => setExpanded(!expanded)}
        />
        {owner ? (
          <View style={s.triageEnd}>
            <View style={s.busySlot}>
              {busy ? <ActivityIndicator size="small" color={feedTheme.colors.blue} /> : null}
            </View>
            <ActionButton
              label={later ? "Restore" : "Later"}
              tone="quiet"
              disabled={!canAct}
              onPress={() => onAction(later ? "restore" : "later")}
            />
            <ActionButton label="Dismiss" tone="quiet" disabled={!canAct} onPress={() => onAction("dismiss")} />
          </View>
        ) : null}
      </View>
      {expanded ? (
        <View style={s.detail}>
          <View style={s.field}>
            <Text style={s.caption}>Next step</Text>
            <Text style={s.body}>{item.nextStep}</Text>
          </View>
          <View style={s.source}>
            <Text style={s.caption}>Source</Text>
            <Text style={s.meta}>{authority} · {formatDetailedTimestamp(source.createdAt)}</Text>
            <Text style={s.sourceBody} numberOfLines={8}>{source.body}</Text>
            <ActionButton label="Open source post" link onPress={() => onOpenPost(source.postId)} />
          </View>
          {owner ? (
            <View style={s.field}>
              <Text style={s.meta}>Review a draft before posting or starting work.</Text>
              <View style={s.drafts}>
                <ActionButton
                  label="Discuss"
                  tone="outline"
                  hint={draftHint}
                  disabled={!canAct}
                  onPress={() => onDraft({ item, mode: "broadcast" })}
                />
                <ActionButton
                  label="Prototype"
                  tone="outline"
                  hint={draftHint}
                  disabled={!canAct || !!teamBlock}
                  onPress={() => onDraft({ item, mode: "team" })}
                />
                <ActionButton
                  label="Create goal"
                  tone="outline"
                  hint={draftHint}
                  disabled={!canAct || !!goalBlock}
                  onPress={() => onDraft({ item, mode: "goal" })}
                />
              </View>
              {teamBlock ? <Text style={s.meta}>{teamBlock}</Text> : null}
              {goalBlock && goalBlock !== teamBlock ? <Text style={s.meta}>{goalBlock}</Text> : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ActionButton({ label, onPress, disabled = false, tone = "accent", expanded, link, hint }: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: Tone;
  expanded?: boolean;
  link?: boolean;
  hint?: string;
}) {
  const s = styles(useFeedTheme());
  const outline = tone === "outline";
  return (
    <Pressable
      accessibilityRole={link ? "link" : "button"}
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ disabled, expanded }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        outline ? s.outline : s.button,
        pressed && (outline ? s.outlinePressed : s.pressed),
        disabled && s.disabled,
      ]}
    >
      <Text style={[s.label, tone === "quiet" && s.quietLabel, outline && s.outlineLabel]}>{label}</Text>
    </Pressable>
  );
}

const styles = feedStyles((feedTheme) => StyleSheet.create({
  fill: { flex: 1 },
  list: { flexGrow: 1, paddingBottom: theme.size.bar + theme.space.wide },
  empty: { flex: 1, justifyContent: "center", paddingHorizontal: theme.space.block, paddingVertical: theme.space.roomy, gap: theme.space.iconGap },
  emptyTitle: { ...theme.type.body, fontWeight: "700", color: feedTheme.colors.ink, textAlign: "center" },
  notice: {
    paddingHorizontal: theme.space.inset,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space.inset,
    backgroundColor: feedTheme.colors.surface,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  noticeText: { ...theme.type.label, color: feedTheme.colors.amber, flex: 1, paddingVertical: theme.space.iconInset },
  section: { ...theme.type.compact, fontWeight: "700", color: feedTheme.colors.ink, marginHorizontal: theme.space.inset, marginTop: theme.space.section },
  row: {
    paddingTop: theme.space.inset,
    paddingBottom: theme.space.tight,
    paddingHorizontal: theme.space.inset,
    gap: theme.space.compact,
    borderBottomWidth: feedTheme.hairline,
    borderBottomColor: feedTheme.colors.hairline,
  },
  meta: { ...theme.type.label, color: feedTheme.colors.secondary },
  kind: { fontWeight: "600", color: feedTheme.colors.ink },
  question: { ...theme.type.body, fontWeight: "700", color: feedTheme.colors.ink },
  field: { gap: theme.space.micro },
  caption: { ...theme.type.caption, fontWeight: "600", color: feedTheme.colors.secondary },
  body: { ...theme.type.compact, color: feedTheme.colors.ink },
  triage: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    columnGap: theme.space.group,
  },
  triageEnd: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: theme.space.group },
  busySlot: { width: theme.size.badge, height: theme.size.badge, alignItems: "center", justifyContent: "center" },
  detail: { gap: theme.space.row, paddingBottom: theme.space.row },
  source: {
    paddingHorizontal: theme.space.row,
    paddingTop: theme.space.row,
    gap: theme.space.micro,
    backgroundColor: feedTheme.colors.surface,
    borderRadius: theme.radius.panel,
  },
  sourceBody: { ...theme.type.compact, color: feedTheme.colors.ink, marginTop: theme.space.tight },
  drafts: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.compact, marginTop: theme.space.compact, marginBottom: theme.space.micro },
  button: { minHeight: theme.size.target, minWidth: theme.size.target, maxWidth: "100%", alignSelf: "flex-start", justifyContent: "center" },
  outline: {
    flexGrow: 1,
    minHeight: theme.size.target,
    minWidth: theme.size.target,
    maxWidth: "100%",
    paddingHorizontal: theme.space.row,
    paddingVertical: theme.space.iconInset,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.radius.capsule,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.buttonOutline,
    backgroundColor: feedTheme.colors.canvas,
  },
  label: { ...theme.type.compact, fontWeight: "700", color: feedTheme.colors.blue },
  quietLabel: { fontWeight: "600", color: feedTheme.colors.secondary },
  outlineLabel: { color: feedTheme.colors.ink },
  pressed: { opacity: 0.6 },
  outlinePressed: { backgroundColor: feedTheme.colors.pillPressed },
  disabled: { opacity: 0.45 },
}));
