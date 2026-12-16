import type { Graph, TerminalSession } from '../../core/types.js';
import { Icon } from '../Icon.js';
import { statuses } from '../../core/types.js';
import { harnessInfo } from './parse.js';
import { statusLabel } from './presentation.js';
export function Legend({
  graph,
  sessions,
  canvasWidth = 0,
}: {
  graph: Graph;
  sessions: TerminalSession[];
  canvasWidth?: number;
}) {
  const used = new Map<
    string,
    { total: number; implement: number; review: number }
  >();
  for (const node of Object.values(graph.nodes)) {
    if (node.owner === 'human' || !node.agent) continue;
    const count = used.get(node.agent) ?? { total: 0, implement: 0, review: 0 };
    count.total++;
    if (node.role === 'review' || node.role === 'reviewer') count.review++;
    if (node.role === 'implement' || node.role === 'implementer')
      count.implement++;
    used.set(node.agent, count);
  }
  for (const s of sessions)
    if (s.graphId === graph.id && s.harness !== 'shell' && !used.has(s.harness))
      used.set(s.harness, { total: 0, implement: 0, review: 0 });
  const gates = Object.values(graph.nodes).filter(
    (n) => n.owner === 'human',
  ).length;
  return (
    <details
      className="graph-legend"
      key={canvasWidth < 800 ? 'compact' : 'expanded'}
      open={canvasWidth >= 800}
    >
      <summary title="Toggle legend">Legend</summary>
      <div className="legend-items">
        {[...used].map(([agent, count]) => (
          <span
            key={agent}
            className={`legend-harness harness-${harnessInfo(agent).harness}`}
            title={`${harnessInfo(agent).label} · implements ${count.implement} · reviews ${count.review}`}
          >
            <i />
            {harnessInfo(agent).label} · {count.total}
          </span>
        ))}
        {gates > 0 && (
          <span title={`${gates} gates`}>
            <Icon name="human" size={12} />
            human · {gates}
          </span>
        )}
        <span>
          <Icon name="agent" size={12} />
          Agent step
        </span>
        {statuses.map((status) => (
          <span key={status}>
            <i className={`graph-swatch ${status}`} />
            {statusLabel[status]}
          </span>
        ))}
      </div>
    </details>
  );
}
