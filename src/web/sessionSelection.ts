import type { TerminalSession } from '../core/types.js';
export function closedSessions(product: string): string[] {
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(`mg-closed:${product}`) || '[]',
    );
    return Array.isArray(value)
      ? value.filter((id): id is string => typeof id === 'string')
      : [];
  } catch {
    return [];
  }
}
export function graphSession(
  sessions: TerminalSession[],
  graphId: string | null,
  closed: string[],
) {
  return (
    sessions
      .filter(
        (s) => s.graphId === graphId && !closed.includes(s.id) && !s.archivedAt,
      )
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt))[0] ?? null
  );
}
export function resolveSelection(
  graphs: { id: string }[],
  current: string | null,
  requested: string | null,
  activeId: string | null,
  sessions: TerminalSession[],
  closed: string[],
) {
  const graphId =
    requested && graphs.some((g) => g.id === requested) ? requested : current;
  const active = sessions.find(
    (s) =>
      s.id === activeId &&
      s.graphId === graphId &&
      !closed.includes(s.id) &&
      !s.archivedAt,
  );
  return {
    graphId,
    sessionId:
      active?.id ?? graphSession(sessions, graphId, closed)?.id ?? null,
  };
}
