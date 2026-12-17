import type { GraphEvent } from '../../core/types.js';
export { parseGraph } from '../../core/mermaid.js';
// The badge letter names the harness, except review steps show R so reviewers
// stand out; the badge colour still shows which harness reviews. Harnesses
// without their own colour (antigravity, fake, harnesses.json ids) share
// "other" but keep their own letter and label, never "?".
const known: Record<string, { initial: string; label?: string }> = {
  claude: { initial: 'C' },
  codex: { initial: 'X' },
  opencode: { initial: 'O' },
  antigravity: { initial: 'A' },
  fake: { initial: 'F', label: 'Fake (demo)' },
};
const coloured = ['claude', 'codex', 'opencode'];
export function harnessInfo(agent = '', role?: string) {
  const [name, model] = agent.split(':');
  const harness = coloured.includes(name) ? name : 'other';
  const initial = Object.hasOwn(known, name)
    ? known[name].initial
    : /^[a-z]/i.test(name)
      ? name[0].toUpperCase()
      : '?';
  const label =
    (Object.hasOwn(known, name) ? known[name].label : undefined) ??
    (name || 'unassigned');
  return {
    harness,
    initial: role === 'review' ? 'R' : initial,
    label: `${label}${model ? ` · ${model}` : ''}`,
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
