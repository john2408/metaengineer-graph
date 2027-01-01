import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import { createGraph, readGraph, writeGraph } from '../src/core/graphs.js';
import { reserveWork, workPath } from '../src/core/work.js';
import { writeJson } from '../src/core/files.js';
import { api as handleApi } from '../src/server/api.js';
import { terminals } from '../src/server/terminal.js';
let f: ReturnType<typeof fixture>;
let registry: ReturnType<typeof terminals>;
let dir: string;
const base = '/api/products/demo/graphs/task';
beforeEach(() => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
  createGraph(dir, 'task', { title: 'Task' });
  writeGraph(dir, 'task', 'flowchart TB\nwork[Work]');
  registry = terminals(f.home);
});
afterEach(() => {
  registry.close();
  f.cleanup();
  vi.unstubAllEnvs();
});
async function api(
  path: string,
  method = 'GET',
  value?: unknown,
  contentType = 'application/json',
) {
  const request = Readable.from(
    value === undefined ? [] : [Buffer.from(JSON.stringify(value))],
  ) as IncomingMessage;
  request.method = method;
  request.headers = { 'content-type': contentType };
  let status = 0,
    data = '';
  const response = {
    writeHead(code: number) {
      status = code;
    },
    end(value: string) {
      data = value;
    },
  } as unknown as ServerResponse;
  await handleApi(
    request,
    response,
    new URL(base + path, 'http://localhost'),
    f.home,
    registry,
    { kind: 'local', hostname: 'test', reason: 'Test' },
  );
  return { status, value: JSON.parse(data) };
}
function row(item = 'one') {
  return reserveWork(dir, 'task', {
    node: 'work',
    item,
    round: 1,
    kind: 'implement',
    harness: 'fake',
    brief: 'Invented test work',
  });
}
it('returns defaults and only safe work fields, preserving unknown usage', async () => {
  const worker = row();
  writeJson(workPath(dir, 'task', worker.id), {
    ...worker,
    repo: 'private',
    paths: ['secret'],
    shim: { pid: 123, startTime: 'invented' },
  });
  const { status, value } = await api('/work');
  expect(status).toBe(200);
  expect(value.autonomy).toMatchObject({
    on: false,
    budget: {
      parallel: 3,
      workerMinutes: 30,
      runMinutes: 120,
      tokens: 2000000,
    },
  });
  expect(value.work[0]).toMatchObject({
    id: worker.id,
    tokens: null,
    minutes: null,
  });
  expect(Object.keys(value.work[0]).sort()).toEqual(
    [
      'id',
      'node',
      'item',
      'round',
      'kind',
      'harness',
      'sandboxed',
      'result',
      'createdAt',
      'minutes',
      'tokens',
      // Ledger view fields (3/26); null until a later slice sets them.
      'role',
      'parentId',
      'claimedDoneAt',
      'verifiedDoneAt',
    ].sort(),
  );
  expect(JSON.stringify(value)).not.toContain('launchToken');
});
it('stops queued rows and validates ids and empty bodies', async () => {
  const worker = row();
  const stopped = await api(`/work/${worker.id}/stop`, 'POST', {});
  expect(stopped.value.result).toBe('stopped');
  expect(stopped.value).not.toHaveProperty('launchToken');
  await expect(api('/work/bad/stop', 'POST', {})).rejects.toThrow(
    'Invalid work id',
  );
  await expect(api('/work/w-00000000/stop', 'POST', {})).rejects.toThrow();
  for (const path of [`/work/${worker.id}/stop`, '/autonomy/stop']) {
    expect((await api(path)).status).toBe(405);
    for (const body of [[], null, { extra: true }])
      await expect(api(path, 'POST', body)).rejects.toThrow();
    await expect(api(path, 'POST', {}, 'text/plain')).rejects.toThrow(
      'application/json',
    );
  }
  expect((await api('/work', 'POST', {})).status).toBe(405);
});
it('turns autonomy off as ui and stops queued and running rows, even when already off', async () => {
  await api('/autonomy', 'POST', { on: true });
  const queued = row(),
    running = row('two');
  writeJson(workPath(dir, 'task', running.id), {
    ...running,
    result: 'running',
  });
  const { value } = await api('/autonomy/stop', 'POST', {});
  expect(value.autonomy).toMatchObject({
    on: false,
    stoppedReason: 'Stopped in the app',
  });
  expect(value.work).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: queued.id, result: 'stopped' }),
      expect.objectContaining({
        id: running.id,
        result: 'running',
        stopRequested: true,
      }),
    ]),
  );
  expect(JSON.stringify(value)).not.toContain('launchToken');
  expect(readGraph(dir, 'task').events).toContainEqual(
    expect.objectContaining({ type: 'autonomy', on: false, by: 'ui' }),
  );
  const late = row('three');
  expect((await api('/autonomy/stop', 'POST', {})).value.work).toContainEqual(
    expect.objectContaining({ id: late.id, result: 'stopped' }),
  );
});
it.each([
  null,
  [],
  'invalid',
  3,
  { extra: 1 },
  { parallel: 0 },
  { parallel: -1 },
  { parallel: 1.5 },
  { parallel: 101 },
  { workerMinutes: 10081 },
  { runMinutes: 43201 },
  { tokens: 100000000001 },
  { tokens: '20' },
])('rejects invalid budgets without the UI: %j', async (budget) => {
  await expect(api('/autonomy', 'POST', { on: true, budget })).rejects.toThrow(
    /Budget/,
  );
  expect(readGraph(dir, 'task').autonomy?.on).not.toBe(true);
});
