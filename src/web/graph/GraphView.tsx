import { useId, useState } from 'react';
import type { Graph, TerminalSession } from '../../core/types.js';
import type { Layout } from './layout.js';
import { sessionTracks } from './parse.js';
import { Markers } from './Markers.js';
import { NodeCard } from './NodeCard.js';
import { Annotations } from './Annotations.js';
export function GraphView({
  graph,
  layout,
  selected,
  onSelect,
  sessions,
  workers,
}: {
  graph: Graph;
  layout: Layout;
  selected: string | null;
  onSelect: (id: string | null) => void;
  sessions: TerminalSession[];
  /** Running swarm workers per node id. */
  workers?: Map<string, number>;
}) {
  const [hover, setHover] = useState<string | null>(null),
    focus = hover ?? selected;
  const arrow = useId().replace(/:/g, '');
  const { positions, traversed } = sessionTracks(graph.events);
  const live = new Set(
    sessions.filter((s) => s.state === 'live').map((s) => s.id),
  );
  const occupied = new Set(
    [...positions]
      .filter(([session]) => live.has(session))
      .map(([, p]) => p.node),
  );
  return (
    <svg
      className="graph-svg"
      width={layout.width}
      height={layout.height}
      role="group"
      aria-label={graph.title}
    >
      <defs>
        <marker
          id={arrow}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
        </marker>
      </defs>
      {layout.subgraphs.map((group, index) => (
        <g key={group.id} className="graph-phase">
          <text x={group.x} y={group.y + 18}>
            {String(index + 1).padStart(2, '0')} / {group.title.toUpperCase()}
          </text>
          <line
            x1={group.x}
            x2={group.x + 150}
            y1={group.y + 30}
            y2={group.y + 30}
          />
        </g>
      ))}
      {layout.edges.map((edge) => {
        const incident = !focus || edge.from === focus || edge.to === focus,
          hot = traversed.has(`${edge.from}\0${edge.to}`);
        const width = Math.min(220, (edge.label?.length ?? 0) * 7 + 20);
        return (
          <g
            key={edge.id}
            className={`graph-edge ${hot ? 'hot' : ''} ${incident ? '' : 'dimmed'} ${edge.kind} ${edge.back ? 'loop' : ''}`}
          >
            <path
              d={edge.path}
              markerEnd={edge.kind === 'line' ? undefined : `url(#${arrow})`}
            />
            {edge.label && (
              <g
                className="edge-label"
                transform={`translate(${edge.labelX} ${edge.labelY})`}
              >
                <rect
                  x={-width / 2}
                  y="-12"
                  width={width}
                  height="24"
                  rx="12"
                />
                <text textAnchor="middle" y="4">
                  {edge.label.length > 28
                    ? `${edge.label.slice(0, 25)}…`
                    : edge.label}
                  <title>{edge.label}</title>
                </text>
              </g>
            )}
          </g>
        );
      })}
      {layout.nodes.map((node) => {
        const stored = graph.nodes[node.id],
          reported = workers?.get(node.id) ?? 0,
          // Workers run while the node itself may still read pending. A node
          // in any other state keeps its own status, text and label.
          state =
            reported > 0 && stored.status === 'pending'
              ? { ...stored, status: 'running' as const }
              : stored,
          running = state.status === 'running' ? reported : 0,
          human = state.owner === 'human';
        return (
          <g
            key={node.id}
            role="button"
            tabIndex={0}
            aria-label={`${node.label}, ${state.status}${running ? `, ${running} ${running === 1 ? 'worker' : 'workers'} running` : ''}`}
            aria-pressed={selected === node.id}
            className={`graph-node ${human ? 'human' : 'agent'} status-${state.status} ${focus && focus !== node.id ? 'dimmed' : ''} ${selected === node.id ? 'selected' : ''}`}
            transform={`translate(${node.x - node.width / 2} ${node.y - node.height / 2})`}
            onMouseEnter={() => setHover(node.id)}
            onMouseLeave={() => setHover(null)}
            onFocus={() => {
              setHover(node.id);
              onSelect(node.id);
            }}
            onBlur={() => setHover(null)}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.focus({ preventScroll: true });
            }}
            onClick={() => onSelect(node.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect(node.id);
              }
            }}
          >
            <title>
              {node.id}: {node.label} · {state.agent ?? state.owner} ·{' '}
              {state.status}
            </title>
            <NodeCard
              node={node}
              state={state}
              occupied={occupied.has(node.id)}
              workers={running}
            />
          </g>
        );
      })}
      <Annotations graph={graph} layout={layout} sessions={sessions} />
      <Markers graph={graph} layout={layout} sessions={sessions} />
    </svg>
  );
}
