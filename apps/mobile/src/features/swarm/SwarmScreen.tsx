import { useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { STATE_MARK } from "@infinite/attention/swarm";
import { connectionKey, type Connection } from "../../api/client";
import { useClock } from "../../api/useClock";
import { FloatingNotice } from "../../components/FloatingNotice";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { FuseBanner } from "../halt/FuseBanner";
import { HaltBanner } from "../halt/HaltBanner";
import { queueEntryLabel } from "../queue/model";
import { useDecisionCount } from "../queue/useDecisionQueue";
import { NOT_SHARED } from "./api";
import { codeAreas } from "./areas";
import { FeedNote, FeedStatus } from "./FeedStatus";
import { GraphView } from "./GraphView";
import { buildLanes, laneAgents } from "./lanes";
import { LanesView, MachineLine, ViewSwitch, type SwarmViewName } from "./LanesView";
import { markColor } from "./look";
import {
  buildTrees, emptyLine, goalRows, heldRows, heroLine, mascotState, monkeyTarget, quietRows, routineRows, showsTotals, stateCounts, treeMonkeys,
  type Monkey, type SwarmRow, type Tree,
} from "./model";
import { LoopGlyph, MonkeySheet, MonkeySprite } from "./Monkey";
import { FrameClock, useReduceMotion } from "./motion";
import { useSwarmTheme } from "./styles";
import { TreeCard } from "./TreeCard";
import { useCodeContext, useResources } from "./useCodeContext";
import { useSwarm } from "./useSwarm";

const CONTENT_INSET = 58;
let lastView: SwarmViewName = "cards";

function machineName(connection: Connection): string {
  if (connection.label) return connection.label;
  try { return new URL(connection.url).host; } catch { return "Machine"; }
}

export function RowGroup({ title, rows, footer, onOpen }: { title: string; rows: SwarmRow[]; footer?: string; onOpen: (target: NonNullable<SwarmRow["open"]>) => void }) {
  const { palette, s } = useSwarmTheme();
  if (!rows.length) return null;
  return <View>
    <View style={s.heading} accessibilityRole="header">
      <Text style={s.headingTitle}>{title}</Text>
      <Text style={s.headingCount}>{rows.length}</Text>
    </View>
    {rows.map(row => {
      const target = row.open;
      const tint = row.tone === "hot" ? palette.hot : palette.mutedInk;
      const body = <>
        <View style={s.rowIcon}>
          {row.kind === "routine" ? <LoopGlyph size={18} color={tint} />
            : <Glyph name={row.kind === "goal" ? "target" : row.kind === "mission" ? "stack" : "people"} size={17} color={tint} />}
        </View>
        <View style={s.rowMain}>
          <Text style={s.rowTitle} numberOfLines={1}>{row.title}</Text>
          <Text style={[s.rowDetail, row.tone === "hot" && s.hotText, row.tone === "live" && s.liveText]} numberOfLines={2}>{row.detail}</Text>
        </View>
        {target ? <Glyph name="forward" size={12} color={palette.mutedInk} /> : null}
      </>;
      const spoken = `${row.kind} ${row.title}, ${row.detail}`;
      return target
        ? <Pressable key={row.key} accessibilityRole="button" accessibilityLabel={row.kind === "routine" ? `Open the latest goal of ${spoken}` : `Open ${spoken}`}
          onPress={() => onOpen(target)} style={({ pressed }) => [s.row, pressed && s.pressed]}>{body}</Pressable>
        : <View key={row.key} accessible accessibilityLabel={spoken} style={s.row}>{body}</View>;
    })}
    {footer ? <Text style={s.aside}>{footer}</Text> : null}
  </View>;
}

export function SwarmScreen({ connection }: { connection: Connection }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const { palette, s } = useSwarmTheme();
  const feed = useSwarm(connection);
  const decisions = useDecisionCount(connection);
  const focused = useIsFocused();
  const clock = useClock(15_000, focused);
  const reduced = useReduceMotion();
  const { width } = useWindowDimensions();
  const [selectedKey, setSelectedKey] = useState("");
  const [view, setView] = useState<SwarmViewName>(lastView);
  const scroll = useRef<ScrollView>(null);
  const { model, me } = feed;
  const now = Math.max(feed.at, clock);
  const resources = useResources(connection);
  const contextAvailable = me?.capabilities?.swarmContext === 1;
  const code = useCodeContext(connection, model, view === "graph" && contextAvailable && feed.loaded);
  const projectName = (id: string) => me?.projects?.find(project => project.id === id)?.name;
  const context = { teams: feed.teams, projectName: (id: string) => projectName(id) ?? id, now, unread: feed.unread };
  const trees = view === "cards" ? buildTrees(model, context) : [];
  const lanes = view === "lanes" ? buildLanes(model, context) : undefined;
  const areas = useMemo(() => view === "graph"
    ? codeAreas({ model, teams: feed.teams, maps: code.maps, touches: code.touches, projectName: id => me?.projects?.find(project => project.id === id)?.name ?? id, now: feed.at })
    : undefined, [view, model, feed.teams, code.maps, code.touches, me?.projects, feed.at]);
  const held = heldRows(model);
  const nothing = model.live.length || held.length ? undefined : emptyLine(feed.view);
  const pool = lanes ? laneAgents(lanes) : areas ? areas.projects.flatMap(project => project.rows.flatMap(row => row.agents.map(agent => agent.monkey))) : trees.flatMap(treeMonkeys);
  const selected = selectedKey ? pool.find(monkey => monkey.key === selectedKey) : undefined;
  const choose = (next: SwarmViewName) => { lastView = next; setSelectedKey(""); setView(next); };
  const open = (target: NonNullable<SwarmRow["open"]>) => {
    const pathname = target.kind === "mission" ? "/mission/[id]" : target.kind === "team" ? "/team/[id]" : "/goal/[id]";
    router.push({ pathname, params: { id: target.id, machine } });
  };
  const openBoard = (id: string) => router.push({ pathname: "/swarm-team/[id]", params: { id, machine } });
  const openSession = (id: string) => { setSelectedKey(""); router.push({ pathname: "/session/[id]", params: { id, machine } }); };
  const openTree = (tree: Tree) => tree.kind === "solo" ? undefined : tree.kind === "mission" ? () => open({ kind: "mission", id: tree.id }) : () => openBoard(tree.id);
  const pressMonkey = (monkey: Monkey) => {
    const target = monkeyTarget(monkey.agent, decisions.available);
    if (!target) setSelectedKey(monkey.key);
    else if (target.kind === "decisions") router.push({ pathname: "/decisions", params: { machine } });
    else openSession(target.id);
  };

  return <SafeAreaView edges={["top", "left", "right"]} style={s.safe}>
    <View style={s.fill}>
      <View style={s.header}>
        <Text style={s.machine} numberOfLines={1}>{machineName(connection)}</Text>
        <FeedStatus online={feed.online} loading={feed.loading} seen={feed.seen} stale={feed.stale} behind={feed.behind} />
      </View>
      <FrameClock active={focused && reduced === false && model.totals.agents > 0}>
        <ScrollView ref={scroll} style={s.fill} contentContainerStyle={s.content}
          refreshControl={<RefreshControl refreshing={feed.refreshing} onRefresh={feed.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
          <View style={s.hero}>
            <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
              <MonkeySprite kind="orchestrator" fur={0} state={mascotState(model)} pixel={4} />
            </View>
            <View style={s.heroText}>
              <Text style={s.title} accessibilityRole="header">Swarm</Text>
              <Text style={s.subtitle}>{heroLine(feed.view, model)}</Text>
            </View>
          </View>
          {resources && resources !== NOT_SHARED ? <MachineLine resources={resources} /> : null}
          {showsTotals(feed.view) ? <View style={s.strip}>
            {stateCounts(model).map(item => <View key={item.state} accessible accessibilityLabel={`${item.count} ${item.label}`} style={s.pill}>
              <Text style={[s.mark, { color: markColor(item.state, palette) }]}>{STATE_MARK[item.state].mark}</Text>
              <Text style={s.pillCount}>{item.count}</Text>
              <Text style={s.pillLabel}>{item.label}</Text>
            </View>)}
          </View> : null}
          {decisions.available ? <Pressable accessibilityRole="button" accessibilityLabel={queueEntryLabel(decisions.count)}
            onPress={() => router.push({ pathname: "/decisions", params: { machine } })} style={({ pressed }) => [s.queue, pressed && s.pressed]}>
            <Text style={[s.queueText, decisions.count ? s.hotText : null]}>{queueEntryLabel(decisions.count)}</Text>
            <Glyph name="forward" size={12} color={palette.mutedInk} />
          </Pressable> : null}
          <HaltBanner connection={connection} place="screen" role={me?.role} online={feed.reachable} names={projectName} style={s.banner} />
          <FuseBanner connection={connection} role={me?.role} online={feed.reachable} names={projectName} style={s.banner} />
          <ViewSwitch value={view} onChange={choose} />
          <FeedNote text={feed.notes.teams} />
          <FeedNote text={feed.notes.missions} />
          <RowGroup title="Missions waiting on you" rows={held} onOpen={open} />
          {trees.map(tree => <TreeCard key={tree.key} tree={tree} width={Math.max(120, width - CONTENT_INSET)} onOpen={openTree(tree)} onOpenTeam={openBoard} onPressMonkey={pressMonkey} />)}
          {lanes && model.live.length ? <LanesView lanes={lanes} width={Math.max(120, width - CONTENT_INSET)} onOpenTeam={openBoard} onPressMonkey={pressMonkey}
            onJump={y => scroll.current?.scrollTo({ y: Math.max(0, y - 8), animated: reduced === false })} /> : null}
          {areas && model.live.length ? <GraphView areas={areas} maps={code.maps} onOpenSession={openSession}
            state={{ available: contextAvailable, unshared: code.unshared, failing: code.failing, reading: code.reading }} /> : null}
          {nothing ? <Text style={s.empty}>{nothing}</Text> : null}
          {view === "cards" ? <>
            <RowGroup title="Goals" rows={goalRows(feed.goals)} onOpen={open} />
            <FeedNote text={feed.notes.goals} />
            <RowGroup title="Routines" rows={routineRows(feed.routines ?? [])} onOpen={open} />
            <FeedNote text={feed.notes.routines} />
            {feed.routines === null ? <Text style={s.aside}>This host does not share its routines with the phone yet.</Text> : null}
          </> : null}
          {view !== "graph" ? <RowGroup title="Quiet" rows={quietRows(model, now)} footer={model.quietOlder ? `${model.quietOlder} older not shown` : undefined} onOpen={open} /> : null}
        </ScrollView>
      </FrameClock>
      <FloatingNotice position="top" offset={54}
        message={!feed.stale ? null : feed.loaded ? "Offline · showing the last received swarm. Agents may still be running." : "Can't reach this machine."} />
    </View>
    <MonkeySheet monkey={selected} onClose={() => setSelectedKey("")} onOpenSession={openSession} />
  </SafeAreaView>;
}
