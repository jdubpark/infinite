import { Text, View } from "react-native";
import { LiveStatus } from "../../components/Glass";
import { PARTIAL_LABEL, partialLabel, type Feed } from "./freshness";
import { useSwarmTheme } from "./styles";

export function FeedStatus({ online, stale, loading, seen, behind }: { online: boolean; stale: boolean; loading: boolean; seen: string; behind: readonly Feed[] }) {
  const { s, palette } = useSwarmTheme();
  if (online || stale || !behind.length) return <LiveStatus online={online} loading={loading} seen={seen} stale={stale}
    colors={{ live: palette.reached, muted: palette.mutedInk }} />;
  return <View accessible accessibilityLabel={partialLabel(behind)} style={s.status}>
    <View style={s.statusDot} />
    <Text style={s.statusText} numberOfLines={1}>{PARTIAL_LABEL}</Text>
  </View>;
}

export function FeedNote({ text }: { text?: string }) {
  const { s } = useSwarmTheme();
  return text ? <Text accessibilityLiveRegion="polite" style={s.behind}>{text}</Text> : null;
}
