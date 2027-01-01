import { execFile, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createProduct } from '../src/core/products.js';
import { createGraph, writeGraph } from '../src/core/graphs.js';
import { writeJson } from '../src/core/files.js';
import { listWork } from '../src/core/work.js';
import {
  observeLock,
  serverStatePath,
  serverStatus,
  takeOverStaleLock,
  withStartLock,
  writeServerState,
} from '../src/core/server.js';
import { createServer } from 'node:net';
import { fakeServer, fixture } from './helpers.js';

let f: ReturnType<typeof fixture>;
const started: number[] = [];
beforeEach(() => {
  f = fixture();
});
afterEach(() => {
  for (const pid of started.splice(0))
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  f.cleanup();
});
/** process.env without the variables that mark an agent session. */
const agentFree = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !['MG_WORK', 'MG_SESSION', 'MG_MASTER'].includes(name),
    ),
  );
function mg(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', resolve('src/cli/index.ts'), ...args],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        // Unset, not empty: a defined MG_WORK/MG_SESSION/MG_MASTER is an
        // agent session for mg serve and mg open.
        ...agentFree(),
        METAENGINEER_HOME: f.home,
        MG_PRODUCT: '',
        ...env,
      },
    },
  );
}
const json = (result: ReturnType<typeof mg>) => {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as {
    url: string;
    pid: number;
    started: boolean;
    opened?: boolean;
  };
};

it('starts one detached server per home, then finds it instead of starting a second', async () => {
  // Port 0: never the default 4410.
  const first = json(mg(['serve', '--detach', '--port', '0', '--json']));
  started.push(first.pid);
  expect(first.started).toBe(true);
  expect(first.url).toMatch(
    /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/,
  );
  expect(statSync(serverStatePath(f.home)).mode & 0o777).toBe(0o600);
  // The record holds no token; it is in .secrets (slice 9b read-deny).
  const startup = new URL(first.url).searchParams.get('token')!;
  expect(readFileSync(serverStatePath(f.home), 'utf8')).not.toContain(startup);
  const tokenFile = join(f.home, '.secrets', 'server.token');
  expect(readFileSync(tokenFile, 'utf8')).toContain(startup);
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  expect(statSync(join(f.home, '.secrets')).mode & 0o777).toBe(0o700);
  const info = await fetch(new URL('/api/info', first.url), {
    headers: {
      authorization: `Bearer ${new URL(first.url).searchParams.get('token')}`,
    },
  });
  expect(info.status).toBe(200);
  // Neither the foreground nor the detached form starts another server.
  for (const args of [['serve'], ['serve', '--detach', '--port', '0']]) {
    const again = json(mg([...args, '--json']));
    expect(again).toMatchObject({
      url: first.url,
      pid: first.pid,
      started: false,
    });
  }
  expect(mg(['serve']).stdout).toContain(
    `already running (pid ${first.pid}): ${first.url}`,
  );
  process.kill(first.pid, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while (existsSync(serverStatePath(f.home)) && Date.now() < deadline)
    await new Promise((done) => setTimeout(done, 100));
  expect(existsSync(serverStatePath(f.home))).toBe(false);
}, 60_000);

it('open prints the URL when no browser opener exists and links a graph', async () => {
  const server = await fakeServer(f.home);
  try {
    const dir = join(f.home, 'demo');
    createProduct(f.home, {
      id: 'demo',
      name: 'Demo',
      pattern: 'monorepo',
      repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
      rules: '',
    });
    createGraph(dir, 'work', { title: 'Work' });
    // An empty PATH: no open, xdg-open or cmd to start.
    const noOpener = { PATH: f.root };
    const plain = mg(['open'], noOpener);
    expect(plain.status, plain.stderr).toBe(0);
    expect(plain.stdout).toMatch(
      new RegExp(
        `already running \\(pid ${server.pid}\\): http://127\\.0\\.0\\.1:\\d+/\\?token=fake-token`,
      ),
    );
    const linked = json(
      mg(['open', 'work', '--product', dir, '--json'], noOpener),
    );
    expect(linked.opened).toBe(false);
    expect(new URL(linked.url).searchParams.get('product')).toBe('demo');
    expect(new URL(linked.url).searchParams.get('graph')).toBe('work');
    expect(mg(['open', 'missing', '--product', dir], noOpener).status).toBe(1);
  } finally {
    server.stop();
  }
});

it('refuses to print the token inside agent sessions', () => {
  for (const env of [
    { MG_WORK: 'w-1234abcd' },
    { MG_SESSION: 's-1' },
    { MG_MASTER: '1' },
    // Defined but empty still counts (`MG_SESSION= mg open`).
    { MG_SESSION: '' },
    { MG_WORK: '' },
  ]) {
    const result = mg(['serve', '--detach'], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not in an agent session');
    expect(existsSync(serverStatePath(f.home))).toBe(false);
  }
});

it('swarm start without a server says to run mg serve and queues nothing', () => {
  const dir = join(f.home, 'demo');
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> gate{Approve?}');
  writeJson(join(dir, 'items.json'), [{ id: 'one', title: 'One', brief: 'x' }]);
  const args = ['--product', dir, '--graph', 'work'];
  expect(
    mg([
      'node',
      'set',
      'a',
      '--swarm',
      '--items',
      'file:items.json',
      '--harnesses',
      'fake',
      ...args,
    ]).status,
  ).toBe(0);
  // A stale record (dead pid) counts as no server.
  writeJson(serverStatePath(f.home), {
    pid: 2 ** 22 + 12345,
    origin: 'http://127.0.0.1:9',
    token: 't',
    startedAt: '',
  });
  for (const command of [
    ['swarm', 'start', 'a'],
    ['swarm', 'redo', 'a', '--items', 'one'],
  ]) {
    const result = mg([...command, ...args]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no MetaEngineer Graph server is running');
    expect(result.stderr).toContain('mg serve');
  }
  expect(listWork(dir, 'work')).toEqual([]);
  expect(readFileSync(serverStatePath(f.home), 'utf8')).toContain('"t"');
});

const cliEnv = () => ({
  ...agentFree(),
  METAENGINEER_HOME: f.home,
  MG_PRODUCT: '',
});
it('two concurrent detached starts give one server, and the log holds no token', async () => {
  const start = () =>
    new Promise<{ pid: number; started: boolean; url: string }>((done, fail) =>
      execFile(
        process.execPath,
        [
          '--import',
          'tsx',
          resolve('src/cli/index.ts'),
          'serve',
          '--detach',
          '--port',
          '0',
          '--json',
        ],
        { env: cliEnv(), timeout: 40_000 },
        (error, stdout, stderr) =>
          error ? fail(new Error(stderr)) : done(JSON.parse(stdout)),
      ),
    );
  // An existing world-readable log is tightened to 0600.
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, '.server.log'), 'old\n', { mode: 0o644 });
  const [a, b] = await Promise.all([start(), start()]);
  started.push(a.pid, b.pid);
  expect(a.pid).toBe(b.pid);
  expect(a.url).toBe(b.url);
  expect([a.started, b.started].filter(Boolean)).toHaveLength(1);
  const log = join(f.home, '.server.log');
  expect(statSync(log).mode & 0o777).toBe(0o600);
  const token = new URL(a.url).searchParams.get('token')!;
  expect(readFileSync(log, 'utf8')).toContain('run mg open');
  expect(readFileSync(log, 'utf8')).not.toContain(token);
  expect(existsSync(join(f.home, '.server.lock'))).toBe(false);
}, 60_000);

it('refuses a symlinked log', () => {
  mkdirSync(f.home, { recursive: true });
  const target = join(f.root, 'elsewhere.log');
  writeFileSync(target, '');
  symlinkSync(target, join(f.home, '.server.log'));
  const result = mg(['serve', '--detach', '--port', '0']);
  expect(result.status).toBe(1);
  expect(readFileSync(target, 'utf8')).toBe('');
  expect(existsSync(serverStatePath(f.home))).toBe(false);
});

it('the start lock serializes starts and recovers from a dead owner', async () => {
  const lock = join(f.home, '.server.lock');
  const order: string[] = [];
  const slow = withStartLock(f.home, async () => {
    order.push('a-in');
    await new Promise((done) => setTimeout(done, 300));
    order.push('a-out');
  });
  await new Promise((done) => setTimeout(done, 50));
  await withStartLock(f.home, async () => {
    order.push('b');
  });
  await slow;
  expect(order).toEqual(['a-in', 'a-out', 'b']);
  writeFileSync(lock, String(2 ** 22 + 12345));
  expect(await withStartLock(f.home, async () => 'took over')).toBe(
    'took over',
  );
  expect(existsSync(lock)).toBe(false);
});

it('takes over a stale lock only if it is still the observed one', () => {
  mkdirSync(f.home, { recursive: true });
  const lock = join(f.home, '.server.lock');
  const dead = String(2 ** 22 + 12345);
  writeFileSync(lock, dead);
  const stale = observeLock(lock)!;
  // Interleaving: another process removed the stale lock and a new owner
  // acquired it before this takeover ran.
  rmSync(lock);
  writeFileSync(lock, String(process.pid), { flag: 'wx' });
  expect(takeOverStaleLock(lock, stale)).toBe(false);
  expect(readFileSync(lock, 'utf8')).toBe(String(process.pid));
  // Nothing left aside, and the observed stale lock itself is removed.
  rmSync(lock);
  writeFileSync(lock, dead);
  expect(takeOverStaleLock(lock, observeLock(lock)!)).toBe(true);
  expect(existsSync(lock)).toBe(false);
  expect(takeOverStaleLock(lock, stale)).toBe(false);
  expect(readdirSync(f.home)).toEqual([]);
});

it('a live but unresponsive server blocks a second start; a refused port does not', async () => {
  const server = await fakeServer(f.home, { hang: true });
  try {
    expect((await serverStatus(f.home)).status).toBe('unresponsive');
    const result = mg(['serve', '--detach', '--port', '0']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is not answering');
    expect(JSON.parse(readFileSync(serverStatePath(f.home), 'utf8')).pid).toBe(
      server.pid,
    );
  } finally {
    server.stop();
  }
  // A live pid (pid reuse) with nothing listening on the port is absent.
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, '127.0.0.1', done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  writeServerState(f.home, {
    pid: process.pid,
    origin: `http://127.0.0.1:${port}`,
    token: 't',
    startedAt: '',
  });
  expect((await serverStatus(f.home)).status).toBe('absent');
}, 30_000);

it('moves a running legacy server token out of .server.json', async () => {
  const server = await fakeServer(f.home);
  try {
    expect(readFileSync(serverStatePath(f.home), 'utf8')).toContain(
      'fake-token',
    );
    const found = await serverStatus(f.home);
    expect(found.status).toBe('running');
    expect(readFileSync(serverStatePath(f.home), 'utf8')).not.toContain(
      'fake-token',
    );
    const tokenFile = join(f.home, '.secrets', 'server.token');
    expect(readFileSync(tokenFile, 'utf8')).toContain('fake-token');
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    // Still found after the move.
    expect((await serverStatus(f.home)).status).toBe('running');
  } finally {
    server.stop();
  }
}, 30_000);

it('refuses a legacy server whose token cannot be moved', async () => {
  // A file where the secrets folder belongs makes the move fail.
  mkdirSync(f.home, { recursive: true });
  writeFileSync(join(f.home, '.secrets'), 'not a folder');
  const server = await fakeServer(f.home);
  try {
    await expect(serverStatus(f.home)).rejects.toThrow(/restart the server/);
  } finally {
    server.stop();
  }
}, 30_000);
