import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import {
  createGraph,
  writeGraph,
  readGraph,
  markNode,
  setNode,
  openGate,
  decideGate,
  readEvents,
} from '../src/core/graphs.js';
let f: ReturnType<typeof fixture>, dir: string;
beforeEach(() => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  dir = join(f.home, 'demo');
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart TB\na --> b --> gate{Ship?}');
});
afterEach(() => {
  f.cleanup();
  vi.unstubAllEnvs();
});
it('appends ordered events with session attribution and UI decisions', () => {
  vi.stubEnv('MG_SESSION', 'session-one');
  markNode(dir, 'work', 'a', 'running', 'Started');
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate', 'Check');
  decideGate(dir, 'work', 'gate', 'approved', 'Go');
  expect(readEvents(dir, 'work')).toMatchObject([
    {
      type: 'mark',
      node: 'a',
      session: 'session-one',
      status: 'running',
      note: 'Started',
      by: 'mg',
    },
    { type: 'node_set', node: 'gate', by: 'mg' },
    {
      type: 'gate_open',
      session: 'session-one',
      node: 'gate',
      status: 'waiting_human',
    },
    { type: 'decision', node: 'gate', status: 'done', note: 'Go', by: 'ui' },
  ]);
  expect(
    readFileSync(join(dir, 'graphs/work.events.jsonl'), 'utf8')
      .trim()
      .split('\n'),
  ).toHaveLength(4);
});
it('recovers a stale O_EXCL lock and removes its own lock', () => {
  const lock = join(dir, 'graphs/.work.lock');
  writeFileSync(lock, `${process.pid} ${Date.now() - 11000}`);
  markNode(dir, 'work', 'a', 'done');
  expect(existsSync(lock)).toBe(false);
});
it('persists simultaneous real mg marks and events, using MG_GRAPH before current graph', async () => {
  createGraph(dir, 'other', { title: 'Other' });
  writeGraph(dir, 'other', 'flowchart TB\nx');
  const lock = join(dir, 'graphs/.work.lock');
  writeFileSync(lock, `${process.pid} ${Date.now()}`);
  function mark(node: string) {
    const child = spawn(
      process.execPath,
      [
        '--import',
        resolve('node_modules/tsx/dist/loader.mjs'),
        resolve('src/cli/index.ts'),
        'mark',
        node,
        'done',
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          METAENGINEER_HOME: f.home,
          MG_GRAPH: 'work',
          MG_SESSION: `session-${node}`,
        },
      },
    );
    return new Promise<void>((res, rej) => {
      let error = '';
      child.stderr.on('data', (d) => (error += d));
      child.on('error', rej);
      child.on('close', (code) => (code === 0 ? res() : rej(new Error(error))));
    });
  }
  const both = Promise.all([mark('a'), mark('b')]);
  // Keep both processes contending on the same lock before allowing progress.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const { unlinkSync } = await import('node:fs');
  unlinkSync(lock);
  await both;
  expect(readGraph(dir, 'work').nodes).toMatchObject({
    a: { status: 'done' },
    b: { status: 'done' },
  });
  expect(
    readEvents(dir, 'work')
      .map((e) => e.session)
      .sort(),
  ).toEqual(['session-a', 'session-b']);
});
it('persists marks from simultaneous stale-lock reclaimers', async () => {
  const lock = join(dir, 'graphs/.work.lock');
  writeFileSync(lock, `${process.pid} ${Date.now() - 11000}`);
  function mark(node: string) {
    const child = spawn(
      process.execPath,
      [
        '--import',
        resolve('node_modules/tsx/dist/loader.mjs'),
        resolve('src/cli/index.ts'),
        'mark',
        node,
        'done',
        '--graph',
        'work',
      ],
      { cwd: dir, env: { ...process.env, METAENGINEER_HOME: f.home } },
    );
    return new Promise<void>((res, rej) => {
      let err = '';
      child.stderr.on('data', (data) => (err += data));
      child.on('error', rej);
      child.on('close', (code) => (code === 0 ? res() : rej(new Error(err))));
    });
  }
  await Promise.all([mark('a'), mark('b')]);
  expect(readGraph(dir, 'work').nodes).toMatchObject({
    a: { status: 'done' },
    b: { status: 'done' },
  });
  expect(readEvents(dir, 'work')).toHaveLength(2);
  expect(existsSync(lock)).toBe(false);
});
it('serializes evidence appends with marks under the graph lock', async () => {
  const lock = join(dir, 'graphs/.work.lock');
  writeFileSync(lock, `${process.pid} ${Date.now()}`);
  const run = (args: string[], session: string) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        resolve('node_modules/tsx/dist/loader.mjs'),
        resolve('src/cli/index.ts'),
        ...args,
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          METAENGINEER_HOME: f.home,
          MG_GRAPH: 'work',
          MG_SESSION: session,
        },
      },
    );
    return new Promise<void>((res, rej) => {
      let error = '';
      child.stderr.on('data', (data) => {
        error += data;
      });
      child.on('error', rej);
      child.on('close', (code) => (code === 0 ? res() : rej(new Error(error))));
    });
  };
  const children = Promise.allSettled([
    run(['evidence', 'a', 'Tests pass', '--ok'], 'session-one'),
    run(
      ['evidence', 'a', 'Review failed', '--fail', '--link', 'review.md'],
      'session-two',
    ),
    run(['mark', 'a', 'done'], 'session-three'),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 400));
  // All writes must still be waiting on the lock, including evidence events.
  expect(readGraph(dir, 'work').nodes.a.evidence).toBeUndefined();
  expect(readEvents(dir, 'work')).toEqual([]);
  const { unlinkSync } = await import('node:fs');
  unlinkSync(lock);
  const results = await children;
  expect(results).toEqual(
    results.map(() => ({ status: 'fulfilled', value: undefined })),
  );
  const graph = readGraph(dir, 'work');
  expect(graph.nodes.a.status).toBe('done');
  expect(graph.nodes.a.evidence).toHaveLength(2);
  expect(graph.nodes.a.evidence).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        summary: 'Tests pass',
        ok: true,
        session: 'session-one',
      }),
      expect.objectContaining({
        summary: 'Review failed',
        ok: false,
        link: 'review.md',
        session: 'session-two',
      }),
    ]),
  );
  expect(graph.events).toHaveLength(3);
  expect(
    graph.events
      .filter((e) => e.type === 'evidence')
      .map(({ ts, session, summary, link, ok }) => ({
        ts,
        session,
        summary,
        ...(link !== undefined ? { link } : {}),
        ...(ok !== undefined ? { ok } : {}),
      })),
  ).toEqual(graph.nodes.a.evidence);
  expect(existsSync(lock)).toBe(false);
});
