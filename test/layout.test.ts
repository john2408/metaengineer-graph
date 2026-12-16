import { expect, it } from 'vitest';
import { parseGraph } from '../src/core/mermaid.js';
import { layoutGraph } from '../src/web/graph/layout.js';
import { fitView, panToNode } from '../src/web/graph/view.js';
import { wrapLabel } from '../src/web/graph/labels.js';
import { sessionTracks, harnessInfo } from '../src/web/graph/parse.js';
it('defaults to TB, supports LR, and routes loops outside all nodes', () => {
  const parsed = parseGraph('flowchart LR\na --> b --> c\nc -->|rejected| a');
  const tb = layoutGraph(parsed),
    lr = layoutGraph(parsed, 'LR');
  expect(tb.nodes[1].y).toBeGreaterThan(tb.nodes[0].y);
  expect(lr.nodes[1].x).toBeGreaterThan(lr.nodes[0].x);
  const loop = tb.edges.find((e) => e.from === 'c' && e.to === 'a')!;
  expect(loop.back).toBe(true);
  expect(
    loop.points.some(
      (p) => p.x > Math.max(...tb.nodes.map((n) => n.x + n.width / 2)),
    ),
  ).toBe(true);
  expect(loop.path).toContain('C');
});
it('keeps subgraph bounds and parallel edges distinct', () => {
  const g = layoutGraph(
    parseGraph(
      'graph TB\nsubgraph group[Work]\na -->|yes| b\na -->|no| b\nend',
    ),
  );
  expect(g.subgraphs[0].width).toBeGreaterThan(250);
  expect(g.edges[0].path).not.toBe(g.edges[1].path);
});
it('derives session positions and traversed edges from ordered marks and gates only', () => {
  const events = [
    { ts: '1', node: 'a', type: 'mark', session: 's', by: 'mg' },
    { ts: '2', node: 'a', type: 'mark', session: 's', by: 'mg' },
    { ts: '3', node: 'b', type: 'gate_open', session: 's', by: 'mg' },
    { ts: '4', node: 'c', type: 'node_set', session: 's', by: 'mg' },
  ] as const;
  const tracks = sessionTracks([...events]);
  expect(tracks.positions.get('s')).toMatchObject({ node: 'b', previous: 'a' });
  expect(tracks.traversed.has('a\0b')).toBe(true);
  expect(harnessInfo('opencode:deepseek')).toMatchObject({
    harness: 'opencode',
    label: 'opencode · deepseek',
    initial: 'O',
  });
  expect(harnessInfo('codex').initial).toBe('X');
  expect(harnessInfo('codex', 'review').initial).toBe('R');
  expect(harnessInfo('opencode:deepseek', 'review').initial).toBe('R');
  expect(harnessInfo('claude', 'implement').initial).toBe('C');
});
it('routes back edges around unrelated nodes and renders non-degenerate self loops', () => {
  const g = layoutGraph(
    parseGraph('flowchart TB\na --> b\nb --> a\nc --> d\nd --> c\nd --> d'),
  );
  for (const edge of g.edges.filter((e) => e.back)) {
    for (let i = 1; i < edge.points.length; i++) {
      const a = edge.points[i - 1],
        b = edge.points[i];
      for (const node of g.nodes.filter(
        (n) => n.id !== edge.from && n.id !== edge.to,
      )) {
        const left = node.x - node.width / 2,
          right = node.x + node.width / 2,
          top = node.y - node.height / 2,
          bottom = node.y + node.height / 2;
        const crosses =
          a.y === b.y
            ? a.y > top &&
              a.y < bottom &&
              Math.max(a.x, b.x) > left &&
              Math.min(a.x, b.x) < right
            : a.x > left &&
              a.x < right &&
              Math.max(a.y, b.y) > top &&
              Math.min(a.y, b.y) < bottom;
        expect(crosses, `${edge.from}->${edge.to} crosses ${node.id}`).toBe(
          false,
        );
      }
    }
  }
  const loop = g.edges.find((e) => e.from === e.to)!;
  expect(new Set(loop.points.map((p) => p.y)).size).toBeGreaterThan(1);
});
it('does not restart motion for repeated status updates on the same node', () => {
  const tracks = sessionTracks([
    { ts: '1', node: 'a', type: 'mark', session: 's', by: 'mg' },
    { ts: '2', node: 'b', type: 'mark', session: 's', by: 'mg' },
    { ts: '3', node: 'b', type: 'mark', session: 's', by: 'mg' },
  ]);
  expect(tracks.positions.get('s')?.ts).toBe('2');
});

it('fits tall graphs by width with padding instead of shrinking to their height', () => {
  expect(
    fitView({ width: 975, height: 845 }, { width: 1000, height: 2000 }),
  ).toEqual({
    x: 48,
    y: 48,
    scale: 0.879,
  });
});
it.each([
  { node: { x: 200, y: 150 }, want: { x: 20, y: -10 } },
  { node: { x: 45, y: 35 }, want: { x: 20, y: -10 } },
  { node: { x: 0, y: 0 }, want: { x: 148, y: 98 } },
  { node: { x: 400, y: 300 }, want: { x: -148, y: -98 } },
  { node: { x: 400, y: 150 }, want: { x: -148, y: -10 } },
])(
  'pans clipped nodes with margin without moving visible axes or zoom: $node',
  ({ node, want }) => {
    expect(
      panToNode(
        { width: 800, height: 600 },
        { ...node, width: 100, height: 50 },
        { x: 20, y: -10, scale: 2 },
      ),
    ).toEqual({ ...want, scale: 2 });
  },
);
it('centers a node that cannot fit at the current zoom', () => {
  expect(
    panToNode(
      { width: 200, height: 100 },
      { x: 400, y: 300, width: 230, height: 96 },
      { x: 0, y: 0, scale: 2 },
    ),
  ).toEqual({ x: -700, y: -550, scale: 2 });
});
it('clamps width fit and centers short graphs', () => {
  expect(
    fitView({ width: 975, height: 845 }, { width: 200, height: 100 }),
  ).toEqual({
    x: 387.5,
    y: 372.5,
    scale: 1,
  });
  expect(
    fitView({ width: 975, height: 845 }, { width: 2000, height: 2000 }),
  ).toEqual({
    x: -312.5,
    y: 48,
    scale: 0.8,
  });
});
it('preserves whole-graph fit and lets a saved scale override width fit', () => {
  expect(
    fitView(
      { width: 975, height: 845 },
      { width: 200, height: 100 },
      'width',
      2,
    ).scale,
  ).toBe(2);
  expect(
    fitView({ width: 975, height: 845 }, { width: 1000, height: 2000 }, 'all'),
  ).toEqual({
    x: 292.25,
    y: 32,
    scale: 0.3905,
  });
  expect(
    fitView(
      { width: 975, height: 845 },
      { width: 1000, height: 2000 },
      'width',
      0.42,
    ),
  ).toEqual({
    x: 277.5,
    y: 48,
    scale: 0.42,
  });
});
it('wraps labels at word boundaries within 26 characters', () => {
  expect(wrapLabel('Design the graph canvas readability fix')).toEqual([
    'Design the graph canvas',
    'readability fix',
  ]);
  expect(wrapLabel('abcdefghijklmnopqrstuvwxyz1234')).toEqual([
    'abcdefghijklmnopqrstuvwxyz',
    '1234',
  ]);
});
it('honors explicit label breaks and truncates overflow after three lines', () => {
  expect(wrapLabel('First<br/>Second\nThird')).toEqual([
    'First',
    'Second',
    'Third',
  ]);
  expect(wrapLabel('First<br>Second<br>Third<br>Fourth')).toEqual([
    'First',
    'Second',
    'Third…',
  ]);
  const lines = wrapLabel('a'.repeat(110));
  expect(lines).toHaveLength(3);
  expect(lines.every((line) => line.length <= 26)).toBe(true);
  expect(lines[2]).toBe('a'.repeat(25) + '…');
});
it('keeps a sequential workflow aligned when review edges return to earlier steps', () => {
  const graph = layoutGraph(
    parseGraph(
      'flowchart TB\na[Plan] --> b[Build] --> c[Review] --> d[Ship]\nc -->|changes| b\nd -->|rejected| a',
    ),
  );
  expect(new Set(graph.nodes.map((n) => n.x)).size).toBe(1);
  for (const edge of graph.edges.filter((e) => !e.back)) {
    expect(new Set(edge.points.map((p) => p.x)).size).toBe(1);
  }
});
