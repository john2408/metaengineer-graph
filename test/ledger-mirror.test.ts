import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './helpers.js';
import { installExample } from '../src/core/examples.js';
import { setNode } from '../src/core/graphs.js';
import { turnOn } from '../src/core/autonomy.js';
import { safePath, writeJson } from '../src/core/files.js';
import { startSwarm } from '../src/core/swarm.js';
import {
  listWork,
  requestStop,
  stopAll,
  workPath,
  type ProcessSnapshot,
} from '../src/core/work.js';
import * as work from '../src/core/work.js';
import { ledgerPath, openLedger, type Ledger } from '../src/core/ledger.js';
import {
  agentId,
  agentRow,
  createLedgerMirror,
  rebuildLedger,
  workRunId,
} from '../src/core/mirror.js';
import { createLauncher } from '../src/server/launcher.js';
import { api } from '../src/server/api.js';
import type { SessionRegistry } from '../src/server/terminal.js';
import {
  serverStatePath,
  withStartLock,
  writeServerState,
} from '../src/core/server.js';

const graph = 'swarm-demo';
let f: ReturnType<typeof fixture>, dir: string;
const cleanup: (() => void)[] = [];
async function poll(check: () => boolean | Promise<boolean>, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Deadline exceeded');
}
function read(fn: (ledger: Ledger) => unknown) {
  const ledger = openLedger(dir, { readOnly: true });
  try {
    return fn(ledger);
  } finally {
    ledger.close();
  }
}
const agents = () =>
  read((l) => l.db.prepare('SELECT * FROM agents ORDER BY id').all()) as Record<
    string,
    unknown
  >[];
const agent = (id: string) =>
  agents().find(
    (a) => a.id === (id.startsWith('w-') ? agentId(graph, id) : id),
  );
const table = (name: string) =>
  read((l) => l.db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all());
function swarm(items: number, brief = 'FAKE_WRITE out.html ok') {
  writeJson(
    join(dir, 'swarm-items.json'),
    Array.from({ length: items }, (_, i) => ({
      id: `item-${i}`,
      title: `Item ${i}`,
      brief,
    })),
  );
  setNode(dir, graph, 'work-items', {
    swarm: { items: 'file:swarm-items.json', harnesses: ['fake'], max: 2 },
  });
  return startSwarm(dir, graph, 'work-items').created;
}
beforeEach(() => {
  f = fixture();
  installExample(f.home, graph);
  dir = join(f.home, graph);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const done of cleanup.splice(0)) done();
  f.cleanup();
});

it('mirrors launch, exit and stop into agents through the launcher', async () => {
  const [first, second] = swarm(2);
  const launcher = createLauncher(f.home, { graceMs: 100 });
  cleanup.push(() => launcher.stop());
  // Queued rows mirror before autonomy starts anything.
  await launcher.tick();
  expect(agent(first.id)).toMatchObject({
    role: 'worker',
    run: workRunId(graph),
    status: 'queued',
    node: 'work-items',
    item: 'item-0',
    harness: 'fake',
    started_at: null,
  });
  expect(table('runs')).toEqual([
    expect.objectContaining({ id: workRunId(graph), graph }),
  ]);
  // Stop: a request between ticks is observed by the next tick.
  requestStop(dir, graph, second.id);
  await launcher.tick();
  expect(agent(second.id)).toMatchObject({ status: 'stopped' });
  expect(agent(second.id)!.ended_at).toBeTruthy();
  // Launch and exit.
  turnOn(dir, graph, { parallel: 1 });
  await poll(async () => {
    await launcher.tick();
    return agent(first.id)?.status === 'running';
  });
  const running = agent(first.id)!;
  expect(running.started_at).toBeTruthy();
  expect(running.worktree).toBeTruthy();
  expect(running.branch).toMatch(/^swarm\/work-items\//);
  await poll(async () => {
    await launcher.tick();
    return agent(first.id)?.status === 'delivered';
  });
  const done = agent(first.id)!;
  expect(done.ended_at).toBeTruthy();
  expect(done.claimed_done_at).toBeTruthy();
  expect(done.tokens).toBe(1000);
  expect(Number.isInteger(done.pid)).toBe(true);
  // Rows on disk stay authoritative and unchanged in shape.
  expect(
    Object.fromEntries(listWork(dir, graph).map((r) => [r.id, r.result])),
  ).toEqual({ [first.id]: 'delivered', [second.id]: 'stopped' });
}, 30000);

it('rebuilds idempotently, never deletes rows or resets ledger-only columns', async () => {
  const [first, second] = swarm(2);
  expect(existsSync(ledgerPath(dir))).toBe(false);
  expect(await rebuildLedger(dir)).toEqual({ agents: 2, runs: 1, skipped: 0 });
  const once = agents();
  expect(await rebuildLedger(dir)).toEqual({ agents: 2, runs: 1, skipped: 0 });
  expect(agents()).toEqual(once);
  const ledger = openLedger(dir);
  cleanup.push(() => ledger.close());
  ledger.write((db) => {
    db.prepare(
      `UPDATE agents SET verified_done_at = 'v', parent_id = 'o-1',
       run = 'r-1', claimed_done_at = 'c' WHERE id = ?`,
    ).run(agentId(graph, first.id));
    db.prepare(
      `INSERT INTO agents (id, role, status) VALUES ('o-1', 'orchestrator', 'running')`,
    ).run();
    // A non-worker row under a work id is never overwritten by the mirror.
    db.prepare(
      `UPDATE agents SET role = 'child', status = 'x' WHERE id = ?`,
    ).run(agentId(graph, second.id));
    db.prepare(
      `INSERT INTO capabilities (id, agent, role, token_hash, ops)
       VALUES ('c-1', 'o-1', 'orchestrator', 'h', '[]')`,
    ).run();
  });
  const capabilities = table('capabilities');
  requestStop(dir, graph, first.id);
  rmSync(workPath(dir, graph, second.id));
  expect(await rebuildLedger(dir)).toMatchObject({ agents: 1 });
  expect(agent(first.id)).toMatchObject({
    status: 'stopped',
    verified_done_at: 'v',
    parent_id: 'o-1',
    run: 'r-1',
    claimed_done_at: 'c',
    role: 'worker',
  });
  expect(agent('o-1')).toMatchObject({ role: 'orchestrator' });
  expect(agent(second.id)).toMatchObject({ role: 'child', status: 'x' });
  expect(table('capabilities')).toEqual(capabilities);
});

/** A stand-in app server on the real API routes, recorded as the home's server. */
async function fakeServer(options: { pid?: number; status?: number } = {}) {
  const mirror = createLedgerMirror();
  const calls: string[] = [];
  const token = 'test-token';
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    calls.push(`${request.method} ${url.pathname}`);
    if (options.status) {
      response.writeHead(options.status).end('{}');
      return;
    }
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
      {
        kind: 'local',
        hostname: 'test',
        reason: 'Test',
      },
      mirror,
    ).catch((error: Error) =>
      response.writeHead(400).end(JSON.stringify({ error: error.message })),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const record = () =>
    writeServerState(f.home, {
      pid: options.pid ?? process.pid,
      origin: `http://127.0.0.1:${port}`,
      token,
      startedAt: new Date().toISOString(),
    });
  cleanup.push(() => {
    server.close();
    server.closeAllConnections();
    mirror.close();
  });
  return { calls, record };
}

it('rebuilds through a running server and refuses an unresponsive one', async () => {
  swarm(1);
  const server = await fakeServer();
  server.record();
  expect(await rebuildLedger(dir)).toEqual({ agents: 1, runs: 1, skipped: 0 });
  expect(server.calls).toContain(`POST /api/products/${graph}/ledger/rebuild`);
  expect(agents()).toHaveLength(1);
  // A live pid that does not answer properly still runs its launcher.
  const busy = await fakeServer({ status: 500 });
  busy.record();
  await expect(rebuildLedger(dir)).rejects.toThrow(/is not answering/);
  expect(existsSync(join(f.home, '.server.lock'))).toBe(false);
});

it('waits for a server start in progress and then goes through it', async () => {
  const [first] = swarm(1);
  const server = await fakeServer();
  let release!: () => void;
  const starting = withStartLock(f.home, async () => {
    await new Promise<void>((done) => (release = done));
    server.record();
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Checked before the server recorded itself, this would write directly.
  const rebuild = rebuildLedger(dir);
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(existsSync(ledgerPath(dir))).toBe(false);
  release();
  await starting;
  expect(await rebuild).toMatchObject({ agents: 1 });
  expect(server.calls).toContain(`POST /api/products/${graph}/ledger/rebuild`);
  expect(agent(first.id)).toMatchObject({ status: 'queued' });
});

it('holds the start lock for a direct rebuild, so no server starts mid-rebuild', async () => {
  swarm(3);
  const order: string[] = [];
  const rebuild = rebuildLedger(dir).then((result) => {
    order.push('rebuilt');
    return result;
  });
  // A server start that begins while the rebuild holds the lock waits for it.
  const start = withStartLock(f.home, async () => {
    order.push('server start');
    expect(agents()).toHaveLength(3);
  });
  await Promise.all([rebuild, start]);
  expect(order).toEqual(['rebuilt', 'server start']);
});

it('stays consistent across a server crash and restart', async () => {
  const [first] = swarm(1);
  // A crashed server leaves .server.json behind; its dead pid means no server.
  const crashed = spawn('sleep', ['30'], { stdio: 'ignore' });
  await once(crashed, 'spawn');
  const server = createLedgerMirror();
  cleanup.push(() => server.close());
  server.sync(dir);
  writeServerState(f.home, {
    pid: crashed.pid!,
    origin: 'http://127.0.0.1:9',
    token: 'gone',
    startedAt: new Date().toISOString(),
  });
  crashed.kill('SIGKILL');
  await once(crashed, 'exit');
  // The crash lost the mirror's cache; files changed while it was down.
  stopAll(dir, graph);
  expect(agent(first.id)).toMatchObject({ status: 'queued' });
  const restarted = createLauncher(f.home);
  cleanup.push(() => restarted.stop());
  await restarted.tick();
  const files = listWork(dir, graph).map((row) => agentRow(dir, row));
  expect(agents()).toEqual([
    expect.objectContaining({ ...files[0], role: 'worker' }),
  ]);
  // With the stale record, a CLI rebuild writes directly and changes nothing.
  const before = agents();
  expect(existsSync(serverStatePath(f.home))).toBe(true);
  expect(await rebuildLedger(dir)).toMatchObject({ agents: 1 });
  expect(agents()).toEqual(before);
});

it('stop waits for an in-flight tick; a closed mirror never reopens the ledger', async () => {
  const [first] = swarm(1);
  const mirror = createLedgerMirror();
  cleanup.push(() => mirror.close());
  const launcher = createLauncher(f.home, { mirror });
  let release!: (value: ProcessSnapshot) => void;
  vi.spyOn(work, 'processSnapshot').mockReturnValue(
    new Promise<ProcessSnapshot>((done) => (release = done)),
  );
  const tick = launcher.tick();
  let stopped = false;
  const stopping = launcher.stop().then(() => (stopped = true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(stopped).toBe(false);
  release(null);
  await Promise.all([tick, stopping]);
  // The delayed tick finished (and mirrored) before stop resolved.
  expect(agent(first.id)).toMatchObject({ status: 'queued' });
  mirror.close();
  rmSync(ledgerPath(dir));
  requestStop(dir, graph, first.id);
  vi.restoreAllMocks();
  await launcher.tick();
  expect(mirror.sync(dir)).toBe(0);
  expect(existsSync(ledgerPath(dir))).toBe(false);
  expect(() => mirror.rebuild(dir)).toThrow(/closed/);
});

it('skips and logs malformed rows without blocking healthy ones', () => {
  const [good, missing, corrupt, failing] = swarm(4);
  writeJson(workPath(dir, graph, missing.id), { ...missing, harness: '' });
  writeFileSync(workPath(dir, graph, corrupt.id), '{ not json');
  const logs: string[] = [];
  const mirror = createLedgerMirror({ log: (m) => logs.push(m) });
  cleanup.push(() => mirror.close());
  expect(mirror.rebuild(dir)).toEqual({ agents: 2, runs: 1, skipped: 2 });
  // A row that fails inside the transaction rolls back only itself.
  const ledger = openLedger(dir);
  cleanup.push(() => ledger.close());
  ledger.write((db) =>
    db.exec(`CREATE TRIGGER refuse BEFORE UPDATE ON agents
      WHEN new.id = '${agentId(graph, failing.id)}'
      BEGIN SELECT RAISE(ABORT, 'refused'); END`),
  );
  requestStop(dir, graph, good.id);
  requestStop(dir, graph, failing.id);
  expect(mirror.sync(dir)).toBe(1);
  expect(mirror.sync(dir)).toBe(0);
  expect(agent(good.id)).toMatchObject({ status: 'stopped' });
  expect(agent(failing.id)).toMatchObject({ status: 'queued' });
  expect(agent(missing.id)).toBeUndefined();
  expect(logs).toHaveLength(3);
  expect(logs.join('\n')).toMatch(/missing harness/);
  expect(logs.join('\n')).toMatch(
    new RegExp(`could not write ${agentId(graph, failing.id)}`),
  );
  // The failed row is retried once the cause is gone.
  ledger.write((db) => db.exec('DROP TRIGGER refuse'));
  expect(mirror.sync(dir)).toBe(1);
  expect(agent(failing.id)).toMatchObject({ status: 'stopped' });
});

it('keys agents by graph, so one work id in two graphs stays two rows', async () => {
  const [first] = swarm(1);
  mkdirSync(safePath(dir, 'work', 'other'), { recursive: true });
  writeJson(safePath(dir, 'work', 'other', `${first.id}.json`), {
    ...first,
    graph: 'other',
    result: 'stopped',
  });
  expect(await rebuildLedger(dir)).toEqual({ agents: 2, runs: 2, skipped: 0 });
  expect(await rebuildLedger(dir)).toEqual({ agents: 2, runs: 2, skipped: 0 });
  expect(agents().map((a) => [a.id, a.run, a.status])).toEqual(
    [
      [agentId(graph, first.id), workRunId(graph), 'queued'],
      [agentId('other', first.id), workRunId('other'), 'stopped'],
    ].sort((a, b) => a[0].localeCompare(b[0])),
  );
});

it('skips a row whose pid or exit file is malformed and mirrors the rest', () => {
  const [good, nullShim, badExit] = swarm(3);
  writeJson(workPath(dir, graph, nullShim.id, 'pid'), {
    launchToken: nullShim.launchToken,
    shim: null,
    holder: null,
    harness: null,
  });
  writeJson(workPath(dir, graph, badExit.id, 'exit.json'), {
    launchToken: badExit.launchToken,
    reason: 'done',
    finishedAt: 42,
  });
  const logs: string[] = [];
  const mirror = createLedgerMirror({ log: (m) => logs.push(m) });
  cleanup.push(() => mirror.close());
  expect(mirror.rebuild(dir)).toEqual({ agents: 1, runs: 1, skipped: 2 });
  expect(agent(good.id)).toMatchObject({ status: 'queued' });
  expect(agent(nullShim.id)).toBeUndefined();
  expect(agent(badExit.id)).toBeUndefined();
  expect(logs.join('\n')).toMatch(/malformed pid file/);
  expect(logs.join('\n')).toMatch(/malformed exit file/);
});
