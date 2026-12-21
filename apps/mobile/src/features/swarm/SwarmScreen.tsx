import { useMemo, useRef, useState } from "react";
import { Pressable, RefreshControl, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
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
import {
  buildTrees, emptyLine, goalRows, heldRows, heroLine, monkeyTarget, quietRows, routineRows, showsTotals, stateCounts, treeMonkeys,
  type Monkey, type SwarmRow, type Tree,
} from "./model";
import { AgentIcon, MonkeySheet } from "./Monkey";
import { useReduceMotion } from "./motion";
import { resourceLine } from "./resources";
import { useSwarmTheme } from "./styles";
import { SwarmIcon } from "./SwarmIcon";
import { TreeCard } from "./TreeCard";
import { useCodeContext, useResources } from "./useCodeContext";
import { useSwarm } from "./useSwarm";

const CONTENT_INSET = 32;
let lastView: SwarmViewName = "cards";

function machineName(connection: Connection): string {
  if (connection.label) return connection.label;
  try { return new URL(connection.url).host; } catch { return "Machine"; }
}

export function RowGroup({ title, rows, footer, collapsible, onOpen }: { title: string; rows: SwarmRow[]; footer?: string; collapsible?: boolean; onOpen: (target: NonNullable<SwarmRow["open"]>) => void }) {
  const { palette, s } = useSwarmTheme();
  const [expanded, setExpanded] = useState(false);
  if (!rows.length) return null;
  const canCollapse = collapsible && rows.some(row => row.tone !== "hot");
  const visible = canCollapse && !expanded ? rows.filter(row => row.tone === "hot") : rows;
  return <View>
    {canCollapse
      ? <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
        style={({ pressed }) => [s.disclosure, s.banner, pressed && s.pressed]}>
        <Text style={s.headingTitle}>{title}</Text>
        <Text style={s.headingCount}>{rows.length}</Text>
        <View style={s.sectionEnd}><Glyph name={expanded ? "up" : "down"} size={12} color={palette.mutedInk} /></View>
      </Pressable>
      : <View style={s.heading} accessibilityRole="header">
        <Text style={s.headingTitle}>{title}</Text>
        <Text style={s.headingCount}>{rows.length}</Text>
      </View>}
    {visible.map(row => {
      const target = row.open;
      const tint = row.tone === "hot" ? palette.hot : palette.mutedInk;
      const body = <>
        <View style={s.rowIcon}>
          <SwarmIcon name={row.kind} size={19} color={tint} />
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
    {footer && (!canCollapse || expanded) ? <Text style={s.aside}>{footer}</Text> : null}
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
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [view, setView] = useState<SwarmViewName>(lastView);
  const scroll = useRef<ScrollView>(null);
  const { model, me } = feed;
  const now = Math.max(feed.at, clock);
  const resources = useResources(connection);
  const machineResources = resources && resources !== NOT_SHARED ? resources : undefined;
  const highResources = machineResources ? resourceLine(machineResources).parts.filter(part => part.high) : [];
  const totalsAvailable = showsTotals(feed.view);
  const counts = totalsAvailable ? stateCounts(model).filter(item => item.count > 0) : [];
  const faults = totalsAvailable ? model.totals.byState.fault : 0;
  const waiting = totalsAvailable && (!decisions.available || decisions.count !== model.totals.waitingOnPerson)
    ? model.totals.waitingOnPerson : 0;
  const totalsLine = totalsAvailable
    ? `${model.totals.agents} ${model.totals.agents === 1 ? "agent" : "agents"}${feed.view === "last-known" ? " · last known" : ""}`
    : heroLine(feed.view, model);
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
      <ScrollView ref={scroll} style={s.fill} contentContainerStyle={s.content}
        refreshControl={<RefreshControl refreshing={feed.refreshing} onRefresh={feed.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
        <View style={s.summary}>
          <View style={s.toolbar}>
            <Text style={s.title} accessibilityRole="header">Swarm</Text>
            <ViewSwitch value={view} onChange={choose} />
          </View>
          <View style={s.toolbar}>
            <Text style={[s.subtitle, { flex: 1 }]}>
              {totalsLine}
              {faults ? <Text style={s.hotText}>{` · ${faults} ${faults === 1 ? "fault" : "faults"}`}</Text> : null}
              {waiting ? <Text style={s.hotText}>{` · ${waiting} ${waiting === 1 ? "needs" : "need"} you`}</Text> : null}
            </Text>
            {decisions.available ? <Pressable accessibilityRole="button" accessibilityLabel={queueEntryLabel(decisions.count)}
              onPress={() => router.push({ pathname: "/decisions", params: { machine } })} style={({ pressed }) => [s.queue, pressed && s.pressed]}>
              <SwarmIcon name="decisions" color={decisions.count ? palette.hot : palette.mutedInk} />
              <Text style={[s.queueText, decisions.count ? s.hotText : null]}>Decisions{decisions.count !== undefined ? ` ${decisions.count}` : ""}</Text>
            </Pressable> : null}
          </View>
        </View>
        <HaltBanner connection={connection} place="screen" role={me?.role} online={feed.reachable} names={projectName} style={s.banner} />
        <FuseBanner connection={connection} role={me?.role} online={feed.reachable} names={projectName} style={s.banner} />
        {highResources.length ? <Text accessibilityLiveRegion="polite" style={[s.subtitle, s.banner, s.hotText]}>
          {highResources.map(part => part.text).join(" · ")}
        </Text> : null}
        <FeedNote text={feed.notes.teams} />
        <FeedNote text={feed.notes.missions} />
        <RowGroup title="Held missions" rows={held} onOpen={open} />
        {trees.map(tree => <TreeCard key={tree.key} tree={tree} width={Math.max(120, width - CONTENT_INSET)} onOpen={openTree(tree)} onOpenTeam={openBoard} onPressMonkey={pressMonkey} />)}
        {lanes && model.live.length ? <LanesView lanes={lanes} width={Math.max(120, width - CONTENT_INSET)} onOpenTeam={openBoard} onPressMonkey={pressMonkey}
          onJump={y => scroll.current?.scrollTo({ y: Math.max(0, y - 8), animated: reduced === false })} /> : null}
        {areas && model.live.length ? <GraphView areas={areas} maps={code.maps} onOpenSession={openSession}
          state={{ available: contextAvailable, unshared: code.unshared, failing: code.failing, reading: code.reading }} /> : null}
        {nothing ? <Text style={s.empty}>{nothing}</Text> : null}
        {view === "cards" ? <>
          <RowGroup title="Goals" rows={goalRows(feed.goals)} collapsible onOpen={open} />
          <FeedNote text={feed.notes.goals} />
          <RowGroup title="Routines" rows={routineRows(feed.routines ?? [])} collapsible onOpen={open} />
          <FeedNote text={feed.notes.routines} />
          {feed.routines === null ? <Text style={s.aside}>This host does not share its routines with the phone yet.</Text> : null}
        </> : null}
        {view !== "graph" ? <RowGroup title="Quiet" rows={quietRows(model, now)} collapsible footer={model.quietOlder ? `${model.quietOlder} older not shown` : undefined} onOpen={open} /> : null}
        {counts.length || machineResources ? <View style={s.banner}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: detailsOpen }} onPress={() => setDetailsOpen(value => !value)}
            style={({ pressed }) => [s.disclosure, pressed && s.pressed]}>
            <Text style={s.headingTitle}>Swarm details</Text>
            <View style={s.sectionEnd}><Glyph name={detailsOpen ? "up" : "down"} size={12} color={palette.mutedInk} /></View>
          </Pressable>
          {detailsOpen ? <>
            {counts.length ? <View style={s.legend}>
              {counts.map(item => <View key={item.state} style={s.inline}>
                <AgentIcon state={item.state} />
                <Text style={s.subtitle}>{item.count} {item.label}</Text>
              </View>)}
            </View> : null}
            {machineResources ? <MachineLine resources={machineResources} /> : null}
          </> : null}
        </View> : null}
      </ScrollView>
      <FloatingNotice position="top" offset={54}
        message={!feed.stale ? null : feed.loaded ? "Offline · showing the last received swarm. Agents may still be running." : "Can't reach this machine."} />
    </View>
    <MonkeySheet monkey={selected} onClose={() => setSelectedKey("")} onOpenSession={openSession} />
  </SafeAreaView>;
}
