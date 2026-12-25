import { useState } from "react";
import { Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";
import type { AgentState } from "@infinite/attention/swarm";
import { Glyph } from "../../components/Icon";
import { Sheet, SheetRow } from "../../components/Glass";
import { theme } from "../../theme";
import { SEAT, seatRows, seatSpan } from "./look";
import { foldedLabel, monkeyFacts, monkeyLabel, seatName, seating, type Folded, type Monkey } from "./model";
import { sheetStyles, useSwarmTheme } from "./styles";
import { SwarmIcon } from "./SwarmIcon";

export function AgentIcon({ state }: { state: AgentState }) {
  const { palette } = useSwarmTheme();
  const tint = state === "needs-you" || state === "fault" ? palette.hot
    : state === "working" || state === "in-review" ? palette.reached : palette.mutedInk;
  return <SwarmIcon name={state} color={tint} />;
}

function Seat({ monkey, span, fontScale, onPress }: { monkey: Monkey; span: number; fontScale: number; onPress: (monkey: Monkey) => void }) {
  const { s } = useSwarmTheme();
  const { agent } = monkey;
  const hot = agent.state === "needs-you" || agent.state === "fault";
  return <Pressable accessibilityRole="button" accessibilityLabel={monkeyLabel(monkey)} onPress={() => onPress(monkey)}
    style={({ pressed }) => [s.seat, { width: span }, pressed && s.pressed]}>
    <AgentIcon state={agent.state} />
    <Text style={[s.seatName, agent.earlier && s.earlier, hot && s.hotText]} numberOfLines={2}>
      {seatName(monkey, (span - 18 - SEAT.gap - SEAT.pad) / fontScale)}
    </Text>
  </Pressable>;
}

export function Roster({ monkeys, width, onPress }: { monkeys: readonly Monkey[]; width: number; onPress: (monkey: Monkey) => void }) {
  const { palette, s } = useSwarmTheme();
  const [open, setOpen] = useState(false);
  const { fontScale } = useWindowDimensions();
  if (!monkeys.length) return null;
  const { seats, folded } = seating(monkeys);
  const items: (Monkey | Folded)[] = folded ? [...seats, folded, ...(open ? folded.monkeys : [])] : seats;
  const scaledWidth = width / Math.max(1, fontScale);
  const span = seatSpan(scaledWidth) * Math.max(1, fontScale);
  return <View>
    {seatRows(items, scaledWidth).map((row, index) => <View key={index} style={s.seatRow}>
      {row.map(item => "agent" in item
        ? <Seat key={item.key} monkey={item} span={span} fontScale={Math.max(1, fontScale)} onPress={onPress} />
        : <Pressable key="folded" accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={foldedLabel(item, open)}
          onPress={() => setOpen(value => !value)} style={({ pressed }) => [s.seat, { width: span }, pressed && s.pressed]}>
          <Text style={s.foldedText}>{open ? "Less" : `+${item.count}`}</Text>
          <Glyph name={open ? "up" : "down"} size={13} color={palette.mutedInk} />
        </Pressable>)}
    </View>)}
  </View>;
}

export function MonkeySheet({ monkey, onClose, onOpenSession }: { monkey: Monkey | undefined; onClose: () => void; onOpenSession: (sessionId: string) => void }) {
  const sessionId = monkey?.agent.sessionId;
  return <Sheet visible={Boolean(monkey)} onClose={onClose} title={monkey ? monkey.name : ""}>
    {monkey ? <ScrollView style={sheetStyles.scroll}>
      {monkeyFacts(monkey).map(fact => <View key={fact.label} accessible style={sheetStyles.fact}>
        <Text style={sheetStyles.factLabel}>{fact.label}</Text>
        <Text style={sheetStyles.factValue}>{fact.value}</Text>
      </View>)}
      {sessionId ? <SheetRow icon={<SwarmIcon name="solo" color={theme.colors.ink} />} label="Open session" onPress={() => onOpenSession(sessionId)} /> : null}
    </ScrollView> : null}
  </Sheet>;
}
