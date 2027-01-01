import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { oneLine, readJson, safePath, text, validateId } from './files.js';
import { readGraph } from './graphs.js';
import { reviewState, verifiedWork } from './review.js';
import { getHarness, loadGenericHarnesses } from './harnesses/index.js';
import { withGraphLock } from './lock.js';
import { readProduct } from './products.js';
import type { Graph, Swarm, SwarmInput, WorkRow } from './types.js';
import {
  listWork,
  reserveWorkBatchLocked,
  workPath,
  type WorkInput,
} from './work.js';

export interface SwarmItem {
  id: string;
  title: string;
  brief: string;
  /** Optional brief per round: round N uses rounds[N-1], later rounds the last. */
  rounds?: string[];
  /** Optional reviewer brief per round (same rule); {{head}} names the commit. */
  reviews?: string[];
  paths?: string[];
}
function itemsPath(dir: string, source: string) {
  text(source, 'Items', true);
  if (source.startsWith('inbox:'))
    throw new Error('Inbox items arrive in a later release; use file:<path>');
  if (!source.startsWith('file:'))
    throw new Error('Items must be file:<relative path>');
  const path = source.slice(5);
  if (!path || isAbsolute(path) || path.split(/[\\/]/).includes('..'))
    throw new Error('Items must be a relative path inside the product');
  return safePath(dir, path);
}
export function validateSwarm(
  dir: string,
  node: string,
  input: SwarmInput,
): Swarm {
  if (!input || typeof input !== 'object')
    throw new Error('Swarm must be an object');
  itemsPath(dir, input.items);
  if (!Array.isArray(input.harnesses) || !input.harnesses.length)
    throw new Error('At least one harness is required');
  if (new Set(input.harnesses).size !== input.harnesses.length)
    throw new Error('Duplicate harness');
  const genericHarnesses = loadGenericHarnesses(dir);
  for (const id of input.harnesses) getHarness(id, { genericHarnesses });
  if (input.reviewer !== undefined) {
    getHarness(input.reviewer, { genericHarnesses });
    if (input.harnesses.includes(input.reviewer))
      throw new Error('Keep implementer and reviewer different');
  }
  if (
    input.rounds !== undefined &&
    (!Number.isInteger(input.rounds) || input.rounds < 1 || input.rounds > 3)
  )
    // Plan §6: at most 3 review rounds per item, then stop.
    throw new Error('Review rounds must be an integer from 1 to 3');
  const max = input.max === undefined ? 3 : input.max;
  if (!Number.isInteger(max) || max < 1 || max > 20)
    throw new Error('Swarm max must be an integer from 1 to 20');
  const branchPrefix = text(
    input.branchPrefix === undefined ? `swarm/${node}/` : input.branchPrefix,
    'Branch prefix',
    true,
  );
  if (
    input.repo !== undefined &&
    !readProduct(dir).repos.some((r) => r.name === input.repo)
  )
    throw new Error('Unknown product repository');
  return {
    items: input.items,
    harnesses: [...input.harnesses],
    max,
    branchPrefix,
    ...(input.reviewer !== undefined ? { reviewer: input.reviewer } : {}),
    ...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
    ...(input.repo !== undefined ? { repo: input.repo } : {}),
  };
}
function swarmNode(graph: Graph, node: string) {
  validateId(node);
  if (!Object.hasOwn(graph.nodes, node))
    throw new Error(`Unknown node: ${node}`);
  const state = graph.nodes[node];
  if (!state.swarm) throw new Error(`Node ${node} has no swarm configuration`);
  if (state.owner !== 'agent')
    throw new Error('Swarm nodes must be agent-owned');
  return state.swarm;
}
export function readSwarmItems(dir: string, source: string): SwarmItem[] {
  const value = readJson<unknown>(itemsPath(dir, source));
  if (!Array.isArray(value) || value.length > 100)
    throw new Error('Items must be an array of at most 100 items');
  const seen = new Set<string>();
  return value.map((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid swarm item');
    validateId(value.id);
    if (seen.has(value.id)) throw new Error(`Duplicate item: ${value.id}`);
    seen.add(value.id);
    const title = oneLine(value.title, 'Item title');
    if (
      value.rounds !== undefined &&
      (!Array.isArray(value.rounds) ||
        !value.rounds.length ||
        value.rounds.length > 20)
    )
      throw new Error('Item rounds must be an array of 1 to 20 briefs');
    const rounds: string[] | undefined = value.rounds?.map((r: unknown) =>
      text(r, 'Item round brief', true),
    );
    if (
      value.reviews !== undefined &&
      (!Array.isArray(value.reviews) ||
        !value.reviews.length ||
        value.reviews.length > 20)
    )
      throw new Error('Item reviews must be an array of 1 to 20 briefs');
    const reviews: string[] | undefined = value.reviews?.map((r: unknown) =>
      text(r, 'Item review brief', true),
    );
    const brief = text(
      value.brief === undefined && rounds ? rounds[0] : value.brief,
      'Item brief',
      true,
    );
    if (
      value.paths !== undefined &&
      (!Array.isArray(value.paths) ||
        !value.paths.every((p: unknown) => typeof p === 'string'))
    )
      throw new Error('Item paths must be an array of strings');
    return {
      id: value.id,
      title,
      brief,
      ...(rounds ? { rounds } : {}),
      ...(reviews ? { reviews } : {}),
      ...(value.paths !== undefined ? { paths: value.paths } : {}),
    };
  });
}
/** Rows belong to (node, item) only for kind implement. Current round is the
 * highest round; current row is latest by createdAt then id in that round
 * (including supervisor retryOf). Finished means a terminal current row and
 * no queued/running row of that item in ANY round. */
export function swarmItems(rows: WorkRow[], node: string) {
  const groups = new Map<string, WorkRow[]>();
  for (const r of rows)
    if (r.node === node && r.kind === 'implement')
      groups.set(r.item, [...(groups.get(r.item) ?? []), r]);
  return [...groups].map(([item, rows]) => {
    const current = rows
      .sort(
        (a, b) =>
          a.round - b.round ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      )
      .at(-1)!;
    return {
      item,
      current,
      finished:
        ['delivered', 'failed', 'stopped'].includes(current.result) &&
        !rows.some((r) => r.result === 'queued' || r.result === 'running'),
    };
  });
}
export function swarmBrief(item: SwarmItem, round: number, note?: string) {
  const brief = item.rounds
    ? item.rounds[Math.min(round, item.rounds.length) - 1]
    : item.brief;
  return `${item.title}\nItem: ${item.id}; round: ${round}\n\n${brief}\n${note === undefined ? '' : `\nNote from the previous round\n${note}\n`}\nWorker rule: edit only files in your worktree; write .mg/result.json with { summary, evidence: [{summary, ok}] }; do not commit; do not run mg.\n`;
}
function queueSwarm(
  dir: string,
  graphId: string,
  node: string,
  names?: string[],
  note?: string,
) {
  // Swarm invariants 1, 2: read items outside the lock; decide and reserve one batch inside.
  const initial = swarmNode(readGraph(dir, graphId), node);
  const items = readSwarmItems(dir, initial.items);
  return withGraphLock(dir, graphId, () => {
    const graph = readGraph(dir, graphId);
    const currentConfig = swarmNode(graph, node);
    if (JSON.stringify(initial) !== JSON.stringify(currentConfig))
      throw new Error('Swarm configuration changed; retry the command');
    const config = validateSwarm(dir, node, currentConfig);
    if (names !== undefined) {
      if (!names.length) throw new Error('At least one item is required');
      if (new Set(names).size !== names.length)
        throw new Error('Duplicate item name');
      for (const name of names)
        if (!items.some((i) => i.id === name))
          throw new Error(`Unknown item: ${name}`);
    }
    if (note !== undefined) {
      text(note, 'Note', true);
      if (note.length > 16_384)
        throw new Error('Note is too long (maximum 16384 characters)');
    }
    const states = swarmItems(listWork(dir, graphId), node);
    const skipped: {
      item: string;
      round: number;
      result: WorkRow['result'];
    }[] = [];
    const inputs: WorkInput[] = [];
    const repo = config.repo ?? readProduct(dir).repos[0]?.name;
    if (!repo) throw new Error('Unknown product repository');
    for (const [index, item] of items.entries()) {
      if (names && !names.includes(item.id)) continue;
      const state = states.find((s) => s.item === item.id);
      if (names) {
        if (!state)
          throw new Error(
            `${item.id} has no work; run mg swarm start ${node} first`,
          );
        if (!state.finished)
          throw new Error(`${item.id} is still running; stop it or wait`);
      } else if (state) {
        skipped.push({
          item: item.id,
          round: state.current.round,
          result: state.current.result,
        });
        continue;
      }
      const round = (state?.current.round ?? 0) + 1;
      inputs.push({
        node,
        item: item.id,
        round,
        kind: 'implement',
        harness: config.harnesses[index % config.harnesses.length],
        repo,
        branchPrefix: config.branchPrefix,
        brief: swarmBrief(item, round, note),
        ...(item.paths ? { paths: item.paths } : {}),
      });
    }
    const created = reserveWorkBatchLocked(dir, graphId, inputs);
    return { created, skipped, autonomyOn: graph.autonomy?.on === true };
  });
}
/** Start reads the current items file: newly added items get round 1 on the
 * next start; items with implement rows are never re-queued. Removing an item
 * from the file preserves its rows, and collect continues to include it. */
export function startSwarm(dir: string, graph: string, node: string) {
  return queueSwarm(dir, graph, node);
}
export function redoSwarm(
  dir: string,
  graph: string,
  node: string,
  items: string[],
  note?: string,
) {
  return queueSwarm(dir, graph, node, items, note);
}
export async function waitSwarm(
  dir: string,
  graph: string,
  node: string,
  timeout?: number,
): Promise<0 | 4 | 5> {
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0))
    throw new Error('Timeout must be a non-negative number of seconds');
  const deadline =
    timeout === undefined ? Infinity : Date.now() + timeout * 1000;
  for (;;) {
    const state = readGraph(dir, graph);
    const config = swarmNode(state, node);
    const rows = listWork(dir, graph);
    const items = swarmItems(rows, node);
    if (!items.length) throw new Error(`Run mg swarm start ${node} first`);
    if (items.every((i) => i.finished)) {
      if (!items.every((i) => i.current.result === 'delivered')) return 5;
      if (!config.reviewer) return 0;
      // With a reviewer, success needs a GO (verified_done_at) per item.
      const verified = verifiedWork(dir);
      const reviews = items.map((i) =>
        reviewState(state, rows, config.reviewer!, i.current, verified),
      );
      if (reviews.every((r) => r === 'verified')) return 0;
      if (reviews.includes('failed') || !state.autonomy?.on) return 5;
    }
    if (Date.now() >= deadline) return 4;
    await sleep(Math.min(1000, deadline - Date.now()));
  }
}
function resultSummary(path: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const stat = fstatSync(fd),
      limit = 1024 * 1024;
    if (!stat.isFile() || stat.size > limit) return;
    const buffer = Buffer.alloc(limit + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size > limit) return;
    const result = JSON.parse(buffer.subarray(0, size).toString('utf8'));
    if (typeof result?.summary === 'string') return result.summary;
  } catch {
    /* Missing, malformed or oversized reports have no summary. */
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
export function collectSwarm(dir: string, graphId: string, node: string) {
  // Swarm invariants 4, 5: pure read; evidence/accounting belong to exit application.
  const graph = readGraph(dir, graphId),
    config = swarmNode(graph, node);
  const items = readSwarmItems(dir, config.items);
  const states = swarmItems(listWork(dir, graphId), node);
  const order = [
    ...items.map((i) => i.id),
    ...states
      .map((s) => s.item)
      .filter((id) => !items.some((i) => i.id === id)),
  ];
  return order.flatMap((item) => {
    const row = states.find((s) => s.item === item)?.current;
    if (!row) return [];
    return [
      {
        item,
        title: items.find((i) => i.id === item)?.title,
        round: row.round,
        work: row.id,
        harness: row.harness,
        result: row.result,
        reason: row.reason,
        branch: row.worktree?.branch ?? null,
        worktree: row.worktree?.path ?? null,
        commit: row.commit ?? null,
        summary:
          resultSummary(workPath(dir, graphId, row.id, 'result.json')) ??
          graph.nodes[node].evidence?.find((e) => e.work === row.id)?.summary,
        tokens: row.tokens,
        minutes: row.minutes,
      },
    ];
  });
}
export function formatSwarm(rows: ReturnType<typeof collectSwarm>) {
  const width = Math.max(4, ...rows.map((r) => r.item.length));
  const delivered = rows.filter((r) => r.result === 'delivered').length;
  const failed = rows.filter(
    (r) => r.result === 'failed' || r.result === 'stopped',
  ).length;
  const unknown = rows.filter((r) => r.tokens === null).length;
  const tokens = rows.reduce((n, r) => n + (r.tokens ?? 0), 0);
  return [
    ...rows.map(
      (r) =>
        `${r.item.padEnd(width)}  r${r.round}  ${r.harness.padEnd(12)}  ${r.result.padEnd(9)}  ${r.branch ?? '-'}${r.reason ? `  ${r.reason.replace(/[\r\n]/g, ' ')}` : ''}`,
    ),
    `${delivered} delivered · ${failed} failed · tokens ${tokens.toLocaleString('en-US')}${unknown ? ` +${unknown} unknown` : ''}`,
  ].join('\n');
}
