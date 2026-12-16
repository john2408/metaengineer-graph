import type { Graph, TerminalSession } from '../../core/types.js';
import type { Layout } from './layout.js';
import { harnessInfo, sessionTracks } from './parse.js';
export function Markers({
  graph,
  layout,
  sessions,
}: {
  graph: Graph;
  layout: Layout;
  sessions: TerminalSession[];
}) {
  const { positions } = sessionTracks(graph.events);
  const offsets = new Map<string, number>();
  const reduced =
    typeof matchMedia !== 'undefined' &&
    matchMedia('(prefers-reduced-motion: reduce)').matches;
  return (
    <g className="session-markers" aria-label="Live sessions">
      {sessions
        .filter((s) => s.state === 'live' && s.graphId === graph.id)
        .map((session) => {
          const at = positions.get(session.id),
            node = layout.nodes.find((n) => n.id === at?.node);
          if (!node || !at) return null;
          const offset = offsets.get(node.id) ?? 0;
          offsets.set(node.id, offset + 1);
          const x = node.x - node.width / 2 + 12 + offset * 24,
            y = node.y - node.height / 2;
          const edge = layout.edges.find(
              (e) => e.from === at.previous && e.to === node.id,
            ),
            info = harnessInfo(session.harness);
          return (
            <g
              key={session.id}
              className={`agent-marker harness-${info.harness}`}
              transform={edge && !reduced ? undefined : `translate(${x} ${y})`}
            >
              <title>
                {session.title} · {session.harness} · {session.id}
              </title>
              {edge && !reduced && (
                <animateMotion
                  key={`${at.ts}-${node.id}`}
                  dur="0.15s"
                  fill="freeze"
                  path={`${edge.path} L ${x} ${y}`}
                />
              )}
              <circle r="10" />
              <text textAnchor="middle" y="4">
                {info.initial}
              </text>
            </g>
          );
        })}
    </g>
  );
}
