import { spawn } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { loopbackOrigin } from '../src/cli/agentClient.js';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import { createAgentApi } from '../src/server/agentApi.js';
import { agentId, createLedgerMirror } from '../src/core/mirror.js';
import { workPath } from '../src/core/work.js';
import { createProduct } from '../src/core/products.js';
import {
  createGraph,
  readEvents,
  readGraph,
  setNode,
  writeGraph,
} from '../src/core/graphs.js';
import { type Ledger, openLedger } from '../src/core/ledger.js';
import {
  issueCapability,
  revokeCapability,
  type Role,
} from '../src/core/capabilities.js';
import { fixture } from './helpers.js';

let f: ReturnType<typeof fixture>;
let app: Awaited<ReturnType<typeof createApp>>;
let ledger: Ledger;
let dir: string;
const tokens: string[] = [];

function product(id: string) {
  createProduct(f.home, {
    id,
    name: id,
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const path = join(f.home, id);
  createGraph(path, 'task', { title: 'Task' });
  writeGraph(
    path,
    'task',
    'flowchart TB\nbuild[Build] --> review{Review?}\nother[Other]',
  );
  createGraph(path, 'side', { title: 'Side' });
  writeGraph(path, 'side', 'flowchart TB\nbuild[Build]');
  return path;
}
function startRun(l: Ledger, run: string, graph = 'task') {
  l.write((db) => {
    db.prepare(
      'INSERT INTO runs (id, graph, started_at, status) VALUES (?, ?, ?, ?)',
    ).run(run, graph, new Date().toISOString(), 'running');
    for (const [agent, role] of [
      ['o1', 'orchestrator'],
      ['w1', 'worker'],
      ['m1', 'master'],
    ])
      db.prepare(
        'INSERT INTO agents (id, run, role, status) VALUES (?, ?, ?, ?)',
      ).run(`${run}-${agent}`, run, role, 'running');
  });
}
function cap(
  role: Role,
  options: { run?: string; agent?: string; ops?: string[]; l?: Ledger } = {},
) {
  const run = options.run ?? 'r1';
  const issued = issueCapability(options.l ?? ledger, {
    role,
    run,
    agent:
      options.agent ??
      `${run}-${{ orchestrator: 'o1', child: 'o1', worker: 'w1', master: 'm1' }[role]}`,
    ...(options.ops ? { ops: options.ops } : {}),
  });
  tokens.push(issued.token);
  return issued;
}

beforeEach(async () => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  dir = product('demo');
  ledger = openLedger(dir);
  startRun(ledger, 'r1');
  app = await createApp({ home: f.home, port: 0 });
});
afterEach(async () => {
  await app.close();
  ledger.close();
  f.cleanup();
  tokens.length = 0;
  vi.unstubAllEnvs();
});

async function agent(
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${app.origin}/api/agent/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  // No response ever echoes a capability, whichever was presented.
  for (const token of tokens) expect(text).not.toContain(token.slice(4));
  expect(text).not.toContain(app.token);
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
  };
}
const mark = (token?: string, extra: Record<string, unknown> = {}) =>
  agent('demo/mark', token, { node: 'build', status: 'done', ...extra });

it('marks, adds evidence and reads status for an orchestrator on its run graph', async () => {
  const { token } = cap('orchestrator');
  expect(await mark(token)).toMatchObject({
    status: 200,
    body: { status: 'done' },
  });
  expect(
    await agent('demo/evidence', token, {
      node: 'build',
      summary: 'tests pass',
      ok: true,
    }),
  ).toMatchObject({ status: 200, body: { summary: 'tests pass', ok: true } });
  const graph = readGraph(dir, 'task');
  expect(graph.nodes.build.status).toBe('done');
  expect(graph.nodes.build.evidence?.at(-1)?.summary).toBe('tests pass');
  // The other graph is untouched: the graph comes from the run.
  expect(readGraph(dir, 'side').nodes.build.status).toBe('pending');
  const status = await agent('demo/status', token);
  expect(status).toMatchObject({
    status: 200,
    body: {
      id: 'task',
      capability: { role: 'orchestrator', run: 'r1', graph: 'task' },
    },
  });
  expect(JSON.stringify(status.body)).not.toMatch(/hash/);
});

it('attributes API writes to the capability, never to MG_SESSION or the body', async () => {
  vi.stubEnv('MG_SESSION', 'server-session');
  const { token } = cap('orchestrator');
  expect(
    (await mark(token, { session: 'forged', agent: 'forged', by: 'ui' }))
      .status,
  ).toBe(200);
  expect(
    (
      await agent('demo/evidence', token, {
        node: 'build',
        summary: 'checked',
        session: 'forged',
        agent: 'forged',
      })
    ).status,
  ).toBe(200);
  const events = readEvents(dir, 'task').filter((e) => e.node === 'build');
  for (const type of ['mark', 'evidence'] as const) {
    const event = events.filter((e) => e.type === type).at(-1)!;
    expect(event).toMatchObject({ agent: 'r1-o1', run: 'r1', by: 'agent-api' });
    expect(event.session).toBeUndefined();
  }
  const evidence = readGraph(dir, 'task').nodes.build.evidence!.at(-1)!;
  expect(evidence).toMatchObject({ agent: 'r1-o1', run: 'r1' });
  expect(evidence.session).toBeUndefined();
});

it('refuses missing, foreign and non-capability credentials', async () => {
  const { token } = cap('orchestrator');
  expect(await mark()).toMatchObject({
    status: 401,
    body: { code: 'missing_capability' },
  });
  // The startup token never authorises an agent route.
  expect(await mark(app.token)).toMatchObject({
    status: 401,
    body: { code: 'capability_unknown' },
  });
  expect(await mark(`mgc_${'A'.repeat(43)}`)).toMatchObject({
    status: 401,
    body: { code: 'capability_unknown' },
  });
  // An operator cookie (dev session) is refused even with a valid capability.
  expect(
    await agent(
      'demo/mark',
      token,
      { node: 'build', status: 'done' },
      { Cookie: `mg-dev-token=${app.token}` },
    ),
  ).toMatchObject({ status: 401, body: { code: 'cookie_not_accepted' } });
  expect(
    await agent(
      'demo/mark',
      token,
      { node: 'build', status: 'done' },
      { Origin: app.origin },
    ),
  ).toMatchObject({ status: 403, body: { code: 'origin_not_accepted' } });
  // A token of product demo is unknown to product other, and to a missing one.
  const other = product('other');
  const otherLedger = openLedger(other);
  try {
    startRun(otherLedger, 'r1');
    expect(
      await agent('other/mark', token, { node: 'build', status: 'done' }),
    ).toMatchObject({ status: 401, body: { code: 'capability_unknown' } });
  } finally {
    otherLedger.close();
  }
  expect(
    await agent('nope/mark', token, { node: 'build', status: 'done' }),
  ).toMatchObject({ status: 401, body: { code: 'capability_unknown' } });
  expect(readGraph(dir, 'task').nodes.build.status).toBe('pending');
});

it('never lets a capability reach an operator route', async () => {
  const { token } = cap('master');
  const response = await fetch(`${app.origin}/api/products`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(401);
  const text = await response.text();
  expect(text).not.toContain(token.slice(4));
  expect(JSON.parse(text)).toMatchObject({ code: 'capability_not_accepted' });
});

it('checks the op per role and per capability', async () => {
  // Master refusal: no marking agent steps (no node.update).
  const master = cap('master').token;
  expect(await mark(master)).toMatchObject({
    status: 403,
    body: { code: 'op_denied' },
  });
  expect(await mark(cap('worker').token)).toMatchObject({
    status: 403,
    body: { code: 'op_denied' },
  });
  // An orchestrator capability narrowed to read cannot mark.
  const narrow = cap('orchestrator', { ops: ['read'] }).token;
  expect(await mark(narrow)).toMatchObject({
    status: 403,
    body: { code: 'op_denied' },
  });
  expect((await agent('demo/status', narrow)).status).toBe(200);
  // The master holds no self.report (slice 10 gave it to orchestrators and
  // children for their own row, which ends their turns).
  expect(await agent('demo/report', master, { status: 'done' })).toMatchObject({
    status: 403,
    body: { code: 'op_denied' },
  });
  expect(readGraph(dir, 'task').nodes.build.status).toBe('pending');
});

it('refuses expired, revoked and ended-run capabilities', async () => {
  const expired = issueCapability(ledger, {
    role: 'orchestrator',
    run: 'r1',
    agent: 'r1-o1',
    ttlMs: 1000,
    now: new Date(Date.now() - 5000),
  }).token;
  tokens.push(expired);
  expect(await mark(expired)).toMatchObject({
    status: 401,
    body: { code: 'capability_expired' },
  });
  const revoked = cap('orchestrator');
  revokeCapability(ledger, revoked.capability.id);
  expect(await mark(revoked.token)).toMatchObject({
    status: 401,
    body: { code: 'capability_revoked' },
  });
  const live = cap('orchestrator').token;
  ledger.write((db) =>
    db
      .prepare('UPDATE runs SET ended_at = ?, status = ? WHERE id = ?')
      .run(new Date().toISOString(), 'done', 'r1'),
  );
  expect(await mark(live)).toMatchObject({
    status: 401,
    body: { code: 'capability_ended' },
  });
  expect(readGraph(dir, 'task').nodes.build.status).toBe('pending');
});

it('keeps requests to the run graph and rejects bad input without echoing it', async () => {
  const { token } = cap('orchestrator');
  expect(await mark(token, { graph: 'side' })).toMatchObject({
    status: 403,
    body: { code: 'capability_scope' },
  });
  expect((await mark(token, { graph: 'task' })).status).toBe(200);
  expect(await agent('demo/nope', token, {})).toMatchObject({
    status: 404,
    body: { code: 'unknown_route' },
  });
  expect(await agent('demo/mark', token)).toMatchObject({
    status: 405,
    body: { code: 'method_not_allowed' },
  });
  const raw = await fetch(`${app.origin}/api/agent/demo/mark`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: `${token} not json`,
  });
  expect(raw.status).toBe(400);
  expect(await raw.text()).not.toContain(token.slice(4));
  // A human gate is refused by the core rule, as on the CLI.
  setNode(dir, 'task', 'review', { owner: 'human' });
  expect(
    await agent('demo/mark', token, { node: 'review', status: 'done' }),
  ).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
});

it('records heartbeats and worker reports on the caller’s own row only', async () => {
  const worker = cap('worker').token;
  expect(await agent('demo/heartbeat', worker, {})).toMatchObject({
    status: 200,
    body: { agent: 'r1-w1' },
  });
  expect(
    await agent('demo/report', worker, { status: 'merged' }),
  ).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
  expect(await agent('demo/report', worker, { status: 'done' })).toMatchObject({
    status: 200,
    body: { status: 'done' },
  });
  const rows = ledger.db
    .prepare('SELECT id, status, heartbeat_at, claimed_done_at FROM agents')
    .all() as {
    id: string;
    status: string;
    heartbeat_at: string | null;
    claimed_done_at: string | null;
  }[];
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  expect(byId['r1-w1']).toMatchObject({ status: 'done' });
  expect(byId['r1-w1'].claimed_done_at).not.toBeNull();
  expect(byId['r1-o1']).toMatchObject({
    status: 'running',
    heartbeat_at: null,
  });
  // A finished row is never rewritten: a reported or ended row ends the
  // capability, and a verified row is refused by the report itself.
  expect(
    await agent('demo/report', worker, { status: 'failed' }),
  ).toMatchObject({ status: 401, body: { code: 'capability_ended' } });
  const reset = (column: string) =>
    ledger.write((db) =>
      db
        .prepare(
          `UPDATE agents SET status = 'running', verified_done_at = NULL, ended_at = NULL, ${column} = ? WHERE id = 'r1-w1'`,
        )
        .run(new Date().toISOString()),
    );
  reset('verified_done_at');
  expect(await agent('demo/report', worker, { status: 'done' })).toMatchObject({
    status: 409,
    body: { code: 'agent_finalized' },
  });
  reset('ended_at');
  expect(await agent('demo/report', worker, { status: 'done' })).toMatchObject({
    status: 401,
    body: { code: 'capability_ended' },
  });
  expect(
    ledger.db.prepare("SELECT status FROM agents WHERE id = 'r1-w1'").get(),
  ).toMatchObject({ status: 'running' });
  // A capability whose agent row is gone grants nothing.
  ledger.write((db) =>
    db.prepare("DELETE FROM agents WHERE id = 'r1-w1'").run(),
  );
  expect(await agent('demo/heartbeat', worker, {})).toMatchObject({
    status: 401,
    body: { code: 'capability_ended' },
  });
});

// CLI API-only mode, against this in-process server (async spawn, so the
// server keeps answering while the CLI runs).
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
      child.on('close', (status) => {
        for (const token of tokens) {
          expect(stdout).not.toContain(token.slice(4));
          expect(stderr).not.toContain(token.slice(4));
        }
        done({ status, stdout, stderr });
      });
    },
  );
}

it('CLI with a capability marks and reports through the agent API', async () => {
  const token = cap('orchestrator').token;
  const marked = await cli(['mark', 'build', 'running', '--note', 'go'], {
    MG_CAPABILITY: token,
  });
  expect(marked.status, marked.stderr).toBe(0);
  expect(marked.stdout).toContain('build: running — go');
  const evidence = await cli(['evidence', 'build', 'all green', '--ok'], {
    MG_CAPABILITY: token,
  });
  expect(evidence.status, evidence.stderr).toBe(0);
  const graph = readGraph(dir, 'task');
  expect(graph.nodes.build).toMatchObject({ status: 'running', note: 'go' });
  expect(graph.nodes.build.evidence?.at(-1)).toMatchObject({ ok: true });
  const status = await cli(['status', '--json'], { MG_CAPABILITY: token });
  expect(status.status, status.stderr).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({ id: 'task' });
  // A capability file works the same; workers report their own result.
  const file = join(f.root, 'worker.token');
  writeFileSync(file, `${cap('worker').token}\n`, { mode: 0o600 });
  const beat = await cli(['agent', 'heartbeat'], { MG_CAPABILITY_FILE: file });
  expect(beat.status, beat.stderr).toBe(0);
  const report = await cli(['agent', 'report', 'failed'], {
    MG_CAPABILITY_FILE: file,
  });
  expect(report.status, report.stderr).toBe(0);
  expect(
    ledger.db.prepare('SELECT status FROM agents WHERE id = ?').get('r1-w1'),
  ).toMatchObject({ status: 'failed' });
});

it('CLI with a capability refuses direct writes and surfaces API refusals', async () => {
  const before = readGraph(dir, 'task');
  const token = cap('master').token;
  for (const args of [
    ['graph', 'write', 'task', '--file', '/dev/null'],
    ['node', 'set', 'build', '--owner', 'human'],
    ['gate', 'open', 'review'],
    ['swarm', 'start', 'build'],
    ['graph', 'use', 'side'],
    ['serve'],
  ]) {
    const result = await cli(args, { MG_CAPABILITY: token });
    expect(result.status, args.join(' ')).toBe(1);
    expect(result.stderr).toContain('only through the agent API');
  }
  // The master may not mark agent steps: the server refuses by role.
  const refused = await cli(['mark', 'build', 'done'], {
    MG_CAPABILITY: token,
  });
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('(op_denied)');
  // Graph scope is enforced for --graph too.
  const scoped = await cli(['mark', 'build', 'done', '--graph', 'side'], {
    MG_CAPABILITY: cap('orchestrator').token,
  });
  expect(scoped.stderr).toContain('(capability_scope)');
  const after = readGraph(dir, 'task');
  expect(after.nodes).toEqual(before.nodes);
  expect(after.mermaid).toBe(before.mermaid);
  expect(readGraph(dir, 'side').nodes.build.status).toBe('pending');
  // Without a capability, mg agent is refused.
  const bare = await cli(['agent', 'heartbeat'], {});
  expect(bare.status).toBe(1);
  expect(bare.stderr).toContain('needs a capability');
});

it('sends the capability only to a loopback http origin', async () => {
  for (const ok of ['http://127.0.0.1:4410', 'http://127.0.0.1:4410/'])
    expect(loopbackOrigin(ok)).toBe('http://127.0.0.1:4410');
  for (const bad of [
    'https://127.0.0.1:4410',
    'http://127.0.0.1',
    'http://example.com:4410',
    'http://0.0.0.0:4410',
    'http://localhost:4410',
    'http://[::1]:4410',
    'http://127.0.0.1.example.com:4410',
    'http://user:pw@127.0.0.1:4410',
    'http://127.0.0.1:4410/api',
    'not a url',
  ])
    expect(() => loopbackOrigin(bad), bad).toThrow(/MG_SERVER/);
  // A listener that any non-loopback name would reach sees no request.
  let requests = 0;
  const trap = createServer((_req, res) => {
    requests++;
    res.end('{}');
  });
  await new Promise<void>((done) => trap.listen(0, '0.0.0.0', done));
  try {
    const port = (trap.address() as { port: number }).port;
    const result = await cli(['mark', 'build', 'done'], {
      MG_CAPABILITY: cap('orchestrator').token,
      MG_SERVER: `http://0.0.0.0:${port}`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MG_SERVER must be');
    expect(requests).toBe(0);
  } finally {
    await new Promise((done) => trap.close(done));
  }
});

it('fails closed when a capability variable is set but empty', async () => {
  const before = readGraph(dir, 'task');
  const empty = join(f.root, 'empty.token');
  writeFileSync(empty, '\n');
  const envs: Record<string, string>[] = [
    { MG_CAPABILITY: '' },
    { MG_CAPABILITY: '  ' },
    { MG_CAPABILITY_FILE: '' },
    { MG_CAPABILITY_FILE: empty },
  ];
  for (const env of envs)
    for (const args of [
      ['mark', 'build', 'done'],
      ['graph', 'write', 'task', '--file', '/dev/null'],
    ]) {
      const result = await cli(args, env);
      expect(result.status, JSON.stringify(env)).toBe(1);
      expect(result.stderr).toContain('refusing to run without the agent API');
    }
  expect(readGraph(dir, 'task').nodes).toEqual(before.nodes);
});

it('writes a mirrored worker’s heartbeat and claim through its work files, so sync and rebuild keep them', async () => {
  // A file-based worker row, as the launcher writes it.
  const id = 'w-0000000a';
  mkdirSync(join(dir, 'work', 'task'), { recursive: true });
  writeFileSync(
    workPath(dir, 'task', id),
    JSON.stringify({
      id,
      graph: 'task',
      node: 'build',
      item: 'item-1',
      round: 1,
      kind: 'implement',
      harness: 'fake',
      sandboxed: true,
      launchToken: 'launch-1',
      brief: 'fake brief',
      branchPrefix: 'mg/',
      result: 'running',
      createdAt: '2026-12-31T10:00:00.000Z',
      startedAt: '2026-12-31T10:00:01.000Z',
      tokens: null,
      minutes: null,
    }),
  );
  writeFileSync(workPath(dir, 'task', id, 'log'), 'output\n');
  const mirror = createLedgerMirror({ log: () => {} });
  try {
    mirror.rebuild(dir);
    // Mirrored runs are not live yet; the hierarchy will start them.
    ledger.write((db) =>
      db
        .prepare("UPDATE runs SET status = 'running' WHERE id = 'work:task'")
        .run(),
    );
    const row = agentId('task', id);
    const token = cap('worker', { run: 'work:task', agent: row }).token;
    const beat = await agent('demo/heartbeat', token, {});
    expect(beat.status).toBe(200);
    expect(statSync(workPath(dir, 'task', id, 'log')).mtime.toISOString()).toBe(
      beat.body.heartbeatAt,
    );
    expect(
      await agent('demo/report', token, { status: 'failed' }),
    ).toMatchObject({ status: 409, body: { code: 'file_based_worker' } });
    expect(await agent('demo/report', token, { status: 'done' })).toMatchObject(
      { status: 200, body: { claimed: true } },
    );
    const read = () =>
      ledger.db
        .prepare(
          'SELECT status, heartbeat_at, claimed_done_at FROM agents WHERE id = ?',
        )
        .get(row) as {
        status: string;
        heartbeat_at: string;
        claimed_done_at: string | null;
      };
    const claimed = read().claimed_done_at;
    expect(claimed).not.toBeNull();
    // The status stays the work file's, and both survive sync and rebuild.
    for (const apply of [() => mirror.sync(dir), () => mirror.rebuild(dir)]) {
      apply();
      expect(read()).toEqual({
        status: 'running',
        heartbeat_at: beat.body.heartbeatAt,
        claimed_done_at: claimed,
      });
    }
  } finally {
    mirror.close();
  }
});

it('refuses agent requests after stop and never reopens a ledger after close', async () => {
  const token = cap('orchestrator').token;
  const agentApi = createAgentApi(f.home);
  const server = createServer((request, response) => {
    void agentApi.handle(
      request,
      response,
      new URL(request.url ?? '/', 'http://127.0.0.1'),
    );
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as { port: number }).port;
  const send = () =>
    fetch(`http://127.0.0.1:${port}/api/agent/demo/status`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  try {
    expect((await send()).status).toBe(200);
    expect(agentApi.openLedgers).toBe(1);
    agentApi.stop();
    const refused = await send();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: 'shutting_down' });
    agentApi.close();
    expect(agentApi.openLedgers).toBe(0);
    expect((await send()).status).toBe(503);
    expect(agentApi.openLedgers).toBe(0);
  } finally {
    agentApi.close();
    await new Promise((done) => server.close(done));
  }
});
