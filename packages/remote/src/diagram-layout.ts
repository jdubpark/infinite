import type { Diagram, DiagramDirection, DiagramEdge, DiagramEdgeStyle, DiagramGroup, DiagramNode } from "./understanding-diagrams.js";

export const NODE_W = 132, NODE_H = 44, LAYER_GAP = 56, NODE_GAP = 18, GROUP_PAD = 14;
export const COLLAPSED_GROUP_PREFIX = "collapsed:";
export const defaultLayoutOptions: LayoutOptions = { nodeWidth: 150, nodeHeight: 44, gapX: 48, gapY: 28, groupPadding: 12 };
export const groupLabelHeadroom = 16;

const MARGIN = 16;
const LABEL_CHARS = 18;
const SELF_LOOP_SIZE = 24;

export interface LayoutOptions { nodeWidth: number; nodeHeight: number; gapX: number; gapY: number; groupPadding: number }
export interface LayoutNode { id: string; x: number; y: number; width: number; height: number; layer: number }
export interface LayoutEdge { from: string; to: string; label: string | null; points: { x: number; y: number }[]; back: boolean }
export interface LayoutGroup { id: string; label: string; x: number; y: number; width: number; height: number }
export interface GraphLayout { width: number; height: number; nodes: LayoutNode[]; edges: LayoutEdge[]; groups: LayoutGroup[] }

export interface DiagramLayout {
  width: number; height: number;
  nodes: { id: string; x: number; y: number; w: number; h: number; lines: string[]; layer: number }[];
  edges: { from: string; to: string; points: [number, number][]; label?: string; labelAt: [number, number]; style: DiagramEdgeStyle; back: boolean }[];
  groups: { id: string; label: string; x: number; y: number; w: number; h: number }[];
  lanes?: { id: string; label: string; x: number }[];
}

export interface LayoutGraphNodeInput { id: string; label: string; group?: string | null; componentId?: string | null }
export interface LayoutGraphEdgeInput { from: string; to: string; label?: string | null; style?: DiagramEdgeStyle }
export interface LayoutGraphInput {
  direction: DiagramDirection;
  nodes: readonly LayoutGraphNodeInput[];
  groups: readonly DiagramGroup[];
  edges: readonly LayoutGraphEdgeInput[];
}

type Point = [number, number];
type DiagramLayoutNode = DiagramLayout["nodes"][number];
type DiagramLayoutEdge = DiagramLayout["edges"][number];
type Box = { id: string; label: string; x: number; y: number; w: number; h: number };

interface CoreResult {
  width: number;
  height: number;
  nodes: DiagramLayoutNode[];
  groups: Box[];
  edges: { from: string; to: string; label: string | null; style: DiagramEdgeStyle; back: boolean }[];
  byId: Map<string, DiagramLayoutNode>;
  lr: boolean;
}

function wrapLabel(label: string): string[] {
  const remaining = Array.from(label.trim().replace(/\s+/g, " "));
  if (remaining.length === 0) return [""];

  const takeLine = (): string => {
    if (remaining.length <= LABEL_CHARS) return remaining.splice(0).join("");

    const boundary = remaining.slice(0, LABEL_CHARS).lastIndexOf(" ");
    const length = boundary > 0 ? boundary : LABEL_CHARS;
    const line = remaining.splice(0, length).join("");
    while (remaining[0] === " ") remaining.shift();
    return line;
  };

  const first = takeLine();
  if (remaining.length === 0) return [first];

  const second = takeLine();
  if (remaining.length > 0) {
    const chars = Array.from(second);
    return [first, `${chars.slice(0, LABEL_CHARS - 1).join("")}…`];
  }
  return [first, second];
}

function edgePoints(start: Point, end: Point, lr: boolean): Point[] {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  if (lr) {
    return [start, [start[0] + dx / 3, start[1]], [start[0] + dx * 2 / 3, end[1]], end];
  }
  return [start, [start[0], start[1] + dy / 3], [end[0], start[1] + dy * 2 / 3], end];
}

function edgeMidpoint(start: Point, end: Point): Point {
  return [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2];
}

function farPoint(node: DiagramLayoutNode, lr: boolean): Point {
  return lr ? [node.x + node.w, node.y + node.h / 2] : [node.x + node.w / 2, node.y + node.h];
}

function nearPoint(node: DiagramLayoutNode, lr: boolean): Point {
  return lr ? [node.x, node.y + node.h / 2] : [node.x + node.w / 2, node.y];
}

function overlaps(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function heapPush(heap: number[], value: number): void {
  heap.push(value);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (heap[parent]! <= heap[i]!) break;
    const tmp = heap[parent]!;
    heap[parent] = heap[i]!;
    heap[i] = tmp;
    i = parent;
  }
}

function heapPop(heap: number[]): number {
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    let i = 0;
    while (true) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < heap.length && heap[left]! < heap[smallest]!) smallest = left;
      if (right < heap.length && heap[right]! < heap[smallest]!) smallest = right;
      if (smallest === i) break;
      const tmp = heap[i]!;
      heap[i] = heap[smallest]!;
      heap[smallest] = tmp;
      i = smallest;
    }
  }
  return top;
}

function contiguous(row: string[], groupOf: Map<string, string | null>): string[] {
  const blocks = new Map<string, string[]>();
  for (const id of row) {
    const group = groupOf.get(id);
    const key = group ? `g:${group}` : `n:${id}`;
    const block = blocks.get(key);
    if (block) block.push(id);
    else blocks.set(key, [id]);
  }
  return [...blocks.values()].flat();
}

function markBackEdges(ids: string[], edges: readonly { from: string; to: string }[]): boolean[] {
  const outgoing = new Map<string, number[]>();
  edges.forEach((edge, index) => push(outgoing, edge.from, index));
  const state = new Map<string, 0 | 1 | 2>(ids.map(id => [id, 0]));
  const back = edges.map(() => false);
  for (const start of ids) {
    if (state.get(start) !== 0) continue;
    state.set(start, 1);
    const stack: { id: string; nextEdge: number }[] = [{ id: start, nextEdge: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const next = outgoing.get(frame.id) ?? [];
      if (frame.nextEdge >= next.length) {
        state.set(frame.id, 2);
        stack.pop();
        continue;
      }
      const edgeIndex = next[frame.nextEdge++]!;
      const to = edges[edgeIndex]!.to;
      const targetState = state.get(to) ?? 2;
      if (targetState === 0) {
        state.set(to, 1);
        stack.push({ id: to, nextEdge: 0 });
      } else if (targetState === 1) {
        back[edgeIndex] = true;
      }
    }
  }
  return back;
}

function makeGroupBox(id: string, label: string, members: DiagramLayoutNode[], pad: number, headroom: number): Box | undefined {
  if (members.length === 0) return undefined;
  const left = Math.min(...members.map(node => node.x));
  const top = Math.min(...members.map(node => node.y));
  const right = Math.max(...members.map(node => node.x + node.w));
  const bottom = Math.max(...members.map(node => node.y + node.h));
  return {
    id,
    label,
    x: left - pad,
    y: top - pad - headroom,
    w: right - left + pad * 2,
    h: bottom - top + pad * 2 + headroom,
  };
}

function honestGroupBoxes(
  groups: readonly DiagramGroup[],
  groupOf: Map<string, string | null>,
  nodes: DiagramLayoutNode[],
  pad: number,
  headroom: number,
): Box[] {
  const membersByGroup = new Map<string, DiagramLayoutNode[]>();
  for (const node of nodes) {
    const groupId = groupOf.get(node.id);
    if (groupId) push(membersByGroup, groupId, node);
  }
  const accepted: Box[] = [];
  for (const group of groups) {
    const members = membersByGroup.get(group.id);
    if (!members?.length) continue;
    const box = makeGroupBox(group.id, group.label, members, pad, headroom);
    if (!box) continue;
    if (nodes.some(node => groupOf.get(node.id) !== group.id && overlaps(node, box))) continue;
    if (accepted.some(placed => overlaps(placed, box))) continue;
    accepted.push(box);
  }
  return accepted;
}

function computeLayeredCore(graph: LayoutGraphInput, options: LayoutOptions): CoreResult {
  const lr = graph.direction === "LR";
  const uniqueNodes = deduplicateById(graph.nodes);
  const uniqueGroups = deduplicateById(graph.groups);
  const ids = uniqueNodes.map(node => node.id);
  const indexById = new Map(ids.map((id, index) => [id, index]));
  const groupOf = new Map<string, string | null>(uniqueNodes.map(node => [node.id, node.group ?? null]));
  const grouped = uniqueGroups.length > 0 && uniqueNodes.some(node => Boolean(node.group));
  const pad = options.groupPadding;
  const top = grouped ? groupLabelHeadroom : 0;
  const gapX = grouped ? Math.max(options.gapX, 2 * pad + 4) : options.gapX;
  const gapY = grouped ? Math.max(options.gapY, 2 * pad + groupLabelHeadroom + 4) : options.gapY;

  const filteredEdges = graph.edges.filter(edge => indexById.has(edge.from) && indexById.has(edge.to));
  const back = markBackEdges(ids, filteredEdges);

  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  const indegree = new Map(ids.map(id => [id, 0]));
  filteredEdges.forEach((edge, index) => {
    if (back[index] || edge.from === edge.to) return;
    push(preds, edge.to, edge.from);
    push(succs, edge.from, edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  });

  const readyHeap: number[] = [];
  for (let i = 0; i < ids.length; i++) if (indegree.get(ids[i]!) === 0) heapPush(readyHeap, i);
  const topological: string[] = [];
  while (readyHeap.length > 0) {
    const id = ids[heapPop(readyHeap)]!;
    topological.push(id);
    for (const target of succs.get(id) ?? []) {
      const degree = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, degree);
      if (degree === 0) heapPush(readyHeap, indexById.get(target)!);
    }
  }
  if (topological.length < ids.length) {
    const placed = new Set(topological);
    for (const id of ids) if (!placed.has(id)) topological.push(id);
  }

  const layerOf = new Map(ids.map(id => [id, 0]));
  for (const id of topological) {
    const layer = layerOf.get(id) ?? 0;
    for (const target of succs.get(id) ?? []) {
      layerOf.set(target, Math.max(layerOf.get(target) ?? 0, layer + 1));
    }
  }

  const layerCount = ids.length === 0 ? 0 : Math.max(...layerOf.values()) + 1;
  const layers: string[][] = Array.from({ length: layerCount }, () => []);
  for (const id of ids) layers[layerOf.get(id) ?? 0]!.push(id);

  const position = new Map<string, number>();
  const indexLayers = (): void => layers.forEach(row => row.forEach((id, index) => position.set(id, index)));
  const sweep = (layer: number, neighbors: Map<string, string[]>): void => {
    const row = layers[layer]!;
    if (row.length < 2) return;
    const bary = new Map(row.map(id => {
      const near = neighbors.get(id) ?? [];
      const mean = near.length
        ? near.reduce((sum, other) => sum + (position.get(other) ?? 0), 0) / near.length
        : (position.get(id) ?? 0);
      return [id, mean] as const;
    }));
    row.sort((a, b) =>
      (bary.get(a) ?? 0) - (bary.get(b) ?? 0)
      || (groupOf.get(a) ?? "").localeCompare(groupOf.get(b) ?? "")
      || (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0),
    );
    layers[layer] = contiguous(row, groupOf);
    layers[layer]!.forEach((id, index) => position.set(id, index));
  };

  layers.forEach((row, layer) => { layers[layer] = contiguous(row, groupOf); });
  const adjacentPreds = new Map([...preds].map(([id, list]) => [id, list.filter(other => layerOf.get(other) === (layerOf.get(id) ?? 0) - 1)]));
  const adjacentSuccs = new Map([...succs].map(([id, list]) => [id, list.filter(other => layerOf.get(other) === (layerOf.get(id) ?? 0) + 1)]));
  indexLayers();
  for (let round = 0; round < 2; round++) {
    for (let layer = 1; layer < layers.length; layer++) sweep(layer, adjacentPreds);
    indexLayers();
    for (let layer = layers.length - 2; layer >= 0; layer--) sweep(layer, adjacentSuccs);
    indexLayers();
  }

  const mainStep = lr ? options.nodeWidth + gapX : options.nodeHeight + gapY;
  const crossUnit = lr ? options.nodeHeight : options.nodeWidth;
  const crossGap = lr ? gapY : gapX;
  const crossStep = crossUnit + crossGap;
  const maxCrossSize = Math.max(0, ...layers.map(row => row.length === 0 ? 0 : row.length * crossUnit + (row.length - 1) * crossGap));

  const byId = new Map<string, DiagramLayoutNode>();
  for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
    const row = layers[layerIndex]!;
    const crossSize = row.length === 0 ? 0 : row.length * crossUnit + (row.length - 1) * crossGap;
    const centerShift = (maxCrossSize - crossSize) / 2;
    for (let pos = 0; pos < row.length; pos++) {
      const id = row[pos]!;
      const along = pad + layerIndex * mainStep;
      const across = pad + centerShift + pos * crossStep;
      const sourceNode = uniqueNodes[indexById.get(id) ?? 0]!;
      byId.set(id, {
        id,
        x: lr ? along : across,
        y: (lr ? across : along) + top,
        w: options.nodeWidth,
        h: options.nodeHeight,
        lines: wrapLabel(sourceNode.label),
        layer: layerIndex,
      });
    }
  }
  const laidNodes = ids.map(id => byId.get(id)!);
  const laidGroups = honestGroupBoxes(uniqueGroups, groupOf, laidNodes, pad, groupLabelHeadroom);

  const coreEdges = filteredEdges.map((edge, index) => ({
    from: edge.from,
    to: edge.to,
    label: edge.label ?? null,
    style: edge.style ?? "solid",
    back: back[index]!,
  }));

  const boxes = [...laidNodes, ...laidGroups];
  const width = Math.max(pad, ...boxes.map(box => box.x + box.w)) + pad;
  const height = Math.max(pad, ...boxes.map(box => box.y + box.h)) + pad;

  return { width, height, nodes: laidNodes, groups: laidGroups, edges: coreEdges, byId, lr };
}

export function deduplicateById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

export function normalizeDiagram<T extends Pick<Diagram, "nodes" | "groups" | "sequence">>(diagram: T): T {
  const nodes = deduplicateById(diagram.nodes).map(node => node.shape ? node : { ...node, shape: "box" as const });
  const groups = deduplicateById(diagram.groups);
  const rawEdges = (diagram as Partial<Pick<Diagram, "edges">>).edges;
  const edges = rawEdges ? rawEdges.map(edge => edge.style ? edge : { ...edge, style: "solid" as const }) : undefined;
  const rawCitations = (diagram as Partial<Pick<Diagram, "citations">>).citations;
  const rawCoverage = (diagram as Partial<Pick<Diagram, "coverage">>).coverage;
  const sequence = diagram.sequence
    ? { ...diagram.sequence, participants: deduplicateById(diagram.sequence.participants) }
    : undefined;
  return {
    ...diagram,
    nodes,
    groups,
    ...(edges !== undefined ? { edges } : {}),
    ...(rawCitations !== undefined ? { citations: rawCitations } : {}),
    ...(rawCoverage !== undefined ? { coverage: rawCoverage } : {}),
    ...(sequence ? { sequence } : {}),
  } as T;
}

export function collapseDiagram<T extends Pick<Diagram, "direction" | "nodes" | "groups" | "edges" | "sequence">>(
  diagram: T,
  collapsed: ReadonlySet<string>,
): T {
  if (collapsed.size === 0 || diagram.sequence) return diagram;
  const owner = new Map<string, string>();
  const countByGroup = new Map<string, number>();
  for (const node of diagram.nodes) {
    if (node.group && collapsed.has(node.group)) {
      owner.set(node.id, `${COLLAPSED_GROUP_PREFIX}${node.group}`);
      countByGroup.set(node.group, (countByGroup.get(node.group) ?? 0) + 1);
    }
  }
  const nodes: DiagramNode[] = diagram.nodes.filter(node => !owner.has(node.id));
  for (const group of diagram.groups) {
    if (!collapsed.has(group.id)) continue;
    const count = countByGroup.get(group.id) ?? 0;
    nodes.push({
      id: `${COLLAPSED_GROUP_PREFIX}${group.id}`,
      label: `${group.label} · ${count}`,
      shape: "box",
      group: null,
      componentId: null,
    });
  }
  const seen = new Set<string>();
  const edges: DiagramEdge[] = [];
  for (const edge of diagram.edges) {
    const from = owner.get(edge.from) ?? edge.from;
    const to = owner.get(edge.to) ?? edge.to;
    if ((owner.has(edge.from) || owner.has(edge.to)) && from === to) continue;
    const key = `${from}\u0000${to}\u0000${edge.label ?? ""}\u0000${edge.style}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ ...edge, from, to });
  }
  return {
    ...diagram,
    nodes,
    groups: diagram.groups.filter(group => !collapsed.has(group.id)),
    edges,
  };
}

export function describeDiagram(diagram: Pick<Diagram, "title" | "nodes" | "edges" | "groups" | "sequence">): string {
  const normalized = normalizeDiagram(diagram);
  const changes = normalized.nodes.reduce((counts, node) => {
    if (node.change) counts[node.change] += 1;
    return counts;
  }, { added: 0, modified: 0, removed: 0 });
  const title = normalized.title || "Change map";
  const count = normalized.sequence?.participants.length ?? normalized.nodes.length;
  const relationships = normalized.sequence?.messages.length ?? normalized.edges.length;
  return `${title}: ${count} components, ${changes.modified} modified, ${changes.added} added, ${changes.removed} removed; ${relationships} relationships`;
}

export function relatedDiagramGroups(
  diagram: Pick<Diagram, "nodes" | "edges" | "groups" | "sequence">,
  selectedId: string | undefined,
): Set<string> {
  const normalized = normalizeDiagram(diagram);
  if (!selectedId) return new Set(normalized.groups.map(group => group.id));
  const neighbors = new Set<string>([selectedId]);
  const relationships = normalized.sequence?.messages ?? normalized.edges;
  for (const edge of relationships) {
    if (edge.from === selectedId) neighbors.add(edge.to);
    if (edge.to === selectedId) neighbors.add(edge.from);
  }
  const related = new Set<string>();
  for (const node of normalized.nodes) {
    if (node.group && neighbors.has(node.id)) related.add(node.group);
  }
  return related;
}

function layoutSequence(sequence: NonNullable<Diagram["sequence"]>): DiagramLayout {
  const spacing = NODE_W + LAYER_GAP;
  const participants = deduplicateById(sequence.participants);
  const lanes = participants.map((participant, index) => ({
    id: participant.id,
    label: participant.label,
    x: index * spacing,
  }));
  const laneById = new Map(participants.map((participant, index) => [participant.id, index]));

  const nodes: DiagramLayoutNode[] = participants.map((participant, index) => ({
    id: participant.id,
    x: index * spacing,
    y: 0,
    w: NODE_W,
    h: NODE_H,
    lines: wrapLabel(participant.label),
    layer: index,
  }));
  const edges: DiagramLayoutEdge[] = [];

  sequence.messages.forEach((message, index) => {
    const fromIndex = laneById.get(message.from);
    const toIndex = laneById.get(message.to);
    if (fromIndex === undefined || toIndex === undefined) return;

    const fromX = fromIndex * spacing + NODE_W / 2;
    const toX = toIndex * spacing + NODE_W / 2;
    const y = NODE_H + 36 * (index + 1);
    let points: Point[];
    let labelAt: Point;
    if (fromIndex === toIndex) {
      points = [
        [fromX, y],
        [fromX + SELF_LOOP_SIZE, y],
        [fromX + SELF_LOOP_SIZE, y + SELF_LOOP_SIZE],
        [fromX, y + SELF_LOOP_SIZE],
      ];
      labelAt = [fromX + SELF_LOOP_SIZE, y + SELF_LOOP_SIZE / 2];
    } else {
      points = edgePoints([fromX, y], [toX, y], true);
      labelAt = edgeMidpoint(points[0]!, points[3]!);
    }
    edges.push({ from: message.from, to: message.to, points, label: message.text, labelAt, style: message.style, back: false });
  });

  const maxMessageY = edges.reduce((max, edge) => Math.max(max, ...edge.points.map(point => point[1])), nodes.length > 0 ? NODE_H : 0);
  const maxNodeX = nodes.reduce((max, node) => Math.max(max, node.x + node.w), MARGIN);
  const maxEdgeX = edges.reduce((max, edge) => Math.max(max, ...edge.points.map(point => point[0])), maxNodeX);
  return {
    width: Math.max(2 * MARGIN, Math.max(maxNodeX, maxEdgeX) + MARGIN),
    height: Math.max(2 * MARGIN, maxMessageY + MARGIN),
    nodes,
    edges,
    groups: [],
    lanes,
  };
}

export function layoutDiagram(
  diagram: Pick<Diagram, "direction" | "nodes" | "edges" | "groups" | "sequence">,
  options: Partial<LayoutOptions> = {},
): DiagramLayout {
  const normalized = normalizeDiagram(diagram);
  if (normalized.sequence) return layoutSequence(normalized.sequence);

  const lr = normalized.direction === "LR";
  const resolved: LayoutOptions = {
    nodeWidth: options.nodeWidth ?? NODE_W,
    nodeHeight: options.nodeHeight ?? NODE_H,
    gapX: options.gapX ?? (lr ? LAYER_GAP : NODE_GAP),
    gapY: options.gapY ?? (lr ? NODE_GAP : LAYER_GAP),
    groupPadding: options.groupPadding ?? GROUP_PAD,
  };
  const core = computeLayeredCore(normalized, resolved);

  const layoutEdges: DiagramLayoutEdge[] = [];
  for (const edge of core.edges) {
    const from = core.byId.get(edge.from), to = core.byId.get(edge.to);
    if (!from || !to) continue;
    let points: Point[];
    if (from.id === to.id) {
      if (core.lr) {
        const y = from.y + from.h / 2;
        points = [[from.x + from.w, y], [from.x + from.w + SELF_LOOP_SIZE, y], [from.x + from.w + SELF_LOOP_SIZE, y - SELF_LOOP_SIZE], [from.x + from.w, y - SELF_LOOP_SIZE]];
      } else {
        const x = from.x + from.w / 2;
        points = [[x, from.y + from.h], [x, from.y + from.h + SELF_LOOP_SIZE], [x + SELF_LOOP_SIZE, from.y + from.h + SELF_LOOP_SIZE], [x + SELF_LOOP_SIZE, from.y + from.h]];
      }
    } else {
      const start = edge.back ? nearPoint(from, core.lr) : farPoint(from, core.lr);
      const end = edge.back ? farPoint(to, core.lr) : nearPoint(to, core.lr);
      points = edgePoints(start, end, core.lr);
    }
    layoutEdges.push({
      from: edge.from,
      to: edge.to,
      points,
      ...(edge.label !== null ? { label: edge.label } : {}),
      labelAt: edgeMidpoint(points[0]!, points[3]!),
      style: edge.style,
      back: edge.back,
    });
  }

  const maxEdgeX = layoutEdges.reduce((max, edge) => Math.max(max, ...edge.points.map(point => point[0])), 0);
  const maxEdgeY = layoutEdges.reduce((max, edge) => Math.max(max, ...edge.points.map(point => point[1])), 0);
  return {
    width: Math.max(core.width, maxEdgeX + resolved.groupPadding),
    height: Math.max(core.height, maxEdgeY + resolved.groupPadding),
    nodes: core.nodes,
    edges: layoutEdges,
    groups: core.groups,
  };
}

export function layoutGraph(graph: LayoutGraphInput, options: Partial<LayoutOptions> = {}): GraphLayout {
  const core = computeLayeredCore(graph, { ...defaultLayoutOptions, ...options });
  return {
    width: core.width,
    height: core.height,
    nodes: core.nodes.map(node => ({ id: node.id, x: node.x, y: node.y, width: node.w, height: node.h, layer: node.layer })),
    groups: core.groups.map(group => ({ id: group.id, label: group.label, x: group.x, y: group.y, width: group.w, height: group.h })),
    edges: core.edges.flatMap(edge => {
      const source = core.byId.get(edge.from);
      const target = core.byId.get(edge.to);
      if (!source || !target) return [];
      const start = edge.back ? nearPoint(source, core.lr) : farPoint(source, core.lr);
      const end = edge.back ? farPoint(target, core.lr) : nearPoint(target, core.lr);
      return [{
        from: edge.from,
        to: edge.to,
        label: edge.label,
        points: [{ x: start[0], y: start[1] }, { x: end[0], y: end[1] }],
        back: edge.back,
      }];
    }),
  };
}
