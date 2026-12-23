import test from "node:test";
import assert from "node:assert/strict";
import { GROUP_PAD, LAYER_GAP, NODE_W, layoutDiagram } from "../packages/remote/src/diagram-layout.js";

const n = (ids: string[]) => ids.map(id => ({ id, label: id, group: null, componentId: null }));
const e = (from: string, to: string) => ({ from, to, label: null });

test("an LR chain layers left to right and anchors forward and back edges on the facing sides", () => {
  const layout = layoutDiagram({ direction: "LR", groups: [], nodes: n(["a", "b", "c"]), edges: [e("a", "b"), e("b", "c"), e("c", "a")] });
  const [a, b, c] = layout.nodes;
  assert.deepEqual(layout.nodes.map(x => x.layer), [0, 1, 2]);
  assert.deepEqual(layout.edges.map(x => x.back), [false, false, true]);
  assert.equal(layout.width, 3 * NODE_W + 2 * LAYER_GAP + 2 * GROUP_PAD);
  const ends = layout.edges.map(edge => [edge.points[0], edge.points.at(-1)]);
  assert.deepEqual(ends[0], [[a.x + a.w, a.y + a.h / 2], [b.x, b.y + b.h / 2]]);
  assert.deepEqual(ends[2], [[c.x, c.y + c.h / 2], [a.x + a.w, a.y + a.h / 2]]);
});

test("a TB fan-out keeps siblings apart and anchors edges bottom to top", () => {
  const layout = layoutDiagram({ direction: "TB", groups: [], nodes: n(["root", "x", "y"]), edges: [e("root", "x"), e("root", "y")] });
  const [root, x, y] = layout.nodes;
  assert.ok(root.y < x.y && x.y === y.y && x.x !== y.x);
  assert.deepEqual([layout.edges[0].points[0], layout.edges[0].points.at(-1)], [[root.x + root.w / 2, root.y + root.h], [x.x + x.w / 2, x.y]]);
});

test("sweeps reorder a layer so it matches the order of the layer before it", () => {
  const layout = layoutDiagram({ direction: "LR", groups: [], nodes: n(["a", "b", "c", "d"]), edges: [e("a", "d"), e("b", "c")] });
  const at = (id: string) => layout.nodes.find(node => node.id === id)!;
  assert.deepEqual([at("a").layer, at("b").layer, at("c").layer, at("d").layer], [0, 0, 1, 1]);
  assert.equal(at("d").y, at("a").y);
  assert.equal(at("c").y, at("b").y);
  assert.ok(at("d").y < at("c").y);
});

test("an empty graph is sized by padding alone, a self-loop stays in layer 0, and edges to unknown nodes are dropped", () => {
  const empty = layoutDiagram({ direction: "LR", groups: [], nodes: [], edges: [] });
  assert.deepEqual([empty.nodes, empty.edges, empty.groups], [[], [], []]);
  assert.deepEqual([empty.width, empty.height], [2 * GROUP_PAD, 2 * GROUP_PAD]);
  const loop = layoutDiagram({ direction: "LR", groups: [], nodes: n(["a"]), edges: [e("a", "a"), e("a", "zzz")] });
  assert.equal(loop.nodes[0].layer, 0);
  assert.deepEqual(loop.edges.map(edge => [edge.to, edge.back]), [["a", true]]);
});

type Box = { x: number; y: number; w: number; h: number };
const inside = (node: Box, box: Box) => node.x >= box.x && node.y >= box.y && node.x + node.w <= box.x + box.w && node.y + node.h <= box.y + box.h;
const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const grouped = (members: [string, string][]) => members.map(([id, group]) => ({ id, label: id, group, componentId: null }));
function assertHonestBoxes(layout: ReturnType<typeof layoutDiagram>, nodes: { id: string; group: string | null }[]) {
  const groupOf = new Map(nodes.map(node => [node.id, node.group]));
  for (const box of layout.groups) {
    const members = layout.nodes.filter(node => groupOf.get(node.id) === box.id);
    assert.ok(members.every(node => inside(node, box)), `${box.id} encloses its members`);
    assert.deepEqual(layout.nodes.filter(node => groupOf.get(node.id) !== box.id && overlap(node, box)).map(node => node.id), [], `${box.id} holds no other group's node`);
    assert.ok(Math.min(...members.map(node => node.y)) - box.y >= 16, `${box.id} leaves room for its label`);
    assert.ok(box.y >= 0, `${box.id} stays on the canvas`);
  }
  for (const a of layout.groups) for (const b of layout.groups) if (a.id < b.id) assert.equal(overlap(a, b), false, `${a.id} and ${b.id} do not overlap`);
}

test("five nodes in three groups sharing a layer get contiguous boxes that hold no foreign node", () => {
  const nodes = grouped([["a1", "a"], ["b1", "b"], ["a2", "a"], ["c1", "c"], ["b2", "b"]]);
  const layout = layoutDiagram({ direction: "LR", groups: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }], nodes, edges: [] });
  assert.deepEqual(layout.groups.map(group => group.id), ["a", "b", "c"]);
  const order = [...layout.nodes].sort((x, y) => x.y - y.y).map(node => node.id);
  assert.deepEqual(order, ["a1", "a2", "b1", "b2", "c1"]);
  assertHonestBoxes(layout, nodes);
});

test("a component-map shape across layers keeps boxes honest and labelled", () => {
  const nodes = grouped([["web", "apps"], ["mobile", "apps"], ["host", "packages"], ["remote", "packages"], ["readme", "root"]]);
  const layout = layoutDiagram({ direction: "LR", groups: [{ id: "apps", label: "apps" }, { id: "packages", label: "packages" }, { id: "root", label: "root" }], nodes,
    edges: [e("web", "remote"), e("mobile", "remote"), e("host", "remote"), e("readme", "host")] });
  assert.equal(layout.groups.length, 3);
  assertHonestBoxes(layout, nodes);
  const tb = layoutDiagram({ direction: "TB", groups: [{ id: "apps", label: "apps" }, { id: "packages", label: "packages" }, { id: "root", label: "root" }], nodes,
    edges: [e("web", "remote"), e("mobile", "remote"), e("host", "remote"), e("readme", "host")] });
  assertHonestBoxes(tb, nodes);
});
