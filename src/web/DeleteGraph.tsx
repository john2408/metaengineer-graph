import { useState } from 'react';
import type { GraphMeta, TerminalSession } from '../core/types.js';
import { errorText } from './api.js';
/** "Are you sure" before a graph, its history, its sessions and worktrees go. */
export function DeleteGraph({
  graph,
  sessions,
  onDelete,
  onCancel,
}: {
  graph: GraphMeta;
  sessions: TerminalSession[];
  onDelete: (force: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const worktrees = sessions.filter((s) => s.worktree);
  async function confirmDelete() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onDelete(force);
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return (
    <div className="modal-backdrop">
      <section
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-graph-title"
        aria-describedby="delete-graph-body"
      >
        <h2 id="delete-graph-title">Delete graph session?</h2>
        <div id="delete-graph-body">
          <p>
            Are you sure you want to delete “{graph.title}”? The graph, its
            history
            {sessions.length
              ? ` and ${sessions.length === 1 ? 'its session' : `its ${sessions.length} sessions`} with their terminal history`
              : ''}{' '}
            are deleted and cannot be recovered.
          </p>
          {worktrees.map((s) => (
            <p key={s.id}>
              The worktree <code>{s.worktree!.path}</code> is removed. The
              branch <code>{s.worktree!.branch}</code> is kept.
            </p>
          ))}
          <p className="hint">To keep it for later, archive instead.</p>
        </div>
        {worktrees.length > 0 && (
          <label className="session-checkbox">
            <input
              type="checkbox"
              checked={force}
              onChange={(e) => setForce(e.target.checked)}
            />
            Also discard uncommitted changes and unpushed commits in the
            worktree
          </label>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="form-actions">
          <button disabled={busy} onClick={onCancel} autoFocus>
            Cancel
          </button>
          <button
            className="danger"
            disabled={busy}
            onClick={() => void confirmDelete()}
          >
            {busy ? 'Deleting…' : 'Delete graph session'}
          </button>
        </div>
      </section>
    </div>
  );
}
