import { memo, useContext, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { MONKEY_COLORS, STATE_MARK, type AgentState, type MonkeyKind, type MonkeySize } from "@infinite/attention/swarm";
import { Sheet, SheetRow } from "../../components/Glass";
import { PIXEL_INK, SEAT, furInk, markColor, monkeySprite, nameRoom, rgbHex, seatRows, seatSpan, spriteBlinks, type PixelRun } from "./look";
import { foldedLabel, foldedLine, monkeyFacts, monkeyLabel, monkeyTitle, seatName, seating, type Folded, type Monkey } from "./model";
import { Frame } from "./motion";
import { sheetStyles, useSwarmTheme } from "./styles";

type SpriteProps = { kind: MonkeyKind; fur: number; state: AgentState; pixel: number; size?: MonkeySize };

function Pixels({ runs, columns, rows, pixel, tint }: { runs: readonly PixelRun[]; columns: number; rows: number; pixel: number; tint?: string }) {
  return <Svg pointerEvents="none" width={columns * pixel} height={rows * pixel} viewBox={`0 0 ${columns} ${rows}`}>
    {runs.map(run => <Rect key={`${run.x}/${run.y}`} x={run.x} y={run.y} width={run.width} height={run.height} fill={tint ?? run.fill} />)}
  </Svg>;
}

const Still = memo(function Still({ kind, fur, state, pixel, phase, size = "large" }: SpriteProps & { phase: number }) {
  const sprite = monkeySprite(kind, fur, state, phase, size);
  return <Pixels key={`${size}/${kind}/${fur}/${state}/${phase}/${pixel}`} runs={sprite.runs} columns={sprite.columns} rows={sprite.rows} pixel={pixel} />;
});

function Blinking(props: SpriteProps) {
  const frame = useContext(Frame);
  return <Still {...props} phase={frame % 4 < 2 ? 0 : 2} />;
}

export function MonkeySprite(props: SpriteProps) {
  return spriteBlinks(props.state) ? <Blinking {...props} /> : <Still {...props} phase={0} />;
}

const FACE_INK = new Set([PIXEL_INK, rgbHex(MONKEY_COLORS.highlight)]);

export function MonkeyGlyph({ pixel = 2, color }: { pixel?: number; color: string }) {
  const sprite = monkeySprite("member", 0, "working");
  const runs = useMemo(() => sprite.runs.filter(run => !FACE_INK.has(run.fill)), [sprite]);
  return <Pixels key={`${color}/${pixel}`} runs={runs} columns={sprite.columns} rows={sprite.rows} pixel={pixel} tint={color} />;
}

export function LoopGlyph({ size = 18, color }: { size?: number; color: string }) {
  return <Svg key={color} width={size} height={size} viewBox="0 0 20 20">
    <Path d="M14.3 6.4A5.6 5.6 0 1 0 15.6 10" fill="none" stroke={color} strokeWidth={1.7} strokeLinecap="round" />
    <Path d="M14.6 3V6.6H11" fill="none" stroke={color} strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" />
  </Svg>;
}

export function Seat({ monkey, span, onPress }: { monkey: Monkey; span: number; onPress: (monkey: Monkey) => void }) {
  const { palette, s } = useSwarmTheme();
  const { agent } = monkey;
  const crowned = monkey.kind === "orchestrator";
  return <Pressable accessibilityRole="button" accessibilityLabel={monkeyLabel(monkey)} onPress={() => onPress(monkey)}
    style={({ pressed }) => [s.seat, { width: span }, agent.state === "needs-you" && s.seatHot, agent.earlier && s.earlier, pressed && s.pressed]}>
    <View style={[s.seatArt, { width: SEAT.columns * SEAT.pixel, height: SEAT.rows * SEAT.pixel }]}>
      <MonkeySprite kind={monkey.kind} fur={monkey.fur} state={agent.state} pixel={SEAT.pixel} size="mini" />
    </View>
    <View style={s.seatText}>
      <View style={s.seatNameRow}>
        <Text style={[s.seatName, { color: furInk(monkey.fur, palette) }]} numberOfLines={1}>{seatName(monkey, nameRoom(span, SEAT.pixel, crowned))}</Text>
        {crowned ? <Text style={[s.seatName, s.crown]}>♛</Text> : null}
      </View>
      <Text style={s.seatStatus} numberOfLines={1}>
        <Text style={{ color: markColor(agent.state, palette) }}>{STATE_MARK[agent.state].mark}</Text> {monkey.status}
      </Text>
    </View>
  </Pressable>;
}

function SeatGrid({ monkeys, width, onPress }: { monkeys: readonly Monkey[]; width: number; onPress: (monkey: Monkey) => void }) {
  const { s } = useSwarmTheme();
  const span = seatSpan(width);
  return <View style={s.seats}>
    {seatRows(monkeys, width).map(row => <View key={row[0]!.key} style={s.seatRow}>
      {row.map(monkey => <Seat key={monkey.key} monkey={monkey} span={span} onPress={onPress} />)}
    </View>)}
  </View>;
}

function FoldedRow({ folded, width, onPress }: { folded: Folded; width: number; onPress: (monkey: Monkey) => void }) {
  const { palette, s } = useSwarmTheme();
  const [open, setOpen] = useState(false);
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={foldedLabel(folded, open)}
      onPress={() => setOpen(value => !value)} style={({ pressed }) => [s.folded, pressed && s.pressed]}>
      <Text style={s.foldedMark}>{open ? "▾" : "▸"}</Text>
      <Text style={s.foldedText} numberOfLines={1}>{foldedLine(folded)}</Text>
      <View style={s.roleChips}>
        {folded.roles.slice(0, ROLE_CHIPS).map(item => <Text key={item.role} style={s.roleChip}>{item.count > 1 ? `${item.role} ${item.count}` : item.role}</Text>)}
        {folded.roles.length > ROLE_CHIPS ? <Text style={[s.roleChip, { color: palette.mutedInk }]}>+{folded.roles.length - ROLE_CHIPS}</Text> : null}
      </View>
    </Pressable>
    {open ? <SeatGrid monkeys={folded.monkeys} width={width} onPress={onPress} /> : null}
  </View>;
}

const ROLE_CHIPS = 3;

export function Roster({ monkeys, width, onPress }: { monkeys: readonly Monkey[]; width: number; onPress: (monkey: Monkey) => void }) {
  const { s } = useSwarmTheme();
  if (!monkeys.length) return null;
  const { seats, folded } = seating(monkeys);
  return <View style={s.roster}>
    {seats.length ? <SeatGrid monkeys={seats} width={width} onPress={onPress} /> : null}
    {folded ? <FoldedRow folded={folded} width={width} onPress={onPress} /> : null}
  </View>;
}

export function MonkeySheet({ monkey, onClose, onOpenSession }: { monkey: Monkey | undefined; onClose: () => void; onOpenSession: (sessionId: string) => void }) {
  const sessionId = monkey?.agent.sessionId;
  return <Sheet visible={Boolean(monkey)} onClose={onClose} title={monkey ? monkeyTitle(monkey) : ""}>
    {monkey ? <>
      <View style={sheetStyles.hero}><MonkeySprite kind={monkey.kind} fur={monkey.fur} state={monkey.agent.state} pixel={5} /></View>
      {monkeyFacts(monkey).map(fact => <View key={fact.label} accessible style={sheetStyles.fact}>
        <Text style={sheetStyles.factLabel}>{fact.label}</Text>
        <Text style={sheetStyles.factValue}>{fact.value}</Text>
      </View>)}
      {sessionId ? <SheetRow glyph="terminal" label="Open session" onPress={() => onOpenSession(sessionId)} /> : null}
    </> : null}
  </Sheet>;
}
