import { theme } from "../../theme";
import Svg, { Path } from "react-native-svg";

type Mark = { line?: string; solid?: string };

const marks = {
  swarm: {
    line: "M10.5 12C6 14 2 12 2 7.5C2 4 5 3.5 7 6L10.5 12Z M13.5 12C18 14 22 12 22 7.5C22 4 19 3.5 17 6L13.5 12Z",
    solid: "M9.5 5.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0 M10 10h4l2 4.5H8Z M8 16.5h8Q15.5 20 12 22Q8.5 20 8 16.5Z",
  },
  team: {
    line: "M6.5 11.5l4 2.3v4.7l-4 2.3-4-2.3v-4.7Z M17.5 11.5l4 2.3v4.7l-4 2.3-4-2.3v-4.7Z",
    solid: "M12 1.5l4.7 2.7v5.3L12 12.2 7.3 9.5V4.2Z",
  },
  mission: {
    line: "M5 21V3l8 2v9l-8-2 M13 7l8-1-3 4 3 4-8 1",
    solid: "M5 3l8 2v9l-8-2Z",
  },
  solo: {
    line: "M3 8l5-5h13v13l-5 5H3Z M7 9l3 3-3 3 M13 15h3",
  },
  goal: {
    line: "M13 3a9 9 0 1 0 8 8 M12 8a4 4 0 1 0 4 4 M12 12l6-6",
    solid: "M16 8V5l5-4v3h3l-5 4Z",
  },
  routine: {
    line: "M20 10a8 8 0 0 0-14-3L3 10 M4 14a8 8 0 0 0 14 3l3-3",
    solid: "M2 4v7h7Z M22 20v-7h-7Z",
  },
  cards: {
    line: "M3 3h8v7H3Z M3 14h8v7H3Z M15 12h6v9h-6Z",
    solid: "M14 2h8v4l-3 3h-5Z",
  },
  lanes: {
    line: "M3 4h4v10l-4 3Z M17 4h4v6l-4 3Z",
    solid: "M9.5 3h5v15l-5 4Z",
  },
  graph: {
    line: "M6 15l5-7 M14 7l5 7 M5.5 14l3.5 2v4l-3.5 2L2 20v-4Z",
    solid: "M12 1l4.5 2.5v5L12 11 7.5 8.5v-5Z M18.5 13l4.5 2.5v5L18.5 23 14 20.5v-5Z",
  },
  branch: {
    line: "M6 3v12c0-6 12-1 12-7 M6 14l3.5 2v4L6 22l-3.5-2v-4Z",
    solid: "M18 1l4 2.3V8l-4 2.3L14 8V3.3Z",
  },
  controls: {
    line: "M2 7h3m7 0h10 M2 17h10m7 0h3 M8.5 3 12 5v4l-3.5 2L5 9V5Z",
    solid: "M15.5 12l4.5 2.5v5L15.5 22 11 19.5v-5Z",
  },
  decisions: {
    line: "M3 7l4-4h14v10l-4 4h-6l-5 4v-4H3Z M8.5 10l2.5 2.5 5-5",
  },
  "needs-you": {
    line: "M3 7l4-4h14v10l-4 4h-6l-5 4v-4H3Z",
    solid: "M10.5 6h3L13 11h-2Z M10.7 13.5a1.3 1.3 0 1 0 2.6 0a1.3 1.3 0 1 0-2.6 0",
  },
  "in-review": {
    line: "M2 12l5-6h10l5 6-5 6H7Z",
    solid: "M12 8.5l3.2 1.8v3.4L12 15.5l-3.2-1.8v-3.4Z",
  },
  working: {
    solid: "M2 13.5 9 4h7l-7 9.5Z M8 20l7-9.5h7L15 20Z",
  },
  waiting: {
    line: "M5 3h14v3l-5.5 6 5.5 6v3H5v-3l5.5-6L5 6Z",
    solid: "M7 6h10l-5 5Z",
  },
  queued: {
    line: "M6 4h12 M4 8h16",
    solid: "M2 11h20v5l-4 4H2Z",
  },
  reported: {
    line: "M5 3h9l5 5v13H5Z M9 12h6 M9 16h4",
    solid: "M13 3v6h6Z",
  },
  integrated: {
    line: "M20 12v5l-8 4.5L4 17V7l8-4.5 4 2 M9 11l3 3 9-9",
  },
  stopped: {
    line: "M8 3h8l5 5v8l-5 5H8l-5-5V8Z",
    solid: "M8.5 8.5h7v7h-7Z",
  },
  fault: {
    line: "M10 3h4l8 14-2 3H4l-2-3Z",
    solid: "M10.5 7h3L13 13h-2Z M10.6 16a1.4 1.4 0 1 0 2.8 0a1.4 1.4 0 1 0-2.8 0",
  },
};

export function SwarmIcon({ name, color, size = theme.icon.action, selected }: { name: keyof typeof marks; selected?: boolean; color: string; size?: number }) {
  const { solid, line }: Mark = marks[name];
  return <Svg accessible={false} pointerEvents="none" width={size} height={size} viewBox="0 0 24 24">
    {solid ? <Path d={solid} fill={color} /> : null}
    {line ? <Path d={line} fill={selected ? color : "none"} stroke={color} strokeWidth={theme.stroke.emphasis} strokeLinecap="round" strokeLinejoin="round" /> : null}
  </Svg>;
}
