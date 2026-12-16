import dagre from '@dagrejs/dagre';
import { wrapLabel } from './labels.js';
import { route } from './route.js';
import type {
  ParsedGraph,
  ParsedNode,
  ParsedEdge,
} from '../../core/mermaid.js';
export interface Point {
  x: number;
  y: number;
}
export interface LayoutNode extends ParsedNode, Point {
  width: number;
  height: number;
}
export interface LayoutEdge extends ParsedEdge {
  id: string;
  points: Point[];
  path: string;
  back: boolean;
  labelX: number;
  labelY: number;
}
export interface LayoutGroup {
  id: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Layout {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  subgraphs: LayoutGroup[];
  width: number;
  height: number;
}
// Round polyline corners with cubic Béziers, staying within node clearance.
export function curve(points: Point[]) {
  if (!points.length) return '';
  const clean = points.filter(
    (p, i) => !i || p.x !== points[i - 1].x || p.y !== points[i - 1].y,
  );
  let path = `M ${clean[0].x} ${clean[0].y}`;
  for (let i = 1; i < clean.length - 1; i++) {
    const a = clean[i - 1],
      b = clean[i],
      c = clean[i + 1];
    const ab = Math.hypot(b.x - a.x, b.y - a.y),
      bc = Math.hypot(c.x - b.x, c.y - b.y),
      radius = Math.min(8, ab / 2, bc / 2);
    const before = {
      x: b.x + ((a.x - b.x) * radius) / ab,
      y: b.y + ((a.y - b.y) * radius) / ab,
    };
    const after = {
      x: b.x + ((c.x - b.x) * radius) / bc,
      y: b.y + ((c.y - b.y) * radius) / bc,
    };
    path += ` L ${before.x} ${before.y} C ${before.x + ((b.x - before.x) * 2) / 3} ${before.y + ((b.y - before.y) * 2) / 3} ${after.x + ((b.x - after.x) * 2) / 3} ${after.y + ((b.y - after.y) * 2) / 3} ${after.x} ${after.y}`;
  }
  const last = clean.at(-1)!;
  return `${path} L ${last.x} ${last.y}`;
}
export function layoutGraph(
  parsed: ParsedGraph,
  direction: 'TB' | 'LR' = 'TB',
): Layout {
  const g = new dagre.graphlib.Graph({ compound: true, multigraph: true });
  g.setGraph({
    rankdir: direction,
    nodesep: 70,
    ranksep: 16,
    edgesep: 28,
    marginx: 200,
    marginy: 20,
  });
  g.setDefaultEdgeLabel(() => ({}));
  // Empty subgraphs have no visible bounds and are left out of dagre.
  for (const group of parsed.subgraphs.filter((s) => s.nodes.length))
    g.setNode(`@${group.id}`, { label: group.title });
  for (const node of parsed.nodes)
    g.setNode(node.id, {
      width: 360,
      height: 60 + Math.max(0, wrapLabel(node.label).length - 1) * 17,
    });
  for (const group of parsed.subgraphs.filter((s) => s.nodes.length)) {
    if (group.parent) g.setParent(`@${group.id}`, `@${group.parent}`);
    for (const id of group.nodes) g.setParent(id, `@${group.id}`);
  }
  parsed.edges.forEach((edge, index) =>
    g.setEdge(
      edge.from,
      edge.to,
      {
        width: edge.label ? Math.min(220, edge.label.length * 7 + 20) : 0,
        height: edge.label ? 12 : 0,
      },
      String(index),
    ),
  );
  dagre.layout(g);
  // Let dagre identify cycles, then lay out the forward graph alone. Return
  // edges use our outer lanes and should not distort the main workflow.
  const returns = new Set<number>();
  parsed.edges.forEach((edge, index) => {
    const a = g.node(edge.from),
      b = g.node(edge.to);
    if (direction === 'TB' ? b.y <= a.y : b.x <= a.x) {
      returns.add(index);
      g.removeEdge(edge.from, edge.to, String(index));
    }
  });
  if (returns.size) dagre.layout(g);
  const nodes = parsed.nodes.map((n) => ({
    ...n,
    ...g.node(n.id),
  })) as LayoutNode[];
  const lookup = new Map(nodes.map((n) => [n.id, n]));
  let loopIndex = 0;
  const maxX = Math.max(0, ...nodes.map((n) => n.x + n.width / 2)),
    maxY = Math.max(0, ...nodes.map((n) => n.y + n.height / 2));
  const edges = parsed.edges.map((edge, index): LayoutEdge => {
    const output = g.edge({ v: edge.from, w: edge.to, name: String(index) });
    const a = lookup.get(edge.from)!,
      b = lookup.get(edge.to)!;
    const back = returns.has(index);
    let points = (output?.points ?? []) as Point[];
    let lane = 0;
    if (back) {
      lane = 48 + loopIndex++ * 32;
      const self = edge.from === edge.to;
      if (direction === 'TB') {
        const start = { x: a.x + a.width / 2, y: a.y - (self ? 16 : 0) },
          end = { x: b.x + b.width / 2, y: b.y + (self ? 16 : 0) };
        const startLead = { x: start.x + 16, y: start.y },
          endLead = { x: end.x + 16, y: end.y };
        const entry = { x: maxX + lane, y: start.y },
          exit = { x: maxX + lane, y: end.y };
        points = [
          start,
          ...route(startLead, entry, nodes),
          exit,
          ...route(exit, endLead, nodes).slice(1),
          end,
        ];
      } else {
        const start = { x: a.x - (self ? 24 : 0), y: a.y + a.height / 2 },
          end = { x: b.x + (self ? 24 : 0), y: b.y + b.height / 2 };
        const startLead = { x: start.x, y: start.y + 16 },
          endLead = { x: end.x, y: end.y + 16 };
        const entry = { x: start.x, y: maxY + lane },
          exit = { x: end.x, y: maxY + lane };
        points = [
          start,
          ...route(startLead, entry, nodes),
          exit,
          ...route(exit, endLead, nodes).slice(1),
          end,
        ];
      }
    }
    const mid = points[Math.floor(points.length / 2)];
    return {
      ...edge,
      id: String(index),
      points,
      path: curve(points),
      back,
      labelX: back
        ? direction === 'TB'
          ? maxX + lane
          : (a.x + b.x) / 2
        : (output.x ?? mid.x),
      labelY: back
        ? direction === 'TB'
          ? (a.y + b.y) / 2
          : maxY + lane
        : (output.y ?? mid.y),
    };
  });
  const subgraphs = parsed.subgraphs
    .filter((s) => s.nodes.length)
    .map((s) => {
      const n = g.node(`@${s.id}`);
      return {
        id: s.id,
        title: s.title,
        x:
          Math.min(
            ...s.nodes.map(
              (id) => lookup.get(id)!.x - lookup.get(id)!.width / 2,
            ),
          ) - 184,
        y: n.y - n.height / 2,
        width: n.width,
        height: n.height,
      };
    });
  const width = Math.max(
    ...nodes.map((n) => n.x + n.width / 2 + 40),
    ...edges.flatMap((e) => e.points.map((p) => p.x + 40)),
    ...edges.map((e) =>
      e.label ? e.labelX + Math.min(220, e.label.length * 7 + 20) / 2 + 40 : 0,
    ),
  );
  const height = Math.max(
    g.graph().height ?? 0,
    ...edges.flatMap((e) => e.points.map((p) => p.y + 40)),
    ...edges.map((e) => (e.label ? e.labelY + 52 : 0)),
  );
  return { nodes, edges, subgraphs, width, height };
}
