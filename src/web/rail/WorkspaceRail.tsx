import type { WorkView } from '../../server/api.js';
import { useCallback, useRef, useState } from 'react';
import { SessionMenu, type MenuItem } from './SessionMenu.js';
import type { GraphMeta, SessionWithActivity } from '../../core/types.js';
import { Icon } from '../Icon.js';
import { Avatar } from '../Avatar.js';
import {
  graphAgents,
  progress,
  sessionActivity,
} from '../graph/presentation.js';
import { harnessInfo } from '../graph/parse.js';

type MenuTarget =
  | { graph: GraphMeta; session?: SessionWithActivity }
  | { session: SessionWithActivity };

export const RAIL_MIN = 180;
export const RAIL_MAX = 480;
export const RAIL_DEFAULT = 210;
export function clampRail(width: number) {
  return Math.round(Math.min(RAIL_MAX, Math.max(RAIL_MIN, width)));
}

export function WorkspaceRail({
  graphs,
  sessions,
  archived = [],
  onRestore,
  onDelete,
  onArchive,
  onArchiveGraph,
  onRestoreGraph,
  onDeleteGraph,
  graphId,
  sessionId,
  collapsed,
  onToggle,
  onGraph,
  onSession,
  onNewSession,
  onNewArchitecture,
  width,
  onResize,
  workView,
  onSelectNode,
}: {
  workView?: WorkView;
  onSelectNode?: (node: string) => void;
  graphs: GraphMeta[];
  sessions: SessionWithActivity[];
  archived?: SessionWithActivity[];
  onRestore?: (session: SessionWithActivity) => void;
  onDelete?: (session: SessionWithActivity) => void;
  onArchive?: (session: SessionWithActivity) => void;
  onArchiveGraph?: (graph: GraphMeta) => void;
  onRestoreGraph?: (graph: GraphMeta) => void;
  onDeleteGraph?: (graph: GraphMeta) => void;
  graphId: string | null;
  sessionId: string | null;
  collapsed: boolean;
  onToggle: () => void;
  onGraph: (id: string) => void;
  onSession: (session: SessionWithActivity) => void;
  onNewSession: () => void;
  onNewArchitecture?: () => void;
  width?: number;
  onResize?: (width: number) => void;
}) {
  const dragging = useRef<{ x: number; width: number } | null>(null);
  const [menu, setMenu] = useState<{
    target: MenuTarget;
    x: number;
    y: number;
    invoker: HTMLElement;
  } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  function openMenu(event: React.MouseEvent, target: MenuTarget) {
    event.preventDefault();
    // A keyboard context-menu key reports 0,0: open beside the row instead.
    const row = event.currentTarget as HTMLElement;
    const box = row.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    setMenu({
      target,
      // An archived row is a div: hand focus back to its Restore button.
      invoker: row.matches('button')
        ? row
        : (row.querySelector<HTMLElement>('button') ?? row),
      x: keyboard ? box.left + 24 : event.clientX,
      y: keyboard ? box.bottom : event.clientY,
    });
  }
  function menuItems(target: MenuTarget): MenuItem[] {
    if ('graph' in target) return graphMenu(target.graph, target.session);
    const { session } = target;
    if (session.archivedAt)
      return [
        { label: 'Restore', onSelect: () => onRestore?.(session) },
        { label: 'Delete…', danger: true, onSelect: () => onDelete?.(session) },
      ];
    const live = session.state === 'live';
    return [
      { label: 'Open terminal', onSelect: () => onSession(session) },
      { label: 'Archive', onSelect: () => onArchive?.(session) },
      {
        label: 'Delete…',
        danger: true,
        disabled: live,
        hint: live ? 'Close or archive it first' : undefined,
        onSelect: () => onDelete?.(session),
      },
    ];
  }
  function graphMenu(
    graph: GraphMeta,
    session?: SessionWithActivity,
  ): MenuItem[] {
    if (graph.archivedAt)
      return [
        { label: 'Restore', onSelect: () => onRestoreGraph?.(graph) },
        {
          label: 'Delete…',
          danger: true,
          onSelect: () => onDeleteGraph?.(graph),
        },
      ];
    const live = sessions.some(
      (s) => s.graphId === graph.id && s.state === 'live',
    );
    return [
      { label: 'Open graph', onSelect: () => onGraph(graph.id) },
      ...(session
        ? [{ label: 'Open terminal', onSelect: () => onSession(session) }]
        : []),
      { label: 'Archive', onSelect: () => onArchiveGraph?.(graph) },
      {
        label: 'Delete…',
        danger: true,
        disabled: live,
        hint: live ? 'Close or archive it first' : undefined,
        onSelect: () => onDeleteGraph?.(graph),
      },
    ];
  }
  const architecture = graphs.filter((g) => g.kind === 'architecture');
  const nodes = graphs.flatMap((g) => Object.values(g.nodes));
  const running = nodes.filter((n) => n.status === 'running').length;
  const waiting = nodes.filter(
    (n) => n.owner === 'human' && n.status === 'waiting_human',
  ).length;
  const showWork =
    !!workView && (workView.autonomy.on || workView.work.length > 0);
  const agents = workView?.work.filter((row) => row.result === 'running') ?? [];
  const stuck = agents.filter((row) => row.stuckAt);
  const decisions = `${waiting} ${waiting === 1 ? 'decision needs' : 'decisions need'} you`;
  const agentSummary = `${agents.length} ${agents.length === 1 ? 'agent' : 'agents'} running`;
  const summary = showWork
    ? `${agentSummary}${stuck.length ? ` · ${stuck.length} stuck` : ''} · ${decisions}`
    : `${running} running · ${waiting} ${waiting === 1 ? 'decision needs' : 'decisions need'} you`;
  const work = graphs.filter((g) => g.kind === 'work' && !g.archivedAt);
  const archivedGraphs = graphs.filter(
    (g) => g.kind === 'work' && g.archivedAt,
  );
  const workIds = new Set(work.map((g) => g.id));
  const archivedIds = new Set(archivedGraphs.map((g) => g.id));
  // Sessions on an architecture graph, or a graph that is gone, stay listed.
  const loose = sessions.filter(
    (s) => !workIds.has(s.graphId) && !archivedIds.has(s.graphId),
  );
  // An archived graph carries its sessions; list only the others.
  const archivedLoose = archived.filter((s) => !archivedIds.has(s.graphId));
  const archivedCount = archivedGraphs.length + archivedLoose.length;
  function sessionsOf(id: string) {
    return sessions
      .filter((s) => s.graphId === id)
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }
  function agentBadge(agent: string, role: 'implements' | 'reviews') {
    const { label } = harnessInfo(agent);
    return (
      <span className="rail-agent" title={`${label} ${role}`}>
        <Avatar agent={agent} />
        {role === 'implements' ? 'implements' : 'reviews'}
      </span>
    );
  }
  function graphItem(graph: GraphMeta, session?: SessionWithActivity) {
    const { done, total, percent } = progress(graph);
    const { implementer, reviewer } = graphAgents(graph, session?.harness);
    const status = session ? ` · ${sessionActivity(session)}` : '';
    return (
      <button
        key={graph.id}
        className="rail-graph"
        aria-current={graph.id === graphId ? 'page' : undefined}
        // The folded session stays identifiable as the selected one.
        aria-pressed={session ? session.id === sessionId : undefined}
        aria-label={`${graph.title} · ${done} of ${total} complete${status}`}
        title={`${graph.title}${status}`}
        onClick={() => onGraph(graph.id)}
        // The product overview is not a graph session: no archive or delete.
        onContextMenu={
          graph.kind === 'work'
            ? (event) => openMenu(event, { graph, session })
            : undefined
        }
      >
        <Icon name={graph.kind === 'architecture' ? 'layers' : 'graph'} />
        <span className="rail-copy">
          <strong>{graph.title}</strong>
          {graph.kind === 'work' ? (
            <>
              {(implementer || reviewer) && (
                <small className="rail-agents">
                  {implementer && agentBadge(implementer, 'implements')}
                  {reviewer && agentBadge(reviewer, 'reviews')}
                </small>
              )}
              <small>
                {`${done} of ${total} complete`} <span>{percent}%</span>
              </small>
              <span className="rail-progress" aria-hidden="true">
                <i style={{ width: `${percent}%` }} />
              </span>
              {session && (
                <small className="rail-session-line">
                  <span>{sessionActivity(session)}</span>
                  {session.worktree && (
                    <span title={session.worktree.path}>
                      <Icon name="worktree" size={12} />{' '}
                      {session.worktree.branch}
                    </span>
                  )}
                </small>
              )}
            </>
          ) : (
            <small>
              Product overview <Icon name="link" size={12} />
            </small>
          )}
        </span>
        {session && (
          <i
            className={`live-dot ${session.state}`}
            aria-label={session.state}
          />
        )}
      </button>
    );
  }
  function sessionItem(session: SessionWithActivity) {
    return (
      <button
        key={session.id}
        className="rail-session"
        aria-pressed={session.id === sessionId}
        aria-label={`${session.title} · ${session.harness} · ${sessionActivity(session)}`}
        title={`${session.title} · ${session.harness} · ${sessionActivity(session)}`}
        onClick={() => onSession(session)}
        onContextMenu={(event) => openMenu(event, { session })}
      >
        <Avatar agent={session.harness} />
        <span className="rail-copy">
          <strong>{session.title}</strong>
          <small>
            {session.harness} · {sessionActivity(session)}
          </small>
          {session.worktree && (
            <small title={session.worktree.path}>
              <Icon name="worktree" size={12} /> {session.worktree.branch}
            </small>
          )}
        </span>
        <i className={`live-dot ${session.state}`} aria-label={session.state} />
      </button>
    );
  }
  return (
    <nav
      className={`workspace-rail ${collapsed ? 'collapsed' : ''}`}
      aria-label="Product navigation"
      style={!collapsed && width ? { width } : undefined}
    >
      <div className="rail-heading">
        <span className="rail-copy eyebrow">Workspace</span>
        <button
          className="quiet"
          aria-label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
          aria-expanded={!collapsed}
          onClick={onToggle}
          title={collapsed ? 'Expand navigation' : 'Collapse navigation'}
        >
          <Icon name="rail" />
        </button>
      </div>
      <div className="rail-graphs">
        <h2 className="eyebrow rail-copy">Architecture</h2>
        {architecture.length ? (
          architecture.map((g) => graphItem(g))
        ) : (
          <button
            className="rail-graph"
            title="Create architecture graph in the terminal"
            aria-label="Create architecture graph"
            onClick={onNewArchitecture ?? onNewSession}
          >
            <Icon name="layers" />
            <span className="rail-copy">Create architecture graph</span>
          </button>
        )}
        <section aria-label="Graph sessions">
          <h2 className="eyebrow rail-copy">
            Graph Sessions <span>{work.length + loose.length}</span>
          </h2>
          {work.map((graph) => {
            const [primary, ...more] = sessionsOf(graph.id);
            return (
              <div className="rail-graph-session" key={graph.id}>
                {graphItem(graph, primary)}
                {more.map(sessionItem)}
              </div>
            );
          })}
          {loose.map(sessionItem)}
          <button
            className="rail-action rail-new-session"
            aria-label="New session"
            title="New session: a graph, a worktree and an agent"
            onClick={onNewSession}
          >
            <Icon name="plus" />
            <span className="rail-copy">New session</span>
          </button>
          {archivedCount > 0 && (
            <details className="rail-archived">
              <summary className="eyebrow rail-copy">
                Archived <span>{archivedCount}</span>
              </summary>
              {archivedGraphs.map((graph) => {
                const { done, total } = progress(graph);
                return (
                  <div
                    className="rail-archived-item"
                    key={graph.id}
                    onContextMenu={(event) => openMenu(event, { graph })}
                  >
                    <span className="rail-copy" title={graph.title}>
                      <strong>{graph.title}</strong>
                      <small>{`${done} of ${total} complete`}</small>
                    </span>
                    <button
                      className="quiet"
                      aria-label={`Restore ${graph.title}`}
                      title="Restore: back in Graph Sessions with its sessions"
                      onClick={() => onRestoreGraph?.(graph)}
                    >
                      Restore
                    </button>
                    <button
                      className="quiet danger-text"
                      aria-label={`Delete ${graph.title}`}
                      title="Delete the graph, its sessions and worktrees"
                      onClick={() => onDeleteGraph?.(graph)}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                );
              })}
              {archivedLoose.map((session) => (
                <div
                  className="rail-archived-item"
                  key={session.id}
                  onContextMenu={(event) => openMenu(event, { session })}
                >
                  <span className="rail-copy" title={session.title}>
                    <strong>{session.title}</strong>
                    <small>
                      {session.harness}
                      {session.worktree ? ` · ${session.worktree.branch}` : ''}
                    </small>
                  </span>
                  <button
                    className="quiet"
                    aria-label={`Restore ${session.title}`}
                    title="Restore: back in Graph Sessions with its terminal history"
                    onClick={() => onRestore?.(session)}
                  >
                    Restore
                  </button>
                  <button
                    className="quiet danger-text"
                    aria-label={`Delete ${session.title}`}
                    title="Delete the session and its worktree"
                    onClick={() => onDelete?.(session)}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              ))}
            </details>
          )}
        </section>
      </div>
      {menu && (
        <SessionMenu
          x={menu.x}
          y={menu.y}
          label={`Actions for ${'graph' in menu.target ? menu.target.graph.title : menu.target.session.title}`}
          items={menuItems(menu.target)}
          onClose={closeMenu}
          invoker={menu.invoker}
        />
      )}
      <p
        className={`rail-summary${showWork ? ' rail-work-summary' : ''}`}
        title={summary}
      >
        <Icon name="activity" />
        <span className="rail-copy">
          {showWork ? (
            <>
              {agentSummary}
              {stuck.length > 0 && (
                <>
                  {' '}
                  ·{' '}
                  <button
                    className="rail-stuck"
                    onClick={() => onSelectNode?.(stuck[0].node)}
                  >
                    {stuck.length} stuck
                  </button>
                </>
              )}
              {' · '}
              {decisions}
            </>
          ) : (
            summary
          )}
        </span>
      </p>
      {!collapsed && onResize && (
        <div
          className="rail-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize navigation"
          aria-valuenow={width}
          aria-valuemin={RAIL_MIN}
          aria-valuemax={RAIL_MAX}
          tabIndex={0}
          title="Drag to resize · double-click to reset"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            const rail = e.currentTarget.parentElement!;
            dragging.current = { x: e.clientX, width: rail.offsetWidth };
            // Follow the pointer anywhere on the page until it is released.
            const move = (event: PointerEvent) => {
              if (!dragging.current) return;
              onResize(
                clampRail(
                  dragging.current.width + event.clientX - dragging.current.x,
                ),
              );
            };
            const stop = () => {
              dragging.current = null;
              document.body.classList.remove('resizing-rail');
              window.removeEventListener('pointermove', move);
              window.removeEventListener('pointerup', stop);
              window.removeEventListener('pointercancel', stop);
            };
            document.body.classList.add('resizing-rail');
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', stop);
            window.addEventListener('pointercancel', stop);
          }}
          onDoubleClick={() => onResize(RAIL_DEFAULT)}
          onKeyDown={(e) => {
            const step = e.shiftKey ? 40 : 10;
            const current = width ?? RAIL_DEFAULT;
            if (e.key === 'ArrowLeft') onResize(clampRail(current - step));
            else if (e.key === 'ArrowRight')
              onResize(clampRail(current + step));
            else return;
            e.preventDefault();
          }}
        />
      )}
    </nav>
  );
}
