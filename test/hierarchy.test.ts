import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import {
  canHoldCapability,
  createHierarchyLauncher,
  hierarchyEnv,
} from '../src/server/hierarchyLauncher.js';
import { workerEnv } from '../src/server/launcher.js';
import { createProduct } from '../src/core/products.js';
import { createGraph, readGraph, writeGraph } from '../src/core/graphs.js';
import { turnOff, turnOn } from '../src/core/autonomy.js';
import { type Ledger, openLedger } from '../src/core/ledger.js';
import {
  issueCapability,
  listCapabilities,
  type Capability,
  type Role,
} from '../src/core/capabilities.js';
import { getHarness } from '../src/core/harnesses/index.js';
import { orchestratorCommand } from '../src/core/harnesses/types.js';
import {
  getAgent,
  nextTurn,
  remainingBudget,
  turnSettings,
  TURN_DEFAULTS,
  hierarchySlots,
  spawnAgent,
  SpawnError,
  type AgentRow,
} from '../src/core/hierarchy.js';
import { processStartTime, reserveWork, workPath } from '../src/core/work.js';
import { writeJson } from '../src/core/files.js';
import { fixture } from './helpers.js';

/** Files under `root` that contain a capability token (symlinks skipped). */
function tokenFiles(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...tokenFiles(path));
    else if (
      entry.isFile() &&
      statSync(path).size < 5_000_000 &&
      /mgc_[A-Za-z0-9_-]{43}/.test(readFileSync(path, 'latin1'))
    )
      found.push(path);
  }
  return found;
}

let f: ReturnType<typeof fixture>;
let app: Awaited<ReturnType<typeof createApp>>;
let ledger: Ledger;
let dir: string;
const tokens: string[] = [];

function startRun(run: string, budget: number | null) {
  ledger.write((db) => {
    db.prepare(
      'INSERT INTO runs (id, graph, started_at, status, budget) VALUES (?, ?, ?, ?, ?)',
    ).run(run, 'task', new Date().toISOString(), 'running', budget);
    db.prepare(
      'INSERT INTO agents (id, run, role, status) VALUES (?, ?, ?, ?)',
    ).run(`${run}-m`, run, 'master', 'running');
  });
}
function cap(role: Role, agent: string, run = 'r1') {
  const issued = issueCapability(ledger, { role, run, agent });
  tokens.push(issued.token);
  return issued;
}
async function start(hierarchy: Parameters<typeof createApp>[0]['hierarchy']) {
  app = await createApp({ home: f.home, port: 0, hierarchy });
}

beforeEach(() => {
  f = fixture();
  // Worker worktrees need a base commit.
  execFileSync(
    'git',
    ['-C', f.repo, 'commit', '-q', '--allow-empty', '-m', 'init'],
    {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      },
    },
  );
  vi.stubEnv('METAENGINEER_HOME', f.home);
  // A parent's capability and other MG_* values must never reach a child.
  vi.stubEnv('MG_CAPABILITY', `mgc_${'p'.repeat(43)}`);
  vi.stubEnv('MG_SESSION', 'parent-session');
  createProduct(f.home, {
    id: 'demo',
    name: 'demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
  createGraph(dir, 'task', { title: 'Task' });
  writeGraph(dir, 'task', 'flowchart TB\nbuild[Build] --> review{Review?}');
  ledger = openLedger(dir);
  startRun('r1', 10_000);
});
afterEach(async () => {
  if (app) {
    await app.hierarchy.stop();
    await app.hierarchy.idle();
    await app.close();
  }
  app = undefined as unknown as typeof app;
  ledger.close();
  f.cleanup();
  tokens.length = 0;
  vi.unstubAllEnvs();
});

async function post(token: string, action: string, body: unknown) {
  const response = await fetch(`${app.origin}/api/agent/demo/${action}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  for (const token of tokens) expect(text).not.toContain(token.slice(4));
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
  };
}
const spawnVia = (token: string, role: string, extra: object = {}) =>
  post(token, 'spawn', { role, harness: 'fake', ...extra });
const agentRow = (id: string) => getAgent(ledger.db, id)!;

it('spawn allow/deny matrix follows the caller role and depth', async () => {
  await start({ intervalMs: 3_600_000 });
  const master = cap('master', 'r1-m').token;
  // Master: only an orchestrator; never a worker or child (plan §4 refusals).
  expect((await spawnVia(master, 'worker')).body.code).toBe('op_denied');
  expect((await spawnVia(master, 'child')).body.code).toBe('op_denied');
  const orch = await spawnVia(master, 'orchestrator');
  expect(orch.status).toBe(200);
  expect(orch.body).toMatchObject({ role: 'orchestrator', status: 'queued' });
  expect(agentRow(orch.body.id as string).parent_id).toBe('r1-m');
  // One live orchestrator per run.
  const second = await spawnVia(master, 'orchestrator');
  expect(second).toMatchObject({
    status: 409,
    body: { code: 'spawn_refused' },
  });

  const o = cap('orchestrator', orch.body.id as string).token;
  expect((await spawnVia(o, 'orchestrator')).body.code).toBe('op_denied');
  const child = await spawnVia(o, 'child', { budget: 3000 });
  expect(child.status).toBe(200);
  expect((await spawnVia(o, 'worker', { budget: 1000 })).status).toBe(200);

  const c = cap('child', child.body.id as string).token;
  expect((await spawnVia(c, 'child')).body.code).toBe('op_denied');
  const worker = await spawnVia(c, 'worker', { budget: 500 });
  expect(worker.status).toBe(200);
  expect(agentRow(worker.body.id as string).parent_id).toBe(child.body.id);

  const w = cap('worker', worker.body.id as string).token;
  expect((await spawnVia(w, 'worker')).body.code).toBe('op_denied');
  expect(
    (await post(w, 'spawn', { role: 'boss', harness: 'fake' })).body,
  ).toMatchObject({ code: 'invalid_request' });
});

function forged(role: Role, agent: string, ops: string[]): Capability {
  return {
    id: 'cap_forged',
    agent,
    role,
    run: 'r1',
    graph: 'task',
    ops: ops as Capability['ops'],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revokedAt: null,
  };
}
it('refuses children starting children and anything past the depth limit', () => {
  // Even a capability with a widened op list cannot break the role chain.
  expect(() =>
    spawnAgent(
      ledger,
      forged('child', 'r1-m', ['agent.spawn.child']),
      { role: 'child', harness: 'fake' },
      getHarness,
    ),
  ).toThrow(/cannot start a child/);
  // A hand-made chain master → orchestrator → child → child is too deep.
  ledger.write((db) => {
    for (const [id, parent, role] of [
      ['o', 'r1-m', 'orchestrator'],
      ['c1', 'o', 'child'],
      ['c2', 'c1', 'child'],
    ])
      db.prepare(
        "INSERT INTO agents (id, run, parent_id, role, status) VALUES (?, 'r1', ?, ?, 'running')",
      ).run(id, parent, role);
  });
  let error: unknown;
  try {
    spawnAgent(
      ledger,
      forged('child', 'c2', ['agent.spawn.worker']),
      { role: 'worker', harness: 'fake' },
      getHarness,
    );
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(SpawnError);
  expect(error).toMatchObject({ code: 'spawn_refused' });
  expect((error as Error).message).toMatch(/Depth limit/);
  expect(
    spawnAgent(
      ledger,
      forged('child', 'c1', ['agent.spawn.worker']),
      { role: 'worker', harness: 'fake' },
      getHarness,
    ).parent_id,
  ).toBe('c1');
});

it('carves budgets from the parent and never grows the run total', () => {
  const master = forged('master', 'r1-m', ['agent.spawn.orchestrator']);
  const orch = spawnAgent(
    ledger,
    master,
    { role: 'orchestrator', harness: 'fake' },
    getHarness,
  );
  expect(orch.budget).toBe(10_000);
  expect(remainingBudget(ledger.db, agentRow('r1-m'))).toBe(0);
  const o = forged('orchestrator', orch.id, [
    'agent.spawn.worker',
    'agent.spawn.child',
  ]);
  const w = spawnAgent(
    ledger,
    o,
    { role: 'worker', harness: 'fake', budget: 6000 },
    getHarness,
  );
  expect(w.budget).toBe(6000);
  expect(() =>
    spawnAgent(
      ledger,
      o,
      { role: 'worker', harness: 'fake', budget: 5000 },
      getHarness,
    ),
  ).toThrow(/exceeds the 4000 tokens/);
  // Default share: half of what the parent has left.
  const child = spawnAgent(
    ledger,
    o,
    { role: 'child', harness: 'fake' },
    getHarness,
  );
  expect(child.budget).toBe(2000);
  // Own use counts too.
  ledger.write((db) =>
    db.prepare('UPDATE agents SET tokens = 2000 WHERE id = ?').run(orch.id),
  );
  expect(remainingBudget(ledger.db, agentRow(orch.id))).toBe(0);
  expect(() =>
    spawnAgent(
      ledger,
      o,
      { role: 'worker', harness: 'fake', budget: 1 },
      getHarness,
    ),
  ).toThrow(SpawnError);
  const carved = ledger.db
    .prepare('SELECT SUM(budget) AS total FROM agents WHERE parent_id = ?')
    .get(orch.id) as { total: number };
  expect(carved.total + 2000).toBeLessThanOrEqual(orch.budget!);
  // A run without a budget stays unlimited.
  startRun('r2', null);
  const free = spawnAgent(
    ledger,
    { ...master, agent: 'r2-m', run: 'r2' },
    { role: 'orchestrator', harness: 'fake' },
    getHarness,
  );
  expect(free.budget).toBeNull();
});

it('only canOrchestrate harnesses orchestrate, at spawn and at launch', async () => {
  await start({ intervalMs: 3_600_000 });
  turnOn(dir, 'task');
  const master = cap('master', 'r1-m').token;
  expect(
    await post(master, 'spawn', { role: 'orchestrator', harness: 'codex' }),
  ).toMatchObject({ status: 400, body: { code: 'harness_refused' } });
  // Unsandboxed harnesses are refused for every hierarchy role.
  const o = await spawnVia(master, 'orchestrator', { brief: 'idle' });
  const orchToken = cap('orchestrator', o.body.id as string).token;
  expect(
    await post(orchToken, 'spawn', { role: 'worker', harness: 'opencode' }),
  ).toMatchObject({ status: 400, body: { code: 'harness_refused' } });
  // A row that reached the queue anyway fails closed at launch.
  ledger.write((db) =>
    db
      .prepare(
        "INSERT INTO agents (id, run, parent_id, role, harness, status, started_at, origin) VALUES ('bad', 'r1', ?, 'child', 'codex', 'queued', ?, 'spawn')",
      )
      .run(o.body.id as string, new Date().toISOString()),
  );
  await app.hierarchy.tick();
  expect(agentRow('bad')).toMatchObject({ status: 'failed' });
  expect(agentRow('bad').note).toMatch(/cannot orchestrate/);
  expect(() =>
    orchestratorCommand(getHarness('codex'), { brief: 'x', cwd: dir }),
  ).toThrow(/cannot orchestrate/);
  // Claude gets the verified localhost settings and no subagent tools.
  const argv = orchestratorCommand(getHarness('claude'), {
    brief: 'x',
    cwd: dir,
  });
  expect(
    argv.slice(argv.indexOf('--disallowedTools'), argv.indexOf('--')),
  ).toEqual(['--disallowedTools', 'Agent,Task,Workflow']);
});

it('gives a launched agent its own capability and strips every inherited MG_*', () => {
  const source = {
    PATH: '/usr/bin',
    MG_CAPABILITY: 'mgc_parent',
    MG_CAPABILITY_FILE: '/parent/token',
    MG_SERVER: 'http://parent',
    MG_SESSION: 's',
    HOME: '/home/x',
  };
  // Workers from the file-based path: no capability at all.
  const worker = workerEnv('w1', undefined, source);
  expect(Object.keys(worker).filter((k) => k.startsWith('MG_'))).toEqual([
    'MG_WORK',
  ]);
  const env = hierarchyEnv(
    'ag_1',
    {
      capability: 'mgc_own',
      server: 'http://127.0.0.1:1',
      product: dir,
    },
    undefined,
    source,
  );
  expect(env).toMatchObject({
    MG_CAPABILITY: 'mgc_own',
    MG_SERVER: 'http://127.0.0.1:1',
    MG_AGENT: 'ag_1',
    HOME: '/home/x',
  });
  expect(env.MG_CAPABILITY_FILE).toBeUndefined();
  expect(env.MG_SESSION).toBeUndefined();
  expect(env.MG_WORK).toBeUndefined();
  // A worker whose harness cannot reach the API gets no capability and keeps
  // MG_WORK, so mg refuses its mutations.
  const offline = hierarchyEnv(
    'ag_2',
    { server: 'http://127.0.0.1:1', product: dir },
    undefined,
    source,
  );
  expect(offline.MG_CAPABILITY).toBeUndefined();
  expect(offline.MG_WORK).toBe('ag_2');
  expect(canHoldCapability(getHarness('fake'))).toBe(true);
  expect(canHoldCapability(getHarness('opencode'))).toBe(false);
  expect(
    canHoldCapability({
      ...getHarness('fake'),
      canHoldCapability: false,
    } as never),
  ).toBe(false);
});

function row(partial: Partial<AgentRow>): AgentRow {
  return {
    id: 'o',
    run: 'r1',
    parent_id: 'm',
    role: 'orchestrator',
    harness: 'fake',
    model: null,
    node: null,
    item: null,
    pid: null,
    status: 'waiting',
    budget: null,
    tokens: 0,
    brief: null,
    note: null,
    turns: 1,
    started_at: null,
    ended_at: null,
    turn_started_at: new Date(0).toISOString(),
    turn_ended_at: new Date(1000).toISOString(),
    turn_seen: 'a',
    claimed_by: null,
    claimed_at: null,
    pid_start: null,
    launch_nonce: null,
    turn_tokens: null,
    charged_turn: 1,
    origin: 'spawn',
    repo: null,
    worktree: null,
    branch: null,
    ...partial,
  };
}
it('debounces relaunches and stops at maxTurns or an empty budget', () => {
  const opts = { debounceMs: 30_000, idleMs: 600_000, maxTurns: 40 };
  // A new event within 30 s of the last start waits; after it, launches.
  expect(nextTurn(row({}), 'b', null, 29_999, opts)).toEqual({
    action: 'wait',
  });
  expect(nextTurn(row({}), 'b', null, 30_000, opts)).toEqual({
    action: 'launch',
  });
  // No new event: wait until the idle timer.
  expect(nextTurn(row({}), 'a', null, 300_000, opts)).toEqual({
    action: 'wait',
  });
  expect(nextTurn(row({}), 'a', null, 601_000, opts)).toEqual({
    action: 'launch',
  });
  expect(nextTurn(row({ turns: 40 }), 'b', null, 60_000, opts)).toEqual({
    action: 'stop',
    reason: 'maxTurns 40 reached',
  });
  expect(nextTurn(row({}), 'b', 0, 60_000, opts)).toMatchObject({
    action: 'stop',
    reason: 'budget used',
  });
});

async function until(check: () => boolean, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await app.hierarchy.tick();
    await app.hierarchy.idle();
    await sleep(25);
  }
}

it('runs a fake orchestrator in turns: spawns workers, relaunches on their end, finishes', async () => {
  await start({ intervalMs: 3_600_000, debounceMs: 150, idleMs: 3_600_000 });
  const master = cap('master', 'r1-m').token;
  const brief = [
    'FAKE_ORCH 1 env env.json',
    'FAKE_ORCH 1 spawn worker fake budget=2000 FAKE_ORCH 1 env env.json',
    'FAKE_ORCH 1 spawn worker fake budget=2000 FAKE_WRITE out.txt two',
    'FAKE_ORCH 1 mark build running',
    'FAKE_ORCH * finish-when-children-done',
  ].join('\n');
  const o = await spawnVia(master, 'orchestrator', { brief });
  const id = o.body.id as string;
  // Nothing launches while autonomy is off.
  await app.hierarchy.tick();
  expect(agentRow(id).status).toBe('queued');
  turnOn(dir, 'task');
  await until(() => agentRow(id).status === 'done');
  const orch = agentRow(id);
  expect(orch.turns).toBeGreaterThanOrEqual(2);
  const workers = ledger.db
    .prepare('SELECT * FROM agents WHERE parent_id = ? ORDER BY id')
    .all(id) as unknown as AgentRow[];
  expect(workers.map((w) => [w.role, w.status, w.turns])).toEqual([
    ['worker', 'done', 1],
    ['worker', 'done', 1],
  ]);
  // Every turn and run is charged to the agent and the run (fake: 1000 each).
  const used = (
    ledger.db.prepare("SELECT used FROM runs WHERE id = 'r1'").get() as {
      used: number;
    }
  ).used;
  expect(used).toBe(1000 * (orch.turns + 2));
  expect(orch.tokens).toBe(1000 * orch.turns);

  // Each agent held its own capability, named by file, never the parent's.
  // Workers ran in their own git worktree; the orchestrator in scratch.
  const cwdOf = (agent: string) => {
    const row = agentRow(agent);
    return row.worktree ?? join(dir, '.mg', 'agents', agent, 'work');
  };
  for (const w of workers) {
    expect(w.branch).toMatch(/^mg\//);
    const path = cwdOf(w.id);
    expect(path.startsWith(join(f.repo, '.worktrees'))).toBe(true);
    expect(
      execFileSync('git', ['-C', path, 'branch', '--show-current'], {
        encoding: 'utf8',
      }).trim(),
    ).toBe(w.branch);
  }
  expect(
    workers.filter(
      (w) =>
        existsSync(join(cwdOf(w.id), 'out.txt')) &&
        readFileSync(join(cwdOf(w.id), 'out.txt'), 'utf8') === 'two\n',
    ),
  ).toHaveLength(1);
  const envOf = (agent: string) =>
    JSON.parse(readFileSync(join(cwdOf(agent), 'env.json'), 'utf8')) as {
      keys: string[];
      server: string;
      tokenHash: string;
    };
  const orchEnv = envOf(id);
  expect(orchEnv.keys).toEqual([
    'MG_AGENT',
    'MG_CAPABILITY',
    'MG_PRODUCT',
    'MG_SERVER',
  ]);
  expect(orchEnv.server).toBe(app.origin);
  const dumped = workers.find((w) =>
    existsSync(join(cwdOf(w.id), 'env.json')),
  )!;
  const workerEnvDump = envOf(dumped.id);
  expect(workerEnvDump.tokenHash).not.toBe(orchEnv.tokenHash);
  const roleOf = (hash: string) =>
    ledger.db
      .prepare('SELECT role, agent FROM capabilities WHERE token_hash = ?')
      .get(hash) as { role: string; agent: string };
  expect(roleOf(orchEnv.tokenHash)).toEqual({
    role: 'orchestrator',
    agent: id,
  });
  expect(roleOf(workerEnvDump.tokenHash)).toEqual({
    role: 'worker',
    agent: dumped.id,
  });
  // The parent's MG_CAPABILITY (stubbed in this process) never reached one.
  expect(orchEnv.tokenHash).not.toBe(
    createHash('sha256').update(process.env.MG_CAPABILITY!).digest('hex'),
  );
  // No token is ever written anywhere under the product.
  expect(tokenFiles(dir)).toEqual([]);
  // Ended agents lose every capability (one per turn).
  for (const agent of [id, ...workers.map((w) => w.id)]) {
    expect(
      listCapabilities(ledger, 'r1')
        .filter((c) => c.agent === agent)
        .every((c) => c.revokedAt !== null),
    ).toBe(true);
  }
  expect(
    readFileSync(
      join(dir, '.mg', 'agents', id, 'work', '.mg', 'fake-orch.json'),
      'utf8',
    ),
  ).toContain(`"turn":${orch.turns}`);
});

it('stops an orchestrator after maxTurns and revokes its capability', async () => {
  await start({ intervalMs: 3_600_000, debounceMs: 0, idleMs: 0, maxTurns: 3 });
  turnOn(dir, 'task');
  const master = cap('master', 'r1-m').token;
  const o = await spawnVia(master, 'orchestrator', {
    brief: 'FAKE_ORCH * mark build running',
  });
  const id = o.body.id as string;
  await until(() => agentRow(id).status === 'stopped');
  expect(agentRow(id)).toMatchObject({
    turns: 3,
    note: 'maxTurns 3 reached',
  });
  await app.hierarchy.tick();
  expect(agentRow(id).turns).toBe(3);
  expect(
    listCapabilities(ledger, 'r1')
      .filter((c) => c.agent === id)
      .every((c) => c.revokedAt !== null),
  ).toBe(true);
});

it('stops live agents when the run ends', async () => {
  await start({ intervalMs: 3_600_000 });
  const master = cap('master', 'r1-m').token;
  const o = await spawnVia(master, 'orchestrator', {});
  // Rows not from the spawn queue (origin 'mirror', e.g. mirrored workers)
  // are never launched, reconciled or stopped here, even with a brief.
  ledger.write((db) =>
    db
      .prepare(
        "INSERT INTO agents (id, run, role, harness, status, brief) VALUES ('mirrored', 'r1', 'worker', 'fake', 'queued', 'FAKE_WRITE x.txt y')",
      )
      .run(),
  );
  turnOn(dir, 'task');
  await app.hierarchy.stop();
  await app.hierarchy.tick();
  await app.hierarchy.idle();
  expect(agentRow('mirrored')).toMatchObject({ status: 'queued', turns: 0 });
  ledger.write((db) =>
    db.prepare("UPDATE runs SET status = 'done' WHERE id = 'r1'").run(),
  );
  await app.hierarchy.tick();
  expect(agentRow('mirrored').status).toBe('queued');
  expect(agentRow(o.body.id as string)).toMatchObject({
    status: 'stopped',
    note: 'run ended',
  });
});

// CLI, against this in-process server (async spawn keeps it answering).
const entry = resolve('src/cli/index.ts');
const loader = resolve('node_modules/tsx/dist/loader.mjs');
function cli(args: string[], env: Record<string, string>) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (done, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', loader, entry, ...args],
        {
          cwd: dir,
          env: {
            ...process.env,
            METAENGINEER_HOME: f.home,
            MG_SERVER: app.origin,
            ...env,
          },
        },
      );
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('error', reject);
      child.on('close', (status) => done({ status, stdout, stderr }));
    },
  );
}
it('mg agent spawn queues through the agent API and refuses without a capability', async () => {
  await start({ intervalMs: 3_600_000 });
  const master = cap('master', 'r1-m').token;
  const queued = await cli(
    ['agent', 'spawn', '--role', 'orchestrator', '--harness', 'fake', '--json'],
    { MG_CAPABILITY: master },
  );
  expect(queued.status).toBe(0);
  const body = JSON.parse(queued.stdout) as { id: string; budget: number };
  expect(body.budget).toBe(10_000);
  expect(agentRow(body.id).status).toBe('queued');
  const denied = await cli(
    ['agent', 'spawn', '--role', 'worker', '--harness', 'fake'],
    {
      MG_CAPABILITY: master,
    },
  );
  expect(denied.status).not.toBe(0);
  expect(denied.stderr).toMatch(/op_denied/);
  expect(denied.stderr).not.toContain(master.slice(4));
  // An empty capability fails closed (slice 9), never falls back to files.
  const none = await cli(['agent', 'spawn', '--role', 'worker'], {
    MG_CAPABILITY: '',
  });
  expect(none.status).not.toBe(0);
  expect(none.stderr).toMatch(/set but empty/);
  const noRole = await cli(['agent', 'spawn'], { MG_CAPABILITY: master });
  expect(noRole.stderr).toMatch(/--role/);
});

it('shares the graph autonomy parallel budget between agents', async () => {
  await start({ intervalMs: 3_600_000, debounceMs: 0, idleMs: 3_600_000 });
  turnOn(dir, 'task', { parallel: 1 });
  const master = cap('master', 'r1-m').token;
  const brief = [
    'FAKE_ORCH 1 spawn worker fake budget=1000 FAKE_SLEEP 0.3',
    'FAKE_ORCH 1 spawn worker fake budget=1000 FAKE_SLEEP 0.3',
    'FAKE_ORCH * finish-when-children-done',
  ].join('\n');
  const id = (await spawnVia(master, 'orchestrator', { brief })).body
    .id as string;
  await app.hierarchy.tick();
  await app.hierarchy.idle();
  const children = () =>
    ledger.db
      .prepare('SELECT status FROM agents WHERE parent_id = ? ORDER BY id')
      .all(id) as { status: string }[];
  expect(children().map((c) => c.status)).toEqual(['queued', 'queued']);
  // One slot: exactly one worker starts; the orchestrator's turn waits too.
  await app.hierarchy.tick();
  expect(
    children()
      .map((c) => c.status)
      .sort(),
  ).toEqual(['queued', 'running']);
  expect(agentRow(id).status).toBe('waiting');
  await until(() => agentRow(id).status === 'done');
  expect(children().map((c) => c.status)).toEqual(['done', 'done']);
});

it('reads turn settings from product.json, overridable by the server', async () => {
  expect(turnSettings({})).toEqual(TURN_DEFAULTS);
  expect(
    turnSettings({
      orchestration: { maxTurns: 5, debounceSeconds: 2, idleMinutes: 1 },
    }),
  ).toEqual({ maxTurns: 5, debounceMs: 2000, idleMs: 60_000 });
  expect(
    turnSettings(
      { orchestration: { maxTurns: 0, debounceSeconds: -1 } },
      { idleMs: 5 },
    ),
  ).toEqual({ ...TURN_DEFAULTS, idleMs: 5 });
  const path = join(dir, 'product.json');
  writeFileSync(
    path,
    JSON.stringify({
      ...JSON.parse(readFileSync(path, 'utf8')),
      orchestration: { maxTurns: 2, debounceSeconds: 0, idleMinutes: 0 },
    }),
  );
  await start({ intervalMs: 3_600_000 });
  turnOn(dir, 'task');
  const master = cap('master', 'r1-m').token;
  const id = (
    await spawnVia(master, 'orchestrator', {
      brief: 'FAKE_ORCH * mark build running',
    })
  ).body.id as string;
  await until(() => agentRow(id).status === 'stopped');
  expect(agentRow(id)).toMatchObject({ turns: 2, note: 'maxTurns 2 reached' });
});

/** A queued worker under a non-spawn orchestrator row, so only it launches. */
function queueWorkers(count: number, brief = 'FAKE_WRITE out.txt ok') {
  ledger.write((db) =>
    db
      .prepare(
        "INSERT INTO agents (id, run, parent_id, role, status) VALUES ('om', 'r1', 'r1-m', 'orchestrator', 'running')",
      )
      .run(),
  );
  const o = forged('orchestrator', 'om', ['agent.spawn.worker']);
  return Array.from(
    { length: count },
    () =>
      spawnAgent(
        ledger,
        o,
        { role: 'worker', harness: 'fake', budget: 100, brief },
        getHarness,
      ).id,
  );
}

it('claims rows atomically: two launchers never double-launch or overfill', async () => {
  await start({ intervalMs: 3_600_000 });
  turnOn(dir, 'task', { parallel: 1 });
  const ids = queueWorkers(2, 'FAKE_SLEEP 0.3');
  const other = createHierarchyLauncher(f.home, {
    origin: app.origin,
    intervalMs: 3_600_000,
  });
  try {
    await Promise.all([app.hierarchy.tick(), other.tick()]);
    const rows = () => ids.map(agentRow);
    // One slot: exactly one worker started, once.
    expect(
      rows()
        .map((r) => r.status)
        .sort(),
    ).toEqual(['queued', 'running']);
    expect(rows().reduce((n, r) => n + r.turns, 0)).toBe(1);
    // The other launcher neither adopts nor ends a live launcher's turn.
    await other.tick();
    await Promise.all([app.hierarchy.idle(), other.idle()]);
    const first = rows().find((r) => r.turns === 1)!;
    expect(first.status).toBe('done');
    expect(readGraph(dir, 'task').autonomy!.used).toMatchObject({
      tokens: 1000,
      tokensUnknownRuns: 0,
      workers: 1,
    });
    for (let i = 0; i < 20 && rows().some((r) => r.status !== 'done'); i++) {
      await Promise.all([app.hierarchy.tick(), other.tick()]);
      await Promise.all([app.hierarchy.idle(), other.idle()]);
    }
    expect(rows().map((r) => [r.status, r.turns])).toEqual([
      ['done', 1],
      ['done', 1],
    ]);
  } finally {
    await other.stop();
    other.close();
  }
});

it('adopts running turns after a restart only by pid and start time', async () => {
  await start({ intervalMs: 3_600_000, pollMs: 50 });
  turnOn(dir, 'task');
  const sleeper = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const overdue = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const reused = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const gone = spawn('true', [], { stdio: 'ignore' });
  await new Promise((done) => gone.once('exit', done));
  const insert = (
    id: string,
    pid: number,
    pidStart: string | undefined,
    startedAt: string,
  ) =>
    ledger.write((db) =>
      db
        .prepare(
          `INSERT INTO agents (id, run, parent_id, role, harness, status, origin,
             pid, pid_start, turns, turn_started_at, claimed_by, started_at)
           VALUES (?, 'r1', 'r1-m', 'child', 'fake', 'running', 'spawn', ?, ?, 1, ?,
             'hl_999999999_000000000000_dead', ?)`,
        )
        .run(id, pid, pidStart ?? 'gone', startedAt, startedAt),
    );
  const now = new Date().toISOString();
  insert('adopt', sleeper.pid!, processStartTime(sleeper.pid!), now);
  insert(
    'late',
    overdue.pid!,
    processStartTime(overdue.pid!),
    new Date(Date.now() - 3_600_000).toISOString(),
  );
  // Same pid, other start time: a reused pid is never adopted or signalled.
  insert('reused', reused.pid!, 'Thu Jan  1 00:00:00 1970', now);
  insert('dead', gone.pid!, undefined, now);
  for (const id of ['adopt', 'late', 'reused', 'dead']) cap('child', id);
  const live = (id: string) =>
    listCapabilities(ledger, 'r1').filter(
      (c) => c.agent === id && c.revokedAt === null,
    ).length;
  try {
    await app.hierarchy.tick();
    for (const id of ['dead', 'reused']) {
      expect(agentRow(id)).toMatchObject({ status: 'waiting', pid: null });
      expect(live(id)).toBe(0);
    }
    expect(reused.exitCode ?? reused.signalCode).toBeNull();
    // Same pid and start time: adopted, still running, capability kept.
    expect(agentRow('adopt').status).toBe('running');
    expect(live('adopt')).toBe(1);
    // Past its deadline: the adopted group is killed, then the turn ends.
    const end = Date.now() + 10_000;
    while (agentRow('late').status === 'running' && Date.now() < end)
      await sleep(50);
    expect(agentRow('late').status).toBe('waiting');
    process.kill(-sleeper.pid!, 'SIGKILL');
    await app.hierarchy.idle();
    expect(agentRow('adopt')).toMatchObject({ status: 'waiting', pid: null });
    expect(live('adopt')).toBe(0);
    // Unknown usage is charged to the autonomy budget once per lost turn.
    expect(readGraph(dir, 'task').autonomy!.used.tokensUnknownRuns).toBe(4);
    expect(agentRow('adopt').charged_turn).toBe(1);
  } finally {
    for (const child of [sleeper, overdue, reused])
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        /* Gone. */
      }
  }
});

it('terminates running turns when the run ends', async () => {
  await start({ intervalMs: 3_600_000, graceMs: 200 });
  turnOn(dir, 'task');
  const master = cap('master', 'r1-m').token;
  const id = (
    await spawnVia(master, 'orchestrator', { brief: 'FAKE_SLEEP 30' })
  ).body.id as string;
  await app.hierarchy.tick();
  expect(agentRow(id).status).toBe('running');
  const pid = agentRow(id).pid!;
  ledger.write((db) =>
    db.prepare("UPDATE runs SET status = 'done' WHERE id = 'r1'").run(),
  );
  const before = Date.now();
  await app.hierarchy.tick();
  await app.hierarchy.idle();
  expect(Date.now() - before).toBeLessThan(10_000);
  expect(agentRow(id)).toMatchObject({
    status: 'stopped',
    note: 'run ended',
    pid: null,
  });
  expect(() => process.kill(pid, 0)).toThrow();
  expect(
    listCapabilities(ledger, 'r1').filter(
      (c) => c.agent === id && c.revokedAt === null,
    ),
  ).toEqual([]);
});

it('fails a turn whose executable does not exist, without crashing', async () => {
  await start({
    intervalMs: 3_600_000,
    resolveHarness: (id) =>
      id === 'fake'
        ? { ...getHarness('fake'), command: () => ['/nonexistent/mg-nope'] }
        : getHarness(id),
  });
  turnOn(dir, 'task');
  const [id] = queueWorkers(1);
  await app.hierarchy.tick();
  await app.hierarchy.idle();
  // The launch wrapper's exec fails (exit 127): the turn ends failed.
  expect(agentRow(id)).toMatchObject({ status: 'failed', pid: null });
  expect(
    listCapabilities(ledger, 'r1').filter(
      (c) => c.agent === id && c.revokedAt === null,
    ),
  ).toEqual([]);
  // The server still answers.
  expect((await fetch(`${app.origin}/`)).status).toBeLessThan(500);
});

it('retries a failed budget charge and holds the next turn until it lands', async () => {
  let fail = true;
  await start({
    intervalMs: 3_600_000,
    debounceMs: 0,
    idleMs: 0,
    maxTurns: 5,
    beforeCharge: () => {
      if (fail) throw new Error('graph busy');
    },
  });
  turnOn(dir, 'task');
  const master = cap('master', 'r1-m').token;
  const id = (
    await spawnVia(master, 'orchestrator', {
      brief: 'FAKE_ORCH * mark build running',
    })
  ).body.id as string;
  await app.hierarchy.tick();
  await app.hierarchy.idle();
  expect(agentRow(id)).toMatchObject({
    status: 'waiting',
    turns: 1,
    charged_turn: 0,
    turn_tokens: 1000,
  });
  expect(readGraph(dir, 'task').autonomy!.used.tokens).toBe(0);
  // Uncharged: no further turn is claimed.
  await app.hierarchy.tick();
  await app.hierarchy.idle();
  expect(agentRow(id).turns).toBe(1);
  fail = false;
  await app.hierarchy.tick();
  expect(agentRow(id).charged_turn).toBe(1);
  expect(readGraph(dir, 'task').autonomy!.used.tokens).toBe(1000);
  await app.hierarchy.idle();
  // The retry charged once; the next turn then ran and was charged too.
  expect(agentRow(id).turns).toBe(2);
  expect(readGraph(dir, 'task').autonomy!.used.tokens).toBe(2000);
});

it('shares parallel slots with swarm workers under the graph lock', async () => {
  await start({ intervalMs: 3_600_000 });
  turnOn(dir, 'task', { parallel: 2 });
  const [a, b] = queueWorkers(2, 'FAKE_SLEEP 0.5');
  // One swarm worker runs: one slot left for the two spawned workers.
  const swarm = reserveWork(dir, 'task', {
    node: 'build',
    item: 'x',
    round: 1,
    kind: 'implement',
    harness: 'fake',
    brief: 'FAKE_WRITE a.txt x',
  });
  writeJson(workPath(dir, 'task', swarm.id), {
    ...swarm,
    result: 'running',
    startedAt: new Date().toISOString(),
  });
  expect(hierarchySlots(dir, 'task')).toBe(0);
  await app.hierarchy.tick();
  expect([agentRow(a).status, agentRow(b).status].sort()).toEqual([
    'queued',
    'running',
  ]);
  // The swarm side sees the spawned worker's slot too.
  expect(hierarchySlots(dir, 'task')).toBe(1);
  await app.hierarchy.idle();
  expect(hierarchySlots(dir, 'task')).toBe(0);
});

it('charges the autonomy budget the supervisor enforces; exhaustion stops launches', async () => {
  await start({ intervalMs: 3_600_000, debounceMs: 0 });
  turnOn(dir, 'task', { tokens: 1000 });
  const master = cap('master', 'r1-m').token;
  const id = (
    await spawnVia(master, 'orchestrator', {
      brief: 'FAKE_ORCH 1 spawn worker fake budget=1000 FAKE_WRITE out.txt ok',
    })
  ).body.id as string;
  await app.hierarchy.tick();
  await app.hierarchy.idle();
  const graph = readGraph(dir, 'task');
  expect(graph.autonomy).toMatchObject({
    on: false,
    stoppedReason: 'tokens budget exhausted',
  });
  expect(graph.autonomy!.used.tokens).toBe(1000);
  for (let i = 0; i < 3; i++) {
    await app.hierarchy.tick();
    await app.hierarchy.idle();
  }
  const workers = ledger.db
    .prepare('SELECT status, turns FROM agents WHERE parent_id = ?')
    .all(id);
  expect(workers).toEqual([{ status: 'queued', turns: 0 }]);
  expect(agentRow(id)).toMatchObject({ status: 'waiting', turns: 1 });
});

it('rechecks autonomy after the worktree await and gives the claim back', async () => {
  await start({ intervalMs: 3_600_000 });
  turnOn(dir, 'task');
  const [id] = queueWorkers(1);
  // The tick claims the row and awaits the worktree; autonomy goes off then.
  const ticked = app.hierarchy.tick();
  expect(agentRow(id)).toMatchObject({ status: 'starting' });
  turnOff(dir, 'task', 'human stop', 'ui');
  await ticked;
  await app.hierarchy.idle();
  expect(agentRow(id)).toMatchObject({
    status: 'queued',
    turns: 0,
    claimed_by: null,
  });
  expect(listCapabilities(ledger, 'r1').filter((c) => c.agent === id)).toEqual(
    [],
  );
});

const DEAD_LAUNCHER = 'hl_999999999_000000000000_dead';
function sleeper() {
  return spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
}
function killAll(children: ReturnType<typeof spawn>[]) {
  for (const child of children)
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      /* Gone. */
    }
}
const liveCaps = (id: string) =>
  listCapabilities(ledger, 'r1').filter(
    (c) => c.agent === id && c.revokedAt === null,
  ).length;

it('lets a master capability without an agents row start the orchestrator', async () => {
  await start({ intervalMs: 3_600_000 });
  const token = cap('master', 'attached-master').token;
  expect(getAgent(ledger.db, 'attached-master')).toBeUndefined();
  const o = await spawnVia(token, 'orchestrator');
  expect(o.status).toBe(200);
  expect(agentRow(o.body.id as string)).toMatchObject({
    parent_id: 'attached-master',
    budget: 10_000,
  });
  // Still one orchestrator per run, and still no worker from the master.
  expect((await spawnVia(token, 'orchestrator')).status).toBe(409);
  expect((await spawnVia(token, 'worker')).body.code).toBe('op_denied');
});

it('keeps supervising a reported row until its process exits', async () => {
  await start({ intervalMs: 3_600_000, pollMs: 50 });
  turnOn(dir, 'task');
  const child = sleeper();
  try {
    ledger.write((db) =>
      db
        .prepare(
          `INSERT INTO agents (id, run, parent_id, role, harness, status, origin,
             pid, pid_start, turns, turn_started_at, claimed_by, started_at)
           VALUES ('rep', 'r1', 'r1-m', 'child', 'fake', 'running', 'spawn', ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          child.pid!,
          processStartTime(child.pid!)!,
          new Date().toISOString(),
          DEAD_LAUNCHER,
          new Date().toISOString(),
        ),
    );
    cap('child', 'rep');
    // The agent reported done while its process keeps running.
    ledger.write((db) =>
      db.prepare("UPDATE agents SET status = 'done' WHERE id = 'rep'").run(),
    );
    await app.hierarchy.tick();
    // Adopted: reported done, but its process still holds a slot.
    expect(agentRow('rep')).toMatchObject({ status: 'done', pid: child.pid });
    expect(hierarchySlots(dir, 'task')).toBe(1);
    process.kill(-child.pid!, 'SIGKILL');
    await app.hierarchy.idle();
    expect(agentRow('rep')).toMatchObject({
      status: 'done',
      pid: null,
      charged_turn: 1,
    });
    expect(liveCaps('rep')).toBe(0);
    expect(hierarchySlots(dir, 'task')).toBe(0);
  } finally {
    killAll([child]);
  }
});

it('recovers a launch that crashed between spawn and recording its pid', async () => {
  await start({ intervalMs: 3_600_000, pollMs: 50, launchGraceMs: 1000 });
  turnOn(dir, 'task');
  const alive = sleeper();
  const gone = spawn('true', [], { stdio: 'ignore' });
  await new Promise((done) => gone.once('exit', done));
  const starting = (id: string, nonce: string, claimedAt: Date) => {
    ledger.write((db) =>
      db
        .prepare(
          `INSERT INTO agents (id, run, parent_id, role, harness, status, origin,
             turns, claimed_by, claimed_at, launch_nonce, started_at)
           VALUES (?, 'r1', 'r1-m', 'child', 'fake', 'starting', 'spawn', 0, ?, ?, ?, ?)`,
        )
        .run(
          id,
          DEAD_LAUNCHER,
          claimedAt.toISOString(),
          nonce,
          claimedAt.toISOString(),
        ),
    );
    mkdirSync(join(dir, '.mg', 'agents', id), { recursive: true });
    return join(dir, '.mg', 'agents', id, `launch-${nonce}.pid`);
  };
  try {
    writeFileSync(starting('live', 'n1', new Date()), `${alive.pid}\n`);
    writeFileSync(starting('dead', 'n2', new Date()), `${gone.pid}\n`);
    starting('pending', 'n3', new Date());
    starting('never', 'n4', new Date(Date.now() - 60_000));
    await app.hierarchy.tick();
    // A live process of that launch: recorded as the running turn.
    expect(agentRow('live')).toMatchObject({
      status: 'running',
      pid: alive.pid,
      turns: 1,
    });
    // No pid file yet, within the grace: never relaunched meanwhile.
    expect(agentRow('pending').status).toBe('starting');
    // No pid file after the grace: it never spawned; the claim is back.
    expect(agentRow('never')).toMatchObject({ status: 'queued', turns: 0 });
    await app.hierarchy.tick();
    // Dead process of that launch: ended as a lost turn, never relaunched twice.
    expect(agentRow('dead')).toMatchObject({
      status: 'waiting',
      turns: 1,
      pid: null,
    });
    // The live one is adopted and ends when its process does.
    expect(agentRow('live').status).toBe('running');
    process.kill(-alive.pid!, 'SIGKILL');
    await app.hierarchy.idle();
    expect(agentRow('live')).toMatchObject({ status: 'waiting', pid: null });
  } finally {
    killAll([alive]);
  }
});

it('writes the launch pid file before the harness runs', async () => {
  await start({ intervalMs: 3_600_000 });
  turnOn(dir, 'task');
  const master = cap('master', 'r1-m').token;
  const id = (await spawnVia(master, 'orchestrator', { brief: 'FAKE_SLEEP 1' }))
    .body.id as string;
  await app.hierarchy.tick();
  const row = agentRow(id);
  const file = join(dir, '.mg', 'agents', id, `launch-${row.launch_nonce}.pid`);
  expect(readFileSync(file, 'utf8').trim()).toBe(String(row.pid));
  await app.hierarchy.idle();
  expect(existsSync(file)).toBe(false);
});

it('never finalizes a turn when ps cannot tell', async () => {
  let blind = true;
  await start({
    intervalMs: 3_600_000,
    pollMs: 50,
    processStart: (pid) => (blind ? undefined : processStartTime(pid)),
  });
  turnOn(dir, 'task');
  const child = sleeper();
  try {
    ledger.write((db) =>
      db
        .prepare(
          `INSERT INTO agents (id, run, parent_id, role, harness, status, origin,
             pid, pid_start, turns, turn_started_at, claimed_by, started_at)
           VALUES ('blind', 'r1', 'r1-m', 'child', 'fake', 'running', 'spawn', ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          child.pid!,
          processStartTime(child.pid!)!,
          new Date().toISOString(),
          DEAD_LAUNCHER,
          new Date().toISOString(),
        ),
    );
    await app.hierarchy.tick();
    await app.hierarchy.tick();
    expect(agentRow('blind')).toMatchObject({
      status: 'running',
      pid: child.pid,
      charged_turn: 0,
    });
    blind = false;
    await app.hierarchy.tick();
    expect(agentRow('blind').status).toBe('running');
    // Watching again; while blind it keeps watching, then ends on ESRCH.
    blind = true;
    process.kill(-child.pid!, 'SIGKILL');
    await app.hierarchy.idle();
    expect(agentRow('blind')).toMatchObject({ status: 'waiting', pid: null });
  } finally {
    killAll([child]);
  }
});
