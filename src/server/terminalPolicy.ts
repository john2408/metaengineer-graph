import type { Decision, TerminalSession } from '../core/types.js';

export function resumeCommand(harness: string): string | undefined {
  switch (harness) {
    case 'claude':
      return 'claude --continue';
    case 'codex':
      return 'codex resume --last';
    case 'opencode':
      return 'opencode --continue';
  }
}

export function shouldNotifyGate(
  session: TerminalSession,
  graphId: string,
  foreground: string | undefined,
): boolean {
  if (session.state !== 'live' || session.graphId !== graphId) return false;
  const name = foreground?.split('/').at(-1);
  // Never use the remembered harness alone: the agent may have returned to
  // a shell or launched a tool. Claude uses node in JS installs and a bare
  // version title in native installs (observed locally: 2.1.317).
  return (
    ['claude', 'codex', 'opencode'].includes(name ?? '') ||
    (session.harness === 'claude' &&
      (name === 'node' || /^\d+\.\d+\.\d+$/.test(foreground ?? '')))
  );
}

export function gateNotification(node: string, decision: Decision): string {
  return `Gate ${node} was ${decision.decision} in MetaEngineer Graph. Run: mg gate wait ${node} --json, then continue the graph.`;
}

// Markers a parent agent session leaves in the environment. If the app was
// started from inside an agent (for example Claude Code), terminals would
// inherit them and the CLIs would treat themselves as child sessions, which
// disables transcript saving and so breaks `--continue`. User configuration
// such as CLAUDE_CODE_USE_BEDROCK is kept.
const PARENT_SESSION_MARKERS = [
  /^CLAUDECODE$/,
  /^CLAUDE_PID$/,
  /^CLAUDE_EFFORT$/,
  /^CLAUDE_CODE_(CHILD_SESSION|ENTRYPOINT|EXECPATH|SESSION_.+|MESSAGING_.+)$/,
];
export function terminalEnv(
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !PARENT_SESSION_MARKERS.some((marker) => marker.test(key)),
    ),
  );
}

export function swarmNotification(
  node: string,
  counts: { delivered: number; failed: number },
): string {
  return `Swarm ${node} finished: ${counts.delivered} delivered, ${counts.failed} failed. Run: mg swarm collect ${node} --json, then continue the graph.`;
}

export interface SwarmRejection {
  item: string;
  round: number;
  rounds: number;
}
/** Its own kind: a rejection stops autonomy and never says "continue". */
export function reviewRejectedNotification(
  node: string,
  rejected: SwarmRejection[],
): string {
  const items = rejected
    .map(
      (r) => `${r.item} rejected after ${r.round} of ${r.rounds} review rounds`,
    )
    .join('; ');
  return `Swarm ${node}: item ${items} — autonomy off, human decision needed. Run: mg verdict list --json, report it, and wait for the human decision before any further step.`;
}
