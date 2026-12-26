import { theme } from "../../theme";
import Svg, { Circle, Path, Rect } from "react-native-svg";
import type { FeedProfileBadge } from "@infinite/attention/feed";
import { useFeedTheme } from "./theme";

type IconProps = { size?: number; color?: string };
type ToggleIconProps = IconProps & { filled?: boolean };

export function ReplyIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M12 3.75c-4.97 0-9 3.55-9 7.93 0 2.04.88 3.9 2.32 5.3L4 21l4.6-1.88c1.05.33 2.2.5 3.4.5 4.97 0 9-3.55 9-7.94 0-4.38-4.03-7.93-9-7.93Z"
        stroke={color}
        strokeWidth={1.75}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function RepostIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M4.5 9.5 7.5 6.5l3 3M7.5 6.5v9.5a2 2 0 0 0 2 2H13M19.5 14.5l-3 3-3-3M16.5 17.5V8a2 2 0 0 0-2-2H11"
        stroke={color}
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function HeartIcon({ size = theme.icon.action, color: colorProp, filled = false }: ToggleIconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={`${color}/${filled}`} width={size} height={size} viewBox="0 0 24 24" fill={filled ? color : "none"}>
      <Path
        d="M12 20.25s-7.5-4.63-7.5-10.3a4.4 4.4 0 0 1 7.5-3.13 4.4 4.4 0 0 1 7.5 3.13c0 5.67-7.5 10.3-7.5 10.3Z"
        stroke={color}
        strokeWidth={1.75}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function ViewsIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M5 19v-7M10 19V5M15 19v-9M20 19v-4"
        stroke={color}
        strokeWidth={1.8}
        strokeLinecap="round"
      />
    </Svg>
  );
}

export function BookmarkIcon({ size = theme.icon.action, color: colorProp, filled = false }: ToggleIconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={`${color}/${filled}`} width={size} height={size} viewBox="0 0 24 24" fill={filled ? color : "none"}>
      <Path
        d="M6.75 4.5h10.5a1 1 0 0 1 1 1v14.25L12 15.6l-6.25 4.15V5.5a1 1 0 0 1 1-1Z"
        stroke={color}
        strokeWidth={1.75}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function ShareLinkIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M14 5h5v5M19 5l-8.5 8.5M18 14v4a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18V7.5A1.5 1.5 0 0 1 5.5 6h4"
        stroke={color}
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function BadgeIcon({ badge, size = theme.icon.small }: { badge: FeedProfileBadge; size?: number }) {
  const { colors, scheme } = useFeedTheme();
  if (badge === "worker") {
    return (
      <Svg key={`${scheme}/${badge}`} width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Circle cx={12} cy={12} r={9} stroke={colors.secondary} strokeWidth={2} />
        <Path d="M8.5 12.2 11 14.7l4.8-5.2" stroke={colors.secondary} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
      </Svg>
    );
  }
  if (badge === "verifier") {
    return (
      <Svg key={`${scheme}/${badge}`} width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path d="M12 2.5 4.5 5.6v5.7c0 4.9 3.1 8.8 7.5 10.2 4.4-1.4 7.5-5.3 7.5-10.2V5.6L12 2.5Z" fill={colors.gold} />
        <Path d="M8.6 12.1 10.9 14.4l4.8-4.9" stroke={colors.onGold} strokeWidth={2.3} strokeLinecap="round" strokeLinejoin="round" />
      </Svg>
    );
  }
  if (badge === "critic") {
    return (
      <Svg key={`${scheme}/${badge}`} width={size} height={size} viewBox="0 0 24 24" fill="none">
        <Path d="M12 2.5 21 12l-9 9.5L3 12l9-9.5Z" fill={colors.fight} />
        <Path d="M12 7.5v5.5" stroke={colors.onAccent} strokeWidth={2.3} strokeLinecap="round" />
        <Circle cx={12} cy={16.5} r={1.25} fill={colors.onAccent} />
      </Svg>
    );
  }
  const seal = badge === "owner" ? colors.gold : colors.blueFill;
  const check = badge === "owner" ? colors.onGold : colors.onAccent;
  return (
    <Svg key={`${scheme}/${badge}`} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M12 2.2l2.2 1.8 2.8-.2 1.1 2.6 2.6 1.1-.2 2.8L22.3 12l-1.8 2.2.2 2.8-2.6 1.1-1.1 2.6-2.8-.2L12 22.3l-2.2-1.8-2.8.2-1.1-2.6-2.6-1.1.2-2.8L1.7 12l1.8-2.2-.2-2.8 2.6-1.1 1.1-2.6 2.8.2L12 2.2Z"
        fill={seal}
      />
      <Path d="M8.5 12.1 10.9 14.5l4.9-5" stroke={check} strokeWidth={2.3} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

export function SearchIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.ink;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Circle cx={10.8} cy={10.8} r={6.6} stroke={color} strokeWidth={1.9} />
      <Path d="m15.7 15.7 4.4 4.4" stroke={color} strokeWidth={1.9} strokeLinecap="round" />
    </Svg>
  );
}

export function BellIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.ink;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M18 9.75a6 6 0 1 0-12 0c0 5-2.25 6.5-2.25 6.5h16.5S18 14.75 18 9.75ZM10 19.25a2.25 2.25 0 0 0 4 0"
        stroke={color}
        strokeWidth={1.85}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function FlameIcon({ size = theme.icon.small, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.fight;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M12.5 2.5c.4 3.4-1.8 5-1.8 7.5 1.3-.4 2.4-1.5 2.8-3 2.4 2 4.5 5 4.5 8.1a6 6 0 1 1-12 0c0-3.2 2.2-6 4.2-8.4.8-1 1.6-2.4 2.3-4.2Z"
        stroke={color}
        strokeWidth={1.8}
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function PauseIcon({ size = theme.icon.small, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.ink;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Rect x={6.5} y={5} width={4} height={14} rx={1.2} fill={color} />
      <Rect x={13.5} y={5} width={4} height={14} rx={1.2} fill={color} />
    </Svg>
  );
}

export function PlayIcon({ size = theme.icon.small, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.ink;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M7.5 5.25 18.75 12 7.5 18.75V5.25Z" fill={color} />
    </Svg>
  );
}

export function MoreIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Circle cx={5.5} cy={12} r={1.8} fill={color} />
      <Circle cx={12} cy={12} r={1.8} fill={color} />
      <Circle cx={18.5} cy={12} r={1.8} fill={color} />
    </Svg>
  );
}

export function ComposeIcon({ size = theme.icon.tab, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.onAccent;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M12 5v14M5 12h14" stroke={color} strokeWidth={2.4} strokeLinecap="round" />
    </Svg>
  );
}

export function BackIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.ink;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M19 12H5.5M11.5 5.75 5.25 12l6.25 6.25" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

export function CloseIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.ink;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path d="M6.5 6.5l11 11M17.5 6.5l-11 11" stroke={color} strokeWidth={2} strokeLinecap="round" />
    </Svg>
  );
}

export function AtIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.blue;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Circle cx={12} cy={12} r={3.5} stroke={color} strokeWidth={1.8} />
      <Path
        d="M15.5 12v1.6a2.15 2.15 0 0 0 4.3 0V12a7.8 7.8 0 1 0-3.2 6.3"
        stroke={color}
        strokeWidth={1.8}
        strokeLinecap="round"
      />
    </Svg>
  );
}

export function FollowIcon({ size = theme.icon.action, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.blue;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Circle cx={10} cy={8.5} r={3.4} stroke={color} strokeWidth={1.8} />
      <Path d="M3.75 19.25c0-3.2 2.8-5.5 6.25-5.5s6.25 2.3 6.25 5.5" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
      <Path d="M19 8.5v5M16.5 11h5" stroke={color} strokeWidth={1.8} strokeLinecap="round" />
    </Svg>
  );
}

export function FeedTabIcon({ size = theme.icon.action, color: colorProp, filled = false }: ToggleIconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.secondary;
  return (
    <Svg key={`${color}/${filled}`} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d={filled
          ? "M5 2.5h14a3 3 0 0 1 3 3V15a3 3 0 0 1-3 3H11l-6 4v-4a3 3 0 0 1-3-3V5.5a3 3 0 0 1 3-3ZM6 7v2h12V7Zm0 4.5v2h8v-2Z"
          : "M5.5 3.5h13A2.5 2.5 0 0 1 21 6v8.5a2.5 2.5 0 0 1-2.5 2.5H11l-5.5 3.5V17A2.5 2.5 0 0 1 3 14.5V6a2.5 2.5 0 0 1 2.5-2.5ZM7 8h10M7 12.5h6"}
        fill={filled ? color : "none"}
        fillRule="evenodd"
        stroke={filled ? "none" : color}
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function FeedMarkIcon({ size = theme.icon.tab, color: colorProp }: IconProps) {
  const { colors } = useFeedTheme();
  const color = colorProp ?? colors.ink;
  return (
    <Svg key={color} width={size} height={size} viewBox="0 0 24 24" fill="none">
      <Path
        d="M4 12c0-2.55 2-4.6 4.55-4.6 1.65 0 2.75.95 3.45 2.15.7-1.2 1.8-2.15 3.45-2.15C18 7.4 20 9.45 20 12s-2 4.6-4.55 4.6c-1.65 0-2.75-.95-3.45-2.15-.7 1.2-1.8 2.15-3.45 2.15C6 16.6 4 14.55 4 12Z"
        stroke={color}
        strokeWidth={2.3}
        strokeLinejoin="round"
      />
      <Circle cx={8.5} cy={12} r={1.25} fill={colors.blue} />
      <Circle cx={15.5} cy={12} r={1.25} fill={color} />
    </Svg>
  );
}
