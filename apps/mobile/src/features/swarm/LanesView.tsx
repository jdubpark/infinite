import { useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { Stage, SwarmModel } from "@infinite/attention/swarm";
import { Glyph } from "../../components/Icon";
import { Sheet, SheetRow } from "../../components/Glass";
import { theme } from "../../theme";
import { sectionLine, stopLabel, type LaneUnit, type Lanes } from "./lanes";
import { Roster } from "./Monkey";
import type { Monkey } from "./model";
import { resourceLine, type MachineResources } from "./resources";
import { useSwarmTheme } from "./styles";
import { SwarmIcon } from "./SwarmIcon";
import { StageDots, WaitingCount, WaitNote } from "./TreeCard";

export type SwarmViewName = "cards" | "lanes" | "graph";
const VIEWS: { value: SwarmViewName; label: string }[] = [{ value: "cards", label: "Cards" }, { value: "lanes", label: "Lanes" }, { value: "graph", label: "Graph" }];

export function ViewSwitch({ value, onChange }: { value: SwarmViewName; onChange: (value: SwarmViewName) => void }) {
  const { palette, s } = useSwarmTheme();
  const [open, setOpen] = useState(false);
  const label = VIEWS.find(view => view.value === value)?.label;
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={`${label} view`} accessibilityHint="Change Swarm view"
      accessibilityState={{ expanded: open }} onPress={() => setOpen(true)} style={({ pressed }) => [s.viewChoice, pressed && s.pressed]}>
      <SwarmIcon name={value} size={theme.icon.action} color={palette.ink} />
      <Text style={s.viewLabel}>{label}</Text>
      <Glyph name="down" size={theme.icon.inline} color={palette.mutedInk} />
    </Pressable>
    <Sheet visible={open} onClose={() => setOpen(false)} title="Swarm view">
      <ScrollView>
        {VIEWS.map(view => <SheetRow key={view.value} label={view.label} selected={view.value === value}
          icon={<SwarmIcon name={view.value} size={theme.icon.tab} color={theme.colors.ink} />}
          onPress={() => { setOpen(false); onChange(view.value); }} />)}
      </ScrollView>
    </Sheet>
  </>;
}

export function MachineLine({ resources }: { resources: MachineResources }) {
  const { palette, s } = useSwarmTheme();
  const line = resourceLine(resources);
  return <View accessible accessibilityLabel={line.spoken} style={s.machineLine}>
    {line.parts.map(part => <Text key={part.key} style={[s.machinePart, part.high && { color: palette.hot, fontWeight: "600" }]}>{part.text}</Text>)}
  </View>;
}

type PressMonkey = (monkey: Monkey) => void;

function LaneCard({ unit, waitsOn, width, fontScale, onOpenTeam, onPressMonkey }: { unit: LaneUnit; waitsOn: SwarmModel["waitsOn"]; width: number; fontScale: number; onOpenTeam: (teamId: string) => void; onPressMonkey: PressMonkey }) {
  const { palette, s } = useSwarmTheme();
  const spoken = [`Open team ${unit.title}`, unit.context, unit.trackLabel, unit.facts, unit.cost?.spoken, unit.waiting ? `${unit.waiting} waiting on ${waitsOn}` : ""].filter(Boolean).join(", ");
  return <View style={s.lane}>
    <Pressable accessibilityRole="button" accessibilityLabel={spoken} onPress={() => onOpenTeam(unit.teamId)} style={({ pressed }) => [s.headMain, pressed && s.pressed]}>
      <View style={s.titleRow}>
        <SwarmIcon name="team" size={theme.icon.action} color={palette.ink} />
        <Text style={s.cardTitle} numberOfLines={2}>{unit.title}</Text>
        <WaitingCount count={unit.waiting} waitsOn={waitsOn} />
        <Glyph name="forward" size={theme.icon.inline} color={palette.mutedInk} />
      </View>
      <View style={s.detailRow}>
        <Text style={s.detail} numberOfLines={2}>{unit.context}</Text>
        <StageDots track={unit.track} label={unit.trackLabel} />
      </View>
      {unit.facts || unit.cost ? <View style={s.detailRow}>
        {unit.facts ? <Text style={s.detail} numberOfLines={2}>{unit.facts}</Text> : null}
        {unit.cost ? <Text style={s.cost}>{unit.cost.text}</Text> : null}
      </View> : null}
    </Pressable>
    {unit.note ? <WaitNote note={unit.note} /> : null}
    <Roster monkeys={unit.monkeys} width={width} fontScale={fontScale} onPress={onPressMonkey} />
  </View>;
}

export function LanesView({ lanes, waitsOn, width, fontScale, onOpenTeam, onPressMonkey, onJump }: {
  lanes: Lanes; waitsOn: SwarmModel["waitsOn"]; width: number; fontScale: number; onOpenTeam: (teamId: string) => void; onPressMonkey: PressMonkey; onJump: (y: number) => void;
}) {
  const { palette, s } = useSwarmTheme();
  const base = useRef(0);
  const offsets = useRef(new Map<Stage, number>());
  const jump = (stage: Stage) => {
    const y = offsets.current.get(stage);
    if (y !== undefined) onJump(base.current + y);
  };
  return <View onLayout={event => { base.current = event.nativeEvent.layout.y; }}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.stops}>
      {lanes.stops.map(stop => <Pressable key={stop.stage} accessibilityRole="button" accessibilityLabel={stopLabel(stop, waitsOn)} accessibilityState={{ disabled: !stop.units }}
        disabled={!stop.units} onPress={() => jump(stop.stage)}
        style={({ pressed }) => [s.stop, !stop.units && s.stopEmpty, pressed && s.pressed]}>
        <Text style={s.stopCount}>{stop.units}</Text>
        <View style={s.inline}>
          {stop.waiting > 0 ? <SwarmIcon name="needs-you" color={palette.hot} size={theme.icon.small} /> : null}
          <Text style={[s.stopLabel, stop.waiting > 0 && s.hotText]} numberOfLines={1}>{stop.label}</Text>
        </View>
      </Pressable>)}
    </ScrollView>
    {lanes.loose.length ? <View>
      <View style={s.heading} accessibilityRole="header">
        <Text style={s.headingTitle}>Coordinators and solo sessions</Text>
        <Text style={s.headingCount}>{lanes.loose.length}</Text>
      </View>
      <Roster monkeys={lanes.loose} width={width} fontScale={fontScale} onPress={onPressMonkey} />
    </View> : null}
    {lanes.sections.map(section => <View key={section.stage} onLayout={event => { offsets.current.set(section.stage, event.nativeEvent.layout.y); }}>
      <View style={s.heading} accessible accessibilityRole="header" accessibilityLabel={`${section.title}, ${sectionLine(section, waitsOn)}`}>
        <Text style={s.headingTitle}>{section.title}</Text>
        <Text style={s.headingCount}>{section.units.length}</Text>
        <WaitingCount count={section.waiting} waitsOn={waitsOn} />
      </View>
      {section.units.map(unit => <LaneCard key={unit.key} unit={unit} waitsOn={waitsOn} width={width} fontScale={fontScale} onOpenTeam={onOpenTeam} onPressMonkey={onPressMonkey} />)}
    </View>)}
    {lanes.ghosts.length ? <View>
      <View style={s.heading} accessibilityRole="header">
        <Text style={s.headingTitle}>Not started</Text>
        <Text style={s.headingCount}>{lanes.ghosts.length}</Text>
      </View>
      {lanes.ghosts.map(ghost => <View key={ghost.key} accessible accessibilityLabel={`${ghost.title}, ${ghost.detail}`} style={s.row}>
        <View style={s.rowMain}>
          <Text style={s.rowTitle} numberOfLines={2}>{ghost.title}</Text>
          <Text style={s.rowDetail} numberOfLines={2}>{ghost.detail}</Text>
        </View>
      </View>)}
    </View> : null}
  </View>;
}
