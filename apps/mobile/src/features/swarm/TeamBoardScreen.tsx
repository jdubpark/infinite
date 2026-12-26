import { useEffect, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import { connectionKey, getTeamEntry, type Connection } from "../../api/client";
import { Glyph } from "../../components/Icon";
import { readingWidth, theme } from "../../theme";
import { useDecisionCount } from "../queue/useDecisionQueue";
import { TEAM_LABELS } from "../teams/model";
import { boardMessage, boardPosts, boardTasks, latestPosts, rosterLine, taskProgress, type BoardTask } from "./board-model";
import { FeedNote, FeedStatus } from "./FeedStatus";
import { markColor } from "./look";
import { monkeyTarget, unitNote, type Monkey } from "./model";
import { MonkeySheet, Roster } from "./Monkey";
import { useSwarmTheme } from "./styles";
import { SwarmIcon } from "./SwarmIcon";
import { useTeamBoard } from "./useTeamBoard";

const RECENT_POSTS = 5;
const POSTS_STEP = 20;
const TASK_ICON = { integrated: "integrated", active: "working", idle: "queued", waiting: "waiting", blocked: "fault" } as const;

export function TeamBoardScreen({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const { palette, s } = useSwarmTheme();
  const board = useTeamBoard(connection, id);
  const decisions = useDecisionCount(connection);
  const { width, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const rosterWidth = Math.max(1, readingWidth(width) - insets.left - insets.right - 2 * theme.space.inset);
  const [selectedKey, setSelectedKey] = useState("");
  const [postKey, setPostKey] = useState("");
  const [objectiveOpen, setObjectiveOpen] = useState(false);
  const [postLimit, setPostLimit] = useState(RECENT_POSTS);
  const [detail, setDetail] = useState<{ key: string; body?: unknown; error?: string }>({ key: "" });
  const { team, unit, monkeys, order } = board;
  const posts = team && order && board.entries ? boardPosts(board.entries, team.members, order) : [];
  const post = postKey ? posts.find(item => item.key === postKey) : undefined;
  const recent = latestPosts(posts, postLimit);
  const shown = post && !recent.shown.includes(post) ? [post, ...recent.shown] : recent.shown;
  const earlier = posts.length - shown.length;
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
  const selected = selectedKey ? monkeys.find(monkey => monkey.key === selectedKey) : undefined;
  const tasks = team && order ? boardTasks(team, monkeys, order) : [];
  const note = unit ? unitNote(unit) : undefined;
  const status = team ? TEAM_LABELS[team.status] : "";
  const statusNote = note?.text === status ? note : undefined;
  const toneColor = (tone: BoardTask["tone"]) => tone === "integrated" ? palette.reached : tone === "active" ? markColor("working", palette) : tone === "blocked" ? palette.hot : palette.mutedInk;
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
        <Pressable accessibilityRole="button" accessibilityLabel="Back to Swarm" onPress={back} style={({ pressed }) => [s.iconButton, pressed && s.pressed]}>
          <Glyph name="back" size={theme.icon.tab} color={palette.ink} />
        </Pressable>
        <Text style={s.machine} numberOfLines={1}>Team board</Text>
      </View>
      <FeedStatus online={board.online} loading={board.loading} seen={board.seen} stale={board.stale} behind={board.behind} />
    </View>
    <ScrollView style={s.fill} contentContainerStyle={s.content}
      refreshControl={<RefreshControl refreshing={board.refreshing} onRefresh={board.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      {!team ? <Text style={s.empty}>{board.stale ? "Can't reach this machine." : "Loading team…"}</Text> : <>
        <View style={s.summary}>
          <View style={s.toolbar}>
            <View style={s.taskMain}>
              <Text style={s.boardTitle} accessibilityRole="header">{team.title}</Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Team controls" accessibilityHint="Open the team screen with steering, decisions and evidence"
              onPress={() => router.push({ pathname: "/team/[id]", params: { id, machine } })} style={({ pressed }) => [s.iconButton, pressed && s.pressed]}>
              <SwarmIcon name="controls" size={theme.icon.tab} color={palette.ink} />
            </Pressable>
          </View>
          <View style={s.inline} accessible accessibilityLabel={status}>
            {statusNote ? <SwarmIcon name={statusNote.icon} size={theme.icon.small} color={statusNote.hot ? palette.hot : palette.mutedInk} /> : null}
            <Text style={[s.subtitle, statusNote?.hot && s.hotText]}>{status}</Text>
          </View>
          {team.branch ? <View style={s.inline} accessible accessibilityLabel={`Branch ${team.branch}${team.delivery?.baseBranch ? `, base branch ${team.delivery.baseBranch}` : ""}`}>
            <SwarmIcon name="branch" size={theme.icon.small} color={palette.mutedInk} />
            <View style={s.taskMain}>
              <Text style={s.subtitle}>{team.branch}</Text>
              {team.delivery?.baseBranch ? <Text style={s.subtitle}>Base branch · {team.delivery.baseBranch}</Text> : null}
            </View>
          </View> : null}
        </View>
        {note && !statusNote ? <View style={[s.note, s.banner]}>
          <SwarmIcon name={note.icon} size={theme.icon.small} color={note.hot ? palette.hot : palette.mutedInk} />
          <Text style={[s.noteText, note.hot && s.hotText]}>{note.text}</Text>
        </View> : null}
        {team.objective ? <View style={s.banner}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: objectiveOpen }} onPress={() => setObjectiveOpen(value => !value)}
            style={({ pressed }) => [s.disclosure, pressed && s.pressed]}>
            <SwarmIcon name="goal" size={theme.icon.small} color={palette.mutedInk} />
            <Text style={s.headingTitle}>Objective</Text>
            <View style={s.sectionEnd}><Glyph name={objectiveOpen ? "up" : "down"} size={theme.icon.inline} color={palette.mutedInk} /></View>
          </Pressable>
          {objectiveOpen ? <Text style={s.body}>{team.objective}</Text> : null}
        </View> : null}

        <View style={s.heading} accessible accessibilityRole="header" accessibilityLabel={`Tasks, ${taskProgress(team.tasks)}`}>
          <Text style={s.headingTitle}>Tasks</Text>
          <Text style={s.headingCount}>{team.tasks.filter(task => task.status === "integrated").length}/{team.tasks.length}</Text>
        </View>
        {tasks.map(task => <View key={task.key} accessible accessibilityLabel={[task.title, task.status, task.owner?.name].filter(Boolean).join(", ")} style={s.task}>
          <SwarmIcon name={TASK_ICON[task.tone]} color={toneColor(task.tone)} />
          <View style={s.taskMain}>
            <Text style={s.taskTitle}>{task.title}</Text>
            <Text style={[s.rowDetail, task.tone === "blocked" && s.hotText]}>{task.status}</Text>
            {task.owner ? <Text style={s.taskOwner}>{task.owner.name}</Text> : null}
          </View>
        </View>)}

        <View style={s.heading} accessible accessibilityRole="header" accessibilityLabel={`Agents, ${rosterLine(monkeys, team.delivery?.baseBranch)}`}>
          <Text style={s.headingTitle}>Agents</Text>
          <Text style={s.headingCount}>{monkeys.length}</Text>
        </View>
        <FeedNote text={board.notes.agents} />
        {monkeys.length ? <Roster monkeys={monkeys} width={rosterWidth} fontScale={fontScale} onPress={pressMonkey} />
          : board.notes.agents || board.stale ? null
            : <Text style={s.aside}>{board.loaded ? "No live agents." : "Reading agent states…"}</Text>}

        <View style={s.postsHeader}>
          <Text style={s.headingTitle} accessibilityRole="header">Posts</Text>
          {earlier ? <Pressable accessibilityRole="button" accessibilityLabel={`Show earlier posts (${earlier})`} onPress={() => setPostLimit(limit => limit + POSTS_STEP)}
            style={({ pressed }) => [s.disclosure, pressed && s.pressed]}>
            <Text style={s.headingCount}>{`Earlier (${earlier})`}</Text>
            <Glyph name="up" size={theme.icon.inline} color={palette.mutedInk} />
          </Pressable> : null}
        </View>
        <FeedNote text={board.notes.posts} />
        {board.entries === null ? <Text style={s.aside}>This host does not share team posts.</Text> : null}
        {board.entries === undefined && !board.notes.posts ? <Text style={s.aside}>Reading posts…</Text> : null}
        {board.entries && !posts.length && !board.notes.posts && !board.stale ? <Text style={s.aside}>No posts recorded.</Text> : null}
        {shown.map(item => {
          const message = item.key === activeKey ? boardMessage(item, loadedDetail?.body) : undefined;
          return <View key={item.key}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: Boolean(message) }} accessibilityLabel={`Post ${item.seq}, ${item.author}, ${item.kind}, ${item.time}, ${item.authority}, ${item.state}, ${item.summary}`}
              onPress={() => { setDetail({ key: "" }); setPostKey(message ? "" : item.key); }}
              style={({ pressed }) => [s.post, message && s.postSelected, pressed && s.pressed]}>
              <View style={s.postMain}>
                {message ? <Text style={s.postMeta}>#{item.seq} · {message.heading}</Text> : <>
                  {item.state !== "active" ? <Text style={s.postMeta}>{item.state === "withdrawn" ? "Withdrawn" : "Superseded"}</Text> : null}
                  <Text style={[s.postText, item.state !== "active" && s.struck]} numberOfLines={2}>{item.summary}</Text>
                  <Text style={s.postMeta}>{item.authority}</Text>
                </>}
              </View>
              <Glyph name={message ? "up" : "down"} size={theme.icon.inline} color={palette.mutedInk} />
            </Pressable>
            {message ? <View style={s.message}>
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
            </View> : null}
          </View>;
        })}
      </>}
    </ScrollView>
    <MonkeySheet monkey={selected} onClose={() => setSelectedKey("")} onOpenSession={openSession} />
  </View>;
}
