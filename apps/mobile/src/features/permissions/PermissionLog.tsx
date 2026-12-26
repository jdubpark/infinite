import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { ago, api, connectionKey, type Connection } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { LiveStatus, Sheet, SheetRow, TopBar } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { Section, t } from "../teams/parts";
import {
  aboveUsualRate, allVerdicts, decisionFlags, decisionRows, filtered, FLAG_RULE, flagSummary, learnWorkspaces, logPath, NO_FILTERS,
  rateBreakdown, refusedStatus, SINCE_LABELS, SINCE_OPTIONS, toggleFilter, workspaceChoices,
  type FlagSnapshot, type LogFilters, type PermissionStatus, type Rates, type StatusLoad, type Workspace,
} from "./filters";
import { PermissionAgentStatus } from "./PermissionAgentStatus";
import { verdictColors, verdictWords, type Candidate, type DecisionEntry, type LogPage } from "./model";

function olderErrorMessage(failure: unknown) {
  const detail = failure instanceof Error ? failure.message.trim() : "";
  return detail ? `Could not load older decisions: ${detail}` : "Could not load older decisions.";
}

export function PermissionLog({ connection }: { connection: Connection }) {
  return <MachineLog key={connectionKey(connection)} connection={connection} />;
}

function MachineLog({ connection }: { connection: Connection }) {
  const router = useRouter(), machine = connectionKey(connection);
  const [filters, setFilters] = useState<LogFilters>(NO_FILTERS);
  const [picker, setPicker] = useState<"workspace" | "since" | null>(null);
  const scope = JSON.stringify(filters);
  const sequence = useRef(0);
  const [snapshot, setSnapshot] = useState<FlagSnapshot | null>(null);
  async function loadWithFlags<T extends Pick<LogPage, "rateFlags">>(path: string) {
    const order = ++sequence.current;
    const result = await api<T>(connection, path);
    setSnapshot(previous => decisionFlags(previous, order, result.rateFlags));
    return result;
  }
  const log = usePoll(async () => {
    const requestedAt = Date.now();
    const page = await loadWithFlags<LogPage>(logPath(filters, undefined, requestedAt));
    return { ...page, scope, requestedAt };
  }, 15000, [connection, scope]);
  const current = log.data?.scope === scope ? log.data : null;
  const candidates = usePoll(() => api<{ candidates: Candidate[] }>(connection, "/permissions/candidates?limit=20"), 30000, [connection]);
  const status = usePoll<StatusLoad>(async () => {
    try {
      return { kind: "status", status: await loadWithFlags<PermissionStatus>("/permissions/status") };
    } catch (failure) {
      const refused = refusedStatus(failure);
      if (refused) return refused;
      throw failure;
    }
  }, 30000, [connection]);
  const permissionStatus = status.data?.kind === "status" ? status.data.status : null;
  const [seenWorkspaces, setSeenWorkspaces] = useState<Workspace[]>([]);
  const [trackedScope, setTrackedScope] = useState(scope);
  const [older, setOlder] = useState<{ scope: string; entries: DecisionEntry[]; next?: string } | null>(null);
  const [olderLoad, setOlderLoad] = useState<{ epoch: number; scope: string } | null>(null);
  const [olderError, setOlderError] = useState<{ scope: string; message: string } | null>(null);
  const olderEpoch = useRef(0);
  if (trackedScope !== scope) {
    setTrackedScope(scope);
    setOlder(null);
    setOlderLoad(null);
    setOlderError(null);
  }
  useEffect(() => {
    olderEpoch.current += 1;
    return () => { olderEpoch.current += 1; };
  }, [scope]);
  const extra = current?.next && older?.scope === scope ? older : null;
  const loadingOlder = olderLoad?.scope === scope;
  const paginationError = olderError?.scope === scope ? olderError.message : "";
  const next = extra ? extra.next : current?.next;
  const rows = current ? decisionRows(current.entries, extra?.entries ?? [], filters.since, current.requestedAt) : [];
  const flags = snapshot?.flags;
  const learned = learnWorkspaces(seenWorkspaces, rows);
  if (learned !== seenWorkspaces) setSeenWorkspaces(learned);
  const workspaces = workspaceChoices(permissionStatus?.workspaces, learned, filters.workspace);
  const workspaceLabel = filters.workspace ? workspaces.find(item => item.workspaceId === filters.workspace)?.name ?? filters.workspace : "All workspaces";
  const open = (id: string) => router.push({ pathname: "/permissions/[id]", params: { id, machine } });
  function back() { if (router.canGoBack()) router.back(); else router.replace({ pathname: "/(tabs)/sessions", params: { machine } }); }
  async function showOlder() {
    if (!next || loadingOlder) return;
    const epoch = olderEpoch.current;
    setOlderLoad({ epoch, scope });
    setOlderError(null);
    try {
      const page = await loadWithFlags<LogPage>(logPath(filters, next));
      if (olderEpoch.current !== epoch) return;
      setOlder(previous => ({
        scope,
        entries: [...(previous?.scope === scope ? previous.entries : []), ...page.entries],
        next: page.next,
      }));
    } catch (failure) {
      if (olderEpoch.current !== epoch) return;
      setOlderError({ scope, message: olderErrorMessage(failure) });
    } finally {
      if (olderEpoch.current === epoch) setOlderLoad(null);
    }
  }
  const top = <TopBar backLabel="Sessions" onBack={back} right={<LiveStatus online={log.online} loading={log.loading} seen={log.seen} stale={log.stale} />} />;
  return <View style={s.fill}>
    {top}
    {log.stale && current ? <Text style={t.banner}>Offline · last received decisions.</Text> : null}
    <ScrollView style={s.fill} contentContainerStyle={s.body}
      refreshControl={<RefreshControl refreshing={log.refreshing || status.refreshing} onRefresh={() => { log.refresh(); candidates.refresh(); status.refresh(); }} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <Text style={s.title} accessibilityRole="header">Permission decisions</Text>
      <View style={s.filterGroup}>
        <View style={s.filters} accessibilityRole="toolbar" accessibilityLabel="Filter decision verdicts">
          <FilterChip label="All" selected={!filters.rejected && !filters.raised} onPress={() => setFilters(allVerdicts)} />
          <FilterChip label="Rejected" selected={filters.rejected} onPress={() => setFilters(previous => toggleFilter(previous, "rejected"))} />
          <FilterChip label="Raised" selected={filters.raised} onPress={() => setFilters(previous => toggleFilter(previous, "raised"))} />
        </View>
        <View style={s.filters} accessibilityRole="toolbar" accessibilityLabel="Filter decision scope">
          <FilterChip label={workspaceLabel} menu="Workspace" selected={Boolean(filters.workspace)} onPress={() => setPicker("workspace")} />
          <FilterChip label={SINCE_LABELS[filters.since]} menu="Time" selected={Boolean(filters.since)} onPress={() => setPicker("since")} />
        </View>
      </View>
      <PermissionAgentStatus status={permissionStatus} loading={status.loading} stale={!status.online} />
      <RateSummary load={status.data} loading={status.loading} note={flagSummary(flags)} />
      {flags?.length ? <Section title="Above the usual rate" count={flags.length}>
        {flags.map(flag => <View key={`${flag.workspaceId}/${flag.sessionId}`} style={s.flag}>
          <Text style={t.mono} selectable>{flag.sessionId}</Text>
          <Text style={t.note}>{workspaces.find(workspace => workspace.workspaceId === flag.workspaceId)?.name ?? flag.workspaceId} · {flag.lastHour} decisions in the last hour · flagged above {flag.threshold}</Text>
        </View>)}
        <Text style={t.note}>{FLAG_RULE}</Text>
      </Section> : null}
      <Section title="Decisions" count={rows.length || undefined}>
        {rows.map(entry => <DecisionRow key={entry.id} entry={entry} onPress={() => open(entry.id)}
          detail={[entry.workspaceName ?? entry.workspaceId, ago(entry.at), entry.marks.length ? "marked wrong" : "", aboveUsualRate(flags, entry) ? "above usual rate" : ""].filter(Boolean).join(" · ")} />)}
        {!rows.length ? current ? <Text style={t.note}>{filtered(filters) ? "No decision matches these filters." : "The permission agent has recorded no decision yet."}</Text>
          : log.stale ? <Text style={t.note}>The decision log is unavailable.</Text> : <ActivityIndicator color={theme.colors.forest} style={s.spinner} /> : null}
        {next && current ? <View style={s.older}>
          <Button compact secondary title={loadingOlder ? "Loading…" : "Show older decisions"} disabled={loadingOlder} onPress={() => void showOlder()} />
          {paginationError ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={t.error}>{paginationError}</Text> : null}
        </View> : null}
      </Section>
      {candidates.data?.candidates.length ? <Section title="Offered as replay cases" count={candidates.data.candidates.length}>
        {candidates.data.candidates.map(candidate => <DecisionRow key={candidate.decisionId} entry={candidate.decision} onPress={() => open(candidate.decisionId)}
          detail={`${candidate.sources.map(source => source === "reopened" ? "reopened" : "marked wrong").join(" and ")} · labelled ${candidate.label}`} />)}
        <Text style={t.note}>You choose which decisions to add to the replay set.</Text>
      </Section> : null}
    </ScrollView>
    <Sheet visible={picker === "workspace"} onClose={() => setPicker(null)} title="Workspace">
      <ScrollView style={s.sheetList}>
        <SheetRow label="All workspaces" selected={!filters.workspace} onPress={() => { setFilters(previous => ({ ...previous, workspace: "" })); setPicker(null); }} />
        {workspaces.map(workspace => <SheetRow key={workspace.workspaceId} label={workspace.name} selected={filters.workspace === workspace.workspaceId}
          onPress={() => { setFilters(previous => ({ ...previous, workspace: workspace.workspaceId })); setPicker(null); }} />)}
      </ScrollView>
    </Sheet>
    <Sheet visible={picker === "since"} onClose={() => setPicker(null)} title="Time">
      <ScrollView style={s.sheetList}>
      {SINCE_OPTIONS.map(since => <SheetRow key={since || "any"} label={SINCE_LABELS[since]} selected={filters.since === since}
        onPress={() => { setFilters(previous => ({ ...previous, since })); setPicker(null); }} />)}
      </ScrollView>
    </Sheet>
  </View>;
}

function FilterChip({ label, menu, selected, onPress }: { label: string; menu?: string; selected: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }} accessibilityLabel={menu ? `${menu}: ${label}` : undefined}
    onPress={onPress} style={({ pressed }) => [s.chip, selected && s.chipOn, pressed && s.pressed]}>
    <Text numberOfLines={menu ? 1 : undefined} style={[s.chipText, selected && s.chipTextOn]}>{label}</Text>
    {menu ? <Glyph name="down" size={theme.icon.inline} color={selected ? theme.colors.white : theme.colors.secondaryInk} /> : null}
  </Pressable>;
}

function RateSummary({ load, loading, note }: { load: StatusLoad | null; loading: boolean; note: string }) {
  const status = load?.kind === "status" ? load.status : null;
  return <View style={s.rates}>
    {status?.rates ? <>
      <Text style={t.label}>Workspace decision rates</Text>
      <Text style={t.note}>These rates cover the workspace journal. Team coordinator reviews are separate.</Text>
      <View style={s.figures}>
        <RateFigure label="Last hour" rates={status.rates.lastHour} />
        <RateFigure label="Last 24 hours" rates={status.rates.lastDay} />
      </View>
    </> : <Text style={t.note}>{load?.kind === "refused" ? load.message : loading ? "Loading decision rates…" : "Decision rates are unavailable."}</Text>}
    {note ? <Text style={t.note}>{note}</Text> : null}
  </View>;
}

function RateFigure({ label, rates }: { label: string; rates: Rates }) {
  return <View style={s.figure}>
    <View accessible accessibilityLabel={`${label}: ${rates.decisions} decisions, ${rateBreakdown(rates)}`} style={s.figureBody}>
      <Text style={s.figureLabel}>{label}</Text>
      <Text style={s.figureValue}>{rates.decisions}</Text>
      <Text style={t.note}>{rateBreakdown(rates)}</Text>
    </View>
  </View>;
}

function DecisionRow({ entry, detail, onPress }: { entry: Pick<DecisionEntry, "action" | "verdict" | "code" | "interruptClass">; detail: string; onPress: () => void }) {
  const action = entry.action.summary || entry.action.tool;
  return <Pressable accessibilityRole="button" accessibilityLabel={`${verdictWords(entry)}: ${action}. ${detail}`} onPress={onPress} hitSlop={theme.space.tight} style={({ pressed }) => [s.row, pressed && s.pressed]}>
    <View style={[s.dot, { backgroundColor: verdictColors[entry.verdict] }]} />
    <View style={s.rowMain}>
      <Text style={s.action}>{action}</Text>
      <Text style={[s.verdict, { color: entry.verdict === "allow" ? theme.colors.secondaryInk : verdictColors[entry.verdict] }]}>{verdictWords(entry)}</Text>
      <Text style={s.detail}>{detail}</Text>
    </View>
    <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
  </Pressable>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.roomy },
  title: { ...theme.type.screen, fontWeight: "700", color: theme.colors.ink, marginTop: theme.space.tight },
  filterGroup: { backgroundColor: theme.colors.paper, paddingVertical: theme.space.compact, gap: theme.space.iconGap, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.compact },
  chip: { flexDirection: "row", alignItems: "center", gap: theme.space.iconGap, minHeight: theme.size.target, minWidth: theme.size.target, maxWidth: "100%", paddingHorizontal: theme.space.inset, borderRadius: theme.radius.control, backgroundColor: theme.colors.secondarySurface },
  chipOn: { backgroundColor: theme.colors.forest },
  chipText: { flexShrink: 1, ...theme.type.label, fontWeight: "600", color: theme.colors.secondaryInk },
  chipTextOn: { color: theme.colors.white },
  rates: { gap: theme.space.compact, marginTop: theme.space.compact },
  figures: { flexDirection: "row", flexWrap: "wrap", gap: theme.space.row },
  figure: { flexBasis: theme.size.figureMin, flexGrow: 1, minWidth: 0, paddingVertical: theme.space.row, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  figureBody: { gap: theme.space.micro },
  figureLabel: { ...theme.type.label, fontWeight: "600", color: theme.colors.secondaryInk },
  figureValue: { ...theme.type.title, fontWeight: "600", color: theme.colors.ink, fontVariant: ["tabular-nums"] },
  sheetList: { flexGrow: 0 },
  flag: { gap: theme.space.tight, paddingVertical: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  row: { minHeight: theme.size.bar, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.rule },
  dot: { width: theme.size.dot, height: theme.size.dot, borderRadius: theme.radius.capsule, alignSelf: "flex-start", marginTop: theme.space.iconGap },
  rowMain: { flex: 1, minWidth: 0, gap: theme.space.tight },
  action: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  verdict: { ...theme.type.label, fontWeight: "600" },
  detail: { ...theme.type.label, color: theme.colors.mutedInk },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  older: { alignItems: "flex-start", gap: theme.space.iconGap, paddingTop: theme.space.iconGap },
  spinner: { marginTop: theme.space.group },
});
