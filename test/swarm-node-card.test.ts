// @vitest-environment jsdom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Graph, NodeState } from '../src/core/types.js';
import { GraphView } from '../src/web/graph/GraphView.js';
import { harnessInfo } from '../src/web/graph/parse.js';
import { parseGraph } from '../src/core/mermaid.js';
import { layoutGraph } from '../src/web/graph/layout.js';

const mermaid =
  'flowchart LR\nitems[Work items] --> agy[Second look] --> own[Own tool]';
const swarm = (harnesses: string[]) => ({
  items: 'file:items.json',
  harnesses,
  max: 3,
  branchPrefix: 'swarm/',
});
function graph(nodes: Record<string, Partial<NodeState>>): Graph {
  const base = {
    owner: 'agent' as const,
    status: 'pending' as const,
    updatedAt: '1',
  };
  return {
    phases: [],
    id: 'work',
    title: 'Work',
    description: '',
    kind: 'work',
    mermaid,
    labels: { items: 'Work items', agy: 'Second look', own: 'Own tool' },
    updatedAt: '1',
    nodes: Object.fromEntries(
      Object.entries(nodes).map(([id, n]) => [id, { ...base, ...n }]),
    ),
    events: [],
  };
}
function render(g: Graph, workers?: Map<string, number>) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    createElement(GraphView, {
      graph: g,
      layout: layoutGraph(parseGraph(mermaid)),
      selected: null,
      onSelect() {},
      sessions: [],
      workers,
    }),
  );
  const card = (id: string) =>
    host.querySelector<SVGGElement>(
      `g.graph-node[aria-label^="${g.labels[id]}"]`,
    )!;
  return {
    card,
    status: (id: string) =>
      card(id).querySelector('.node-status text')!.textContent,
    owner: (id: string) => card(id).querySelector('.node-owner')!.textContent,
    avatar: (id: string) =>
      card(id).querySelector('.node-avatar text')!.textContent,
  };
}
it('shows a pending swarm node as running with its worker count, and its harness instead of unassigned', () => {
  const g = graph({
    items: { swarm: swarm(['fake']) },
    agy: { agent: 'antigravity', role: 'review' },
    own: { agent: 'my-tool' },
  });
  const idle = render(g);
  expect(idle.status('items')).toBe('○ Pending');
  expect(idle.owner('items')).toBe('Fake (demo)');
  expect(idle.avatar('items')).toBe('F');
  const busy = render(g, new Map([['items', 3]]));
  expect(busy.status('items')).toBe('● 3 running');
  expect(busy.card('items').getAttribute('class')).toContain('status-running');
  expect(busy.card('items').getAttribute('aria-label')).toBe(
    'Work items, running, 3 workers running',
  );
  // Other nodes are untouched by another node's workers.
  expect(busy.status('own')).toBe('○ Pending');
  expect(busy.avatar('agy')).toBe('R');
  expect(busy.owner('agy')).toBe('antigravity');
  expect(busy.avatar('own')).toBe('M');
  expect(busy.owner('own')).toBe('my-tool');
});
it('keeps a node decided or done as stored while workers still report', () => {
  const g = graph({
    items: { swarm: swarm(['codex', 'fake']), status: 'done' },
    agy: {},
    own: {},
  });
  const view = render(g, new Map([['items', 1]]));
  expect(view.card('items').getAttribute('class')).toContain('status-done');
  expect(view.status('items')).toBe('✓ Done');
  expect(view.card('items').getAttribute('aria-label')).toBe(
    'Work items, done',
  );
  expect(view.owner('items')).toBe('swarm · codex, fake');
  expect(view.avatar('items')).toBe('X');
});
it('labels every built-in harness and custom ids without a question mark', () => {
  expect(harnessInfo('antigravity')).toEqual({
    harness: 'other',
    initial: 'A',
    label: 'antigravity',
  });
  expect(harnessInfo('fake')).toMatchObject({
    initial: 'F',
    label: 'Fake (demo)',
  });
  expect(harnessInfo('aider:gpt-x')).toEqual({
    harness: 'other',
    initial: 'A',
    label: 'aider · gpt-x',
  });
  expect(harnessInfo('codex')).toEqual({
    harness: 'codex',
    initial: 'X',
    label: 'codex',
  });
  expect(harnessInfo('')).toEqual({
    harness: 'other',
    initial: '?',
    label: 'unassigned',
  });
  expect(harnessInfo('constructor').label).toBe('constructor');
});
