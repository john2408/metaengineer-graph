import type { GraphEvent } from '../../core/types.js';
export { parseGraph } from '../../core/mermaid.js';
// The badge letter names the harness, except review steps show R so reviewers
// stand out; the badge colour still shows which harness reviews.
export function harnessInfo(agent = '', role?: string) {
  const [name, model] = agent.split(':');
  const harness = ['claude', 'codex', 'opencode'].includes(name)
    ? name
    : 'other';
  const initial = (
    { claude: 'C', codex: 'X', opencode: 'O', other: '?' } as Record<
      string,
      string
    >
  )[harness];
  return {
    harness,
    initial: role === 'review' ? 'R' : initial,
    label: `${name || 'unassigned'}${model ? ` · ${model}` : ''}`,
  };
}
export function sessionTracks(events: GraphEvent[]) {
  const positions = new Map<
      string,
      { node: string; previous?: string; ts: string }
    >(),
    traversed = new Set<string>();
  for (const event of events) {
    if (
      !event.node ||
      !event.session ||
      !['mark', 'gate_open'].includes(event.type)
    )
      continue;
    const last = positions.get(event.session);
    const previous = last?.node !== event.node ? last?.node : last?.previous;
    if (last && last.node !== event.node)
      traversed.add(`${last.node}\0${event.node}`);
    positions.set(event.session, {
      node: event.node,
      previous,
      ts: last?.node === event.node ? last.ts : event.ts,
    });
  }
  return { positions, traversed };
}
