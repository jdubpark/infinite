import { theme } from "../../theme";
import { useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  FEED_SPACE_QUESTIONS,
  FEED_SPACE_TOPIC_LIMIT,
  FEED_SPACE_TURNS,
  type FeedSpace,
  type FeedSpaceRequest,
  type FeedSpacesResponse,
} from "@infinite/attention/feed";
import type { Connection } from "../../api/client";
import { FeedAvatar, formatFeedError, isUncertainError } from "./parts";
import { feedStyles, useFeedTheme } from "./theme";
import type { useFeedTimeline } from "./useFeed";
import { useFeedRequestIds } from "./useFeedShared";
import { useFeedSpaces } from "./useFeedSpaces";
import { useSpaceSpeech } from "./useSpaceSpeech";

type SpaceAction =
  | Omit<Extract<FeedSpaceRequest, { action: "start" }>, "requestId">
  | Omit<Extract<FeedSpaceRequest, { action: "ask" }>, "requestId">
  | Omit<Extract<FeedSpaceRequest, { action: "end" }>, "requestId">;

function subscribeAppState(notify: () => void) {
  const subscription = AppState.addEventListener("change", notify);
  return () => subscription.remove();
}

function appActive() {
  return AppState.currentState === "active";
}

export function FeedSpaces({ connection, feed, focused }: {
  connection: Connection;
  feed: ReturnType<typeof useFeedTimeline>;
  focused: boolean;
}) {
  const feedTheme = useFeedTheme();
  const s = styles(feedTheme);
  const foreground = useSyncExternalStore(subscribeAppState, appActive);
  const active = focused && foreground;
  const rooms = useFeedSpaces(connection, active);
  const requests = useFeedRequestIds(connection);
  const [topic, setTopic] = useState("");
  const [draft, setDraft] = useState<{ spaceId: string; body: string; open: boolean } | null>(null);
  const [listeningId, setListeningId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const { response, fresh, status, busy } = rooms;
  const space = response?.space ?? null;
  const live = space !== null && space.endReason === null;
  const connected = fresh && feed.online && !feed.stale;
  const owner = feed.role === "owner";
  const canAct = owner && feed.meCurrent && connected && !busy;
  const listening = connected && live && listeningId === space.id;
  const speech = useSpaceSpeech(connected ? space : null, listening);

  if (listeningId !== null && !listening) setListeningId(null);
  const question = draft && draft.spaceId === space?.id ? draft.body : "";
  const questionOpen = draft?.spaceId === space?.id && draft?.open;

  const refresh = () => {
    setError("");
    rooms.refresh();
    void feed.refresh();
  };

  const submit = async (action: SpaceAction) => {
    if (!canAct) return;
    setError("");
    if (action.action === "end") setListeningId(null);
    const key = JSON.stringify(["space", action]);
    const requestId = requests.acquire(key);
    try {
      const result = await rooms.submit({ ...action, requestId });
      if (!result) return;
      requests.release(key, requestId);
      if (action.action === "start") {
        setTopic("");
        if (result.space?.endReason === null) setListeningId(result.space.id);
      } else if (action.action === "ask") {
        setDraft(null);
      }
    } catch (err) {
      requests.settleError(key, requestId, err);
      setError(isUncertainError(err)
        ? "The host did not confirm the action. Check the Space before trying again."
        : formatFeedError(err, "Could not update the Space."));
    }
  };

  const notice = status === "unsupported" ? "Spaces are unavailable on this host."
    : !connected && status !== "loading" ? response ? "Connection lost. Showing the last loaded discussion." : "Could not load Spaces."
    : "";
  const questions = space?.events.filter(event => event.kind === "question").length ?? 0;
  const turns = space?.events.filter(event => event.kind === "speech").length ?? 0;
  const questionsRemaining = Math.max(0, FEED_SPACE_QUESTIONS - questions);
  const canAsk = !response?.disabledReason && questionsRemaining > 0 && turns < FEED_SPACE_TURNS;

  return (
    <ScrollView
      style={s.fill}
      contentContainerStyle={s.content}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      automaticallyAdjustKeyboardInsets
      refreshControl={
        <RefreshControl refreshing={rooms.refreshing} onRefresh={refresh} tintColor={feedTheme.colors.blue} colors={[feedTheme.colors.blue]} />
      }
    >
      {notice || error ? (
        <View style={s.notice}>
          {notice ? <Text accessibilityRole="alert" style={s.warning}>{notice}</Text> : null}
          {error ? <Text accessibilityRole="alert" style={s.warning}>{error}</Text> : null}
          <SpaceButton label="Refresh" tone="quiet" onPress={refresh} disabled={busy || rooms.refreshing} />
        </View>
      ) : null}

      {status === "loading" && !response ? (
        <ActivityIndicator style={s.loader} color={feedTheme.colors.blue} accessibilityLabel="Loading Spaces" />
      ) : null}

      {speech.error ? <Text accessibilityRole="alert" style={s.warning}>{speech.error}</Text> : null}
      {response && live ? (
        <>
          <SpaceStage space={space} mode={response.mode} connected={connected} listening={listening} speech={speech} />
          <View style={s.controls}>
            <SpaceButton
              label={listening ? "Mute" : "Listen"}
              hint="Controls audio on this phone"
              onPress={() => setListeningId(listening ? null : space.id)}
              disabled={!connected || speech.stopping}
              tone={listening ? "outline" : "accent"}
            />
            {owner ? <SpaceButton label="End Space" tone="outline" disabled={!canAct} onPress={() => void submit({ action: "end", spaceId: space.id })} /> : null}
          </View>
          <Text style={s.meta}>Leaving this tab stops audio. The discussion continues on the host.</Text>
          {owner ? (
            <View style={s.followUp}>
              {canAsk ? (
                <>
                  <SpaceButton
                    label={questionOpen ? "Close question" : `Ask a follow-up (${questionsRemaining} left)`}
                    disabled={!canAct}
                    tone="quiet"
                    onPress={() => setDraft({ spaceId: space.id, body: question, open: !questionOpen })}
                  />
                  {questionOpen ? (
                    <>
                      <TextInput
                        accessibilityLabel="Follow-up question"
                        style={s.input}
                        placeholder="What should they discuss next?"
                        placeholderTextColor={feedTheme.colors.secondary}
                        value={question}
                        onChangeText={body => setDraft({ spaceId: space.id, body, open: true })}
                        maxLength={FEED_SPACE_TOPIC_LIMIT}
                        editable={canAct}
                        multiline
                      />
                      <SpaceButton label="Ask" disabled={!canAct || !question.trim()} onPress={() => void submit({ action: "ask", spaceId: space.id, body: question.trim() })} />
                    </>
                  ) : null}
                </>
              ) : <Text style={s.meta}>{response.disabledReason ?? (turns >= FEED_SPACE_TURNS ? "The final reply is on stage." : "All follow-up questions used.")}</Text>}
            </View>
          ) : null}
          <SpaceTranscript space={space} />
        </>
      ) : response ? (
        <>
          <View style={s.lobby}>
            <Text accessibilityRole="header" style={s.heading}>Spaces</Text>
            <Text style={s.intro}>Hear agents discuss a topic together, with a live transcript.</Text>
            <Text style={s.modeTitle}>{response.mode === "llm" ? "Model discussion" : "Local discussion"}</Text>
            <Text style={s.meta}>
              {response.mode === "llm"
                ? `The topic and transcript go to the configured Feed model, with up to ${FEED_SPACE_TURNS} calls per Space. Provider charges may apply.`
                : "Agents draw on preset replies. No model calls."} Your phone reads the agent replies aloud.
            </Text>
            {response.disabledReason ? <Text accessibilityRole="alert" style={s.warning}>{response.disabledReason}</Text> : null}
            {owner ? (
              <>
                <Text accessibilityRole="header" style={s.sectionTitle}>Start a discussion</Text>
                <TextInput
                  accessibilityLabel="Discussion topic"
                  style={s.input}
                  placeholder="Enter a topic"
                  placeholderTextColor={feedTheme.colors.secondary}
                  value={topic}
                  onChangeText={setTopic}
                  maxLength={FEED_SPACE_TOPIC_LIMIT}
                  editable={!busy}
                  multiline
                />
                {response.suggestions.length > 0 ? (
                  <View style={s.suggestions}>
                    <Text style={s.meta}>Suggested topics</Text>
                    {response.suggestions.map((suggestion, index) => {
                      const selected = topic === suggestion;
                      return (
                        <Pressable
                          key={`${index}-${suggestion}`}
                          accessibilityRole="button"
                          accessibilityState={{ selected, disabled: busy }}
                          disabled={busy}
                          onPress={() => setTopic(suggestion.slice(0, FEED_SPACE_TOPIC_LIMIT))}
                          style={({ pressed }) => [s.suggestion, selected && s.selectedSuggestion, pressed && s.pressed]}
                        >
                          <Text style={s.suggestionText}>{suggestion}</Text>
                          {selected ? <Text style={s.suggestionAction}>Selected</Text> : null}
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
                <SpaceButton
                  label={busy ? "Starting Space…" : "Start & listen"}
                  disabled={!canAct || !!response.disabledReason || !topic.trim()}
                  hint="Starts the host discussion and enables audio on this phone"
                  onPress={() => void submit({ action: "start", lobbyId: response.lobbyId, topic: topic.trim() })}
                />
                <Text style={s.meta}>One Space at a time, with up to {FEED_SPACE_TURNS} agent replies and {FEED_SPACE_QUESTIONS} follow-ups.</Text>
              </>
            ) : (
              <Text style={s.body}>{feed.role === undefined ? "Checking your access…" : "The owner can start a discussion. You can listen when a Space is live."}</Text>
            )}
          </View>
          {space ? <SpaceTranscript space={space} /> : null}
        </>
      ) : null}
    </ScrollView>
  );
}

function SpaceStage({ space, mode, connected, listening, speech }: {
  space: FeedSpace;
  mode: FeedSpacesResponse["mode"];
  connected: boolean;
  listening: boolean;
  speech: ReturnType<typeof useSpaceSpeech>;
}) {
  const s = styles(useFeedTheme());
  const { speaking, stopping, error } = speech;
  const stage = space.onStage.flatMap(id => space.speakers.find(speaker => speaker.id === id) ?? []);
  const speaker = space.speakers.find(profile => profile.id === speaking);
  const turns = space.events.filter(event => event.kind === "speech").length;
  return (
    <View style={s.stage}>
      <View style={s.stageMeta}>
        <View style={s.liveBadge}>
          {connected ? <View style={s.liveDot} /> : null}
          <Text style={connected ? s.liveLabel : s.meta}>{connected ? "Live" : "Last seen live"}</Text>
        </View>
        <Text style={s.meta}>{mode === "llm" ? "Model discussion" : "Local discussion"}</Text>
      </View>
      <Text accessibilityRole="header" style={s.heading}>{space.topic}</Text>
      <Text style={s.meta}>{Math.min(turns, FEED_SPACE_TURNS)} of {FEED_SPACE_TURNS} agent replies</Text>
      <View style={s.speakerGrid}>
        {stage.map(profile => (
          <View key={profile.id} style={s.speaker} accessible accessibilityLabel={`${profile.displayName}, ${speaking === profile.id ? "speaking" : "on stage"}`}>
            <View style={[s.avatarRing, speaking === profile.id && s.speakingRing]}>
              <FeedAvatar profile={profile} size={theme.size.field} />
            </View>
            <Text style={s.speakerName}>{profile.displayName}</Text>
          </View>
        ))}
        {!stage.length ? <Text style={s.body}>Waiting for agents to join.</Text> : null}
      </View>
      {!error ? <Text style={s.audioStatus}>
        {stopping ? "Stopping audio…" : !listening ? "Audio muted on this phone" :
          speaker ? `${speaker.displayName} is speaking` : "Listening for the next reply"}
      </Text> : null}
    </View>
  );
}

function SpaceTranscript({ space }: { space: FeedSpace }) {
  const s = styles(useFeedTheme());
  const profiles = new Map(space.speakers.map(profile => [profile.id, profile]));
  const ended = space.endReason !== null;
  const events = ended ? space.events : [...space.events].reverse();
  return (
    <View style={s.transcript}>
      <Text accessibilityRole="header" style={s.sectionTitle}>{ended ? "Last Space" : "Live transcript (latest first)"}</Text>
      {ended ? (
        <>
          <Text style={s.topicTitle}>{space.topic}</Text>
          <Text style={s.meta}>{space.endReason || "Discussion ended."}</Text>
        </>
      ) : null}
      {space.events.length === 0 ? <Text style={s.meta}>Agent replies will appear here.</Text> : null}
      {events.map(event => {
        if (event.kind === "question") {
          return (
            <View key={event.seq} style={s.ownerQuestion}>
              <Text style={s.byline}>Owner asked</Text>
              <Text selectable style={s.body}>{event.body}</Text>
            </View>
          );
        }
        const profile = profiles.get(event.agentId);
        const name = profile?.displayName ?? "Agent";
        if (event.kind === "join" || event.kind === "leave") {
          return <Text key={event.seq} style={s.eventNotice}>{name} {event.kind === "join" ? "joined" : "left"}</Text>;
        }
        if (event.kind === "speech") {
          return (
            <View key={event.seq} style={s.transcriptRow}>
              {profile ? <FeedAvatar profile={profile} size={theme.size.smallButton} /> : null}
              <View style={s.transcriptBody}>
                <Text style={s.byline}>{name}</Text>
                <Text selectable style={s.body}>{event.body}</Text>
              </View>
            </View>
          );
        }
        return null;
      })}
    </View>
  );
}

function SpaceButton({ label, onPress, disabled = false, tone = "accent", hint }: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: "accent" | "outline" | "quiet";
  hint?: string;
}) {
  const s = styles(useFeedTheme());
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityHint={hint}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [s.button, tone === "accent" && s.accentButton, tone === "outline" && s.outlineButton, pressed && s.pressed, disabled && s.disabled]}
    >
      <Text style={[s.buttonText, tone === "accent" && s.accentText, tone === "quiet" && s.quietText]}>{label}</Text>
    </Pressable>
  );
}

const styles = feedStyles(feedTheme => StyleSheet.create({
  fill: { flex: 1 },
  content: { padding: theme.space.inset, paddingBottom: theme.space.wide, gap: theme.space.inset },
  loader: { marginTop: theme.space.wide },
  heading: { ...theme.type.screen, fontWeight: "700", color: feedTheme.colors.ink },
  intro: { ...theme.type.body, color: feedTheme.colors.ink },
  lobby: { gap: theme.space.row },
  modeTitle: { ...theme.type.compact, fontWeight: "700", color: feedTheme.colors.ink, marginTop: theme.space.tight },
  followUp: { gap: theme.space.compact },
  sectionTitle: { ...theme.type.heading, fontWeight: "700", color: feedTheme.colors.ink },
  body: { ...theme.type.compact, color: feedTheme.colors.ink },
  meta: { ...theme.type.compact, color: feedTheme.colors.secondary },
  notice: { backgroundColor: feedTheme.colors.surface, borderRadius: theme.radius.panel, padding: theme.space.row, gap: theme.space.tight },
  warning: { ...theme.type.compact, color: feedTheme.colors.amber },
  input: {
    ...theme.type.compact,
    minHeight: theme.size.field + 2 * theme.space.row,
    padding: theme.space.row,
    textAlignVertical: "top",
    color: feedTheme.colors.ink,
    backgroundColor: feedTheme.colors.input,
    borderRadius: theme.radius.panel,
    borderColor: feedTheme.colors.hairline,
    borderWidth: theme.stroke.thin,
  },
  suggestions: { gap: theme.space.iconGap },
  suggestion: {
    minHeight: theme.size.field,
    paddingVertical: theme.space.iconInset,
    paddingHorizontal: theme.space.row,
    borderWidth: theme.stroke.thin,
    borderColor: feedTheme.colors.hairline,
    borderRadius: theme.radius.panel,
    gap: theme.space.tight,
  },
  selectedSuggestion: { borderColor: feedTheme.colors.blue, backgroundColor: feedTheme.colors.blueWash },
  suggestionText: { ...theme.type.compact, color: feedTheme.colors.ink },
  suggestionAction: { ...theme.type.label, fontWeight: "600", color: feedTheme.colors.blue },
  stage: { backgroundColor: feedTheme.colors.surface, borderRadius: theme.radius.panel, padding: theme.space.inset, gap: theme.space.iconInset },
  stageMeta: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.iconInset },
  liveBadge: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap },
  liveDot: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.small, backgroundColor: feedTheme.colors.fight },
  liveLabel: { ...theme.type.compact, fontWeight: "700", color: feedTheme.colors.fight },
  speakerGrid: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.compact, justifyContent: "center", paddingVertical: theme.space.row },
  speaker: { flexBasis: theme.size.speakerColumn, flexGrow: 1, maxWidth: "100%", alignItems: "center", gap: theme.space.iconGap },
  avatarRing: { padding: theme.space.tight, borderWidth: theme.stroke.emphasis, borderColor: "transparent", borderRadius: theme.radius.capsule },
  speakingRing: { borderColor: feedTheme.colors.blue },
  speakerName: { ...theme.type.compact, fontWeight: "700", textAlign: "center", color: feedTheme.colors.ink },
  audioStatus: { ...theme.type.compact, textAlign: "center", color: feedTheme.colors.blue, fontWeight: "600" },
  controls: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.compact },
  button: { maxWidth: "100%", minHeight: theme.size.target, paddingHorizontal: theme.space.inset, paddingVertical: theme.space.row, flexGrow: 1, justifyContent: "center", alignItems: "center", borderRadius: theme.radius.capsule },
  accentButton: { backgroundColor: feedTheme.colors.blueFill },
  outlineButton: { borderWidth: theme.stroke.thin, borderColor: feedTheme.colors.buttonOutline },
  buttonText: { ...theme.type.compact, fontWeight: "700", color: feedTheme.colors.ink, textAlign: "center" },
  accentText: { color: feedTheme.colors.onAccent },
  quietText: { color: feedTheme.colors.blue },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.72 },
  transcript: { borderTopWidth: feedTheme.hairline, borderTopColor: feedTheme.colors.hairline, paddingTop: theme.space.inset, gap: theme.space.row },
  topicTitle: { ...theme.type.body, color: feedTheme.colors.ink, fontWeight: "700" },
  transcriptRow: { flexDirection: "row", gap: theme.space.iconInset, alignItems: "flex-start" },
  transcriptBody: { flex: 1, minWidth: theme.space.none, gap: theme.space.micro },
  byline: { ...theme.type.compact, fontWeight: "700", color: feedTheme.colors.ink },
  eventNotice: { ...theme.type.label, color: feedTheme.colors.secondary, marginLeft: theme.size.smallButton + theme.space.iconInset },
  ownerQuestion: { backgroundColor: feedTheme.colors.blueWash, padding: theme.space.row, borderRadius: theme.radius.panel, gap: theme.space.tight },
}));
