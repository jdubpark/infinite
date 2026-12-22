import Svg, { Circle, Path } from "react-native-svg";
import type { StatusKind } from "../status";
import { theme } from "../theme";

// Selected tabs use the same silhouette, with cutouts for the fine strokes.
type Drawing = { line?: string; solid?: string; active?: string };

const drawings = {
  board: {
    line: "M5 3.5h14A2.5 2.5 0 0 1 21.5 6v12a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 18V6A2.5 2.5 0 0 1 5 3.5Z M12 4v16 M6 8h2.5 M6 12h2.5 M15.5 8H18",
    active: "M5 2.5h14A3.5 3.5 0 0 1 22.5 6v12a3.5 3.5 0 0 1-3.5 3.5H5A3.5 3.5 0 0 1 1.5 18V6A3.5 3.5 0 0 1 5 2.5Z M11 5v14h2V5Z M5 7v2h4V7Z M5 11v2h4v-2Z M15 7v2h4V7Z",
  },
  terminal: {
    line: "M5.5 4h13a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-13a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z M6.5 9l3 3-3 3 M12.5 15H17",
    active: "M5.5 3h13a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4h-13a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4ZM5.2 9l3 3-3 3 1.5 1.5 4.5-4.5-4.5-4.5ZM12.5 14v2h5v-2Z",
  },
  swarm: {
    line: "M10.5 12C6 14 2 12 2 7.5C2 4 5 3.5 7 6L10.5 12Z M13.5 12C18 14 22 12 22 7.5C22 4 19 3.5 17 6L13.5 12Z",
    solid: "M9.5 5.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0 M10 10h4l2 4.5H8Z M8 16.5h8Q15.5 20 12 22Q8.5 20 8 16.5Z",
    active: "M9.5 5.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0 M8 14.5l.5-1C4 14 1 11.5 1 7.5 1 3 5 2 8 5.5L10.5 10h3L16 5.5C19 2 23 3 23 7.5 23 11.5 20 14 15.5 13.5l.5 1Z M8 16.5h8Q15.5 20 12 22Q8.5 20 8 16.5Z",
  },
  book: {
    line: "M12 6C9.4 4.2 5.8 3.8 2.5 4.5v14c3.3-.7 6.9-.3 9.5 1.5 2.6-1.8 6.2-2.2 9.5-1.5v-14C18.2 3.8 14.6 4.2 12 6Zm0 0v14 M15.5 9l2.6-.5 M15.5 12.5l2.6-.5",
    active: "M11 4.5c-2.7-1.6-6-1.7-9.5-1v16c3.5-.7 6.8-.6 9.5 1ZM13 4.5c2.7-1.6 6-1.7 9.5-1v16c-3.5-.7-6.8-.6-9.5 1ZM15.5 8l4-.75v2l-4 .75Zm0 4 4-.75v2l-4 .75Z",
  },
  back: { line: "M15.5 4.5 8 12l7.5 7.5" },
  forward: { line: "M8.5 4.5 16 12l-7.5 7.5" },
  down: { line: "m4.5 8.5 7.5 7.5 7.5-7.5" },
  up: { line: "m4.5 15.5 7.5-7.5 7.5 7.5" },
  plus: { line: "M12 3v18M3 12h18" },
  close: { line: "m5 5 14 14M19 5 5 19" },
  check: { line: "m3.5 12.5 5.4 5.4L20.5 6.3" },
  search: { line: "M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 5.5 5.5" },
  more: { solid: "M2 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M10 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M18 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0" },
  send: { line: "M12 21V3M4.5 10.5 12 3l7.5 7.5" },
  people: { line: "M12.5 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM2.5 20c0-3.7 2.6-5.7 6.5-5.7s6.5 2 6.5 5.7M16 4.8a3.5 3.5 0 0 1 0 6.5M17.7 14.6c2.5.7 3.8 2.6 3.8 5.4" },
  target: { line: "M14 3a9.2 9.2 0 1 0 7 7 M12 7.5a4.5 4.5 0 1 0 4.5 4.5M12 12l6-6", solid: "M16.5 7.5V5L21 .5V4h3l-4 4Z" },
  stack: { line: "M2.5 7 12 2.5 21.5 7 12 11.5ZM2.5 12l9.5 4.5 9.5-4.5M2.5 17l9.5 4.5 9.5-4.5" },
  pause: { solid: "M5 4h5v16H5ZM14 4h5v16h-5Z" },
  play: { solid: "M6 3.5 21 12 6 20.5Z" },
  stop: { solid: "M6.5 5h11A1.5 1.5 0 0 1 19 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 5 17.5v-11A1.5 1.5 0 0 1 6.5 5Z" },
  dot: { solid: "M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0" },
  chart: { line: "M3 20.5h18 M5 16v-5m7 5V3m7 13V7" },
  mic: { line: "M8.5 6a3.5 3.5 0 1 1 7 0v5a3.5 3.5 0 0 1-7 0ZM5 11a7 7 0 0 0 14 0M12 18v3.5M9 21.5h6" },
  folder: { line: "M2.5 6a2 2 0 0 1 2-2h5L12 7h7.5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2ZM3 10.5h18" },
  shield: { line: "M12 2.5 20 6v5c0 5-3.5 8.5-8 10.5C7.5 19.5 4 16 4 11V6ZM8.5 11.5l2.5 2.6 4.7-5" },
  decisions: { line: "M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-5 3v-3H5a2 2 0 0 1-2-2ZM8.5 11l2.5 2.5 4.5-5" },
  machine: { line: "M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM12 17v4m-4 0h8" },
  refresh: { line: "M20.5 10a8.5 8.5 0 1 0-1 6M20.5 4v6h-6" },
  link: { line: "m9 15 6-6M9.5 7l2.7-2.7a5.3 5.3 0 0 1 7.5 7.5L17 14.5M14.5 17l-2.7 2.7a5.3 5.3 0 0 1-7.5-7.5L7 9.5" },
  settings: { line: "M3 7h3m6 0h9M3 17h9m6 0h3M6 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0M12 17a3 3 0 1 0 6 0 3 3 0 1 0-6 0" },
  file: { line: "M5 2.5h9l5 5v14H5ZM14 3v5h5M9 12h6m-6 4h4" },
  bin: { line: "M3 6h18M9 6V3h6v3m-10 0 1.2 14a1.5 1.5 0 0 0 1.5 1.3h8.6a1.5 1.5 0 0 0 1.5-1.3L19 6m-9 4v7m4-7v7" },
  edit: { line: "M4 15.5 16.5 3a1.4 1.4 0 0 1 2 0L21 5.5a1.4 1.4 0 0 1 0 2L8.5 20 3 21ZM14 6l4 4" },
  clock: { line: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2" },
  chat: { line: "M12 3c5.5 0 9.5 3.7 9.5 8.4S17.5 20 12 20q-2 0-4-.8L3 21l1.5-5a8 8 0 0 1-2-4.6C2.5 6.7 6.5 3 12 3Z" },
  warning: { line: "M10.5 4a1.7 1.7 0 0 1 3 0l8 14a1.7 1.7 0 0 1-1.5 2.5H4A1.7 1.7 0 0 1 2.5 18ZM12 9v4m0 3.6v.1" },
} satisfies Record<string, Drawing>;

export type GlyphName = keyof typeof drawings;

export function Glyph({ name, size = 18, color = theme.colors.ink, selected }: {
  name: GlyphName; size?: number; color?: string; selected?: boolean;
}) {
  const { line, solid, active }: Drawing = drawings[name];
  const fill = selected && active ? active : solid;
  return <Svg accessible={false} pointerEvents="none" width={size} height={size} viewBox="0 0 24 24">
    {fill ? <Path d={fill} fill={color} fillRule="evenodd" /> : null}
    {line && !(selected && active) ? <Path d={line} fill="none" stroke={color} strokeWidth={size < 16 ? 2.3 : 1.9} strokeLinecap="round" strokeLinejoin="round" /> : null}
  </Svg>;
}

const RING: Record<StatusKind, string> = {
  backlog: theme.colors.placeholder, todo: theme.colors.placeholder, progress: theme.colors.running,
  review: theme.colors.forest, done: theme.colors.forest, attention: theme.colors.warningInk,
  paused: theme.colors.warningInk, blocked: theme.colors.error, stopped: theme.colors.placeholder,
  cancelled: theme.colors.placeholder, error: theme.colors.error,
};

const CHECK = "m7 12 3.5 3.5L17 9";
const ALERT = "M12 6.8v6.1m0 4v.1";
const marks: Partial<Record<StatusKind, string>> = {
  review: CHECK, done: CHECK, error: ALERT, blocked: ALERT,
  attention: "M8.8 9.3a3.2 3.2 0 1 1 5.1 2.6Q12 13 12 14m0 3.5v.1",
  paused: "M9.5 8.5v7m5-7v7", cancelled: "m8.5 8.5 7 7m0-7-7 7",
};

const quarters = [
  "",
  "M12 12V5.5a6.5 6.5 0 0 1 6.5 6.5Z",
  "M12 12V5.5a6.5 6.5 0 0 1 0 13Z",
  "M12 12V5.5a6.5 6.5 0 1 1-6.5 6.5Z",
  "M12 5.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 1 1 0-13",
];

export function StatusIcon({ kind, fraction = 0.5, size = 16 }: { kind: StatusKind; fraction?: number; size?: number }) {
  const color = RING[kind];
  const filled = kind === "done" || kind === "attention" || kind === "blocked" || kind === "cancelled";
  const mark = marks[kind];
  const progress = fraction <= 0 ? 0 : Math.min(4, Math.max(1, Math.round(fraction * 4)));
  return <Svg accessible={false} pointerEvents="none" width={size} height={size} viewBox="0 0 24 24">
    <Circle cx={12} cy={12} r={10.5} stroke={color} strokeWidth={2.3}
      strokeDasharray={kind === "backlog" ? [3.6, 3] : undefined} fill={filled ? color : "none"} />
    {kind === "progress" && progress ? <Path d={quarters[progress]} fill={color} /> : null}
    {kind === "stopped" ? <Path d="M8 8h8v8H8Z" fill={color} /> : null}
    {mark ? <Path d={mark} fill="none" stroke={filled ? theme.colors.white : color} strokeWidth={2.6} strokeLinecap="round" strokeLinejoin="round" /> : null}
  </Svg>;
}
