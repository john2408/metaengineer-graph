import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './helpers.js';
import { installExample } from '../src/core/examples.js';
import { setNode } from '../src/core/graphs.js';
import { writeJson } from '../src/core/files.js';
import { startSwarm } from '../src/core/swarm.js';
import { listWork, requestStop } from '../src/core/work.js';
import { ledgerPath, openLedger } from '../src/core/ledger.js';
import { agentId, createLedgerMirror, workRunId } from '../src/core/mirror.js';
import { workList } from '../src/core/views.js';
import { api, type WorkView } from '../src/server/api.js';
import type { SessionRegistry } from '../src/server/terminal.js';

const graph = 'swarm-demo';
let f: ReturnType<typeof fixture>, dir: string;
const cleanup: (() => void)[] = [];
function swarm(items: number) {
  writeJson(
    join(dir, 'swarm-items.json'),
    Array.from({ length: items }, (_, i) => ({
      id: `item-${i}`,
      title: `Item ${i}`,
      brief: 'FAKE_WRITE out.html ok',
    })),
  );
  setNode(dir, graph, 'work-items', {
    swarm: { items: 'file:swarm-items.json', harnesses: ['fake'], max: 2 },
  });
  return startSwarm(dir, graph, 'work-items').created;
}
function mirror() {
  const m = createLedgerMirror({ log: () => {} });
  try {
    m.rebuild(dir);
  } finally {
    m.close();
  }
}
/** Stands in for later slices that write ledger-only columns and rows. */
function write(sql: string, params: Record<string, string> = {}) {
  const ledger = openLedger(dir);
  try {
    ledger.write((db) => db.prepare(sql).run(params));
  } finally {
    ledger.close();
  }
}
const version = () => {
  const ledger = openLedger(dir, { readOnly: true });
  try {
    return (
      ledger.db.prepare('SELECT count(*) AS n FROM agents').get() as {
        n: number;
      }
    ).n;
  } finally {
    ledger.close();
  }
};
beforeEach(() => {
  f = fixture();
  installExample(f.home, graph);
  dir = join(f.home, graph);
});
afterEach(() => {
  for (const done of cleanup.splice(0)) done();
  f.cleanup();
});

it('lists the same workers from the ledger as from the work files', () => {
  const [first, second] = swarm(2);
  requestStop(dir, graph, second.id);
  mirror();
  const view = workList(dir, graph);
  expect(view.source).toBe('ledger');
  expect(view.note).toBeUndefined();
  const files = listWork(dir, graph);
  // Every file field, in file order, plus the ledger columns.
  expect(view.work).toEqual(
    files.map((row) => ({
      ...row,
      role: 'worker',
      parentId: null,
      claimedDoneAt: null,
      verifiedDoneAt: null,
    })),
  );
  expect(view.work.map((r) => r.id).sort()).toEqual(
    [first.id, second.id].sort(),
  );
  expect(view.agents).toEqual([]);
});

it('adds ledger-only fields and agents, keeps unmirrored workers and hides gone ones', () => {
  const [first, second, third] = swarm(3);
  mirror();
  write(
    `UPDATE agents SET parent_id = 'orch-1', verified_done_at = '2027-01-01T00:00:00.000Z',
       claimed_done_at = '2026-12-31T23:59:00.000Z' WHERE id = :id`,
    { id: agentId(graph, first.id) },
  );
  write(
    `INSERT INTO runs (id, graph, started_at, status)
     VALUES ('run-1', :graph, '2026-12-31T00:00:00.000Z', 'running')`,
    { graph },
  );
  write(
    `INSERT INTO agents (id, run, role, harness, node, status, started_at)
     VALUES ('orch-1', 'run-1', 'orchestrator', 'fake', 'work-items', 'running',
       '2026-12-31T00:00:00.000Z')`,
  );
  // A mirrored worker of another graph never shows here.
  write(
    `INSERT INTO agents (id, run, role, status) VALUES ('other/w-00000000',
       :run, 'worker', 'queued')`,
    { run: workRunId('other') },
  );
  // A worker whose file is gone stays in the ledger but is not listed.
  rmSync(join(dir, 'work', graph, `${second.id}.json`));
  // A worker the mirror has not written yet still shows.
  write('DELETE FROM agents WHERE id = :id', { id: agentId(graph, third.id) });
  const view = workList(dir, graph);
  expect(view.source).toBe('ledger');
  expect(view.work.map((r) => r.id).sort()).toEqual(
    [first.id, third.id].sort(),
  );
  const byId = (id: string) => view.work.find((r) => r.id === id);
  expect(byId(first.id)).toMatchObject({
    id: first.id,
    round: 1,
    role: 'worker',
    parentId: 'orch-1',
    claimedDoneAt: '2026-12-31T23:59:00.000Z',
    verifiedDoneAt: '2027-01-01T00:00:00.000Z',
  });
  expect(byId(third.id)).toMatchObject({ role: 'worker', parentId: null });
  expect(view.agents).toEqual([
    {
      id: 'orch-1',
      run: 'run-1',
      role: 'orchestrator',
      parentId: null,
      node: 'work-items',
      item: null,
      harness: 'fake',
      model: null,
      status: 'running',
      claimedDoneAt: null,
      verifiedDoneAt: null,
      startedAt: '2026-12-31T00:00:00.000Z',
      heartbeatAt: null,
      endedAt: null,
      tokens: null,
    },
  ]);
});

it('falls back to work files without creating, migrating or rebuilding the ledger', () => {
  const [row] = swarm(1);
  // Missing ledger: file rows, and the view does not create one.
  let view = workList(dir, graph);
  expect(view).toMatchObject({ source: 'files', agents: [] });
  expect(view.note).toContain('No ledger');
  expect(view.work).toEqual([
    expect.objectContaining({ id: row.id, role: 'worker', parentId: null }),
  ]);
  expect(existsSync(ledgerPath(dir))).toBe(false);
  // Empty ledger for this graph: file rows, and nothing is mirrored.
  write(`INSERT INTO runs (id, graph, started_at, status)
    VALUES ('run-x', 'other', '2026-12-31T00:00:00.000Z', 'running')`);
  view = workList(dir, graph);
  expect(view.source).toBe('files');
  expect(view.note).toContain('no agents');
  expect(view.work.map((r) => r.id)).toEqual([row.id]);
  expect(version()).toBe(0);
  // An old schema is never migrated from a read path.
  const ledger = openLedger(dir);
  ledger.db.exec('PRAGMA user_version = 0');
  ledger.close();
  view = workList(dir, graph);
  expect(view.source).toBe('files');
  expect(view.note).toContain('Ledger unreadable');
  expect(() => openLedger(dir, { readOnly: true })).toThrow('does not match');
});

it('falls back to work files when the ledger or .mg is a symlink', async () => {
  const [row] = swarm(1);
  mirror();
  const elsewhere = join(f.root, 'elsewhere');
  mkdirSync(elsewhere);
  const expectFiles = () => {
    const view = workList(dir, graph);
    expect(view.source).toBe('files');
    expect(view.note).toContain('Ledger unreadable');
    expect(view.work.map((r) => r.id)).toEqual([row.id]);
  };
  // A symlinked ledger file.
  renameSync(ledgerPath(dir), join(elsewhere, 'ledger.db'));
  symlinkSync(join(elsewhere, 'ledger.db'), join(dir, '.mg', 'ledger.db'));
  expectFiles();
  // A symlinked parent directory.
  rmSync(join(dir, '.mg', 'ledger.db'));
  renameSync(join(elsewhere, 'ledger.db'), join(dir, '.mg', 'ledger.db'));
  renameSync(join(dir, '.mg'), join(elsewhere, 'mg'));
  symlinkSync(join(elsewhere, 'mg'), join(dir, '.mg'));
  expectFiles();
  // The run API falls back the same way instead of failing.
  const { get } = await apiServer();
  expect(await get()).toMatchObject({
    source: 'files',
    work: [expect.objectContaining({ id: row.id })],
  });
});

async function apiServer() {
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    void api(request, response, url, f.home, {} as SessionRegistry, {
      kind: 'local',
      hostname: 'test',
      reason: 'Test',
    }).catch((error: Error) =>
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
  const get = async () =>
    (await (
      await fetch(
        `http://127.0.0.1:${port}/api/products/${graph}/graphs/${graph}/work`,
      )
    ).json()) as WorkView;
  return { get };
}

it('serves the ledger view from the run API', async () => {
  const [first] = swarm(1);
  mirror();
  write(
    `UPDATE agents SET verified_done_at = '2027-01-01T00:00:00.000Z' WHERE id = :id`,
    { id: agentId(graph, first.id) },
  );
  const { get } = await apiServer();
  const before = version();
  const view = await get();
  expect(view.source).toBe('ledger');
  expect(view.agents).toEqual([]);
  expect(view.work).toEqual([
    expect.objectContaining({
      id: first.id,
      role: 'worker',
      parentId: null,
      verifiedDoneAt: '2027-01-01T00:00:00.000Z',
    }),
  ]);
  // The allowlist still hides registry internals.
  expect(view.work[0]).not.toHaveProperty('launchToken');
  expect(view.work[0]).not.toHaveProperty('brief');
  expect(version()).toBe(before);
  rmSync(ledgerPath(dir));
  expect(await get()).toMatchObject({
    source: 'files',
    work: [expect.objectContaining({ id: first.id })],
  });
  expect(existsSync(ledgerPath(dir))).toBe(false);
});

it('keeps the mg work list text and adds ledger fields behind --json', () => {
  const [row] = swarm(1);
  const cli = (args: string[]) =>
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
        env: { ...process.env, MG_WORK: '', MG_GRAPH: '', MG_PRODUCT: '' },
      },
    );
  const text = () => {
    const out = cli(['work', 'list', '--graph', graph]);
    expect(out.status, out.stderr).toBe(0);
    return out.stdout;
  };
  const fromFiles = text();
  expect(fromFiles).toBe(`${row.id}\titem-0\t1\tfake\tqueued\t?\t?\t\n`);
  mirror();
  write(
    `UPDATE agents SET verified_done_at = '2027-01-01T00:00:00.000Z' WHERE id = :id`,
    { id: agentId(graph, row.id) },
  );
  expect(text()).toBe(fromFiles);
  const listed = cli(['work', 'list', '--graph', graph, '--json']);
  expect(listed.status, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout)).toEqual([
    expect.objectContaining({
      id: row.id,
      result: 'queued',
      round: 1,
      role: 'worker',
      parentId: null,
      verifiedDoneAt: '2027-01-01T00:00:00.000Z',
    }),
  ]);
});
