import { expect, it } from 'vitest';
import type { TerminalSession } from '../src/core/types.js';
import { resolveSelection, graphSession } from '../src/web/sessionSelection.js';
const sessions = [
  { id: 'old', graphId: 'a', lastActiveAt: '1' },
  { id: 'closed', graphId: 'a', lastActiveAt: '3' },
  { id: 'b-session', graphId: 'b', lastActiveAt: '2' },
] as TerminalSession[];
it('pins the initial graph selection so shared current changes cannot detach its terminal', () => {
  const graphs = [{ id: 'a' }, { id: 'b' }];
  const initial = resolveSelection(graphs, 'a', null, null, sessions, []);
  const refreshed = resolveSelection(
    graphs,
    'b',
    initial.graphId,
    initial.sessionId,
    sessions,
    [],
  );
  expect(refreshed).toEqual(initial);
});
it('selects the most recent visible session and ignores closed tabs on reload or graph switch', () => {
  expect(graphSession(sessions, 'a', ['closed'])?.id).toBe('old');
  expect(
    resolveSelection([{ id: 'a' }], 'a', 'a', 'closed', sessions, ['closed']),
  ).toEqual({ graphId: 'a', sessionId: 'old' });
  expect(
    resolveSelection([{ id: 'a' }], 'a', 'a', 'b-session', sessions, [])
      .sessionId,
  ).toBe('closed');
});

it('never selects an archived session, on refresh or when switching graphs', () => {
  const at = (id: string, lastActiveAt: string, archivedAt?: string) =>
    ({
      id,
      graphId: 'a',
      title: id,
      harness: 'shell',
      state: 'exited',
      createdAt: '',
      lastActiveAt,
      ...(archivedAt ? { archivedAt } : {}),
    }) as TerminalSession;
  const list = [at('old', '1'), at('newest', '2', '3')];
  expect(
    resolveSelection([{ id: 'a' }], 'a', null, 'newest', list, []).sessionId,
  ).toBe('old');
  expect(graphSession(list, 'a', [])?.id).toBe('old');
});
