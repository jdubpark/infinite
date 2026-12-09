import type { Diagram, DiagramEdge, DiagramGroup, DiagramNode, DiagramSequence } from "./understanding-diagrams.js";

export interface ParseMermaidOptions {
  maxNodes?: number;
  maxEdges?: number;
  maxGroups?: number;
  maxUnparsedRatio?: number;
  ignorePresentationDirectives?: boolean;
  allowDuplicateEdges?: boolean;
}

export type ParsedMermaid =
  | { ok: true; diagram: Pick<Diagram, "direction" | "nodes" | "edges" | "groups" | "sequence">; kind: "flowchart" | "sequence"; coverage: string[] }
  | { ok: false; error: string };

const DEFAULT_MAX_NODES = 48;
const DEFAULT_MAX_EDGES = 120;
const DEFAULT_MAX_UNPARSED_RATIO = 0.1;
const DIAGRAM_KEYWORDS = new Set([
  "flowchart", "graph", "sequenceDiagram", "classDiagram", "stateDiagram", "stateDiagram-v2",
  "erDiagram", "journey", "gantt", "pie", "gitGraph", "mindmap", "timeline", "quadrantChart", "requirementDiagram",
]);
const ENTITIES: Record<string, string> = { "&quot;": "\"", "#quot;": "\"", "&amp;": "&", "&lt;": "<", "&gt;": ">" };
const CLOSES: Record<string, string> = { "[": "]", "(": ")", "{": "}" };

interface ResolvedLimits {
  maxNodes: number;
  maxEdges: number;
  maxGroups: number;
  maxUnparsedRatio: number;
  ignorePresentationDirectives: boolean;
  allowDuplicateEdges: boolean;
}

export function parseMermaid(text: string, options: ParseMermaidOptions = {}): ParsedMermaid {
  try {
    if (typeof text !== "string") return failure("Mermaid input must be text.");
    if (text.length > 3000) return failure("Mermaid input exceeds the 3000 character limit.");

    const source = text.trim();
    if (!source) return failure("Mermaid input is empty.");

    const limits: ResolvedLimits = {
      maxNodes: options.maxNodes ?? DEFAULT_MAX_NODES,
      maxEdges: options.maxEdges ?? DEFAULT_MAX_EDGES,
      maxGroups: options.maxGroups ?? Number.POSITIVE_INFINITY,
      maxUnparsedRatio: options.maxUnparsedRatio ?? DEFAULT_MAX_UNPARSED_RATIO,
      ignorePresentationDirectives: options.ignorePresentationDirectives ?? false,
      allowDuplicateEdges: options.allowDuplicateEdges ?? false,
    };

    const forbidden = forbiddenConstruct(source, limits.ignorePresentationDirectives);
    if (forbidden) return failure(`Unsupported Mermaid construct: ${forbidden}.`);

    const lines = source.split(/\r?\n/);
    let headerIndex = -1;
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]?.trim() ?? "";
      if (!trimmed || trimmed.startsWith("%%")) continue;
      headerIndex = i;
      break;
    }
    if (headerIndex < 0) return failure("Mermaid input is empty.");

    const header = lines[headerIndex]!.trim();
    const flowHeader = /^(flowchart|graph)\s+(TD|TB|BT|LR|RL)\b(.*)$/.exec(header);
    if (flowHeader && flowHeader[3].trim()) {
      return failure("Flowchart header must end after the direction.");
    }
    const sequenceHeader = /^sequenceDiagram\b(.*)$/.exec(header);
    if (sequenceHeader && sequenceHeader[1].trim()) return failure("Sequence header must end after sequenceDiagram.");
    const isSequence = Boolean(sequenceHeader);
    if (!flowHeader && !isSequence) {
      return failure("Expected a flowchart, graph, or sequenceDiagram header.");
    }

    const body = lines.slice(headerIndex + 1);
    const bodyLineCount = body.filter(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("%%")) return false;
      if (!isSequence && limits.ignorePresentationDirectives && isPresentationDirective(trimmed)) return false;
      return true;
    }).length;
    const unparsedLines: string[] = [];
    const coverage: string[] = [];

    if (isSequence) {
      const sequence = parseSequence(body, unparsedLines, limits);
      if (sequence.error) return failure(sequence.error);
      const coverageError = coverageFor(bodyLineCount, unparsedLines.length, sequence.skipped, limits.maxUnparsedRatio, coverage);
      if (coverageError) return failure(coverageError);
      return {
        ok: true,
        kind: "sequence",
        diagram: { direction: "LR", nodes: [], edges: [], groups: [], sequence: sequence.value },
        coverage,
      };
    }

    const declaredDirection = flowHeader?.[2];
    const direction: Diagram["direction"] = declaredDirection === "LR" || declaredDirection === "RL" ? "LR" : "TD";
    const flow = parseFlowchart(body, unparsedLines, limits);
    if (flow.error) return failure(flow.error);
    const coverageError = coverageFor(bodyLineCount, unparsedLines.length, 0, limits.maxUnparsedRatio, coverage);
    if (coverageError) return failure(coverageError);
    return { ok: true, kind: "flowchart", diagram: { direction, ...flow.value }, coverage };
  } catch {
    return failure("Mermaid input could not be parsed.");
  }
}

function failure(error: string): ParsedMermaid {
  return { ok: false, error };
}

function decodeLabel(raw: string): string {
  let text = raw.trim();
  if (text.length >= 2 && text.startsWith("\"") && text.endsWith("\"")) text = text.slice(1, -1).trim();
  return text.replace(/&quot;|#quot;|&amp;|&lt;|&gt;/g, entity => ENTITIES[entity] ?? entity);
}

function isPresentationDirective(trimmed: string): boolean {
  return /^(?:linkStyle|classDef)\b/.test(trimmed) || /^(?:class|style)\s/.test(trimmed);
}

function forbiddenConstruct(source: string, ignorePresentationDirectives: boolean): string | undefined {
  if (source.includes("%%{")) return "%%{";
  if (source.includes("<")) return "<";
  if (source.includes("@{")) return "@{";

  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^click\b/.test(trimmed)) return "click";
    if (!ignorePresentationDirectives && isPresentationDirective(trimmed)) return trimmed.split(/\s/, 1)[0];
    if (/^links?\s+[A-Za-z_][\w.-]*\s*:/.test(trimmed)) return trimmed.split(/\s/, 1)[0];
  }
  return undefined;
}

function coverageFor(bodyLineCount: number, unparsedCount: number, skippedCount: number, maxRatio: number, coverage: string[]): string | undefined {
  if (skippedCount > 0) {
    coverage.push(`skipped ${skippedCount} sequence line${skippedCount === 1 ? "" : "s"}.`);
  }
  if (unparsedCount === 0) return undefined;

  const ratio = bodyLineCount === 0 ? 0 : unparsedCount / bodyLineCount;
  const percentage = ratio * 100;
  const detail = `Ignored ${unparsedCount} line${unparsedCount === 1 ? "" : "s"} as unparsed (${percentage.toFixed(1)}% of nonempty body lines).`;
  if (ratio > maxRatio) return `${detail} This exceeds the ${Math.round(maxRatio * 100)}% limit.`;
  coverage.push(detail);
  return undefined;
}

interface ParsedSubgraph { id: string; label: string; generatedId: boolean }

function parseSubgraphHeader(line: string): ParsedSubgraph | undefined {
  const match = /^subgraph\s+([\s\S]+)$/.exec(line);
  if (!match) return undefined;
  const rest = match[1]!.trim();
  if (!rest) return undefined;
  const bracket = /^([A-Za-z0-9_][\w.-]*)\s*\[([^\]]*)\]$/.exec(rest);
  if (bracket) {
    const id = bracket[1]!;
    const label = decodeLabel(bracket[2]!) || id;
    return { id, label, generatedId: false };
  }
  if (rest.startsWith("\"") && rest.endsWith("\"") && rest.length >= 2) {
    const label = decodeLabel(rest);
    const id = label.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
    return id ? { id, label, generatedId: true } : undefined;
  }
  if (/^[A-Za-z0-9_][\w.-]*$/.test(rest)) return { id: rest, label: rest, generatedId: false };
  return undefined;
}

function resolveGroupId(parsed: ParsedSubgraph, groupById: Map<string, DiagramGroup>, reservedIds: ReadonlySet<string>): string {
  if (!parsed.generatedId) return parsed.id;
  const existing = groupById.get(parsed.id);
  if (!reservedIds.has(parsed.id) && (!existing || existing.label === parsed.label)) return parsed.id;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${parsed.id}-${suffix}`;
    if (reservedIds.has(candidate)) continue;
    const clash = groupById.get(candidate);
    if (!clash || clash.label === parsed.label) return candidate;
  }
}

function parseFlowchart(body: string[], unparsedLines: string[], limits: ResolvedLimits): { value: Pick<Diagram, "nodes" | "edges" | "groups">; error?: string } {
  const nodes: DiagramNode[] = [];
  const edges: DiagramEdge[] = [];
  const groups: DiagramGroup[] = [];
  const nodeById = new Map<string, DiagramNode>();
  const groupById = new Map<string, DiagramGroup>();
  const reservedGroupIds = new Set<string>();
  for (const rawLine of body) {
    const trimmed = rawLine.trim();
    if (!/^subgraph(?:\s|$)/.test(trimmed)) continue;
    const parsedGroup = parseSubgraphHeader(trimmed);
    if (parsedGroup && !parsedGroup.generatedId) reservedGroupIds.add(parsedGroup.id);
  }
  const seenEdges = new Set<string>();
  const groupStack: string[] = [];

  const declareNode = (spec: NodeSpec): string | undefined => {
    const existing = nodeById.get(spec.id);
    if (existing) {
      if (spec.explicit) {
        existing.label = spec.label;
        existing.shape = spec.shape;
      }
      return undefined;
    }
    if (nodes.length >= limits.maxNodes) return `Diagram exceeds the ${limits.maxNodes} node limit.`;
    const node: DiagramNode = {
      id: spec.id,
      label: spec.label,
      shape: spec.shape,
      ...(groupStack.length ? { group: groupStack[groupStack.length - 1] } : {}),
    };
    nodeById.set(spec.id, node);
    nodes.push(node);
    return undefined;
  };

  for (const rawLine of body) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) continue;
    if (limits.ignorePresentationDirectives && isPresentationDirective(line)) continue;

    if (/^subgraph(?:\s|$)/.test(line)) {
      const parsedGroup = parseSubgraphHeader(line);
      if (!parsedGroup) {
        unparsedLines.push(rawLine);
        continue;
      }
      const id = resolveGroupId(parsedGroup, groupById, reservedGroupIds);
      let group = groupById.get(id);
      if (!group) {
        if (groups.length >= limits.maxGroups) {
          return { value: { nodes, edges, groups }, error: `Diagram exceeds the ${limits.maxGroups} group limit.` };
        }
        group = { id, label: parsedGroup.label };
        groupById.set(id, group);
        groups.push(group);
      }
      groupStack.push(id);
      continue;
    }

    if (line === "end") {
      if (groupStack.length) groupStack.pop();
      else unparsedLines.push(rawLine);
      continue;
    }

    const edgeChain = scanFlowEdges(line);
    if (!edgeChain) {
      const standalone = parseNodeList(line);
      if (!standalone) {
        unparsedLines.push(rawLine);
        continue;
      }
      if (standalone.length === 1 && !standalone[0]!.explicit && DIAGRAM_KEYWORDS.has(standalone[0]!.id)) {
        return { value: { nodes, edges, groups }, error: `Unexpected Mermaid directive: ${standalone[0]!.id}.` };
      }
      for (const spec of standalone) {
        const error = declareNode(spec);
        if (error) return { value: { nodes, edges, groups }, error };
      }
      continue;
    }

    const sides: NodeSpec[][] = [];
    let malformed = false;
    for (let i = 0; i < edgeChain.sides.length; i++) {
      const specs = parseNodeList(edgeChain.sides[i]!.trim());
      if (!specs) {
        malformed = true;
        break;
      }
      sides.push(specs);
    }
    if (malformed || sides.length !== edgeChain.operators.length + 1) {
      unparsedLines.push(rawLine);
      continue;
    }

    const pendingEdges: DiagramEdge[] = [];
    const pendingKeys = new Set<string>();
    let duplicateEdge = false;
    for (let i = 0; i < edgeChain.operators.length; i++) {
      const operator = edgeChain.operators[i]!;
      for (const from of sides[i]!) {
        for (const to of sides[i + 1]!) {
          const edge: DiagramEdge = { from: from.id, to: to.id, ...(operator.label ? { label: operator.label } : {}), style: operator.style };
          const key = flowEdgeKey(edge);
          if (seenEdges.has(key) || pendingKeys.has(key)) {
            duplicateEdge = true;
            continue;
          }
          pendingKeys.add(key);
          pendingEdges.push(edge);
        }
      }
    }
    if (edges.length + pendingEdges.length > limits.maxEdges) {
      return { value: { nodes, edges, groups }, error: `Diagram exceeds the ${limits.maxEdges} edge limit.` };
    }
    for (const side of sides) {
      for (const spec of side) {
        const error = declareNode(spec);
        if (error) return { value: { nodes, edges, groups }, error };
      }
    }
    for (const edge of pendingEdges) {
      edges.push(edge);
      seenEdges.add(flowEdgeKey(edge));
    }
    if (duplicateEdge && pendingEdges.length === 0 && !limits.allowDuplicateEdges) {
      unparsedLines.push(rawLine);
    }
  }

  if (groupStack.length) return { value: { nodes, edges, groups }, error: "Diagram has an unclosed subgraph." };
  return { value: { nodes, edges, groups } };
}

interface NodeSpec {
  id: string;
  label: string;
  shape: DiagramNode["shape"];
  explicit: boolean;
}

interface DelimiterState {
  delimiters: string[];
  inQuote: boolean;
  justOpened: boolean;
}

function advanceDelimiter(text: string, index: number, state: DelimiterState): "consumed" | "outside" | "invalid" {
  const char = text[index]!;
  if (state.inQuote) {
    if (char === "\"") state.inQuote = false;
    return "consumed";
  }
  if (state.justOpened) {
    if (char === "\"") {
      state.inQuote = true;
      state.justOpened = false;
      return "consumed";
    }
    if (!/\s/.test(char) && !CLOSES[char]) state.justOpened = false;
  }
  if (CLOSES[char]) {
    state.delimiters.push(CLOSES[char]!);
    state.justOpened = true;
    return "consumed";
  }
  if (char === ">" && state.delimiters.length === 0 && index > 0 && /[A-Za-z0-9_.-]/.test(text[index - 1]!) && text[index - 1] !== "-") {
    state.delimiters.push("]");
    state.justOpened = true;
    return "consumed";
  }
  if (char === "]" || char === ")" || char === "}") {
    state.justOpened = false;
    return state.delimiters.pop() === char ? "consumed" : "invalid";
  }
  return state.delimiters.length ? "consumed" : "outside";
}

function parseNodeList(text: string): NodeSpec[] | undefined {
  const parts: string[] = [];
  const state: DelimiterState = { delimiters: [], inQuote: false, justOpened: false };
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const step = advanceDelimiter(text, i, state);
    if (step === "invalid") return undefined;
    if (step === "outside" && text[i] === "&") {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  if (state.delimiters.length || state.inQuote) return undefined;
  parts.push(text.slice(start));
  const specs: NodeSpec[] = [];
  for (const part of parts) {
    const spec = parseNode(part.trim());
    if (!spec) return undefined;
    specs.push(spec);
  }
  return specs.length ? specs : undefined;
}

function parseNode(text: string): NodeSpec | undefined {
  const match = /^([A-Za-z0-9_][\w.-]*)([\s\S]*)$/.exec(text);
  if (!match) return undefined;
  const id = match[1]!;
  const shapeText = match[2]!.trim();
  if (!shapeText) return { id, label: id, shape: "box", explicit: false };

  let shape: DiagramNode["shape"];
  let rawLabel: string;
  if (shapeText.startsWith("[(") && shapeText.endsWith(")]") && shapeText.length >= 4) {
    shape = "cylinder";
    rawLabel = shapeText.slice(2, -2);
  } else if (shapeText.startsWith("([") && shapeText.endsWith("])") && shapeText.length >= 4) {
    shape = "pill";
    rawLabel = shapeText.slice(2, -2);
  } else if (shapeText.startsWith("((") && shapeText.endsWith("))") && shapeText.length >= 4) {
    shape = "round";
    rawLabel = shapeText.slice(2, -2);
  } else if (shapeText.startsWith("[[") && shapeText.endsWith("]]") && shapeText.length >= 4) {
    shape = "box";
    rawLabel = shapeText.slice(2, -2);
  } else if (shapeText.startsWith("[") && shapeText.endsWith("]")) {
    shape = "box";
    rawLabel = shapeText.slice(1, -1);
  } else if (shapeText.startsWith("(") && shapeText.endsWith(")")) {
    shape = "round";
    rawLabel = shapeText.slice(1, -1);
  } else if (shapeText.startsWith("{") && shapeText.endsWith("}")) {
    shape = "diamond";
    rawLabel = shapeText.slice(1, -1);
  } else if (shapeText.startsWith(">") && shapeText.endsWith("]")) {
    shape = "box";
    rawLabel = shapeText.slice(1, -1);
  } else {
    return undefined;
  }
  const label = decodeLabel(rawLabel);
  return { id, label: label || id, shape, explicit: true };
}

interface FlowOperator { style: DiagramEdge["style"]; label?: string }
interface FlowEdgeChain { sides: string[]; operators: FlowOperator[] }

function flowEdgeKey(edge: DiagramEdge): string {
  return JSON.stringify([edge.from, edge.to, edge.label ?? null, edge.style]);
}

function scanFlowEdges(line: string): FlowEdgeChain | undefined {
  const sides: string[] = [];
  const operators: FlowOperator[] = [];
  const state: DelimiterState = { delimiters: [], inQuote: false, justOpened: false };
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const step = advanceDelimiter(line, i, state);
    if (step === "invalid") return undefined;
    if (step === "consumed") continue;

    let length = 0;
    let operator: FlowOperator | undefined;
    if (line.startsWith("-->", i)) {
      length = 3;
      operator = { style: "solid" };
    } else if (line.startsWith("---", i)) {
      length = 3;
      operator = { style: "solid" };
    } else if (line.startsWith("--", i)) {
      const labeled = /^--\s+(.+?)\s+-->/.exec(line.slice(i)) ?? /^--\s*([^-]+?)\s*-->/.exec(line.slice(i));
      if (labeled) {
        const label = decodeLabel(labeled[1]!);
        if (label) {
          length = labeled[0].length;
          operator = { style: "solid", label };
        }
      }
    } else if (line.startsWith("-.->", i)) {
      length = 4;
      operator = { style: "dashed" };
    } else if (line.startsWith("-.", i)) {
      const labeled = /^-\.\s*(.+?)\s*\.->/.exec(line.slice(i));
      if (labeled) {
        const label = decodeLabel(labeled[1]!);
        if (label) {
          length = labeled[0].length;
          operator = { style: "dashed", label };
        }
      }
    } else if (line.startsWith("==>", i)) {
      length = 3;
      operator = { style: "thick" };
    } else if (line.startsWith("==", i)) {
      const labeled = /^==\s+(.+?)\s+==>/.exec(line.slice(i));
      if (labeled) {
        const label = decodeLabel(labeled[1]!);
        if (label) {
          length = labeled[0].length;
          operator = { style: "thick", label };
        }
      }
    }
    if (operator) {
      if (operator.label === undefined) {
        let after = i + length;
        while (after < line.length && /\s/.test(line[after]!)) after++;
        if (line[after] === "|") {
          const close = line.indexOf("|", after + 1);
          if (close < 0) return undefined;
          const pipeLabel = decodeLabel(line.slice(after + 1, close));
          if (pipeLabel) operator.label = pipeLabel;
          length = close + 1 - i;
        }
      }
      sides.push(line.slice(start, i));
      operators.push(operator);
      i += length - 1;
      start = i + 1;
    }
  }
  if (state.delimiters.length || state.inQuote) return undefined;
  if (!operators.length) return undefined;
  sides.push(line.slice(start));
  return { sides, operators };
}

function parseSequence(body: string[], unparsedLines: string[], limits: ResolvedLimits): { value: DiagramSequence; skipped: number; error?: string } {
  const participants: DiagramSequence["participants"] = [];
  const messages: DiagramSequence["messages"] = [];
  const participantById = new Map<string, DiagramSequence["participants"][number]>();
  let skipped = 0;
  let error: string | undefined;

  const ensureParticipant = (id: string): boolean => {
    if (participantById.has(id)) return true;
    if (participants.length >= limits.maxNodes) {
      error = `Diagram exceeds the ${limits.maxNodes} participant limit.`;
      return false;
    }
    const participant = { id, label: id };
    participantById.set(id, participant);
    participants.push(participant);
    return true;
  };

  for (const rawLine of body) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) continue;

    const participant = /^participant\s+([A-Za-z_][\w.-]*)(?:\s+as\s+(.+))?$/.exec(line);
    if (participant) {
      const id = participant[1]!;
      if (!ensureParticipant(id)) return { value: { participants, messages }, skipped, error };
      const target = participantById.get(id)!;
      target.label = decodeLabel(participant[2] ?? "") || id;
      continue;
    }

    const message = /^([A-Za-z_][\w.-]*?)\s*(-->>|->>|-->|->)\s*([A-Za-z_][\w.-]*)\s*:\s*(.*)$/.exec(line);
    if (message) {
      if (!ensureParticipant(message[1]!) || !ensureParticipant(message[3]!)) {
        return { value: { participants, messages }, skipped, error };
      }
      if (messages.length >= limits.maxEdges) return { value: { participants, messages }, skipped, error: `Diagram exceeds the ${limits.maxEdges} message limit.` };
      messages.push({
        from: message[1]!,
        to: message[3]!,
        text: decodeLabel(message[4]!),
        style: message[2] === "-->>" || message[2] === "-->" ? "dashed" : "solid",
      });
      continue;
    }
    if (/^(?:Note|loop|alt|else|opt|par|end|activate|deactivate)\b/.test(line)) {
      skipped++;
      continue;
    }
    unparsedLines.push(rawLine);
  }
  return { value: { participants, messages }, skipped };
}
