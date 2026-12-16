import type { Graph, TerminalSession } from '../../core/types.js';
import type { Layout } from './layout.js';
import { shortSessionId } from '../format.js';
import { annotationLayout } from './annotationLayout.js';
import { sessionTracks } from './parse.js';
export function Annotations({
  graph,
  layout,
  sessions,
}: {
  graph: Graph;
  layout: Layout;
  sessions: TerminalSession[];
}) {
  const { positions } = sessionTracks(graph.events);
  const activeNodes = layout.nodes.filter(
    (node) =>
      graph.nodes[node.id].status === 'waiting_human' ||
      sessions.some(
        (s) =>
          s.state === 'live' &&
          s.graphId === graph.id &&
          positions.get(s.id)?.node === node.id,
      ),
  );
  const placements = annotationLayout(
    layout,
    activeNodes.map((n) => n.id),
  );
  return (
    <g className="graph-annotations" aria-label="Step activity">
      {activeNodes.map((node) => {
        const at = sessions.filter(
          (s) =>
            s.state === 'live' &&
            s.graphId === graph.id &&
            positions.get(s.id)?.node === node.id,
        );
        const waiting = graph.nodes[node.id].status === 'waiting_human';
        if (!at.length && !waiting) return null;
        const last = [...graph.events]
          .reverse()
          .find(
            (e) =>
              e.node === node.id &&
              e.session === at[0]?.id &&
              (e.type === 'mark' || e.type === 'gate_open'),
          );
        const box = placements.get(node.id);
        if (!box) return null;
        const x = box.left + box.width,
          y = box.top + 15;
        return (
          <g key={node.id} className={waiting ? 'annotation-waiting' : ''}>
            <title>
              {node.label}:{' '}
              {waiting
                ? 'Your decision'
                : at.map((s) => `${s.title} · ${s.id}`).join(', ')}
            </title>
            <text x={x} y={y} textAnchor="end">
              {waiting
                ? 'Your decision'
                : `● ${shortSessionId(at[0].id)}${at.length > 1 ? ` +${at.length - 1}` : ''}`}
            </text>
            <text
              className="annotation-detail"
              x={x}
              y={y + 16}
              textAnchor="end"
            >
              {waiting
                ? 'Waiting for you'
                : last?.status === 'running'
                  ? `${at[0].harness} is working here`
                  : 'Session idle here'}
            </text>
          </g>
        );
      })}
    </g>
  );
}
