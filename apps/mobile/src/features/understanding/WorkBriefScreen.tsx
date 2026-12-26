import { useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { useRouter } from "expo-router";
import type { WorkBlock, WorkBrief, WorkNarrativeStatus, WorkSection } from "@infinite/remote";
import type { Connection } from "../../api/client";
import { Button } from "../../components/Button";
import { LiveStatus, TopBar } from "../../components/Glass";
import { theme } from "../../theme";
import { WorkspaceAccess } from "./WorkspaceAccess";
import { SectionMenu } from "./SectionMenu";
import { BlockView } from "./blocks";
import { useWorkBrief, type RefreshState, type WorkBriefFailure } from "./useWorkBrief";

type BriefProps = { connection: Connection; workspaceId: string; workId: string; machine?: string };

export function WorkBriefScreen(props: BriefProps) {
  return <WorkspaceAccess connection={props.connection} workspaceId={props.workspaceId}><BriefContent {...props} /></WorkspaceAccess>;
}

function BriefContent({ connection, workspaceId, workId, machine }: BriefProps) {
  const router = useRouter();
  const { poll, result, brief, canRefresh, refreshState, refreshNarrative, requestRefresh } = useWorkBrief(connection, workspaceId, workId);
  const body = useRef<ScrollView>(null);
  const offsets = useRef<Record<string, number>>({});
  const [selected, setSelected] = useState("");
  const sections = brief?.sections ?? [];
  const active = sections.some(section => section.id === selected) ? selected : sections[0]?.id ?? "";

  const back = () => router.canGoBack()
    ? router.back()
    : router.replace({ pathname: "/understanding/[id]", params: { id: workspaceId, view: "work", ...(machine ? { machine } : {}) } });
  const openSystem = (componentId: string) => router.push({ pathname: "/understanding/[id]", params: { id: workspaceId, view: "system", component: componentId, ...(machine ? { machine } : {}) } });
  const openWork = (id: string) => router.push({ pathname: "/understanding/work", params: { workspace: workspaceId, work: id, ...(machine ? { machine } : {}) } });
  const openSource = () => {
    if (!brief) return;
    const id = workId.slice(workId.indexOf(":") + 1);
    router.push({ pathname: sourceRoute(brief.kind), params: { id, ...(machine ? { machine } : {}) } });
  };

  const jump = (id: string) => {
    setSelected(id);
    body.current?.scrollTo({ y: offsets.current[id] ?? 0, animated: false });
  };
  const track = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = event.nativeEvent.contentOffset.y + 24;
    let current = sections[0]?.id ?? "";
    for (const section of sections) if ((offsets.current[section.id] ?? 0) <= y) current = section.id;
    if (current) setSelected(current);
  };

  const refreshing = poll.refreshing;
  const title = brief?.title ?? "Work";
  const unavailable = result && result.state !== "ready" ? result : null;

  return <View style={s.fill}>
    <TopBar backLabel="workspace" onBack={back} title="Work brief"
      right={<>
        {unavailable ? null : <LiveStatus online={poll.online && brief !== null} loading={poll.loading} seen={poll.seen} stale={poll.stale} />}
        {sections.length > 1 ? <SectionMenu compact title="Jump to a section" selected={active} onSelect={jump}
          options={sections.map(section => ({ value: section.id, label: sectionLabel(section) }))} /> : null}
      </>} />
    <ScrollView ref={body} scrollEventThrottle={100} onScroll={track} keyboardShouldPersistTaps="handled" contentContainerStyle={s.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => poll.refresh()} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      {!result && poll.loading ? <ActivityIndicator style={s.loading} color={theme.colors.forest} /> : null}
      {!result && !poll.loading ? <View style={s.empty}>
        <Text style={s.emptyTitle}>{poll.stale ? "Work unavailable" : "Loading work"}</Text>
        <Text style={s.note}>{poll.stale ? "This brief is not available right now. Check the connection and pull to retry." : "Connecting to the selected machine…"}</Text>
      </View> : null}
      {unavailable ? <View style={s.empty}>
        <Text style={s.emptyTitle}>{unavailableTitle(unavailable.state)}</Text>
        <Text style={s.note}>{unavailable.error}</Text>
      </View> : null}
      {brief ? <View style={s.stack}>
        <Text style={s.title} accessibilityRole="header">{title}</Text>
        <View style={s.sourceRow}>
          <Text style={s.note}>{`${kindLabel(brief.kind)} · ${brief.source.status}`}</Text>
          <Button compact secondary title={`Open ${kindLabel(brief.kind).toLowerCase()}`} glyph="forward" onPress={openSource} />
        </View>
        <NarrativeLine narrative={shownNarrative(brief.narrative, refreshNarrative)} canRefresh={canRefresh} refreshState={refreshState} onRefresh={() => void requestRefresh()} />
        {!poll.online ? <Text style={s.notice}>{poll.seen ? `Offline · showing the last response received for this work at ${poll.seen}.` : "Offline · showing the last response received for this work."}</Text> : null}
        {sections.map(section => <SectionCard key={section.id} section={section}
          onLayout={(event: LayoutChangeEvent) => { offsets.current[section.id] = event.nativeEvent.layout.y; }}
          onOpenComponent={openSystem} onOpenWork={openWork} />)}
        {brief.coverage.map((line, index) => <Text key={`coverage-${index}`} style={s.note}>{line}</Text>)}
      </View> : null}
    </ScrollView>
  </View>;
}

function SectionCard({ section, onLayout, onOpenComponent, onOpenWork }: {
  section: WorkSection;
  onLayout: (event: LayoutChangeEvent) => void;
  onOpenComponent: (componentId: string) => void;
  onOpenWork: (workId: string) => void;
}) {
  return <View onLayout={onLayout} style={s.section}>
    <Text accessibilityRole="header" style={s.sectionTitle}>{section.title}</Text>
    {section.blocks.map((block, index) => <BlockView key={index} block={block} onOpenComponent={onOpenComponent} onOpenWork={onOpenWork} />)}
  </View>;
}

function NarrativeLine({ narrative, canRefresh, refreshState, onRefresh }: {
  narrative: WorkNarrativeStatus;
  canRefresh: boolean;
  refreshState: RefreshState;
  onRefresh: () => void;
}) {
  const refresh = canRefresh ? <Button compact secondary title="Refresh" onPress={onRefresh} /> : null;
  let line: ReactNode = null;
  switch (narrative.state) {
    case "pending":
      line = <>
        <ActivityIndicator size="small" color={theme.colors.forest} />
        <Text style={s.narrativeText}>Generating narrative…</Text>
      </>;
      break;
    case "stale":
      line = <>
        <Text style={s.narrativeText}>Narrative for an earlier revision.</Text>
        {refresh}
      </>;
      break;
    case "failed":
      line = <>
        <Text style={s.narrativeText}>{`Narrative failed: ${narrative.reason}`}</Text>
        {refresh}
      </>;
      break;
    case "unavailable":
      line = <>
        <Text style={s.narrativeText}>{narrative.reason}</Text>
        {refresh}
      </>;
      break;
    case "ready":
      break;
  }
  const refreshNote = refreshState === "denied"
    ? "Only workspace owners and controllers can refresh the narrative."
    : refreshState === "failed" ? "The refresh did not reach the host. Try again." : null;
  if (!line && !refreshNote) return null;
  return <View style={s.narrative}>
    {line ? <View style={s.narrativeRow}>{line}</View> : null}
    {refreshNote ? <Text style={s.narrativeText}>{refreshNote}</Text> : null}
  </View>;
}

function shownNarrative(current: WorkNarrativeStatus, fromRefresh: WorkNarrativeStatus | null): WorkNarrativeStatus {
  if (!fromRefresh || current.state !== "unavailable") return current;
  return fromRefresh.state === "unavailable" || fromRefresh.state === "failed" ? fromRefresh : current;
}

function sectionLabel(section: WorkSection): string {
  const count = section.blocks.reduce((total, block) => total + listCount(block), 0);
  return count ? `${section.title} ${count}` : section.title;
}

function listCount(block: WorkBlock): number {
  switch (block.kind) {
    case "facts":
    case "components":
    case "tasks":
    case "checks":
    case "decisions":
    case "questions":
    case "links":
    case "citations":
      return block.items.length;
    default:
      return 0;
  }
}

function kindLabel(kind: WorkBrief["kind"]): string { return kind === "team" ? "Teamwork" : kind === "goal" ? "Goal" : "Mission"; }
function sourceRoute(kind: WorkBrief["kind"]): "/mission/[id]" | "/team/[id]" | "/goal/[id]" {
  return kind === "mission" ? "/mission/[id]" : kind === "team" ? "/team/[id]" : "/goal/[id]";
}

function unavailableTitle(state: WorkBriefFailure): string {
  return state === "upgrade" ? "Update required" : state === "denied" ? "Access unavailable" : "Work unavailable";
}

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: theme.colors.paper },
  title: { ...theme.type.title, color: theme.colors.ink, fontWeight: "600" },
  sourceRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact },
  narrative: { gap: theme.space.tight },
  narrativeRow: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: theme.space.compact },
  narrativeText: { ...theme.type.label, color: theme.colors.mutedInk },
  content: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.block },
  stack: { paddingTop: theme.space.row, gap: theme.space.inset },
  section: { gap: theme.space.compact, paddingTop: theme.space.inset, borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  sectionTitle: { ...theme.type.body, fontWeight: "700", color: theme.colors.ink },
  notice: { marginTop: theme.space.compact, ...theme.type.label, color: theme.colors.warningInk, backgroundColor: theme.colors.warningSurface, padding: theme.space.compact, borderRadius: theme.radius.panel },
  note: { ...theme.type.label, color: theme.colors.mutedInk },
  empty: { paddingVertical: theme.space.wide, gap: theme.space.compact, alignItems: "center" },
  emptyTitle: { ...theme.type.body, fontWeight: "700", color: theme.colors.ink },
  loading: { marginTop: theme.space.open },
});
