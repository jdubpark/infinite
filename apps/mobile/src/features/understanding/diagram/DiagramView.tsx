import { useMemo, useRef, useState } from "react";
import { Animated, Modal, Pressable, ScrollView, StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { G, Line, Path, Rect, Text as SvgText } from "react-native-svg";
import {
  COLLAPSED_GROUP_PREFIX,
  NODE_H,
  NODE_W,
  collapseDiagram,
  describeDiagram,
  layoutDiagram,
  normalizeDiagram,
  relatedDiagramGroups,
  type Diagram,
  type DiagramLayout,
  type DiagramNode,
} from "@infinite/remote";
import { Button } from "../../../components/Button";
import { theme } from "../../../theme";
import { Note } from "../blocks/Note";
import { ArrowMarker, NodeShape } from "./shapes";
import { useCanvasGestures } from "./useCanvasGestures";

const DEFAULT_HEIGHT = 260;
const EDGE_OPACITY = 0.35;
const CONTROLS_HEIGHT = 44;
const DETAIL_HEIGHT = 48;
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_LAYOUT: DiagramLayout = { width: 1, height: 1, nodes: [], edges: [], groups: [] };

function contentKey(diagram: Diagram): string {
  const text = JSON.stringify([diagram.id, diagram.direction, diagram.nodes, diagram.edges, diagram.groups, diagram.sequence ?? null]);
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619);
  return (hash >>> 0).toString(36);
}

function curve(points: [number, number][]): string {
  const [start, controlA, controlB, end] = points;
  return `M${start![0]},${start![1]} C${controlA![0]},${controlA![1]} ${controlB![0]},${controlB![1]} ${end![0]},${end![1]}`;
}

function DiagramCanvas({
  diagram,
  layout,
  height,
  onOpenComponent,
  nodeTapAction,
  onExpandModal,
  onExpandGroup,
  onCollapseGroups,
  canCollapseGroups,
}: {
  diagram: Diagram;
  layout: DiagramLayout;
  height: number;
  onOpenComponent?: (componentId: string) => void;
  nodeTapAction: "select" | "open-component";
  onExpandModal?: () => void;
  onExpandGroup: (groupId: string) => void;
  onCollapseGroups?: () => void;
  canCollapseGroups: boolean;
}) {
  const frameRef = useRef<View>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  const [frameOrigin, setFrameOrigin] = useState({ x: 0, y: 0 });
  const [selectedState, setSelectedState] = useState<{ diagramId: string; id: string | undefined }>({ diagramId: diagram.id, id: undefined });

  const nodeById = useMemo(() => new Map(diagram.nodes.map(node => [node.id, node])), [diagram.nodes]);
  const participantById = useMemo(
    () => new Map((diagram.sequence?.participants ?? []).map(participant => [participant.id, participant])),
    [diagram.sequence],
  );
  const rawSelectedId = selectedState.diagramId === diagram.id ? selectedState.id : undefined;
  const selectedId = rawSelectedId && (nodeById.has(rawSelectedId) || participantById.has(rawSelectedId)) ? rawSelectedId : undefined;
  const setSelectedId = (id: string | undefined) => setSelectedState({ diagramId: diagram.id, id });

  const svgKey = useMemo(() => `${contentKey(diagram)}|${selectedId === undefined ? "-" : `sel:${selectedId}`}`, [diagram, selectedId]);
  const gestures = useCanvasGestures({
    contentWidth: layout.width,
    contentHeight: layout.height,
    frameWidth,
    frameHeight: height,
    frameOrigin,
  });

  const selectedParticipant = selectedId ? participantById.get(selectedId) : undefined;
  const selected: DiagramNode | undefined = (selectedId ? nodeById.get(selectedId) : undefined)
    ?? (selectedParticipant ? { id: selectedParticipant.id, label: selectedParticipant.label, shape: "box" } : undefined);

  const neighborIds = useMemo(() => {
    const neighbors = new Set<string>();
    if (selectedId) {
      neighbors.add(selectedId);
      const relationships = diagram.sequence?.messages ?? diagram.edges;
      for (const edge of relationships) {
        if (edge.from === selectedId) neighbors.add(edge.to);
        if (edge.to === selectedId) neighbors.add(edge.from);
      }
    }
    return neighbors;
  }, [diagram.edges, diagram.sequence?.messages, selectedId]);

  const relatedGroups = useMemo(() => relatedDiagramGroups(diagram, selectedId), [diagram, selectedId]);
  const measureFrameOrigin = () => frameRef.current?.measureInWindow((x, y) =>
    setFrameOrigin(current => current.x === x && current.y === y ? current : { x, y }));
  const onFrameLayout = (event: LayoutChangeEvent) => {
    setFrameWidth(event.nativeEvent.layout.width);
    measureFrameOrigin();
  };

  if (diagram.parseError) {
    return <View style={s.diagramBody}>
      <Text style={s.note}>This diagram could not be drawn.</Text>
      <View style={s.frame}>
        <ScrollView style={s.sourceScroll} nestedScrollEnabled>
          <ScrollView horizontal nestedScrollEnabled contentContainerStyle={s.sourceContent}>
            <Text selectable style={s.sourceText}>{diagram.sourceText ?? ""}</Text>
          </ScrollView>
        </ScrollView>
      </View>
      <Text style={s.parseError}>{diagram.parseError}</Text>
    </View>;
  }

  return <View style={s.diagramBody}>
    <View ref={frameRef} {...gestures.panHandlers} onLayout={onFrameLayout} onTouchStart={measureFrameOrigin} style={[s.frame, { height }]}>
      {frameWidth > 0 ? <>
        <Pressable accessible={false} onPress={() => setSelectedId(undefined)} style={s.backgroundTapTarget} />
        <Animated.View pointerEvents="box-none" style={[s.canvas, {
          width: layout.width,
          height: layout.height,
          transform: gestures.transform,
          transformOrigin: [0, 0, 0],
        }]}>
          <Svg key={svgKey} width={layout.width} height={layout.height} viewBox={`0 0 ${layout.width} ${layout.height}`}>
            <ArrowMarker />
            <Rect x={0} y={0} width={layout.width} height={layout.height} fill="transparent" onPress={() => setSelectedId(undefined)} />
            {diagram.sequence ? layout.lanes?.map(lane => {
              const header = layout.nodes.find(node => node.id === lane.id);
              const x = header?.x ?? lane.x;
              const y = header?.y ?? 16;
              const w = header?.w ?? NODE_W;
              const h = header?.h ?? NODE_H;
              const lines = header?.lines ?? [lane.label];
              const firstBaseline = h / 2 + 4 - (lines.length - 1) * 15 / 2;
              const opacity = !selectedId || neighborIds.has(lane.id) ? 1 : EDGE_OPACITY;
              return <G key={`lane-${lane.id}`}>
                <Line x1={x + w / 2} y1={y + h + 16} x2={x + w / 2} y2={layout.height - 8}
                  stroke={theme.colors.rule} strokeWidth={StyleSheet.hairlineWidth} />
                <G x={x} y={y}>
                  <NodeShape shape="box" w={w} h={h} fill={theme.colors.white} stroke={theme.colors.fieldRule} opacity={opacity} />
                  {lines.map((line, index) => <SvgText key={`line-${index}`} x={w / 2} y={firstBaseline + index * 15} opacity={opacity}
                    fill={theme.colors.ink} fontSize={12} textAnchor="middle">{line}</SvgText>)}
                </G>
              </G>;
            }) : null}
            {layout.groups.map(group => {
              const related = !selectedId || relatedGroups.has(group.id);
              const groupOpacity = related ? 1 : EDGE_OPACITY;
              return <G key={`group-${group.id}`}>
                <Rect x={group.x} y={group.y} width={group.w} height={group.h} rx={10} fill={theme.colors.secondarySurface} fillOpacity={0.55}
                  stroke={theme.colors.fieldRule} strokeWidth={1} strokeDasharray="5 4" opacity={groupOpacity} />
                <SvgText x={group.x + 9} y={group.y + 15} fill={theme.colors.mutedInk} fontSize={11} fontWeight="700" opacity={groupOpacity}>{group.label}</SvgText>
              </G>;
            })}
            {layout.edges.map((edge, index) => {
              const isRelated = !selectedId || edge.from === selectedId || edge.to === selectedId;
              const opacity = isRelated ? 1 : EDGE_OPACITY;
              const width = edge.style === "thick" ? 2.5 : 1.5;
              const message = diagram.sequence?.messages[index];
              const label = diagram.sequence ? `${index + 1}. ${message?.text ?? ""}` : edge.label;
              const labelWidth = label ? Math.max(26, Array.from(label).length * 6.5 + 12) : 0;
              const labelY = edge.labelAt[1] - (diagram.sequence ? 12 : 0);
              return <G key={`edge-${edge.from}-${edge.to}-${index}`}>
                <Path d={curve(edge.points)} fill="none" stroke={theme.colors.forest} strokeWidth={width} opacity={opacity}
                  strokeDasharray={edge.style === "dashed" ? "6 4" : undefined} markerEnd="url(#arrow)" />
                {label ? <G>
                  <Rect x={edge.labelAt[0] - labelWidth / 2} y={labelY - 10} width={labelWidth} height={20} rx={8} fill={theme.colors.paper} opacity={opacity} />
                  <SvgText x={edge.labelAt[0]} y={labelY + 4} fill={theme.colors.secondaryInk} fontSize={10} textAnchor="middle" opacity={opacity}>{label}</SvgText>
                </G> : null}
              </G>;
            })}
            {layout.nodes.map(position => {
              if (participantById.has(position.id)) return null;
              const node = nodeById.get(position.id);
              if (!node) return null;
              const isCollapsedGroup = position.id.startsWith(COLLAPSED_GROUP_PREFIX);
              const dimmed = Boolean(selectedId) && !neighborIds.has(node.id);
              const change = node.change;
              const linked = Boolean(node.componentId);
              const fill = change === "added" ? theme.colors.secondarySurface
                : change === "modified" ? theme.colors.warningSurface
                  : change === "removed" ? theme.colors.rule
                    : isCollapsedGroup ? theme.colors.paper : theme.colors.white;
              const stroke = change === "added" ? theme.colors.forest
                : change === "modified" ? theme.colors.warningInk
                  : change === "removed" ? theme.colors.error
                    : linked ? theme.colors.forest : theme.colors.fieldRule;
              const strokeWidth = !change && linked ? 2 : 1.5;
              const lineHeight = 15;
              const lines = isCollapsedGroup && position.lines.length > 0
                ? [`+ ${position.lines[0]}`, ...position.lines.slice(1)]
                : position.lines;
              const firstBaseline = position.h / 2 + 4 - (lines.length - 1) * lineHeight / 2;
              const nodeOpacity = dimmed ? EDGE_OPACITY : 1;
              return <G key={`node-${node.id}`} x={position.x} y={position.y}>
                <NodeShape shape={node.shape ?? "box"} w={position.w} h={position.h} fill={fill} stroke={stroke}
                  strokeWidth={strokeWidth} dashed={change === "removed" || isCollapsedGroup} opacity={nodeOpacity} />
                {lines.map((line, index) => <SvgText key={`line-${index}`} x={position.w / 2} y={firstBaseline + index * lineHeight} opacity={nodeOpacity}
                  fill={theme.colors.ink} fontSize={12} textAnchor="middle" textDecoration={change === "removed" ? "line-through" : "none"}>{line}</SvgText>)}
              </G>;
            })}
          </Svg>
          {layout.nodes.map(position => {
            const place = { position: "absolute" as const, left: position.x, top: position.y, width: position.w, height: position.h };
            const groupId = position.id.startsWith(COLLAPSED_GROUP_PREFIX) ? position.id.slice(COLLAPSED_GROUP_PREFIX.length) : null;
            const participant = participantById.get(position.id);
            const node = nodeById.get(position.id)
              ?? (participant ? { id: participant.id, label: participant.label, shape: "box" as const } : undefined);
            if (!node) return null;
            if (groupId) {
              return <Pressable key={`hit-${position.id}`} accessibilityRole="button"
                accessibilityLabel={`Expand group ${node.label}`}
                onPress={() => { setSelectedId(undefined); onExpandGroup(groupId); }}
                style={place} />;
            }
            const linked = Boolean(node.componentId && onOpenComponent);
            const opensImmediately = linked && nodeTapAction === "open-component";
            const isSelected = selectedId === node.id;
            const nodeLabel = `${node.label}${node.change ? `, ${node.change}` : ""}`;
            return <Pressable key={`hit-${position.id}`} accessibilityRole="button"
              accessibilityLabel={opensImmediately || (linked && isSelected) ? `Open component ${node.label}` : nodeLabel}
              accessibilityHint={opensImmediately ? undefined : linked ? "Tap to inspect; tap again or press Open component to view details." : "Tap to inspect connections."}
              accessibilityState={opensImmediately ? undefined : { selected: isSelected }}
              onPress={() => {
                if ((opensImmediately || isSelected) && node.componentId && onOpenComponent) onOpenComponent(node.componentId);
                else setSelectedId(node.id);
              }}
              style={place} />;
          })}
        </Animated.View>
      </> : null}
    </View>
    <View style={s.controls}>
      <View style={s.zoomRow}>
        <Pressable accessibilityRole="button" accessibilityLabel="Smaller" disabled={!gestures.canZoomOut}
          onPress={gestures.zoomOut} style={[s.zoomButton, !gestures.canZoomOut && s.zoomDisabled]}>
          <Text style={s.zoomText}>Smaller</Text>
        </Pressable>
        <Text style={s.note}>{gestures.zoomPercent}%</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Larger" disabled={!gestures.canZoomIn}
          onPress={gestures.zoomIn} style={[s.zoomButton, !gestures.canZoomIn && s.zoomDisabled]}>
          <Text style={s.zoomText}>Larger</Text>
        </Pressable>
      </View>
      <View style={s.actionRow}>
        <Button title="Fit" onPress={gestures.reset} secondary compact />
        {canCollapseGroups && onCollapseGroups ? <Button title="Collapse" onPress={onCollapseGroups} secondary compact /> : null}
        {onExpandModal ? <Button title="Expand" onPress={onExpandModal} secondary compact /> : null}
      </View>
    </View>
    {selected ? <View accessible accessibilityLiveRegion="polite"
      accessibilityLabel={`${selected.label}${selected.change ? `, ${selected.change}` : ""}`} style={s.detail}>
      <View style={s.detailCopy}>
        <Text numberOfLines={1} style={s.detailLabel}>{selected.label}</Text>
        {selected.change ? <Text style={[s.detailChange, selected.change === "added" && s.added,
          selected.change === "modified" && s.modified, selected.change === "removed" && s.removed]}>{selected.change}</Text> : null}
      </View>
      {selected.componentId && onOpenComponent ? <Button title="Open component" onPress={() => onOpenComponent(selected.componentId!)} secondary compact /> : null}
    </View> : null}
  </View>;
}

export function DiagramView({
  diagram,
  height = DEFAULT_HEIGHT,
  onOpenComponent,
  collapsedGroupsAbove = 40,
  showTitle = true,
  nodeTapAction = "select",
}: {
  diagram: Diagram;
  height?: number;
  onOpenComponent?: (componentId: string) => void;
  collapsedGroupsAbove?: number;
  showTitle?: boolean;
  nodeTapAction?: "select" | "open-component";
}) {
  const [expandedModal, setExpandedModal] = useState(false);
  const [expandedSpaceHeight, setExpandedSpaceHeight] = useState(0);
  const [expandedGroupState, setExpandedGroupState] = useState<{ diagramId: string; ids: ReadonlySet<string> }>({
    diagramId: diagram.id,
    ids: EMPTY_SET,
  });
  const insets = useSafeAreaInsets();
  const normalized = useMemo(() => normalizeDiagram(diagram), [diagram]);
  const expandedGroups = expandedGroupState.diagramId === normalized.id ? expandedGroupState.ids : EMPTY_SET;
  const startCollapsed = !normalized.sequence && normalized.groups.length > 0 && normalized.nodes.length > collapsedGroupsAbove;

  const collapsedIds = useMemo(
    () => new Set(startCollapsed ? normalized.groups.map(group => group.id).filter(id => !expandedGroups.has(id)) : []),
    [startCollapsed, normalized.groups, expandedGroups],
  );
  const drawn = useMemo(() => collapseDiagram(normalized, collapsedIds), [normalized, collapsedIds]);
  const layout = useMemo(() => drawn.parseError ? EMPTY_LAYOUT : layoutDiagram(drawn), [drawn]);

  const expandGroup = (groupId: string) => {
    setExpandedGroupState(current => {
      const next = new Set(current.diagramId === normalized.id ? current.ids : EMPTY_SET);
      next.add(groupId);
      return { diagramId: normalized.id, ids: next };
    });
  };
  const collapseAllGroups = () => setExpandedGroupState({ diagramId: normalized.id, ids: EMPTY_SET });

  const onExpandedSpaceLayout = (event: LayoutChangeEvent) => setExpandedSpaceHeight(event.nativeEvent.layout.height);
  const expandedCanvasHeight = Math.max(DEFAULT_HEIGHT, expandedSpaceHeight - CONTROLS_HEIGHT - DETAIL_HEIGHT);
  const summaryLabel = normalized.parseError
    ? `${describeDiagram(normalized)}. Diagram could not be parsed.`
    : describeDiagram(normalized);

  return <View style={s.card}>
    {showTitle && normalized.title ? <Text accessible accessibilityLabel={summaryLabel} style={s.title}>{normalized.title}</Text> : null}
    <DiagramCanvas
      diagram={drawn}
      layout={layout}
      height={height}
      onOpenComponent={onOpenComponent}
      nodeTapAction={nodeTapAction}
      onExpandModal={() => setExpandedModal(true)}
      onExpandGroup={expandGroup}
      onCollapseGroups={collapseAllGroups}
      canCollapseGroups={startCollapsed && expandedGroups.size > 0}
    />
    {(normalized.coverage ?? []).map((line, index) => <Note key={`coverage-${index}`} tone="info" text={line} />)}
    <Modal visible={expandedModal} animationType="slide" onRequestClose={() => setExpandedModal(false)} statusBarTranslucent navigationBarTranslucent>
      <View style={[s.modal, { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 }]}>
        <View style={s.modalHeader}>
          <Text accessibilityRole="header" numberOfLines={1} style={s.modalTitle}>{normalized.title}</Text>
          <Button title="Close" onPress={() => setExpandedModal(false)} secondary compact />
        </View>
        <View onLayout={onExpandedSpaceLayout} style={s.expandedContent}>
          <DiagramCanvas
            diagram={drawn}
            layout={layout}
            height={expandedCanvasHeight}
            onOpenComponent={onOpenComponent ? componentId => {
              setExpandedModal(false);
              onOpenComponent(componentId);
            } : undefined}
            nodeTapAction={nodeTapAction}
            onExpandGroup={expandGroup}
            onCollapseGroups={collapseAllGroups}
            canCollapseGroups={startCollapsed && expandedGroups.size > 0}
          />
        </View>
      </View>
    </Modal>
  </View>;
}

const s = StyleSheet.create({
  card: { gap: 8, overflow: "hidden", borderRadius: theme.radius.card, backgroundColor: theme.colors.paper },
  title: { fontSize: 13, lineHeight: 18, fontWeight: "700", color: theme.colors.ink },
  note: { fontSize: 11, lineHeight: 16, color: theme.colors.mutedInk },
  diagramBody: { gap: 6, backgroundColor: theme.colors.paper },
  frame: { width: "100%", overflow: "hidden", borderRadius: theme.radius.card, borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.rule, backgroundColor: theme.colors.paper, alignItems: "center", justifyContent: "center" },
  backgroundTapTarget: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  canvas: { position: "absolute", left: 0, top: 0 },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, paddingTop: 2 },
  zoomRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  zoomButton: { minHeight: 34, justifyContent: "center", paddingHorizontal: 10, borderRadius: theme.radius.card,
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.fieldRule, backgroundColor: theme.colors.secondarySurface },
  zoomDisabled: { opacity: 0.4 },
  zoomText: { fontSize: 12, color: theme.colors.ink },
  actionRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  detail: { minHeight: 48, flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule, backgroundColor: theme.colors.paper },
  detailCopy: { flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 },
  detailLabel: { flexShrink: 1, color: theme.colors.ink, fontSize: 13, fontWeight: "600" },
  detailChange: { color: theme.colors.mutedInk, fontSize: 11, textTransform: "capitalize" },
  added: { color: theme.colors.forest },
  modified: { color: theme.colors.warningInk },
  removed: { color: theme.colors.error, textDecorationLine: "line-through" },
  sourceScroll: { width: "100%", height: 180, backgroundColor: theme.colors.screenSurface },
  sourceContent: { padding: 12, flexGrow: 0 },
  sourceText: { flexShrink: 0, color: theme.colors.screenInk, fontFamily: theme.mono, fontSize: 12, lineHeight: 18 },
  parseError: { width: "100%", paddingHorizontal: 12, paddingVertical: 4, color: theme.colors.error, fontSize: 12 },
  modal: { flex: 1, paddingHorizontal: 12, backgroundColor: theme.colors.paper },
  modalHeader: { height: 48, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 8 },
  expandedContent: { flex: 1 },
  modalTitle: { flex: 1, color: theme.colors.ink, fontSize: 16, fontWeight: "600" },
});
