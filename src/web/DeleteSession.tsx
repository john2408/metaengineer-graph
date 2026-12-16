import { useState } from 'react';
import type { TerminalSession } from '../core/types.js';
import { errorText } from './api.js';
/** "Are you sure" before a session, its terminal history and its worktree go. */
export function DeleteSession({
  session,
  onDelete,
  onCancel,
}: {
  session: TerminalSession;
  onDelete: (force: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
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
        aria-labelledby="delete-session-title"
        aria-describedby="delete-session-body"
      >
        <h2 id="delete-session-title">Delete session?</h2>
        <div id="delete-session-body">
          <p>
            Are you sure you want to delete “{session.title}”? Its terminal
            history is deleted and cannot be recovered.
          </p>
          {session.worktree ? (
            <p>
              The worktree <code>{session.worktree.path}</code> is removed. The
              branch <code>{session.worktree.branch}</code> is kept.
            </p>
          ) : null}
          <p className="hint">
            The graph stays. To keep the terminal for later, archive instead.
          </p>
        </div>
        {session.worktree && (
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
            {busy ? 'Deleting…' : 'Delete session'}
          </button>
        </div>
      </section>
    </div>
  );
}
