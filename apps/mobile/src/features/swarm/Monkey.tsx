import { memo, useContext, useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { MONKEY_COLORS, STATE_MARK, type AgentState, type MonkeyKind } from "@infinite/attention/swarm";
import { Sheet, SheetRow } from "../../components/Glass";
import { PERCH, PIXEL_INK, barkRuns, furInk, leafRuns, markColor, monkeySprite, nameRoom, perchRows, perchSpan, pixelPaths, rgbHex, spriteBlinks, type PixelRun } from "./look";
import { monkeyFacts, monkeyLabel, monkeyTitle, perchName, type Monkey } from "./model";
import { Frame } from "./motion";
import { sheetStyles, useSwarmTheme } from "./styles";

type SpriteProps = { kind: MonkeyKind; fur: number; state: AgentState; pixel: number };

function Pixels({ runs, columns, rows, pixel, tint }: { runs: readonly PixelRun[]; columns: number; rows: number; pixel: number; tint?: string }) {
  return <Svg pointerEvents="none" width={columns * pixel} height={rows * pixel} viewBox={`0 0 ${columns} ${rows}`}>
    {runs.map(run => <Rect key={`${run.x}/${run.y}`} x={run.x} y={run.y} width={run.width} height={run.height} fill={tint ?? run.fill} />)}
  </Svg>;
}

function Strip({ runs, columns, pixel }: { runs: readonly PixelRun[]; columns: number; pixel: number }) {
  return <Svg pointerEvents="none" width={columns * pixel} height={2 * pixel} viewBox={`0 0 ${columns} 2`}>
    {pixelPaths(runs).map(path => <Path key={path.fill} d={path.d} fill={path.fill} />)}
  </Svg>;
}

const Still = memo(function Still({ kind, fur, state, pixel, phase }: SpriteProps & { phase: number }) {
  const sprite = monkeySprite(kind, fur, state, phase);
  return <Pixels key={`${kind}/${fur}/${state}/${phase}/${pixel}`} runs={sprite.runs} columns={sprite.columns} rows={sprite.rows} pixel={pixel} />;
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

function Leaves({ columns, pixel }: { columns: number; pixel: number }) {
  const { s } = useSwarmTheme();
  const phase = (useContext(Frame) >> 1) % MONKEY_COLORS.leaf.length;
  const runs = useMemo(() => leafRuns(columns, phase), [columns, phase]);
  return <View style={s.layer}>
    <Strip key={`${columns}/${pixel}/${phase}`} runs={runs} columns={columns} pixel={pixel} />
  </View>;
}

export const Bark = memo(function Bark({ columns, pixel }: { columns: number; pixel: number }) {
  const { s } = useSwarmTheme();
  const runs = useMemo(() => barkRuns(columns), [columns]);
  return <View style={[s.bark, { width: columns * pixel, height: 2 * pixel }]}>
    <Strip key={`${columns}/${pixel}`} runs={runs} columns={columns} pixel={pixel} />
    <Leaves columns={columns} pixel={pixel} />
  </View>;
});

export function Perch({ monkey, pixel, span, onPress }: { monkey: Monkey; pixel: number; span: number; onPress: (monkey: Monkey) => void }) {
  const { palette, s } = useSwarmTheme();
  const { agent } = monkey;
  const crowned = monkey.kind === "orchestrator";
  return <Pressable accessibilityRole="button" accessibilityLabel={monkeyLabel(monkey)} onPress={() => onPress(monkey)}
    style={({ pressed }) => [s.perch, { width: span }, agent.earlier && s.earlier, pressed && s.pressed]}>
    <View style={[s.perchArt, { width: PERCH.columns * pixel, height: PERCH.rows * pixel }]}>
      <MonkeySprite kind={monkey.kind} fur={monkey.fur} state={agent.state} pixel={pixel} />
    </View>
    <View style={s.perchText}>
      <View style={s.perchNameRow}>
        <Text style={[s.perchName, { color: furInk(monkey.fur, palette) }]} numberOfLines={1}>{perchName(monkey, nameRoom(span, pixel, crowned))}</Text>
        {crowned ? <Text style={[s.perchName, s.crown]}>♛</Text> : null}
      </View>
      <Text style={s.perchStatus} numberOfLines={1}>
        <Text style={{ color: markColor(agent.state, palette) }}>{STATE_MARK[agent.state].mark}</Text> {monkey.status}
      </Text>
      {monkey.seen ? <Text style={s.perchSeen} numberOfLines={1}>{monkey.seen}</Text> : null}
    </View>
  </Pressable>;
}

export function Roster({ monkeys, width, pixel, onPress }: { monkeys: readonly Monkey[]; width: number; pixel: number; onPress: (monkey: Monkey) => void }) {
  const { s } = useSwarmTheme();
  if (!monkeys.length) return null;
  const span = perchSpan(width, pixel);
  return <View style={s.roster}>
    {perchRows(monkeys, width, pixel).map(row => <View key={row[0]!.key}>
      <View style={s.perchRow}>{row.map(monkey => <Perch key={monkey.key} monkey={monkey} pixel={pixel} span={span} onPress={onPress} />)}</View>
      <Bark columns={row.length * span / pixel} pixel={pixel} />
    </View>)}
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
