import { NoteText } from '../files/FileLinks.js';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Decision, Graph, TerminalSession } from '../../core/types.js';
import { parseGraph } from '../graph/parse.js';
import { Icon } from '../Icon.js';
import { EvidenceList } from './EvidenceList.js';
export type Decide = (
  node: string,
  decision: Decision['decision'],
  comment: string,
) => Promise<void>;
/** Resolves with the terminal sessions whose agent was told, when known. */
export type GraphDecide = (
  graphId: string,
  ...args: Parameters<Decide>
) => Promise<void | { notified: string[] }>;
export function NeedsYou({
  graph,
  nodeId,
  sessions = [],
  onDecide,
  compact,
}: {
  graph: Graph;
  nodeId: string;
  sessions?: TerminalSession[];
  onDecide: Decide;
  compact?: {
    expanded: boolean;
    onToggle: (expanded: boolean) => void;
    navigation: ReactNode;
  };
}) {
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rejectPrompt, setRejectPrompt] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const commentId = useId();
  const expanded = compact ? compact.expanded : true;
  useEffect(() => {
    if (rejectPrompt && expanded) input.current?.focus();
  }, [rejectPrompt, expanded]);
  const node = graph.nodes[nodeId];
  async function decide(decision: Decision['decision']) {
    if (busy) return;
    if (
      compact &&
      decision === 'rejected' &&
      !comment.trim() &&
      !rejectPrompt
    ) {
      setRejectPrompt(true);
      compact.onToggle(true);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onDecide(nodeId, decision, comment);
      setComment('');
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const buttons = (
    <div className="decision-buttons">
      <button
        className="approve"
        disabled={busy}
        type="button"
        onClick={() => void decide('approved')}
      >
        <Icon name="check" /> Approve
      </button>
      <button
        disabled={busy}
        type="button"
        onClick={() => void decide('rejected')}
      >
        Reject
      </button>
    </div>
  );
  return (
    <form
      className={`info-card needs-you${compact ? ' terminal-needs-you' : ''}`}
      aria-label={`Decision: ${graph.labels[nodeId] ?? nodeId}`}
      onSubmit={(event) => {
        // Enter in the comment box must never approve: decisions need an
        // explicit click on Approve or Reject.
        event.preventDefault();
      }}
    >
      {compact ? (
        <div className="terminal-gate-row">
          <div className="terminal-gate-title">
            <span className="gate-heading">
              Needs you <code>{nodeId}</code>
            </span>
            <strong title={graph.labels[nodeId] ?? nodeId}>
              {graph.labels[nodeId] ?? nodeId}
            </strong>
          </div>
          {compact.navigation}
          {buttons}
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={`${commentId}-details`}
            onClick={() => compact.onToggle(!expanded)}
          >
            Details
          </button>
        </div>
      ) : (
        <>
          <div className="gate-heading">
            <Icon name="human" />
            <strong>Needs you</strong>
            <code>{nodeId}</code>
          </div>
          <h3>{graph.labels[nodeId] ?? nodeId}</h3>
        </>
      )}
      {expanded && (
        <div
          id={`${commentId}-details`}
          className={`gate-details${compact ? ' terminal-gate-details' : ''}`}
        >
          <p>
            <NoteText
              text={
                node.note ||
                node.description ||
                'Waiting for your decision before work continues.'
              }
            />
          </p>
          <GateEvidence graph={graph} nodeId={nodeId} sessions={sessions} />
        </div>
      )}
      {expanded && (
        <div className="gate-comment">
          <label className="sr-only" htmlFor={commentId}>
            Comment for {graph.labels[nodeId]} (optional)
          </label>
          <input
            ref={input}
            id={commentId}
            aria-describedby={rejectPrompt ? `${commentId}-hint` : undefined}
            placeholder="Add a comment (optional)"
            value={comment}
            onChange={(e) => {
              setComment(e.target.value);
              setRejectPrompt(false);
            }}
          />
          {rejectPrompt && (
            <p className="hint" id={`${commentId}-hint`}>
              Tell the agent what to change
            </p>
          )}
        </div>
      )}
      {!compact && buttons}
      {busy && <p role="status">Saving decision…</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** When this gate was last decided, if ever: the start of the current round. */
export function lastDecision(graph: Graph, nodeId: string) {
  let latest = graph.nodes[nodeId]?.decision?.decidedAt ?? '';
  for (const event of graph.events ?? [])
    if (event.type === 'decision' && event.node === nodeId && event.ts > latest)
      latest = event.ts;
  return latest || null;
}
function GateEvidence({
  graph,
  nodeId,
  sessions,
}: {
  graph: Graph;
  nodeId: string;
  sessions: TerminalSession[];
}) {
  let inputs: string[] = [];
  let parseError = false;
  try {
    inputs = parseGraph(graph.mermaid)
      .edges.filter((e) => e.to === nodeId)
      .map((e) => e.from);
  } catch {
    parseError = true;
  }
  // A looping graph opens this gate once per round (one email, one item):
  // the decision is about evidence since the gate was last decided.
  const since = lastDecision(graph, nodeId);
  const groups = [...new Set([nodeId, ...inputs])].map((id) => {
    const all = graph.nodes[id]?.evidence ?? [];
    return {
      id,
      current: since ? all.filter((e) => e.ts > since) : all,
      earlier: since ? all.filter((e) => e.ts <= since) : [],
    };
  });
  const earlier = groups.filter((g) => g.earlier.length);
  return (
    <>
      <h4>Evidence for this decision</h4>
      {groups.map(({ id, current }) => (
        <section className="gate-evidence-group" key={id}>
          {/* The gate's own label is already the decision's title. */}
          {id !== nodeId && <h4>{graph.labels[id] ?? id}</h4>}
          <EvidenceList items={current} sessions={sessions} />
        </section>
      ))}
      {earlier.length > 0 && (
        <details className="gate-evidence-earlier">
          <summary>
            Earlier rounds · {earlier.reduce((n, g) => n + g.earlier.length, 0)}{' '}
            items
          </summary>
          {earlier.map(({ id, earlier: items }) => (
            <section className="gate-evidence-group" key={id}>
              <h4>{graph.labels[id] ?? id}</h4>
              <EvidenceList items={[...items].reverse()} sessions={sessions} />
            </section>
          ))}
        </details>
      )}
      {parseError && (
        <p role="alert">
          Could not read the graph’s inputs. Input evidence is unavailable.
        </p>
      )}
    </>
  );
}
