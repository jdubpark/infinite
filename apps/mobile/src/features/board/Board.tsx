import { useState } from "react";
import { ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { api, connectionHost, connectionKey, type Board as BoardData, type BoardItem, type Connection, type Me, type ProjectGroup, type ProjectGroupList, type ProjectGroupSuggestion } from "../../api/client";
import { usePoll } from "../../api/usePoll";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { GroupHeader, LiveStatus, Sheet, SheetRow } from "../../components/Glass";
import { SearchField } from "../../components/SearchField";
import { Glyph, StatusIcon } from "../../components/Icon";
import { age } from "../../status";
import { theme } from "../../theme";
import { visibleGroups } from "../projects/model";
import { HaltBanner } from "../halt/HaltBanner";
import { FuseBanner } from "../halt/FuseBanner";
import { queueEntryLabel } from "../queue/model";
import { useDecisionCount } from "../queue/useDecisionQueue";
import { Composer } from "./Composer";
import { attemptLabel, boardKind, boardStatusLabel, groupBoard, subtaskProgressLabel } from "./model";

const workType = { mission: "Mission", team: "Team", goal: "Goal" };

function repeatsSection({ column, status }: BoardItem) {
  return column === status || (column === "review" && status === "ready-for-review");
}

export function Board({ connection, machines, pushNote, onSelectMachine, onAddMachine, onDisconnect }: {
  connection: Connection; machines: Connection[]; pushNote?: string;
  onSelectMachine: (key: string) => void; onAddMachine: () => void; onDisconnect: () => void;
}) {
  const router = useRouter();
  const machine = connectionKey(connection);
  const [machineSheet, setMachineSheet] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [projectSheet, setProjectSheet] = useState(false);
  const [endedOpen, setEndedOpen] = useState(false);
  const poll = usePoll(async () => {
    const [board, groups, me] = await Promise.all([
      api<BoardData>(connection, "/board"),
      api<ProjectGroupList>(connection, "/project-groups"),
      api<Me>(connection, "/me"),
    ]);
    return { board, groups: groups.groups, suggestions: groups.suggestions, me, at: Date.now() };
  }, 4000, [connection]);
  const decisions = useDecisionCount(connection);
  const groups: ProjectGroup[] = poll.data?.groups ?? [];
  const suggestions: ProjectGroupSuggestion[] = poll.data?.suggestions ?? [];
  const visible = visibleGroups(groups);
  const selectedProject = visible.find(group => group.id === projectId);
  const scope = selectedProject?.name ?? "All projects";
  const owner = poll.data?.me.role === "owner";
  if (projectId && poll.data && !selectedProject) setProjectId("");
  const sections = groupBoard(poll.data?.board.items ?? [], selectedProject?.id);
  const machineName = connection.label || connectionHost(connection);
  const open = (item: BoardItem) => {
    if (item.kind === "mission") router.push({ pathname: "/mission/[id]", params: { id: item.id, machine } });
    else if (item.kind === "team") router.push({ pathname: "/team/[id]", params: { id: item.id, machine } });
    else router.push({ pathname: "/goal/[id]", params: { id: item.id, machine } });
  };
  const refresh = () => poll.refresh();
  const closeProjects = () => setProjectSheet(false);
  const chooseProject = (id: string) => { setProjectId(id); setProjectSheet(false); };
  const manageProjects = () => { setProjectSheet(false); router.push({ pathname: "/projects", params: { machine } }); };

  return <View style={s.fill}>
    <View style={s.header}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Machine: ${machineName}. Switch or add machines`} accessibilityState={{ expanded: machineSheet }} onPress={() => setMachineSheet(true)} style={({ pressed }) => [s.machine, pressed && s.pressed]}>
        <Glyph name="machine" size={theme.icon.action} color={theme.colors.secondaryInk} />
        <Text style={s.machineName} numberOfLines={1}>{machineName}</Text>
        <View style={s.toggle}><Glyph name={machineSheet ? "up" : "down"} size={theme.icon.inline} color={theme.colors.secondaryInk} /></View>
      </Pressable>
      <LiveStatus online={poll.online} loading={poll.loading} seen={poll.seen} stale={poll.stale} />
    </View>
    <ScrollView style={s.list} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled"
      refreshControl={<RefreshControl refreshing={poll.refreshing} onRefresh={refresh} tintColor={theme.colors.forest} colors={[theme.colors.forest]} />}>
      <View style={s.titleRow}>
        <Text style={s.title} accessibilityRole="header">Board</Text>
        {poll.data ? <Pressable accessibilityRole="button" accessibilityLabel={`Filter board, ${scope}`} accessibilityState={{ expanded: projectSheet }}
          onPress={() => setProjectSheet(true)} style={({ pressed }) => [s.scope, pressed && s.pressed]}>
          <Glyph name="folder" size={theme.icon.action} color={theme.colors.forest} />
          <Text style={s.scopeText} numberOfLines={2}>{scope}</Text>
          <Glyph name="down" size={theme.icon.small} color={theme.colors.forest} />
        </Pressable> : null}
      </View>
      {decisions.available ? <Pressable accessibilityRole="button" accessibilityLabel={queueEntryLabel(decisions.count)} onPress={() => router.push({ pathname: "/decisions", params: { machine } })}
        style={({ pressed }) => [s.queue, pressed && s.pressed]}>
        <Glyph name="decisions" size={theme.icon.action} color={decisions.count ? theme.colors.warningInk : theme.colors.secondaryInk} />
        <Text style={[s.queueText, decisions.count ? s.attention : null]}>{queueEntryLabel(decisions.count)}</Text>
        <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
      </Pressable> : null}
      <HaltBanner connection={connection} place="overview" role={poll.data?.me.role} online={poll.online} names={id => poll.data?.me.projects?.find(project => project.id === id)?.name} style={s.halt} />
      <FuseBanner connection={connection} role={poll.data?.me.role} online={poll.online} names={id => poll.data?.me.projects?.find(project => project.id === id)?.name} style={s.halt} />
      {poll.online && !visible.length ? <Text style={s.note}>No visible projects.</Text> : null}
      {poll.data ? sections.filter(section => section.items.length > 0).map(section => {
        const folded = section.id === "ended" && !endedOpen;
        return <View key={section.id}>
          <GroupHeader kind={section.id === "needs-input" ? "attention" : section.id === "working" ? "progress" : section.id === "review" ? "review" : "stopped"}
            title={section.id === "review" ? "Reported ready for review" : section.title} count={section.items.length}
            collapsed={section.id === "ended" ? folded : undefined}
            onToggle={section.id === "ended" ? () => setEndedOpen(value => !value) : undefined} />
          {folded ? null : section.items.map(item => <Pressable key={`${item.kind}/${item.id}`} accessibilityRole="button"
            accessibilityLabel={`Open ${item.kind} ${item.title}, ${item.projectName}, ${boardStatusLabel(item)}${attemptLabel(item) ? `, ${attemptLabel(item)}` : ""}${subtaskProgressLabel(item) ? `, ${subtaskProgressLabel(item)} subtasks` : ""}${item.detail ? `, ${item.detail}` : ""}`} onPress={() => open(item)}
            style={({ pressed }) => [s.row, pressed && s.pressed]}>
            <View style={s.icon}><StatusIcon kind={boardKind(item)} size={theme.icon.action} /></View>
            <View style={s.main}>
              <Text style={s.rowTitle} numberOfLines={2}>{item.title}</Text>
              <View style={s.rowMeta}>
                <Text style={s.projectName}>{item.projectName ? `${item.projectName} · ` : ""}{workType[item.kind]}</Text>
                {!repeatsSection(item) ? <Text style={[s.status, (item.column === "needs-input" || item.status === "paused") && s.attention]}>{boardStatusLabel(item)}</Text> : null}
                {attemptLabel(item) ? <Text style={s.progress}>{attemptLabel(item)}</Text> : null}
                {subtaskProgressLabel(item) ? <Text style={s.progress}>{subtaskProgressLabel(item)} {item.subtasks?.total === 1 ? "subtask" : "subtasks"}</Text> : null}
                <Text style={s.age}>{age(item.updatedAt, poll.data?.at ?? 0)}</Text>
              </View>
              {item.detail ? <Text style={s.detail} numberOfLines={2}>{item.detail}</Text> : null}
            </View>
            <Glyph name="forward" size={theme.icon.inline} color={theme.colors.mutedInk} />
          </Pressable>)}
        </View>;
      }) : null}
      {!poll.data ? <View style={s.empty}>
        {poll.loading ? <ActivityIndicator color={theme.colors.forest} /> : <>
          <Text style={s.note}>Could not load the board.</Text>
          <Button secondary title="Retry" onPress={refresh} />
        </>}
      </View> : sections.every(section => !section.items.length) ? <View style={s.empty}><Text style={s.note}>{projectId ? "No work in this project." : "No work on the board."}</Text></View> : null}
      {poll.data && !owner ? <Text style={s.note}>View only</Text> : null}
    </ScrollView>
    {owner ? <Composer connection={connection} project={selectedProject} groups={groups} items={poll.data?.board.items ?? []} suggestions={suggestions} owner={owner}
      onCreated={mission => {
        poll.refresh();
        router.push({ pathname: "/mission/[id]", params: { id: mission.id, machine } });
      }}
      onManage={() => router.push({ pathname: "/projects", params: { machine } })}
      onChanged={() => poll.refresh()} /> : null}
    <BoardProjectSheet visible={projectSheet} groups={visible} selectedId={selectedProject?.id}
      onSelect={chooseProject} onManage={manageProjects} onClose={closeProjects} />
    <Sheet visible={machineSheet} onClose={() => setMachineSheet(false)} title="Machines">
      <ScrollView keyboardShouldPersistTaps="handled">
        {machines.map(profile => {
          const key = connectionKey(profile);
          const current = key === machine;
          const label = profile.label || connectionHost(profile);
          return <SheetRow key={key} selected={current} label={label} detail={current ? (poll.online ? "Connected" : poll.stale ? "Offline" : "Connecting") : undefined}
            icon={<Avatar label={label} size={theme.size.avatarSmall} />} onPress={() => { setMachineSheet(false); if (!current) onSelectMachine(key); }} />;
        })}
        <SheetRow glyph="plus" label="Add machine" onPress={() => { setMachineSheet(false); onAddMachine(); }} />
        {pushNote ? <Text style={s.note}>{pushNote}</Text> : null}
        <SheetRow glyph="bin" destructive label={`Remove ${machineName}…`} onPress={() => Alert.alert(`Remove ${machineName}?`, "Forgets it on this phone. Its agents keep running.", [
          { text: "Keep", style: "cancel" }, { text: "Remove", style: "destructive", onPress: onDisconnect },
        ])} />
      </ScrollView>
    </Sheet>
  </View>;
}

function BoardProjectSheet({ visible, groups, selectedId, onSelect, onManage, onClose }: {
  visible: boolean; groups: ProjectGroup[]; selectedId?: string;
  onSelect: (id: string) => void; onManage: () => void; onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const close = () => { setQuery(""); onClose(); };
  const choose = (id: string) => { setQuery(""); onSelect(id); };
  const manage = () => { setQuery(""); onManage(); };
  const term = query.trim().toLowerCase();
  const matches = term ? groups.filter(group => group.name.toLowerCase().includes(term)) : groups;
  return <Sheet visible={visible} onClose={close} title="Board projects">
    <ScrollView style={s.projectList} keyboardShouldPersistTaps="handled">
      <SheetRow glyph="settings" label="Manage projects" onPress={manage} />
      <SheetRow glyph="stack" label="All projects" selected={!selectedId} onPress={() => choose("")} />
      {groups.length >= 8 || query ? <SearchField label="Search projects" value={query} onChange={setQuery} /> : null}
      {matches.map(group => <SheetRow key={group.id} glyph="folder" label={group.name} selected={group.id === selectedId}
        onPress={() => choose(group.id)} />)}
      {!matches.length ? <Text style={s.note}>{groups.length ? "No matching projects." : "No visible projects."}</Text> : null}
    </ScrollView>
  </Sheet>;
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingHorizontal: theme.space.inset, paddingTop: theme.space.tight, paddingBottom: theme.space.tight, minHeight: theme.size.target },
  machine: { flex: 1, flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.target, borderRadius: theme.radius.control },
  machineName: { ...theme.type.compact, fontWeight: "600", color: theme.colors.ink, flexShrink: 1 },
  toggle: { width: theme.icon.tab, height: theme.icon.tab, borderRadius: theme.radius.capsule, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.secondarySurface },
  list: { flex: 1 },
  content: { paddingHorizontal: theme.space.inset, paddingBottom: theme.space.row },
  titleRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: theme.space.compact, marginTop: theme.space.tight },
  title: { ...theme.type.screen, fontWeight: "700", color: theme.colors.ink },
  halt: { marginTop: theme.space.compact },
  queue: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact, marginTop: theme.space.compact, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  queueText: { flex: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.secondaryInk },
  row: { minHeight: theme.size.tallRow, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.row, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.rule },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  icon: { width: theme.icon.tab, alignItems: "center" },
  main: { flex: 1, minWidth: 0, gap: theme.space.tight },
  rowTitle: { ...theme.type.body, fontWeight: "600", color: theme.colors.ink },
  age: { marginLeft: "auto", ...theme.type.label, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  rowMeta: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: theme.space.compact, rowGap: theme.space.tight },
  projectName: { flexShrink: 1, ...theme.type.label, fontWeight: "500", color: theme.colors.secondaryInk },
  status: { flexShrink: 1, ...theme.type.label, color: theme.colors.mutedInk },
  attention: { color: theme.colors.warningInk, fontWeight: "600" },
  progress: { ...theme.type.label, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  detail: { ...theme.type.label, color: theme.colors.mutedInk },
  empty: { alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.block },
  note: { marginVertical: theme.space.compact, ...theme.type.label, color: theme.colors.mutedInk },
  scope: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.target, paddingHorizontal: theme.space.row, paddingVertical: theme.space.iconGap, maxWidth: "100%", flexShrink: 1,
    borderRadius: theme.radius.control, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.fieldRule },
  scopeText: { flexShrink: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.forest },
  projectList: { flexShrink: 1 },
});
