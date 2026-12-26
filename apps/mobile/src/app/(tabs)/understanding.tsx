import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { api, ApiError, connectionHost, connectionKey, deviceRefused, type ProjectGroup, type ProjectGroupList, type ProjectGroupRepo } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { SearchField } from "../../components/SearchField";
import { LiveStatus } from "../../components/Glass";
import { Glyph } from "../../components/Icon";
import { closeMachine, machineScope, watchClosures } from "../../features/understanding/WorkspaceAccess";
import { HaltBanner } from "../../features/halt/HaltBanner";
import { useSharedMachine } from "../../store/machines";
import { theme } from "../../theme";

export default function UnderstandingIndex() {
  const router = useRouter();
  const { loaded, connection } = useSharedMachine();
  const key = connection ? `${connectionKey(connection)}|${connection.url}|${connection.relay?.machineId ?? "direct"}` : "";
  const [expandedMachine, setExpandedMachine] = useState("");
  const hiddenOpen = Boolean(key) && expandedMachine === key;
  const [search, setSearch] = useState({ machine: "", text: "" });
  const query = search.machine === key ? search.text : "";
  const poll = usePoll(async () => {
    if (!connection) return null;
    try {
      return { connection: key, machine: machineScope(connection), denied: false, groups: await api<ProjectGroupList>(connection, "/project-groups") };
    } catch (error) {
      const forbidden = error instanceof ApiError && error.status === 403;
      if (forbidden || deviceRefused(error)) {
        if (forbidden) closeMachine(connection);
        return { connection: key, machine: machineScope(connection), denied: true, groups: { groups: [], suggestions: [] } satisfies ProjectGroupList };
      }
      throw error;
    }
  }, 5000, [connection, key]);
  const result = poll.data?.connection === key ? poll.data : null;
  const held = poll.data;
  const [closed, setClosed] = useState<typeof held>(null);
  useEffect(() => watchClosures(closure => {
    if (closure.workspaceId === undefined && closure.machine === held?.machine) setClosed(held);
  }), [held]);
  const denied = result !== null && (result.denied || result === closed);
  const groups = denied ? [] : result?.groups.groups ?? [];
  const visible = groups.filter(group => !group.hidden);
  const hidden = groups.filter(group => group.hidden);

  const term = query.trim().toLowerCase();
  const totalRepos = visible.reduce((count, group) => count + group.repos.length, 0);
  const matching = visible.flatMap<{ group: ProjectGroup; repository?: ProjectGroupRepo }>(group => {
    if (!term) return [{ group }];
    const rows: { group: ProjectGroup; repository?: ProjectGroupRepo }[] = [];
    if (group.name.toLowerCase().includes(term)) rows.push({ group });
    if (!poll.online) return rows;
    for (const repository of group.repos) {
      if (repository.name.toLowerCase().includes(term)) rows.push({ group, repository });
    }
    return rows;
  });
  const open = (group: ProjectGroup, repository?: ProjectGroupRepo) => {
    if (!connection) return;
    router.push({ pathname: "/understanding/[id]", params: { id: group.id, machine: connectionKey(connection),
      ...(repository ? { repository: repository.projectId } : {}) } });
  };
  return <SafeAreaView style={s.fill} edges={["top", "left", "right"]}>
    <View style={s.header}>
      <View style={s.headerLine}>
        <Text style={s.title} accessibilityRole="header">Understand</Text>
        {connection && !denied ? <LiveStatus online={poll.online && Boolean(result)} loading={poll.loading} seen={poll.seen} stale={poll.stale} /> : null}
      </View>
      {connection ? <Text style={s.subtitle} numberOfLines={1}>{connection.label || connectionHost(connection)}</Text> : null}
    </View>
    <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={poll.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      {connection && !denied ? <HaltBanner key={key} connection={connection} place="screen" style={s.halt} /> : null}
      {!loaded || !connection || (poll.loading && !result) ? <ActivityIndicator style={s.loading} color={theme.colors.forest} /> : null}
      {!denied && (visible.length > 5 || totalRepos > 5 || Boolean(query)) ? <SearchField label="Find a workspace or repository" placeholder="Workspace or repository"
        value={query} onChange={text => setSearch({ machine: key, text })} /> : null}
      {result && !denied && !poll.online ? <Text style={s.note}>Offline · showing the last workspace list.</Text> : null}
      {visible.length ? <Text style={s.sectionTitle} accessibilityRole="header">{term ? "Results" : "Workspaces"} <Text style={s.detail}>{matching.length}</Text></Text> : null}
      {matching.map(({ group, repository }) => <WorkspaceRow key={JSON.stringify([group.id, repository?.projectId])}
        group={group} repository={repository} named={poll.online} onOpen={open} />)}
      {visible.length && !matching.length ? <Text style={s.note}>No matching workspaces or repositories.</Text> : null}
      {denied ? <Text accessibilityRole="alert" style={s.note}>This device no longer has access to this machine.</Text> : null}
      {result && !denied && !visible.length ? <Text style={s.note}>{hidden.length ? "All workspaces are hidden." : "No workspaces yet."}</Text> : null}
      {hidden.length ? <View style={s.hidden}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: hiddenOpen }} onPress={() => setExpandedMachine(hiddenOpen ? "" : key)} style={({ pressed }) => [s.hiddenHead, pressed && s.pressed]}>
          <Text style={s.hiddenTitle}>Hidden workspaces · {hidden.length}</Text><Glyph name={hiddenOpen ? "down" : "forward"} size={theme.icon.inline} color={theme.colors.mutedInk} />
        </Pressable>
        {hiddenOpen ? hidden.map(group => <WorkspaceRow key={group.id} group={group} named={poll.online} onOpen={open} />) : null}
      </View> : null}
      {!result && poll.stale ? <Text style={s.note}>Could not load workspaces. Pull to retry.</Text> : null}
    </ScrollView>
  </SafeAreaView>;
}

function WorkspaceRow({ group, repository, named, onOpen }: {
  group: ProjectGroup; named: boolean; repository?: ProjectGroupRepo; onOpen: (group: ProjectGroup, repository?: ProjectGroupRepo) => void;
}) {
  const checkouts = repository ? 0 : group.repos.reduce((count, repo) => count + repo.checkouts.length, 0);
  const repositories = group.repos.length;
  const detail = repository ? repository.name : named && repositories === 1 && group.repos[0]?.name !== group.name
    ? group.repos[0]?.name : `${repositories} ${repositories === 1 ? "repository" : "repositories"}`;
  return <Pressable accessibilityRole="button" accessibilityLabel={`Open architecture for ${group.hidden ? "hidden workspace " : ""}${group.name}, ${detail}`}
    onPress={() => onOpen(group, repository)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
    <Glyph name="architecture" size={theme.icon.tab} color={group.hidden ? theme.colors.mutedInk : theme.colors.forest} />
    <View style={s.rowMain}>
      <Text style={s.rowTitle}>{group.name}</Text>
      <Text numberOfLines={2} style={s.detail}>{detail}{!repository && checkouts !== repositories ? ` · ${checkouts} ${checkouts === 1 ? "checkout" : "checkouts"}` : ""}</Text>
    </View>
    <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
  </Pressable>;
}

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: theme.colors.paper },
  header: { paddingHorizontal: theme.space.inset, paddingTop: theme.space.inset, paddingBottom: theme.space.row },
  headerLine: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", gap: theme.space.iconGap },
  title: { ...theme.type.screen, flexShrink: 1, fontWeight: "700", color: theme.colors.ink },
  subtitle: { marginTop: theme.space.tight, ...theme.type.label, color: theme.colors.mutedInk },
  content: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.section },
  sectionTitle: { ...theme.type.body, fontWeight: "600", color: theme.colors.ink, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  row: { minHeight: theme.size.row, flexDirection: "row", alignItems: "center", gap: theme.space.row, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  rowMain: { flex: 1, minWidth: 0, gap: theme.space.tight },
  rowTitle: { ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  detail: { ...theme.type.label, color: theme.colors.mutedInk },
  note: { marginVertical: theme.space.row, ...theme.type.label, color: theme.colors.mutedInk },
  hidden: { marginTop: theme.space.section },
  hiddenHead: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  hiddenTitle: { flex: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.secondaryInk },
  loading: { marginTop: theme.space.spacious },
  halt: { marginBottom: theme.space.iconGap },
});
