import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ApiError, connectionKey, type Connection, type ProjectGroupList } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { LiveStatus, TopBar } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import type { UnderstandingRepository, UnderstandingWork, WorkspaceUnderstanding } from "@infinite/remote";
import { age } from "../../status";
import { theme } from "../../theme";
import { HaltBanner } from "../halt/HaltBanner";
import { workspaceHaltScope } from "../halt/model";
import { Disclosure } from "../teams/parts";
import { KnowledgePanel, type ComponentDetail } from "./KnowledgePanel";
import { SectionMenu } from "./SectionMenu";
import { closeWorkspace, WorkspaceAccess, workspaceApi, workspaceScope, workspaceStatusAfter404 } from "./WorkspaceAccess";
import { SystemOverview } from "./SystemOverview";
import { clearUnderstandingSummary, readUnderstandingSummary, saveUnderstandingSummary } from "./offline-cache";

type ViewMode = typeof views[number]["value"];
type ReadResult = {
  scope: string;
  state: "ready" | "missing" | "upgrade" | "denied";
  groupName: string;
  data?: WorkspaceUnderstanding;
  component?: ComponentDetail;
  error?: string;
  cachedAt?: string;
  receivedAt?: number;
};

type Checkout = { projectId: string; name: string };

const views = [
  { value: "system", label: "Architecture", glyph: "architecture" },
  { value: "components", label: "Components", glyph: "stack" },
  { value: "work", label: "Work", glyph: "file" },
  { value: "catalog", label: "Projects and plans", glyph: "folder" },
  { value: "delivery", label: "Delivery", glyph: "send" },
  { value: "maintenance", label: "Maintenance", glyph: "settings" },
] as const;

type WorkspaceProps = { connection: Connection; workspaceId: string };

export function UnderstandingWorkspace(props: WorkspaceProps) {
  return <WorkspaceAccess {...props}><WorkspaceContent {...props} /></WorkspaceAccess>;
}

function WorkspaceContent({ connection, workspaceId }: WorkspaceProps) {
  const router = useRouter();
  const params = useLocalSearchParams<{ machine?: string; view?: string; component?: string; repository?: string }>();
  const scope = workspaceScope(connection, workspaceId);
  const stopped = useRef("");
  const last = useRef<ReadResult | null>(null);
  const view = views.find(item => item.value === (params.component ? "components" : params.view)) ?? views[0];
  const scroll = useRef<ScrollView>(null);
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
      const groups = await workspaceApi<ProjectGroupList>(connection, workspaceId, "/project-groups");
      const group = groups.groups.find(candidate => candidate.id === workspaceId);
      if (!group) {
        keepMembership([]);
        closeWorkspace(connection, workspaceId, "missing");
        const result: ReadResult = { scope, state: "missing", groupName: "", error: "This workspace is no longer available on this machine." };
        last.current = result;
        stopped.current = scope;
        return result;
      }
      confirmedGroupName = group.name;
      keepMembership(group.repos.flatMap(repo => repo.checkouts.map(({ projectId, name }) => ({ projectId, name }))));
      const base = `/project-groups/${encodeURIComponent(workspaceId)}/understanding`;
      const data = await workspaceApi<WorkspaceUnderstanding>(connection, workspaceId, base);
      if (data.schemaVersion !== 1 || data.workspace.id !== workspaceId) {
        const result: ReadResult = { scope, state: "upgrade", groupName: group.name, error: "This host returned an unsupported Understanding version." };
        last.current = result;
        stopped.current = scope;
        return result;
      }
      const result: ReadResult = { scope, state: "ready", groupName: group.name, data, receivedAt: Date.now() };
      if (params.component) {
        try {
          const detail = await workspaceApi<ComponentDetail>(connection, workspaceId, `${base}/components/${encodeURIComponent(params.component)}`);
          if (detail.component.id === params.component) result.component = detail;
          else result.error = "This component is unavailable.";
        } catch (error) {
          if (error instanceof ApiError && [401, 403].includes(error.status)) throw error;
          result.error = error instanceof ApiError && error.status === 404
            ? "This component is no longer available."
            : "Could not load this component. Pull to retry.";
        }
      }
      last.current = result;
      return result;
    } catch (error) {
      const status = error instanceof ApiError && error.status === 404
        ? await workspaceStatusAfter404(connection, workspaceId, error) : null;
      if (status === "missing" || status === "unsupported" || (error instanceof ApiError && [401, 403].includes(error.status))) {
        if (status === "missing") closeWorkspace(connection, workspaceId, "missing");
        else if (status === "unsupported") await clearUnderstandingSummary(connection, workspaceId).catch(() => {});
        const result: ReadResult = status === "unsupported"
          ? { scope, state: "upgrade", groupName: confirmedGroupName, error: "Update this host to use Workspace Understanding." }
          : status === "missing"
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
  }, 5000, [connection, scope, params.component]);

  useEffect(() => {
    if (stopped.current && stopped.current !== scope) stopped.current = "";
    if (last.current?.scope !== scope) last.current = null;
  }, [scope]);

  const result = poll.data?.scope === scope ? poll.data : null;
  const data = result?.state === "ready" ? result.data : undefined;
  const receivedAt = result?.state === "ready" ? result.receivedAt : undefined;
  useEffect(() => {
    if (data && receivedAt !== undefined) void saveUnderstandingSummary(connection, data, receivedAt).catch(() => {});
  }, [connection, data, receivedAt]);
  const groupName = result?.groupName || data?.workspace.name || "Workspace";
  const checkouts = membership?.scope === scope ? membership.checkouts : [];
  const haltScope = workspaceHaltScope(data?.repositories ?? [], checkouts);
  const back = () => router.canGoBack() ? router.back() : router.replace({ pathname: "/(tabs)/understanding", params: { ...(params.machine ? { machine: params.machine } : {}) } });
  const open = (target: ViewMode, detail: { component?: string; repository?: string } = {}) =>
    router.push({ pathname: "/understanding/[id]", params: { id: workspaceId, machine: connectionKey(connection), view: target, ...detail } });
  const openComponent = (component: string) => open("components", component ? { component } : {});
  const openRepo = (repository: string) => open("system", { repository });
  const openWork = (work: string) => router.push({ pathname: "/understanding/work", params: { workspace: workspaceId, work, machine: connectionKey(connection) } });
  const offline = !poll.online || Boolean(result?.cachedAt);

  const componentUnavailable = Boolean(params.component && result?.component?.component.id !== params.component);

  function content() {
    if (!data) return null;
    if (result?.cachedAt) return <View style={s.stack}>
      {data.repositories.map(repo => <View key={repo.id} style={s.repoNode}>
        <Text style={[s.nodeText, s.workMain]}>{repo.name}</Text>
        <Text style={s.meta}>{repo.state}</Text>
      </View>)}
      {data.coverage.map((line, index) => <Text key={index} style={s.note}>{line}</Text>)}
    </View>;
    if (view.value === "system") return <SystemOverview key={scope} connection={connection} workspaceId={workspaceId}
      data={data} offline={offline} initialRepository={params.repository} onOpenComponent={openComponent} />;
    if (view.value === "work") {
      const repoById = new Map(data.repositories.map(repo => [repo.id, repo]));
      return <View style={s.stack}>
        {!data.work.length ? <Text style={s.note}>No work records for this workspace.</Text> : null}
        {data.work.map(item => <WorkCard key={item.id} item={item} now={result?.receivedAt ?? 0} repoById={repoById} onOpen={() => openWork(item.id)} onOpenRepo={openRepo} />)}
        <MembershipMap repositories={data.repositories} onPress={openRepo} />
        {data.coverage.map((line, index) => <Text key={index} style={s.note}>{line}</Text>)}
      </View>;
    }
    if (componentUnavailable) {
      return result?.error ? <Text accessibilityRole="alert" style={s.notice}>{result.error}</Text>
        : <ActivityIndicator color={theme.colors.forest} accessibilityLabel="Loading component details" />;
    }
    return null;
  }

  return <View style={s.fill}>
    <TopBar backLabel="previous screen" onBack={back} title={groupName} right={<LiveStatus online={!offline && result?.state === "ready"} loading={poll.loading} seen={result?.cachedAt ? "" : poll.seen} stale={poll.stale || Boolean(result?.cachedAt)} />} />
    {data && !result?.cachedAt ? <View style={s.header}>
      {params.component ? <Pressable accessibilityRole="button" accessibilityLabel="All components" onPress={() => open("components")}
        style={({ pressed }) => [s.allComponents, pressed && s.pressed]}>
        <Glyph name="stack" size={theme.icon.small} color={theme.colors.forest} />
        <Text style={s.linkText}>All components</Text>
      </Pressable> : <Text accessibilityRole="header" style={s.title}>{view.label}</Text>}
      <SectionMenu title="Workspace sections" options={views} selected={view.value}
        onSelect={next => { if (next !== view.value || params.component) open(next); }} />
    </View> : null}
    <HaltBanner connection={connection} place={{ projectIds: haltScope.projectIds }} names={haltScope.name} style={s.halt} />
    <ScrollView ref={scroll} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={() => { stopped.current = ""; poll.refresh(); }} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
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
      {content()}
      {data && view.value !== "system" && view.value !== "work" ? <KnowledgePanel key={scope}
        connection={connection} workspaceId={workspaceId} knowledge={data.knowledge} area={view.value}
        readGeneration={`${poll.seen}|${data.observedAt}/${data.workspace.revision}`} detail={params.component ? result?.component : undefined}
        navigateComponent={openComponent} repositories={data.repositories} work={data.work} offline={offline}
        onBeginEdit={() => scroll.current?.scrollTo({ y: 0, animated: false })}
        onCatalogSaved={() => poll.refresh()}
        suspended={Boolean(result?.cachedAt) || componentUnavailable} /> : null}
    </ScrollView>
  </View>;
}

function WorkCard({ item, now, repoById, onOpen, onOpenRepo }: {
  item: UnderstandingWork;
  now: number;
  repoById: Map<string, UnderstandingRepository>;
  onOpen: () => void;
  onOpenRepo: (id: string) => void;
}) {
  const repoNames = item.repositoryIds.map(id => repoById.get(id)).filter((repo): repo is UnderstandingRepository => Boolean(repo));
  const links = repoNames.map(repo => <Pressable key={repo.id} accessibilityRole="button" accessibilityLabel={`Open architecture for ${repo.name}`}
    onPress={() => onOpenRepo(repo.id)} style={({ pressed }) => [s.repositoryLink, pressed && s.pressed]}>
    <Glyph name="architecture" size={theme.icon.small} color={theme.colors.forest} />
    <Text style={s.linkText}>{repo.name}</Text>
  </Pressable>);
  return <View style={s.card}>
    <Pressable accessibilityRole="button" accessibilityLabel={`Open work brief for ${item.title}, ${item.status}, updated ${date(item.updatedAt)}`} onPress={onOpen} style={({ pressed }) => [s.workHead, pressed && s.pressed]}>
      <Glyph name="file" size={theme.icon.action} color={theme.colors.forest} />
      <View style={s.workMain}>
        <Text style={s.workTitle}>{item.title}</Text>
        <Text style={s.meta}>{kindLabel(item.kind)} · {item.status.replaceAll("-", " ")} · {age(item.updatedAt, now)}</Text>
      </View>
      <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
    </Pressable>
    {item.scope === "partial" ? <Text style={s.notice}>This work spans other workspaces. Some details are hidden.</Text> : null}
    {links.length > 2 ? <Disclosure title={`Repositories (${links.length})`}>{links}</Disclosure> : links}
  </View>;
}

function MembershipMap({ repositories, onPress }: { repositories: UnderstandingRepository[]; onPress: (id: string) => void }) {
  return <View style={s.map}>
    <Text accessibilityRole="header" style={s.heading}>Repositories <Text style={s.count}>{repositories.length}</Text></Text>
    {repositories.map(repo => <Pressable key={repo.id} accessibilityRole="button" accessibilityLabel={`Open repository ${repo.name}`} onPress={() => onPress(repo.id)} style={({ pressed }) => [s.repoNode, pressed && s.pressed]}>
      <Glyph name="folder" size={theme.icon.action} color={theme.colors.forest} />
      <View style={s.workMain}>
        <Text style={s.nodeText}>{repo.name}</Text>
        <Text style={s.meta}>{repo.checkoutIds.length} {repo.checkoutIds.length === 1 ? "checkout" : "checkouts"}</Text>
      </View>
      <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
    </Pressable>)}
    {!repositories.length ? <Text style={s.note}>No repository membership is recorded.</Text> : null}
  </View>;
}

function kindLabel(kind: UnderstandingWork["kind"]) { return kind === "team" ? "Teamwork" : kind === "goal" ? "Goal" : "Mission"; }
function date(value: string) { const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? "time not recorded" : parsed.toLocaleString(); }

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: theme.colors.paper },
  header: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", columnGap: theme.space.compact, paddingHorizontal: theme.space.inset },
  title: { ...theme.type.title, fontWeight: "700", color: theme.colors.ink, flexShrink: 1 },
  halt: { marginHorizontal: theme.space.inset, marginBottom: theme.space.tight },
  content: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.row, paddingBottom: theme.space.block },
  stack: { gap: theme.space.compact },
  heading: { marginTop: theme.space.compact, ...theme.type.body, fontWeight: "700", color: theme.colors.ink },
  count: { ...theme.type.label, fontWeight: "400", color: theme.colors.mutedInk },
  map: { gap: theme.space.iconGap, marginTop: theme.space.compact },
  repoNode: { minHeight: theme.size.field, flexDirection: "row", alignItems: "center", gap: theme.space.row, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  nodeText: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  card: { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule, paddingVertical: theme.space.iconGap },
  workHead: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  workMain: { flex: 1, minWidth: 0, gap: theme.space.tight },
  workTitle: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  meta: { ...theme.type.label, color: theme.colors.mutedInk },
  allComponents: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  repositoryLink: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, marginLeft: theme.space.block, alignSelf: "flex-start" },
  linkText: { ...theme.type.compact, color: theme.colors.forest, fontWeight: "600", flexShrink: 1 },
  notice: { marginVertical: theme.space.tight, ...theme.type.label, color: theme.colors.warningInk, backgroundColor: theme.colors.warningSurface, padding: theme.space.compact, borderRadius: theme.radius.panel },
  note: { ...theme.type.label, color: theme.colors.mutedInk },
  empty: { paddingVertical: theme.space.wide, gap: theme.space.compact, alignItems: "center" },
  emptyTitle: { ...theme.type.body, fontWeight: "700", color: theme.colors.ink },
  loading: { marginTop: theme.space.open },
  pressed: { backgroundColor: theme.colors.secondarySurface },
});
