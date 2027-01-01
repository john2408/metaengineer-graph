import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './helpers.js';
import { installExample } from '../src/core/examples.js';
import {
  decideGate,
  openGate,
  readGraph,
  setNode,
} from '../src/core/graphs.js';
import { turnOn } from '../src/core/autonomy.js';
import { readJson, writeJson } from '../src/core/files.js';
import { agentId, createLedgerMirror } from '../src/core/mirror.js';
import {
  assertGitVersion,
  joinSwarm,
  mergeJoin,
  readJoin,
  throughServer,
} from '../src/core/merge.js';
import { recordVerdict } from '../src/core/review.js';
import { listWork, reserveWork, workPath } from '../src/core/work.js';
import {
  addPlannedWorktree,
  createWorktree,
  linkedRepo,
} from '../src/core/worktrees.js';
import type { WorkRow } from '../src/core/types.js';
import { api } from '../src/server/api.js';
import type { SessionRegistry } from '../src/server/terminal.js';
import { writeServerState } from '../src/core/server.js';

const graph = 'swarm-demo';
const node = 'work-items';
const gate = 'approve';
let f: ReturnType<typeof fixture>, dir: string, repo: string;
let mirror: ReturnType<typeof createLedgerMirror>;
const cleanup: (() => void)[] = [];

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
const base = () => git(repo, 'symbolic-ref', '--short', 'HEAD');
const tip = (ref: string) => git(repo, 'rev-parse', ref);

function items(ids: string[]) {
  writeJson(
    join(dir, 'join-items.json'),
    ids.map((id) => ({ id, title: `Item ${id}`, brief: `Write ${id}` })),
  );
  setNode(dir, graph, node, {
    swarm: {
      items: 'file:join-items.json',
      harnesses: ['fake'],
      reviewer: 'codex',
    },
  });
}
function save(row: WorkRow) {
  writeJson(workPath(dir, graph, row.id), row);
  return row;
}
/** A delivered implement round with one commit on its own worktree branch. */
function deliver(item: string, files: Record<string, string>, round = 1) {
  const row = reserveWork(dir, graph, {
    node,
    item,
    round,
    kind: 'implement',
    harness: 'fake',
    brief: `Write ${item}`,
    branchPrefix: `swarm/${node}/`,
  });
  const worktree = createWorktree(dir, item, undefined, `swarm/${node}/`);
  return commitOn(row, worktree, files);
}
function commitOn(
  row: WorkRow,
  worktree: NonNullable<WorkRow['worktree']>,
  files: Record<string, string>,
) {
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(worktree.path, name), content);
  git(worktree.path, 'add', '-A');
  git(worktree.path, 'commit', '-q', '-m', `${row.item} round ${row.round}`);
  return save({
    ...row,
    worktree,
    result: 'delivered',
    commit: git(worktree.path, 'rev-parse', 'HEAD'),
    finishedAt: new Date().toISOString(),
  });
}
/** A GO verdict for the row's commit, written through the single writer. */
function verify(row: WorkRow, head = row.commit!) {
  mirror.sync(dir);
  expect(
    recordVerdict(mirror, dir, {
      agent: agentId(graph, row.id),
      reviewer_agent: agentId(graph, `w-${row.id.slice(2, 8)}ff`),
      head_sha: head,
      verdict: 'GO',
      file: null,
      at: new Date().toISOString(),
    }),
  ).toBeUndefined();
}
const show = (ref: string, file: string) =>
  spawnSync('git', ['-C', repo, 'show', `${ref}:${file}`], {
    encoding: 'utf8',
  });

beforeEach(() => {
  f = fixture();
  installExample(f.home, 'swarm-demo');
  dir = join(f.home, 'swarm-demo');
  repo = linkedRepo(dir).path;
  mirror = createLedgerMirror({ log: () => {} });
});
afterEach(() => {
  for (const done of cleanup.splice(0)) done();
  mirror.close();
  f.cleanup();
});

it('joins only verified items at their reviewed commits, in items order', () => {
  items(['alpha', 'beta', 'gamma', 'delta']);
  const before = tip(base());
  // Delivered out of file order; the join still follows the items file.
  const delta = deliver('delta', { 'delta.html': 'delta' });
  const alpha = deliver('alpha', { 'alpha.html': 'alpha' });
  deliver('beta', { 'beta.html': 'beta' }); // delivered, never reviewed
  const gamma = deliver('gamma', { 'gamma.html': 'gamma' });
  verify(alpha);
  verify(gamma);
  verify(delta);
  // delta's branch moves after its GO: the new commit is unreviewed.
  commitOn({ ...delta, round: 1 }, delta.worktree!, {
    'delta.html': 'changed',
  });
  save(delta);
  const record = joinSwarm(dir, graph, node);
  expect(record).toMatchObject({
    id: 1,
    node,
    base: base(),
    baseSha: before,
    target: base(),
    branch: `swarm/${node}/join-1`,
    complete: true,
  });
  expect(record.items.map((i) => [i.item, i.result])).toEqual([
    ['alpha', 'merged'],
    ['beta', 'skipped'],
    ['gamma', 'merged'],
    ['delta', 'skipped'],
  ]);
  expect(record.items[1].reason).toMatch(/not verified/);
  expect(record.items[3].reason).toMatch(/branch moved/);
  expect(tip(record.branch)).toBe(record.head);
  expect(show(record.branch, 'alpha.html').stdout).toBe('alpha');
  expect(show(record.branch, 'gamma.html').stdout).toBe('gamma');
  expect(show(record.branch, 'beta.html').status).not.toBe(0);
  expect(show(record.branch, 'delta.html').status).not.toBe(0);
  // Exact reviewed commits are in the history; the base itself is untouched.
  for (const row of [alpha, gamma])
    expect(
      spawnSync('git', [
        '-C',
        repo,
        'merge-base',
        '--is-ancestor',
        row.commit!,
        record.head,
      ]).status,
    ).toBe(0);
  expect(tip(base())).toBe(before);
  expect(readJoin(dir, graph, 1)).toEqual(record);
  const state = readGraph(dir, graph);
  expect(state.nodes[node].evidence?.at(-1)).toMatchObject({
    ok: true,
    link: `work/${graph}/join-1.json`,
  });
  expect(state.nodes[node].evidence?.at(-1)?.summary).toContain(record.head);
  expect(state.events.at(-2)).toMatchObject({
    type: 'join',
    node,
    join: 1,
    head: record.head,
  });
  // Joining again gives a new record and branch; nothing is overwritten.
  expect(joinSwarm(dir, graph, node)).toMatchObject({
    id: 2,
    head: record.head,
    branch: `swarm/${node}/join-2`,
  });
});

it('refuses a join without verified items', () => {
  items(['alpha']);
  deliver('alpha', { 'alpha.html': 'alpha' });
  expect(() => joinSwarm(dir, graph, node)).toThrow(/No verified items/);
  expect(() => joinSwarm(dir, graph, 'approve')).toThrow(/no swarm/);
});

it('turns a merge conflict into a worker round that is reviewed and joined again', async () => {
  items(['left', 'right']);
  turnOn(dir, graph);
  const left = deliver('left', { 'page.html': 'left' });
  const right = deliver('right', { 'page.html': 'right' });
  verify(left);
  verify(right);
  const first = joinSwarm(dir, graph, node);
  expect(first.complete).toBe(false);
  expect(first.items.map((i) => [i.item, i.result])).toEqual([
    ['left', 'merged'],
    ['right', 'conflict'],
  ]);
  expect(first.items[1].conflicts).toEqual(['page.html']);
  // left fast-forwards: the integration head is its reviewed commit.
  expect(first.head).toBe(left.commit);
  expect(readGraph(dir, graph).autonomy?.on).toBe(true);
  // The conflict is a new implement round on a branch at the integration head.
  const conflict = listWork(dir, graph).find(
    (r) => r.id === first.items[1].conflictWork,
  )!;
  expect(conflict).toMatchObject({
    node,
    item: 'right',
    round: 2,
    kind: 'implement',
    harness: 'fake',
    result: 'queued',
    conflictOf: 1,
  });
  expect(conflict.worktree!.base).toBe(right.worktree!.base);
  expect(tip(conflict.worktree!.branch)).toBe(first.head);
  expect(conflict.brief).toContain('conflicts in page.html');
  expect(conflict.brief).toContain(right.commit!);
  // An incomplete join can never be approved.
  expect(() => openGate(dir, graph, gate, undefined, 1)).toThrow(
    /has conflicts/,
  );
  // The worker resolves it on that branch (the launcher's checkout), then GO.
  await addPlannedWorktree(dir, conflict.worktree!);
  const resolved = commitOn(conflict, conflict.worktree!, {
    'page.html': 'left and right',
  });
  verify(resolved);
  const second = joinSwarm(dir, graph, node);
  expect(second.complete).toBe(true);
  expect(second.items.map((i) => i.result)).toEqual(['merged', 'merged']);
  expect(second.head).toBe(resolved.commit);
  expect(show(second.branch, 'page.html').stdout).toBe('left and right');
});

it('merges only the UI-approved join, at the approved head on an unmoved base', () => {
  items(['alpha', 'gamma']);
  const before = tip(base());
  const alpha = deliver('alpha', { 'alpha.html': 'alpha' });
  const gamma = deliver('gamma', { 'gamma.html': 'gamma' });
  verify(alpha);
  verify(gamma);
  const record = joinSwarm(dir, graph, node);
  // A gate without a join, or not approved, never merges.
  openGate(dir, graph, gate);
  expect(() => mergeJoin(dir, graph, gate)).toThrow(/not opened with a join/);
  const opened = openGate(dir, graph, gate, undefined, record.id);
  expect(opened.join).toMatchObject({ id: 1, head: record.head });
  expect(() => mergeJoin(dir, graph, gate)).toThrow(/not approved/);
  expect(() => mergeJoin(dir, graph, node)).toThrow(/must be human/);
  // A decision written into the graph file by hand is not a UI approval.
  const metaPath = join(dir, 'graphs', `${graph}.json`);
  const meta = readJson<{ nodes: Record<string, Record<string, unknown>> }>(
    metaPath,
  );
  const stored = meta.nodes[gate];
  writeJson(metaPath, {
    ...meta,
    nodes: {
      ...meta.nodes,
      [gate]: {
        ...stored,
        status: 'done',
        decision: { decision: 'approved', decidedAt: new Date().toISOString() },
      },
    },
  });
  expect(() => mergeJoin(dir, graph, gate)).toThrow(/no UI approval/);
  writeJson(metaPath, meta);
  decideGate(dir, graph, gate, 'approved');

  // Head moved after approval: refused.
  const moved = git(
    repo,
    'commit-tree',
    `${record.head}^{tree}`,
    '-p',
    record.head,
    '-m',
    'extra',
  );
  git(repo, 'update-ref', `refs/heads/${record.branch}`, moved);
  expect(() => mergeJoin(dir, graph, gate)).toThrow(
    /integration branch .* moved/,
  );
  git(repo, 'update-ref', `refs/heads/${record.branch}`, record.head);
  // Base moved after approval: refused.
  writeFileSync(join(repo, 'other.html'), 'other');
  git(repo, 'add', 'other.html');
  git(repo, 'commit', '-q', '-m', 'someone else');
  expect(() => mergeJoin(dir, graph, gate)).toThrow(/base .* moved/);
  git(repo, 'reset', '-q', '--hard', before);
  // A dirty checkout of the base is never merged into.
  writeFileSync(join(repo, 'index.html'), 'local edit');
  expect(() => mergeJoin(dir, graph, gate)).toThrow(/uncommitted changes/);
  git(repo, 'checkout', '-q', '--', 'index.html');

  const merged = mergeJoin(dir, graph, gate);
  expect(merged.already).toBe(false);
  expect(tip(base())).toBe(record.head);
  expect(readFileSync(join(repo, 'alpha.html'), 'utf8')).toBe('alpha');
  expect(git(repo, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  expect(git(repo, 'remote')).toBe('');
  expect(readJoin(dir, graph, 1).mergedAt).toBeTruthy();
  const state = readGraph(dir, graph);
  expect(state.events.filter((e) => e.type === 'merge')).toMatchObject([
    { node: gate, join: 1, head: record.head, by: 'mg' },
  ]);
  expect(state.nodes[gate].evidence?.at(-1)?.summary).toMatch(
    /nothing was pushed/,
  );
  // Idempotent; a reopened gate for a merged join is refused.
  expect(mergeJoin(dir, graph, gate).already).toBe(true);
  expect(() => openGate(dir, graph, gate, undefined, 1)).toThrow(
    /already merged/,
  );
});

it('refuses to open the gate once the base moved, and fast-forwards an unchecked-out base by compare-and-swap', () => {
  items(['alpha']);
  const alpha = deliver('alpha', { 'alpha.html': 'alpha' });
  verify(alpha);
  const record = joinSwarm(dir, graph, node);
  const target = base();
  const before = tip(target);
  git(repo, 'checkout', '-q', '--detach');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'detached');
  git(repo, 'update-ref', `refs/heads/${target}`, tip('HEAD'));
  expect(() => openGate(dir, graph, gate, undefined, record.id)).toThrow(
    /base .* moved/,
  );
  git(repo, 'update-ref', `refs/heads/${target}`, before);
  openGate(dir, graph, gate, undefined, record.id);
  decideGate(dir, graph, gate, 'approved');
  expect(mergeJoin(dir, graph, gate).already).toBe(false);
  expect(tip(target)).toBe(alpha.commit);
});

it('runs join and merge through the running server, and refuses workers', async () => {
  items(['alpha']);
  const alpha = deliver('alpha', { 'alpha.html': 'alpha' });
  verify(alpha);
  const calls: string[] = [];
  const token = 'test-token';
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    calls.push(`${request.method} ${url.pathname}`);
    if (request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end('{}');
      return;
    }
    void api(
      request,
      response,
      url,
      f.home,
      {} as SessionRegistry,
      { kind: 'local', hostname: 'test', reason: 'Test' },
      mirror,
    ).catch((error: Error) =>
      response.writeHead(400).end(JSON.stringify({ error: error.message })),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as { port: number };
  writeServerState(f.home, {
    pid: process.pid,
    origin: `http://127.0.0.1:${port}`,
    token,
    startedAt: new Date().toISOString(),
  });
  const route = `graphs/${graph}/nodes/${node}/join`;
  const record = await throughServer(dir, route, () => {
    throw new Error('ran locally');
  });
  expect(record).toMatchObject({ id: 1, complete: true });
  expect(calls).toContain(`POST /api/products/${graph}/${route}`);
  openGate(dir, graph, gate, undefined, 1);
  await expect(
    throughServer(dir, `graphs/${graph}/nodes/${gate}/merge`, () => 0),
  ).rejects.toThrow(/not approved/);

  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        resolve('node_modules/tsx/dist/loader.mjs'),
        resolve('src/cli/index.ts'),
        ...args,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, METAENGINEER_HOME: f.home, MG_WORK: 'w-1' },
      },
    );
  for (const args of [
    ['merge', gate],
    ['swarm', 'join', node],
  ]) {
    const out = cli(...args);
    expect(out.status).toBe(1);
    expect(out.stderr).toMatch(/workers cannot run/);
  }
});

it('stops autonomy with a reason when a conflict round conflicts again', async () => {
  items(['left', 'extra', 'right']);
  turnOn(dir, graph);
  const left = deliver('left', { 'page.html': 'left' });
  const right = deliver('right', { 'page.html': 'right' });
  verify(left);
  verify(right);
  const first = joinSwarm(dir, graph, node);
  const conflict = listWork(dir, graph).find(
    (r) => r.id === first.items.find((i) => i.item === 'right')!.conflictWork,
  )!;
  await addPlannedWorktree(dir, conflict.worktree!);
  verify(
    commitOn(conflict, conflict.worktree!, {
      'page.html': 'left and right',
      'other.html': 'right',
    }),
  );
  // A new item, joined before right, adds the same file differently.
  verify(deliver('extra', { 'other.html': 'extra' }));
  const count = listWork(dir, graph).length;
  const second = joinSwarm(dir, graph, node);
  expect(second.complete).toBe(false);
  expect(second.items.map((i) => [i.item, i.result])).toEqual([
    ['left', 'merged'],
    ['extra', 'merged'],
    ['right', 'conflict'],
  ]);
  const entry = second.items[2];
  expect(entry.reason).toMatch(/second conflict/);
  expect(entry.conflictWork).toBeUndefined();
  // No third round is queued; a human decides.
  expect(listWork(dir, graph)).toHaveLength(count);
  const autonomy = readGraph(dir, graph).autonomy!;
  expect(autonomy.on).toBe(false);
  expect(autonomy.stoppedReason).toMatch(/right conflicted again in join 2/);
});

it('refuses git older than 2.38 with a clear error', () => {
  expect(() => assertGitVersion('git version 2.37.1')).toThrow(
    /needs git 2.38 or later \(found: git version 2.37.1\)/,
  );
  expect(() => assertGitVersion('git version 2.38.0')).not.toThrow();
  expect(() => assertGitVersion('git version 3.0.0')).not.toThrow();
});
