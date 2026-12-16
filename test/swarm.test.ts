import { afterEach, beforeEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import {
  createGraph,
  readGraph,
  setNode,
  writeGraph,
  markNode,
  save,
} from '../src/core/graphs.js';
import { writeJson } from '../src/core/files.js';
import { listWork, requestStop, workPath } from '../src/core/work.js';
import {
  startSwarm,
  redoSwarm,
  collectSwarm,
  waitSwarm,
  formatSwarm,
} from '../src/core/swarm.js';
import { checkWork } from '../src/core/supervise.js';
import { turnOn, checkAutonomy } from '../src/core/autonomy.js';

let f: ReturnType<typeof fixture>, dir: string;
const config = { items: 'file:items.json', harnesses: ['fake'] };
const items = [
  {
    id: 'one',
    title: 'First',
    brief: 'FAKE_WRITE one.txt one',
    paths: ['one.txt'],
  },
  { id: 'two', title: 'Second', brief: 'FAKE_WRITE two.txt two' },
];
// Hash every managed file; record symlink targets without following repository links.
function hash(path = dir): string {
  const h = createHash('sha256');
  function walk(p: string) {
    h.update(p);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) h.update(readlinkSync(p));
    else if (st.isDirectory())
      for (const n of readdirSync(p).sort()) walk(join(p, n));
    else h.update(readFileSync(p));
  }
  walk(path);
  return h.digest('hex');
}
beforeEach(() => {
  f = fixture();
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> gate{Approve?}');
  setNode(dir, 'work', 'gate', { owner: 'human' });
  writeJson(join(dir, 'items.json'), items);
});
afterEach(() => f.cleanup());

it('validates swarm settings before any write, preserves through read/save, and guards live edits', () => {
  for (const swarm of [
    { ...config, reviewer: 'fake' },
    { ...config, harnesses: [] },
    { ...config, harnesses: ['fake', 'fake'] },
    { ...config, harnesses: ['missing'] },
    { ...config, reviewer: 'missing' },
    { ...config, max: 0 },
    { ...config, max: 21 },
    { ...config, max: 1.5 },
    { ...config, max: null as unknown as number },
    { ...config, branchPrefix: null as unknown as string },
    { ...config, items: 'inbox:classified' },
    { ...config, items: 'file:/tmp/items.json' },
    { ...config, items: 'file:../items.json' },
    { ...config, repo: 'missing' },
  ]) {
    const before = hash();
    expect(() => setNode(dir, 'work', 'a', { swarm })).toThrow();
    expect(hash()).toBe(before);
  }
  const before = hash();
  expect(() => setNode(dir, 'work', 'gate', { swarm: config })).toThrow(
    /agent/,
  );
  expect(hash()).toBe(before);
  symlinkSync(join(dir, 'items.json'), join(dir, 'alias.json'));
  expect(() =>
    setNode(dir, 'work', 'a', {
      swarm: { ...config, items: 'file:alias.json' },
    }),
  ).toThrow(/Symlink/);
  setNode(dir, 'work', 'a', { swarm: config });
  markNode(dir, 'work', 'a', 'running');
  expect(readGraph(dir, 'work').nodes.a.swarm).toEqual({
    ...config,
    max: 3,
    branchPrefix: 'swarm/a/',
  });
  expect(
    readGraph(dir, 'work').events.filter(
      (e) => e.type === 'node_set' && e.node === 'a',
    ),
  ).toHaveLength(1);
  const rows = startSwarm(dir, 'work', 'a').created;
  for (const swarm of [null, { ...config, max: 2 }]) {
    const snapshot = hash();
    expect(() => setNode(dir, 'work', 'a', { swarm })).toThrow(
      /Stop the 2 running agents first/,
    );
    expect(hash()).toBe(snapshot);
  }
  rows.forEach((r) => requestStop(dir, 'work', r.id));
  setNode(dir, 'work', 'a', { swarm: null });
  expect(readGraph(dir, 'work').nodes.a.swarm).toBeUndefined();
});

it('preflights the entire items file and queues once with one event each (1, 2, 6)', () => {
  expect(() => startSwarm(dir, 'work', 'a')).toThrow(/swarm/);
  setNode(dir, 'work', 'a', { swarm: config });
  for (const invalid of [
    {},
    Array(101).fill(items[0]),
    [items[0], items[0]],
    [items[0], { ...items[1], id: '../bad' }],
    [items[0], { ...items[1], title: 'two\nlines' }],
    [items[0], { ...items[1], brief: ' ' }],
    [items[0], { ...items[1], paths: [3] }],
  ]) {
    writeJson(join(dir, 'items.json'), invalid);
    const before = hash();
    expect(() => startSwarm(dir, 'work', 'a')).toThrow();
    expect(hash()).toBe(before);
  }
  writeJson(join(dir, 'items.json'), items);
  const first = startSwarm(dir, 'work', 'a');
  expect(first.autonomyOn).toBe(false);
  expect(first.created).toHaveLength(2);
  expect(first.created[0]).toMatchObject({
    result: 'queued',
    round: 1,
    repo: 'app',
    paths: ['one.txt'],
  });
  expect(first.created[0].brief).toContain('do not commit');
  const before = hash();
  expect(startSwarm(dir, 'work', 'a')).toMatchObject({
    created: [],
    skipped: [
      { item: 'one', round: 1, result: 'queued' },
      { item: 'two', round: 1, result: 'queued' },
    ],
  });
  expect(hash()).toBe(before);
  expect(
    readGraph(dir, 'work').events.filter((e) => e.type === 'work'),
  ).toHaveLength(2);
  expect(readdirSync(join(dir, 'work/work'))).toHaveLength(4);
});

it('redo is atomic, only advances named finished items, and keeps file-index harness assignment (1, 2)', () => {
  writeJson(join(dir, 'harnesses.json'), {
    second: { argv: ['node', 'unused'] },
  });
  setNode(dir, 'work', 'a', {
    swarm: { ...config, harnesses: ['fake', 'second'] },
  });
  const first = startSwarm(dir, 'work', 'a').created;
  requestStop(dir, 'work', first[0].id);
  for (const names of [
    ['one', 'two'],
    ['one', 'missing'],
    ['one', 'one'],
  ]) {
    const before = hash();
    expect(() => redoSwarm(dir, 'work', 'a', names)).toThrow();
    expect(hash()).toBe(before);
  }
  requestStop(dir, 'work', first[1].id);
  const rows = redoSwarm(dir, 'work', 'a', ['two'], 'Try again').created;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ item: 'two', harness: 'second', round: 2 });
  expect(rows[0].brief).toContain('Note from the previous round\nTry again');
  expect(listWork(dir, 'work').filter((r) => r.item === 'one')).toHaveLength(1);
  expect(startSwarm(dir, 'work', 'a').created).toHaveLength(0);
  expect(listWork(dir, 'work')).toHaveLength(3);
});

it('wait uses current retry and round, and collect is byte-idempotent with bounded/fallback summaries (4)', async () => {
  setNode(dir, 'work', 'a', { swarm: config });
  await expect(waitSwarm(dir, 'work', 'a', 0)).rejects.toThrow(
    /Run mg swarm start a first/,
  );
  const first = startSwarm(dir, 'work', 'a').created;
  expect(await waitSwarm(dir, 'work', 'a', 0)).toBe(4);
  first.forEach((r) => requestStop(dir, 'work', r.id));
  expect(await waitSwarm(dir, 'work', 'a', 0)).toBe(5);
  const redo = redoSwarm(dir, 'work', 'a', ['one', 'two']).created;
  for (const r of redo)
    writeJson(workPath(dir, 'work', r.id), {
      ...r,
      result: 'delivered',
      tokens: r.item === 'one' ? 1000 : null,
    });
  writeJson(workPath(dir, 'work', redo[0].id, 'result.json'), {
    summary: 'Latest summary',
  });
  writeJson(workPath(dir, 'work', redo[1].id, 'result.json'), null);
  writeJson(join(dir, 'items.json'), [items[1]]);
  const before = hash();
  const collected = collectSwarm(dir, 'work', 'a');
  expect(collected.map((r) => r.item)).toEqual(['two', 'one']);
  expect(collected[1].summary).toBe('Latest summary');
  expect(formatSwarm(collected)).toContain(
    '2 delivered · 0 failed · tokens 1,000 +1 unknown',
  );
  expect(collectSwarm(dir, 'work', 'a')).toEqual(collected);
  expect(await waitSwarm(dir, 'work', 'a', 0)).toBe(0);
  expect(hash()).toBe(before);
});

it('a supervisor retry supersedes the lost row in the same round (1, 2)', async () => {
  setNode(dir, 'work', 'a', { swarm: config });
  const first = startSwarm(dir, 'work', 'a').created;
  turnOn(dir, 'work');
  for (const r of first)
    writeJson(workPath(dir, 'work', r.id), {
      ...r,
      result: 'running',
      startedAt: new Date(Date.now() - 180000).toISOString(),
    });
  await checkWork(dir, 'work', { snapshot: new Map() });
  const retries = listWork(dir, 'work').filter((r) => r.retryOf);
  expect(retries).toHaveLength(2);
  expect(retries.find((r) => r.item === 'one')?.paths).toEqual(['one.txt']);
  expect(
    collectSwarm(dir, 'work', 'a')
      .map((r) => r.work)
      .sort(),
  ).toEqual(retries.map((r) => r.id).sort());
  expect(await waitSwarm(dir, 'work', 'a', 0)).toBe(4);
  const before = hash();
  expect(() => redoSwarm(dir, 'work', 'a', ['one'])).toThrow(/still running/);
  expect(hash()).toBe(before);
  expect(checkAutonomy(dir, 'work')).toBeNull();
});

it('bounds notes and refuses redo of unstarted items before writing anything', () => {
  setNode(dir, 'work', 'a', { swarm: config });
  const before = hash();
  expect(() => redoSwarm(dir, 'work', 'a', ['one'])).toThrow(/no work/);
  expect(hash()).toBe(before);
  startSwarm(dir, 'work', 'a').created.forEach((r) =>
    requestStop(dir, 'work', r.id),
  );
  const stopped = hash();
  expect(() => redoSwarm(dir, 'work', 'a', ['one'], 'x'.repeat(16385))).toThrow(
    /too long/,
  );
  expect(hash()).toBe(stopped);
});

it('launcher persists one finished-set notification across restart; redo gets another notice', async () => {
  const { createLauncher } = await import('../src/server/launcher.js');
  setNode(dir, 'work', 'a', { swarm: config });
  const first = startSwarm(dir, 'work', 'a').created;
  first.forEach((r) => requestStop(dir, 'work', r.id));
  const notices: unknown[] = [];
  const options = {
    graceMs: 100,
    notifySwarm: (...args: unknown[]) => {
      notices.push(args);
      return true;
    },
  };
  await createLauncher(f.home, {
    graceMs: 100,
    notifySwarm: () => false,
  }).tick();
  expect(
    readGraph(dir, 'work').events.filter((e) => e.type === 'swarm-notified'),
  ).toHaveLength(0);
  await createLauncher(f.home, options).tick();
  await createLauncher(f.home, options).tick();
  expect(notices).toHaveLength(1);
  expect(
    readGraph(dir, 'work').events.filter((e) => e.type === 'swarm-notified'),
  ).toMatchObject([{ node: 'a', note: expect.stringContaining(first[0].id) }]);
  const redo = redoSwarm(dir, 'work', 'a', ['one']).created;
  requestStop(dir, 'work', redo[0].id);
  await createLauncher(f.home, options).tick();
  expect(notices).toHaveLength(2);
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
});

it('collect falls back to attributed evidence for missing, invalid and oversized reports without writes', () => {
  setNode(dir, 'work', 'a', { swarm: config });
  const row = startSwarm(dir, 'work', 'a').created[0];
  const graph = readGraph(dir, 'work');
  graph.nodes.a.evidence = [
    {
      ts: row.createdAt,
      work: row.id,
      summary: 'Attributed evidence',
      ok: true,
    },
  ];
  save(dir, graph);
  for (const report of [
    undefined,
    '{invalid',
    JSON.stringify({ summary: 'x'.repeat(1024 * 1024) }),
  ]) {
    if (report !== undefined)
      writeFileSync(workPath(dir, 'work', row.id, 'result.json'), report);
    const before = hash();
    expect(collectSwarm(dir, 'work', 'a')[0].summary).toBe(
      'Attributed evidence',
    );
    expect(hash()).toBe(before);
  }
});

it('an older live row prevents wait completion and redo even when the current round delivered (2)', async () => {
  setNode(dir, 'work', 'a', { swarm: config });
  const first = startSwarm(dir, 'work', 'a').created;
  first.forEach((r) => requestStop(dir, 'work', r.id));
  const next = redoSwarm(dir, 'work', 'a', ['one']).created[0];
  writeJson(workPath(dir, 'work', next.id), { ...next, result: 'delivered' });
  writeJson(workPath(dir, 'work', first[0].id), {
    ...first[0],
    result: 'running',
  });
  const before = hash();
  expect(await waitSwarm(dir, 'work', 'a', 0)).toBe(4);
  expect(() => redoSwarm(dir, 'work', 'a', ['one'])).toThrow(/still running/);
  expect(hash()).toBe(before);
});
