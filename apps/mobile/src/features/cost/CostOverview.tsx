import { useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionKey, type Connection, type Me } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { LiveStatus, Segmented, TopBar } from "../../components/Glass";
import { theme } from "../../theme";
import { ChoicePicker, Section, t } from "../teams/parts";
import { StackedBars } from "./charts";
import { accountColors, accountName, delta, ROLE_LABELS, ROLE_OPTIONS } from "./model";
import { AccountCard, DayCaption, Hero, Legend, ModelCard, ProjectRow, SuggestionCard } from "./parts";
import { RepairLoops } from "./RepairLoops";
import { useDaily, useModels, useProjects, useRepairLoops, useUsageOverview } from "./useCost";

type Tab = "spend" | "models";

export function CostOverview({ connection }: { connection: Connection }) {
  return <MachineCost key={connectionKey(connection)} connection={connection} />;
}

function MachineCost({ connection }: { connection: Connection }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const overview = useUsageOverview(connection), daily = useDaily(connection), projects = useProjects(connection);
  const me = usePoll(() => api<Me>(connection, "/me"), 30000, [connection]);
  const [tab, setTab] = useState<Tab>("spend");
  const [role, setRole] = useState<(typeof ROLE_OPTIONS)[number]>("implementer");
  const [selected, setSelected] = useState<string>();
  const [balances, setBalances] = useState<"idle" | "busy" | "failed">("idle");
  const models = useModels(connection, role);
  const repairs = useRepairLoops(connection);
  const accounts = overview.data?.accounts ?? [];
  const days = daily.data?.days ?? [], dailyAccounts = daily.data?.accounts ?? [];
  const shown = dailyAccounts;
  const colors = accountColors([...new Set([...dailyAccounts, ...accounts.map(account => account.id)])]);
  const selectedDay = days.find(day => day.date === selected);
  function back() { if (router.canGoBack()) router.back(); else router.replace({ pathname: "/(tabs)/sessions", params: { machine } }); }
  const refresh = () => { overview.refresh(); daily.refresh(); projects.refresh(); me.refresh(); models.refresh(); repairs.refresh(); };
  async function refreshBalances() {
    setBalances("busy");
    try { await api(connection, "/usage/balances/refresh", { method: "POST" }); overview.refresh(); setBalances("idle"); }
    catch { setBalances("failed"); }
  }
  async function savePlan(id: string, planUsd: number | null) {
    await api(connection, `/usage/accounts/${encodeURIComponent(id)}/plan`, { method: "PUT", body: { planUsd } });
    overview.refresh();
  }
  const owner = me.data?.role === "owner";
  const top = <TopBar backLabel="Sessions" onBack={back} right={<LiveStatus online={overview.online} loading={overview.loading} seen={overview.seen} stale={overview.stale} />} />;
  if (!overview.data) return <View style={s.fill}>{top}<View style={s.empty}>
    {overview.loading ? <ActivityIndicator color={theme.colors.forest} /> : <Text style={t.note}>{overview.online ? "This host reports no usage." : "Could not load usage."}</Text>}
  </View></View>;
  const month = overview.data.month;
  const rows = models.data ? [...models.data.rows].sort((a, b) => Number(b.enough) - Number(a.enough) || b.attempts - a.attempts) : [];
  return <View style={s.fill}>
    {top}
    {!overview.online && !overview.loading ? <Text style={t.banner}>Offline · last received figures.</Text> : null}
    <ScrollView style={s.fill} contentContainerStyle={s.body} stickyHeaderIndices={[1]}
      refreshControl={<RefreshControl refreshing={overview.refreshing || daily.refreshing || projects.refreshing || repairs.refreshing} onRefresh={refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <Text style={s.title} accessibilityRole="header">Cost</Text>
      <View style={s.sticky}><Segmented value={tab} onChange={setTab} options={[{ value: "spend", label: "Spend", glyph: "chart" }, { value: "models", label: "Models", count: models.data?.suggestions.length }]} /></View>

      {tab === "spend" ? <View style={s.stack}>
        <Hero month={month} delta={delta(month.spent, month.previous)} />
        <View style={s.chart}>
          <DayCaption day={selectedDay} days={days} accounts={shown} colors={colors} onSelect={setSelected} />
          <StackedBars days={days} accounts={shown} colors={colors} selected={selected} onSelect={setSelected} />
          <Legend entries={shown.map(id => ({ id, label: accountName(id), color: colors[id]! }))}
            atLeast={month.spent.unpriced > 0 || accounts.some(account => (account.month?.unpriced ?? 0) > 0)} unmeasured={month.unmeasuredSessions} />
        </View>
        {accounts.length ? <Section title="Accounts" count={accounts.length}>
          {accounts.map(account => <AccountCard key={account.id} account={account} color={colors[account.id]}
            spark={account.kind === "metered" ? days.map(day => day.byAccount[account.id] ?? 0) : undefined}
            plan={owner && account.kind === "subscription" ? { onSave: planUsd => savePlan(account.id, planUsd) } : undefined} />)}
        </Section> : null}
        {owner && accounts.some(account => account.kind === "metered") ? <View style={s.actions}>
          <Button compact secondary title={balances === "busy" ? "Refreshing…" : "Refresh balances"} glyph="refresh" disabled={balances === "busy" || !overview.online} onPress={() => void refreshBalances()} />
          {balances === "failed" ? <Text accessibilityRole="alert" style={t.error}>Refresh failed</Text> : null}
        </View> : null}
        <Section title="Projects" count={projects.data?.projects.length}>
          {projects.data?.projects.length ? projects.data.projects.map(project => <ProjectRow key={project.id} project={project} onPress={() => router.push({ pathname: "/cost/project/[id]", params: { id: project.id, machine } })} />)
            : <Text style={t.note}>{projects.loading ? "Loading…" : "No metered spend yet."}</Text>}
        </Section>
        <RepairLoops load={repairs} />
        <Text style={s.qualifier}>This host only · metered spend · plans as fixed fees</Text>
      </View> : <View style={s.stack}>
        <ChoicePicker title="Agent role" values={ROLE_OPTIONS} selected={role} label={value => ROLE_LABELS[value]} onSelect={setRole} />
        {models.data ? <>
          {rows.length ? rows.map(row => <ModelCard key={row.profileId} row={row} minAttempts={models.data!.minAttempts} />) : <Text style={t.note}>No attempts recorded for this role.</Text>}
          <Section title="Suggestions" count={models.data.suggestions.length}>
            {models.data.suggestions.length ? models.data.suggestions.map((suggestion, index) => <SuggestionCard key={`${suggestion.profileId}/${suggestion.comparedTo}/${index}`} suggestion={suggestion} />)
              : <Text style={t.note}>None yet · needs {models.data.minAttempts} attempts per model</Text>}
          </Section>
          <Text style={s.qualifier}>Rubric v{models.data.rubricVersion} · Wilson 95% intervals · advisory only</Text>
        </> : models.loading ? <ActivityIndicator color={theme.colors.forest} style={s.spinner} /> : <Text style={t.note}>No model data.</Text>}
      </View>}
    </ScrollView>
  </View>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  empty: { padding: theme.space.block, alignItems: "center" },
  body: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.roomy },
  title: { ...theme.type.screen, fontWeight: "700", color: theme.colors.ink, marginTop: theme.space.tight },
  sticky: { backgroundColor: theme.colors.paper, paddingVertical: theme.space.compact },
  stack: { gap: theme.space.inset, paddingTop: theme.space.iconGap },
  chart: { gap: theme.space.compact },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.compact },
  qualifier: { ...theme.type.label, color: theme.colors.mutedInk, marginTop: theme.space.iconGap },
  spinner: { marginTop: theme.space.group },
});
