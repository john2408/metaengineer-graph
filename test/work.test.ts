import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  existsSync,
  realpathSync,
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  symlinkSync,
  chmodSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { fixture } from './helpers.js';
import { createProduct, readProduct } from '../src/core/products.js';
import {
  createGraph,
  readGraph,
  writeGraph,
  setGraphArchived,
  deleteGraph,
} from '../src/core/graphs.js';
import { turnOn, checkAutonomy } from '../src/core/autonomy.js';
import { atomicWrite, readJson, writeJson } from '../src/core/files.js';
import { checkWork } from '../src/core/supervise.js';
import * as work from '../src/core/work.js';
import * as worktrees from '../src/core/worktrees.js';
import * as graphs from '../src/core/graphs.js';
import { createWorktree, planWorktree } from '../src/core/worktrees.js';
import * as harnesses from '../src/core/harnesses/index.js';
import { getHarness } from '../src/core/harnesses/index.js';
import {
  reserveWork,
  readWork,
  listWork,
  requestStop,
  assertNoLiveWork,
  processRunning,
  stopAll,
  applyExit,
  workPath,
  processAlive,
  processStartTime,
  processSnapshot,
  type WorkExit,
  type WorkPid,
} from '../src/core/work.js';
import {
  createLauncher,
  workerEnv,
  versionWarning,
} from '../src/server/launcher.js';
import { terminals } from '../src/server/terminal.js';
import type { WorkRow, GraphMeta, TerminalSession } from '../src/core/types.js';

let f: ReturnType<typeof fixture>, dir: string;
let launcher: ReturnType<typeof createLauncher>;
const registries: ReturnType<typeof terminals>[] = [];
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function reserve(
  brief = 'FAKE_WRITE a.txt hello',
  item = 'item-a',
  kind: WorkRow['kind'] = 'implement',
  harness = 'fake',
) {
  return reserveWork(dir, 'work', {
    node: 'a',
    item,
    round: 1,
    kind,
    harness,
    brief,
  });
}
async function poll(check: () => boolean | Promise<boolean>, ms = 12_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('Timed out waiting for worker');
}
async function finish() {
  await poll(async () => {
    await launcher.tick();
    return listWork(dir, 'work').every(
      (r) => !['queued', 'running'].includes(r.result),
    );
  });
}
beforeEach(() => {
  f = fixture();
  git(
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '--no-verify',
    '-m',
    'Initial',
  );
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> gate{Ship?}');
  launcher = createLauncher(f.home, { minuteMs: 1500, graceMs: 300 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  launcher.stop();
  for (const r of registries.splice(0)) r.close();
  // Every spawned group is cleaned even when an assertion fails.
  const root = join(dir, 'work');
  if (existsSync(root))
    for (const graph of readdirSync(root)) {
      if (!existsSync(join(root, graph))) continue;
      for (const file of readdirSync(join(root, graph)).filter((n) =>
        n.endsWith('.pid'),
      )) {
        const p = readJson<WorkPid>(join(root, graph, file));
        if (p.holder)
          try {
            process.kill(-p.holder.pgid, 'SIGKILL');
          } catch {
            /* gone */
          }
        if (processAlive(p.shim))
          try {
            process.kill(p.shim.pid, 'SIGTERM');
          } catch {
            /* gone */
          }
        await poll(() => !processAlive(p.shim), 5000).catch(() => {
          if (processAlive(p.shim)) process.kill(p.shim.pid, 'SIGKILL');
        });
      }
    }
  f.cleanup();
});

it('reserves without starting anything, even on a tick with autonomy off (1, 2, 10)', async () => {
  const row = reserve();
  expect(row).toMatchObject({
    result: 'queued',
    tokens: null,
    minutes: null,
    sandboxed: true,
    branchPrefix: 'swarm/a/',
  });
  expect(row.id).toMatch(/^w-[0-9a-f]{8}$/);
  expect(readFileSync(workPath(dir, 'work', row.id, 'brief.md'), 'utf8')).toBe(
    row.brief,
  );
  await launcher.tick();
  expect(readdirSync(join(dir, 'work/work')).sort()).toEqual(
    [`${row.id}.brief.md`, `${row.id}.json`].sort(),
  );
  expect(existsSync(join(f.repo, '.worktrees'))).toBe(false);
  expect(() => reserve()).toThrow(/already|live/i);
  requestStop(dir, 'work', row.id);
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'stopped',
    reason: 'stopped before start',
  });
});
it('validates reservations and rejects unsafe storage paths (8)', () => {
  const input = {
    node: 'a',
    item: 'item',
    round: 1,
    kind: 'implement' as const,
    harness: 'fake',
    brief: 'hello',
  };
  for (const patch of [
    { node: 'missing' },
    { item: '../bad' },
    { round: 0 },
    { round: 1.5 },
    { kind: 'bad' },
    { brief: ' ' },
    { harness: 'missing' },
  ])
    expect(() =>
      reserveWork(dir, 'work', { ...input, ...patch } as never),
    ).toThrow();
  expect(() => listWork(dir, '../bad')).toThrow();
  expect(() => readWork(dir, 'work', '../bad')).toThrow();
  mkdirSync(join(dir, 'work'));
  symlinkSync(f.repo, join(dir, 'work/work'));
  expect(() => reserve()).toThrow(/Symlink/);
  expect(readdirSync(f.repo)).toEqual(['.git']);
});
it('runs five real workers at parallel two, with one commit and application each (1, 5, 6, 10)', async () => {
  const rows = Array.from({ length: 5 }, (_, i) =>
    reserve(`FAKE_WRITE item-${i}.txt hello ${i}\nFAKE_SLEEP 1`, `item-${i}`),
  );
  turnOn(dir, 'work', { parallel: 2 });
  const sampled: number[] = [];
  await poll(async () => {
    await Promise.all([launcher.tick(), launcher.tick()]);
    const current = listWork(dir, 'work');
    sampled.push(current.filter((r) => r.result === 'running').length);
    expect(sampled.at(-1)).toBeLessThanOrEqual(2);
    return current.every((r) => r.result === 'delivered');
  });
  expect(sampled).toContain(2);
  const done = listWork(dir, 'work');
  expect(new Set(done.map((r) => r.worktree!.path)).size).toBe(5);
  expect(new Set(done.map((r) => r.worktree!.branch)).size).toBe(5);
  for (const [i, row] of rows.entries()) {
    const r = readWork(dir, 'work', row.id);
    expect(git(f.repo, 'show', `${r.commit}:item-${i}.txt`)).toBe(`hello ${i}`);
    expect(
      git(f.repo, 'ls-tree', '-r', '--name-only', r.commit!),
    ).not.toContain('.mg/');
    expect(readJson(workPath(dir, 'work', r.id, 'result.json'))).toMatchObject({
      summary: 'fake run: 1 writes',
    });
    expect(readFileSync(workPath(dir, 'work', r.id, 'log'), 'utf8')).toContain(
      'fake run',
    );
    expect(r.tokens).toBe(1000);
    expect(r.lastOutputAt).toBeTruthy();
    const pid = readJson<WorkPid>(workPath(dir, 'work', r.id, 'pid'));
    expect(pid.holder!.pgid).toBe(pid.holder!.pid);
    expect(pid.shim.pid).not.toBe(pid.holder!.pgid);
  }
  const graph = readGraph(dir, 'work');
  expect(graph.nodes.a.evidence).toHaveLength(5);
  expect(new Set(graph.nodes.a.evidence!.map((e) => e.work)).size).toBe(5);
  expect(graph.autonomy!.used).toMatchObject({
    workers: 5,
    tokens: 5000,
    tokensUnknownRuns: 0,
  });
  expect(
    graph.events
      .filter((e) => e.type === 'work')
      .every((e) => e.status === undefined),
  ).toBe(true);
  expect(checkAutonomy(dir, 'work')).toBeNull();
});
it.each([false, true])(
  'shim alone enforces deadline, ignoring TERM=%s (3, 4)',
  async (ignore) => {
    launcher = createLauncher(f.home, { minuteMs: 1000, graceMs: 300 });
    const row = reserve(
      `${ignore ? 'FAKE_IGNORE_TERM\n' : ''}FAKE_WRITE ready.txt ready\nFAKE_SLEEP 60`,
    );
    turnOn(dir, 'work', { workerMinutes: 1 });
    await launcher.tick();
    launcher.stop(); // No tick until the shim has written its outcome.
    await poll(() => existsSync(workPath(dir, 'work', row.id, 'exit.json')));
    const exit = readJson<{
      reason: string;
      finishedAt: string;
      signal: string | null;
    }>(workPath(dir, 'work', row.id, 'exit.json'));
    const pid = readJson<WorkPid>(workPath(dir, 'work', row.id, 'pid'));
    expect(exit.reason).toBe('deadline');
    if (ignore) expect(exit.signal).toBe('SIGKILL');
    expect(processAlive(pid.harness!)).toBe(false);
    expect(
      readFileSync(
        join(readWork(dir, 'work', row.id).worktree!.path, 'ready.txt'),
        'utf8',
      ),
    ).toBe('ready\n');
    if (ignore)
      expect(
        Date.parse(exit.finishedAt) -
          Date.parse(readWork(dir, 'work', row.id).startedAt!),
      ).toBeGreaterThanOrEqual(1300);
    await launcher.tick();
    expect(readWork(dir, 'work', row.id).result).toBe('stopped');
  },
);
it('does not count .mg as a change and excludes .claude from commits (5)', async () => {
  const empty = reserve('Only a result', 'empty');
  const changed = reserve(
    'FAKE_WRITE .claude/settings.json {}\nFAKE_WRITE a.txt hello',
    'changed',
  );
  turnOn(dir, 'work');
  await finish();
  const no = readWork(dir, 'work', empty.id),
    yes = readWork(dir, 'work', changed.id);
  expect(no).toMatchObject({
    result: 'failed',
    reason: 'no changes',
    commit: null,
  });
  expect(git(f.repo, 'rev-parse', no.worktree!.branch)).toBe(
    git(f.repo, 'rev-parse', 'HEAD'),
  );
  expect(git(f.repo, 'ls-tree', '-r', '--name-only', yes.commit!)).toBe(
    'a.txt',
  );
});
it('review runs never commit and unknown tokens remain unknown (5, 6)', async () => {
  const row = reserve(
    'FAKE_VERDICT GO abc1234\nFAKE_TOKENS none',
    'review',
    'review',
  );
  turnOn(dir, 'work');
  await finish();
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'delivered',
    commit: null,
    tokens: null,
  });
  expect(readGraph(dir, 'work').autonomy!.used).toMatchObject({
    tokens: 0,
    tokensUnknownRuns: 1,
    workers: 1,
  });
});
it('reapplies after graph save without doubling evidence, events or usage; ignores stale exits (6)', async () => {
  const row = reserve();
  turnOn(dir, 'work');
  await finish();
  expect(readWork(dir, 'work', row.id).result).toBe('delivered');
  const before = readGraph(dir, 'work');
  const reset = readWork(dir, 'work', row.id);
  reset.result = 'running';
  delete reset.applied;
  writeJson(workPath(dir, 'work', row.id), reset);
  applyExit(dir, 'work', row.id, getHarness('fake').parse);
  expect(readGraph(dir, 'work').nodes.a.evidence).toEqual(
    before.nodes.a.evidence,
  );
  expect(readGraph(dir, 'work').events).toEqual(before.events);
  expect(readGraph(dir, 'work').autonomy!.used).toEqual(before.autonomy!.used);
  const another = reserve('hello', 'another');
  writeJson(workPath(dir, 'work', another.id, 'exit.json'), {
    launchToken: 'stale',
    code: 0,
    reason: 'done',
  });
  applyExit(dir, 'work', another.id, getHarness('fake').parse);
  expect(readWork(dir, 'work', another.id)).toEqual(another);
});
it('failed spawn leaves a failed row and no pid file (1)', async () => {
  launcher = createLauncher(f.home, { shimPath: join(f.root, 'missing-shim') });
  const row = reserve();
  turnOn(dir, 'work');
  await finish();
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'failed',
    reason: expect.stringMatching(/spawn|shim/i),
  });
  expect(existsSync(workPath(dir, 'work', row.id, 'pid'))).toBe(false);
});
it('refuses unsandboxed before worktree creation, then permits an explicit product opt-in (11)', async () => {
  writeJson(join(dir, 'harnesses.json'), {
    harmless: { argv: ['git', '--version'] },
  });
  const denied = reserve('hello', 'denied', 'classify', 'harmless');
  turnOn(dir, 'work');
  await finish();
  expect(readWork(dir, 'work', denied.id)).toMatchObject({
    result: 'failed',
    reason: expect.stringMatching(/sandbox/i),
  });
  expect(existsSync(join(f.repo, '.worktrees'))).toBe(false);
  writeJson(join(dir, 'product.json'), {
    ...readProduct(dir),
    allowUnsandboxed: true,
  });
  const allowed = reserve('hello', 'allowed', 'classify', 'harmless');
  await finish();
  expect(readWork(dir, 'work', allowed.id).result).toBe('delivered');
  expect(
    readFileSync(workPath(dir, 'work', allowed.id, 'log'), 'utf8'),
  ).toContain('git version');
});
it('sandboxed fake refuses a product write and records the refusal (8, 11)', async () => {
  const row = reserve(
    `FAKE_WRITE ${join(dir, 'escaped')} x\nFAKE_WRITE safe.txt yes`,
  );
  turnOn(dir, 'work');
  await finish();
  expect(existsSync(join(dir, 'escaped'))).toBe(false);
  expect(readFileSync(workPath(dir, 'work', row.id, 'log'), 'utf8')).toContain(
    'path outside cwd',
  );
  expect(readWork(dir, 'work', row.id).result).toBe('failed');
  expect(readGraph(dir, 'work').nodes.a.evidence![0].ok).toBe(false);
});
it('stops a running shim and verifies process identity before signalling (4, 9)', async () => {
  const row = reserve('FAKE_WRITE ready.txt yes\nFAKE_SLEEP 60');
  turnOn(dir, 'work');
  await launcher.tick();
  await poll(() => {
    const r = readWork(dir, 'work', row.id);
    return existsSync(join(r.worktree!.path, 'ready.txt'));
  });
  const path = workPath(dir, 'work', row.id, 'pid');
  const real = readJson<WorkPid>(path);
  writeJson(path, {
    ...real,
    shim: { ...real.shim, startTime: 'wrong start time' },
  });
  requestStop(dir, 'work', row.id);
  expect(processAlive(real.shim)).toBe(true);
  writeJson(path, { ...real, launchToken: 'wrong token' });
  requestStop(dir, 'work', row.id);
  expect(processAlive(real.shim)).toBe(true);
  writeJson(path, real);
  requestStop(dir, 'work', row.id);
  await finish();
  expect(readJson(workPath(dir, 'work', row.id, 'exit.json'))).toMatchObject({
    reason: 'stopped',
  });
  expect(readWork(dir, 'work', row.id).result).toBe('stopped');
  expect(processAlive(real.harness!)).toBe(false);
});
it('filters every MG_ variable and any alias of the startup token (9)', () => {
  expect(
    workerEnv('w-1234abcd', 'secret', {
      PATH: '/bin',
      HOME: '/home/me',
      MG_PRODUCT: '/product',
      MG_GRAPH: 'graph',
      MG_SESSION: 's',
      MG_TOKEN: 'secret',
      MG_OTHER: 'other',
      ALIAS: 'secret',
    }),
  ).toEqual({ PATH: '/bin', HOME: '/home/me', MG_WORK: 'w-1234abcd' });
});
it('warns only when the installed version differs from the escape-tested version', () => {
  expect(
    versionWarning('codex-cli 0.163.0', 'codex-cli 0.163.0'),
  ).toBeUndefined();
  expect(versionWarning('codex-cli 0.170.0', 'codex-cli 0.163.0')).toBe(
    'codex-cli 0.170.0 differs from the escape-tested codex-cli 0.163.0',
  );
});
it('does nothing to old products without a work folder (12)', async () => {
  const before = readdirSync(dir);
  await launcher.tick();
  expect(readdirSync(dir)).toEqual(before);
});
it('does not launch archived graphs or duplicate a recorded worktree (10)', async () => {
  const row = reserve();
  const wt = createWorktree(dir, 'existing');
  writeJson(workPath(dir, 'work', row.id), { ...row, worktree: wt });
  turnOn(dir, 'work');
  const path = join(dir, 'graphs/work.json');
  const meta = readJson<GraphMeta>(path);
  writeJson(path, { ...meta, archivedAt: new Date().toISOString() });
  await launcher.tick();
  expect(readWork(dir, 'work', row.id).result).toBe('queued');
  expect(() => reserve('hello', 'other')).toThrow(/archived/);
  writeJson(path, meta);
  await finish();
  expect(readWork(dir, 'work', row.id).worktree).toEqual(wt);
  expect(readdirSync(join(f.repo, '.worktrees'))).toEqual(['existing']);
});
it('guards lifecycle before side effects, then permits it after stop (7)', () => {
  const wt = createWorktree(dir, 'session');
  const ts = new Date().toISOString();
  const session: TerminalSession = {
    id: 'session-one',
    graphId: 'work',
    title: 'Session',
    harness: 'shell',
    createdAt: ts,
    lastActiveAt: ts,
    state: 'exited',
    worktree: wt,
  };
  writeJson(join(dir, 'sessions/session-one.json'), session);
  const registry = terminals(f.home);
  registries.push(registry);
  const row = reserve();
  const graphBefore = readFileSync(join(dir, 'graphs/work.json'), 'utf8');
  const sessionBefore = readFileSync(
    join(dir, 'sessions/session-one.json'),
    'utf8',
  );
  for (const call of [
    () => registry.archiveGraph('demo', 'work'),
    () => registry.deleteGraph('demo', 'work', true),
    () => registry.deleteSession('demo', session.id, true),
    () => registry.removeWorktree('demo', session.id, true),
    () => setGraphArchived(dir, 'work', true),
    () => deleteGraph(dir, 'work'),
  ])
    expect(call).toThrow('Stop the 1 running agent first');
  expect(readFileSync(join(dir, 'graphs/work.json'), 'utf8')).toBe(graphBefore);
  expect(readFileSync(join(dir, 'sessions/session-one.json'), 'utf8')).toBe(
    sessionBefore,
  );
  expect(existsSync(wt.path)).toBe(true);
  requestStop(dir, 'work', row.id);
  registry.removeWorktree('demo', session.id);
  registry.archiveGraph('demo', 'work');
  expect(readGraph(dir, 'work').archivedAt).toBeTruthy();
  registry.deleteSession('demo', session.id);
  registry.deleteGraph('demo', 'work');
  expect(existsSync(join(dir, 'graphs/work.json'))).toBe(false);
});
it('also protects a worktree used by live work on another graph (7)', () => {
  const wt = createWorktree(dir, 'shared');
  const row = reserve();
  writeJson(workPath(dir, 'work', row.id), { ...row, worktree: wt });
  createGraph(dir, 'other', { title: 'Other' });
  const ts = new Date().toISOString();
  writeJson(join(dir, 'sessions/session-other.json'), {
    id: 'session-other',
    graphId: 'other',
    title: 'Other',
    harness: 'shell',
    createdAt: ts,
    lastActiveAt: ts,
    state: 'exited',
    worktree: wt,
  });
  const registry = terminals(f.home);
  registries.push(registry);
  expect(() => registry.removeWorktree('demo', 'session-other', true)).toThrow(
    'Stop the 1 running agent first',
  );
  expect(() => registry.deleteSession('demo', 'session-other', true)).toThrow(
    'Stop the 1 running agent first',
  );
  expect(existsSync(wt.path)).toBe(true);
});
it('CLI lists and stops work, refuses worker mutations before product lookup, and has no start command (2, 9)', () => {
  const row = reserve();
  const cli = (args: string[], worker = false, cwd = dir) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        resolve('node_modules/tsx/dist/loader.mjs'),
        resolve('src/cli/index.ts'),
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        env: { ...workerEnv('unused'), MG_WORK: worker ? row.id : '' },
      },
    );
  const listed = cli(['work', 'list', '--json']);
  expect(listed.status, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout)).toMatchObject([
    { id: row.id, result: 'queued' },
  ]);
  createGraph(dir, 'other', { title: 'Other' });
  atomicWrite(join(dir, '.current-graph'), 'work\n');
  const refusedUse = cli(['graph', 'use', 'other'], true);
  expect(refusedUse.status).toBe(1);
  expect(readFileSync(join(dir, '.current-graph'), 'utf8')).toBe('work\n');
  const before = readFileSync(join(dir, 'graphs/work.json'), 'utf8');
  for (const args of [
    ['mark', 'a', 'done'],
    ['evidence', 'a', 'wrong'],
    ['gate', 'open', 'gate'],
    ['gate', 'wait', 'gate'],
    ['graph', 'write', 'work'],
    ['graph', 'new', 'new'],
    ['graph', 'use', 'work'],
    ['node', 'set', 'a'],
    ['template', 'save', 'work'],
    ['example'],
    ['work', 'stop', '--all'],
    ['autonomy', 'off', '--reason', 'worker stop'],
  ]) {
    const result = cli(args, true, f.root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('workers cannot run');
    expect(result.stderr).toContain('the launcher records their results');
  }
  expect(readFileSync(join(dir, 'graphs/work.json'), 'utf8')).toBe(before);
  turnOn(dir, 'work');
  const graphBefore = readFileSync(join(dir, 'graphs/work.json'), 'utf8');
  const eventsBefore = readFileSync(
    join(dir, 'graphs/work.events.jsonl'),
    'utf8',
  );
  const denied = cli(['autonomy', 'off', '--reason', 'worker stop'], true);
  expect(denied.status).toBe(1);
  expect(denied.stderr).toContain('workers cannot run autonomy off');
  expect(readFileSync(join(dir, 'graphs/work.json'), 'utf8')).toBe(graphBefore);
  expect(readFileSync(join(dir, 'graphs/work.events.jsonl'), 'utf8')).toBe(
    eventsBefore,
  );
  expect(cli(['autonomy', 'off', '--reason', 'lead stop']).status).toBe(0);
  expect(readGraph(dir, 'work').autonomy).toMatchObject({
    on: false,
    stoppedReason: 'lead stop',
  });
  expect(cli(['work', 'list'], true).status).toBe(0);
  expect(cli(['autonomy', 'show'], true).status).toBe(0);
  expect(cli(['work', 'start', row.id]).status).toBe(1);
  const stopped = cli(['work', 'stop', '--all']);
  expect(stopped.status, stopped.stderr).toBe(0);
  expect(readWork(dir, 'work', row.id).result).toBe('stopped');
  expect(stopAll(dir, 'work')).toEqual([]);
});

it('applies a durable outcome once, including a crash before event append (6)', () => {
  const row = reserve();
  turnOn(dir, 'work');
  writeJson(workPath(dir, 'work', row.id), {
    ...row,
    result: 'running',
    startedAt: '2026-12-16T00:00:00Z',
  });
  writeJson(workPath(dir, 'work', row.id, 'exit.json'), {
    launchToken: row.launchToken,
    code: 0,
    signal: null,
    reason: 'done',
    commit: 'a'.repeat(40),
    finishedAt: '2026-12-16T00:01:06Z',
  });
  writeJson(workPath(dir, 'work', row.id, 'log'), {
    type: 'result',
    result: 'Parsed summary',
    usage: { input_tokens: 90, output_tokens: 10 },
  });
  writeJson(workPath(dir, 'work', row.id, 'result.json'), {
    summary: 'Result summary',
  });
  const first = applyExit(dir, 'work', row.id, getHarness('fake').parse);
  expect(first).toMatchObject({
    result: 'delivered',
    tokens: 100,
    minutes: 1.1,
    applied: row.launchToken,
  });
  const graph = readGraph(dir, 'work');
  expect(graph.nodes.a.evidence).toMatchObject([
    {
      work: row.id,
      summary: 'item-a (round 1, fake): Result summary',
      ok: true,
    },
  ]);
  // Simulate graph saved, but neither finish event nor row applied marker written.
  const eventsPath = join(dir, 'graphs/work.events.jsonl');
  const withoutFinish = graph.events.filter((e) => e.result !== 'delivered');
  atomicWrite(
    eventsPath,
    withoutFinish.map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
  writeJson(workPath(dir, 'work', row.id), {
    ...row,
    result: 'running',
    startedAt: '2026-12-16T00:00:00Z',
  });
  applyExit(dir, 'work', row.id, getHarness('fake').parse);
  applyExit(dir, 'work', row.id, getHarness('fake').parse);
  const after = readGraph(dir, 'work');
  expect(after.nodes.a.evidence).toEqual(graph.nodes.a.evidence);
  expect(
    after.events.filter((e) => e.work === row.id && e.result === 'delivered'),
  ).toHaveLength(1);
  expect(after.autonomy!.used).toMatchObject({
    workers: 1,
    tokens: 100,
    tokensUnknownRuns: 0,
  });
  expect(checkAutonomy(dir, 'work')).toBeNull();
});
it('ignores a stale exit without mutating graph or row (6)', () => {
  const row = reserve();
  const before = readFileSync(join(dir, 'graphs/work.json'), 'utf8');
  writeJson(workPath(dir, 'work', row.id, 'exit.json'), {
    launchToken: 'stale',
    reason: 'done',
    code: 0,
  });
  applyExit(dir, 'work', row.id, getHarness('fake').parse);
  expect(readFileSync(join(dir, 'graphs/work.json'), 'utf8')).toBe(before);
  expect(readWork(dir, 'work', row.id)).toEqual(row);
});
it('continues past broken products and graphs (12)', async () => {
  mkdirSync(join(f.home, 'broken'));
  atomicWrite(join(f.home, 'broken/product.json'), '{');
  mkdirSync(join(dir, 'work/broken'), { recursive: true });
  atomicWrite(join(dir, 'work/broken/w-00000000.json'), '{');
  const row = reserve();
  turnOn(dir, 'work');
  launcher = createLauncher(f.home, { shimPath: join(f.root, 'missing') });
  await launcher.tick();
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'failed',
    reason: expect.stringContaining('shim'),
  });
  expect(readWork(dir, 'work', row.id).worktree).toBeDefined();
});
it.each(['stop', 'deadline'] as const)(
  'backs up %s when the shim is gone, including KILL escalation (4)',
  async (mode) => {
    const row = reserve(
      'FAKE_IGNORE_TERM\nFAKE_WRITE ready.txt yes\nFAKE_SLEEP 60',
    );
    turnOn(dir, 'work', { workerMinutes: 1 });
    await launcher.tick();
    await poll(() =>
      existsSync(
        join(readWork(dir, 'work', row.id).worktree!.path, 'ready.txt'),
      ),
    );
    // The shim records the harness after the holder reports it; the harness
    // may write ready.txt first.
    await poll(
      () => !!readJson<WorkPid>(workPath(dir, 'work', row.id, 'pid')).harness,
    );
    const pid = readJson<WorkPid>(workPath(dir, 'work', row.id, 'pid'));
    process.kill(pid.shim.pid, 'SIGKILL');
    await poll(() => !processAlive(pid.shim));
    expect(processAlive(pid.harness!)).toBe(true);
    if (mode === 'stop') requestStop(dir, 'work', row.id);
    else
      writeJson(workPath(dir, 'work', row.id), {
        ...readWork(dir, 'work', row.id),
        startedAt: new Date(Date.now() - 40_000).toISOString(),
      });
    const start = Date.now();
    await poll(async () => {
      await launcher.tick();
      return !processAlive(pid.harness!);
    });
    expect(Date.now() - start).toBeGreaterThanOrEqual(300);
    // Reconciliation of a dead shim without an exit file belongs to slice 4.
    expect(readWork(dir, 'work', row.id).result).toBe('running');
    expect(existsSync(workPath(dir, 'work', row.id, 'exit.json'))).toBe(false);
  },
);
it.each(['deleteSession', 'removeWorktree'] as const)(
  'refuses %s before loading and rewriting a newly discovered session (7)',
  (method) => {
    const registry = terminals(f.home);
    registries.push(registry);
    const ts = new Date().toISOString();
    const session: TerminalSession = {
      id: 'session-late',
      graphId: 'work',
      title: 'Late',
      harness: 'shell',
      createdAt: ts,
      lastActiveAt: ts,
      state: 'live',
    };
    const path = join(dir, 'sessions/session-late.json');
    writeJson(path, session);
    reserve();
    const before = readFileSync(path, 'utf8');
    expect(() => registry[method]('demo', session.id, true)).toThrow(
      'Stop the 1 running agent first',
    );
    expect(readFileSync(path, 'utf8')).toBe(before);
  },
);

it('shares an async tick and records the planned identity before checkout', async () => {
  launcher = createLauncher(f.home, { shimPath: join(f.root, 'missing') });
  const row = reserve();
  turnOn(dir, 'work');
  let release!: () => void;
  const checkout = worktrees.addPlannedWorktree;
  const blocked = new Promise<void>((done) => {
    release = done;
  });
  let planned: WorkRow | undefined;
  vi.spyOn(worktrees, 'addPlannedWorktree').mockImplementationOnce(
    async (dir, wt) => {
      planned = readWork(dir, 'work', row.id);
      expect(planned.result).toBe('queued');
      expect(planned.worktree).toEqual(wt);
      expect(wt.path).toContain(row.id);
      expect(existsSync(wt.path)).toBe(false);
      expect(existsSync(join(dir, 'graphs/.work.lock'))).toBe(false);
      await blocked;
      await checkout(dir, wt);
    },
  );
  const running = launcher.tick();
  try {
    expect(running).toBeInstanceOf(Promise);
    expect(launcher.tick()).toBe(running);
    await poll(() => !!planned);
  } finally {
    release();
    await running;
  }
  expect(existsSync(planned!.worktree!.path)).toBe(true);
  expect(readWork(dir, 'work', row.id).worktree).toEqual(planned!.worktree);
});
it.each([
  'archiveGraph',
  'deleteGraph',
  'deleteSession',
  'removeWorktree',
] as const)(
  '%s refuses a reservation arriving after preflight without partial mutation',
  (method) => {
    const wt = createWorktree(dir, 'race');
    const ts = new Date().toISOString();
    const sessionPath = join(dir, 'sessions/session-race.json');
    writeJson(sessionPath, {
      id: 'session-race',
      graphId: 'work',
      title: 'Race',
      harness: 'shell',
      createdAt: ts,
      lastActiveAt: ts,
      state: 'exited',
      worktree: wt,
    });
    const registry = terminals(f.home);
    registries.push(registry);
    registry.list('demo');
    const before = readFileSync(sessionPath, 'utf8');
    const graphBefore = readFileSync(join(dir, 'graphs/work.json'), 'utf8');
    if (method === 'archiveGraph') {
      const archive = graphs.setGraphArchived;
      vi.spyOn(graphs, 'setGraphArchived').mockImplementationOnce((...args) => {
        reserve();
        return archive(...args);
      });
    } else {
      const preflight = worktrees.removeWorktreePreflight;
      vi.spyOn(worktrees, 'removeWorktreePreflight').mockImplementationOnce(
        (...args) => {
          const repo = preflight(...args);
          reserve();
          return repo;
        },
      );
    }
    expect(() =>
      registry[method](
        'demo',
        method.endsWith('Graph') ? 'work' : 'session-race',
        true,
      ),
    ).toThrow('Stop the 1 running agent first');
    expect(readFileSync(sessionPath, 'utf8')).toBe(before);
    expect(readFileSync(join(dir, 'graphs/work.json'), 'utf8')).toBe(
      graphBefore,
    );
    expect(existsSync(wt.path)).toBe(true);
  },
);
it.each([false, true])(
  'recovers the exact planned folder and branch after crash, branch exists=%s',
  async (branchExists) => {
    const row = reserve();
    const wt = planWorktree(
      dir,
      `${row.id}-${row.item}-r1`,
      row.repo,
      row.branchPrefix,
      Infinity,
    );
    writeJson(workPath(dir, 'work', row.id), { ...row, worktree: wt });
    if (branchExists) git(f.repo, 'branch', wt.branch, wt.base);
    expect(existsSync(wt.path)).toBe(false);
    const branches = git(
      f.repo,
      'branch',
      '--list',
      '--format=%(refname:short)',
    ).split('\n');
    const capture = join(f.root, 'checkout-capture.json');
    const shim = join(f.root, 'checkout.cjs');
    atomicWrite(
      shim,
      `require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify({cwd:process.cwd(), branch:require('node:child_process').execFileSync('git',['branch','--show-current'],{encoding:'utf8'}).trim()}));`,
    );
    launcher = createLauncher(f.home, { shimPath: shim });
    turnOn(dir, 'work');
    await launcher.tick();
    await poll(() => existsSync(capture));
    expect(readJson(capture)).toEqual({ cwd: wt.path, branch: wt.branch });
    expect(readWork(dir, 'work', row.id)).toMatchObject({
      worktree: wt,
    });
    expect(
      git(f.repo, 'branch', '--list', '--format=%(refname:short)')
        .split('\n')
        .sort(),
    ).toEqual([...new Set([...branches, wt.branch])].sort());
    const listed = git(f.repo, 'worktree', 'list', '--porcelain');
    expect(listed.match(/^worktree /gm)).toHaveLength(2);
    expect(listed).toContain(`worktree ${wt.path}\n`);
    expect(listed).toContain(`branch refs/heads/${wt.branch}`);
    expect(readdirSync(join(f.repo, '.worktrees'))).toEqual([
      wt.path.split('/').at(-1),
    ]);
  },
);

it('persists running row and work event before the shim first executes', async () => {
  const row = reserve();
  const capture = join(f.root, 'capture.json');
  const shim = join(f.root, 'capture.cjs');
  atomicWrite(
    shim,
    `require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify({row: JSON.parse(require('node:fs').readFileSync(${JSON.stringify(workPath(dir, 'work', row.id))}, 'utf8')), events: require('node:fs').readFileSync(${JSON.stringify(join(dir, 'graphs/work.events.jsonl'))}, 'utf8')}));`,
  );
  launcher = createLauncher(f.home, { shimPath: shim });
  turnOn(dir, 'work');
  await launcher.tick();
  await poll(() => existsSync(capture));
  const seen = readJson<{ row: WorkRow; events: string }>(capture);
  expect(seen.row).toMatchObject({
    id: row.id,
    result: 'running',
    startedAt: expect.any(String),
  });
  expect(Number.isFinite(Date.parse(seen.row.startedAt!))).toBe(true);
  const events = seen.events
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(events).toContainEqual(
    expect.objectContaining({
      type: 'work',
      work: row.id,
      result: 'running',
      ts: seen.row.startedAt,
    }),
  );
});
it('shim enforces deadline and TERM grace after the launcher process is SIGKILLed', async () => {
  const row = reserve(
    'FAKE_IGNORE_TERM\nFAKE_WRITE ready.txt ready\nFAKE_SLEEP 60',
  );
  turnOn(dir, 'work', { workerMinutes: 1 });
  const script = join(f.root, 'launcher.mts');
  const readyPath = join(f.root, 'launcher-ready');
  atomicWrite(
    script,
    `
    import {createLauncher} from ${JSON.stringify(resolve('src/server/launcher.ts'))};
    import {readWork, readWorkPid} from ${JSON.stringify(resolve('src/core/work.ts'))};
    import fs from 'node:fs';
    const launcher=createLauncher(${JSON.stringify(f.home)}, {minuteMs:3000, graceMs:500});
    for (;;) {
      await launcher.tick();
      const row=readWork(${JSON.stringify(dir)}, 'work', ${JSON.stringify(row.id)});
      if (row.result === 'running' && readWorkPid(${JSON.stringify(dir)},row)?.harness && fs.existsSync(row.worktree.path + '/ready.txt')) {
        fs.writeFileSync(${JSON.stringify(readyPath)},'ready');
        break;
      }
      if (row.result === 'failed') throw new Error(row.reason);
      await new Promise(done=>setTimeout(done,10));
    }
    setInterval(()=>{},1000);
  `,
  );
  const server = spawn(
    process.execPath,
    ['--import', resolve('node_modules/tsx/dist/loader.mjs'), script],
    { stdio: ['ignore', 'ignore', 'pipe'], env: workerEnv('unused') },
  );
  let errors = '';
  server.stderr!.on('data', (data) => {
    errors += data;
  });
  const ended = new Promise((done) => server.once('exit', done));
  try {
    await poll(() => {
      if (server.exitCode !== null)
        throw new Error(`Launcher child failed: ${errors}`);
      return existsSync(readyPath);
    });
    const pid = readJson<WorkPid>(workPath(dir, 'work', row.id, 'pid'));
    expect(processAlive(pid.harness!)).toBe(true);
    expect(server.kill('SIGKILL')).toBe(true);
    await ended;
    expect(server.signalCode).toBe('SIGKILL');
    await poll(() => existsSync(workPath(dir, 'work', row.id, 'exit.json')));
    const exit = readJson<{
      reason: string;
      signal: string;
      finishedAt: string;
    }>(workPath(dir, 'work', row.id, 'exit.json'));
    expect(exit).toMatchObject({ reason: 'deadline', signal: 'SIGKILL' });
    expect(
      Date.parse(exit.finishedAt) -
        Date.parse(readWork(dir, 'work', row.id).startedAt!),
    ).toBeGreaterThanOrEqual(3500);
    const members = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter((line) => {
        const [, pgid, state] = line.trim().split(/\s+/);
        return Number(pgid) === pid.holder!.pgid && !state.startsWith('Z');
      });
    expect(members).toEqual([]);
    await launcher.tick();
    expect(readWork(dir, 'work', row.id)).toMatchObject({
      result: 'stopped',
      reason: 'deadline',
    });
  } finally {
    server.kill('SIGKILL');
    await ended;
  }
});
it.each(['TERM', 'KILL'])(
  'backup stop refuses %s when the recorded leader start time differs',
  async (phase) => {
    // A 1 ms grace (the shim requires > 0) makes the TERM and KILL phases
    // deterministic sequential ticks.
    launcher = createLauncher(f.home, { minuteMs: 1500, graceMs: 1 });
    const row = reserve(
      'FAKE_IGNORE_TERM\nFAKE_WRITE ready.txt yes\nFAKE_SLEEP 60',
    );
    turnOn(dir, 'work');
    await launcher.tick();
    await poll(() =>
      existsSync(
        join(readWork(dir, 'work', row.id).worktree!.path, 'ready.txt'),
      ),
    );
    const path = workPath(dir, 'work', row.id, 'pid');
    const real = readJson<WorkPid>(path);
    process.kill(real.shim.pid, 'SIGKILL');
    await poll(() => !processAlive(real.shim));
    requestStop(dir, 'work', row.id);
    if (phase === 'KILL') await launcher.tick();
    writeJson(path, {
      ...real,
      holder: { ...real.holder!, startTime: 'different holder start time' },
    });
    await launcher.tick();
    expect(processAlive(real.harness!)).toBe(true);
  },
);
it('archiving closes reservations before sessions change, including an already archived graph', () => {
  const registry = terminals(f.home);
  registries.push(registry);
  const archive = graphs.setGraphArchived;
  vi.spyOn(graphs, 'setGraphArchived').mockImplementation((...args) => {
    const graph = archive(...args);
    expect(() => reserve()).toThrow('Cannot reserve work on an archived graph');
    return graph;
  });
  registry.archiveGraph('demo', 'work');
  const before = readFileSync(join(dir, 'graphs/work.json'), 'utf8');
  registry.archiveGraph('demo', 'work');
  expect(readFileSync(join(dir, 'graphs/work.json'), 'utf8')).toBe(before);
  // Even an already archived graph must run the locked live-work check.
  const meta = readJson<GraphMeta>(join(dir, 'graphs/work.json'));
  writeJson(join(dir, 'graphs/work.json'), { ...meta, archivedAt: undefined });
  reserve();
  writeJson(join(dir, 'graphs/work.json'), meta);
  expect(() => registry.deleteGraph('demo', 'work')).toThrow(
    'Stop the 1 running agent first',
  );
  expect(existsSync(join(dir, 'graphs/work.json'))).toBe(true);
});
it('refuses a recorded checkout path outside the managed worktree root before creating anything', async () => {
  const row = reserve();
  const wt = planWorktree(
    dir,
    `${row.id}-escape`,
    row.repo,
    row.branchPrefix,
    Infinity,
  );
  wt.path = join(f.root, 'outside');
  await expect(worktrees.addPlannedWorktree(dir, wt)).rejects.toThrow(
    'Invalid worktree path',
  );
  expect(existsSync(wt.path)).toBe(false);
  expect(git(f.repo, 'branch', '--list', wt.branch)).toBe('');
});

it('runs version checks asynchronously with stdin EOF and caches them per harness', async () => {
  const started = join(f.root, 'version-started');
  const release = join(f.root, 'version-release');
  const version = join(f.root, 'version.cjs');
  atomicWrite(
    version,
    `const fs=require('node:fs'); if(fs.readFileSync(0).length) process.exit(1); fs.appendFileSync(${JSON.stringify(started)},'checked'); const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);console.log('fake-1')}},10);`,
  );
  const get = harnesses.getHarness;
  vi.spyOn(harnesses, 'getHarness').mockImplementation((...args) => ({
    ...get(...args),
    versionCommand: [process.execPath, version],
  }));
  launcher = createLauncher(f.home, { shimPath: join(f.root, 'missing-shim') });
  const row = reserve();
  turnOn(dir, 'work');
  const running = launcher.tick();
  try {
    await poll(() => existsSync(started));
    expect(readWork(dir, 'work', row.id).result).toBe('queued');
    expect(existsSync(join(dir, 'graphs/.work.lock'))).toBe(false);
  } finally {
    atomicWrite(release, 'go');
    await running;
  }
  reserve('another', 'another');
  await launcher.tick();
  expect(readFileSync(started, 'utf8')).toBe('checked');
});
it('fails a queued row on a version check error before the running event or spawn', async () => {
  const get = harnesses.getHarness;
  vi.spyOn(harnesses, 'getHarness').mockImplementation((...args) => ({
    ...get(...args),
    versionCommand: [process.execPath, '-e', 'process.exit(7)'],
  }));
  const row = reserve();
  turnOn(dir, 'work');
  await launcher.tick();
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'failed',
    reason: expect.stringContaining('Command failed'),
  });
  expect(readWork(dir, 'work', row.id).startedAt).toBeUndefined();
  expect(
    readGraph(dir, 'work').events.some(
      (e) => e.work === row.id && e.result === 'running',
    ),
  ).toBe(false);
  expect(existsSync(workPath(dir, 'work', row.id, 'launch.json'))).toBe(false);
});

it.each(['matching', 'TERM mismatch', 'KILL mismatch', 'KILL matching'])(
  'backup stop uses the holder after harness and shim exit: %s',
  async (mode) => {
    launcher = createLauncher(f.home, { minuteMs: 60_000, graceMs: 300 });
    const row = reserve();
    const pidPath = workPath(dir, 'work', row.id, 'pid');
    const release = join(f.root, 'release-leader');
    const childPath = join(f.root, 'descendant');
    const descendant = `${mode.startsWith('KILL') ? "process.on('SIGTERM',()=>{});" : ''} require('node:fs').writeFileSync(${JSON.stringify(childPath)},String(process.pid)); setInterval(()=>{},1000);`;
    const leader = `const fs=require('node:fs'); require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'inherit'}); setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})) process.exit(0)},10);`;
    const get = harnesses.getHarness;
    vi.spyOn(harnesses, 'getHarness').mockImplementation((...args) => ({
      ...get(...args),
      command: () => [process.execPath, '-e', leader],
    }));
    turnOn(dir, 'work');
    await launcher.tick();
    await poll(
      () =>
        existsSync(childPath) &&
        existsSync(pidPath) &&
        !!readJson<WorkPid>(pidPath).harness,
    );
    const real = readJson<WorkPid>(pidPath);
    const childPid = Number(readFileSync(childPath, 'utf8'));
    try {
      const survivor = {
        pid: childPid,
        startTime: processStartTime(childPid)!,
      };
      expect(survivor.startTime).toBeTruthy();
      // Kill the shim before releasing the leader so its own exit handler cannot
      // win the race and stop the descendant before backupStop is exercised.
      process.kill(real.shim.pid, 'SIGKILL');
      await poll(() => !processAlive(real.shim));
      atomicWrite(release, 'exit');
      await poll(() => !processAlive(real.harness));
      expect(processAlive(survivor)).toBe(true);
      requestStop(dir, 'work', row.id);
      const signals = vi.spyOn(process, 'kill');
      if (mode.startsWith('KILL')) {
        await launcher.tick();
        expect(signals).toHaveBeenCalledWith(-real.holder!.pgid, 'SIGTERM');
        expect(processAlive(survivor)).toBe(true);
        signals.mockClear();
      }
      if (mode.endsWith('mismatch')) {
        writeJson(pidPath, {
          ...real,
          holder: { ...real.holder!, startTime: 'different start time' },
        });
      }
      if (mode.endsWith('mismatch')) {
        const killDue = Date.now() + (mode.startsWith('KILL') ? 300 : 0);
        await poll(async () => {
          await launcher.tick();
          expect(readWork(dir, 'work', row.id).result).toBe('running');
          return Date.now() >= killDue;
        });
        await launcher.tick();
        expect(readWork(dir, 'work', row.id).result).toBe('running');
        expect(
          readGraph(dir, 'work').events.filter(
            (e) =>
              e.work === row.id && e.note === 'process group still has members',
          ),
        ).toHaveLength(1);
        // The original holder and survivor must never be targeted after mismatch.
        expect(
          signals.mock.calls.some(
            ([pid]) => pid === -real.holder!.pgid || pid === survivor.pid,
          ),
        ).toBe(false);
        expect(processAlive(survivor)).toBe(true);
        signals.mockRestore();
        // Direct cleanup is test-owned: reconciliation cannot claim this group.
        process.kill(survivor.pid, 'SIGKILL');
        process.kill(real.holder!.pid, 'SIGKILL');
        await poll(async () => {
          const snap = await processSnapshot();
          return (
            !!snap &&
            ![...snap.values()].some((p) => p.pgid === real.holder!.pgid)
          );
        });
        await checkWork(dir, 'work');
        await checkWork(dir, 'work');
        expect(readWork(dir, 'work', row.id)).toMatchObject({
          result: 'stopped',
          reason: 'exited',
        });
        expect(
          readGraph(dir, 'work').events.filter(
            (e) => e.work === row.id && e.result === 'stopped',
          ),
        ).toHaveLength(1);
        expect(
          listWork(dir, 'work').filter((r) => r.retryOf === row.id),
        ).toHaveLength(1);
      } else {
        await poll(async () => {
          await launcher.tick();
          return !processAlive(survivor);
        });
        expect(signals).toHaveBeenCalledWith(
          -real.holder!.pgid,
          mode.startsWith('KILL') ? 'SIGKILL' : 'SIGTERM',
        );
        const state = spawnSync('ps', ['-o', 'stat=', '-p', String(childPid)], {
          encoding: 'utf8',
        });
        expect(state.error).toBeUndefined();
        expect(state.status === 1 || /^Z/.test(state.stdout.trim())).toBe(true);
      }
      expect(existsSync(workPath(dir, 'work', row.id, 'exit.json'))).toBe(
        false,
      );
    } finally {
      for (const pid of [childPid, -real.holder!.pgid]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }
  },
);

it('fails recovery on a mismatched existing branch before starting a harness', async () => {
  const row = reserve();
  const wt = createWorktree(dir, 'recovery');
  git(wt.path, 'checkout', '-b', 'unexpected');
  writeJson(workPath(dir, 'work', row.id), { ...row, worktree: wt });
  turnOn(dir, 'work');
  await launcher.tick();
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'failed',
    reason: `Worktree ${wt.path} is on branch unexpected, expected ${wt.branch}`,
  });
  expect(existsSync(workPath(dir, 'work', row.id, 'launch.json'))).toBe(false);
  expect(existsSync(join(wt.path, 'a.txt'))).toBe(false);
});
it('records failed startup without running a harness when ps is unavailable', async () => {
  const row = reserve();
  const wt = createWorktree(dir, 'no-ps');
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync(
    execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim(),
    join(bin, 'git'),
  );
  writeJson(workPath(dir, 'work', row.id), {
    ...row,
    result: 'running',
    worktree: wt,
    startedAt: new Date().toISOString(),
  });
  const spec = workPath(dir, 'work', row.id, 'launch.json');
  writeJson(spec, {
    id: row.id,
    launchToken: row.launchToken,
    argv: getHarness('fake').command({
      cwd: wt.path,
      readOnly: false,
      brief: row.brief,
    }),
    cwd: wt.path,
    kind: 'implement',
    readOnly: false,
    deadlineMs: 3000,
    graceMs: 250,
    logPath: workPath(dir, 'work', row.id, 'log'),
    pidPath: workPath(dir, 'work', row.id, 'pid'),
    exitPath: workPath(dir, 'work', row.id, 'exit.json'),
    resultPath: workPath(dir, 'work', row.id, 'result.json'),
  });
  const shim = spawn(process.execPath, [resolve('bin/mg-worker'), spec], {
    stdio: 'ignore',
    env: { ...workerEnv(row.id), PATH: bin },
  });
  await new Promise((done) => shim.once('exit', done));
  const exit = readJson<WorkExit>(workPath(dir, 'work', row.id, 'exit.json'));
  expect(exit.commitError).toContain('Holder start time unavailable');
  expect(exit.warnings?.length).toBeGreaterThan(0);
  expect(exit.commit).toBeNull();
  expect(existsSync(join(wt.path, 'a.txt'))).toBe(false);
  expect(applyExit(dir, 'work', row.id, getHarness('fake').parse).result).toBe(
    'failed',
  );
});

it('shares an asynchronous snapshot and rechecks every signal with fresh per-pid ps', async () => {
  const bin = join(f.root, 'snapshot-bin');
  mkdirSync(bin);
  const snapshot = join(f.root, 'processes');
  const calls = join(f.root, 'ps-calls');
  const release = join(f.root, 'release-ps');
  const started = 'Wed Dec 2 12:00:00 2026';
  const paths: string[] = [];
  for (const [i, shim, holder, holderStart] of [
    [1, 10001, 20001, started],
    [2, 10002, 20002, started],
    [3, 10003, 20003, 'mismatched'],
    [4, 10004, 20004, started],
    [5, 10005, 20005, started],
    [6, 10006, 20006, ''],
  ] as const) {
    const row = reserve('unused', `snapshot-${i}`);
    writeJson(workPath(dir, 'work', row.id), {
      ...row,
      result: 'running',
      stopRequested: true,
    });
    const pidPath = workPath(dir, 'work', row.id, 'pid');
    paths.push(pidPath);
    writeJson(pidPath, {
      launchToken: row.launchToken,
      shim: { pid: shim, startTime: started },
      holder: { pid: holder, pgid: holder, startTime: holderStart },
      harness: null,
    });
  }
  atomicWrite(
    snapshot,
    [
      `${process.pid} 1 ${process.pid} S Wed Dec  2 12:00:00 2026`,
      '10001 1 10001 S Wed Dec  2 12:00:00 2026',
      '20002 1 20002 S Wed Dec  2 12:00:00 2026',
      '20003 1 20003 S Wed Dec  2 12:00:00 2026',
      '10004 1 10004 Z Wed Dec  2 12:00:00 2026',
      '20004 1 20004 S Wed Dec  2 12:00:00 2026',
      '20005 1 20005 Z+ Wed Dec  2 12:00:00 2026',
      '20006 1 20006 S Wed Dec  2 12:00:00 2026',
    ].join('\n'),
  );
  atomicWrite(
    join(bin, 'ps'),
    `#!${process.execPath}
const fs=require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2))+'\\n');
const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);
const args=process.argv.slice(2), index=args.indexOf('-p');
const rows=fs.readFileSync(${JSON.stringify(snapshot)},'utf8').split('\\n');
process.stdout.write((index<0?rows:rows.filter(r=>r.split(' ')[0]===args[index+1])).map(r=>{if(args.includes('pid=,ppid=,pgid=,stat=,lstart='))return r;const cols=r.split(' ');cols.splice(1,1);return cols.join(' ')}).join('\\n'));
}},10);
`,
  );
  chmodSync(join(bin, 'ps'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
  const running = launcher.tick();
  try {
    await poll(() => existsSync(calls));
    // This poll cannot progress if the snapshot blocks the server event loop.
    expect(signals).not.toHaveBeenCalled();
    atomicWrite(release, 'go');
    await running;
    expect(signals).toHaveBeenCalledTimes(3);
    expect(signals).toHaveBeenCalledWith(10001, 'SIGTERM');
    expect(signals).toHaveBeenCalledWith(-20002, 'SIGTERM');
    expect(signals).toHaveBeenCalledWith(-20004, 'SIGTERM');
    const psCalls = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[]);
    expect(psCalls[0]).toEqual(['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart=']);
    expect(
      psCalls.filter((args) => args.includes('-p')).map((args) => args.at(-1)),
    ).toEqual([
      '10001', // Fresh identity recheck before signaling the live shim.
      '20002', // Fresh identity recheck before signaling the holder group.
      '20004', // Fresh identity recheck before signaling the holder group.
    ]);
  } finally {
    atomicWrite(release, 'go');
    await running;
    vi.unstubAllEnvs();
    signals.mockRestore();
    // These are synthetic identities; never send real cleanup signals to them.
    for (const path of paths) rmSync(path);
  }
});
function gone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}
it('stops a live checkout by its recorded holder, not by age, before marking the row stopped (7)', async () => {
  // A hook that would hold `git worktree add` open for 30 s.
  const marker = join(f.root, 'hook.pid');
  mkdirSync(join(f.repo, '.git/hooks'), { recursive: true });
  writeFileSync(
    join(f.repo, '.git/hooks/post-checkout'),
    `#!/bin/sh\necho $$ > ${JSON.stringify(marker)}\nexec sleep 30\n`,
    { mode: 0o755 },
  );
  turnOn(dir, 'work');
  const row = reserve();
  const started = Date.now();
  const ticked = launcher.tick();
  await poll(
    () => existsSync(marker) && !!readWork(dir, 'work', row.id).checkout,
  );
  const hookPid = Number(readFileSync(marker, 'utf8'));
  const recorded = readWork(dir, 'work', row.id).checkout!;
  expect(recorded.startTime).not.toBe('');
  expect(gone(hookPid)).toBe(false);
  // KILL starts teardown; a surviving member keeps the stop queued until a
  // fresh snapshot proves the entire checkout group gone.
  requestStop(dir, 'work', row.id);
  await poll(() => gone(hookPid), 3000);
  await ticked;
  await poll(async () => {
    await launcher.tick();
    return readWork(dir, 'work', row.id).result === 'stopped';
  });
  expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
  expect(() => assertNoLiveWork(dir, 'work')).not.toThrow();
  expect(Date.now() - started).toBeLessThan(15_000);
  const after = readWork(dir, 'work', row.id);
  expect(after.result).toBe('stopped');
  expect(existsSync(join(dir, 'work/work', `${row.id}.pid`))).toBe(false);
  expect(existsSync(join(dir, 'work/work', `${row.id}.launch.json`))).toBe(
    false,
  );
});
it('decides checkout liveness by process and group identity (7)', async () => {
  const sleeper = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  try {
    const startTime = processStartTime(sleeper.pid!)!;
    const write = (checkout: WorkRow['checkout']) => {
      const row = reserve(
        'FAKE_WRITE a.txt x',
        `item-${Math.random().toString(16).slice(2, 8)}`,
      );
      writeJson(join(dir, 'work/work', `${row.id}.json`), {
        ...readWork(dir, 'work', row.id),
        checkout,
      });
      return row.id;
    };
    // Another start time (a reused pid): not our checkout, never signalled.
    const reused = write({
      pid: sleeper.pid!,
      pgid: sleeper.pid!,
      startTime: 'Thu Jan  1 00:00:00 1970',
    });
    expect(requestStop(dir, 'work', reused)).toMatchObject({
      result: 'queued',
      stopRequested: true,
    });
    expect(gone(sleeper.pid!)).toBe(false);
    // Unverifiable identity: the row stays live, waiting for the launcher.
    const unknown = write({
      pid: sleeper.pid!,
      pgid: sleeper.pid!,
      startTime: '',
    });
    expect(requestStop(dir, 'work', unknown)).toMatchObject({
      result: 'queued',
      stopRequested: true,
    });
    expect(gone(sleeper.pid!)).toBe(false);
    // A live recorded checkout, however old the row is, is killed first.
    const live = write({ pid: sleeper.pid!, pgid: sleeper.pid!, startTime });
    requestStop(dir, 'work', live);
    await poll(async () => {
      await checkWork(dir, 'work');
      return readWork(dir, 'work', live).result === 'stopped';
    });
    expect(processRunning({ pid: sleeper.pid!, startTime })).toBe(false);
  } finally {
    try {
      process.kill(-sleeper.pid!, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
});

it('launches a fake harness with a canonical cwd through a symlinked product home', async () => {
  const realHome = join(f.root, 'real-home');
  const linkedRoot = join(f.root, 'linked-root');
  symlinkSync(f.root, linkedRoot, 'dir');
  // Like /var -> /private/var: the home has a symlinked ancestor. Managed
  // storage deliberately refuses a symlink at the home directory itself.
  const home = join(linkedRoot, 'real-home');
  mkdirSync(realHome);
  createProduct(home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [
      { name: 'app', path: join(linkedRoot, 'existing'), mode: 'existing' },
    ],
    rules: '',
  });
  dir = join(home, 'demo');
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> gate{Ship?}');
  // Worker metadata paths forbid symlink components independently of cwd.
  // Create through the alias, then launch from the canonical storage root.
  launcher = createLauncher(realpathSync(home), {
    minuteMs: 1500,
    graceMs: 300,
  });
  expect(realpathSync(home)).not.toBe(home);
  const row = reserve();
  turnOn(dir, 'work');
  await launcher.tick();
  const spec = readJson<{ cwd: string; argv: string[] }>(
    workPath(dir, 'work', row.id, 'launch.json'),
  );
  expect(spec.cwd).toBe(realpathSync(spec.cwd));
  expect(spec.argv[spec.argv.indexOf('--cwd') + 1]).toBe(spec.cwd);
  // Check every component, rather than only the worktree directory itself.
  let component = spec.cwd;
  while (true) {
    expect(lstatSync(component).isSymbolicLink()).toBe(false);
    const parent = resolve(component, '..');
    if (parent === component) break;
    component = parent;
  }
  // Exit publication needs no ps-based reconciliation; the shim completed the
  // real fake-harness invocation even in a sandbox without process snapshots.
  await poll(() => existsSync(workPath(dir, 'work', row.id, 'exit.json')));
  expect(
    readJson<WorkExit>(workPath(dir, 'work', row.id, 'exit.json')).code,
  ).toBe(0);
  expect(readFileSync(join(spec.cwd, 'a.txt'), 'utf8')).toBe('hello\n');
  // The fake harness does not report its cwd; its command argument and output
  // file prove it received and used the launch spec's canonical directory.
});

it('[ps] requestStop keeps a checkout queued after its leader exits with a living member', async () => {
  const marker = join(f.root, 'stop-checkout-member');
  const memberScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(()=>{},1000);`;
  const leader = spawn(
    process.execPath,
    [
      '-e',
      `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(memberScript)}],{stdio:'ignore'}); setInterval(()=>{},1000);`,
    ],
    { detached: true, stdio: 'ignore' },
  );
  try {
    await poll(() => existsSync(marker) && !!processStartTime(leader.pid!));
    const checkout = {
      pid: leader.pid!,
      pgid: leader.pid!,
      startTime: processStartTime(leader.pid!)!,
    };
    const member = { pid: Number(readFileSync(marker, 'utf8')), startTime: '' };
    await poll(() => !!(member.startTime = processStartTime(member.pid) ?? ''));
    const row = reserve();
    writeJson(workPath(dir, 'work', row.id), { ...row, checkout });
    const exited = new Promise<void>((done) =>
      leader.once('exit', () => done()),
    );
    leader.kill('SIGKILL');
    await exited;
    const signals = vi.spyOn(process, 'kill');
    for (let i = 0; i < 2; i++) {
      expect(requestStop(dir, 'work', row.id)).toMatchObject({
        result: 'queued',
        stopRequested: true,
        checkout,
      });
      await checkWork(dir, 'work');
    }
    expect(signals).not.toHaveBeenCalled();
    expect(processRunning(member)).toBe(true);
    expect(
      readGraph(dir, 'work').events.filter(
        (e) =>
          e.work === row.id && e.note === 'process group still has members',
      ),
    ).toHaveLength(1);
    signals.mockRestore();
    process.kill(member.pid, 'SIGKILL');
    await poll(async () => {
      const snap = await processSnapshot();
      return (
        !!snap && ![...snap.values()].some((p) => p.pgid === checkout.pgid)
      );
    });
    await checkWork(dir, 'work');
    await checkWork(dir, 'work');
    expect(readWork(dir, 'work', row.id)).toMatchObject({
      result: 'stopped',
      reason: 'stopped before start',
    });
    expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
    expect(
      readGraph(dir, 'work').events.filter(
        (e) => e.work === row.id && e.result === 'stopped',
      ),
    ).toHaveLength(1);
  } finally {
    try {
      process.kill(-leader.pid!, 'SIGKILL');
    } catch {
      /* gone */
    }
    if (leader.exitCode === null && leader.signalCode === null)
      await new Promise<void>((done) => leader.once('exit', () => done()));
  }
});

it.each(['leader exits', 'group kill leaves member'])(
  '[ps] launcher preserves checkout and refuses spawn when %s',
  async (mode) => {
    const row = reserve();
    const marker = join(f.root, 'checkout-hook-member');
    const memberScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(()=>{},1000);`;
    const hook = join(f.root, 'hook.cjs');
    writeFileSync(
      hook,
      mode === 'leader exits'
        ? memberScript
        : `const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(memberScript)}],{stdio:'ignore'}); child.unref();`,
    );
    mkdirSync(join(f.repo, '.git/hooks'), { recursive: true });
    writeFileSync(
      join(f.repo, '.git/hooks/post-checkout'),
      `#!/bin/sh\nexec "${process.execPath}" "${hook}"\n`,
      { mode: 0o755 },
    );
    turnOn(dir, 'work');
    const kill = process.kill.bind(process);
    // Fault injection at the OS boundary: model delayed group teardown with a
    // real surviving hook, while delivering KILL to the real holder.
    const signals = vi
      .spyOn(process, 'kill')
      .mockImplementation((pid, signal) => {
        const checkout = readWork(dir, 'work', row.id).checkout;
        if (
          mode === 'group kill leaves member' &&
          checkout &&
          pid === -checkout.pgid &&
          signal === 'SIGKILL'
        )
          return kill(checkout.pid, signal);
        return kill(pid, signal);
      });
    const tick = launcher.tick();
    let checkout: WorkRow['checkout'];
    try {
      await poll(
        () =>
          existsSync(marker) &&
          !!(checkout = readWork(dir, 'work', row.id).checkout),
      );
      expect(checkout!.startTime).toBeTruthy();
      if (mode === 'leader exits') kill(checkout!.pid, 'SIGKILL');
      await tick;
      const member = {
        pid: Number(readFileSync(marker, 'utf8')),
        startTime: processStartTime(Number(readFileSync(marker, 'utf8')))!,
      };
      expect(processRunning(member)).toBe(true);
      expect(readWork(dir, 'work', row.id)).toMatchObject({
        result: 'queued',
        checkout,
      });
      expect(existsSync(workPath(dir, 'work', row.id, 'launch.json'))).toBe(
        false,
      );
      expect(existsSync(workPath(dir, 'work', row.id, 'pid'))).toBe(false);
      signals.mockClear();
      await launcher.tick();
      await launcher.tick();
      expect(signals).not.toHaveBeenCalled();
      expect(
        readGraph(dir, 'work').events.filter(
          (e) =>
            e.work === row.id && e.note === 'process group still has members',
        ),
      ).toHaveLength(1);
      signals.mockRestore();
      // A stop after checkout completion must also wait for this hook.
      expect(requestStop(dir, 'work', row.id).result).toBe('queued');
      kill(member.pid, 'SIGKILL');
      await poll(async () => {
        const snap = await processSnapshot();
        return (
          !!snap && ![...snap.values()].some((p) => p.pgid === checkout!.pgid)
        );
      });
      await checkWork(dir, 'work');
      await checkWork(dir, 'work');
      expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
      expect(readWork(dir, 'work', row.id).result).toBe('stopped');
      expect(
        readGraph(dir, 'work').events.filter(
          (e) => e.work === row.id && e.result === 'stopped',
        ),
      ).toHaveLength(1);
    } finally {
      signals.mockRestore();
      checkout ??= readWork(dir, 'work', row.id).checkout;
      if (checkout) {
        try {
          kill(-checkout.pgid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
      await tick;
    }
  },
);

it('[ps] requestStop never signals a matching checkout pid that is not its group leader', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    stdio: 'ignore',
  });
  try {
    await poll(() => !!processStartTime(child.pid!));
    const checkout = {
      pid: child.pid!,
      pgid: child.pid!,
      startTime: processStartTime(child.pid!)!,
    };
    const row = reserve();
    writeJson(workPath(dir, 'work', row.id), { ...row, checkout });
    const signals = vi.spyOn(process, 'kill');
    expect(requestStop(dir, 'work', row.id)).toMatchObject({
      result: 'queued',
      stopRequested: true,
      checkout,
    });
    expect(signals).not.toHaveBeenCalled();
    expect(processRunning(checkout)).toBe(true);
    signals.mockRestore();
  } finally {
    child.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null)
      await new Promise<void>((done) => child.once('exit', () => done()));
  }
});

it('checkout refuses go and kills its own holder when the start time is unavailable', async () => {
  turnOn(dir, 'work');
  const row = reserve();
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(new Map());
  vi.spyOn(work, 'processStartTime').mockReturnValue(undefined);
  await launcher.tick();
  const ended = readWork(dir, 'work', row.id);
  expect(ended).toMatchObject({
    result: 'failed',
    reason: expect.stringContaining('Checkout holder start time unavailable'),
  });
  expect(ended.checkout).toBeUndefined();
  expect(ended.worktree).toBeDefined();
  expect(existsSync(ended.worktree!.path)).toBe(false);
  expect(existsSync(workPath(dir, 'work', row.id, 'pid'))).toBe(false);
});
