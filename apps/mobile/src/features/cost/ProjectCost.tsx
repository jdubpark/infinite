import { useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { connectionKey, type Connection } from "../../api/client";
import { LiveStatus, TopBar } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { HaltBanner } from "../halt/HaltBanner";
import { Section, t } from "../teams/parts";
import { StackedBars } from "./charts";
import { accountColors, accountName, usd, type Money } from "./model";
import { DayCaption, KindChips, Legend, MoneyText } from "./parts";
import { RepairLoops } from "./RepairLoops";
import { useDaily, useProject, useRepairLoops } from "./useCost";

export function ProjectCost({ connection, id }: { connection: Connection; id: string }) {
  const router = useRouter(), machine = connectionKey(connection);
  const project = useProject(connection, id), daily = useDaily(connection, id), repairs = useRepairLoops(connection, id);
  const [selected, setSelected] = useState<string>();
  const accounts = daily.data?.accounts ?? [], days = daily.data?.days ?? [];
  const colors = accountColors(accounts);
  const top = <TopBar backLabel="Cost" onBack={() => { if (router.canGoBack()) router.back(); else router.replace({ pathname: "/cost", params: { machine } }); }}
    right={<LiveStatus online={project.online} loading={project.loading} seen={project.seen} stale={project.stale} />} />;
  if (!project.data) return <View style={s.fill}>{top}<HaltBanner connection={connection} place={{ projectIds: [id] }} style={s.halt} /><View style={s.empty}>
    {project.loading ? <ActivityIndicator color={theme.colors.forest} /> : <Text style={t.note}>Could not load this project’s cost.</Text>}
  </View></View>;
  const cost = project.data;
  const open = (pathname: "/goal/[id]" | "/team/[id]" | "/session/[id]", target: string) => router.push({ pathname, params: { id: target, machine } });
  const briefings = cost.briefings.runs > 0 || cost.briefings.unmeasured > 0;
  const unmeasured = cost.unmeasured ?? cost.briefings.unmeasured;
  return <View style={s.fill}>
    {top}
    {!project.online && !project.loading ? <Text style={t.banner}>Offline · last received figures.</Text> : null}
    <ScrollView style={s.fill} contentContainerStyle={s.body}
      refreshControl={<RefreshControl refreshing={project.refreshing || daily.refreshing || repairs.refreshing} onRefresh={() => { project.refresh(); daily.refresh(); repairs.refresh(); }} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <Text style={t.title} accessibilityRole="header">{cost.name}</Text>
      <HaltBanner connection={connection} place={{ projectIds: [id] }} />
      <View style={s.head}>
        <Text style={s.totalLabel}>Accrued cost</Text>
        <MoneyText value={{ ...cost.total, unmeasured }} style={s.total} prefixStyle={s.totalPrefix} />
        {unmeasured ? <Text style={t.note}>{unmeasured} unmeasured</Text> : null}
      </View>
      <KindChips byKind={cost.byKind} />
      <View style={s.chart}>
        <DayCaption day={days.find(day => day.date === selected)} days={days} accounts={accounts} colors={colors} onSelect={setSelected} />
        <StackedBars days={days} accounts={accounts} colors={colors} selected={selected} onSelect={setSelected} />
        <Legend entries={accounts.map(account => ({ id: account, label: accountName(account), color: colors[account]! }))} atLeast={cost.total.unpriced > 0 || (unmeasured > 0 && cost.total.usd > 0)} unmeasured={unmeasured} />
      </View>
      {cost.goals.length ? <Section title="Goals" count={cost.goals.length}>
        {cost.goals.map(goal => <CostRow key={goal.id} label={goal.title} detail={`${goal.tasks} ${goal.tasks === 1 ? "task" : "tasks"}`} total={goal.total} onPress={() => open("/goal/[id]", goal.id)} />)}
      </Section> : null}
      {cost.teams.length ? <Section title="Team runs" count={cost.teams.length}>
        {cost.teams.map(team => <CostRow key={team.id} label={team.title} detail={team.goalId ? "goal cycle" : undefined} total={team.total} onPress={() => open("/team/[id]", team.id)} />)}
      </Section> : null}
      {cost.sessions.length ? <Section title="Sessions" count={cost.sessions.length}>
        {cost.sessions.map(session => <CostRow key={session.id} label={session.title} total={session.total} onPress={() => open("/session/[id]", session.id)} />)}
      </Section> : null}
      {briefings ? <Section title="Briefings" count={cost.briefings.runs}>
        <View style={s.row}>
          <Text style={[t.note, s.fill]}>{cost.briefings.runs} runs{cost.briefings.unmeasured ? ` · ${cost.briefings.unmeasured} unmeasured` : ""}</Text>
          <MoneyText value={cost.briefings.total} style={s.figure} />
        </View>
      </Section> : null}
      <RepairLoops load={repairs} projectId={id} />
    </ScrollView>
  </View>;
}

function CostRow({ label, detail, total, onPress }: { label: string; detail?: string; total: Money; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={`Open ${label}: ${total.unpriced ? "at least " : ""}${usd(total.usd)}`} onPress={onPress} hitSlop={theme.space.tight} style={({ pressed }) => [s.row, pressed && s.pressed]}>
    <View style={s.rowMain}><Text style={s.rowTitle}>{label}</Text>{detail ? <Text style={t.note}>{detail}</Text> : null}</View>
    <MoneyText value={total} style={s.figure} /><Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
  </Pressable>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  empty: { padding: theme.space.block, alignItems: "center" },
  halt: { marginHorizontal: theme.space.inset, marginTop: theme.space.micro },
  body: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.micro, gap: theme.space.compact, paddingBottom: theme.space.roomy },
  head: { gap: theme.space.tight, paddingTop: theme.space.row },
  totalLabel: { ...theme.type.label, color: theme.colors.mutedInk },
  total: { ...theme.type.large, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  totalPrefix: { ...theme.type.title, fontWeight: "500" },
  chart: { gap: theme.space.compact, marginTop: theme.space.tight },
  row: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  rowMain: { flex: 1, minWidth: 0, gap: theme.space.micro },
  rowTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  figure: { flexShrink: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  pressed: { backgroundColor: theme.colors.secondarySurface },
});
