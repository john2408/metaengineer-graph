import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { Graph, SessionWithActivity } from '../src/core/types.js';
import { WorkspaceRail } from '../src/web/rail/WorkspaceRail.js';

afterEach(() => vi.unstubAllGlobals());
const ts = '2026-11-03T12:00:00Z';
const graph: Graph = {
  id: 'shop',
  title: 'Bicycle shop',
  description: 'A storefront',
  kind: 'work',
  updatedAt: ts,
  mermaid:
    'flowchart TB\nreview[Review] --> gate{Ship?}\nreview --> gate\nother[Other]\ngate2{Release?}',
  labels: {
    review: 'Review',
    gate: 'Ship?',
    other: 'Other',
    gate2: 'Release?',
  },
  phases: [],
  events: [],
  nodes: {
    review: {
      owner: 'agent',
      agent: 'codex',
      status: 'done',
      updatedAt: ts,
      evidence: [
        {
          ts,
          summary: 'Tests passed',
          ok: true,
          session: 'session-12345678',
          link: 'https://example.com/check',
        },
      ],
    },
    gate: {
      owner: 'human',
      status: 'waiting_human',
      updatedAt: ts,
      evidence: [
        { ts, summary: 'Review the diff', link: '/tmp/change.diff' },
        { ts, summary: 'Unsafe link', link: 'javascript:alert(1)', ok: false },
      ],
    },
    other: {
      owner: 'agent',
      status: 'running',
      updatedAt: ts,
      evidence: [{ ts, summary: 'Unrelated evidence' }],
    },
    gate2: { owner: 'human', status: 'waiting_human', updatedAt: ts },
  },
};
const sessions: SessionWithActivity[] = [
  {
    id: 'session-12345678',
    graphId: 'shop',
    title: 'Build storefront',
    harness: 'claude',
    state: 'live',
    createdAt: ts,
    lastActiveAt: ts,
    activity: { ts, node: 'other', type: 'mark', status: 'running', by: 'mg' },
  },
  {
    id: 'session-87654321',
    graphId: 'shop',
    title: 'Review storefront',
    harness: 'codex',
    state: 'live',
    createdAt: ts,
    lastActiveAt: ts,
    activity: { ts, node: 'review', type: 'mark', status: 'done', by: 'mg' },
  },
  {
    id: 'session-exited',
    graphId: 'shop',
    title: 'Old terminal',
    harness: 'shell',
    state: 'exited',
    createdAt: ts,
    lastActiveAt: ts,
    activity: { ts, node: 'other', type: 'mark', status: 'running', by: 'mg' },
  },
];
function rail(collapsed = false) {
  return renderToStaticMarkup(
    createElement(WorkspaceRail, {
      graphs: [graph],
      sessions,
      graphId: 'shop',
      sessionId: sessions[0].id,
      collapsed,
      onToggle: () => {},
      onGraph: () => {},
      onSession: () => {},
      onNewSession: () => {},
    }),
  );
}
it('renders graph progress, actual session activity and product summary in the rail', () => {
  const html = rail();
  expect(html).toContain('1 of 4 complete');
  expect(html).toContain('Working · other');
  expect(html).toContain('Idle');
  expect(html).toContain('Exited');
  expect(html).toContain('1 running · 2 decisions need you');
  expect(html).toContain('Create architecture graph');
  expect(html).toContain('aria-current="page"');
});
it('keeps collapsed rail navigation named and selected sessions identifiable', () => {
  const html = rail(true);
  expect(html).toContain('aria-label="Bicycle shop');
  // The latest session merges into its graph's row; others nest under it.
  expect(html).toContain('aria-current="page"');
  expect(html).toContain('aria-label="Review storefront');
  expect(html).toContain('Expand navigation');
});
it('renders every waiting gate even when another step is selected', async () => {
  vi.stubGlobal('window', { location: { href: 'http://localhost/' } });
  vi.stubGlobal('sessionStorage', { getItem: () => null });
  const { Inspector } = await import('../src/web/Inspector.js');
  const html = renderToStaticMarkup(
    createElement(Inspector, {
      graph,
      selected: 'other',
      sessions,
      onOpen: () => {},
      onDecide: async () => {},
    }),
  );
  expect(html.match(/Needs you/g)).toHaveLength(2);
  expect(html).toContain('Ship?');
  expect(html).toContain('Release?');
});
it('shows gate and direct input evidence once before decisions, with safe links and attribution', async () => {
  const { NeedsYou } = await import('../src/web/inspector/NeedsYou.js');
  const html = renderToStaticMarkup(
    createElement(NeedsYou, {
      graph,
      nodeId: 'gate',
      sessions,
      onDecide: async () => {},
    }),
  );
  expect(html.match(/Tests passed/g)).toHaveLength(1);
  expect(html).toContain('Review the diff');
  expect(html).not.toContain('Unrelated evidence');
  expect(html).toContain('href="https://example.com/check"');
  expect(html).not.toContain('href="javascript:');
  expect(html).toContain('/tmp/change.diff');
  expect(html).toContain('12345678');
  expect(html).toContain('dateTime="2026-11-03T12:00:00Z"');
  expect(html.indexOf('Tests passed')).toBeLessThan(html.indexOf('> Approve'));
  expect(html).toContain('Passed');
  expect(html).toContain('Failed');
});
it('groups all direct inputs once and excludes nodes without an incoming edge', async () => {
  const { NeedsYou } = await import('../src/web/inspector/NeedsYou.js');
  const inputs: Graph = {
    ...graph,
    mermaid: graph.mermaid + '\nsecond[Second review] --> gate',
    labels: { ...graph.labels, second: 'Second review' },
    nodes: {
      ...graph.nodes,
      second: {
        owner: 'agent',
        status: 'failed',
        updatedAt: ts,
        evidence: [
          {
            ts,
            summary: 'Accessibility failed',
            ok: false,
            link: 'https://example.com/accessibility',
            session: sessions[1].id,
          },
        ],
      },
    },
  };
  const html = renderToStaticMarkup(
    createElement(NeedsYou, {
      graph: inputs,
      nodeId: 'gate',
      sessions,
      onDecide: async () => {},
    }),
  );
  const groups = [
    ...html.matchAll(
      /<section class="gate-evidence-group">([\s\S]*?)<\/section>/g,
    ),
  ].map((match) => match[1]);
  expect(groups).toHaveLength(3);
  expect(groups[0]).not.toContain('<h4>Ship?</h4>');
  expect(groups[0]).toContain('Review the diff');
  expect(groups[1]).toContain('<h4>Review</h4>');
  expect(groups[1]).toContain('Tests passed');
  expect(groups[1]).toContain('✓');
  expect(groups[1]).toContain('claude');
  expect(groups[2]).toContain('<h4>Second review</h4>');
  expect(groups[2]).toContain('Accessibility failed');
  expect(groups[2]).toContain('✗');
  expect(groups[2]).toContain('href="https://example.com/accessibility"');
  expect(groups[2]).toContain('codex');
  expect(groups[2]).toContain('87654321');
  expect(groups[2]).toContain('dateTime="2026-11-03T12:00:00Z"');
  expect(html.match(/Tests passed/g)).toHaveLength(1);
  expect(html).not.toContain('Unrelated evidence');
});
it('explains missing evidence without hiding gate decisions', async () => {
  const { NeedsYou } = await import('../src/web/inspector/NeedsYou.js');
  const html = renderToStaticMarkup(
    createElement(NeedsYou, {
      graph,
      nodeId: 'gate2',
      onDecide: async () => {},
    }),
  );
  expect(html).toContain('No evidence attached');
  expect(html).toContain('Approve');
  expect(html).toContain('Reject');
});
it('renders step descriptions and the terminal assigned by recorded activity', async () => {
  const { Inspector } = await import('../src/web/Inspector.js');
  const described: Graph = {
    ...graph,
    nodes: {
      ...graph.nodes,
      review: {
        ...graph.nodes.review,
        description: 'Check keyboard navigation before release.',
      },
    },
    events: [
      {
        ts,
        node: 'review',
        type: 'mark',
        status: 'done',
        session: sessions[1].id,
        by: 'mg',
      },
    ],
  };
  const html = renderToStaticMarkup(
    createElement(Inspector, {
      graph: described,
      selected: 'review',
      sessions,
      onOpen: () => {},
      onDecide: async () => {},
      onTerminal: () => {},
    }),
  );
  expect(html).toContain('Check keyboard navigation before release.');
  expect(html).toContain('View live terminal');
  expect(html).toContain('87654321');
});
it('renders ordered phases, live working annotations and status chips from graph data', async () => {
  const { GraphView } = await import('../src/web/graph/GraphView.js');
  const { parseGraph } = await import('../src/core/mermaid.js');
  const { layoutGraph } = await import('../src/web/graph/layout.js');
  const mermaid =
    'flowchart TB\nsubgraph define [Define]\nreview[Review]\nend\nsubgraph build [Build]\nother[Other]\nend\nreview --> other';
  const example = {
    ...graph,
    mermaid,
    phases: parseGraph(mermaid).subgraphs,
    events: [{ ...sessions[0].activity!, session: sessions[0].id }],
  };
  const html = renderToStaticMarkup(
    createElement(GraphView, {
      graph: example,
      layout: layoutGraph(parseGraph(mermaid)),
      sessions,
      selected: null,
      onSelect: () => {},
    }),
  );
  expect(html).toContain('01 / DEFINE');
  expect(html).toContain('02 / BUILD');
  expect(html).toContain('claude is working here');
  expect(html).toContain('● Running');
  expect(html).toContain('✓ Done');
});
it('offers a general terminal action when the recorded session is no longer visible', async () => {
  const { Inspector } = await import('../src/web/Inspector.js');
  const remembered = {
    ...graph,
    events: [
      {
        ts,
        node: 'review',
        type: 'mark' as const,
        session: 'closed-session',
        by: 'mg' as const,
      },
    ],
  };
  const html = renderToStaticMarkup(
    createElement(Inspector, {
      graph: remembered,
      selected: 'review',
      sessions,
      onOpen: () => {},
      onDecide: async () => {},
      onTerminal: () => {},
    }),
  );
  expect(html).toContain('Open terminal');
  expect(html).not.toContain('View saved terminal');
  expect(html).not.toContain('View live terminal');
});

function inspector(graphValue: Graph, selected: string) {
  return import('../src/web/Inspector.js').then(({ Inspector }) =>
    renderToStaticMarkup(
      createElement(Inspector, {
        graph: graphValue,
        selected,
        sessions,
        onOpen: () => {},
        onDecide: async () => {},
        onTerminal: () => {},
      }),
    ),
  );
}
it('puts the selected human gate decision first without agent assignment or duplicate evidence', async () => {
  const html = await inspector(graph, 'gate');
  expect(html).toMatch(
    /class="status-line"[\s\S]*?<\/time><\/div><form class="info-card needs-you"/,
  );
  expect(html).not.toContain('Assignment');
  expect(html).not.toContain('Unassigned');
  expect(html).not.toContain('terminal');
  expect(html).not.toContain('session-chip');
  expect(html).not.toContain('<h3>Evidence</h3>');
  expect(html.match(/Review the diff/g)).toHaveLength(1);
  expect(html.match(/Tests passed/g)).toHaveLength(1);
  expect(html).not.toContain('<h4>Ship?</h4>'); // the gate title is not repeated
  expect(html).toContain('<h4>Review</h4>');
  expect(html).not.toContain('Unrelated evidence');
});
it.each(['approved', 'rejected'] as const)(
  'shows a %s decision first instead of a selected gate prompt',
  async (decision) => {
    const decided: Graph = {
      ...graph,
      nodes: {
        ...graph.nodes,
        gate: {
          ...graph.nodes.gate,
          status: decision === 'approved' ? 'done' : 'failed',
          decision: { decision, comment: 'Checked the release', decidedAt: ts },
        },
      },
    };
    const html = await inspector(decided, 'gate');
    expect(html).toMatch(
      /class="status-line"[\s\S]*?<\/time><\/div><section class="info-card"><h3>Human decision/,
    );
    expect(html).toContain('Human decision · ' + decision);
    expect(html).toContain('Checked the release');
    expect(html).toContain('dateTime="' + ts + '"');
    expect(html).not.toContain('Decision: Ship?');
    expect(html).not.toContain('Assignment');
  },
);
it('keeps assignment, evidence and history on agent steps', async () => {
  const html = await inspector(graph, 'review');
  expect(html).toContain('Assignment');
  expect(html).toContain('<h3>Evidence</h3>');
  expect(html).toContain('History');
});
it('shows only this round of a looping gate; earlier rounds fold away', async () => {
  const { NeedsYou } = await import('../src/web/inspector/NeedsYou.js');
  const at = (minute: number) =>
    `2026-11-09T10:${String(minute).padStart(2, '0')}:00.000Z`;
  const looping = {
    ...graph,
    events: [
      {
        ts: at(10),
        node: 'gate',
        type: 'decision' as const,
        by: 'ui' as const,
      },
    ],
    nodes: {
      ...graph.nodes,
      review: {
        ...graph.nodes.review,
        evidence: [
          { ts: at(5), summary: 'Read email 1' },
          { ts: at(15), summary: 'Read email 2' },
        ],
      },
      gate: {
        ...graph.nodes.gate,
        evidence: [
          { ts: at(5), summary: 'Card for email 1' },
          { ts: at(15), summary: 'Card for email 2' },
        ],
      },
    },
  };
  const html = renderToStaticMarkup(
    createElement(NeedsYou, {
      graph: looping,
      nodeId: 'gate',
      sessions,
      onDecide: async () => {},
    }),
  );
  const [current, earlier] = html.split('Earlier rounds');
  expect(current).toContain('Card for email 2');
  expect(current).toContain('Read email 2');
  expect(current).not.toContain('email 1');
  expect(earlier).toContain('Card for email 1');
  expect(earlier).toContain('Read email 1');
});
