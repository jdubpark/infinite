import { StyleSheet, Text, View } from "react-native";
import { Card } from "../../components/Glass";
import { theme } from "../../theme";
import { Disclosure, providerName, t } from "./parts";
import { readUsageRollup, usageRollupLines, type UsageFigure } from "./usage-model";

const providerLabel = (provider: string) => provider === "opencode" ? "OpenCode" : providerName(provider);

function Figure({ figure, large }: { figure: UsageFigure; large?: boolean }) {
  const spoken = figure.unpriced ? figure.text : `${figure.atLeast ? "at least " : ""}${figure.text}`;
  return <Text accessibilityLabel={spoken} style={[large ? s.total : s.value, figure.unpriced && s.muted]}>
    {figure.atLeast ? <Text style={s.prefix}>At least </Text> : null}{figure.text}
  </Text>;
}

export function TeamUsageCard({ usage, enabled, title = "Agent spend" }: { usage: unknown; enabled: boolean; title?: string }) {
  const rollup = enabled ? readUsageRollup(usage) : undefined;
  if (!rollup) return null;
  const lines = usageRollupLines(rollup, providerLabel);
  return <Card style={s.card}>
    <View style={s.head}>
      <Text style={t.strong} accessibilityRole="header">{title}</Text>
      {lines.figure ? <Figure figure={lines.figure} large /> : <Text style={[s.total, s.muted]}>{lines.missing}</Text>}
    </View>
    {lines.figure ? <Text style={t.note}>{lines.figure.provenance}</Text> : null}
    {lines.unmeasured ? <Text style={t.note}>{lines.unmeasured}</Text> : null}
    {lines.rows.length ? <Disclosure title={`Breakdown · ${lines.rows.length}`}>
      {lines.rows.map(row => <View key={row.key} style={s.row} accessible accessibilityLabel={`${row.label}: ${row.figure.atLeast ? "at least " : ""}${row.figure.text}. ${row.figure.provenance}`}>
        <View style={s.rowHead}>
          <Text style={[t.body, s.label]} numberOfLines={1}>{row.label}</Text>
          <Figure figure={row.figure} />
        </View>
        <Text style={t.note}>{row.figure.provenance}</Text>
      </View>)}
    </Disclosure> : null}
  </Card>;
}

const s = StyleSheet.create({
  card: { gap: 4, marginTop: 8 },
  head: { flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 10 },
  total: { flexShrink: 1, fontSize: 17, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  value: { fontSize: 14, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  prefix: { color: theme.colors.mutedInk, fontWeight: "400" },
  muted: { color: theme.colors.mutedInk, fontWeight: "400" },
  row: { gap: 2, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  rowHead: { flexDirection: "row", alignItems: "baseline", gap: 10 },
  label: { flex: 1 },
});
