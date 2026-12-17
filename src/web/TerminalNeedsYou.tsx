import { useEffect, useState } from 'react';
import type { Graph, TerminalSession } from '../core/types.js';
import { parseGraph } from './graph/parse.js';
import { NeedsYou, type GraphDecide } from './inspector/NeedsYou.js';
import { Icon } from './Icon.js';

export function TerminalNeedsYou({
  graph,
  sessions,
  onDecide,
}: {
  graph: Graph | null;
  sessions: TerminalSession[];
  onDecide: GraphDecide;
}) {
  const [expanded, setExpanded] = useState(() => {
    try {
      return localStorage.getItem('mg-terminal-needs-you-expanded') === 'true';
    } catch {
      return false;
    }
  });
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{ message: string } | null>(
    null,
  );
  useEffect(() => {
    if (!confirmation) return;
    const timer = setTimeout(() => setConfirmation(null), 4000);
    return () => clearTimeout(timer);
  }, [confirmation]);
  let order = Object.keys(graph?.nodes ?? {});
  if (graph) {
    try {
      order = parseGraph(graph.mermaid).nodes.map((node) => node.id);
    } catch {
      /* Keep decisions available if the graph cannot be parsed. */
    }
  }
  const gates = order.filter((id) => {
    const node = graph?.nodes[id];
    return (
      node?.owner === 'human' &&
      node.status === 'waiting_human' &&
      !node.decision
    );
  });
  const index = Math.max(0, gates.indexOf(selected ?? ''));
  const nodeId = gates[index];
  function toggle(value: boolean) {
    setExpanded(value);
    try {
      localStorage.setItem('mg-terminal-needs-you-expanded', String(value));
    } catch {
      /* Storage is optional. */
    }
  }
  return (
    <>
      {graph && nodeId && (
        <NeedsYou
          key={`${graph.id}:${nodeId}`}
          graph={graph}
          nodeId={nodeId}
          sessions={sessions}
          compact={{
            expanded,
            onToggle: toggle,
            navigation: gates.length > 1 && (
              <div className="terminal-gate-navigation">
                <button
                  type="button"
                  aria-label="Previous waiting gate"
                  disabled={index === 0}
                  onClick={() => setSelected(gates[index - 1])}
                >
                  <Icon name="back" size={12} />
                </button>
                <span>
                  {index + 1} of {gates.length}
                </span>
                <button
                  type="button"
                  aria-label="Next waiting gate"
                  disabled={index === gates.length - 1}
                  onClick={() => setSelected(gates[index + 1])}
                >
                  <Icon name="next" size={12} />
                </button>
              </div>
            ),
          }}
          onDecide={async (node, decision, comment) => {
            const result = await onDecide(graph.id, node, decision, comment);
            const verb = decision === 'approved' ? 'Approved' : 'Rejected';
            // The server tells only agents in the foreground, never shells.
            setConfirmation({
              message: result?.notified.length
                ? `${verb} — the agent has been notified`
                : `${verb} — no agent was running to notify`,
            });
          }}
        />
      )}
      {confirmation && (
        <p className="terminal-decision-confirmation" role="status">
          {confirmation.message}
        </p>
      )}
    </>
  );
}
