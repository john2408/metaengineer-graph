import type { NodeState } from '../../core/types.js';
import type { LayoutNode } from './layout.js';
import { harnessInfo } from './parse.js';
import { wrapLabel } from './labels.js';
import { statusLabel } from './presentation.js';
export function NodeCard({
  node,
  state,
  occupied,
}: {
  node: LayoutNode;
  state: NodeState;
  occupied: boolean;
}) {
  const human = state.owner === 'human',
    info = harnessInfo(state.agent, state.role),
    lines = wrapLabel(node.label);
  const owner = human ? 'human' : info.label;
  const status =
    state.decision?.decision === 'rejected'
      ? 'Rejected'
      : state.decision?.decision === 'approved'
        ? 'Approved'
        : statusLabel[state.status];
  const symbol =
    state.status === 'done'
      ? '✓'
      : state.status === 'running'
        ? '●'
        : state.status === 'waiting_human'
          ? '◇'
          : state.status === 'failed'
            ? '✗'
            : '○';
  return (
    <>
      {occupied && (
        <rect
          className={`session-ring ${state.status === 'waiting_human' ? 'waiting' : ''}`}
          x="-4"
          y="-4"
          width={node.width + 8}
          height={node.height + 8}
          rx="16"
        />
      )}
      {human ? (
        <polygon
          className="node-shape"
          points={`18,0 ${node.width - 18},0 ${node.width},${node.height / 2} ${node.width - 18},${node.height} 18,${node.height} 0,${node.height / 2}`}
        />
      ) : (
        <rect
          className="node-shape"
          width={node.width}
          height={node.height}
          rx="14"
        />
      )}
      <g
        className={`node-avatar ${human ? 'avatar-human' : `harness-${info.harness}`}`}
        transform={`translate(30 ${node.height / 2})`}
      >
        <circle r="16" />
        <text textAnchor="middle" y="4">
          {human ? '◇' : info.initial}
        </text>
      </g>
      <text className="node-id" x="57" y="18">
        {node.id.length > 22 ? `${node.id.slice(0, 20)}…` : node.id}
      </text>
      <text
        className={`node-owner ${human ? 'owner-human' : `harness-${info.harness}`}`}
        textAnchor="end"
        x={node.width - 18}
        y="18"
      >
        {owner.length > 19 ? `${owner.slice(0, 17)}…` : owner}
      </text>
      <text className="node-label" x="57" y="40">
        {lines.map((line, i) => (
          <tspan key={i} x="57" dy={i ? 17 : 0}>
            {line}
          </tspan>
        ))}
      </text>
      <g
        className="node-status"
        transform={`translate(${node.width - 104} ${node.height - 30})`}
      >
        <rect width="88" height="21" rx="10.5" />
        <text x="44" y="14" textAnchor="middle">
          {symbol} {status}
        </text>
      </g>
    </>
  );
}
