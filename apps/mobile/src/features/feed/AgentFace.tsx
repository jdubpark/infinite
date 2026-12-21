import { memo, type ReactNode } from "react";
import Svg, { Circle, Ellipse, Line, Path, Rect } from "react-native-svg";
import { FACE_FRAME, agentFaceTraits, type FaceEyes, type FaceHead, type FaceMouth, type FacePalette, type FaceTop } from "./look";

const WHITE = "#FFFFFF";

function headShape(head: FaceHead, fill: string): ReactNode {
  if (head === "round") return <Circle cx={32} cy={38} r={20} fill={fill} />;
  if (head === "squircle") return <Rect x={13} y={18} width={38} height={40} rx={13} fill={fill} />;
  if (head === "egg") return <Ellipse cx={32} cy={39} rx={18} ry={22} fill={fill} />;
  return <Ellipse cx={32} cy={41} rx={22} ry={19} fill={fill} />;
}

function behindHead(top: FaceTop, dy: number, { body, ink, cheek }: FacePalette): ReactNode {
  switch (top) {
    case "cat":
      return (
        <>
          <Path d={`M15 ${27 + dy} L17 ${9 + dy} L29 ${21 + dy} Z`} fill={body} stroke={body} strokeWidth={3} strokeLinejoin="round" />
          <Path d={`M49 ${27 + dy} L47 ${9 + dy} L35 ${21 + dy} Z`} fill={body} stroke={body} strokeWidth={3} strokeLinejoin="round" />
          <Path d={`M18.5 ${22 + dy} L19 ${14 + dy} L25 ${20 + dy} Z`} fill={cheek} />
          <Path d={`M45.5 ${22 + dy} L45 ${14 + dy} L39 ${20 + dy} Z`} fill={cheek} />
        </>
      );
    case "bear":
      return (
        <>
          <Circle cx={17} cy={21 + dy} r={7} fill={body} />
          <Circle cx={47} cy={21 + dy} r={7} fill={body} />
          <Circle cx={17} cy={21 + dy} r={3.4} fill={cheek} />
          <Circle cx={47} cy={21 + dy} r={3.4} fill={cheek} />
        </>
      );
    case "bunny":
      return (
        <>
          <Ellipse cx={24} cy={14 + dy} rx={4.8} ry={11} fill={body} />
          <Ellipse cx={40} cy={14 + dy} rx={4.8} ry={11} fill={body} />
          <Ellipse cx={24} cy={14 + dy} rx={2.2} ry={7} fill={cheek} />
          <Ellipse cx={40} cy={14 + dy} rx={2.2} ry={7} fill={cheek} />
        </>
      );
    case "antenna":
      return (
        <>
          <Line x1={32} y1={20 + dy} x2={32} y2={9 + dy} stroke={ink} strokeWidth={2.4} strokeLinecap="round" />
          <Circle cx={32} cy={7 + dy} r={3.6} fill={cheek} />
        </>
      );
    case "horns":
      return (
        <>
          <Path d={`M19 ${24 + dy} Q16 ${14 + dy} 22 ${9 + dy} Q25 ${16 + dy} 27 ${20 + dy} Z`} fill={cheek} />
          <Path d={`M45 ${24 + dy} Q48 ${14 + dy} 42 ${9 + dy} Q39 ${16 + dy} 37 ${20 + dy} Z`} fill={cheek} />
        </>
      );
    case "sprout":
      return (
        <>
          <Line x1={32} y1={20 + dy} x2={32} y2={12 + dy} stroke="#3E8F4A" strokeWidth={2.2} strokeLinecap="round" />
          <Path d={`M32 ${13 + dy} C26 ${13 + dy} 23 ${9 + dy} 23 ${5 + dy} C29 ${5 + dy} 32 ${9 + dy} 32 ${13 + dy} Z`} fill="#57B36A" />
          <Path d={`M32 ${13 + dy} C38 ${13 + dy} 41 ${9 + dy} 41 ${5 + dy} C35 ${5 + dy} 32 ${9 + dy} 32 ${13 + dy} Z`} fill="#6CC47C" />
        </>
      );
    default:
      return null;
  }
}

function eyeArc(x: number, y: number, up: boolean, ink: string): ReactNode {
  const d = up
    ? `M${x - 3.6} ${y + 1.2} Q${x} ${y - 3.2} ${x + 3.6} ${y + 1.2}`
    : `M${x - 3.6} ${y - 0.5} Q${x} ${y + 3.4} ${x + 3.6} ${y - 0.5}`;
  return <Path d={d} stroke={ink} strokeWidth={2.2} strokeLinecap="round" fill="none" />;
}

function eyeShapes(eyes: FaceEyes, y: number, spread: number, { bg, ink }: FacePalette): ReactNode {
  const left = 32 - spread;
  const right = 32 + spread;
  switch (eyes) {
    case "big":
      return (
        <>
          <Circle cx={left} cy={y} r={5.2} fill={WHITE} />
          <Circle cx={right} cy={y} r={5.2} fill={WHITE} />
          <Circle cx={left + 0.8} cy={y + 0.6} r={2.5} fill={ink} />
          <Circle cx={right + 0.8} cy={y + 0.6} r={2.5} fill={ink} />
          <Circle cx={left + 1.8} cy={y - 0.6} r={0.9} fill={WHITE} />
          <Circle cx={right + 1.8} cy={y - 0.6} r={0.9} fill={WHITE} />
        </>
      );
    case "sleepy":
      return (
        <>
          {eyeArc(left, y, false, ink)}
          {eyeArc(right, y, false, ink)}
        </>
      );
    case "happy":
      return (
        <>
          {eyeArc(left, y, true, ink)}
          {eyeArc(right, y, true, ink)}
        </>
      );
    case "wink":
      return (
        <>
          {eyeArc(left, y, true, ink)}
          <Circle cx={right} cy={y} r={2.7} fill={ink} />
        </>
      );
    case "glasses":
      return (
        <>
          <Circle cx={left} cy={y} r={6} fill="rgba(255,255,255,0.3)" stroke={ink} strokeWidth={1.9} />
          <Circle cx={right} cy={y} r={6} fill="rgba(255,255,255,0.3)" stroke={ink} strokeWidth={1.9} />
          <Line x1={left + 6} y1={y} x2={right - 6} y2={y} stroke={ink} strokeWidth={1.9} strokeLinecap="round" />
          <Circle cx={left} cy={y} r={2.2} fill={ink} />
          <Circle cx={right} cy={y} r={2.2} fill={ink} />
        </>
      );
    case "cyclops":
      return (
        <>
          <Circle cx={32} cy={y - 0.5} r={7.2} fill={WHITE} />
          <Circle cx={32.8} cy={y} r={3.3} fill={ink} />
          <Circle cx={34} cy={y - 1.4} r={1.1} fill={WHITE} />
        </>
      );
    case "visor":
      return (
        <>
          <Rect x={left - 6} y={y - 5} width={2 * spread + 12} height={10} rx={5} fill={ink} />
          <Circle cx={left + 1} cy={y} r={1.9} fill={bg} />
          <Circle cx={right - 1} cy={y} r={1.9} fill={bg} />
        </>
      );
    default:
      return (
        <>
          <Circle cx={left} cy={y} r={2.7} fill={ink} />
          <Circle cx={right} cy={y} r={2.7} fill={ink} />
        </>
      );
  }
}

function mouthShape(mouth: FaceMouth, y: number, { ink, cheek }: FacePalette): ReactNode {
  switch (mouth) {
    case "grin":
      return (
        <>
          <Path d={`M26 ${y - 1.5} Q32 ${y + 6.5} 38 ${y - 1.5} Z`} fill={ink} />
          <Rect x={30} y={y - 1.5} width={4} height={2.3} rx={0.6} fill={WHITE} />
        </>
      );
    case "o":
      return <Circle cx={32} cy={y + 0.5} r={2.7} fill={ink} />;
    case "flat":
      return <Line x1={28} y1={y} x2={36} y2={y} stroke={ink} strokeWidth={2.2} strokeLinecap="round" />;
    case "cat":
      return (
        <Path
          d={`M27 ${y - 1} Q29.5 ${y + 2.8} 32 ${y - 1} Q34.5 ${y + 2.8} 37 ${y - 1}`}
          stroke={ink}
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />
      );
    case "tongue":
      return (
        <>
          <Path d={`M27 ${y - 1.5} Q32 ${y + 6} 37 ${y - 1.5} Z`} fill={ink} />
          <Ellipse cx={32} cy={y + 2.3} rx={2.3} ry={1.6} fill={cheek} />
        </>
      );
    case "smirk":
      return <Path d={`M28 ${y + 0.5} Q33 ${y + 2.5} 37 ${y - 1.5}`} stroke={ink} strokeWidth={2.2} strokeLinecap="round" fill="none" />;
    default:
      return <Path d={`M27 ${y - 1} Q32 ${y + 4} 37 ${y - 1}`} stroke={ink} strokeWidth={2.2} strokeLinecap="round" fill="none" />;
  }
}

export const AgentFace = memo(function AgentFace({ seed, size }: { seed: string; size: number }) {
  const traits = agentFaceTraits(seed);
  const { palette, head, top, eyes, mouth, cheeks } = traits;
  const frame = FACE_FRAME[head];
  const eyeY = 37 + frame.drop;
  const mouthY = eyeY + (eyes === "cyclops" ? 11 : 9.5);
  return (
    <Svg key={`${seed}/${size}`} width={size} height={size} viewBox="0 0 64 64">
      <Rect x={0} y={0} width={64} height={64} fill={palette.bg} />
      {behindHead(top, frame.lift, palette)}
      {headShape(head, palette.body)}
      {top === "tuft" ? (
        <Path
          d={`M25 ${22 + frame.lift} Q26 ${11 + frame.lift} 30 ${19 + frame.lift} Q32 ${8 + frame.lift} 35 ${19 + frame.lift} Q38 ${12 + frame.lift} 39 ${22 + frame.lift} Z`}
          fill={palette.ink}
        />
      ) : null}
      {cheeks ? (
        <>
          <Circle cx={32 - frame.spread - 5.5} cy={eyeY + 6} r={3} fill={palette.cheek} opacity={0.7} />
          <Circle cx={32 + frame.spread + 5.5} cy={eyeY + 6} r={3} fill={palette.cheek} opacity={0.7} />
        </>
      ) : null}
      {eyeShapes(eyes, eyeY, frame.spread, palette)}
      {mouthShape(mouth, mouthY, palette)}
    </Svg>
  );
});
