import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync, execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fakeServer, fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import { createGraph, writeGraph, readGraph } from '../src/core/graphs.js';
import { writeJson } from '../src/core/files.js';
import { listWork, requestStop, workPath } from '../src/core/work.js';
let f: ReturnType<typeof fixture>, dir: string;
let server: Awaited<ReturnType<typeof fakeServer>>;
const cli = (...args: string[]) =>
  spawnSync(
    process.execPath,
    ['--import', 'tsx', resolve('src/cli/index.ts'), '--product', dir, ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, MG_WORK: '', MG_GRAPH: 'work' },
    },
  );
beforeEach(async () => {
  f = fixture();
  server = await fakeServer(f.home);
  dir = join(f.home, 'demo');
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> gate{Approve?}');
  writeJson(join(dir, 'items.json'), [
    { id: 'one', title: 'One', brief: 'FAKE_WRITE a.txt one' },
  ]);
});
afterEach(() => {
  server.stop();
  f.cleanup();
});
it('configures, starts, skips, waits with 0/4/5/1, collects and redoes through the real CLI', () => {
  const configured = cli(
    'node',
    'set',
    'a',
    '--swarm',
    '--items',
    'file:items.json',
    '--harnesses',
    'fake',
  );
  expect(configured.status, configured.stderr).toBe(0);
  expect(cli('swarm', 'wait', 'a', '--timeout', '0').status).toBe(1);
  expect(cli('swarm', 'start', 'a').stdout).toContain(
    'queued; the launcher starts them when autonomous mode is on',
  );
  expect(
    JSON.parse(cli('swarm', 'start', 'a', '--json').stdout).created,
  ).toHaveLength(0);
  expect(cli('swarm', 'wait', 'a', '--timeout', '0').status).toBe(4);
  expect(cli('swarm', 'wait', 'a', '--timeout', '-1').status).toBe(1);
  expect(cli('swarm', 'wait', 'a', '--timeout', 'bad').status).toBe(1);
  const row = listWork(dir, 'work')[0];
  requestStop(dir, 'work', row.id);
  expect(cli('swarm', 'wait', 'a', '--timeout', '0').status).toBe(5);
  expect(
    cli('swarm', 'redo', 'a', '--items', 'one', '--note', 'Again').status,
  ).toBe(0);
  const redo = listWork(dir, 'work').find((r) => r.round === 2)!;
  writeJson(workPath(dir, 'work', redo.id), { ...redo, result: 'delivered' });
  expect(cli('swarm', 'wait', 'a', '--timeout', '0').status).toBe(0);
  expect(
    JSON.parse(cli('swarm', 'collect', 'a', '--json').stdout),
  ).toMatchObject([{ item: 'one', round: 2, result: 'delivered' }]);
  expect(cli('node', 'set', 'a', '--no-swarm').status).toBe(0);
  expect(readGraph(dir, 'work').nodes.a.swarm).toBeUndefined();
});
it('refuses worker mutations before product lookup, allows read-only swarm commands (6)', () => {
  for (const args of [
    ['swarm', 'start', 'a'],
    ['swarm', 'redo', 'a', '--items', 'one'],
    ['node', 'set', 'a', '--no-swarm'],
    ['swarm', 'wait', 'a'],
    ['swarm', 'collect', 'a'],
  ]) {
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        resolve('src/cli/index.ts'),
        '--product',
        '/nonexistent',
        ...args,
      ],
      { encoding: 'utf8', env: { ...process.env, MG_WORK: 'w-1234abcd' } },
    );
    expect(result.status).toBe(1);
    expect(result.stderr.includes('workers cannot run')).toBe(
      !['wait', 'collect'].includes(args[1]),
    );
  }
  expect(listWork(dir, 'work')).toEqual([]);
});

it('concurrent starts and redos serialize to one live row per item and one queue event (1, 2)', async () => {
  expect(
    cli(
      'node',
      'set',
      'a',
      '--swarm',
      '--items',
      'file:items.json',
      '--harnesses',
      'fake',
    ).status,
  ).toBe(0);
  const concurrent = (args: string[]) =>
    new Promise<number>((done) => {
      const child = execFile(
        process.execPath,
        [
          '--import',
          'tsx',
          resolve('src/cli/index.ts'),
          '--product',
          dir,
          '--graph',
          'work',
          ...args,
        ],
        { env: { ...process.env, MG_WORK: '' } },
        (error) => done(error ? Number(error.code) : 0),
      );
      child.stdin?.end();
    });
  expect(
    await Promise.all([
      concurrent(['swarm', 'start', 'a']),
      concurrent(['swarm', 'start', 'a']),
    ]),
  ).toEqual([0, 0]);
  const first = listWork(dir, 'work');
  expect(first).toHaveLength(1);
  requestStop(dir, 'work', first[0].id);
  const codes = await Promise.all([
    concurrent(['swarm', 'redo', 'a', '--items', 'one']),
    concurrent(['swarm', 'redo', 'a', '--items', 'one']),
  ]);
  expect(codes.sort()).toEqual([0, 1]);
  expect(listWork(dir, 'work').map((r) => r.round)).toEqual([1, 2]);
  expect(
    readGraph(dir, 'work').events.filter((e) => e.result === 'queued'),
  ).toHaveLength(2);
});
