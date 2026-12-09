import test from "node:test";
import assert from "node:assert/strict";
import { compactDiagram, componentGraph, diagramFromMermaid, diagramGraphSchema, hydrateDiagram, linkDiagramNodes, storedDiagramSchema } from "../packages/host/src/understanding-diagrams.js";
import { retainedDiagrams } from "../packages/host/src/understanding.js";

test("diagramFromMermaid parses System flowcharts with TB wire direction, groups, shapes, entities, labeled edges and inert presentation directives", () => {
  const graph = diagramFromMermaid({
    id: "repo:0",
    title: "System shape",
    kind: "system",
    mermaid: "flowchart TD\n%% comment\nsubgraph api [API]\n  a[\"Auth &amp; tokens\"]\n  b(Store)\nend\nc((Worker))\na -->|verifies| b --> c\nc -. retry .-> a\nclassDef x fill:#fff",
    repositoryId: "repo",
    head: null,
    observedAt: "2026-10-25T00:00:00.000Z",
    citations: [{ source: "src/auth.ts", line: 12 }],
  });
  assert.equal(graph.parseError, null);
  assert.equal(graph.basis, "model");
  assert.equal(graph.source, "mermaid");
  assert.equal(graph.direction, "TB");
  assert.equal(JSON.parse(JSON.stringify(graph)).direction, "TB");
  assert.deepEqual(graph.citations, [{ source: "src/auth.ts", line: 12 }]);
  assert.deepEqual(graph.groups, [{ id: "api", label: "API" }]);
  assert.deepEqual(graph.nodes.map(n => [n.id, n.label, n.shape, n.group]), [["a", "Auth & tokens", "box", "api"], ["b", "Store", "round", "api"], ["c", "Worker", "round", null]]);
  assert.deepEqual(graph.edges.map(e => [e.from, e.to, e.label, e.style]), [["a", "b", "verifies", "solid"], ["b", "c", null, "solid"], ["c", "a", "retry", "dashed"]]);
  assert.equal(diagramGraphSchema.safeParse(graph).success, true);
});

test("diagramFromMermaid allows up to 200 System nodes and rejects embedded headers, click directives, >200 nodes, and oversized labels", () => {
  const sixty = diagramFromMermaid({
    id: "d0",
    title: "Large System",
    kind: "system",
    mermaid: `flowchart TB\n${Array.from({ length: 60 }, (_, i) => `n${i}`).join("\n")}`,
    repositoryId: "repo",
    head: null,
    observedAt: "2026-10-25T00:00:00.000Z",
  });
  assert.equal(sixty.parseError, null);
  assert.equal(sixty.direction, "TB");
  assert.equal(sixty.nodes.length, 60);

  const repeatedEdges = diagramFromMermaid({
    id: "d0b",
    title: "Repeated",
    kind: "system",
    mermaid: "flowchart LR\n  a --> b\n  a --> b",
    repositoryId: "repo",
    head: null,
    observedAt: "2026-10-25T00:00:00.000Z",
  });
  assert.equal(repeatedEdges.parseError, null);
  assert.equal(repeatedEdges.edges.length, 1);
  assert.deepEqual(repeatedEdges.coverage, []);

  const embedded = diagramFromMermaid({ id: "d1", title: "System", kind: "system", mermaid: "flowchart LR\na --> b\nsequenceDiagram", repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z" });
  assert.ok(embedded.parseError);
  assert.equal(embedded.sourceText?.startsWith("flowchart"), true);
  assert.equal(embedded.nodes.length, 0);

  const clickable = diagramFromMermaid({ id: "d2", title: "System", kind: "system", mermaid: "flowchart LR\na --> b\nclick a \"https://example.invalid\"", repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z" });
  assert.ok(clickable.parseError);
  assert.equal(clickable.nodes.length, 0);

  const tooMany = diagramFromMermaid({ id: "d3", title: "System", kind: "system", mermaid: `flowchart LR\n${Array.from({ length: 201 }, (_, i) => `n${i}`).join("\n")}`, repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z" });
  assert.ok(tooMany.parseError);
  assert.equal(tooMany.nodes.length, 0);

  const longLabel = diagramFromMermaid({ id: "d4", title: "System", kind: "system", mermaid: `flowchart LR\na[${"x".repeat(201)}] --> b`, repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z" });
  assert.ok(longLabel.parseError);
  assert.equal(longLabel.nodes.length, 0);
  assert.equal(diagramGraphSchema.safeParse(longLabel).success, true);
});

test("System shows sequence diagrams as source while Work retains the participants and messages", () => {
  const input = { title: "Request", kind: "system" as const, mermaid: "sequenceDiagram\nClient->>Server: request", citations: [] };
  const system = diagramFromMermaid({ ...input, id: "d", repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z" });
  assert.match(system.parseError ?? "", /sequence diagram/i);
  assert.equal(system.sourceText, input.mermaid);
  assert.equal(system.sequence, undefined);
  const work = retainedDiagrams("artifact", [input]).diagrams[0];
  assert.deepEqual(work?.sequence?.participants.map(p => p.id), ["Client", "Server"]);
  assert.deepEqual(work?.sequence?.messages, [{ from: "Client", to: "Server", text: "request", style: "solid" }]);
});

test("builds a component graph grouped by top-level directory with deduplicated edges", () => {
  const { graph, coverage } = componentGraph({ repositoryId: "repo", head: "a".repeat(40), observedAt: "2026-10-25T00:00:00.000Z",
    components: [{ id: "cmp_a", name: "A", paths: [{ repositoryId: "repo", path: "src/a" }], retired: false }, { id: "cmp_b", name: "B", paths: [{ repositoryId: "repo", path: "src/b" }], retired: false }, { id: "cmp_r", name: "R", paths: [{ repositoryId: "repo", path: "README.md" }], retired: false }, { id: "cmp_old", name: "Old", paths: [], retired: true }],
    relationships: [{ from: "cmp_a", to: "cmp_b", kind: "imports" }, { from: "cmp_a", to: "cmp_b", kind: "imports" }, { from: "cmp_b", to: "cmp_r", kind: "calls" }, { from: "cmp_b", to: "cmp_old", kind: "calls" }] });
  assert.equal(graph.id, "components:repo");
  assert.equal(graph.basis, "source");
  assert.equal(graph.source, "components");
  assert.deepEqual(graph.nodes.map(n => [n.id, n.shape, n.group, n.componentId]), [["cmp_a", "box", "src", "cmp_a"], ["cmp_b", "box", "src", "cmp_b"], ["cmp_r", "box", "root", "cmp_r"]]);
  assert.deepEqual(graph.groups.map(g => g.id), ["src", "root"]);
  const stored = compactDiagram(graph);
  assert.deepEqual(stored.edges, [{ from: "cmp_a", to: "cmp_b", label: null }, { from: "cmp_b", to: "cmp_r", label: "calls" }]);
  assert.deepEqual(graph.edges.map(edge => edge.kind), ["imports", "calls"]);
  assert.deepEqual(hydrateDiagram(stored).edges, graph.edges);
  assert.deepEqual(coverage, []);
});

test("links diagram nodes to components by id, then by unique case-insensitive name", () => {
  const graph = diagramFromMermaid({ id: "d", title: "t", kind: "system", mermaid: "flowchart LR\ncmp_a --> store[Store] --> other[Other]", repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z" });
  const linked = linkDiagramNodes(graph, [{ id: "cmp_a", name: "Auth" }, { id: "cmp_s", name: "store" }, { id: "cmp_o1", name: "Other" }, { id: "cmp_o2", name: "other" }]);
  assert.deepEqual(linked.nodes.map(n => n.componentId), ["cmp_a", "cmp_s", null]);
});

test("stored component graphs validate beyond the parser node limit", () => {
  const components = Array.from({ length: 201 }, (_, i) => ({ id: `cmp_${i}`, name: `C${i}`, paths: [{ repositoryId: "repo", path: `src/c${i}` }], retired: false }));
  const { graph } = componentGraph({ repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z", components, relationships: [] });
  assert.equal(graph.nodes.length, 201);
  assert.equal(diagramGraphSchema.safeParse(graph).success, true);
});

test("a component map larger than the stored ceilings is capped, validates, and says how much it drew", () => {
  const components = Array.from({ length: 2001 }, (_, i) => ({ id: `cmp_${i}`, name: i === 0 ? "" : i === 1 ? "n".repeat(260) : `C${i}`,
    paths: [{ repositoryId: "repo", path: `${i === 2 ? "d".repeat(300) : `dir${i % 250}`}/c${i}` }], retired: false }));
  const relationships = Array.from({ length: 4500 }, (_, i) => ({ from: `cmp_${i % 2000}`, to: `cmp_${(i % 2000 + 1 + Math.floor(i / 2000)) % 2000}`, kind: "imports" as const }));
  const { graph, coverage } = componentGraph({ repositoryId: "repo", head: null, observedAt: "2026-10-25T00:00:00.000Z", components, relationships });
  assert.equal(diagramGraphSchema.safeParse(graph).success, true);
  assert.deepEqual([graph.nodes.length, graph.groups.length, graph.edges.length], [2000, 200, 4000]);
  assert.deepEqual(graph.nodes.slice(0, 3).map(node => [node.label.length, node.group?.length]), [[5, 4], [200, 4], [2, 200]]);
  assert.equal(graph.nodes[0].label, "cmp_0");
  assert.ok(graph.nodes.every(node => node.group === null || graph.groups.some(group => group.id === node.group)));
  assert.ok(graph.nodes.some(node => node.group === null), "components past the group ceiling are drawn without a group box");
  assert.deepEqual(coverage, ["Component map: 2000 of 2001 components drawn; the rest are listed under Components.", "Component map: 4000 of 4500 connections between drawn components are shown."]);
});

test("storedDiagramSchema keeps legacy records compact on disk while hydrateDiagram and diagramGraphSchema hydrate for readers", () => {
  const legacyComponentMap = {
    id: "components:repo",
    title: "Component map",
    kind: "components",
    direction: "TB",
    nodes: [{ id: "cmp_a", label: "Auth", group: "src", componentId: "cmp_a" }],
    groups: [{ id: "src", label: "src" }],
    edges: [{ from: "cmp_a", to: "cmp_a", label: null }],
    source: "components",
    sourceText: null,
    parseError: null,
    repositoryId: "repo",
    head: "a".repeat(40),
    observedAt: "2026-10-25T00:00:00.000Z",
  };
  const stored = storedDiagramSchema.parse(legacyComponentMap);
  assert.deepEqual(stored, legacyComponentMap);
  assert.equal(Buffer.byteLength(JSON.stringify(stored)), Buffer.byteLength(JSON.stringify(legacyComponentMap)));
  assert.equal("shape" in stored.nodes[0]!, false);
  assert.equal("style" in stored.edges[0]!, false);

  const hydrated = hydrateDiagram(stored);
  assert.equal(hydrated.basis, "source");
  assert.equal(hydrated.direction, "TB");
  assert.equal(hydrated.nodes[0]?.shape, "box");
  assert.equal(hydrated.edges[0]?.style, "solid");
  assert.deepEqual(hydrated.citations, []);
  assert.deepEqual(hydrated.coverage, []);

  const compacted = compactDiagram(hydrated);
  assert.equal("shape" in compacted.nodes[0]!, false);
  assert.equal("style" in compacted.edges[0]!, false);
  assert.equal("basis" in compacted, false);

  const legacyMermaid = { ...legacyComponentMap, id: "repo:0", kind: "system", source: "mermaid", sourceText: "flowchart TB\na --> b" };
  const decodedMermaid = diagramGraphSchema.parse(legacyMermaid);
  assert.equal(decodedMermaid.basis, "model");
});
