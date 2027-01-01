import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import {
  atomicWrite,
  isMissing,
  oneLine,
  readJson,
  safePath,
  text,
  validateId,
  writeJson,
} from './files.js';
import { withGraphLock } from './lock.js';
import { validateSwarm } from './swarm.js';
import { assertNoLiveWork, liveWork } from './work.js';
import { parseGraph, parseNodes } from './mermaid.js';
import { readProduct } from './products.js';
import {
  statuses,
  type Decision,
  type Evidence,
  type Graph,
  type GraphInput,
  type GraphEvent,
  type GraphMeta,
  type MarkStatus,
  type NodePatch,
  type NodeState,
} from './types.js';

function graphPath(dir: string, id: string, ext: string) {
  validateId(id);
  readProduct(dir);
  return safePath(dir, 'graphs', `${id}.${ext}`);
}
// Callers hold the graph lock when saving metadata.
export function save(dir: string, graph: Graph) {
  const {
    mermaid: _mermaid,
    labels: _labels,
    events: _events,
    phases: _phases,
    ...meta
  } = graph;
  void _mermaid;
  void _labels;
  void _events;
  void _phases;
  meta.updatedAt = new Date().toISOString();
  writeJson(graphPath(dir, graph.id, 'json'), meta);
}
export function readGraph(dir: string, id: string): Graph {
  const mermaid = readFileSync(graphPath(dir, id, 'mmd'), 'utf8');
  const parsed = parseGraph(mermaid);
  const labels = Object.fromEntries(
    parsed.nodes.map((node) => [node.id, node.label]),
  );
  let meta: Partial<GraphMeta> = {};
  try {
    meta = readJson(graphPath(dir, id, 'json'));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const updatedAt = meta.updatedAt ?? new Date(0).toISOString();
  const nodes = Object.fromEntries(
    Object.keys(labels).map((node) => {
      const state = Object.hasOwn(meta.nodes ?? {}, node)
        ? meta.nodes![node]
        : {};
      return [node, { owner: 'agent', status: 'pending', updatedAt, ...state }];
    }),
  ) as Record<string, NodeState>;
  return {
    id,
    title: meta.title ?? id,
    description: meta.description ?? '',
    kind: meta.kind ?? 'work',
    nodes,
    updatedAt,
    ...(meta.archivedAt ? { archivedAt: meta.archivedAt } : {}),
    ...(meta.autonomy !== undefined ? { autonomy: meta.autonomy } : {}),
    ...(meta.parent !== undefined ? { parent: meta.parent } : {}),
    mermaid,
    labels,
    events: readEvents(dir, id),
    phases: parsed.subgraphs,
  };
}
export function listGraphs(dir: string): GraphMeta[] {
  readProduct(dir);
  try {
    return readdirSync(safePath(dir, 'graphs'))
      .filter((name) => name.endsWith('.mmd'))
      .map((name) => {
        const {
          mermaid: _m,
          labels: _l,
          events: _e,
          phases: _p,
          ...meta
        } = readGraph(dir, name.slice(0, -4));
        void _m;
        void _l;
        void _e;
        void _p;
        return meta;
      })
      .sort(
        (a, b) =>
          Number(b.kind === 'architecture') -
            Number(a.kind === 'architecture') || a.title.localeCompare(b.title),
      );
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}
export function createGraph(dir: string, id: string, input: GraphInput): Graph {
  return withGraphLock(dir, id, () => createGraphUnlocked(dir, id, input));
}
function createGraphUnlocked(
  dir: string,
  id: string,
  input: GraphInput,
): Graph {
  const path = graphPath(dir, id, 'mmd');
  text(input.title, 'Title', true);
  if (
    input.kind !== undefined &&
    !['work', 'architecture'].includes(input.kind)
  )
    throw new Error('Kind must be work or architecture');
  if (input.description !== undefined) text(input.description, 'Description');
  if (existsSync(path) || existsSync(graphPath(dir, id, 'json')))
    throw new Error('Graph already exists');
  const meta: GraphMeta = {
    id,
    title: input.title,
    description: input.description ?? '',
    kind: input.kind ?? 'work',
    nodes: {},
    updatedAt: new Date().toISOString(),
  };
  writeJson(graphPath(dir, id, 'json'), meta);
  atomicWrite(path, 'flowchart LR\n');
  useGraph(dir, id);
  return readGraph(dir, id);
}
export function writeGraph(dir: string, id: string, mermaid: string): Graph {
  return withGraphLock(dir, id, () => writeGraphUnlocked(dir, id, mermaid));
}
function writeGraphUnlocked(dir: string, id: string, mermaid: string): Graph {
  readFileSync(graphPath(dir, id, 'mmd'), 'utf8');
  const metaPath = graphPath(dir, id, 'json');
  const current = existsSync(metaPath) ? readJson<GraphMeta>(metaPath) : {};
  if ((current as Partial<GraphMeta>).autonomy?.on)
    throw new Error(
      'Autonomy is on; turn it off before changing the graph structure',
    );
  // Child sub-graphs come only from their template (plan §4, D8).
  if ((current as Partial<GraphMeta>).parent)
    throw new Error(
      'This is a child sub-graph generated from a template; its structure is fixed',
    );
  parseNodes(mermaid);
  atomicWrite(
    graphPath(dir, id, 'mmd'),
    mermaid.endsWith('\n') ? mermaid : `${mermaid}\n`,
  );
  const graph = readGraph(dir, id);
  save(dir, graph);
  return graph;
}
export function useGraph(dir: string, id: string) {
  readGraph(dir, id);
  atomicWrite(safePath(dir, '.current-graph'), `${id}\n`);
}
export function currentGraph(dir: string) {
  readProduct(dir);
  try {
    const id = readFileSync(safePath(dir, '.current-graph'), 'utf8').trim();
    validateId(id);
    // A deleted graph is no longer current.
    if (existsSync(graphPath(dir, id, 'mmd'))) return id;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const graphs = listGraphs(dir);
  const first = graphs.find((g) => !g.archivedAt) ?? graphs[0];
  if (!first) throw new Error('No current graph; create one with mg graph new');
  return first.id;
}
/** Archive hides a graph from Graph Sessions; restore brings it back. */
export function setGraphArchived(dir: string, id: string, archived: boolean) {
  return withGraphLock(dir, id, () => {
    const graph = readGraph(dir, id);
    if (archived) assertNoLiveWork(dir, id);
    if (archived && graph.archivedAt) return graph;
    if (archived) graph.archivedAt = new Date().toISOString();
    else delete graph.archivedAt;
    save(dir, graph);
    // An archived graph hands "current" to one still in Graph Sessions.
    if (archived && currentGraph(dir) === id) {
      const next = listGraphs(dir).find((g) => !g.archivedAt);
      if (next) atomicWrite(safePath(dir, '.current-graph'), `${next.id}\n`);
    }
    return readGraph(dir, id);
  });
}
/** Removes the graph, its state and its history. Sessions are not touched. */
export function deleteGraph(dir: string, id: string) {
  withGraphLock(dir, id, () => {
    readGraph(dir, id);
    assertNoLiveWork(dir, id);
    for (const ext of ['json', 'events.jsonl', 'mmd'])
      rmSync(graphPath(dir, id, ext), { force: true });
  });
  return { deleted: id };
}
function getNode(graph: Graph, id: string) {
  validateId(id);
  if (!Object.hasOwn(graph.nodes, id)) throw new Error(`Unknown node: ${id}`);
  return graph.nodes[id];
}
/**
 * Who wrote a change through the agent API: the verified capability's agent
 * and run. When given, it replaces MG_SESSION, which in the server process
 * belongs to nobody.
 */
export interface Attribution {
  agent: string;
  run: string;
}
function update(
  dir: string,
  graphId: string,
  nodeId: string,
  apply: (node: NodeState, ts: string, graph: Graph) => void,
  type: GraphEvent['type'],
  details?: Pick<Evidence, 'summary' | 'link' | 'ok'>,
  author?: Attribution,
) {
  validateId(nodeId);
  return withGraphLock(dir, graphId, () => {
    const graph = readGraph(dir, graphId);
    const node = getNode(graph, nodeId);
    const ts = new Date().toISOString();
    apply(node, ts, graph);
    node.updatedAt = ts;
    save(dir, graph);
    const event: GraphEvent = {
      ts: node.updatedAt,
      node: nodeId,
      type,
      ...(author
        ? { agent: author.agent, run: author.run }
        : type !== 'decision' && process.env.MG_SESSION
          ? { session: process.env.MG_SESSION }
          : {}),
      status: node.status,
      owner: node.owner,
      ...(type === 'decision'
        ? node.decision?.comment !== undefined
          ? { note: node.decision.comment }
          : {}
        : node.note !== undefined
          ? { note: node.note }
          : {}),
      by: author ? 'agent-api' : type === 'decision' ? 'ui' : 'mg',
      ...details,
    };
    appendEvent(dir, graphId, event);
    return node;
  });
}
export function setNode(
  dir: string,
  graph: string,
  id: string,
  patch: NodePatch,
) {
  return update(
    dir,
    graph,
    id,
    (node, _ts, graph) => {
      if (node.status === 'waiting_human')
        throw new Error('Cannot change a waiting human gate');
      if (
        graph.autonomy?.on &&
        patch.owner !== undefined &&
        patch.owner !== node.owner
      )
        throw new Error(
          'Autonomy is on; turn it off before changing who owns a step',
        );
      if (
        patch.owner !== undefined &&
        !['agent', 'human'].includes(patch.owner)
      )
        throw new Error('Owner must be agent or human');
      if (patch.agent !== undefined) oneLine(patch.agent, 'Agent');
      if (patch.role !== undefined) oneLine(patch.role, 'Role');
      if (patch.description !== undefined)
        text(patch.description, 'Description');
      if (patch.links !== undefined) {
        if (!Array.isArray(patch.links))
          throw new Error('Links must be an array');
        for (const link of patch.links) {
          validateId(link);
          readGraph(dir, link);
        }
      }
      if (
        patch.swarm !== undefined ||
        (patch.owner === 'human' && node.swarm)
      ) {
        const live = liveWork(dir, graph.id).filter((r) => r.node === id);
        if (live.length)
          throw new Error(
            `Stop the ${live.length} running agent${live.length === 1 ? '' : 's'} first`,
          );
      }
      const swarm =
        patch.swarm === null
          ? undefined
          : patch.swarm === undefined
            ? node.swarm
            : validateSwarm(dir, id, patch.swarm);
      if (swarm && (patch.owner ?? node.owner) !== 'agent')
        throw new Error('Swarm nodes must be agent-owned');
      const { swarm: _swarm, ...fields } = patch;
      void _swarm;
      Object.assign(node, fields);
      if (swarm) node.swarm = swarm;
      else delete node.swarm;
    },
    'node_set',
  );
}
export function addEvidence(
  dir: string,
  graph: string,
  id: string,
  summary: string,
  options: Pick<Evidence, 'link' | 'ok'> = {},
  author?: Attribution,
): Evidence {
  text(summary, 'Summary', true);
  if (options.link !== undefined) text(options.link, 'Link', true);
  if (options.ok !== undefined && typeof options.ok !== 'boolean')
    throw new Error('Evidence ok must be a boolean');
  const details = {
    summary,
    ...(options.link !== undefined ? { link: options.link } : {}),
    ...(options.ok !== undefined ? { ok: options.ok } : {}),
  };
  const node = update(
    dir,
    graph,
    id,
    (node, ts) => {
      const evidence: Evidence = {
        ts,
        ...(author
          ? { agent: author.agent, run: author.run }
          : process.env.MG_SESSION
            ? { session: process.env.MG_SESSION }
            : {}),
        ...details,
      };
      (node.evidence ??= []).push(evidence);
    },
    'evidence',
    details,
    author,
  );
  return node.evidence!.at(-1)!;
}
export function markNode(
  dir: string,
  graph: string,
  id: string,
  status: MarkStatus,
  note?: string,
  author?: Attribution,
) {
  if (!statuses.includes(status) || status === ('waiting_human' as string))
    throw new Error(
      'Mark status must be pending, running, done, failed or skipped',
    );
  if (note !== undefined) oneLine(note, 'Note');
  return update(
    dir,
    graph,
    id,
    (node) => {
      if (node.owner === 'human')
        throw new Error('Use gate open and the UI to decide a human gate');
      node.status = status;
      if (note !== undefined) node.note = note;
    },
    'mark',
    undefined,
    author,
  );
}
export function openGate(
  dir: string,
  graph: string,
  id: string,
  note?: string,
) {
  if (note !== undefined) oneLine(note, 'Note');
  return update(
    dir,
    graph,
    id,
    (node) => {
      if (node.owner !== 'human')
        throw new Error(
          'Gate must have a human owner; use mg node set --owner human',
        );
      node.status = 'waiting_human';
      delete node.decision;
      if (note !== undefined) node.note = note;
    },
    'gate_open',
  );
}
// This operation is exposed only by the UI API, never by the CLI.
export function decideGate(
  dir: string,
  graph: string,
  id: string,
  decision: Decision['decision'],
  comment?: string,
) {
  if (!['approved', 'rejected'].includes(decision))
    throw new Error('Decision must be approved or rejected');
  if (comment !== undefined) text(comment, 'Comment');
  return update(
    dir,
    graph,
    id,
    (node) => {
      if (node.owner !== 'human' || node.status !== 'waiting_human')
        throw new Error('Gate is not waiting for a human decision');
      node.decision = {
        decision,
        ...(comment !== undefined ? { comment } : {}),
        decidedAt: new Date().toISOString(),
      };
      node.status = decision === 'approved' ? 'done' : 'failed';
    },
    'decision',
  );
}
export async function waitGate(
  dir: string,
  graph: string,
  id: string,
  timeout?: number,
): Promise<Decision | null> {
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0))
    throw new Error('Timeout must be a non-negative number of seconds');
  const deadline =
    timeout === undefined ? Infinity : Date.now() + timeout * 1000;
  for (;;) {
    const node = getNode(readGraph(dir, graph), id);
    if (node.owner !== 'human') throw new Error('Gate must have a human owner');
    if (node.decision) return node.decision;
    if (node.status !== 'waiting_human')
      throw new Error('Gate is not open; use mg gate open');
    if (Date.now() >= deadline) return null;
    await setTimeout(Math.min(100, deadline - Date.now()));
  }
}

export function appendEvent(dir: string, id: string, event: GraphEvent) {
  appendFileSync(
    graphPath(dir, id, 'events.jsonl'),
    `${JSON.stringify(event)}\n`,
    { mode: 0o600 },
  );
}
/** Caller holds the graph lock. Publish a whole batch or leave the log unchanged. */
export function appendEventsAtomic(
  dir: string,
  id: string,
  events: GraphEvent[],
) {
  const path = graphPath(dir, id, 'events.jsonl');
  let previous = '';
  try {
    previous = readFileSync(path, 'utf8');
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  atomicWrite(
    path,
    previous + events.map((event) => `${JSON.stringify(event)}\n`).join(''),
  );
}
export function readEvents(dir: string, id: string): GraphEvent[] {
  try {
    return readFileSync(graphPath(dir, id, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as GraphEvent);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}
