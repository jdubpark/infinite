import { StyleSheet, Text, View } from "react-native";
import { initials } from "../status";
import { avatarMetrics, theme } from "../theme";

const TONES: Record<string, { fill: string; ink: string }> = {
  claude: { fill: "#efe2d3", ink: "#74461f" },
  codex: { fill: "#e0e5ea", ink: "#2e3c4a" },
  opencode: { fill: "#d9e9e1", ink: "#1f5a45" },
  grok: { fill: "#e5e2ec", ink: "#463c63" },
};
const NEUTRAL = { fill: theme.colors.secondarySurface, ink: theme.colors.secondaryInk };

export function Avatar({ label, provider, size = theme.size.avatarSmall, state }: { label: string; provider?: string; size?: number; state?: "live" | "attention" }) {
  const tone = (provider && TONES[provider]) || NEUTRAL;
  const { dot, initials: text } = avatarMetrics(size);
  return <View accessible accessibilityLabel={label} style={{ width: size, height: size }}>
    <View style={[s.face, { width: size, height: size, borderRadius: theme.radius.capsule, backgroundColor: tone.fill }]}>
      <Text numberOfLines={1} adjustsFontSizeToFit style={[s.text, text, { color: tone.ink }]}>{initials(label)}</Text>
    </View>
    {state ? <View style={[s.dot, { width: dot, height: dot, borderRadius: theme.radius.capsule, backgroundColor: state === "live" ? theme.colors.running : theme.colors.warningInk }]} /> : null}
  </View>;
}

export function AvatarStack({ people, size = theme.size.avatarSmall, max = 4 }: { people: { key: string; label: string; provider?: string; state?: "live" | "attention" }[]; size?: number; max?: number }) {
  const shown = people.slice(0, max);
  const rest = people.length - shown.length;
  return <View style={s.stack} accessible accessibilityLabel={`${people.length} ${people.length === 1 ? "agent" : "agents"}`}>
    {shown.map((person, index) => <View key={person.key} style={[s.ring, { borderRadius: theme.radius.capsule, marginLeft: index ? -Math.round(size / 3) : 0, zIndex: max - index }]}>
      <Avatar label={person.label} provider={person.provider} size={size} state={person.state} />
    </View>)}
    {rest > 0 ? <Text style={s.more}>+{rest}</Text> : null}
  </View>;
}

const s = StyleSheet.create({
  face: { alignItems: "center", justifyContent: "center" },
  text: { fontWeight: "700", includeFontPadding: false },
  dot: { position: "absolute", right: -theme.stroke.thin, bottom: -theme.stroke.thin, borderWidth: theme.stroke.outline, borderColor: theme.colors.paper },
  stack: { flexDirection: "row", alignItems: "center" },
  ring: { borderWidth: theme.stroke.outline, borderColor: theme.colors.paper },
  more: { marginLeft: theme.space.tight, ...theme.type.caption, fontWeight: "600", color: theme.colors.mutedInk },
});
