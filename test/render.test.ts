import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { Graph, TerminalSession } from '../src/core/types.js';
import { GraphView } from '../src/web/graph/GraphView.js';
import { Legend } from '../src/web/graph/Legend.js';
import { parseGraph } from '../src/core/mermaid.js';
import { layoutGraph } from '../src/web/graph/layout.js';
const mermaid =
  'flowchart LR\na["<img src=x onerror=alert(1)>"] --> gate{Approve?}\ngate -->|rejected| a';
const graph: Graph = {
  phases: [],
  id: 'work',
  title: 'Work',
  description: '',
  kind: 'work',
  mermaid,
  labels: { a: '<img src=x onerror=alert(1)>', gate: 'Approve?' },
  updatedAt: '2026-11-03',
  nodes: {
    a: {
      owner: 'agent',
      agent: 'codex',
      role: 'review',
      status: 'done',
      updatedAt: '2026-11-03',
    },
    gate: { owner: 'human', status: 'waiting_human', updatedAt: '2026-11-03' },
  },
  events: [
    {
      ts: '1',
      type: 'mark',
      session: 'session-12345678-abcd-4321-9876-123456789abc',
      node: 'a',
      by: 'mg',
    },
    {
      ts: '2',
      type: 'gate_open',
      session: 'session-12345678-abcd-4321-9876-123456789abc',
      node: 'gate',
      status: 'waiting_human',
      by: 'mg',
      note: 'Please review',
    },
  ],
};
const sessions = [
  {
    id: 'session-12345678-abcd-4321-9876-123456789abc',
    graphId: 'work',
    harness: 'codex',
    state: 'live',
    title: 'Work',
  },
] as TerminalSession[];
afterEach(() => vi.unstubAllGlobals());
it('renders safe interactive SVG, gates, hot edges, live session markers and graph-specific legend', () => {
  const layout = layoutGraph(parseGraph(mermaid));
  const svg = renderToStaticMarkup(
    createElement(GraphView, {
      graph,
      layout,
      selected: 'gate',
      onSelect: () => {},
      sessions,
    }),
  );
  expect(svg).not.toContain('<img');
  expect(svg).toContain('&lt;img');
  expect(svg).toContain('role="button"');
  expect(svg).toContain('status-waiting_human');
  expect(svg).toContain('class="node-shape"');
  expect(svg).toContain('graph-edge hot');
  expect(svg).toContain('agent-marker harness-codex');
  const legend = renderToStaticMarkup(
    createElement(Legend, { graph, sessions }),
  );
  expect(legend).toContain('reviews 1');
  expect(legend).toContain('1 gates');
  expect(legend).not.toContain('claude');
});
it('preserves inspector history and Approve/Reject controls', async () => {
  vi.stubGlobal('window', { location: { href: 'http://localhost/' } });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  const { Inspector } = await import('../src/web/Inspector.js');
  const html = renderToStaticMarkup(
    createElement(Inspector, {
      graph,
      selected: 'gate',
      onOpen: () => {},
      onDecide: async () => {},
    }),
  );
  expect(html).toContain('Approve');
  expect(html).toContain('Reject');
  expect(html).toContain('History');
  expect(html).toContain('Please review');
  expect(html).toContain('gate open');
  expect(html).toContain(
    'title="session-12345678-abcd-4321-9876-123456789abc">12345678</span>',
  );
});

it('starts the legend collapsed for a narrow canvas and expanded when there is room', () => {
  const narrow = renderToStaticMarkup(
    createElement(Legend, { graph, sessions, canvasWidth: 460 }),
  );
  const wide = renderToStaticMarkup(
    createElement(Legend, { graph, sessions, canvasWidth: 1000 }),
  );
  expect(narrow).not.toMatch(/<details[^>]* open=""/);
  expect(narrow).toContain('Legend</summary>');
  expect(wide).toMatch(/<details[^>]* open=""/);
  expect(wide).toContain('Skipped');
});
it.each(['work', 'architecture'] as const)(
  'shows the %s kind with the graph id only in a tooltip',
  async (kind) => {
    const { GraphHeading } = await import('../src/web/graph/GraphHeading.js');
    const html = renderToStaticMarkup(
      createElement(GraphHeading, {
        graph: { ...graph, kind, id: 'raw-graph-id' },
        sessions: [],
      }),
    );
    expect(html).toContain('title="raw-graph-id"');
    expect(html).not.toContain('>raw-graph-id');
    expect(html).toContain(kind === 'work' ? 'WORK GRAPH' : 'ARCHITECTURE');
  },
);
