import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import { createProduct } from '../src/core/products.js';
import { createGraph, writeGraph } from '../src/core/graphs.js';
import { type Ledger, openLedger } from '../src/core/ledger.js';
import {
  listCapabilities,
  verifyCapability,
} from '../src/core/capabilities.js';
import {
  chatEligibility,
  masterTokenPath,
  writeMasterToken,
} from '../src/core/secrets.js';
import { getHarness } from '../src/core/harnesses/index.js';
import { createGenericHarness } from '../src/core/harnesses/generic.js';
import { createPairings } from '../src/server/pairing.js';
import { fixture } from './helpers.js';

let f: ReturnType<typeof fixture>;
let app: Awaited<ReturnType<typeof createApp>>;
let ledger: Ledger;
let dir: string;

function startRun(run: string, graph = 'task') {
  ledger.write((db) =>
    db
      .prepare(
        'INSERT INTO runs (id, graph, started_at, status) VALUES (?, ?, ?, ?)',
      )
      .run(run, graph, new Date().toISOString(), 'running'),
  );
}
beforeEach(async () => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  createProduct(f.home, {
    id: 'demo',
    name: 'demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
  createGraph(dir, 'task', { title: 'Task' });
  writeGraph(dir, 'task', 'flowchart TB\nbuild[Build]');
  ledger = openLedger(dir);
  app = await createApp({ home: f.home, port: 0 });
});
afterEach(async () => {
  await app.close();
  ledger.close();
  f.cleanup();
  vi.unstubAllEnvs();
});

async function call(
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${app.origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  // No response ever carries a capability.
  expect(text).not.toMatch(/mgc_[A-Za-z0-9_-]{43}/);
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
  };
}
const attach = (body: Record<string, unknown> = {}) =>
  call('/api/agent/demo/pairing', body);
const operator = { Authorization: '' };
const pending = () =>
  call('/api/products/demo/pairings', undefined, {
    Authorization: `Bearer ${app.token}`,
  });
const decide = (id: string, decision: string, code?: string) =>
  call(
    `/api/products/demo/pairings/${id}`,
    { decision, ...(code !== undefined ? { code } : {}) },
    { Authorization: `Bearer ${app.token}` },
  );
const masters = () =>
  listCapabilities(ledger, 'r1').filter(
    (cap) => cap.role === 'master' && cap.revokedAt === null,
  );

describe('pairing flow', () => {
  it('needs a live run, and --run when several are live', async () => {
    expect(await attach()).toMatchObject({
      status: 409,
      body: { code: 'no_live_run' },
    });
    startRun('r1');
    startRun('r2');
    expect(await attach()).toMatchObject({
      status: 409,
      body: { code: 'run_ambiguous' },
    });
    expect(await attach({ run: 'nope' })).toMatchObject({
      status: 409,
      body: { code: 'run_not_live' },
    });
    expect(await attach({ run: 'r2', client: 'codex' })).toMatchObject({
      status: 201,
      body: { run: 'r2', client: 'codex', status: 'pending' },
    });
  });

  it('approves only with the typed code and writes the token file, never returning it', async () => {
    startRun('r1');
    const request = await attach({ client: 'claude' });
    expect(request.status).toBe(201);
    const { id, code } = request.body as { id: string; code: string };
    expect(code).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    // The UI list never shows the code.
    const list = await pending();
    expect(list.body).toEqual([
      expect.objectContaining({ id, run: 'r1', client: 'claude' }),
    ]);
    expect(JSON.stringify(list.body)).not.toContain(code);
    expect(await decide(id, 'approve', 'AAA-AAA')).toMatchObject({
      status: 403,
      body: { code: 'code_mismatch' },
    });
    expect(masters()).toEqual([]);
    // Lower case and without the dash is the same code.
    const approved = await decide(
      id,
      'approve',
      code.replace('-', '').toLowerCase(),
    );
    expect(approved).toMatchObject({
      status: 200,
      body: { status: 'approved' },
    });
    const path = masterTokenPath(f.home, 'demo', 'r1');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(f.home, '.secrets')).mode & 0o777).toBe(0o700);
    expect(statSync(join(f.home, '.secrets', 'demo')).mode & 0o777).toBe(0o700);
    const token = readFileSync(path, 'utf8').trim();
    const verified = verifyCapability(ledger, token);
    expect(verified).toMatchObject({
      ok: true,
      capability: { role: 'master', run: 'r1', agent: 'master-claude' },
    });
    // The CLI learns where the token is, not the token.
    expect(await call(`/api/agent/demo/pairing/${id}`)).toMatchObject({
      status: 200,
      body: { status: 'approved', tokenFile: path },
    });
    expect((await pending()).body).toEqual([]);
  });

  it('denies after three wrong codes, and deny always works', async () => {
    startRun('r1');
    const first = (await attach()).body as { id: string };
    for (let i = 0; i < 3; i++)
      expect((await decide(first.id, 'approve', 'ZZZ-ZZZ')).status).toBe(403);
    expect(await call(`/api/agent/demo/pairing/${first.id}`)).toMatchObject({
      body: { status: 'denied' },
    });
    const second = (await attach()).body as { id: string; code: string };
    expect(await decide(second.id, 'deny')).toMatchObject({
      status: 200,
      body: { status: 'denied' },
    });
    expect(await decide(second.id, 'approve', second.code)).toMatchObject({
      status: 409,
      body: { code: 'pairing_decided' },
    });
    expect(masters()).toEqual([]);
  });

  it('allows one master per run until detach', async () => {
    startRun('r1');
    const first = (await attach()).body as { id: string; code: string };
    expect(await attach()).toMatchObject({
      status: 409,
      body: { code: 'pairing_pending' },
    });
    await decide(first.id, 'approve', first.code);
    expect(await attach()).toMatchObject({
      status: 409,
      body: { code: 'master_attached' },
    });
    const path = masterTokenPath(f.home, 'demo', 'r1');
    const token = readFileSync(path, 'utf8').trim();
    expect(
      await call(
        '/api/agent/demo/detach',
        {},
        { Authorization: `Bearer ${token}` },
      ),
    ).toMatchObject({ status: 200, body: { detached: true, run: 'r1' } });
    expect(existsSync(path)).toBe(false);
    expect(masters()).toEqual([]);
    expect(verifyCapability(ledger, token)).toMatchObject({
      ok: false,
      reason: 'revoked',
    });
    expect((await attach()).status).toBe(201);
  });

  it('expires pending requests', () => {
    startRun('r1');
    let now = new Date('2027-01-01T10:00:00Z');
    const pairings = createPairings(f.home, () => now);
    const request = pairings.create('demo', ledger, {});
    now = new Date('2027-01-01T10:11:00Z');
    expect(pairings.list('demo')).toEqual([]);
    expect(() =>
      pairings.decide('demo', ledger, request.id, 'approve', request.code),
    ).toThrow(/expired/);
    expect(pairings.create('demo', ledger, {}).status).toBe('pending');
  });

  it('keeps the operator routes behind the startup token and pairing free of credentials', async () => {
    startRun('r1');
    const request = (await attach()).body as { id: string; code: string };
    expect(
      (await call('/api/products/demo/pairings', undefined, operator)).status,
    ).toBe(401);
    expect(
      (
        await call(`/api/products/demo/pairings/${request.id}`, {
          decision: 'approve',
          code: request.code,
        })
      ).status,
    ).toBe(401);
    expect(
      await call('/api/agent/demo/pairing', {}, { Authorization: 'Bearer x' }),
    ).toMatchObject({ status: 400 });
    expect(
      await call('/api/agent/demo/pairing', {}, { Origin: 'http://evil.test' }),
    ).toMatchObject({ status: 403, body: { code: 'origin_not_accepted' } });
    expect(await call('/api/agent/nope/pairing', {})).toMatchObject({
      status: 404,
    });
    expect(await decide(request.id, 'maybe')).toMatchObject({ status: 400 });
  });

  it('refuses detach for a non-master capability', async () => {
    startRun('r1');
    ledger.write((db) =>
      db
        .prepare(
          "INSERT INTO agents (id, run, role, status) VALUES ('w1', 'r1', 'worker', 'running')",
        )
        .run(),
    );
    const { issueCapability } = await import('../src/core/capabilities.js');
    const { token } = issueCapability(ledger, {
      role: 'worker',
      run: 'r1',
      agent: 'w1',
    });
    expect(
      await call(
        '/api/agent/demo/detach',
        {},
        { Authorization: `Bearer ${token}` },
      ),
    ).toMatchObject({ status: 403, body: { code: 'op_denied' } });
  });
});

describe('secrets file', () => {
  it('tightens an existing folder and refuses symlinks', () => {
    mkdirSync(join(f.home, '.secrets', 'demo'), { recursive: true });
    chmodSync(join(f.home, '.secrets'), 0o755);
    writeMasterToken(f.home, 'demo', 'r1', 'mgc_dummy');
    expect(statSync(join(f.home, '.secrets')).mode & 0o777).toBe(0o700);
    symlinkSync(f.repo, join(f.home, '.secrets', 'other'));
    expect(() => writeMasterToken(f.home, 'other', 'r1', 'x')).toThrow(
      /Symlink/,
    );
    expect(() => masterTokenPath(f.home, 'demo', '../x')).toThrow(/run id/);
  });
});

describe('chat eligibility', () => {
  const lookup = (id: string) => {
    if (id === 'shell')
      return createGenericHarness('shell', { argv: ['my-cli', '{{brief}}'] });
    try {
      return getHarness(id);
    } catch {
      return undefined;
    }
  };
  const agent = (harness: string, readOnly = false, role = 'worker') => ({
    id: `${harness}${readOnly ? '-review' : ''}`,
    role: role as 'worker',
    harness,
    readOnly,
  });
  it.each([
    [[], true],
    [[agent('claude'), agent('codex', true)], true],
    [[agent('fake'), agent('claude', true)], true],
    // The master itself is never checked.
    [[agent('opencode', false, 'master'), agent('claude')], true],
    [[agent('claude'), agent('opencode')], false],
    [[agent('antigravity', true)], false],
    [[agent('shell')], false],
    [[agent('unknown')], false],
  ])('%j → %s', (agents, eligible) => {
    expect(chatEligibility(agents, lookup).eligible).toBe(eligible);
  });
  it('names every reason', () => {
    expect(
      chatEligibility([agent('opencode'), agent('unknown')], lookup).reasons,
    ).toEqual([
      'opencode: opencode is not sandboxed',
      'opencode: opencode cannot protect secrets',
      'unknown: unknown harness unknown',
    ]);
  });
});

// The CLI against this in-process server (async spawn keeps it answering).
const entry = resolve('src/cli/index.ts');
const loader = resolve('node_modules/tsx/dist/loader.mjs');
it('mg master attach prints the code, waits for the UI and never prints the token', async () => {
  startRun('r1');
  const child = spawn(
    process.execPath,
    [
      '--import',
      loader,
      entry,
      'master',
      'attach',
      '--json',
      '--client',
      'claude',
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        METAENGINEER_HOME: f.home,
        MG_SERVER: app.origin,
        MG_SESSION: '',
        MG_WORK: '',
      },
    },
  );
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const closed = new Promise<number | null>((done) => child.on('close', done));
  await vi.waitFor(() => expect(stderr).toMatch(/Pairing code: /), {
    timeout: 15_000,
  });
  const code = /Pairing code: (\S+)/.exec(stderr)![1];
  const [request] = (await pending()).body as unknown as { id: string }[];
  expect((await decide(request.id, 'approve', code)).status).toBe(200);
  expect(await closed, stderr).toBe(0);
  const path = masterTokenPath(f.home, 'demo', 'r1');
  expect(JSON.parse(stdout)).toEqual({
    run: 'r1',
    graph: 'task',
    tokenFile: path,
  });
  const token = readFileSync(path, 'utf8').trim();
  expect(stdout + stderr).not.toContain(token.slice(4));
  // Detach through the CLI removes it again.
  const detach = spawn(
    process.execPath,
    ['--import', loader, entry, 'master', 'detach', '--run', 'r1'],
    {
      cwd: dir,
      env: { ...process.env, METAENGINEER_HOME: f.home, MG_SERVER: app.origin },
    },
  );
  let detachErr = '';
  detach.stderr.on('data', (d) => (detachErr += d));
  expect(await new Promise((done) => detach.on('close', done)), detachErr).toBe(
    0,
  );
  expect(existsSync(path)).toBe(false);
}, 30_000);

it('mg master attach is refused inside an agent or with a capability', async () => {
  const run = (env: Record<string, string>) =>
    new Promise<{ status: number | null; stderr: string }>((done) => {
      const child = spawn(
        process.execPath,
        ['--import', loader, entry, 'master', 'attach'],
        {
          cwd: dir,
          env: { ...process.env, METAENGINEER_HOME: f.home, ...env },
        },
      );
      let stderr = '';
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (status) => done({ status, stderr }));
    });
  const worker = await run({ MG_WORK: 'w1' });
  expect(worker.status).not.toBe(0);
  expect(worker.stderr).toMatch(/not an agent/);
  const agent = await run({ MG_CAPABILITY: `mgc_${'a'.repeat(43)}` });
  expect(agent.status).not.toBe(0);
  expect(agent.stderr).toMatch(/master attach is not available/);
});

function mg(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (done) => {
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
      child.on('close', (status) => done({ status, stdout, stderr }));
    },
  );
}
it('MG_MASTER=1 loads the attached token and runs API-only, never printing it', async () => {
  const missing = await mg(['status'], { MG_MASTER: '1' });
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).toMatch(/no attached master for demo/);
  startRun('r1');
  const request = (await attach({ client: 'claude' })).body as {
    id: string;
    code: string;
  };
  await decide(request.id, 'approve', request.code);
  const token = readFileSync(
    masterTokenPath(f.home, 'demo', 'r1'),
    'utf8',
  ).trim();
  const status = await mg(['status', '--json'], { MG_MASTER: '1' });
  expect(status.status, status.stderr).toBe(0);
  expect(JSON.parse(status.stdout)).toMatchObject({
    id: 'task',
    capability: { role: 'master', run: 'r1' },
  });
  // Master refusals come from the server; direct writes are refused.
  const marked = await mg(['mark', 'build', 'done'], { MG_MASTER: '1' });
  expect(marked.status).not.toBe(0);
  expect(marked.stderr).toMatch(/op_denied/);
  const write = await mg(['graph', 'new', 'x', '--title', 'X'], {
    MG_MASTER: '1',
  });
  expect(write.stderr).toMatch(/only through the agent API/);
  const own = await mg(['master', 'status']);
  expect(own.status, own.stderr).toBe(0);
  expect(own.stdout).toContain('Master of run r1');
  expect(await mg(['status'], { MG_MASTER: 'yes' })).toMatchObject({
    status: 1,
  });
  for (const result of [status, marked, write, own])
    expect(result.stdout + result.stderr).not.toContain(token.slice(4));
}, 30_000);

it('gives capabilities only to harnesses that reach the agent API', async () => {
  const { canHoldCapability } = await import('../src/core/harnesses/types.js');
  const { listHarnesses } = await import('../src/core/harnesses/index.js');
  expect(
    Object.fromEntries(
      listHarnesses().map((adapter) => [
        adapter.id,
        canHoldCapability(adapter),
      ]),
    ),
  ).toEqual({
    claude: true,
    codex: false,
    opencode: false,
    antigravity: false,
    fake: true,
  });
});

describe('token files follow the capability', () => {
  async function approve(run: string) {
    const request = (await attach({ run })).body as {
      id: string;
      code: string;
    };
    expect((await decide(request.id, 'approve', request.code)).status).toBe(
      200,
    );
    return masterTokenPath(f.home, 'demo', run);
  }
  it('removes token files of revoked or ended masters', async () => {
    startRun('r1');
    startRun('r2');
    const r1 = await approve('r1');
    const r2 = await approve('r2');
    const { revokeRun } = await import('../src/core/capabilities.js');
    revokeRun(ledger, 'r1');
    ledger.write((db) =>
      db
        .prepare(
          "UPDATE runs SET status = 'done', ended_at = ? WHERE id = 'r2'",
        )
        .run(new Date().toISOString()),
    );
    expect(existsSync(r1) && existsSync(r2)).toBe(true);
    // The UI poll (and the 30 s timer) prunes them.
    await pending();
    expect(existsSync(r1) || existsSync(r2)).toBe(false);
  });
  it('MG_MASTER picks the live token and drops a refused one', async () => {
    startRun('r1');
    startRun('r2');
    const r1 = await approve('r1');
    const r2 = await approve('r2');
    const { revokeRun } = await import('../src/core/capabilities.js');
    revokeRun(ledger, 'r1');
    const status = await mg(['status', '--json'], { MG_MASTER: '1' });
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      capability: { run: 'r2' },
    });
    expect(existsSync(r1)).toBe(false);
    expect(existsSync(r2)).toBe(true);
  }, 30_000);
});

it('points to the docs when the master hook is not installed', async () => {
  const { masterHookHint } = await import('../src/cli/agentClient.js');
  expect(masterHookHint(join(f.root, 'missing'))).toMatch(
    /plugin install guide/,
  );
  expect(masterHookHint(f.repo)).toContain('"PreToolUse"');
  // The real hook ships with slice 19, with the app terminal's matcher.
  const { MASTER_HOOK_MATCHER, masterHookSettings } =
    await import('../src/server/terminal.js');
  const hint = masterHookHint();
  expect(hint).toContain('bin/hooks/mg-master-pretooluse');
  expect(hint).toContain(`"matcher":"${MASTER_HOOK_MATCHER}"`);
  expect(hint).toContain(JSON.stringify(masterHookSettings()));
});

it('denies .secrets/server.token in sandboxed launch profiles', async () => {
  const { serverTokenPath, secretsDir } =
    await import('../src/core/secrets.js');
  expect(serverTokenPath(f.home).startsWith(`${secretsDir(f.home)}/`)).toBe(
    true,
  );
  for (const readOnly of [false, true]) {
    const claude = getHarness('claude')
      .command({ brief: 'b', cwd: f.repo, readOnly })
      .join(' ');
    expect(claude).toContain(`Read(/${secretsDir(f.home)}/**)`);
    const codex = getHarness('codex')
      .command({ brief: 'b', cwd: f.repo, readOnly })
      .join(' ');
    expect(codex).toContain(`"${secretsDir(f.home)}"="none"`);
  }
});
