import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { buildRepairMetricsViewModel, DEFAULT_REPAIR_WINDOW_DAYS, type RepairLoopSampleView, type RepairMetricsViewModel } from "@infinite/attention/repair-metrics";
import { Button } from "../../components/Button";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { Section, t } from "../teams/parts";
import { repairCostSub, repairFoot, repairHeading, repairOverhead, sampleLines, unmeasuredNotice } from "./repair-model";
import type { useRepairLoops } from "./useCost";

const tones: Record<RepairLoopSampleView["outcomeTone"], { backgroundColor: string; color: string }> = {
  resolved: { backgroundColor: theme.colors.selectedRow, color: theme.colors.forest },
  active: { backgroundColor: theme.colors.secondarySurface, color: theme.colors.secondaryInk },
  unresolved: { backgroundColor: theme.colors.warningSurface, color: theme.colors.warningInk },
};

export function RepairLoops({ load, projectId }: { load: ReturnType<typeof useRepairLoops>; projectId?: string }) {
  const [open, setOpen] = useState(false);
  const report = load.data?.kind === "report" ? load.data.report : null;
  const heading = <Text style={[t.note, s.heading]}>{repairHeading(report, DEFAULT_REPAIR_WINDOW_DAYS, projectId)}</Text>;
  if (load.data?.kind === "refused") return <Section title="Repair loops" right={heading}>
    <Text style={t.note}>{load.data.error.message}</Text>
  </Section>;
  if (!report) return <Section title="Repair loops" right={heading}>
    {load.loading || load.refreshing ? <Text style={t.note}>Loading repair loops…</Text> : <View style={s.retry}>
      <Text style={t.note}>Repair-loop metrics could not be loaded.</Text>
      <Button compact secondary title="Try again" onPress={() => void load.refresh()} />
    </View>}
  </Section>;
  const vm = buildRepairMetricsViewModel(report);
  return <Section title="Repair loops" right={heading}>
    {load.stale ? <Text style={t.warning}>Showing the last received repair figures.</Text> : null}
    <View style={s.grid}>
      <Figure label="Loops" value={String(vm.loopsTotal)} sub={`${vm.outcomes.resolved} resolved · ${vm.outcomes.inProgress} in progress · ${vm.outcomes.unresolved} unresolved`} />
      <Figure label="Median time to resolve" value={vm.latency.medianText} muted={!vm.latency.hasResolvedLatency} sub={`p90 ${vm.latency.p90Text} · resolved loops`} />
      <Figure label="Median measured cost" value={vm.cost.medianUsdText} muted={!vm.cost.hasMeasuredCost} sub={repairCostSub(vm)} />
      <Figure label="Overhead and causes" value={repairOverhead(vm)} small sub={vm.causes.map(item => `${item.label} ${item.count}`).join(" · ")} />
    </View>
    <View style={s.gate}>
      <Text style={[s.badge, vm.gate.baselineGateMet ? tones.resolved : tones.active]}>{vm.gate.statusLabel}</Text>
      {vm.incompleteCoverageNotice ? <Text style={s.warning}>{vm.incompleteCoverageNotice}</Text> : null}
    </View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(value => !value)} hitSlop={theme.space.tight} style={({ pressed }) => [s.toggle, pressed && s.pressed]}>
      <Glyph name={open ? "down" : "forward"} size={theme.icon.inline} color={theme.colors.secondaryInk} />
      <Text style={s.toggleText}>{open ? "Hide loop details" : vm.samples.length ? `Show ${vm.samples.length} of ${vm.loopsTotal} ${vm.loopsTotal === 1 ? "loop" : "loops"} and coverage` : "Show coverage"}</Text>
    </Pressable>
    {open ? <Details vm={vm} showProject={!projectId} /> : null}
  </Section>;
}

function Figure({ label, value, sub, muted, small }: { label: string; value: string; sub: string; muted?: boolean; small?: boolean }) {
  return <View style={s.figure}>
    <View accessible accessibilityLabel={`${label}: ${value}. ${sub}`} style={s.figureBody}>
      <Text style={s.figureLabel}>{label}</Text>
      <Text style={[small || muted ? s.figureSmall : s.figureValue, muted && s.figureMuted]}>{value}</Text>
      <Text style={t.note}>{sub}</Text>
    </View>
  </View>;
}

function Details({ vm, showProject }: { vm: RepairMetricsViewModel; showProject: boolean }) {
  const unmeasured = unmeasuredNotice(vm);
  return <View style={s.details}>
    <Text style={t.note}>{vm.gate.detailText}</Text>
    {unmeasured ? <Text style={t.note}>{unmeasured}</Text> : null}
    {vm.unfinishedLoopsNotice ? <Text style={t.note}>{vm.unfinishedLoopsNotice}</Text> : null}
    {vm.samples.length ? vm.samples.map(sample => <Sample key={sample.key} sample={sample} showProject={showProject} />) : <Text style={t.note}>{vm.emptyLoopsMessage}</Text>}
    <Text style={s.foot}>{repairFoot(vm)}</Text>
  </View>;
}

function Sample({ sample, showProject }: { sample: RepairLoopSampleView; showProject: boolean }) {
  const lines = sampleLines(sample, showProject);
  return <View style={s.sample} accessible accessibilityLabel={`Run ${lines.title}, ${sample.outcomeLabel}. ${lines.work}. ${lines.place}. ${sample.cost.label}`}>
    <View style={s.sampleHead}>
      <Text style={[t.mono, s.sampleTitle]} numberOfLines={1}>{lines.title}</Text>
      <Text style={[s.badge, tones[sample.outcomeTone]]}>{sample.outcomeLabel}</Text>
    </View>
    <Text style={t.note}>{lines.work}</Text>
    <Text style={t.note}>{lines.place}</Text>
    <View style={s.sampleHead}>
      {sample.cost.measured ? <Text style={s.cost}>{sample.cost.label}</Text>
        : <Text style={[s.badge, sample.cost.unfinished ? tones.active : tones.unresolved]}>{sample.cost.label}</Text>}
    </View>
  </View>;
}

const s = StyleSheet.create({
  heading: { flexShrink: 1, textAlign: "right" },
  retry: { gap: theme.space.compact, alignItems: "flex-start" },
  gate: { gap: theme.space.tight, alignItems: "flex-start" },
  badge: { ...theme.type.caption, fontWeight: "600", paddingHorizontal: theme.space.compact, paddingVertical: theme.space.micro, borderRadius: theme.radius.capsule, overflow: "hidden" },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.row },
  figure: { flexBasis: theme.size.figureMin, flexGrow: 1, minWidth: 0, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  figureBody: { gap: theme.space.micro },
  figureLabel: { ...theme.type.label, fontWeight: "600", color: theme.colors.secondaryInk },
  figureValue: { ...theme.type.title, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  figureSmall: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  figureMuted: { color: theme.colors.placeholder, fontWeight: "400" },
  warning: { ...theme.type.caption, color: theme.colors.warningInk, backgroundColor: theme.colors.warningSurface, borderRadius: theme.radius.control, padding: theme.space.compact, overflow: "hidden" },
  toggle: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap, minHeight: theme.size.target },
  toggleText: { flexShrink: 1, ...theme.type.label, fontWeight: "600", color: theme.colors.secondaryInk },
  pressed: { opacity: 0.55 },
  details: { gap: theme.space.compact },
  sample: { gap: theme.space.tight, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  sampleHead: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  sampleTitle: { flex: 1, minWidth: 0 },
  cost: { ...theme.type.caption, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  foot: { ...theme.type.label, color: theme.colors.mutedInk },
});
