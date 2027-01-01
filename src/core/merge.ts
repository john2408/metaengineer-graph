import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { turnOffLocked } from './autonomy.js';
import {
  isMissing,
  readJson,
  safePath,
  validateId,
  writeJson,
} from './files.js';
import { addEvidence, appendEvent, readGraph } from './graphs.js';
import { withGraphLock } from './lock.js';
import { agentId } from './mirror.js';
import { listVerdicts, verifiedWork } from './review.js';
import { serverStatus, unresponsiveMessage, withStartLock } from './server.js';
import { readSwarmItems, swarmItems } from './swarm.js';
import type { GateJoin, Graph, WorkRow } from './types.js';
import { listWork, reserveWorkLocked } from './work.js';
import { commitOf, linkedRepo, planWorktree } from './worktrees.js';

/**
 * Join and local merge (plan §6). `joinSwarm` builds one integration branch
 * from the recorded base with only the items whose current implement row is
 * verified (GO in the ledger) at that exact commit, in items-file order. The
 * merges are object-level (`git merge-tree`, `commit-tree`, `update-ref`):
 * no checkout is touched. A conflicting item becomes a new worker round on a
 * branch at the integration head, with a conflict-resolution brief; it is
 * reviewed like any other round. `mergeJoin` fast-forwards the local base
 * branch to a join's head only after the gate opened with that join was
 * approved in the UI, with base and head unchanged. It never pushes.
 */
export interface JoinItem {
  item: string;
  work: string;
  commit: string | null;
  result: 'merged' | 'conflict' | 'skipped';
  reason?: string;
  conflicts?: string[];
  /** The conflict-resolution round queued for this item. */
  conflictWork?: string;
}
export interface JoinRecord {
  id: number;
  graph: string;
  node: string;
  repo: string;
  /** The base ref the items were branched from, e.g. origin/main or main. */
  base: string;
  baseSha: string;
  /** The local branch a merge fast-forwards (base without origin/). */
  target: string;
  branch: string;
  head: string;
  /** True when every verified item merged without conflict. */
  complete: boolean;
  items: JoinItem[];
  createdAt: string;
  mergedAt?: string;
}

const IDENTITY = ['MetaEngineer Graph', 'mg@localhost'] as const;

function run(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const out = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: env ?? process.env,
  });
  if (out.error) throw out.error;
  return { status: out.status, stdout: out.stdout.trim(), stderr: out.stderr };
}
function git(cwd: string, ...args: string[]) {
  const out = run(cwd, args);
  if (out.status !== 0)
    throw new Error(`git ${args[0]} failed: ${out.stderr.trim()}`);
  return out.stdout;
}
const isAncestor = (repo: string, a: string, b: string) =>
  run(repo, ['merge-base', '--is-ancestor', a, b]).status === 0;

export function joinPath(dir: string, graph: string, id: number) {
  validateId(graph);
  if (!Number.isInteger(id) || id < 1) throw new Error('Invalid join number');
  return safePath(dir, 'work', graph, `join-${id}.json`);
}
export function readJoin(dir: string, graph: string, id: number): JoinRecord {
  try {
    const record = readJson<JoinRecord>(joinPath(dir, graph, id));
    if (record.id !== id || record.graph !== graph)
      throw new Error('Join record does not match its file');
    return record;
  } catch (error) {
    if (isMissing(error)) throw new Error(`Unknown join: ${id}`);
    throw error;
  }
}
function nextJoin(dir: string, graph: string) {
  let names: string[] = [];
  try {
    names = readdirSync(safePath(dir, 'work', graph));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return (
    Math.max(
      0,
      ...names.map((n) => Number(/^join-([1-9]\d*)\.json$/.exec(n)?.[1] ?? 0)),
    ) + 1
  );
}
/** Stable, readable order: the items file, then items that left it by id. */
function joinOrder(dir: string, source: string, items: string[]) {
  let listed: string[] = [];
  try {
    listed = readSwarmItems(dir, source).map((i) => i.id);
  } catch {
    /* An unreadable items file leaves the id order. */
  }
  return [
    ...listed.filter((id) => items.includes(id)),
    ...items.filter((id) => !listed.includes(id)).sort(),
  ];
}
function commitEnv(repo: string): NodeJS.ProcessEnv {
  // The user's identity when configured; a neutral one otherwise.
  if (run(repo, ['config', 'user.email']).stdout) return { ...process.env };
  return {
    ...process.env,
    GIT_AUTHOR_NAME: IDENTITY[0],
    GIT_AUTHOR_EMAIL: IDENTITY[1],
    GIT_COMMITTER_NAME: IDENTITY[0],
    GIT_COMMITTER_EMAIL: IDENTITY[1],
  };
}
/** `git merge-tree --write-tree` arrived in git 2.38. */
export function assertGitVersion(version = git('.', 'version')) {
  const [major, minor] = (/(\d+)\.(\d+)/.exec(version) ?? [])
    .slice(1)
    .map(Number);
  if (!(major > 2 || (major === 2 && minor >= 38)))
    throw new Error(
      `mg swarm join needs git 2.38 or later (found: ${version.trim() || 'unknown'})`,
    );
}
/** Merge `commit` onto `head` without a checkout: the new head or conflicts. */
function mergeOnto(
  repo: string,
  head: string,
  commit: string,
  message: string,
): { head: string } | { conflicts: string[] } {
  if (isAncestor(repo, commit, head)) return { head };
  if (isAncestor(repo, head, commit)) return { head: commit };
  const out = run(repo, [
    'merge-tree',
    '--write-tree',
    '--name-only',
    '--no-messages',
    head,
    commit,
  ]);
  const [tree, ...files] = out.stdout.split('\n').filter(Boolean);
  if (out.status === 1) return { conflicts: files };
  if (out.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree ?? ''))
    throw new Error(`git merge-tree failed: ${out.stderr.trim()}`);
  // Dated by its parents, so the same inputs always give the same head.
  const date = `@${Math.max(
    ...[head, commit].map((c) =>
      Number(git(repo, 'log', '-1', '--format=%ct', c)),
    ),
  )} +0000`;
  const made = run(
    repo,
    ['commit-tree', tree, '-p', head, '-p', commit, '-m', message],
    { ...commitEnv(repo), GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  );
  if (made.status !== 0)
    throw new Error(`git commit-tree failed: ${made.stderr.trim()}`);
  return { head: made.stdout };
}
function swarmConfig(graph: Graph, node: string) {
  validateId(node);
  if (!Object.hasOwn(graph.nodes, node))
    throw new Error(`Unknown node: ${node}`);
  const swarm = graph.nodes[node].swarm;
  if (!swarm) throw new Error(`Node ${node} has no swarm configuration`);
  return swarm;
}
function conflictBrief(
  row: WorkRow,
  round: number,
  join: number,
  head: string,
  conflicts: string[],
  title: string,
  original: string,
) {
  return `${title}\nItem: ${row.item}; round: ${round}\n\nJoin ${join} could not merge this item's verified commit ${row.commit} onto the integration branch: conflicts in ${conflicts.join(', ') || '(unknown files)'}.\nYour worktree starts at the integration head ${head}, which already holds the other items. Re-apply this item's change on top of it (read it with git show ${row.commit} or git diff ${row.commit}^ ${row.commit}) and resolve the conflicts so both changes keep working. Your result is reviewed again before the next join.\n\nOriginal brief\n${original}\n\nWorker rule: edit only files in your worktree; write .mg/result.json with { summary, evidence: [{summary, ok}] }; do not commit; do not run mg.\n`;
}

/** Build the integration branch for a swarm node (the server calls this). */
export function joinSwarm(dir: string, graphId: string, node: string) {
  const record = withGraphLock(dir, graphId, () => {
    const graph = readGraph(dir, graphId);
    const config = swarmConfig(graph, node);
    const rows = listWork(dir, graphId);
    const states = swarmItems(rows, node);
    const verified = verifiedWork(dir);
    const go = new Map<string, Set<string>>();
    for (const v of listVerdicts(dir, graphId))
      if (v.verdict === 'GO')
        go.set(v.agent, (go.get(v.agent) ?? new Set()).add(v.head_sha));
    let specs: ReturnType<typeof readSwarmItems> = [];
    try {
      specs = readSwarmItems(dir, config.items);
    } catch {
      /* Conflict briefs then carry no original brief. */
    }
    const items: JoinItem[] = [];
    const candidates: WorkRow[] = [];
    for (const item of joinOrder(
      dir,
      config.items,
      states.map((s) => s.item),
    )) {
      const row = states.find((s) => s.item === item)!.current;
      const skip = (reason: string) =>
        items.push({
          item,
          work: row.id,
          commit: row.commit ?? null,
          result: 'skipped',
          reason,
        });
      if (row.result !== 'delivered' || !row.commit || !row.worktree)
        skip(`not delivered (${row.result})`);
      else if (!verified.has(agentId(graphId, row.id)))
        skip('not verified: no GO for the current round');
      else if (!go.get(agentId(graphId, row.id))?.has(row.commit))
        skip('the GO verdict names another commit');
      else candidates.push(row);
    }
    if (!candidates.length) throw new Error('No verified items to join');
    const repoName = candidates[0].worktree!.repo;
    const base = candidates[0].worktree!.base;
    if (candidates.some((r) => r.worktree!.repo !== repoName))
      throw new Error('Verified items are in different repositories');
    if (candidates.some((r) => r.worktree!.base !== base))
      throw new Error('Verified items were branched from different bases');
    const repo = linkedRepo(dir, repoName).path;
    const baseSha = commitOf(repo, base);
    if (!baseSha) throw new Error(`Base ${base} does not resolve to a commit`);
    const target = base.replace(/^origin\//, '');
    if (commitOf(repo, `refs/heads/${target}`) !== baseSha)
      throw new Error(
        `Local branch ${target} is not at ${base} (${baseSha}); bring it to the base first`,
      );
    let id = nextJoin(dir, graphId);
    while (
      commitOf(repo, `refs/heads/${config.branchPrefix}join-${id}`) ||
      existsSync(joinPath(dir, graphId, id))
    )
      id++;
    const branch = `${config.branchPrefix}join-${id}`;
    git(repo, 'check-ref-format', '--branch', branch);
    assertGitVersion();
    let head = baseSha;
    const conflicted: { row: WorkRow; conflicts: string[] }[] = [];
    for (const row of candidates) {
      const entry: JoinItem = {
        item: row.item,
        work: row.id,
        commit: row.commit!,
        result: 'merged',
      };
      // The reviewed commit, never the branch name: a moved branch is unreviewed.
      if (commitOf(repo, `refs/heads/${row.worktree!.branch}`) !== row.commit) {
        entry.result = 'skipped';
        entry.reason = 'the branch moved after its review';
      } else if (!isAncestor(repo, baseSha, row.commit!)) {
        entry.result = 'skipped';
        entry.reason = `the commit does not contain the base ${baseSha}`;
      } else {
        const merged = mergeOnto(
          repo,
          head,
          row.commit!,
          `Join ${row.item} (${row.id}) at ${row.commit}`,
        );
        if ('head' in merged) head = merged.head;
        else {
          entry.result = 'conflict';
          entry.conflicts = merged.conflicts;
          conflicted.push({ row, conflicts: merged.conflicts });
        }
      }
      items.push(entry);
    }
    // Report in join order (skipped items were listed first).
    const order = joinOrder(
      dir,
      config.items,
      states.map((s) => s.item),
    );
    items.sort((a, b) => order.indexOf(a.item) - order.indexOf(b.item));
    // Create the branch only if it does not exist (empty old value).
    git(repo, 'update-ref', `refs/heads/${branch}`, head, '');
    const stops: string[] = [];
    for (const { row, conflicts } of conflicted) {
      const entry = items.find((i) => i.item === row.item)!;
      if (row.conflictOf !== undefined) {
        // A conflict round that conflicts again goes to a human.
        entry.reason = 'second conflict; a human resolves it';
        stops.push(`${row.item} conflicted again in join ${id}`);
        continue;
      }
      const spec = specs.find((s) => s.id === row.item);
      const round = row.round + 1;
      const worktree = {
        ...planWorktree(
          dir,
          `${row.item} conflict ${id}`,
          repoName,
          row.branchPrefix,
          Infinity,
        ),
        base,
      };
      // The launcher checks this existing branch out: it starts at the head.
      git(repo, 'update-ref', `refs/heads/${worktree.branch}`, head, '');
      const queued = reserveWorkLocked(dir, graphId, {
        node,
        item: row.item,
        round,
        kind: 'implement',
        harness: row.harness,
        ...(row.model ? { model: row.model } : {}),
        repo: repoName,
        branchPrefix: row.branchPrefix,
        ...(row.paths ? { paths: row.paths } : {}),
        worktree,
        conflictOf: id,
        brief: conflictBrief(
          row,
          round,
          id,
          head,
          conflicts,
          spec?.title ?? row.item,
          spec?.brief ?? '',
        ),
      });
      entry.conflictWork = queued.id;
    }
    const record: JoinRecord = {
      id,
      graph: graphId,
      node,
      repo: repoName,
      base,
      baseSha,
      target,
      branch,
      head,
      complete: !conflicted.length,
      items,
      createdAt: new Date().toISOString(),
    };
    writeJson(joinPath(dir, graphId, id), record);
    if (stops.length)
      turnOffLocked(
        dir,
        graph,
        `Join ${id}: ${stops.join('; ')}`,
        'supervisor',
      );
    appendEvent(dir, graphId, {
      ts: record.createdAt,
      type: 'join',
      by: 'mg',
      node,
      join: id,
      head,
      ok: record.complete,
      summary: joinSummary(record),
    });
    return record;
  });
  addEvidence(dir, graphId, node, joinSummary(record), {
    ok: record.complete,
    link: `work/${graphId}/join-${record.id}.json`,
  });
  return record;
}
function joinSummary(r: JoinRecord) {
  const count = (result: JoinItem['result']) =>
    r.items.filter((i) => i.result === result).length;
  return `Join ${r.id}: ${count('merged')} merged, ${count('conflict')} conflict, ${count('skipped')} skipped on ${r.branch} at ${r.head} (base ${r.base} ${r.baseSha})`;
}

/** Why a join cannot be approved now, or undefined: base and head unchanged. */
function drift(dir: string, join: GateJoin | JoinRecord) {
  const repo = linkedRepo(dir, join.repo).path;
  if (commitOf(repo, `refs/heads/${join.branch}`) !== join.head)
    return `the integration branch ${join.branch} moved from ${join.head}; join again and reopen the gate`;
  if (commitOf(repo, join.base) !== join.baseSha)
    return `the base ${join.base} moved from ${join.baseSha}; join again on the new base and reopen the gate`;
  if (commitOf(repo, `refs/heads/${join.target}`) !== join.baseSha)
    return `the local branch ${join.target} moved from ${join.baseSha}; join again and reopen the gate`;
}
/** The gate state for `mg gate open <gate> --join <n>` (graph lock held). */
export function gateJoin(dir: string, graph: string, id: number): GateJoin {
  const record = readJoin(dir, graph, id);
  if (!record.complete)
    throw new Error(
      `Join ${id} has conflicts; resolve them and join again before opening the gate`,
    );
  if (!record.items.some((i) => i.result === 'merged'))
    throw new Error(`Join ${id} merged no items`);
  if (record.mergedAt) throw new Error(`Join ${id} is already merged`);
  const moved = drift(dir, record);
  if (moved) throw new Error(`Cannot open the gate: ${moved}`);
  const { node, repo, branch, head, base, baseSha, target } = record;
  return { id, node, repo, branch, head, base, baseSha, target };
}

/**
 * The checkout that has `branch` checked out, if any. A checked-out base is
 * fast-forwarded with git merge --ff-only there (it must be clean); otherwise
 * the ref moves with a compare-and-swap update-ref.
 */
function checkoutOf(repo: string, branch: string) {
  let path: string | undefined;
  for (const line of git(repo, 'worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
}

/** Merge the approved join into its local base (the server calls this). */
export function mergeJoin(dir: string, graphId: string, gate: string) {
  validateId(gate);
  const result = withGraphLock(dir, graphId, () => {
    const graph = readGraph(dir, graphId);
    if (!Object.hasOwn(graph.nodes, gate))
      throw new Error(`Unknown node: ${gate}`);
    const node = graph.nodes[gate];
    if (node.owner !== 'human') throw new Error('The merge gate must be human');
    const join = node.join;
    if (!join)
      throw new Error(
        `Gate ${gate} was not opened with a join; use mg gate open ${gate} --join <n>`,
      );
    if (node.decision?.decision !== 'approved' || node.status !== 'done')
      throw new Error(`Gate ${gate} is not approved`);
    // Merging is irreversible: only a decision made in the UI counts, and
    // only one made after the gate opened with this join.
    const events = graph.events.filter((e) => e.node === gate);
    const opened = events.filter((e) => e.type === 'gate_open').at(-1);
    const decided = events.filter((e) => e.type === 'decision').at(-1);
    if (
      !opened ||
      !decided ||
      decided.by !== 'ui' ||
      decided.status !== 'done' ||
      events.indexOf(decided) < events.indexOf(opened)
    )
      throw new Error(`Gate ${gate} has no UI approval after it was opened`);
    const record = readJoin(dir, graphId, join.id);
    for (const key of [
      'node',
      'repo',
      'branch',
      'head',
      'base',
      'baseSha',
      'target',
    ] as const)
      if (record[key] !== join[key])
        throw new Error(`Join ${join.id} no longer matches the approved gate`);
    const repo = linkedRepo(dir, join.repo).path;
    if (record.mergedAt) {
      if (commitOf(repo, `refs/heads/${join.target}`) !== join.head)
        throw new Error(`Join ${join.id} was merged, but ${join.target} moved`);
      return { record, already: true };
    }
    const moved = drift(dir, join);
    if (moved) throw new Error(`Refusing to merge: ${moved}`);
    if (!isAncestor(repo, join.baseSha, join.head))
      throw new Error('The integration head does not contain the base');
    const checkout = checkoutOf(repo, join.target);
    if (checkout) {
      if (git(checkout, 'status', '--porcelain', '--untracked-files=no'))
        throw new Error(
          `Refusing to merge: ${checkout} (branch ${join.target}) has uncommitted changes`,
        );
      git(checkout, 'merge', '--ff-only', '--quiet', join.head);
    } else
      git(
        repo,
        'update-ref',
        `refs/heads/${join.target}`,
        join.head,
        join.baseSha,
      );
    if (commitOf(repo, `refs/heads/${join.target}`) !== join.head)
      throw new Error(`Merge of join ${join.id} did not move ${join.target}`);
    record.mergedAt = new Date().toISOString();
    writeJson(joinPath(dir, graphId, join.id), record);
    appendEvent(dir, graphId, {
      ts: record.mergedAt,
      type: 'merge',
      by: 'mg',
      node: gate,
      join: join.id,
      head: join.head,
      ok: true,
      summary: `Merged join ${join.id} into ${join.target}`,
    });
    return { record, already: false };
  });
  if (!result.already)
    addEvidence(
      dir,
      graphId,
      gate,
      `Merged join ${result.record.id} (${result.record.head}) into local ${result.record.target}; nothing was pushed`,
      { ok: true },
    );
  return result;
}

/**
 * Run a join or merge the way `mg ledger rebuild` runs: holding the server
 * start lock, through the running server (which executes it), else locally.
 */
export async function throughServer<T>(
  dir: string,
  route: string,
  local: () => T,
): Promise<T> {
  const home = dirname(dir);
  return withStartLock(home, async () => {
    const found = await serverStatus(home);
    if (found.status === 'unresponsive')
      throw new Error(unresponsiveMessage(home, found.state));
    if (found.status !== 'running') return local();
    const { state } = found;
    const response = await fetch(
      `${state.origin}/api/products/${encodeURIComponent(basename(dir))}/${route}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${state.token}`,
          origin: state.origin,
          'content-type': 'application/json',
        },
        body: '{}',
        signal: AbortSignal.timeout(120_000),
      },
    );
    const value = (await response.json()) as T & { error?: string };
    if (!response.ok)
      throw new Error(value.error ?? `request failed (${response.status})`);
    return value;
  });
}
