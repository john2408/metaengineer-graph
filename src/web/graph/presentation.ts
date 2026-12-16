import type {
  GraphMeta,
  Status,
  SessionWithActivity,
} from '../../core/types.js';
export const statusLabel: Record<Status, string> = {
  pending: 'Pending',
  running: 'Running',
  waiting_human: 'Waiting',
  done: 'Done',
  failed: 'Failed',
  skipped: 'Skipped',
};
export function progress(graph: GraphMeta) {
  const nodes = Object.values(graph.nodes);
  const done = nodes.filter((node) => node.status === 'done').length;
  return {
    done,
    total: nodes.length,
    percent: nodes.length ? Math.round((done / nodes.length) * 100) : 0,
  };
}
export function sessionActivity(session: SessionWithActivity) {
  if (session.state === 'exited') return 'Exited';
  const activity = session.activity;
  if (activity?.status === 'running') return `Working · ${activity.node}`;
  if (activity?.status === 'waiting_human') return `Waiting · ${activity.node}`;
  return 'Idle';
}
const reviewRoles = ['review', 'reviewer'];
const agentHarnesses = ['claude', 'codex', 'opencode'];
/**
 * Who implements and who reviews a graph: the agent named on most of its
 * implement (or unlabelled) and review steps. Without assigned steps, the
 * session's own agent harness implements.
 */
export function graphAgents(graph: GraphMeta, sessionHarness?: string) {
  const implement = new Map<string, number>();
  const review = new Map<string, number>();
  for (const node of Object.values(graph.nodes)) {
    if (node.owner === 'human' || !node.agent) continue;
    const tally = reviewRoles.includes(node.role ?? '') ? review : implement;
    tally.set(node.agent, (tally.get(node.agent) ?? 0) + 1);
  }
  const top = (tally: Map<string, number>) =>
    [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
  const fallback = agentHarnesses.includes(sessionHarness ?? '')
    ? sessionHarness
    : undefined;
  return {
    implementer: top(implement) ?? fallback,
    reviewer: top(review),
  };
}
