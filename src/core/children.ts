/**
 * Child orchestrators (plan §4, D8). A child takes over a group of items of
 * a swarm node that is already part of the approved run graph. Its
 * sub-graph is generated from a fixed child template (one chain of steps per
 * item, e.g. implement → review → verify), so it is not a new, unapproved
 * plan. The sub-graph is an ordinary, auditable graph (.mmd + .json) whose
 * metadata links it to the parent node; the parent node lists it in `links`.
 *
 * The child is a ledger row of the same run, so it inherits the run's
 * autonomy (the launcher starts it only while the run graph's autonomy is
 * on) and its budget is carved from the parent's remainder by spawnAgent.
 * Its sub-graph status rolls up to the parent node (done, failed or
 * blocked, with an evidence link), and the trigger rule tells the
 * orchestrator when a child would help.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Capability } from './capabilities.js';
import {
  addEvidence,
  appendEvent,
  markNode,
  readGraph,
  save,
} from './graphs.js';
import {
  atomicWrite,
  isMissing,
  oneLine,
  safePath,
  text,
  validateId,
  writeJson,
} from './files.js';
import type { HarnessAdapter } from './harnesses/types.js';
import {
  getAgent,
  LIVE_STATUSES,
  SpawnError,
  spawnAgent,
  type AgentRow,
} from './hierarchy.js';
import {
  ledgerPath,
  openLedger,
  type Ledger,
  type LedgerDb,
} from './ledger.js';
import { withGraphLock } from './lock.js';
import { parseGraph } from './mermaid.js';
import { readSwarmItems } from './swarm.js';
import { listWork } from './work.js';
import type {
  ChildLink,
  Graph,
  GraphMeta,
  NodeState,
  Product,
} from './types.js';

export interface ChildTemplate {
  id: string;
  title: string;
  description: string;
  source: 'Built-in' | 'Product';
  steps: { id: string; label: string }[];
}
const CHILD_DIR = 'child';
const MAX_ITEMS = 20;
const MAX_STEPS = 10;
const MAX_TEMPLATE_BYTES = 64 * 1024;

function childFolders(dir: string) {
  return [
    {
      source: 'Built-in' as const,
      path: fileURLToPath(
        new URL(`../../templates/${CHILD_DIR}/`, import.meta.url),
      ),
    },
    { source: 'Product' as const, path: safePath(dir, 'templates', CHILD_DIR) },
  ];
}
function readChildTemplate(
  source: ChildTemplate['source'],
  path: string,
  id: string,
): ChildTemplate {
  const file = safePath(path, `${id}.json`);
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > MAX_TEMPLATE_BYTES)
    throw new Error(`Child template file is not a small regular file: ${id}`);
  const value = JSON.parse(
    readFileSync(file, 'utf8'),
  ) as Partial<ChildTemplate>;
  const title = oneLine(value.title, 'Child template title');
  if (!title) throw new Error('Child template title is required');
  const description = text(
    value.description ?? '',
    'Child template description',
  );
  if (
    !Array.isArray(value.steps) ||
    !value.steps.length ||
    value.steps.length > MAX_STEPS
  )
    throw new Error(`Child template needs 1 to ${MAX_STEPS} steps`);
  const seen = new Set<string>();
  const steps = value.steps.map((step: unknown) => {
    const { id: stepId, label } = (step ?? {}) as Record<string, unknown>;
    validateId(stepId);
    if (seen.has(stepId)) throw new Error(`Duplicate template step: ${stepId}`);
    seen.add(stepId);
    const name = oneLine(label, 'Step label');
    if (!name) throw new Error('Step label is required');
    return { id: stepId, label: name };
  });
  return { id, title, description, source, steps };
}
/**
 * Child templates: built-in `templates/child/<id>.json`, then the product's
 * `templates/child/`. A built-in id cannot be shadowed, so the fixed
 * implement → review → verify template stays fixed. Only agent steps: a
 * child never owns a gate.
 */
export function listChildTemplates(dir: string): ChildTemplate[] {
  const found = new Map<string, ChildTemplate>();
  for (const { source, path } of childFolders(dir)) {
    let names: string[];
    try {
      names = readdirSync(path);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
      const id = name.slice(0, -5);
      if (!found.has(id)) found.set(id, readChildTemplate(source, path, id));
    }
  }
  return [...found.values()];
}
export function getChildTemplate(dir: string, id: string): ChildTemplate {
  validateId(id);
  const template = listChildTemplates(dir).find((t) => t.id === id);
  if (!template) throw new Error(`Unknown child template: ${id}`);
  return template;
}

const quoted = (label: string) => `["${label.replace(/"/g, '\\"')}"]`;
/** The sub-graph: one subgraph per item holding the template's step chain. */
export function childMermaid(
  template: Pick<ChildTemplate, 'steps'>,
  items: { id: string; title: string }[],
): string {
  const ids = new Set<string>();
  const claim = (id: string) => {
    if (ids.has(id)) throw new Error(`Child graph id collides: ${id}`);
    ids.add(id);
    return id;
  };
  const lines = ['flowchart TB'];
  for (const item of items) {
    lines.push(`subgraph ${claim(item.id)}${quoted(item.title)}`);
    const nodes = template.steps.map((step) => ({
      id: claim(`${item.id}-${step.id}`),
      label: `${item.title}: ${step.label}`,
    }));
    for (const node of nodes) lines.push(`  ${node.id}${quoted(node.label)}`);
    for (let i = 1; i < nodes.length; i++)
      lines.push(`  ${nodes[i - 1].id} --> ${nodes[i].id}`);
    lines.push('end');
  }
  const mermaid = `${lines.join('\n')}\n`;
  parseGraph(mermaid);
  return mermaid;
}

/** The child's sub-graph id: its run graph plus the child's agent id. */
export function childGraphId(parentGraph: string, agent: string): string {
  const suffix = `-child-${agent.replace(/^ag_/, '')}`;
  const id = `${parentGraph.slice(0, 100 - suffix.length).replace(/-+$/, '')}${suffix}`;
  validateId(id);
  return id;
}
/** The child's own sub-graph when it exists and links back to this agent. */
export function childGraphOf(
  dir: string,
  agent: string,
  runGraph: string,
): string | undefined {
  let id: string;
  try {
    id = childGraphId(runGraph, agent);
  } catch {
    return undefined;
  }
  if (!existsSync(safePath(dir, 'graphs', `${id}.mmd`))) return undefined;
  const parent = readGraph(dir, id).parent;
  return parent?.agent === agent && parent.graph === runGraph ? id : undefined;
}

const TERMINAL = ['done', 'failed', 'skipped'];
const isLive = (status: string | undefined) =>
  status !== undefined && (LIVE_STATUSES as readonly string[]).includes(status);

/** Linked children of one node: sub-graphs whose parent names it. */
function linkedChildren(dir: string, graph: Graph, node: string): Graph[] {
  const links = graph.nodes[node]?.links ?? [];
  const found: Graph[] = [];
  for (const link of links) {
    try {
      const child = readGraph(dir, link);
      if (child.parent?.graph === graph.id && child.parent.node === node)
        found.push(child);
    } catch {
      /* A deleted or unreadable link is not a child. */
    }
  }
  return found;
}

export interface ChildSpawnInput {
  harness: string;
  template: string;
  node: string;
  items: string[];
  model?: string;
  brief?: string;
  budget?: number;
}

/**
 * Queues a child orchestrator from a template (D8): the node must be an
 * agent-owned, unfinished swarm node of the caller's run graph, the items
 * must be that node's and not held by another child. Under the run graph's
 * lock it queues the ledger row (spawnAgent: role, depth and budget carve),
 * writes the sub-graph and links it into the parent node. A failure after
 * the row was queued ends the row as failed.
 */
export function spawnChild(
  ledger: Ledger,
  dir: string,
  caller: Capability,
  input: ChildSpawnInput,
  resolveHarness: (id: string) => HarnessAdapter,
  now = new Date(),
): { agent: AgentRow; graph: string } {
  const refuse = (code: string, message: string, status = 400) =>
    new SpawnError(status, code, message);
  if (caller.role !== 'orchestrator')
    throw refuse(
      'spawn_refused',
      `A ${caller.role} cannot start a child (master → orchestrator → child → worker)`,
      403,
    );
  let template: ChildTemplate;
  try {
    template = getChildTemplate(dir, input.template);
  } catch (error) {
    throw refuse('template_refused', (error as Error).message);
  }
  if (
    !Array.isArray(input.items) ||
    !input.items.length ||
    input.items.length > MAX_ITEMS
  )
    throw refuse(
      'invalid_request',
      `items must list 1 to ${MAX_ITEMS} item ids`,
    );
  if (new Set(input.items).size !== input.items.length)
    throw refuse('invalid_request', 'items must not repeat');
  try {
    validateId(input.node);
    input.items.forEach((item) => validateId(item));
  } catch (error) {
    throw refuse('invalid_request', (error as Error).message);
  }
  return withGraphLock(dir, caller.graph, () => {
    const graph = readGraph(dir, caller.graph);
    const node = Object.hasOwn(graph.nodes, input.node)
      ? graph.nodes[input.node]
      : undefined;
    if (!node) throw refuse('node_refused', `Unknown node: ${input.node}`);
    if (node.owner !== 'agent' || !node.swarm)
      throw refuse(
        'node_refused',
        `Node ${input.node} is not an agent-owned swarm node of the approved graph`,
      );
    if (TERMINAL.includes(node.status))
      throw refuse('node_refused', `Node ${input.node} is ${node.status}`, 409);
    let known: { id: string; title: string }[];
    try {
      known = readSwarmItems(dir, node.swarm.items);
    } catch (error) {
      throw refuse('node_refused', (error as Error).message);
    }
    const items = input.items.map((id) => {
      const item = known.find((k) => k.id === id);
      if (!item)
        throw refuse(
          'item_refused',
          `Item ${id} is not an item of ${input.node}`,
        );
      return { id: item.id, title: item.title };
    });
    // An item belongs to one child at a time: a live child, or one whose
    // sub-graph finished, keeps it.
    for (const child of linkedChildren(dir, graph, input.node)) {
      const row = getAgent(ledger.db, child.parent!.agent);
      if (!isLive(row?.status) && rollupStatus(child.nodes) !== 'done')
        continue;
      const taken = child.parent!.items.filter((i) => input.items.includes(i));
      if (taken.length)
        throw refuse(
          'item_refused',
          `Items already taken by child ${child.id}: ${taken.join(', ')}`,
          409,
        );
    }
    const mermaid = childMermaid(template, items);
    const agent = spawnAgent(
      ledger,
      caller,
      {
        role: 'child',
        harness: input.harness,
        node: input.node,
        template: template.id,
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.budget !== undefined ? { budget: input.budget } : {}),
      },
      resolveHarness,
      now,
    );
    const id = childGraphId(graph.id, agent.id);
    try {
      writeChildGraph(dir, id, template, mermaid, {
        graph: graph.id,
        node: input.node,
        run: caller.run,
        agent: agent.id,
        parentAgent: caller.agent,
        template: template.id,
        items: input.items,
        budget: agent.budget,
        createdAt: now.toISOString(),
      });
      const brief = [
        `Your sub-graph is ${id} (template ${template.id}) for node ${input.node} of graph ${graph.id}, items: ${input.items.join(', ')}.`,
        `mg status, mark and evidence default to your sub-graph; work its steps in order with workers (mg agent spawn --role worker --node ${input.node} --item <item>) and mark each step when it is verified.`,
        'Report done when every step is done. Anything outside the template is a deviation: report failed with the reason and stop.',
        input.brief ?? '',
      ]
        .filter(Boolean)
        .join('\n');
      ledger.write((db) =>
        db
          .prepare('UPDATE agents SET brief = ? WHERE id = ?')
          .run(brief, agent.id),
      );
      // Link the child into the parent node (still under its lock).
      node.links = [...(node.links ?? []).filter((l) => l !== id), id];
      node.updatedAt = now.toISOString();
      save(dir, graph);
      appendEvent(dir, graph.id, {
        ts: node.updatedAt,
        node: input.node,
        type: 'node_set',
        status: node.status,
        owner: node.owner,
        note: `child ${agent.id} takes ${input.items.join(', ')} (template ${template.id}, graph ${id})`,
        agent: caller.agent,
        run: caller.run,
        by: 'agent-api',
      });
    } catch (error) {
      ledger.write((db) =>
        db
          .prepare(
            "UPDATE agents SET status = 'failed', note = ?, ended_at = ? WHERE id = ? AND status = 'queued'",
          )
          .run(
            `sub-graph failed: ${(error as Error).message}`.slice(0, 500),
            now.toISOString(),
            agent.id,
          ),
      );
      throw error;
    }
    return { agent: getAgent(ledger.db, agent.id)!, graph: id };
  });
}

function writeChildGraph(
  dir: string,
  id: string,
  template: ChildTemplate,
  mermaid: string,
  parent: ChildLink,
) {
  withGraphLock(dir, id, () => {
    const mmd = safePath(dir, 'graphs', `${id}.mmd`),
      json = safePath(dir, 'graphs', `${id}.json`);
    if (existsSync(mmd) || existsSync(json))
      throw new Error(`Graph already exists: ${id}`);
    const nodes: Record<string, NodeState> = {};
    for (const node of parseGraph(mermaid).nodes)
      nodes[node.id] = {
        owner: 'agent',
        agent: parent.agent,
        status: 'pending',
        updatedAt: parent.createdAt,
      };
    const meta: GraphMeta = {
      id,
      title: `${template.title}: ${parent.items.join(', ')}`,
      description:
        `Child of ${parent.graph}/${parent.node} (template ${template.id}). ${template.description}`.trim(),
      kind: 'work',
      nodes,
      updatedAt: parent.createdAt,
      parent,
    };
    // JSON first: a sub-graph never appears without its parent link.
    writeJson(json, meta);
    atomicWrite(mmd, mermaid);
  });
}

export type Rollup = 'running' | 'done' | 'failed' | 'blocked';
/**
 * A child's state for its parent node. The sub-graph decides done and
 * failed; an ended child agent with an unfinished sub-graph is blocked (it
 * reported failed: failed). Without an agent status only the graph counts.
 */
export function rollupStatus(
  nodes: Record<string, Pick<NodeState, 'status'>>,
  agentStatus?: string,
): Rollup {
  const states = Object.values(nodes).map((n) => n.status);
  if (states.length && states.every((s) => s === 'done' || s === 'skipped'))
    return 'done';
  if (states.includes('failed')) return 'failed';
  if (agentStatus === undefined || isLive(agentStatus)) return 'running';
  return agentStatus === 'failed' ? 'failed' : 'blocked';
}

export interface ChildSummary {
  graph: string;
  node: string;
  agent: string;
  template: string;
  items: string[];
  budget: number | null;
  status: Rollup;
  agentStatus?: string;
  steps: { done: number; total: number };
}
function summarize(child: Graph, db: LedgerDb | undefined): ChildSummary {
  const parent = child.parent!;
  const agentStatus = db ? getAgent(db, parent.agent)?.status : undefined;
  const states = Object.values(child.nodes);
  return {
    graph: child.id,
    node: parent.node,
    agent: parent.agent,
    template: parent.template,
    items: parent.items,
    budget: parent.budget,
    status: rollupStatus(child.nodes, agentStatus),
    ...(agentStatus !== undefined ? { agentStatus } : {}),
    steps: {
      done: states.filter((n) => n.status === 'done' || n.status === 'skipped')
        .length,
      total: states.length,
    },
  };
}

/** Read-only: every linked child of a graph (`mg graph children`). */
export function listChildren(dir: string, graphId: string): ChildSummary[] {
  const graph = readGraph(dir, graphId);
  let ledger: Ledger | undefined;
  try {
    if (existsSync(ledgerPath(dir)))
      ledger = openLedger(dir, { readOnly: true });
  } catch {
    ledger = undefined;
  }
  try {
    return Object.keys(graph.nodes).flatMap((node) =>
      linkedChildren(dir, graph, node).map((child) =>
        summarize(child, ledger?.db),
      ),
    );
  } finally {
    ledger?.close();
  }
}

/**
 * Supervisor hook: rolls every child's sub-graph up to its parent node.
 * Each terminal state is recorded once as evidence on the parent node
 * (linking the sub-graph, attributed to the child); the node is marked
 * failed when a child failed, and done when every linked child is done and
 * together they cover all of the node's items.
 */
export function rollUpChildren(ledger: Ledger, dir: string) {
  const rows = ledger.db
    .prepare(
      `SELECT a.id, a.run, r.graph AS graph FROM agents a JOIN runs r ON r.id = a.run
       WHERE a.role = 'child' AND a.origin = 'spawn' ORDER BY a.started_at, a.id`,
    )
    .all() as { id: string; run: string; graph: string }[];
  const nodes = new Map<
    string,
    { graph: string; node: string; run: string; agent: string }
  >();
  for (const row of rows) {
    const sub = childGraphOf(dir, row.id, row.graph);
    if (!sub) continue;
    const child = readGraph(dir, sub);
    const summary = summarize(child, ledger.db);
    const author = { agent: row.id, run: row.run };
    if (summary.status !== 'running') {
      const link = `graphs/${sub}.mmd`;
      const summaryText = `child ${row.id} ${summary.status}: ${summary.steps.done}/${summary.steps.total} steps of ${sub}`;
      const parent = readGraph(dir, row.graph).nodes[summary.node];
      if (
        parent &&
        !(parent.evidence ?? []).some(
          (e) =>
            e.link === link &&
            e.summary.startsWith(`child ${row.id} ${summary.status}:`),
        )
      )
        addEvidence(
          dir,
          row.graph,
          summary.node,
          summaryText,
          { link, ok: summary.status === 'done' },
          author,
        );
    }
    nodes.set(`${row.graph}/${summary.node}`, {
      graph: row.graph,
      node: summary.node,
      run: row.run,
      agent: row.id,
    });
  }
  for (const { graph: graphId, node, run, agent } of nodes.values()) {
    const graph = readGraph(dir, graphId);
    const state = graph.nodes[node];
    if (!state || state.owner !== 'agent' || TERMINAL.includes(state.status))
      continue;
    const children = linkedChildren(dir, graph, node).map((c) =>
      summarize(c, ledger.db),
    );
    const author = { agent, run };
    if (children.some((c) => c.status === 'failed'))
      markNode(
        dir,
        graphId,
        node,
        'failed',
        'a child orchestrator failed',
        author,
      );
    else if (children.length && children.every((c) => c.status === 'done')) {
      const covered = new Set(children.flatMap((c) => c.items));
      let all: string[] = [];
      try {
        all = state.swarm
          ? readSwarmItems(dir, state.swarm.items).map((i) => i.id)
          : [];
      } catch {
        continue;
      }
      if (all.every((item) => covered.has(item)))
        markNode(
          dir,
          graphId,
          node,
          'done',
          'all child orchestrators done',
          author,
        );
    }
  }
}

export const CHILD_DEFAULTS = {
  /** Spawn a child when more than this many items of a node wait. */
  childAfter: 3,
  /** …or when items released by a decided gate wait this long. */
  childAfterMinutes: 5,
};
export type ChildThresholds = typeof CHILD_DEFAULTS;
/** product.json `orchestration.childAfter` / `childAfterMinutes` over the defaults. */
export function childThresholds(
  product: Pick<Product, 'orchestration'>,
): ChildThresholds {
  const config = product.orchestration ?? {};
  const valid = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  return {
    childAfter:
      valid(config.childAfter) && Number.isInteger(config.childAfter)
        ? config.childAfter
        : CHILD_DEFAULTS.childAfter,
    childAfterMinutes: valid(config.childAfterMinutes)
      ? config.childAfterMinutes
      : CHILD_DEFAULTS.childAfterMinutes,
  };
}

export interface NodeBacklog {
  node: string;
  /** Items nobody (work row, agent, child) has picked up yet. */
  waiting: string[];
  /** When the last decided gate before the node approved it. */
  releasedAt?: string;
}
export interface ChildTrigger {
  node: string;
  items: string[];
  reason: 'backlog' | 'released_not_picked_up';
}
/**
 * The trigger rule (pure): more than `childAfter` items waiting, or items
 * released by an already decided gate not picked up within
 * `childAfterMinutes`. The child would take over exactly those items.
 */
export function childTrigger(
  backlog: NodeBacklog,
  now: number,
  thresholds: ChildThresholds = CHILD_DEFAULTS,
): ChildTrigger | undefined {
  const { waiting } = backlog;
  if (!waiting.length) return undefined;
  if (waiting.length > thresholds.childAfter)
    return { node: backlog.node, items: [...waiting], reason: 'backlog' };
  const released = backlog.releasedAt ? Date.parse(backlog.releasedAt) : NaN;
  if (
    Number.isFinite(released) &&
    now - released >= thresholds.childAfterMinutes * 60_000
  )
    return {
      node: backlog.node,
      items: [...waiting],
      reason: 'released_not_picked_up',
    };
  return undefined;
}

/**
 * Supervisor hook: the backlog of every ready swarm node of a graph (all
 * predecessors done or skipped) and the triggers it fires. Items count as
 * picked up once a work row, a spawned agent or a live or finished child
 * holds them.
 */
export function childTriggers(
  dir: string,
  graph: Graph,
  db: LedgerDb | undefined,
  thresholds: ChildThresholds = CHILD_DEFAULTS,
  now = Date.now(),
): ChildTrigger[] {
  const edges = parseGraph(graph.mermaid).edges;
  const work = listWork(dir, graph.id);
  const triggers: ChildTrigger[] = [];
  for (const [id, state] of Object.entries(graph.nodes)) {
    if (
      !state.swarm ||
      state.owner !== 'agent' ||
      TERMINAL.includes(state.status)
    )
      continue;
    const before = edges
      .filter((e) => e.to === id)
      .map((e) => graph.nodes[e.from]);
    if (before.some((n) => !n || !['done', 'skipped'].includes(n.status)))
      continue;
    let items: string[];
    try {
      items = readSwarmItems(dir, state.swarm.items).map((i) => i.id);
    } catch {
      continue;
    }
    const picked = new Set(
      work.filter((w) => w.node === id).map((w) => w.item),
    );
    if (db)
      for (const row of db
        .prepare(
          `SELECT a.item FROM agents a JOIN runs r ON r.id = a.run
           WHERE r.graph = ? AND a.node = ? AND a.item IS NOT NULL`,
        )
        .all(graph.id, id) as { item: string }[])
        picked.add(row.item);
    for (const child of linkedChildren(dir, graph, id)) {
      const status = db ? getAgent(db, child.parent!.agent)?.status : undefined;
      if (
        status === undefined ||
        isLive(status) ||
        rollupStatus(child.nodes) === 'done'
      )
        child.parent!.items.forEach((item) => picked.add(item));
    }
    const decided = before
      .map((n) =>
        n.decision?.decision === 'approved' ? n.decision.decidedAt : undefined,
      )
      .filter((at): at is string => at !== undefined)
      .sort();
    const trigger = childTrigger(
      {
        node: id,
        waiting: items.filter((item) => !picked.has(item)),
        ...(decided.length ? { releasedAt: decided.at(-1) } : {}),
      },
      now,
      thresholds,
    );
    if (trigger) triggers.push(trigger);
  }
  return triggers;
}
