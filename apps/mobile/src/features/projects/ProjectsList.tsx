import { useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionKey, type Connection, type Me, type ProjectGroup, type ProjectGroupList, type ProjectGroupSuggestion } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Button } from "../../components/Button";
import { GroupHeader, LiveStatus, TopBar } from "../../components/Glass";
import { SearchField } from "../../components/SearchField";
import { Glyph } from "../../components/Icon";
import { theme } from "../../theme";
import { CombineRow } from "./CombineRow";
import { checkoutsOf, projectSections } from "./model";

export function ProjectsList({ connection }: { connection: Connection }) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const poll = usePoll(async () => {
    const [list, me] = await Promise.all([api<ProjectGroupList>(connection, "/project-groups"), api<Me>(connection, "/me")]);
    return { list, me };
  }, 5000, [connection]);
  const owner = poll.data?.me.role === "owner";
  const sections = projectSections(poll.data?.list ?? { groups: [], suggestions: [] });
  const everyGroup = [...sections.visible, ...sections.hidden];
  const matches = (group: ProjectGroup) => group.name.toLowerCase().includes(query.trim().toLowerCase());
  const visible = sections.visible.filter(matches);
  const hidden = sections.hidden.filter(matches);
  const open = (group: ProjectGroup) => router.push({ pathname: "/projects/[id]", params: { id: group.id, machine } });

  return <View style={s.fill}>
    <TopBar backLabel="Board" onBack={() => router.back()} right={<LiveStatus online={poll.online} loading={poll.loading} stale={poll.stale} seen={poll.seen} />} />
    <ScrollView style={s.fill} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={poll.refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <Text style={s.title} accessibilityRole="header">Projects</Text>
      {!poll.data ? <View style={s.empty}>
        {poll.loading ? <ActivityIndicator color={theme.colors.forest} /> : <>
          <Text style={s.note}>Could not load projects.</Text>
          <Button secondary title="Retry" onPress={poll.refresh} />
        </>}
      </View> : null}
      {poll.stale && poll.data ? <Text style={s.note}>Offline · last received projects</Text> : null}
      {poll.data && !owner ? <Text style={s.note}>View only</Text> : null}
      {everyGroup.length >= 8 || query ? <SearchField label="Search projects" value={query} onChange={setQuery} /> : null}
      {visible.map(group => <ProjectRow key={group.id} group={group} onPress={() => open(group)} />)}
      {poll.data && !visible.length ? <Text style={s.note}>{query.trim() ? "No matching visible projects." : sections.hidden.length ? "No visible projects." : "No projects."}</Text> : null}
      {owner && poll.data?.me.capabilities?.projectSetup ? <View style={s.add}><Button secondary title="Add project" onPress={() => router.push({ pathname: "/projects/add", params: { machine } })} /></View> : null}
      {owner && sections.suggestions.length ? <View>
        <GroupHeader title="Combine suggestions" count={sections.suggestions.length} collapsed={!suggestionsOpen} onToggle={() => setSuggestionsOpen(value => !value)} />
        <View style={!suggestionsOpen && s.closed}>
          {sections.suggestions.map((suggestion: ProjectGroupSuggestion) => <CombineRow key={suggestion.groupIds.join("+")} connection={connection}
            suggestion={suggestion} groups={everyGroup} onCombined={() => { setMessage(null); poll.refresh(); }}
            onError={setMessage} />)}
        </View>
      </View> : null}
      {hidden.length ? <View>
        <GroupHeader title="Hidden projects" count={hidden.length} collapsed={!hiddenOpen} onToggle={() => setHiddenOpen(value => !value)} />
        {hiddenOpen ? hidden.map(group => <ProjectRow key={group.id} group={group} onPress={() => open(group)} />) : null}
      </View> : null}
      {message ? <Text accessibilityLiveRegion="polite" style={s.message}>{message}</Text> : null}
    </ScrollView>
  </View>;
}

function ProjectRow({ group, onPress }: { group: ProjectGroup; onPress: () => void }) {
  const repos = group.repos.length;
  const checkouts = checkoutsOf(group).length;
  const detail = `${repos} ${repos === 1 ? "repository" : "repositories"}${checkouts > repos ? ` · ${checkouts} checkouts` : ""}`;
  return <Pressable accessibilityRole="button" accessibilityLabel={`Open project ${group.name}, ${detail}`} onPress={onPress}
    style={({ pressed }) => [s.row, pressed && s.pressed]}>
    <Glyph name="folder" size={20} color={theme.colors.secondaryInk} />
    <View style={s.main}>
      <Text style={s.rowTitle} numberOfLines={2}>{group.name}</Text>
      <Text style={s.detail}>{detail}</Text>
    </View>
    <Glyph name="forward" size={12} color={theme.colors.mutedInk} />
  </Pressable>;
}

const s = StyleSheet.create({
  fill: { flex: 1, backgroundColor: theme.colors.paper },
  content: { paddingHorizontal: 16, paddingBottom: 24 },
  title: { fontSize: 28, lineHeight: 34, fontWeight: "700", color: theme.colors.ink, letterSpacing: -0.6, marginTop: 4, marginBottom: 8 },
  row: { minHeight: 60, flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  closed: { display: "none" },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  main: { flex: 1, minWidth: 0, gap: 3 },
  rowTitle: { fontSize: 16, fontWeight: "600", color: theme.colors.ink },
  detail: { fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
  add: { marginVertical: 12 },
  note: { marginVertical: 12, fontSize: 13, lineHeight: 18, color: theme.colors.mutedInk },
  empty: { alignItems: "center", gap: 8, paddingVertical: 24 },
  message: { marginVertical: 8, fontSize: 13, lineHeight: 18, color: theme.colors.error },
});
