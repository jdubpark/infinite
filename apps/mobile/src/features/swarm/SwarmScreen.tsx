import { Pressable, RefreshControl, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { useIsFocused, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import type { Agent } from "@infinite/attention/swarm";
import { connectionKey, type Connection } from "../../api/client";
import { useClock } from "../../api/useClock";
import { FloatingNotice } from "../../components/FloatingNotice";
import { LiveStatus } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { FuseBanner } from "../halt/FuseBanner";
import { HaltBanner } from "../halt/HaltBanner";
import { queueEntryLabel } from "../queue/model";
import { useDecisionCount } from "../queue/useDecisionQueue";
import { HiveGlyph, LoopGlyph } from "./Bee";
import { HiveCard } from "./HiveCard";
import { CELL_W, STATE_COLOR } from "./look";
import { anyFlapping, beeTarget, buildHives, goalRows, heldRows, quietRows, routineRows, stateCounts, swarmSummary, type Hive, type SwarmRow } from "./model";
import { useReduceMotion, useWingBeat, WingBeat } from "./motion";
import { useSwarmTheme } from "./styles";
import { useSwarm } from "./useSwarm";

const CONTENT_INSET = 58;

function machineName(connection: Connection): string {
  if (connection.label) return connection.label;
  try { return new URL(connection.url).host; } catch { return "Machine"; }
}

function RowGroup({ title, rows, footer, onOpen }: { title: string; rows: SwarmRow[]; footer?: string; onOpen: (target: NonNullable<SwarmRow["open"]>) => void }) {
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
          {row.kind === "goal" ? <Glyph name="target" size={17} color={tint} />
            : row.kind === "routine" ? <LoopGlyph size={18} color={tint} />
              : <HiveGlyph size={18} color={tint} filled={row.kind === "mission"} />}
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
  const { model, me } = feed;
  const beat = useWingBeat(focused && reduced === false && anyFlapping(model));
  const projectName = (id: string) => me?.projects?.find(project => project.id === id)?.name;
  const hives = buildHives(model, id => projectName(id) ?? id);
  const held = heldRows(model);
  const quiet = quietRows(model, Math.max(feed.at, clock));
  const open = (target: NonNullable<SwarmRow["open"]>) => {
    const pathname = target.kind === "mission" ? "/mission/[id]" : target.kind === "team" ? "/team/[id]" : "/goal/[id]";
    router.push({ pathname, params: { id: target.id, machine } });
  };
  const openHive = ({ kind, id }: Hive) => kind === "solo" ? undefined : () => open({ kind, id });
  const pressBee = (agent: Agent) => {
    const target = beeTarget(agent, decisions.available);
    if (!target) return undefined;
    return target.kind === "decisions"
      ? () => router.push({ pathname: "/decisions", params: { machine } })
      : () => router.push({ pathname: "/session/[id]", params: { id: target.id, machine } });
  };

  return <SafeAreaView edges={["top", "left", "right"]} style={s.safe}>
    <View style={s.fill}>
      <View style={s.header}>
        <Text style={s.machine} numberOfLines={1}>{machineName(connection)}</Text>
        <LiveStatus online={feed.online} loading={feed.loading} seen={feed.seen} stale={feed.stale} />
      </View>
      <WingBeat.Provider value={beat}>
        <ScrollView style={s.fill} contentContainerStyle={s.content}
          refreshControl={<RefreshControl refreshing={feed.refreshing} onRefresh={feed.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
          <Text style={s.title} accessibilityRole="header">Swarm</Text>
          <Text style={s.subtitle}>{feed.loaded ? swarmSummary(model) : "Reading the swarm…"}</Text>
          {feed.loaded ? <View style={s.strip}>
            {stateCounts(model).map(item => <View key={item.state} accessible accessibilityLabel={`${item.count} ${item.label}`} style={s.pill}>
              <View style={[s.swatch, { backgroundColor: STATE_COLOR[item.state] }]} />
              <Text style={s.pillCount}>{item.count}</Text>
              <Text style={s.pillLabel}>{item.label}</Text>
            </View>)}
          </View> : null}
          {decisions.available ? <Pressable accessibilityRole="button" accessibilityLabel={queueEntryLabel(decisions.count)}
            onPress={() => router.push({ pathname: "/decisions", params: { machine } })} style={({ pressed }) => [s.queue, pressed && s.pressed]}>
            <Text style={[s.queueText, decisions.count ? s.hotText : null]}>{queueEntryLabel(decisions.count)}</Text>
            <Glyph name="forward" size={12} color={palette.mutedInk} />
          </Pressable> : null}
          <HaltBanner connection={connection} place="screen" role={me?.role} online={feed.online} names={projectName} style={s.banner} />
          <FuseBanner connection={connection} role={me?.role} online={feed.online} names={projectName} style={s.banner} />
          <RowGroup title="Missions waiting on you" rows={held} onOpen={open} />
          {hives.map(hive => <HiveCard key={hive.key} hive={hive} width={Math.max(CELL_W, width - CONTENT_INSET)} onPressBee={pressBee} onOpen={openHive(hive)} />)}
          {feed.loaded && !hives.length && !held.length ? <Text style={s.empty}>No agents are running on this machine.</Text> : null}
          <RowGroup title="Goals" rows={goalRows(feed.goals)} onOpen={open} />
          <RowGroup title="Routines" rows={routineRows(feed.routines ?? [])} onOpen={open} />
          {feed.routines === null ? <Text style={s.aside}>This host does not share its routines with the phone yet.</Text> : null}
          <RowGroup title="Quiet" rows={quiet} footer={model.quietOlder ? `${model.quietOlder} older not shown` : undefined} onOpen={open} />
        </ScrollView>
      </WingBeat.Provider>
      <FloatingNotice position="top" offset={54}
        message={!feed.stale ? null : feed.loaded ? "Offline · showing the last received swarm. Agents may still be running." : "Can't reach this machine."} />
    </View>
  </SafeAreaView>;
}
