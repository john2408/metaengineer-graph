import type { Graph, TerminalSession } from '../../core/types.js';
import { Avatar } from '../Avatar.js';
import { Icon } from '../Icon.js';
import { shortSessionId } from '../format.js';
import { harnessInfo } from '../graph/parse.js';
export function Assignment({
  graph,
  nodeId,
  sessions,
  onTerminal,
}: {
  graph: Graph;
  nodeId: string;
  sessions: TerminalSession[];
  onTerminal?: (session?: TerminalSession) => void;
}) {
  const node = graph.nodes[nodeId];
  const sessionId = [...graph.events]
    .reverse()
    .find((e) => e.node === nodeId && e.session)?.session;
  const session = sessions.find((s) => s.id === sessionId);
  const info = harnessInfo(node.agent);
  const names: Record<string, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
  };
  return (
    <section className="info-card assignment-card">
      <div className="card-heading">
        <h3>Assignment</h3>
        <code>
          STEP{' '}
          {String(Object.keys(graph.nodes).indexOf(nodeId) + 1).padStart(
            2,
            '0',
          )}{' '}
          / {Object.keys(graph.nodes).length}
        </code>
      </div>
      <div className="assignment">
        <Avatar
          agent={node.agent}
          role={node.role}
          human={node.owner === 'human'}
        />
        <div>
          <strong>
            {node.owner === 'human'
              ? 'Human decision'
              : (names[info.harness] ?? info.label)}
          </strong>
          <small>
            {node.owner === 'human' ? 'Owner · human' : `Agent · ${info.label}`}
          </small>
        </div>
        {session && (
          <span className="session-chip" title={session.id}>
            {shortSessionId(session.id)}
          </span>
        )}
      </div>
      <dl className="assignment-fields">
        <div>
          <dt>Owner</dt>
          <dd>{node.owner === 'human' ? 'Human gate' : 'Agent step'}</dd>
        </div>
        <div>
          <dt>Role</dt>
          <dd>{node.role || 'Unassigned'}</dd>
        </div>
      </dl>
      {onTerminal && (
        <button className="session-link" onClick={() => onTerminal(session)}>
          <Icon name="terminal" />
          {session?.state === 'exited'
            ? 'View saved terminal'
            : session
              ? 'View live terminal'
              : 'Open terminal'}
          <Icon name="next" />
        </button>
      )}
    </section>
  );
}
