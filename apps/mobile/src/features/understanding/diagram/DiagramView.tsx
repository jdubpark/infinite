import { useMemo, useRef, useState } from "react";
import { Animated, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type LayoutChangeEvent } from "react-native";
import { Modal } from "../../../components/Modal";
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
import { GlassButton } from "../../../components/Glass";
import { Glyph } from "../../../components/Icon";
import { theme } from "../../../theme";
import { Note } from "../blocks/Note";
import { ArrowMarker, NodeShape } from "./shapes";
import { useCanvasGestures } from "./useCanvasGestures";

const DEFAULT_HEIGHT = theme.size.recordMax;
const EDGE_OPACITY = 0.35;
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_LAYOUT: DiagramLayout = { width: 1, height: 1, nodes: [], edges: [], groups: [] };

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  const entries = Object.keys(object)
    .sort()
    .filter(key => object[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`);
  return `{${entries.join(",")}}`;
}

function diagramSnapshot(diagram: Diagram): string {
  return canonicalJson({
    id: diagram.id,
    title: diagram.title,
    kind: diagram.kind,
    basis: diagram.basis,
    direction: diagram.direction,
    nodes: diagram.nodes,
    edges: diagram.edges,
    groups: diagram.groups,
    sequence: diagram.sequence,
    source: diagram.source,
    sourceText: diagram.sourceText,
    parseError: diagram.parseError,
    citations: diagram.citations,
    coverage: diagram.coverage,
    repositoryId: diagram.repositoryId,
    head: diagram.head,
  });
}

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
  preview,
  onClose,
  onExpandGroup,
  onCollapseGroups,
  canCollapseGroups,
}: {
  diagram: Diagram;
  layout: DiagramLayout;
  height: number;
  onOpenComponent?: (componentId: string) => void;
  nodeTapAction: "select" | "open-component";
  preview: boolean;
  onClose?: () => void;
  onExpandGroup: (groupId: string) => void;
  onCollapseGroups?: () => void;
  canCollapseGroups: boolean;
}) {
  const frameRef = useRef<View>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  const [frameHeight, setFrameHeight] = useState(height);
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
  const { fontScale } = useWindowDimensions();
  const first = layout.nodes.find(node => node.layer === 0) ?? layout.nodes[0];
  const gestures = useCanvasGestures({
    contentWidth: layout.width,
    contentHeight: layout.height,
    frameWidth,
    frameHeight,
    frameOrigin,
    start: !preview && first ? {
      x: first.x + first.w / 2,
      y: first.y + first.h / 2,
      scale: Math.min(2, Math.max(1, fontScale) * 1.2),
    } : undefined,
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
    setFrameHeight(event.nativeEvent.layout.height);
    measureFrameOrigin();
  };

  const selectedLabel = !diagram.parseError && selected ? `${selected.label}${selected.change ? `, ${selected.change}` : ""}` : undefined;
  const selectedComponent = !diagram.parseError ? selected?.componentId : undefined;
  const openSelected = selectedComponent && onOpenComponent ? () => onOpenComponent(selectedComponent) : undefined;
  const modalHeader = onClose ? <View style={s.modalHeader}>
    {openSelected ? <Pressable accessibilityRole="button" accessibilityLabel={`Open component ${selectedLabel}`}
      onPress={openSelected} style={({ pressed }) => [s.modalLink, pressed && s.pressed]}>
      <Text numberOfLines={1} style={s.modalLinkText}>Open {selectedLabel}</Text>
      <Glyph name="forward" size={theme.icon.small} color={theme.colors.forest} />
    </Pressable> : <Text accessibilityRole="header" accessibilityLiveRegion="polite" numberOfLines={1} style={s.modalTitle}>
      {selectedLabel ?? (diagram.title || "Diagram")}
    </Text>}
    <Button title="Close" onPress={onClose} secondary compact />
  </View> : null;

  if (diagram.parseError) {
    return <View style={[s.diagramBody, !preview && s.flex]}>
      {modalHeader}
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

  return <View style={[s.diagramBody, !preview && s.flex]}>
    {modalHeader}
    <View ref={frameRef} {...(preview ? {} : gestures.panHandlers)} onLayout={onFrameLayout}
      onTouchStart={preview ? undefined : measureFrameOrigin} style={[s.frame, preview ? { height } : s.flex]}>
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
                    fill={theme.colors.ink} fontSize={theme.type.caption.fontSize} textAnchor="middle">{line}</SvgText>)}
                </G>
              </G>;
            }) : null}
            {layout.groups.map(group => {
              const related = !selectedId || relatedGroups.has(group.id);
              const groupOpacity = related ? 1 : EDGE_OPACITY;
              return <G key={`group-${group.id}`}>
                <Rect x={group.x} y={group.y} width={group.w} height={group.h} rx={theme.radius.panel} fill={theme.colors.secondarySurface} fillOpacity={0.55}
                  stroke={theme.colors.fieldRule} strokeWidth={1} strokeDasharray="5 4" opacity={groupOpacity} />
                <SvgText x={group.x + theme.space.compact} y={group.y + theme.type.caption.lineHeight} fill={theme.colors.mutedInk} fontSize={theme.type.caption.fontSize} fontWeight="700" opacity={groupOpacity}>{group.label}</SvgText>
              </G>;
            })}
            {layout.edges.map((edge, index) => {
              const isRelated = !selectedId || edge.from === selectedId || edge.to === selectedId;
              const opacity = isRelated ? 1 : EDGE_OPACITY;
              const width = edge.style === "thick" ? 2.5 : 1.5;
              const message = diagram.sequence?.messages[index];
              const label = diagram.sequence ? `${index + 1}. ${message?.text ?? ""}` : edge.label;
              const labelWidth = label ? Math.max(theme.size.chip, Array.from(label).length * theme.type.caption.fontSize * 0.6 + theme.space.row) : 0;
              const labelY = edge.labelAt[1] - (diagram.sequence ? 12 : 0);
              return <G key={`edge-${edge.from}-${edge.to}-${index}`}>
                <Path d={curve(edge.points)} fill="none" stroke={theme.colors.forest} strokeWidth={width} opacity={opacity}
                  strokeDasharray={edge.style === "dashed" ? "6 4" : undefined} markerEnd="url(#arrow)" />
                {label ? <G>
                  <Rect x={edge.labelAt[0] - labelWidth / 2} y={labelY - theme.size.badge / 2} width={labelWidth} height={theme.size.badge} rx={theme.radius.control} fill={theme.colors.paper} opacity={opacity} />
                  <SvgText x={edge.labelAt[0]} y={labelY + 4} fill={theme.colors.secondaryInk} fontSize={theme.type.caption.fontSize} textAnchor="middle" opacity={opacity}>{label}</SvgText>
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
              const lineHeight = theme.type.caption.lineHeight;
              const lines = isCollapsedGroup && position.lines.length > 0
                ? [`+ ${position.lines[0]}`, ...position.lines.slice(1)]
                : position.lines;
              const firstBaseline = position.h / 2 + 4 - (lines.length - 1) * lineHeight / 2;
              const nodeOpacity = dimmed ? EDGE_OPACITY : 1;
              return <G key={`node-${node.id}`} x={position.x} y={position.y}>
                <NodeShape shape={node.shape ?? "box"} w={position.w} h={position.h} fill={fill} stroke={stroke}
                  strokeWidth={strokeWidth} dashed={change === "removed" || isCollapsedGroup} opacity={nodeOpacity} />
                {lines.map((line, index) => <SvgText key={`line-${index}`} x={position.w / 2} y={firstBaseline + index * lineHeight} opacity={nodeOpacity}
                  fill={theme.colors.ink} fontSize={theme.type.caption.fontSize} textAnchor="middle" textDecoration={change === "removed" ? "line-through" : "none"}>{line}</SvgText>)}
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
              accessibilityHint={opensImmediately ? undefined : linked ? "Tap to inspect. Tap again for component details." : "Tap to inspect connections."}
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
    {!preview || canCollapseGroups ? <View style={s.controls}>
      {!preview ? <>
        <View style={s.zoomRow}>
          <GlassButton glyph="minus" label="Zoom out" disabled={!gestures.canZoomOut} onPress={gestures.zoomOut} size={theme.size.target} />
          <Text style={s.note}>{gestures.zoomPercent}%</Text>
          <GlassButton glyph="plus" label="Zoom in" disabled={!gestures.canZoomIn} onPress={gestures.zoomIn} size={theme.size.target} />
        </View>
        <Button title="Fit" accessibilityLabel="Fit diagram to screen" onPress={gestures.reset} secondary compact />
      </> : null}
      {canCollapseGroups && onCollapseGroups ? <Button title="Collapse groups" onPress={onCollapseGroups} secondary compact /> : null}
    </View> : null}
    {preview && selected ? <View accessibilityLiveRegion="polite" accessibilityLabel={selectedLabel} style={s.detail}>
      <View style={s.detailCopy}>
        <Text numberOfLines={1} style={s.detailLabel}>{selected.label}</Text>
        {selected.change ? <Text style={[s.detailChange, selected.change === "added" && s.added,
          selected.change === "modified" && s.modified, selected.change === "removed" && s.removed]}>{selected.change}</Text> : null}
      </View>
      {openSelected ? <Button title="Open component" onPress={openSelected} secondary compact /> : null}
    </View> : null}
  </View>;
}

function MapPreview({ diagram, onOpenComponent }: { diagram: Diagram; onOpenComponent: (id: string) => void }) {
  const names = new Map(diagram.nodes.map(node => [node.id, node.label]));
  return <View>
    {diagram.nodes.slice(0, 3).map(node => {
      const targets = diagram.edges.filter(edge => edge.from === node.id).map(edge => names.get(edge.to)).filter(Boolean);
      const componentId = node.componentId;
      const detail = targets.length ? `Links to ${targets.join(", ")}` : "";
      const content = <View style={s.flex}>
        <Text style={s.previewName} numberOfLines={2}>{node.label}</Text>
        {detail ? <Text style={s.note} numberOfLines={2}>{detail}</Text> : null}
      </View>;
      return componentId ? <Pressable key={node.id} accessibilityRole="button" accessibilityLabel={`Open component ${node.label}`}
        accessibilityHint={detail || undefined} onPress={() => onOpenComponent(componentId)}
        style={({ pressed }) => [s.previewRow, pressed && s.pressed]}>
        {content}
        <Glyph name="forward" size={theme.icon.inline} color={theme.colors.forest} />
      </Pressable> : <View key={node.id} style={s.previewRow}>{content}</View>;
    })}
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
  const { width: windowWidth, height: screenHeight, fontScale } = useWindowDimensions();
  const width = Math.min(windowWidth, theme.breakpoint.large);
  const [cardWidth, setCardWidth] = useState(0);
  const [expandedGroupState, setExpandedGroupState] = useState<{ diagramId: string; ids: ReadonlySet<string> }>({
    diagramId: diagram.id,
    ids: EMPTY_SET,
  });
  const insets = useSafeAreaInsets();
  const diagramKey = diagramSnapshot(diagram);
  const stableDiagram = useMemo(() => JSON.parse(diagramKey) as Diagram, [diagramKey]);
  const normalized = useMemo(() => normalizeDiagram(stableDiagram), [stableDiagram]);
  const expandedGroups = expandedGroupState.diagramId === normalized.id ? expandedGroupState.ids : EMPTY_SET;
  const startCollapsed = !normalized.sequence && normalized.groups.length > 0 && normalized.nodes.length > collapsedGroupsAbove;

  const collapsedIds = useMemo(
    () => new Set(startCollapsed ? normalized.groups.map(group => group.id).filter(id => !expandedGroups.has(id)) : []),
    [startCollapsed, normalized.groups, expandedGroups],
  );
  const drawn = useMemo(() => collapseDiagram(normalized, collapsedIds), [normalized, collapsedIds]);
  const layout = useMemo(() => {
    if (drawn.parseError) return EMPTY_LAYOUT;
    const original = layoutDiagram(drawn);
    if (drawn.sequence || drawn.direction !== "LR" || width >= screenHeight || original.width <= width - 2 * theme.space.inset) return original;
    const portrait = layoutDiagram({ ...drawn, direction: "TD" });
    const fit = (map: DiagramLayout) => Math.min((width - 2 * theme.space.inset) / map.width, (screenHeight - 2 * theme.size.bar - theme.space.compact) / map.height);
    return fit(portrait) > fit(original) ? portrait : original;
  }, [drawn, screenHeight, width]);

  const expandGroup = (groupId: string) => {
    setExpandedGroupState(current => {
      const next = new Set(current.diagramId === normalized.id ? current.ids : EMPTY_SET);
      next.add(groupId);
      return { diagramId: normalized.id, ids: next };
    });
  };
  const collapseAllGroups = () => setExpandedGroupState({ diagramId: normalized.id, ids: EMPTY_SET });

  const previewHeight = nodeTapAction === "open-component" && !normalized.sequence && !normalized.parseError
    ? Math.min(Math.ceil(layout.height * 1.15), Math.max(height, theme.size.preview)) : height;
  const previewScale = Math.min((cardWidth || width - 2 * theme.space.inset) / layout.width, previewHeight / layout.height);
  const useRows = nodeTapAction === "open-component" && !normalized.sequence && !normalized.parseError
    && normalized.nodes.length > 0 && previewScale < 1.1 * fontScale;

  const summaryLabel = normalized.parseError
    ? `${describeDiagram(normalized)}. Diagram could not be parsed.`
    : describeDiagram(normalized);

  return <View style={s.card} onLayout={event => setCardWidth(event.nativeEvent.layout.width)}>
    {!normalized.parseError ? <Pressable accessibilityRole="button" accessibilityLabel={`Expand diagram. ${summaryLabel}`}
      onPress={() => setExpandedModal(true)} style={({ pressed }) => [s.diagramHead, pressed && s.pressed]}>
      <Text style={s.title} numberOfLines={2}>{showTitle && normalized.title ? normalized.title : "Diagram"}</Text>
      {useRows ? <Text style={s.mapLink}>Full map ({normalized.nodes.length})</Text> : null}
      <Glyph name="expand" size={theme.icon.action} color={theme.colors.forest} />
    </Pressable> : showTitle && normalized.title ? <Text accessible accessibilityLabel={summaryLabel} style={s.title}>{normalized.title}</Text> : null}
    {useRows && onOpenComponent ? <MapPreview diagram={normalized} onOpenComponent={onOpenComponent} /> : <DiagramCanvas
      diagram={drawn}
      layout={layout}
      height={previewHeight}
      onOpenComponent={onOpenComponent}
      nodeTapAction={nodeTapAction}
      preview
      onExpandGroup={expandGroup}
      onCollapseGroups={collapseAllGroups}
      canCollapseGroups={startCollapsed && expandedGroups.size > 0}
    />}
    {(normalized.coverage ?? []).map((line, index) => <Note key={`coverage-${index}`} tone="info" text={line} />)}
    <Modal visible={expandedModal} animationType="slide" onRequestClose={() => setExpandedModal(false)} statusBarTranslucent navigationBarTranslucent>
      <View style={[s.modal, { paddingTop: insets.top + theme.space.compact, paddingBottom: insets.bottom + theme.space.compact, paddingLeft: insets.left + theme.space.row, paddingRight: insets.right + theme.space.row }]}>
        <DiagramCanvas
          diagram={drawn}
          layout={layout}
          height={height}
          preview={false}
          onClose={() => setExpandedModal(false)}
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
    </Modal>
  </View>;
}

const s = StyleSheet.create({
  card: { gap: theme.space.tight },
  mapLink: { color: theme.colors.forest, ...theme.type.compact, fontWeight: "600", flexShrink: 1 },
  previewRow: { minHeight: theme.size.field, flexDirection: "row", alignItems: "center", gap: theme.space.compact, paddingVertical: theme.space.compact,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule },
  previewName: { ...theme.type.compact, color: theme.colors.ink, fontWeight: "600" },
  flex: { flex: 1 },
  diagramHead: { flexDirection: "row", alignItems: "center", gap: theme.space.compact, minHeight: theme.size.target, paddingRight: theme.space.iconGap },
  pressed: { backgroundColor: theme.colors.secondarySurface },
  title: { flexShrink: 1, flexGrow: 1, ...theme.type.compact, fontWeight: "600", color: theme.colors.ink },
  note: { ...theme.type.label, color: theme.colors.mutedInk, fontVariant: ["tabular-nums"] },
  diagramBody: { gap: theme.space.iconGap, backgroundColor: theme.colors.paper },
  frame: { width: "100%", overflow: "hidden", borderRadius: theme.radius.panel, borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.rule, backgroundColor: theme.colors.paper, alignItems: "center", justifyContent: "center" },
  backgroundTapTarget: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  canvas: { position: "absolute", left: 0, top: 0 },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: theme.space.compact, paddingTop: theme.space.micro },
  zoomRow: { flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  detail: { minHeight: theme.size.target, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.space.row, paddingHorizontal: theme.space.row, paddingVertical: theme.space.iconGap,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.rule, backgroundColor: theme.colors.paper },
  detailCopy: { flex: 1, flexDirection: "row", alignItems: "center", gap: theme.space.compact, minWidth: 0 },
  detailLabel: { flexShrink: 1, color: theme.colors.ink, ...theme.type.label, fontWeight: "600" },
  detailChange: { color: theme.colors.mutedInk, ...theme.type.caption, textTransform: "capitalize" },
  added: { color: theme.colors.forest },
  modified: { color: theme.colors.warningInk },
  removed: { color: theme.colors.error, textDecorationLine: "line-through" },
  sourceScroll: { width: "100%", height: theme.size.sourcePreview, backgroundColor: theme.colors.screenSurface },
  sourceContent: { padding: theme.space.row, flexGrow: 0 },
  sourceText: { flexShrink: 0, color: theme.colors.screenInk, fontFamily: theme.mono, ...theme.type.caption },
  parseError: { width: "100%", paddingHorizontal: theme.space.row, paddingVertical: theme.space.tight, color: theme.colors.error, ...theme.type.caption },
  modal: { flex: 1, backgroundColor: theme.colors.paper },
  modalHeader: { minHeight: theme.size.target, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.space.row },
  modalLink: { flex: 1, minHeight: theme.size.target, flexDirection: "row", alignItems: "center", gap: theme.space.compact },
  modalLinkText: { flexShrink: 1, ...theme.type.body, fontWeight: "600", color: theme.colors.forest },
  modalTitle: { flex: 1, color: theme.colors.ink, ...theme.type.body, fontWeight: "600" },
});
