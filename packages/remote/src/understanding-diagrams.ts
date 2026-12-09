import type { UnderstandingCitation } from "./understanding.js";
import type { KnowledgeRelationship } from "./understanding-knowledge.js";
import type { Basis, ChangeKind } from "./understanding-work.js";

export type DiagramKind = "change-map" | "system" | "change" | "sequence" | "components";
export type DiagramDirection = "LR" | "TD" | "TB";
export type DiagramSource = "mermaid" | "components";
export type DiagramNodeShape = "box" | "round" | "diamond" | "cylinder" | "pill";
export type DiagramEdgeStyle = "solid" | "dashed" | "thick";

export interface DiagramNode {
  id: string;
  label: string;
  shape: DiagramNodeShape;
  change?: ChangeKind;
  componentId?: string | null;
  group?: string | null;
}

export interface DiagramGroup {
  id: string;
  label: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string | null;
  style: DiagramEdgeStyle;
  kind?: KnowledgeRelationship["kind"];
}

export interface DiagramSequenceParticipant {
  id: string;
  label: string;
}

export interface DiagramSequenceMessage {
  from: string;
  to: string;
  text: string;
  style: "solid" | "dashed";
}

export interface DiagramSequence {
  participants: DiagramSequenceParticipant[];
  messages: DiagramSequenceMessage[];
}

export interface Diagram {
  id: string;
  title: string;
  kind: DiagramKind;
  basis: Basis;
  direction: DiagramDirection;
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  groups: DiagramGroup[];
  sequence?: DiagramSequence;
  source?: DiagramSource;
  sourceText?: string | null;
  parseError?: string | null;
  citations: UnderstandingCitation[];
  coverage: string[];
  repositoryId?: string;
  head?: string | null;
  observedAt?: string;
}

export type DiagramGraph = Diagram;
