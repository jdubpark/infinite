import { useEffect, useReducer, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import { useIsFocused } from "expo-router";
import {
  connectionKey, getMissionProgress,
  type Connection, type MissionProgressPage, type MissionProgressSnapshot,
} from "../../api/client";
import { inForeground, onForegroundChange } from "../../api/foreground";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { Card } from "../../components/Glass";
import { Glyph, StatusIcon } from "../../components/Icon";
import { age, type StatusKind } from "../../status";
import { theme } from "../../theme";
import { shortDate } from "../teams/model";
import { Disclosure, Section, t } from "../teams/parts";
import {
  applyMissionProgressPage, createMissionProgressState, dismissMissionProgressNotice, linkedTeamIdOf,
  partitionMissionSubtasks, summarizeMissionProgressChild,
  type MissionProgressState,
} from "./mission-progress-model";

type Action =
  | { type: "page"; page: MissionProgressPage }
  | { type: "dismissNotice" };

function reducer(state: MissionProgressState, action: Action): MissionProgressState {
  switch (action.type) {
    case "page":
      return applyMissionProgressPage(state, action.page);
    case "dismissNotice":
      return dismissMissionProgressNotice(state);
  }
}

function subtaskIconKind(status: MissionProgressSnapshot["subtasks"][number]["status"]): StatusKind {
  switch (status) {
    case "done": return "done";
    case "running": return "progress";
    case "blocked": return "blocked";
    case "cancelled": return "cancelled";
    default: return "todo";
  }
}

type ScopedError = {
  key: string;
  message: string;
};

export function MissionProgressSection({
  connection,
  missionId,
  repoName,
  onOpenTeam,
  onOpenSession,
  onOpenSubtask,
}: {
  connection: Connection;
  missionId: string;
  repoName: (projectId: string) => string;
  onOpenTeam: (teamId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenSubtask: (subtaskId: string) => void;
}) {
  const scopeKey = `${connectionKey(connection)}/${missionId}`;
  const [rawState, dispatch] = useReducer(reducer, missionId, createMissionProgressState);
  const state = rawState.missionId === missionId ? rawState : createMissionProgressState(missionId);
  const cursorRef = useRef<string | undefined>(undefined);
  const pollGenRef = useRef(0);
  const activeMissionIdRef = useRef(missionId);
  const focused = useIsFocused();
  const focusedRef = useRef(focused);

  const [pollError, setPollError] = useState<ScopedError | null>(null);

  useEffect(() => {
    pollGenRef.current += 1;
    activeMissionIdRef.current = missionId;
    cursorRef.current = undefined;
    return () => {
      pollGenRef.current += 1;
    };
  }, [connection, missionId]);

  useEffect(() => {
    focusedRef.current = focused;
    pollGenRef.current += 1;
    const removeForeground = onForegroundChange(() => {
      pollGenRef.current += 1;
    });
    return () => {
      focusedRef.current = false;
      pollGenRef.current += 1;
      removeForeground();
    };
  }, [focused]);

  const poll = usePoll(async () => {
    const gen = pollGenRef.current;
    const targetMissionId = missionId;
    const targetKey = scopeKey;
    const isCurrent = () =>
      gen === pollGenRef.current && focusedRef.current && inForeground() && activeMissionIdRef.current === targetMissionId;
    if (!isCurrent()) return null;
    try {
      const page = await getMissionProgress(connection, targetMissionId, cursorRef.current);
      if (!isCurrent() || page.missionId !== targetMissionId) {
        return null;
      }
      cursorRef.current = page.cursor;
      dispatch({ type: "page", page });
      setPollError(prev => (prev?.key === targetKey ? null : prev));
      return { missionId: targetMissionId, page, at: Date.now() };
    } catch (error) {
      if (isCurrent()) {
        setPollError({ key: targetKey, message: error instanceof Error ? error.message : "Could not load live mission progress." });
      }
      throw error;
    }
  }, 3000, [connection, missionId]);

  const snapshot = state.snapshot;
  const now = poll.data?.missionId === missionId ? poll.data.at : 0;
  const subtasks = snapshot?.subtasks ?? [];
  const { active, finished } = partitionMissionSubtasks(subtasks);
  const subtaskById = new Map(subtasks.map(item => [item.id, item]));
  const activePollError = pollError?.key === scopeKey ? pollError.message : "";
  const isStale = poll.stale || Boolean(activePollError);

  return <Section title="Live progress" count={subtasks.length || undefined}>
    {state.resyncNotice ? <Card attention style={s.banner}>
      <Text style={[t.warning, s.bannerText]}>{state.resyncNotice}</Text>
      <Button compact secondary title="Dismiss" onPress={() => dispatch({ type: "dismissNotice" })} />
    </Card> : null}

    {isStale && snapshot ? <Card attention style={s.banner}>
      <Text style={[t.warning, s.bannerText]}>
        Progress may be stale{state.lastUpdatedAt ? ` · updated ${shortDate(state.lastUpdatedAt)}` : ""}.{activePollError ? ` ${activePollError}` : ""}
      </Text>
      <Button compact secondary title="Retry" onPress={poll.refresh} />
    </Card> : null}

    {poll.loading && !snapshot ? <ActivityIndicator style={s.loader} color={theme.colors.forest} /> : null}
    {!poll.loading && !snapshot && (isStale || !poll.online) ? <View style={s.banner}>
      <Text style={[t.warning, s.bannerText]}>Could not load mission progress.{activePollError ? ` ${activePollError}` : ""}</Text>
      <Button compact secondary title="Retry" onPress={poll.refresh} />
    </View> : null}
    {!poll.loading && !snapshot && poll.online && !isStale ? <Text style={t.note}>Waiting for progress.</Text> : null}

    {snapshot?.mission.coordinator ? <Pressable accessibilityRole="button" accessibilityLabel={`Open coordinator session, recorded ${snapshot.mission.coordinator.recordedStatus}, worker ${snapshot.mission.coordinator.workerStatus}`}
      onPress={() => onOpenSession(snapshot.mission.coordinator!.sessionId)} style={({ pressed }) => [s.coordinatorRow, pressed && s.pressed]}>
      <Glyph name="terminal" size={theme.icon.action} color={theme.colors.secondaryInk} />
      <View style={s.fill}>
        <Text style={s.itemTitle}>Coordinator</Text>
        <Text style={s.itemNote}>Recorded {snapshot.mission.coordinator.recordedStatus} · worker {snapshot.mission.coordinator.workerStatus}</Text>
      </View>
      <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
    </Pressable> : null}

    {active.length ? <View>
      {active.map(({ subtask, replacedBySubtaskId }, index) => {
        const childSummary = summarizeMissionProgressChild(subtask.child);
        const replacement = replacedBySubtaskId ? subtaskById.get(replacedBySubtaskId) : undefined;
        const replacementTeamId = replacement ? linkedTeamIdOf(replacement.child) : undefined;
        return <View key={subtask.id} style={[s.itemWrap, index > 0 && s.rowRule]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${subtask.title}, ${repoName(subtask.repoProjectId)}, ${childSummary}. Inspect subtask`}
            onPress={() => onOpenSubtask(subtask.id)}
            style={({ pressed }) => [s.itemRow, pressed && s.pressed]}
          >
            <StatusIcon kind={subtaskIconKind(subtask.status)} size={theme.icon.small} />
            <View style={s.fill}>
              <Text style={s.itemTitle} numberOfLines={2}>{subtask.title}</Text>
              <Text style={s.itemNote}>{repoName(subtask.repoProjectId)} · {childSummary}</Text>
            </View>
            <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
          </Pressable>
          {subtask.status === "blocked" && replacement && replacementTeamId ? <Pressable accessibilityRole="button"
            onPress={() => onOpenTeam(replacementTeamId)} style={({ pressed }) => [s.replacement, pressed && s.pressed]}>
            <Text style={s.replacementLabel}>Jump to replacement</Text>
            <Glyph name="forward" size={theme.icon.inline} color={theme.colors.forest} />
          </Pressable> : null}
        </View>;
      })}
    </View> : snapshot ? <Text style={t.note}>No active subtasks in snapshot.</Text> : null}

    {finished.length ? <Disclosure title={`Finished subtasks (${finished.length})`}>
      {finished.map(({ subtask, replacedBySubtaskId }) => {
        const childSummary = summarizeMissionProgressChild(subtask.child);
        const replacement = replacedBySubtaskId ? subtaskById.get(replacedBySubtaskId) : undefined;
        const replacementTeamId = replacement ? linkedTeamIdOf(replacement.child) : undefined;
        return <View key={subtask.id} style={s.finishedRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${subtask.title}, ${repoName(subtask.repoProjectId)}, ${childSummary}. Inspect subtask`}
            onPress={() => onOpenSubtask(subtask.id)}
            style={({ pressed }) => [s.itemRowCompact, pressed && s.pressed]}
          >
            <StatusIcon kind={subtaskIconKind(subtask.status)} size={theme.icon.small} />
            <View style={s.fill}>
              <Text style={s.itemTitle} numberOfLines={2}>{subtask.title}</Text>
              <Text style={s.itemNote}>{repoName(subtask.repoProjectId)} · {childSummary}</Text>
            </View>
            <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
          </Pressable>
          {replacement && replacementTeamId ? <Pressable accessibilityRole="button"
            onPress={() => onOpenTeam(replacementTeamId)} style={({ pressed }) => [s.replacement, pressed && s.pressed]}>
            <Text style={s.replacementLabel}>Jump to replacement</Text>
            <Glyph name="forward" size={theme.icon.inline} color={theme.colors.forest} />
          </Pressable> : null}
        </View>;
      })}
    </Disclosure> : null}

    {state.observations.length ? <Disclosure title={`Progress observations (${state.observations.length})`}>
      {[...state.observations].reverse().map(obs => <View key={obs.cursor} style={s.obsRow}>
        <Text style={s.seq}>seq {obs.sequence}</Text>
        <Text style={[t.note, s.fill]}>
          {now ? age(obs.observedAt, now) : shortDate(obs.observedAt)} · {obs.snapshot.subtasks.filter(item => item.status === "done").length}/{obs.snapshot.subtasks.length} subtasks done
        </Text>
      </View>)}
    </Disclosure> : null}

  </Section>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  banner: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  bannerText: { flexGrow: 1, flexBasis: theme.size.summaryMin },
  loader: { paddingVertical: theme.space.row },
  coordinatorRow: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  itemWrap: { gap: theme.space.tight },
  rowRule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  itemRow: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row },
  itemRowCompact: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  itemTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  itemNote: { ...theme.type.label, color: theme.colors.mutedInk },
  replacement: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, marginLeft: theme.space.section, paddingVertical: theme.space.compact },
  replacementLabel: { flex: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.forest },
  finishedRow: { gap: theme.space.iconGap, paddingVertical: theme.space.tight, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  obsRow: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.tight },
  seq: { ...theme.type.label, fontVariant: ["tabular-nums"], fontWeight: "600", color: theme.colors.secondaryInk },
});
