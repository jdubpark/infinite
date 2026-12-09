import { z } from "zod";
import { parseMermaid, type Diagram, type DiagramEdge, type DiagramGroup, type DiagramNode, type KnowledgeComponent, type KnowledgeRelationship, type UnderstandingCitation } from "@infinite/remote";

const SYSTEM_MAX_NODES = 200;
const SYSTEM_MAX_GROUPS = 50;
const SYSTEM_MAX_EDGES = 400;
const MAX_LABEL = 200;
const MAX_SOURCE = 3000;
const MAX_PARSE_ERROR = 500;
const SCHEMA_MAX_NODES = 2000;
const SCHEMA_MAX_GROUPS = 200;
const SCHEMA_MAX_EDGES = 4000;

export interface DiagramSchemaLimits {
  maxNodes: number;
  maxGroups: number;
  maxEdges: number;
  maxId?: number;
  maxLabel?: number;
  maxSource?: number;
  maxParseError?: number;
  maxCitations?: number;
  maxCoverage?: number;
  maxCoverageLine?: number;
  allowEmptyNodeLabel?: boolean;
}

export interface StoredDiagramNode {
  id: string;
  label: string;
  shape?: DiagramNode["shape"];
  change?: DiagramNode["change"];
  componentId?: string | null;
  group?: string | null;
}

export interface StoredDiagramEdge {
  from: string;
  to: string;
  label?: string | null;
  style?: DiagramEdge["style"];
  kind?: DiagramEdge["kind"];
}

export interface StoredDiagram {
  id: string;
  title: string;
  kind: Diagram["kind"];
  basis?: Diagram["basis"];
  direction: Diagram["direction"];
  nodes: StoredDiagramNode[];
  groups: DiagramGroup[];
  edges: StoredDiagramEdge[];
  sequence?: Diagram["sequence"];
  source?: Diagram["source"];
  sourceText?: string | null;
  parseError?: string | null;
  citations?: UnderstandingCitation[];
  coverage?: string[];
  repositoryId?: string;
  head?: string | null;
  observedAt?: string;
}

const text = (max: number) => z.string().min(1).max(max);
const citationSchema = z.object({ source: z.string().min(1).max(1024), line: z.number().int().positive() }).strict();

function defaultBasisFor(diagram: Pick<StoredDiagram, "source" | "kind">): Diagram["basis"] {
  return diagram.source === "components" || diagram.kind === "components" || diagram.kind === "change-map" ? "source" : "model";
}

export function hydrateDiagram(stored: StoredDiagram): Diagram {
  return {
    ...stored,
    basis: stored.basis ?? defaultBasisFor(stored),
    nodes: stored.nodes.map(node => ({ ...node, shape: node.shape ?? "box" })),
    edges: stored.edges.map(edge => ({ ...edge, style: edge.style ?? "solid" })),
    citations: stored.citations ?? [],
    coverage: stored.coverage ?? [],
  };
}

export function compactDiagram(diagram: Diagram): StoredDiagram {
  const defaultBasis = defaultBasisFor(diagram);
  const nodes: StoredDiagramNode[] = diagram.nodes.map(node => {
    const { shape, ...rest } = node;
    return shape === "box" ? rest : node;
  });
  const edges: StoredDiagramEdge[] = diagram.edges.map(edge => {
    const { style, ...rest } = edge;
    return style === "solid" ? rest : edge;
  });
  const { basis, citations, coverage, ...rest } = diagram;
  return {
    ...rest,
    ...(basis !== defaultBasis ? { basis } : {}),
    nodes,
    edges,
    ...(citations.length ? { citations } : {}),
    ...(coverage.length ? { coverage } : {}),
  };
}

export function createStoredDiagramSchema(limits: DiagramSchemaLimits): z.ZodType<StoredDiagram> {
  const maxId = limits.maxId ?? 200;
  const maxLabel = limits.maxLabel ?? MAX_LABEL;
  const maxSource = limits.maxSource ?? MAX_SOURCE;
  const maxParseError = limits.maxParseError ?? MAX_PARSE_ERROR;
  const maxCitations = limits.maxCitations ?? 24;
  const maxCoverage = limits.maxCoverage ?? 100;
  const maxCoverageLine = limits.maxCoverageLine ?? 500;

  const nodeSchema = z.object({
    id: text(maxId),
    label: limits.allowEmptyNodeLabel ? z.string().max(maxLabel) : text(maxLabel),
    shape: z.enum(["box", "round", "diamond", "cylinder", "pill"]).optional(),
    change: z.enum(["added", "modified", "removed"]).optional(),
    componentId: text(200).nullable().optional(),
    group: text(200).nullable().optional(),
  }).strict();

  const groupSchema = z.object({
    id: text(maxId),
    label: z.string().max(maxLabel),
  }).strict();

  const edgeSchema = z.object({
    from: text(maxId),
    to: text(maxId),
    label: z.string().max(maxLabel).nullable().optional(),
    style: z.enum(["solid", "dashed", "thick"]).optional(),
    kind: z.enum(["imports", "calls", "publishes", "consumes", "stores", "implements"]).optional(),
  }).strict();

  const sequenceSchema = z.object({
    participants: z.array(z.object({ id: text(maxId), label: z.string().max(maxLabel) }).strict()).max(limits.maxNodes),
    messages: z.array(z.object({ from: text(maxId), to: text(maxId), text: z.string().max(300), style: z.enum(["solid", "dashed"]) }).strict()).max(limits.maxEdges),
  }).strict();

  return z.object({
    id: text(maxId),
    title: text(120),
    kind: z.enum(["change-map", "system", "change", "sequence", "components"]),
    basis: z.enum(["source", "agent", "owner", "model", "host"]).optional(),
    direction: z.enum(["LR", "TD", "TB"]),
    nodes: z.array(nodeSchema).max(limits.maxNodes),
    groups: z.array(groupSchema).max(limits.maxGroups),
    edges: z.array(edgeSchema).max(limits.maxEdges),
    sequence: sequenceSchema.optional(),
    source: z.enum(["mermaid", "components"]).optional(),
    sourceText: z.string().max(maxSource).nullable().optional(),
    parseError: z.string().max(maxParseError).nullable().optional(),
    citations: z.array(citationSchema).max(maxCitations).optional(),
    coverage: z.array(z.string().max(maxCoverageLine)).max(maxCoverage).optional(),
    repositoryId: text(200).optional(),
    head: z.string().max(80).nullable().optional(),
    observedAt: z.string().max(64).optional(),
  }).strict() as z.ZodType<StoredDiagram>;
}

export function createDiagramSchema(limits: DiagramSchemaLimits): z.ZodType<Diagram> {
  return createStoredDiagramSchema(limits).transform(hydrateDiagram) as z.ZodType<Diagram>;
}

export const storedDiagramSchema: z.ZodType<StoredDiagram> = createStoredDiagramSchema({
  maxNodes: SCHEMA_MAX_NODES,
  maxGroups: SCHEMA_MAX_GROUPS,
  maxEdges: SCHEMA_MAX_EDGES,
  maxId: 200,
});

export const diagramGraphSchema: z.ZodType<Diagram> = storedDiagramSchema.transform(hydrateDiagram) as z.ZodType<Diagram>;

export function diagramFromMermaid(input: {
  id: string;
  title: string;
  kind: "system" | "change" | "sequence";
  mermaid: string;
  repositoryId: string;
  head: string | null;
  observedAt: string;
  citations?: UnderstandingCitation[];
}): Diagram {
  const base = {
    id: input.id,
    title: input.title,
    kind: input.kind,
    basis: "model" as const,
    source: "mermaid" as const,
    sourceText: input.mermaid.slice(0, MAX_SOURCE),
    citations: input.citations ?? [],
    repositoryId: input.repositoryId,
    head: input.head,
    observedAt: input.observedAt,
  };
  const parsed = parseMermaid(input.mermaid, {
    maxNodes: SYSTEM_MAX_NODES,
    maxEdges: SYSTEM_MAX_EDGES,
    maxGroups: SYSTEM_MAX_GROUPS,
    ignorePresentationDirectives: true,
    allowDuplicateEdges: true,
  });
  if (!parsed.ok) {
    return {
      ...base,
      direction: "LR",
      nodes: [],
      groups: [],
      edges: [],
      parseError: parsed.error.slice(0, MAX_PARSE_ERROR),
      coverage: [],
    };
  }
  const nodes: DiagramNode[] = parsed.diagram.nodes.map(node => ({
    ...node,
    group: node.group ?? null,
    componentId: node.componentId ?? null,
  }));
  const edges: DiagramEdge[] = parsed.diagram.edges.map(edge => ({
    ...edge,
    label: edge.label ?? null,
  }));
  const direction: Diagram["direction"] = parsed.diagram.direction === "TD" ? "TB" : parsed.diagram.direction;
  const candidate: Diagram = {
    ...base,
    direction,
    nodes,
    groups: parsed.diagram.groups,
    edges,
    ...(parsed.diagram.sequence ? { sequence: parsed.diagram.sequence } : {}),
    parseError: null,
    coverage: parsed.coverage,
  };
  const validated = diagramGraphSchema.safeParse(candidate);
  if (validated.success) return validated.data;
  return {
    ...base,
    direction: "LR",
    nodes: [],
    groups: [],
    edges: [],
    parseError: "The parsed diagram exceeds the retained schema limits.",
    coverage: [],
  };
}

function groupOf(path: string | undefined): string {
  if (!path) return "root";
  const slash = path.indexOf("/");
  return slash > 0 ? path.slice(0, slash) : "root";
}

export function componentGraph(input: {
  repositoryId: string;
  head: string | null;
  observedAt: string;
  components: Pick<KnowledgeComponent, "id" | "name" | "paths" | "retired">[];
  relationships: Pick<KnowledgeRelationship, "from" | "to" | "kind">[];
}): { graph: Diagram; coverage: string[] } {
  const live = input.components.filter(c => !c.retired);
  const groupIds = new Set<string>();
  const groups: DiagramGroup[] = [];
  const nodes: DiagramNode[] = live.slice(0, SCHEMA_MAX_NODES).map(c => {
    const group = groupOf(c.paths[0]?.path).slice(0, MAX_LABEL);
    if (!groupIds.has(group) && groups.length < SCHEMA_MAX_GROUPS) { groupIds.add(group); groups.push({ id: group, label: group }); }
    return {
      id: c.id,
      label: (c.name || c.id).slice(0, MAX_LABEL),
      shape: "box",
      group: groupIds.has(group) ? group : null,
      componentId: c.id,
    };
  });
  const ids = new Set(nodes.map(node => node.id));
  const seen = new Set<string>();
  const edges: DiagramEdge[] = [];
  let connections = 0;
  for (const relationship of input.relationships) {
    if (!ids.has(relationship.from) || !ids.has(relationship.to)) continue;
    const key = JSON.stringify([relationship.from, relationship.to]);
    if (seen.has(key)) continue;
    seen.add(key);
    connections += 1;
    if (edges.length < SCHEMA_MAX_EDGES) {
      edges.push({
        from: relationship.from,
        to: relationship.to,
        label: relationship.kind === "imports" ? null : relationship.kind,
        style: "solid",
        kind: relationship.kind,
      });
    }
  }
  const coverage = [
    ...(nodes.length < live.length ? [`Component map: ${nodes.length} of ${live.length} components drawn; the rest are listed under Components.`] : []),
    ...(edges.length < connections ? [`Component map: ${edges.length} of ${connections} connections between drawn components are shown.`] : []),
  ];
  return {
    graph: {
      id: `components:${input.repositoryId}`,
      title: "Component map",
      kind: "components",
      basis: "source",
      direction: "LR",
      nodes,
      groups,
      edges,
      source: "components",
      sourceText: null,
      parseError: null,
      citations: [],
      coverage,
      repositoryId: input.repositoryId,
      head: input.head,
      observedAt: input.observedAt,
    },
    coverage,
  };
}

export function linkDiagramNodes(graph: Diagram, components: Pick<KnowledgeComponent, "id" | "name">[]): Diagram {
  const ids = new Set(components.map(component => component.id));
  const byName = new Map<string, string[]>();
  for (const component of components) {
    const key = component.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), component.id]);
  }
  return {
    ...graph,
    nodes: graph.nodes.map(node => {
      if (ids.has(node.id)) return { ...node, componentId: node.id };
      const matches = byName.get(node.label.toLowerCase()) ?? [];
      const only = matches.length === 1 ? matches[0] : undefined;
      return { ...node, componentId: only ?? null };
    }),
  };
}
