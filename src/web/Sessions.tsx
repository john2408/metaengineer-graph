import { useState } from 'react';
import type { Graph, GraphMeta, TerminalSession } from '../core/types.js';
import type { Theme } from './theme.js';
import { errorText, request } from './api.js';
import { closedSessions } from './sessionSelection.js';
import { Icon } from './Icon.js';
import { Terminal } from './Terminal.js';
import { TerminalNeedsYou } from './TerminalNeedsYou.js';
import type { GraphDecide } from './inspector/NeedsYou.js';
export function Sessions({
  productId,
  sessions,
  graphs,
  activeId,
  onSelect,
  onRefresh,
  onNew,
  socket,
  visible,
  theme,
  graph,
  onDecide,
  onArchive,
  onDelete,
}: {
  productId: string;
  sessions: TerminalSession[];
  graphs: GraphMeta[];
  activeId: string | null;
  onSelect: (session: TerminalSession) => void;
  onRefresh: () => void;
  onNew: () => void;
  socket: WebSocket | null;
  visible: boolean;
  theme: Theme;
  graph: Graph | null;
  onDecide: GraphDecide;
  onArchive?: (session: TerminalSession) => void;
  onDelete?: (session: TerminalSession) => void;
}) {
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<TerminalSession | null>(null);
  const [force, setForce] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const [removeBusy, setRemoveBusy] = useState(false);
  function chooseRemoval(session: TerminalSession) {
    setRemoving(session);
    setForce(false);
    setRemoveError('');
  }
  async function removeWorktree() {
    if (!removing || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError('');
    try {
      await request(
        `/products/${productId}/sessions/${removing.id}/remove-worktree`,
        { force },
      );
      setRemoving(null);
      onRefresh();
    } catch (error) {
      setRemoveError(errorText(error));
    } finally {
      setRemoveBusy(false);
    }
  }
  const [closed, setClosed] = useState<string[]>(() =>
    closedSessions(productId),
  );
  const active = sessions.find(
    (s) => s.id === activeId && !closed.includes(s.id) && !s.archivedAt,
  );
  async function close(session: TerminalSession) {
    if (
      session.state === 'live' &&
      !confirm(`Close “${session.title}”? This ends its running terminal.`)
    )
      return;
    try {
      await request(`/products/${productId}/sessions/${session.id}/close`, {});
      const hidden = [...closed, session.id];
      setClosed(hidden);
      try {
        sessionStorage.setItem(
          `mg-closed:${productId}`,
          JSON.stringify(hidden),
        );
      } catch {
        /* Storage is optional. */
      }
      if (activeId === session.id) {
        const next = sessions.find((s) => !hidden.includes(s.id));
        if (next) onSelect(next);
      }
      onRefresh();
    } catch (error) {
      setError(errorText(error));
    }
  }
  async function sendPrompt(session: TerminalSession) {
    try {
      await request<TerminalSession>(
        `/products/${productId}/sessions/${session.id}/prompt`,
        {},
      );
      onRefresh();
    } catch (error) {
      setError(errorText(error));
    }
  }
  async function reopen(session: TerminalSession) {
    try {
      const next = await request<TerminalSession>(
        `/products/${productId}/sessions/${session.id}/reopen`,
        {},
      );
      onSelect(next);
      onRefresh();
    } catch (error) {
      setError(errorText(error));
    }
  }
  return (
    <div className="terminal-pane">
      <div
        className="session-tabs"
        role="tablist"
        aria-label="Terminal sessions"
      >
        {sessions
          .filter((s) => !closed.includes(s.id) && !s.archivedAt)
          .map((session) => (
            <div className="session-tab" key={session.id}>
              <button
                role="tab"
                aria-selected={session.id === activeId}
                onClick={() => onSelect(session)}
              >
                {session.title ||
                  graphs.find((g) => g.id === session.graphId)?.title}{' '}
                · {session.harness}
                {session.state === 'exited' ? ' · exited' : ''}
                {session.worktree && (
                  <span
                    className="worktree-badge"
                    title={session.worktree.path}
                  >
                    <Icon name="worktree" size={12} /> {session.worktree.branch}
                  </span>
                )}
              </button>
              {session.state === 'exited' && session.worktree && (
                <button
                  aria-label={`Remove worktree for ${session.title}`}
                  onClick={() => chooseRemoval(session)}
                >
                  <Icon name="worktree" size={14} />
                </button>
              )}
              <button
                aria-label={`Close ${session.title}`}
                onClick={() => void close(session)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          ))}
        <button className="session-new" onClick={onNew}>
          <Icon name="plus" size={14} /> New session
        </button>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {active ? (
        <>
          <TerminalNeedsYou
            key={`needs-you:${active.id}`}
            graph={graph?.id === active.graphId ? graph : null}
            sessions={sessions}
            onDecide={onDecide}
          />
          <Terminal
            key={active.id}
            theme={theme}
            socket={socket}
            visible={visible}
            session={active}
            onReopen={() => void reopen(active)}
            onArchive={onArchive && (() => onArchive(active))}
            onDelete={onDelete && (() => onDelete(active))}
            onSendPrompt={() => void sendPrompt(active)}
          />
        </>
      ) : (
        <div className="session-empty">
          <span className="empty-symbol">
            <Icon name="terminal" size={32} />
          </span>
          <p>Start a session from a template, blank or existing graph.</p>
          <button className="primary" onClick={onNew}>
            New session
          </button>
        </div>
      )}
      {removing && (
        <div className="modal-backdrop">
          <section
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="remove-worktree-title"
          >
            <h2 id="remove-worktree-title">Remove worktree</h2>
            <p>
              Remove the workspace for “{removing.title}”? The branch{' '}
              {removing.worktree?.branch} is kept.
            </p>
            <p className="hint">
              Uncommitted changes and commits absent from the base and remotes
              block removal.
            </p>
            <label className="session-checkbox">
              <input
                type="checkbox"
                checked={force}
                onChange={(e) => setForce(e.target.checked)}
              />
              Force removal, discarding uncommitted changes
            </label>
            {removeError && (
              <p className="error" role="alert">
                {removeError}
              </p>
            )}
            <div className="form-actions">
              <button disabled={removeBusy} onClick={() => setRemoving(null)}>
                Cancel
              </button>
              <button
                disabled={removeBusy}
                onClick={() => void removeWorktree()}
              >
                Remove worktree
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
