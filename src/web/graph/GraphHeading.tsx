import { AutonomyChip, type WorkControls } from '../inspector/Autonomy.js';
import type { Graph, SessionWithActivity } from '../../core/types.js';
import { progress } from './presentation.js';
export function GraphHeading({
  graph,
  sessions,
  workView,
  graphPath,
  onWorkChange,
}: {
  graph: Graph;
  sessions: SessionWithActivity[];
} & WorkControls) {
  const { done, total } = progress(graph);
  const working = sessions.filter(
    (s) =>
      s.graphId === graph.id &&
      s.state === 'live' &&
      s.activity?.status === 'running',
  );
  return (
    <header className="canvas-heading">
      <div>
        <p className="eyebrow" title={graph.id}>
          {graph.kind === 'architecture' ? 'ARCHITECTURE' : 'WORK GRAPH'}
        </p>
        <h1 title={graph.title}>{graph.title}</h1>
        {graph.description && (
          <p className="graph-description" title={graph.description}>
            {graph.description}
          </p>
        )}
        <div
          className="graph-progress"
          role="progressbar"
          aria-label="Graph progress"
          aria-valuemin={0}
          aria-valuemax={total || 1}
          aria-valuenow={done}
          aria-valuetext={`${done} of ${total} complete`}
        >
          <span className="progress-segments" aria-hidden="true">
            {Object.entries(graph.nodes).map(([id, n]) => (
              <i
                className={n.status}
                key={id}
                title={`${graph.labels[id] ?? id} · ${n.status}`}
              />
            ))}
          </span>
          <span>
            <strong>
              {done} of {total}
            </strong>{' '}
            complete
          </span>
        </div>
      </div>
      {workView &&
      graphPath &&
      onWorkChange &&
      (workView.autonomy.on ||
        (workView.autonomy.since && workView.autonomy.stoppedReason)) ? (
        <AutonomyChip
          key={graphPath}
          {...workView}
          graphPath={graphPath}
          onRefresh={onWorkChange}
        />
      ) : (
        !!working.length && (
          <span className="working-pill">
            <i />
            {working.length === 1
              ? `${working[0].harness} is working`
              : `${working.length} sessions working`}
          </span>
        )
      )}
    </header>
  );
}
