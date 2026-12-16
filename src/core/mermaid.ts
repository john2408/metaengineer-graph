// The supported Mermaid subset is shared by CLI validation and the SVG renderer.
// Labels remain plain text: no HTML, scripts, or Mermaid runtime is evaluated.
export type Shape = 'rect' | 'rounded' | 'stadium' | 'diamond' | 'circle';
export interface ParsedNode {
  id: string;
  label: string;
  shape: Shape;
}
export interface ParsedEdge {
  from: string;
  to: string;
  kind: 'arrow' | 'line' | 'dotted' | 'thick';
  label?: string;
}
export interface Subgraph {
  id: string;
  title: string;
  parent?: string;
  nodes: string[];
}
export interface ParsedGraph {
  direction: 'TB' | 'TD' | 'LR';
  nodes: ParsedNode[];
  edges: ParsedEdge[];
  subgraphs: Subgraph[];
}
const idPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*/;
function validId(id: string) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id) || id.length > 100)
    throw new Error(`Invalid node or subgraph id: ${id}`);
}
function unquote(value: string) {
  const label = value.trim();
  return label.startsWith('"') && label.endsWith('"')
    ? label.slice(1, -1).replace(/\\"/g, '"')
    : label;
}
function statements(source: string) {
  const result: string[] = [];
  let buffer = '',
    quote = false;
  const stack: string[] = [];
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (!quote && !stack.length && source.slice(i, i + 2) === '%%') {
      while (i < source.length && source[i] !== '\n') i++;
      result.push(buffer.trim());
      buffer = '';
      continue;
    }
    if (c === '"' && source[i - 1] !== '\\') quote = !quote;
    if (!quote) {
      if ('[({'.includes(c)) stack.push({ '[': ']', '(': ')', '{': '}' }[c]!);
      if ('])}'.includes(c) && stack.pop() !== c)
        throw new Error('Unbalanced Mermaid node shape');
      if ((c === ';' || c === '\n') && !stack.length) {
        result.push(buffer.trim());
        buffer = '';
        continue;
      }
    }
    buffer += c;
  }
  if (quote || stack.length) throw new Error('Unclosed Mermaid node label');
  result.push(buffer.trim());
  return result.filter(Boolean);
}
export function parseGraph(source: string): ParsedGraph {
  if (typeof source !== 'string') throw new Error('Expected Mermaid text');
  const clean = source.replace(/^\s*%%[^\n]*(?:\n|$)/gm, '');
  const header = /^\s*(flowchart|graph)\s+(TB|TD|LR)\b/.exec(clean);
  if (!header)
    throw new Error(
      'Expected a Mermaid flowchart/graph with direction TB, TD or LR',
    );
  const nodes = new Map<string, ParsedNode>();
  const edges: ParsedEdge[] = [],
    subgraphs: Subgraph[] = [],
    groups: Subgraph[] = [];
  for (const statement of statements(clean.slice(header[0].length))) {
    if (
      /^(classDef|class|style|click|linkStyle|direction)(?:\s|$)/.test(
        statement,
      )
    )
      continue;
    if (statement === 'end') {
      if (!groups.pop()) throw new Error('Unexpected subgraph end');
      continue;
    }
    if (/^subgraph\s/.test(statement)) {
      const match =
        /^subgraph\s+([a-z][a-z0-9-]*)(?:\s*\[([\s\S]*)\]|\s+(.+))?$/.exec(
          statement,
        );
      if (!match) throw new Error(`Invalid subgraph: ${statement}`);
      const id = match[1];
      validId(id);
      if (subgraphs.some((g) => g.id === id))
        throw new Error(`Duplicate subgraph: ${id}`);
      const group: Subgraph = {
        id,
        title: unquote(match[2] ?? match[3] ?? id),
        ...(groups.length ? { parent: groups.at(-1)!.id } : {}),
        nodes: [],
      };
      subgraphs.push(group);
      groups.push(group);
      continue;
    }
    let rest = statement;
    function node() {
      rest = rest.trimStart();
      const match = idPattern.exec(rest);
      if (!match)
        throw new Error(
          `Cannot parse Mermaid node near: ${rest || '(missing node)'}`,
        );
      const id = match[0];
      validId(id);
      rest = rest.slice(id.length).trimStart();
      let label = id;
      let shape: Shape = 'rect';
      let explicit = false;
      const shapes: [string, string, Shape][] = [
        ['([', '])', 'stadium'],
        ['((', '))', 'circle'],
        ['[', ']', 'rect'],
        ['(', ')', 'rounded'],
        ['{', '}', 'diamond'],
      ];
      for (const [open, close, kind] of shapes) {
        if (!rest.startsWith(open)) continue;
        let quote = false,
          end = -1;
        for (let i = open.length; i < rest.length; i++) {
          if (rest[i] === '"' && rest[i - 1] !== '\\') quote = !quote;
          if (!quote && rest.startsWith(close, i)) {
            end = i;
            break;
          }
        }
        if (end < 0) throw new Error(`Unclosed Mermaid label for ${id}`);
        const rawLabel = rest.slice(open.length, end).trim();
        if (
          kind === 'rect' &&
          (rawLabel.startsWith('/') || rawLabel.startsWith('\\'))
        )
          throw new Error(`Unsupported Mermaid node shape for ${id}`);
        label = unquote(rawLabel);
        shape = kind;
        explicit = true;
        rest = rest.slice(end + close.length);
        break;
      }
      if (!nodes.has(id) || explicit) nodes.set(id, { id, label, shape });
      for (const group of groups)
        if (!group.nodes.includes(id)) group.nodes.push(id);
      if (rest.startsWith(':::')) {
        const style = /^:::[a-zA-Z0-9_-]+/.exec(rest);
        if (!style) throw new Error('Invalid Mermaid class');
        rest = rest.slice(style[0].length);
      }
      return id;
    }
    let from = node();
    while (rest.trim()) {
      rest = rest.trimStart();
      const edge = /^(-->|---|-\.->|==>)/.exec(rest);
      let kind: ParsedEdge['kind'], label: string | undefined;
      if (edge) {
        kind = (
          {
            '-->': 'arrow',
            '---': 'line',
            '-.->': 'dotted',
            '==>': 'thick',
          } as const
        )[edge[0] as '-->'];
        rest = rest.slice(edge[0].length).trimStart();
        if (rest.startsWith('|')) {
          const end = rest.indexOf('|', 1);
          if (end < 0) throw new Error('Unclosed Mermaid edge label');
          label = unquote(rest.slice(1, end));
          rest = rest.slice(end + 1);
        }
      } else {
        const labelled = /^(--|-\.|==)\s+(.+?)\s+(-->|\.->|==>)/.exec(rest);
        if (
          !labelled ||
          ({ '--': '-->', '-.': '.->', '==': '==>' } as Record<string, string>)[
            labelled[1]
          ] !== labelled[3]
        )
          throw new Error(`Unsupported Mermaid syntax near: ${rest}`);
        kind =
          labelled[1] === '-.'
            ? 'dotted'
            : labelled[1] === '=='
              ? 'thick'
              : 'arrow';
        label = unquote(labelled[2]);
        rest = rest.slice(labelled[0].length);
      }
      const to = node();
      edges.push({ from, to, kind, ...(label === undefined ? {} : { label }) });
      from = to;
    }
  }
  if (groups.length) throw new Error('Unclosed subgraph');
  for (const group of subgraphs)
    if (nodes.has(group.id))
      throw new Error(`Subgraph id conflicts with node: ${group.id}`);
  return {
    direction: header[2] as ParsedGraph['direction'],
    nodes: [...nodes.values()],
    edges,
    subgraphs,
  };
}
export function parseNodes(source: string): Record<string, string> {
  return Object.fromEntries(
    parseGraph(source).nodes.map((n) => [n.id, n.label]),
  );
}
