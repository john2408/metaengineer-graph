import { expect, it } from 'vitest';
import { parseGraph, parseNodes } from '../src/core/mermaid.js';

it('parses supported shapes, quoted labels, bare references and chains', () => {
  const parsed = parseGraph(
    'flowchart LR\na[One] --> b(Two) --> c([Three]) --> d{Four} --> e((Five))\na --> f["<b>literal</b>; -->"]',
  );
  expect(parsed.direction).toBe('LR');
  expect(parsed.nodes.map((n) => n.shape)).toEqual([
    'rect',
    'rounded',
    'stadium',
    'diamond',
    'circle',
    'rect',
  ]);
  expect(parsed.nodes[0].label).toBe('One');
  expect(parsed.nodes[5].label).toBe('<b>literal</b>; -->');
  expect(parsed.edges).toHaveLength(5);
});
it('parses edge kinds and both label forms', () => {
  const graph = parseGraph(
    'graph TD; a -->|yes| b; b --- c; c -.-> d; d ==> e; e -- rejected --> a',
  );
  expect(graph.edges.map((e) => [e.kind, e.label])).toEqual([
    ['arrow', 'yes'],
    ['line', undefined],
    ['dotted', undefined],
    ['thick', undefined],
    ['arrow', 'rejected'],
  ]);
});
it('parses nested subgraphs and ignores comments and rendering directives', () => {
  const graph = parseGraph(
    '%% comment\nflowchart TB\nsubgraph outer [Outer group]\nsubgraph inner[Inner]\na["Hi"]:::blue --> b\nend\nend\nclassDef blue fill:red;\nclass a blue\nstyle b color:red\nclick a "https://example.com"\n%% ignored',
  );
  expect(graph.subgraphs).toEqual([
    { id: 'outer', title: 'Outer group', nodes: ['a', 'b'] },
    { id: 'inner', title: 'Inner', parent: 'outer', nodes: ['a', 'b'] },
  ]);
  expect(parseNodes('flowchart TB\na[Hello] --> b')).toEqual({
    a: 'Hello',
    b: 'b',
  });
});
it.each([
  'oops',
  'flowchart XX\na',
  'flowchart TB\na[Unclosed',
  'flowchart TB\na -->',
  'flowchart TB\na -->|bad b',
  'flowchart TB\nsubgraph x\na',
  'flowchart TB\nend',
  'flowchart TB\na & b',
  'flowchart TB\na ??? b',
  'flowchart TB\na[bad}',
])('rejects malformed or unsupported syntax: %s', (source) => {
  expect(() => parseGraph(source)).toThrow();
});
it.each([
  'a[/Parallelogram/]',
  'a[\\Trapezoid/]',
  'a -- yes ==> b',
  'a -- yes .-> b',
])('rejects unsupported shapes and mixed arrows: %s', (body) => {
  expect(() => parseGraph(`flowchart TB\n${body}`)).toThrow();
});
it('preserves quoted path labels and supports labelled dotted and thick edges', () => {
  const parsed = parseGraph(
    'flowchart TB\na["/a/path/"] -. approved .-> b == accepted ==> c',
  );
  expect(parsed.nodes[0].label).toBe('/a/path/');
  expect(parsed.edges.map((e) => e.kind)).toEqual(['dotted', 'thick']);
});
