// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkspaceRail } from '../src/web/rail/WorkspaceRail.js';
import { graphAgents } from '../src/web/graph/presentation.js';
import type {
  GraphMeta,
  NodeState,
  SessionWithActivity,
} from '../src/core/types.js';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const node = (patch: Partial<NodeState>): NodeState => ({
  owner: 'agent',
  status: 'pending',
  updatedAt: '2026-11-09T00:00:00Z',
  ...patch,
});
const graph: GraphMeta = {
  id: 'triage',
  title: 'Issue triage',
  description: '',
  kind: 'work',
  updatedAt: '2026-11-09T00:00:00Z',
  nodes: {
    plan: node({ agent: 'codex:gpt', role: 'implement', status: 'done' }),
    build: node({ agent: 'codex:gpt' }),
    check: node({ agent: 'claude', role: 'review' }),
    gate: node({ owner: 'human', status: 'waiting_human' }),
  },
};
const session = (patch: Partial<SessionWithActivity>): SessionWithActivity => ({
  id: 's1',
  graphId: 'triage',
  title: 'Triage session',
  harness: 'claude',
  createdAt: '2026-11-09T00:00:00Z',
  lastActiveAt: '2026-11-09T10:00:00Z',
  state: 'exited',
  activity: null,
  worktree: {
    repo: 'r',
    path: '/tmp/wt',
    branch: 'triage/today',
    base: 'main',
  },
  ...patch,
});

it('names the implementer and reviewer from the graph steps', () => {
  expect(graphAgents(graph)).toEqual({
    implementer: 'codex:gpt',
    reviewer: 'claude',
  });
  const empty = { ...graph, nodes: {} };
  expect(graphAgents(empty, 'opencode')).toEqual({
    implementer: 'opencode',
    reviewer: undefined,
  });
  // A plain shell is not an agent.
  expect(graphAgents(empty, 'shell').implementer).toBeUndefined();
});

it('lists each graph once with its progress, agents and session', () => {
  const onGraph = vi.fn();
  const onSession = vi.fn();
  const latest = session({});
  const older = session({
    id: 's0',
    title: 'Earlier run',
    lastActiveAt: '2026-11-08T10:00:00Z',
  });
  const loose = session({ id: 's9', graphId: 'overview', title: 'Arch' });
  act(() =>
    root.render(
      createElement(WorkspaceRail, {
        graphs: [graph],
        sessions: [older, latest, loose],
        graphId: null,
        sessionId: 's1',
        collapsed: false,
        onToggle: vi.fn(),
        onGraph,
        onSession,
        onNewSession: vi.fn(),
      }),
    ),
  );
  const headings = [...host.querySelectorAll('h2')].map((h) => h.textContent);
  expect(headings).toContain('Graph Sessions 2');
  expect(headings.some((h) => /^(Graphs|Sessions)\b/.test(h ?? ''))).toBe(
    false,
  );
  const row = host.querySelector<HTMLButtonElement>(
    '.rail-graph-session > .rail-graph',
  )!;
  expect(row.textContent).toContain('Issue triage');
  // The folded session is the selected one.
  expect(row.getAttribute('aria-pressed')).toBe('true');
  expect(row.textContent).toContain('1 of 4 complete');
  expect(row.textContent).toContain('triage/today');
  expect(
    [...row.querySelectorAll('.rail-agent')].map((a) =>
      a.getAttribute('title'),
    ),
  ).toEqual(['codex · gpt implements', 'claude reviews']);
  // The older session on the same graph sits under it; others stay listed.
  const nested = host.querySelectorAll('.rail-graph-session > .rail-session');
  expect([...nested].map((n) => n.textContent)).toEqual([
    expect.stringContaining('Earlier run'),
  ]);
  expect(host.textContent).toContain('Arch');
  act(() => row.click());
  expect(onGraph).toHaveBeenCalledWith('triage');
  act(() => {
    row.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 20,
        clientY: 20,
      }),
    );
  });
  const items = () => [
    ...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]'),
  ];
  expect(items().map((b) => b.firstChild?.textContent)).toEqual([
    'Open graph',
    'Open terminal',
    'Archive',
    'Delete…',
  ]);
  act(() => items()[1].click());
  expect(onSession).toHaveBeenCalledWith(latest);
});

it('archives and deletes the whole graph session, and lists archived graphs', () => {
  const onArchiveGraph = vi.fn();
  const onDeleteGraph = vi.fn();
  const onRestoreGraph = vi.fn();
  const bare = { ...graph, id: 'bare', title: 'No session yet' };
  const old = { ...graph, id: 'old', title: 'Old triage', archivedAt: 'x' };
  const archivedOnOld = session({ id: 's5', graphId: 'old', archivedAt: 'x' });
  const live = session({ state: 'live' });
  act(() =>
    root.render(
      createElement(WorkspaceRail, {
        graphs: [graph, bare, old],
        sessions: [live],
        archived: [archivedOnOld],
        onArchiveGraph,
        onDeleteGraph,
        onRestoreGraph,
        graphId: null,
        sessionId: null,
        collapsed: false,
        onToggle: vi.fn(),
        onGraph: vi.fn(),
        onSession: vi.fn(),
        onNewSession: vi.fn(),
      }),
    ),
  );
  const rightClick = (row: Element) =>
    act(() => {
      row.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      );
    });
  const items = () => [
    ...document.querySelectorAll<HTMLButtonElement>('[role=menuitem]'),
  ];
  const rows = host.querySelectorAll('.rail-graph-session > .rail-graph');
  expect([...rows].map((r) => r.querySelector('strong')?.textContent)).toEqual([
    'Issue triage',
    'No session yet',
  ]);
  // A running terminal must end before its graph session can go.
  rightClick(rows[0]);
  expect(items()[3].disabled).toBe(true);
  act(() => items()[2].click());
  expect(onArchiveGraph).toHaveBeenCalledWith(graph);
  // A graph without a session still has its menu.
  rightClick(rows[1]);
  expect(items().map((b) => b.firstChild?.textContent)).toEqual([
    'Open graph',
    'Archive',
    'Delete…',
  ]);
  act(() => items()[2].click());
  expect(onDeleteGraph).toHaveBeenCalledWith(bare);
  // The archived graph carries its session: one entry, not two.
  const archivedRows = host.querySelectorAll('.rail-archived-item');
  expect(archivedRows).toHaveLength(1);
  expect(archivedRows[0].textContent).toContain('Old triage');
  act(() =>
    host
      .querySelector<HTMLButtonElement>('[aria-label="Restore Old triage"]')!
      .click(),
  );
  expect(onRestoreGraph).toHaveBeenCalledWith(old);
  // The architecture overview has no archive or delete menu.
  act(() =>
    root.render(
      createElement(WorkspaceRail, {
        graphs: [{ ...graph, id: 'overview', kind: 'architecture' }],
        sessions: [],
        graphId: null,
        sessionId: null,
        collapsed: false,
        onToggle: vi.fn(),
        onGraph: vi.fn(),
        onSession: vi.fn(),
        onNewSession: vi.fn(),
      }),
    ),
  );
  rightClick(host.querySelector('.rail-graph')!);
  expect(items()).toHaveLength(0);
});
