import { AutonomySwitch, type WorkControls } from './inspector/Autonomy.js';
import { useState } from 'react';
import type { Graph, TerminalSession } from '../core/types.js';
import { errorText } from './api.js';
import { statuses } from '../core/types.js';
import { NoteText } from './files/FileLinks.js';
import { Icon } from './Icon.js';
import { statusLabel } from './graph/presentation.js';
import { Assignment } from './inspector/Assignment.js';
import { EvidenceList } from './inspector/EvidenceList.js';
import { History } from './inspector/History.js';
import { NeedsYou, type Decide } from './inspector/NeedsYou.js';

export function Inspector({
  graph,
  selected,
  sessions = [],
  onOpen,
  onDecide,
  onTerminal,
  onSaveTemplate,
  workView,
  graphPath,
  onWorkChange,
}: {
  graph: Graph | null;
  selected: string | null;
  sessions?: TerminalSession[];
  onOpen: (id: string) => void;
  onDecide: Decide;
  onTerminal?: (session?: TerminalSession) => void;
  onSaveTemplate?: (id: string) => Promise<unknown>;
} & WorkControls) {
  const [templateResult, setTemplateResult] = useState<{
    graph: string;
    message: string;
  } | null>(null);
  async function saveTemplate() {
    if (!graph || !onSaveTemplate) return;
    try {
      await onSaveTemplate(graph.id);
      setTemplateResult({
        graph: graph.id,
        message: 'Saved to product templates.',
      });
    } catch (error) {
      setTemplateResult({ graph: graph.id, message: errorText(error) });
    }
  }
  if (!graph)
    return (
      <div className="inspector">
        <h2>Your work, at a glance</h2>
        <p className="muted">
          Start a session from one of your graphs, or plan a new one with an
          agent.
        </p>
      </div>
    );
  const node = selected ? graph.nodes[selected] : undefined;
  const gates = Object.entries(graph.nodes).filter(
    ([, n]) =>
      n.owner === 'human' && n.status === 'waiting_human' && !n.decision,
  );
  return (
    <div className="inspector">
      {node && selected ? (
        <>
          <div className="inspector-label">
            <span className="eyebrow">Selected step</span>
            <code>{selected}</code>
          </div>
          <h2>{graph.labels[selected] ?? selected}</h2>
          {node.description && (
            <p className="node-description">{node.description}</p>
          )}
          <div className="status-line">
            <span className={`status-badge ${node.status}`}>
              <span className={`status-dot ${node.status}`} />
              {statusLabel[node.status]}
            </span>
            <time dateTime={node.updatedAt}>
              Updated{' '}
              {new Date(node.updatedAt).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </time>
          </div>
          {node.owner === 'human' ? (
            node.decision ? (
              <section className="info-card">
                <h3>Human decision · {node.decision.decision}</h3>
                {node.decision.comment && <p>{node.decision.comment}</p>}
                <p className="hint">
                  Decided{' '}
                  <time dateTime={node.decision.decidedAt}>
                    {new Date(node.decision.decidedAt).toLocaleString()}
                  </time>
                </p>
              </section>
            ) : node.status === 'waiting_human' ? (
              <NeedsYou
                key={`${graph.id}:${selected}`}
                graph={graph}
                nodeId={selected}
                sessions={sessions}
                onDecide={onDecide}
              />
            ) : null
          ) : (
            <>
              <Assignment
                graph={graph}
                nodeId={selected}
                sessions={sessions}
                onTerminal={onTerminal}
              />
              <section className="info-card">
                <h3>Evidence</h3>
                <EvidenceList items={node.evidence ?? []} sessions={sessions} />
              </section>
            </>
          )}
          {node.note && (
            <section className="last-note">
              <h3>Last note</h3>
              <p>
                <NoteText text={node.note} />
              </p>
            </section>
          )}
          {!!node.links?.length && (
            <section>
              <h3>Linked graphs</h3>
              <div className="graph-links">
                {node.links.map((id) => (
                  <button key={id} onClick={() => onOpen(id)}>
                    <Icon name="link" />
                    {id}
                  </button>
                ))}
              </div>
            </section>
          )}
        </>
      ) : (
        <>
          <p className="eyebrow">
            {graph.kind === 'architecture'
              ? 'Architecture graph'
              : 'Work graph'}
          </p>
          <h2>{graph.title}</h2>
          {onSaveTemplate && (
            <button onClick={() => void saveTemplate()}>
              Save as template
            </button>
          )}
          {templateResult?.graph === graph.id && (
            <p role="status" className="hint">
              {templateResult.message}
            </p>
          )}
          {graph.description && (
            <p className="node-description">{graph.description}</p>
          )}
          {graph.kind === 'work' &&
            !graph.archivedAt &&
            workView &&
            graphPath &&
            onWorkChange && (
              <AutonomySwitch
                key={graphPath}
                autonomy={workView.autonomy}
                graphPath={graphPath}
                onRefresh={onWorkChange}
              />
            )}
          <section className="info-card">
            <h3>Progress</h3>
            <dl className="graph-summary">
              {statuses.map((status) => (
                <div key={status}>
                  <dt>
                    <span className={`status-dot ${status}`} />
                    {statusLabel[status]}
                  </dt>
                  <dd>
                    {
                      Object.values(graph.nodes).filter(
                        (n) => n.status === status,
                      ).length
                    }
                  </dd>
                </div>
              ))}
            </dl>
          </section>
          <p className="hint">
            Select a step to see its assignment and evidence.
          </p>
        </>
      )}
      {gates
        .filter(([id]) => id !== selected)
        .map(([id]) => (
          <NeedsYou
            key={`${graph.id}:${id}`}
            graph={graph}
            nodeId={id}
            sessions={sessions}
            onDecide={onDecide}
          />
        ))}
      <History
        events={
          node ? graph.events.filter((e) => e.node === selected) : graph.events
        }
        sessions={sessions}
      />
      <p className="sync-note">
        <Icon name="activity" size={14} />
        Local graph files · live updates
      </p>
    </div>
  );
}
