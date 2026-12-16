import { useEffect, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import { connectionKey, getTeamEntry, type Connection } from "../../api/client";
import { FloatingNotice } from "../../components/FloatingNotice";
import { GlassButton } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { useDecisionCount } from "../queue/useDecisionQueue";
import { TEAM_LABELS } from "../teams/model";
import { boardMessage, boardPosts, boardTasks, latestPosts, rosterLine, taskProgress, type BoardTask } from "./board-model";
import { FeedNote, FeedStatus } from "./FeedStatus";
import { furInk, markColor } from "./look";
import { monkeyTarget, stageTrack, trackLabel, unitNote, type Monkey } from "./model";
import { MonkeySheet, MonkeySprite, Roster } from "./Monkey";
import { FrameClock, useReduceMotion } from "./motion";
import { useSwarmTheme } from "./styles";
import { BranchName, StageTrack } from "./TreeCard";
import { useTeamBoard } from "./useTeamBoard";

const POSTS_STEP = 20;
const TASK_MARK: Record<BoardTask["tone"], string> = { integrated: "●", active: "●", idle: "○", blocked: "✕" };

export function TeamBoardScreen({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const { palette, s } = useSwarmTheme();
  const board = useTeamBoard(connection, id);
  const decisions = useDecisionCount(connection);
  const focused = useIsFocused();
  const reduced = useReduceMotion();
  const { width } = useWindowDimensions();
  const [selectedKey, setSelectedKey] = useState("");
  const [postKey, setPostKey] = useState("");
  const [postLimit, setPostLimit] = useState(POSTS_STEP);
  const [detail, setDetail] = useState<{ key: string; body?: unknown; error?: string }>({ key: "" });
  const { team, unit, monkeys, order } = board;
  const posts = team && order && board.entries ? boardPosts(board.entries, team.members, order) : [];
  const { shown, earlier } = latestPosts(posts, postLimit);
  const post = posts.find(item => item.key === postKey) ?? posts[posts.length - 1];
  const activeKey = post?.key ?? "";
  useEffect(() => {
    if (!activeKey) return;
    let live = true;
    getTeamEntry(connection, id, activeKey).then(
      value => { if (live) setDetail({ key: activeKey, body: value.body }); },
      error => { if (live) setDetail({ key: activeKey, error: error instanceof Error ? error.message : "Could not load this post." }); },
    );
    return () => { live = false; };
  }, [connection, id, activeKey]);
  const loadedDetail = detail.key === activeKey ? detail : undefined;
  const message = post ? boardMessage(post, loadedDetail?.body) : undefined;
  const selected = selectedKey ? monkeys.find(monkey => monkey.key === selectedKey) : undefined;
  const boss = monkeys.find(monkey => monkey.kind === "orchestrator");
  const tasks = team && order ? boardTasks(team, monkeys, order) : [];
  const note = unit ? unitNote(unit) : undefined;
  const toneColor = (tone: BoardTask["tone"]) => tone === "integrated" ? palette.reached : tone === "active" ? markColor("in-review", palette) : tone === "blocked" ? palette.hot : palette.mutedInk;
  const back = () => router.canGoBack() ? router.back() : router.replace("/swarm");
  const openSession = (sessionId: string) => { setSelectedKey(""); router.push({ pathname: "/session/[id]", params: { id: sessionId, machine } }); };
  const pressMonkey = (monkey: Monkey) => {
    const target = monkeyTarget(monkey.agent, decisions.available);
    if (!target) setSelectedKey(monkey.key);
    else if (target.kind === "decisions") router.push({ pathname: "/decisions", params: { machine } });
    else openSession(target.id);
  };

  return <View style={s.safe}>
    <View style={s.header}>
      <View style={s.headerLead}>
        <GlassButton glyph="back" label="Back to Swarm" size={36} onPress={back} />
        <Text style={s.machine} numberOfLines={1}>Team board</Text>
      </View>
      <FeedStatus online={board.online} loading={board.loading} seen={board.seen} stale={board.stale} behind={board.behind} />
    </View>
    <FrameClock active={focused && reduced === false && monkeys.length > 0}>
      <ScrollView style={s.fill} contentContainerStyle={s.content}
        refreshControl={<RefreshControl refreshing={board.refreshing} onRefresh={board.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
        {!team ? <Text style={s.empty}>{board.stale ? "Can't reach this machine." : "Reading the team…"}</Text> : <>
          <View style={s.hero}>
            {boss ? <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <MonkeySprite kind="orchestrator" fur={boss.fur} state={boss.agent.state} pixel={5} />
            </View> : null}
            <View style={s.heroText}>
              <Text style={s.boardTitle} accessibilityRole="header" numberOfLines={2}>{team.title}</Text>
              {team.branch ? <BranchName branch={team.branch} /> : null}
              <Text style={s.subtitle}>{[TEAM_LABELS[team.status], board.entries ? `${posts.length} posts` : ""].filter(Boolean).join(" · ")}</Text>
            </View>
          </View>
          {unit?.live ? <View style={s.banner}><StageTrack track={stageTrack(unit)} label={trackLabel(unit)} /></View> : null}
          {note ? <View style={[s.note, s.banner]}>
            <Text style={[s.noteMark, note.hot && s.hotText]}>▸</Text>
            <Text style={[s.noteText, note.hot && s.hotText]}>{note.text}</Text>
          </View> : null}

          <View style={s.heading} accessibilityRole="header">
            <Text style={s.headingTitle}>Overview</Text>
            <Text style={s.headingCount}>{taskProgress(team.tasks)}</Text>
          </View>
          {team.objective ? <Text style={s.body} numberOfLines={4}>{team.objective}</Text> : null}
          {tasks.map(task => <View key={task.key} accessible style={s.task}>
            <Text style={[s.mark, { color: toneColor(task.tone) }]}>{TASK_MARK[task.tone]}</Text>
            <View style={s.taskMain}>
              <Text style={s.taskTitle} numberOfLines={2}>{task.title}</Text>
              <Text style={s.taskMeta} numberOfLines={1}>
                {task.status}
                {task.owner ? <Text> · <Text style={[s.taskOwner, task.owner.fur === undefined ? null : { color: furInk(task.owner.fur, palette) }]}>{task.owner.name}</Text>{task.owner.status ? ` ${task.owner.status}` : ""}</Text> : null}
              </Text>
            </View>
          </View>)}

          <View style={s.heading} accessibilityRole="header">
            <Text style={s.headingTitle}>Roster</Text>
            <Text style={s.headingCount} numberOfLines={1}>{rosterLine(monkeys, team.delivery?.baseBranch)}</Text>
          </View>
          <FeedNote text={board.notes.agents} />
          {monkeys.length ? <Roster monkeys={monkeys} width={Math.max(120, width - 32)} pixel={4} onPress={pressMonkey} />
            : board.notes.agents || board.stale ? null
              : <Text style={s.aside}>{board.loaded ? "This team has no live agents." : "Reading agent states…"}</Text>}

          <View style={s.heading} accessibilityRole="header">
            <Text style={s.headingTitle}>Posts</Text>
            <Text style={s.headingCount}>{board.entries ? `${posts.length} total` : ""}</Text>
          </View>
          <FeedNote text={board.notes.posts} />
          {board.entries === null ? <Text style={s.aside}>This host does not share team posts with the phone.</Text> : null}
          {board.entries === undefined && !board.notes.posts ? <Text style={s.aside}>Reading posts…</Text> : null}
          {board.entries && !posts.length && !board.notes.posts && !board.stale ? <Text style={s.aside}>No posts recorded for this team.</Text> : null}
          {earlier ? <Pressable accessibilityRole="button" onPress={() => setPostLimit(limit => limit + POSTS_STEP)} style={({ pressed }) => [s.link, pressed && s.pressed]}>
            <Text style={s.queueText}>{`Show earlier posts (${earlier})`}</Text>
          </Pressable> : null}
          {shown.map(item => {
            const on = item.key === activeKey;
            return <Pressable key={item.key} accessibilityRole="button" accessibilityState={{ selected: on }} onPress={() => setPostKey(item.key)}
              style={({ pressed }) => [s.post, on && s.postSelected, pressed && s.pressed]}>
              <Text style={s.postSeq}>#{item.seq}</Text>
              <View style={s.postMain}>
                <Text style={s.postMeta} numberOfLines={1}>
                  <Text style={[s.postAuthor, item.fur === undefined ? null : { color: furInk(item.fur, palette) }]}>{item.author}</Text>
                  {` · ${item.kind} · ${item.time}${item.state === "active" ? "" : ` · ${item.state}`}`}
                </Text>
                <Text style={[s.postText, item.state !== "active" && s.struck]} numberOfLines={2}>{item.summary}</Text>
              </View>
            </Pressable>;
          })}

          {message ? <>
            <View style={s.heading} accessibilityRole="header">
              <Text style={s.headingTitle}>Message</Text>
              <Text style={s.headingCount}>#{post?.seq}</Text>
            </View>
            <View style={s.message}>
              <Text style={s.messageMeta}>{message.heading}</Text>
              {message.facts.map(fact => <View key={fact.label}>
                <Text style={s.messageLabel}>{fact.label}</Text>
                <Text style={s.body} selectable>{fact.value}</Text>
              </View>)}
              {message.output ? <View>
                <Text style={s.messageLabel}>Output</Text>
                <Text style={s.output} selectable>{message.output}</Text>
              </View> : null}
              {loadedDetail?.error ? <Text style={[s.rowDetail, s.hotText]}>{loadedDetail.error}</Text> : null}
              {!loadedDetail ? <Text style={s.rowDetail}>Reading the full post…</Text> : null}
            </View>
          </> : null}

          <Pressable accessibilityRole="button" accessibilityLabel="Open the team screen with steering and decisions"
            onPress={() => router.push({ pathname: "/team/[id]", params: { id, machine } })} style={({ pressed }) => [s.link, pressed && s.pressed]}>
            <Text style={s.queueText}>Steering, decisions and evidence</Text>
            <Glyph name="forward" size={12} color={palette.mutedInk} />
          </Pressable>
        </>}
      </ScrollView>
    </FrameClock>
    <FloatingNotice position="top" offset={54} message={board.stale && team ? "Offline · showing the last received team." : null} />
    <MonkeySheet monkey={selected} onClose={() => setSelectedKey("")} onOpenSession={openSession} />
  </View>;
}
