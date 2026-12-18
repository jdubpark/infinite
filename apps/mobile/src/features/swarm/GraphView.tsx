import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { Sheet, SheetRow } from "../../components/Glass";
import { ALERT, mix } from "./look";
import { areaFocus, areaStatus, MAP_NOTE, rowDetail, touchWords, type AreaFocus, type AreaRow, type CodeAreas, type CodeMap } from "./areas";
import { FeedNote } from "./FeedStatus";
import { MonkeySprite } from "./Monkey";
import type { Monkey } from "./model";
import { sheetStyles, useSwarmTheme } from "./styles";

const FACES = 3;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export type GraphState = { available: boolean; unshared: boolean; failing: boolean; reading: boolean };

function Face({ monkey }: { monkey: Monkey }) {
  return <MonkeySprite kind={monkey.kind} fur={monkey.fur} state={monkey.agent.state} pixel={3} size="mini" />;
}

function Heat({ row }: { row: AreaRow }) {
  const { palette, s } = useSwarmTheme();
  const side = 8 + Math.min(row.agents.length, 4) * 3;
  const tint = row.hot ? ALERT : palette.reached;
  return <View style={s.heat}>
    <View style={{ width: side, height: side, borderRadius: 3, borderWidth: 1, borderColor: tint, backgroundColor: mix(palette.card, tint, 0.2 + 0.15 * Math.min(row.agents.length, 4)) }} />
  </View>;
}

function AreaLine({ row, onPress }: { row: AreaRow; onPress: () => void }) {
  const { s } = useSwarmTheme();
  const detail = rowDetail(row);
  return <Pressable accessibilityRole="button" accessibilityLabel={`Code area ${row.path}, ${detail}. Show agents and linked areas`} onPress={onPress}
    style={({ pressed }) => [s.areaRow, pressed && s.pressed]}>
    <Heat row={row} />
    <View style={s.rowMain}>
      <Text style={s.areaPath} numberOfLines={1} ellipsizeMode="head">{row.path}</Text>
      <Text style={[s.rowDetail, row.hot && s.hotText]} numberOfLines={1}>{detail}</Text>
    </View>
    <View style={s.faces} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {row.agents.slice(0, FACES).map(agent => <Face key={agent.monkey.key} monkey={agent.monkey} />)}
      {row.agents.length > FACES ? <Text style={s.more}>+{row.agents.length - FACES}</Text> : null}
    </View>
  </Pressable>;
}

function FocusSheet({ focus, emptyFocus, onClose, onFocus, onOpenSession }: { focus: AreaFocus | undefined; emptyFocus: string; onClose: () => void; onFocus: (id: string) => void; onOpenSession: (sessionId: string) => void }) {
  const facts = focus ? [
    { label: "Project", value: focus.project },
    { label: "Files", value: focus.files === undefined ? "" : String(focus.files) },
    { label: "Symbols", value: focus.symbols === undefined ? "" : String(focus.symbols) },
  ].filter(fact => fact.value) : [];
  return <Sheet visible={Boolean(focus)} onClose={onClose} title={focus?.path ?? ""}>
    {focus ? <ScrollView style={sheetStyles.scroll}>
      {facts.map(fact => <View key={fact.label} accessible style={sheetStyles.fact}>
        <Text style={sheetStyles.factLabel}>{fact.label}</Text>
        <Text style={sheetStyles.factValue}>{fact.value}</Text>
      </View>)}
      <Text style={sheetStyles.section} accessibilityRole="header">{focus.agents.length ? `Agents here · ${focus.agents.length}` : emptyFocus}</Text>
      {focus.agents.map(agent => {
        const sessionId = agent.monkey.agent.sessionId;
        return <SheetRow key={agent.monkey.key} icon={<Face monkey={agent.monkey} />} label={agent.monkey.name}
          detail={`${agent.monkey.status} · ${touchWords(agent.touches)}`} disabled={!sessionId} onPress={() => { if (sessionId) onOpenSession(sessionId); }} />;
      })}
      <Text style={sheetStyles.section} accessibilityRole="header">{focus.links.length ? "Linked areas" : "No linked areas in the code map"}</Text>
      {focus.links.map(link => <SheetRow key={link.id} glyph="forward" label={link.path}
        detail={[plural(link.weight, "code link"), link.agents ? `touched by ${plural(link.agents, "agent")}` : ""].filter(Boolean).join(" · ")}
        onPress={() => onFocus(link.id)} />)}
    </ScrollView> : null}
  </Sheet>;
}

export function GraphView({ areas, maps, state, onOpenSession }: {
  areas: CodeAreas; maps: Readonly<Record<string, CodeMap>>; state: GraphState; onOpenSession: (sessionId: string) => void;
}) {
  const { s } = useSwarmTheme();
  const [focusId, setFocusId] = useState("");
  const focus = focusId ? areaFocus(areas, maps, focusId) : undefined;
  const status = areaStatus(areas, state.reading);
  const open = (sessionId: string) => { setFocusId(""); onOpenSession(sessionId); };
  return <View>
    <View style={s.heading} accessibilityRole="header">
      <Text style={s.headingTitle}>Code areas</Text>
      <Text style={s.headingCount} numberOfLines={1}>{status.heading}</Text>
    </View>
    <Text style={s.rowDetail}>Planned paths come from team tasks. Reads and edits come from observed tool inputs.</Text>
    {!state.available ? <Text style={s.aside}>This host does not share code context with the phone yet. Showing planned and integrated paths only.</Text> : null}
    {state.available && state.unshared ? <Text style={s.aside}>This host does not share its code map with the phone yet.</Text> : null}
    {state.failing ? <FeedNote text="Some code context could not be refreshed. Showing the last received context." /> : null}
    {!state.reading && areas.unobserved ? <Text style={s.aside}>{`${plural(areas.unobserved, "agent")} without an observed file signal.`}</Text> : null}
    {areas.projects.map(project => <View key={project.id}>
      <View style={s.heading} accessibilityRole="header">
        <Text style={s.headingTitle} numberOfLines={1}>{project.name}</Text>
        {project.rows.length || !state.reading ? <Text style={s.headingCount}>{project.rows.length + project.more}</Text> : null}
      </View>
      {project.map !== "ready" && project.map !== "unread" ? <Text style={s.rowDetail}>{MAP_NOTE[project.map]}</Text> : null}
      {project.rows.map(row => <AreaLine key={row.id} row={row} onPress={() => setFocusId(row.id)} />)}
      {!project.rows.length && status.emptyProject ? <Text style={s.aside}>{status.emptyProject}</Text> : null}
      {project.more ? <Text style={s.aside}>{`${project.more} quieter areas not shown`}</Text> : null}
    </View>)}
    <FocusSheet focus={focus} emptyFocus={status.emptyFocus} onClose={() => setFocusId("")} onFocus={setFocusId} onOpenSession={open} />
  </View>;
}
