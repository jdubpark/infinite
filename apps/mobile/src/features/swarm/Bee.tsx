import { useContext } from "react";
import { Animated, Pressable, Text, View } from "react-native";
import Svg, { Circle, Ellipse, Line, Path, Rect } from "react-native-svg";
import type { Agent } from "@infinite/attention/swarm";
import {
  BEE_INK, BEE_LOOK, BODY, CELL_H, CELL_W, CROWN, HONEY_POT, ROLE_COLOR, STATE_COLOR, beeFlaps, cellPath, combLayout, stripePath, wingPath,
  type BeeEyes, type BeeMark, type BeeMouth, type SwarmPalette,
} from "./look";
import { beeLabel } from "./model";
import { WingBeat } from "./motion";
import { useSwarmTheme } from "./styles";

const VIEW_BOX = `0 0 ${CELL_W} ${CELL_H}`;
const EYE_Y = 28;
const EYES = [BODY.cx - 4.7, BODY.cx + 4.7] as const;
const STRIPES = [stripePath(36, 38.6), stripePath(40.8, 43)] as const;
const UP_WINGS = [wingPath(-1, "up"), wingPath(1, "up")] as const;
const DROOP_WINGS = [wingPath(-1, "droop"), wingPath(1, "droop")] as const;
const FEELERS = [
  { stem: "M25 20.6Q23.6 15.6 20.6 14.2", x: 20.6 },
  { stem: "M33 20.6Q34.4 15.6 37.4 14.2", x: 37.4 },
] as const;
const CROWN_PATH = "M24.2 19.6L23.4 13.8L26.6 16.4L29 12.6L31.4 16.4L34.6 13.8L33.8 19.6Z";
const JAR_PATH = "M41.6 38.8H51.4V44.2A3 3 0 0 1 48.4 47.2H44.6A3 3 0 0 1 41.6 44.2Z";

function Wings({ paths, palette }: { paths: readonly [string, string]; palette: SwarmPalette }) {
  return <>
    {paths.map(path => <Path key={path} d={path} fill={palette.wing} stroke={palette.wingRim} strokeWidth={0.9} />)}
  </>;
}

function Eyes({ kind }: { kind: BeeEyes }) {
  return <>
    {EYES.map(x => {
      switch (kind) {
        case "dot": return <Circle key={x} cx={x} cy={EYE_Y} r={1.7} fill={BEE_INK} />;
        case "speck": return <Circle key={x} cx={x} cy={EYE_Y} r={1.1} fill={BEE_INK} />;
        case "wide": return <Circle key={x} cx={x} cy={EYE_Y} r={2.6} fill="#ffffff" stroke={BEE_INK} strokeWidth={0.9} />;
        case "sleepy": return <Path key={x} d={`M${x - 2.2} ${EYE_Y}Q${x} ${EYE_Y + 1.9} ${x + 2.2} ${EYE_Y}`} fill="none" stroke={BEE_INK} strokeWidth={1.3} strokeLinecap="round" />;
        case "glad": return <Path key={x} d={`M${x - 2.2} ${EYE_Y + 0.8}Q${x} ${EYE_Y - 2.2} ${x + 2.2} ${EYE_Y + 0.8}`} fill="none" stroke={BEE_INK} strokeWidth={1.3} strokeLinecap="round" />;
        case "cross": return <Path key={x} d={`M${x - 1.8} ${EYE_Y - 1.8}L${x + 1.8} ${EYE_Y + 1.8}M${x + 1.8} ${EYE_Y - 1.8}L${x - 1.8} ${EYE_Y + 1.8}`} fill="none" stroke={BEE_INK} strokeWidth={1.3} strokeLinecap="round" />;
      }
    })}
    {kind === "wide" ? EYES.map(x => <Circle key={`pupil-${x}`} cx={x} cy={EYE_Y} r={1.1} fill={BEE_INK} />) : null}
  </>;
}

function Mouth({ kind }: { kind: BeeMouth }) {
  const x = BODY.cx;
  switch (kind) {
    case "smile": return <Path d={`M${x - 3} 31.6Q${x} 34.4 ${x + 3} 31.6`} fill="none" stroke={BEE_INK} strokeWidth={1.3} strokeLinecap="round" />;
    case "frown": return <Path d={`M${x - 3} 33.6Q${x} 31 ${x + 3} 33.6`} fill="none" stroke={BEE_INK} strokeWidth={1.3} strokeLinecap="round" />;
    case "flat": return <Line x1={x - 2.4} y1={32.6} x2={x + 2.4} y2={32.6} stroke={BEE_INK} strokeWidth={1.3} strokeLinecap="round" />;
    case "gasp": return <Ellipse cx={x} cy={32.8} rx={1.7} ry={2.1} fill={BEE_INK} />;
  }
}

function Mark({ kind, palette }: { kind: BeeMark; palette: SwarmPalette }) {
  switch (kind) {
    case "alert": return <>
      <Circle cx={45} cy={15.5} r={6.2} fill={STATE_COLOR["needs-you"]} stroke="#ffffff" strokeWidth={1.4} />
      <Line x1={45} y1={12.2} x2={45} y2={16.2} stroke="#ffffff" strokeWidth={1.8} strokeLinecap="round" />
      <Circle cx={45} cy={18.9} r={1} fill="#ffffff" />
    </>;
    case "honey": return <>
      <Path d={JAR_PATH} fill={HONEY_POT.jar} stroke={BEE_INK} strokeWidth={0.9} />
      <Rect x={40.8} y={36.4} width={11.4} height={2.8} rx={1.2} fill={HONEY_POT.rim} stroke={BEE_INK} strokeWidth={0.8} />
      <Line x1={44.4} y1={41} x2={44.4} y2={43.4} stroke={HONEY_POT.shine} strokeWidth={1.2} strokeLinecap="round" />
    </>;
    case "doze": return <Path d="M41.6 11.4H46.2L41.6 16.4H46.2" fill="none" stroke={palette.ink} strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" />;
  }
}

export function Bee({ agent, x, y, index, onPress }: { agent: Agent; x: number; y: number; index: number; onPress?: () => void }) {
  const { palette, scheme, s } = useSwarmTheme();
  const beat = useContext(WingBeat);
  const look = BEE_LOOK[agent.state];
  const scale = beat && beeFlaps(agent) ? beat[index % 2] : undefined;
  const label = beeLabel(agent);
  const queen = agent.role === "MC";
  const figure = <>
    {scale ? <Animated.View pointerEvents="none" style={[s.layer, { transform: [{ scaleX: scale }] }]}>
      <Svg key={scheme} pointerEvents="none" width={CELL_W} height={CELL_H} viewBox={VIEW_BOX}><Wings paths={UP_WINGS} palette={palette} /></Svg>
    </Animated.View> : null}
    <Svg key={`${agent.state}/${agent.role}/${scheme}/${scale ? "flap" : "still"}`} pointerEvents="none" style={s.layer} width={CELL_W} height={CELL_H} viewBox={VIEW_BOX}>
      {scale ? null : <Wings paths={look.wings === "droop" ? DROOP_WINGS : UP_WINGS} palette={palette} />}
      {queen ? <Path d={CROWN_PATH} fill={CROWN} stroke={BEE_INK} strokeWidth={0.9} strokeLinejoin="round" /> : FEELERS.map(feeler => <Path key={feeler.x} d={feeler.stem} fill="none" stroke={palette.ink} strokeWidth={1.2} strokeLinecap="round" />)}
      {queen ? null : FEELERS.map(feeler => <Circle key={`tip-${feeler.x}`} cx={feeler.x} cy={14.2} r={1.4} fill={palette.ink} />)}
      <Ellipse cx={BODY.cx} cy={BODY.cy} rx={BODY.rx} ry={BODY.ry} fill={STATE_COLOR[agent.state]} stroke={BEE_INK} strokeWidth={1.4} />
      {STRIPES.map(stripe => <Path key={stripe} d={stripe} fill={BEE_INK} />)}
      <Eyes kind={look.eyes} />
      <Mouth kind={look.mouth} />
      {look.mark ? <Mark kind={look.mark} palette={palette} /> : null}
    </Svg>
    <View pointerEvents="none" style={s.chipSlot}>
      <View style={[s.chip, { backgroundColor: ROLE_COLOR[agent.role] }]}>
        <Text style={s.chipText} maxFontSizeMultiplier={1.2}>{agent.role}</Text>
      </View>
    </View>
  </>;
  const frame = [s.bee, { left: x, top: y }, agent.earlier && s.earlier];
  return onPress
    ? <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={({ pressed }) => [...frame, pressed && s.pressed]}>{figure}</Pressable>
    : <View accessible accessibilityRole="image" accessibilityLabel={label} style={frame}>{figure}</View>;
}

export function Comb({ bees, width, onPressBee }: { bees: Agent[]; width: number; onPressBee: (agent: Agent) => (() => void) | undefined }) {
  const { palette, scheme } = useSwarmTheme();
  const comb = combLayout(bees.length, width);
  if (!bees.length) return null;
  return <View style={{ width: comb.width, height: comb.height }}>
    <Svg key={`${scheme}/${comb.width}/${bees.map(bee => bee.state === "needs-you" ? "!" : ".").join("")}`} pointerEvents="none" width={comb.width} height={comb.height} viewBox={`0 0 ${comb.width} ${comb.height}`}>
      {comb.cells.map((cell, index) => {
        const hot = bees[index]?.state === "needs-you";
        return <Path key={`${cell.x}/${cell.y}`} d={cellPath(cell.x, cell.y)} fill={hot ? palette.cellHot : palette.cell} stroke={hot ? palette.cellHotRim : palette.cellRim} strokeWidth={1} strokeLinejoin="round" />;
      })}
    </Svg>
    {bees.map((bee, index) => {
      const cell = comb.cells[index];
      return cell ? <Bee key={bee.id} agent={bee} x={cell.x} y={cell.y} index={index} onPress={onPressBee(bee)} /> : null;
    })}
  </View>;
}

export function HiveGlyph({ size = 20, color, filled = false }: { size?: number; color: string; filled?: boolean }) {
  return <Svg key={`${color}/${filled}`} width={size} height={size} viewBox="0 0 20 20">
    <Path d="M10 1.8L17.1 5.9V14.1L10 18.2L2.9 14.1V5.9Z" fill={filled ? color : "none"} stroke={color} strokeWidth={1.7} strokeLinejoin="round" />
    {filled ? null : <Path d="M6.4 8.4H13.6M6.4 11.6H13.6" fill="none" stroke={color} strokeWidth={1.5} strokeLinecap="round" />}
  </Svg>;
}

export function LoopGlyph({ size = 18, color }: { size?: number; color: string }) {
  return <Svg key={color} width={size} height={size} viewBox="0 0 20 20">
    <Path d="M14.3 6.4A5.6 5.6 0 1 0 15.6 10" fill="none" stroke={color} strokeWidth={1.7} strokeLinecap="round" />
    <Path d="M14.6 3V6.6H11" fill="none" stroke={color} strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" />
  </Svg>;
}
