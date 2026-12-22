import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ApiError, api, connectionKey, type Connection, type ProjectGroupList } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Chip, LiveStatus, Segmented, type SegmentOption, TopBar } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import type { UnderstandingRepository, UnderstandingWork, WorkspaceUnderstanding } from "@infinite/remote";
import { theme } from "../../theme";
import { HaltBanner } from "../halt/HaltBanner";
import { workspaceHaltScope } from "../halt/model";
import { KnowledgePanel } from "./KnowledgePanel";
import { SystemOverview } from "./SystemOverview";
import { clearUnderstandingSummary, readUnderstandingSummary, saveUnderstandingSummary } from "./offline-cache";

type ViewMode = "work" | "system";
type ReadResult = { scope: string; state: "ready" | "missing" | "upgrade" | "denied"; groupName: string; data?: WorkspaceUnderstanding; error?: string; cachedAt?: string };

type Checkout = { projectId: string; name: string };

const views: SegmentOption<ViewMode>[] = [
  { value: "work", label: "Work", glyph: "stack" },
  { value: "system", label: "System", glyph: "target" },
];

export function UnderstandingWorkspace({ connection, workspaceId }: { connection: Connection; workspaceId: string }) {
  const router = useRouter();
  const params = useLocalSearchParams<{ machine?: string; view?: string; component?: string }>();
  const key = `${connectionKey(connection)}|${connection.url}|${connection.relay?.machineId ?? "direct"}|${connection.token}|${connection.access?.clientId ?? ""}|${connection.access?.clientSecret ?? ""}`;
  const scope = `${key}\u0000${workspaceId}`;
  const scroll = useRef<ScrollView>(null);
  const content = useRef<View>(null);
  const stopped = useRef("");
  const last = useRef<ReadResult | null>(null);
  const [view, setView] = useState<ViewMode>(params.view === "system" ? "system" : "work");
  const [membership, setMembership] = useState<{ scope: string; checkouts: Checkout[] }>();
  const membershipIssued = useRef(0);
  const membershipApplied = useRef(0);

  const poll = usePoll(async () => {
    if (stopped.current === scope && last.current?.scope === scope) return last.current;
    const ticket = ++membershipIssued.current;
    const keepMembership = (checkouts: Checkout[]) => {
      if (ticket < membershipApplied.current) return;
      membershipApplied.current = ticket;
      setMembership({ scope, checkouts });
    };
    let confirmedGroupName = "";
    try {
      const groups = await api<ProjectGroupList>(connection, "/project-groups");
      const group = groups.groups.find(candidate => candidate.id === workspaceId);
      if (!group) {
        keepMembership([]);
        await clearUnderstandingSummary(connection, workspaceId);
        const result: ReadResult = { scope, state: "missing", groupName: "", error: "This workspace is no longer available on this machine." };
        last.current = result;
        stopped.current = scope;
        return result;
      }
      confirmedGroupName = group.name;
      keepMembership(group.repos.flatMap(repo => repo.checkouts.map(({ projectId, name }) => ({ projectId, name }))));
      const data = await api<WorkspaceUnderstanding>(connection, `/project-groups/${encodeURIComponent(workspaceId)}/understanding`);
      if (data.schemaVersion !== 1 || data.workspace.id !== workspaceId) {
        const result: ReadResult = { scope, state: "upgrade", groupName: group.name, error: "This host returned an unsupported Understanding version." };
        last.current = result;
        stopped.current = scope;
        return result;
      }
      const result: ReadResult = { scope, state: "ready", groupName: group.name, data };
      last.current = result;
      void saveUnderstandingSummary(connection, data);
      return result;
    } catch (error) {
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        await clearUnderstandingSummary(connection, workspaceId).catch(() => {});
        const result: ReadResult = error.status === 404 && confirmedGroupName
          ? { scope, state: "upgrade", groupName: confirmedGroupName, error: "Update this host to use Workspace Understanding." }
          : error.status === 404
            ? { scope, state: "missing", groupName: "", error: "This workspace is no longer available on this machine." }
            : { scope, state: "denied", groupName: confirmedGroupName, error: "This device no longer has access to this workspace." };
        last.current = result;
        stopped.current = scope;
        return result;
      }
      const cached = await readUnderstandingSummary(connection, workspaceId);
      if (cached) {
        const result: ReadResult = { scope, state: "ready", groupName: cached.data.workspace.name, data: cached.data, cachedAt: cached.cachedAt };
        last.current = result;
        return result;
      }
      throw error;
    }
  }, 5000, [connection, scope]);

  useEffect(() => {
    if (stopped.current && stopped.current !== scope) stopped.current = "";
    if (last.current?.scope !== scope) last.current = null;
  }, [scope]);

  const result = poll.data?.scope === scope ? poll.data : null;
  const data = result?.state === "ready" ? result.data : undefined;
  const repoById = new Map(data?.repositories.map(repo => [repo.id, repo]) ?? []);
  const groupName = result?.groupName || data?.workspace.name || "Workspace";
  const checkouts = membership?.scope === scope ? membership.checkouts : [];
  const haltScope = workspaceHaltScope(data?.repositories ?? [], checkouts);
  const back = () => router.canGoBack() ? router.back() : router.replace({ pathname: "/(tabs)/understanding", params: { ...(params.machine ? { machine: params.machine } : {}) } });
  const revealKnowledge = (anchor: View | null) => {
    requestAnimationFrame(() => {
      if (!anchor || !content.current) return;
      anchor.measureLayout(content.current, (_x, y) => scroll.current?.scrollTo({ y, animated: false }), () => {});
    });
  };
  const openRepo = (_id: string) => setView("system");

  return <View style={s.fill}>
    <TopBar backLabel="Understand" onBack={back} right={<LiveStatus online={poll.online && result?.state === "ready" && !result.cachedAt} loading={poll.loading} seen={poll.seen} stale={poll.stale} />} />
    <Text accessibilityRole="header" accessibilityLabel={groupName} numberOfLines={2} style={s.title}>{groupName}</Text>
    <Segmented options={views} value={view} onChange={setView} style={s.segment} />
    <HaltBanner connection={connection} place={{ projectIds: haltScope.projectIds }} names={haltScope.name} style={s.halt} />
    <ScrollView ref={scroll} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={() => { stopped.current = ""; poll.refresh(); }} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View ref={content}>
      {!result && poll.loading ? <ActivityIndicator style={s.loading} color={theme.colors.forest} /> : null}
      {!result && !poll.loading ? <View style={s.empty}>
        <Text style={s.emptyTitle}>{poll.stale ? "Workspace unavailable" : "Loading workspace"}</Text>
        <Text style={s.note}>{poll.stale ? "No saved brief. Pull to retry." : "Connecting…"}</Text>
      </View> : null}
      {result?.state === "missing" || result?.state === "upgrade" || result?.state === "denied" ? <View style={s.empty}>
        <Text style={s.emptyTitle}>{result.state === "upgrade" ? "Update required" : result.state === "denied" ? "Access unavailable" : "Workspace unavailable"}</Text>
        <Text style={s.note}>{result.error}</Text>
      </View> : null}
      {data && (result?.cachedAt || !poll.online) ? <Text style={s.notice}>{result?.cachedAt ? `Offline · cached overview from ${date(result.cachedAt)}. Only workspace and repository labels and state are available.` : `Offline · last updated ${date(data.observedAt)}.`}</Text> : null}
      {data ? view === "work"
        ? <WorkView data={data} repoById={repoById} onOpenRepo={openRepo} connection={connection} workspaceId={workspaceId} readGeneration={`${poll.seen}|${data.observedAt}/${data.workspace.revision}`} offline={!poll.online || Boolean(result?.cachedAt)} onComponentNavigate={revealKnowledge} />
        : <SystemView data={data} connection={connection} workspaceId={workspaceId} readGeneration={`${poll.seen}|${data.observedAt}/${data.workspace.revision}`} offline={!poll.online || Boolean(result?.cachedAt)} onComponentNavigate={revealKnowledge} initialComponent={params.component} />
        : null}
      </View>
    </ScrollView>
  </View>;
}

function WorkView({ data, repoById, onOpenRepo, connection, workspaceId, readGeneration, offline, onComponentNavigate }: {
  data: WorkspaceUnderstanding;
  repoById: Map<string, UnderstandingRepository>;
  onOpenRepo: (id: string) => void;
  connection: Connection;
  workspaceId: string;
  readGeneration: string;
  offline: boolean;
  onComponentNavigate: (anchor: View | null) => void;
}) {
  const anchor = useRef<View>(null);
  const router = useRouter();
  const openWork = (id: string) => router.push({ pathname: "/understanding/work", params: { workspace: workspaceId, work: id, machine: connectionKey(connection) } });
  return <View style={s.stack}>
    <Text accessibilityRole="header" style={s.heading}>Work <Text style={s.count}>{data.work.length}</Text></Text>
    {!data.work.length ? <Text style={s.note}>No work records are available for this workspace.</Text> : null}
    {data.work.map(item => <WorkCard key={item.id} item={item} repoById={repoById} onOpen={() => openWork(item.id)} onOpenRepo={onOpenRepo} />)}
    <MembershipMap repositories={data.repositories} onPress={onOpenRepo} />
    <View ref={anchor}><KnowledgePanel onComponentNavigate={() => onComponentNavigate(anchor.current)} key={`${connectionKey(connection)}|${connection.url}|${connection.token}|${workspaceId}`} connection={connection} workspaceId={workspaceId} knowledge={data.knowledge} readGeneration={readGeneration} defaultArea="catalog" repositories={data.repositories} work={data.work} offline={offline} /></View>
    {data.coverage.map((line, index) => <Text key={`coverage-${index}`} style={s.note}>{line}</Text>)}
  </View>;
}

function WorkCard({ item, repoById, onOpen, onOpenRepo }: {
  item: UnderstandingWork;
  repoById: Map<string, UnderstandingRepository>;
  onOpen: () => void;
  onOpenRepo: (id: string) => void;
}) {
  const repoNames = item.repositoryIds.map(id => repoById.get(id)).filter((repo): repo is UnderstandingRepository => Boolean(repo));
  return <View style={s.card}>
    <Pressable accessibilityRole="button" accessibilityLabel={`Open work brief for ${item.title}`} onPress={onOpen} style={({ pressed }) => [s.workHead, pressed && s.pressed]}>
      <Glyph name="file" size={20} color={theme.colors.forest} />
      <View style={s.workMain}>
        <Text style={s.workTitle}>{item.title}</Text>
        <Text style={s.meta}>{kindLabel(item.kind)} · {item.status} · updated {date(item.updatedAt)}</Text>
      </View>
      <Glyph name="forward" size={13} color={theme.colors.mutedInk} />
    </Pressable>
    {item.scope === "partial" ? <Text style={s.notice}>Partial association · some request or report details are withheld because the work spans other workspaces.</Text> : null}
    {repoNames.length ? <View style={s.chips}>{repoNames.map(repo => <Chip key={repo.id} label={repo.name} onPress={() => onOpenRepo(repo.id)} accessibilityLabel={`Open associated repository ${repo.name} in System`} />)}</View> : null}
  </View>;
}

function MembershipMap({ repositories, onPress }: { repositories: UnderstandingRepository[]; onPress: (id: string) => void }) {
  return <View style={s.map}>
    <Text accessibilityRole="header" style={s.heading}>Repositories <Text style={s.count}>{repositories.length}</Text></Text>
    {repositories.map(repo => <Pressable key={repo.id} accessibilityRole="button" accessibilityLabel={`Open repository ${repo.name}`} onPress={() => onPress(repo.id)} style={({ pressed }) => [s.repoNode, pressed && s.pressed]}>
      <Glyph name="folder" size={20} color={theme.colors.forest} />
      <View style={s.workMain}>
        <Text style={s.nodeText}>{repo.name}</Text>
        <Text style={s.meta}>{repo.checkoutIds.length} {repo.checkoutIds.length === 1 ? "checkout" : "checkouts"}</Text>
      </View>
      <Glyph name="forward" size={13} color={theme.colors.mutedInk} />
    </Pressable>)}
    {!repositories.length ? <Text style={s.note}>No repository membership is recorded.</Text> : null}
  </View>;
}

function SystemView({ data, connection, workspaceId, readGeneration, offline, onComponentNavigate, initialComponent }: { data: WorkspaceUnderstanding; connection: Connection; workspaceId: string; readGeneration: string; offline: boolean; onComponentNavigate: (anchor: View | null) => void; initialComponent?: string }) {
  const anchor = useRef<View>(null);
  const [open, setOpen] = useState({ id: initialComponent ?? "", nonce: initialComponent ? 1 : 0 });
  return <View style={s.stack}>
    <SystemOverview connection={connection} workspaceId={workspaceId} data={data} offline={offline}
      onOpenComponent={id => { setOpen(previous => ({ id, nonce: previous.nonce + 1 })); onComponentNavigate(anchor.current); }} />
    <View ref={anchor}><KnowledgePanel onComponentNavigate={() => onComponentNavigate(anchor.current)} key={`${connectionKey(connection)}|${connection.url}|${connection.token}|${workspaceId}`} connection={connection} workspaceId={workspaceId} knowledge={data.knowledge} readGeneration={readGeneration} defaultArea="components" openComponentId={open.id} openComponentNonce={open.nonce} repositories={data.repositories} work={data.work} offline={offline} /></View>
    {data.coverage.filter(line => line.includes("shown here")).map((line, index) => <Text key={`coverage-${index}`} style={s.note}>{line}</Text>)}
    <Text style={s.note}>Generated from the code and the work records. It does not mean anything is deployed or approved.</Text>
  </View>;
}

function kindLabel(kind: UnderstandingWork["kind"]) { return kind === "team" ? "Teamwork" : kind === "goal" ? "Goal" : "Mission"; }
function date(value: string) { const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? "time not recorded" : parsed.toLocaleString(); }

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: theme.colors.paper },
  title: { marginHorizontal: 16, marginBottom: 12, fontSize: 22, lineHeight: 28, fontWeight: "600", color: theme.colors.ink },
  segment: { marginHorizontal: 16, marginBottom: 6 },
  halt: { marginHorizontal: 16, marginBottom: 4 },
  content: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 36 },
  stack: { gap: 8 },
  heading: { marginTop: 8, fontSize: 17, fontWeight: "700", color: theme.colors.ink },
  count: { fontSize: 13, fontWeight: "400", color: theme.colors.mutedInk },
  map: { gap: 6, marginTop: 10 },
  repoNode: { minHeight: 52, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  nodeText: { fontSize: 15, fontWeight: "600", color: theme.colors.ink },
  card: { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule, paddingVertical: 8, gap: 8 },
  workHead: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 10 },
  workMain: { flex: 1, minWidth: 0, gap: 4 },
  workTitle: { fontSize: 15, lineHeight: 21, fontWeight: "600", color: theme.colors.ink },
  meta: { fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
  detail: { paddingTop: 10, gap: 10 },
  section: { gap: 5, paddingTop: 4 },
  label: { fontSize: 13, lineHeight: 18, fontWeight: "700", color: theme.colors.secondaryInk },
  body: { fontSize: 13, lineHeight: 19, color: theme.colors.ink, flexShrink: 1 },
  chips: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7 },
  notice: { fontSize: 13, lineHeight: 19, color: theme.colors.warningInk, backgroundColor: theme.colors.warningSurface, padding: 9, borderRadius: theme.radius.card },
  note: { fontSize: 13, lineHeight: 19, color: theme.colors.mutedInk },
  empty: { paddingVertical: 42, gap: 8, alignItems: "center" },
  emptyTitle: { fontSize: 16, fontWeight: "700", color: theme.colors.ink },
  loading: { marginTop: 54 },
  pressed: { backgroundColor: theme.colors.secondarySurface },
});
