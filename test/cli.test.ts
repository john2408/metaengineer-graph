import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProduct } from '../src/core/products.js';
import { decideGate, readGraph } from '../src/core/graphs.js';
import { fixture } from './helpers.js';
import { parseArgs } from '../src/cli/args.js';

const entry = resolve('src/cli/index.ts');
const loader = resolve('node_modules/tsx/dist/loader.mjs');
let f: ReturnType<typeof fixture>;
let dir: string;
beforeEach(() => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  dir = join(f.home, 'demo');
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: 'Test rules',
  });
});
afterEach(() => {
  f.cleanup();
  vi.unstubAllEnvs();
});
function cli(args: string[], input?: string, cwd = dir) {
  return spawnSync(process.execPath, ['--import', loader, entry, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: { ...process.env, METAENGINEER_HOME: f.home },
  });
}
function setup() {
  const result = cli(['graph', 'new', 'website', '--title', 'New website']);
  expect(result.status, result.stderr).toBe(0);
  const written = cli(
    ['graph', 'write', 'website'],
    'flowchart LR\nplan[Plan] --> approve{Approve?}\napprove -->|rejected| plan',
  );
  expect(written.status, written.stderr).toBe(0);
}
it('uses MG_PRODUCT outside products, keeps explicit and containing products first, and saves templates', () => {
  setup();
  vi.stubEnv('MG_PRODUCT', dir);
  const listed = cli(['template', 'list', '--json'], undefined, f.repo);
  expect(listed.status, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout)).toContainEqual(
    expect.objectContaining({ id: 'feature', source: 'Built-in' }),
  );
  const saved = cli(
    [
      'template',
      'save',
      'website',
      '--id',
      'my-template',
      '--to',
      'repo:app',
      '--json',
    ],
    undefined,
    f.repo,
  );
  expect(saved.status, saved.stderr).toBe(0);
  expect(JSON.parse(saved.stdout)).toMatchObject({
    id: 'my-template',
    worktree: true,
  });
  expect(cli(['status', '--json'], undefined, f.repo).status).toBe(0);
  vi.stubEnv('MG_PRODUCT', '/does-not-exist');
  expect(cli(['status']).status).toBe(0);
  expect(cli(['--product', dir, 'status'], undefined, f.repo).status).toBe(0);
});
it('parses example options and installs or lists examples outside a product', () => {
  const parsed = parseArgs([
    'example',
    'bike-shop',
    '--id',
    'custom',
    '--repo',
    'site',
    '--list',
  ]);
  expect(parsed.words).toEqual(['example', 'bike-shop']);
  expect(parsed.has('list')).toBe(true);
  expect(parsed.value('id')).toBe('custom');
  expect(parsed.value('repo')).toBe('site');
  const listed = cli(['example', '--list'], undefined, f.root);
  expect(listed.status, listed.stderr).toBe(0);
  expect(listed.stdout).toContain('bike-shop');
  const installed = cli(['example'], undefined, f.root);
  expect(installed.status, installed.stderr).toBe(0);
  expect(installed.stdout).toContain(join(f.home, 'bike-shop'));
  // The CLI cannot know the app's port (PORT may differ): no fixed URL.
  expect(installed.stdout).not.toContain('4410');
  expect(installed.stdout).toContain('tokenised URL that npm start printed');
  const custom = cli(
    ['example', 'bike-shop', '--id', 'custom', '--repo', 'site', '--json'],
    undefined,
    f.root,
  );
  expect(custom.status, custom.stderr).toBe(0);
  expect(JSON.parse(custom.stdout)).toMatchObject({
    id: 'custom',
    repos: [{ path: join(f.root, 'site') }],
  });
  expect(
    cli(['example', '--list', '--id', 'unused'], undefined, f.root).status,
  ).toBe(1);
  expect(cli(['example', 'bike-shop', 'extra'], undefined, f.root).status).toBe(
    1,
  );
});
function waitProcess(timeout = '3') {
  const child = spawn(
    process.execPath,
    [
      '--import',
      loader,
      entry,
      'gate',
      'wait',
      'approve',
      '--json',
      '--timeout',
      timeout,
    ],
    { cwd: dir, env: { ...process.env, METAENGINEER_HOME: f.home } },
  );
  return new Promise<{ code: number | null; output: string }>(
    (resolve, reject) => {
      let output = '';
      child.stdout.on('data', (data) => {
        output += String(data);
      });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, output }));
    },
  );
}

it('runs graph new/write/show/list/use, node set, mark and status through real child processes', () => {
  setup();
  expect(
    JSON.parse(cli(['graph', 'show', 'website', '--json']).stdout),
  ).toMatchObject({
    title: 'New website',
    nodes: { plan: { status: 'pending' } },
  });
  expect(cli(['graph', 'show', 'website']).stdout).toContain('flowchart LR');
  const path = join(f.root, 'graph.mmd');
  writeFileSync(path, 'graph TD\nfirst --> second');
  expect(
    cli([
      'graph',
      'new',
      'other',
      '--title',
      'Other',
      '--kind',
      'architecture',
      '--description',
      'Overview',
    ]).status,
  ).toBe(0);
  expect(cli(['graph', 'write', 'other', '--file', path]).status).toBe(0);
  expect(
    JSON.parse(cli(['graph', 'list', '--json']).stdout).map(
      (g: { id: string }) => g.id,
    ),
  ).toEqual(['other', 'website']);
  expect(cli(['graph', 'use', 'website']).status).toBe(0);
  expect(
    cli([
      'node',
      'set',
      'plan',
      '--agent',
      'opencode:deepseek',
      '--role',
      'review',
      '--links',
      'other',
    ]).status,
  ).toBe(0);
  expect(
    cli(['mark', 'plan', 'running', '--note', 'Review started']).status,
  ).toBe(0);
  expect(JSON.parse(cli(['status', '--json']).stdout).nodes.plan).toMatchObject(
    {
      agent: 'opencode:deepseek',
      role: 'review',
      links: ['other'],
      status: 'running',
      note: 'Review started',
    },
  );
  expect(cli(['mark', 'plan', 'done', '--graph', 'website']).status).toBe(0);
  const nested = join(dir, 'nested/deep');
  mkdirSync(nested, { recursive: true });
  expect(cli(['status'], undefined, nested).stdout).toContain('done');
  expect(
    cli(['--product', dir, 'status', '--json'], undefined, f.root).status,
  ).toBe(0);
});
it('has clear errors for bad input and no gate decision command', () => {
  setup();
  for (const args of [
    ['graph', 'new', '../bad', '--title', 'Bad'],
    ['graph', 'new', 'missing-title'],
    ['graph', 'show'],
    ['graph', 'use', 'missing'],
    ['mark', 'plan', 'waiting_human'],
    ['mark', 'plan', 'done', '--unknown'],
    ['mark', 'plan', 'done', '--note'],
    ['gate', 'decide', 'approve', 'approved'],
    ['status', 'extra'],
  ]) {
    const result = cli(args);
    expect(result.status, args.join(' ')).not.toBe(0);
    expect(result.stderr).toMatch(/mg: .+/);
  }
  expect(cli(['graph', 'write', 'website'], 'not a flowchart').status).not.toBe(
    0,
  );
  expect(cli(['--help'], undefined, f.root).stdout).toContain('gate wait');
});
it('blocks for UI approval, returns rejection 3 and timeout 4, and never decides a gate', async () => {
  setup();
  expect(cli(['node', 'set', 'approve', '--owner', 'human']).status).toBe(0);
  expect(cli(['gate', 'open', 'approve', '--note', 'Review']).status).toBe(0);
  const pending = waitProcess();
  decideGate(dir, 'website', 'approve', 'approved', 'Ship');
  expect(await pending).toMatchObject({ code: 0 });
  expect(JSON.parse((await pending).output)).toMatchObject({
    decision: 'approved',
    comment: 'Ship',
  });
  cli(['gate', 'open', 'approve']);
  decideGate(dir, 'website', 'approve', 'rejected', 'Revise');
  const rejected = cli(['gate', 'wait', 'approve', '--json']);
  expect(rejected.status).toBe(3);
  expect(JSON.parse(rejected.stdout)).toMatchObject({
    decision: 'rejected',
    comment: 'Revise',
  });
  cli(['gate', 'open', 'approve']);
  expect(cli(['gate', 'wait', 'approve', '--timeout', '0.02']).status).toBe(4);
  expect(readGraph(dir, 'website').nodes.approve.decision).toBeUndefined();
});
it('resolves explicit --graph before MG_GRAPH before the shared current graph', () => {
  setup();
  cli(['graph', 'new', 'other', '--title', 'Other']);
  cli(['graph', 'write', 'other'], 'flowchart TB\nx');
  vi.stubEnv('MG_GRAPH', 'website');
  expect(JSON.parse(cli(['status', '--json']).stdout).id).toBe('website');
  expect(cli(['mark', 'x', 'done', '--graph', 'other']).status).toBe(0);
  expect(readGraph(dir, 'other').nodes.x.status).toBe('done');
  expect(readGraph(dir, 'website').nodes.plan.status).toBe('pending');
});

it('sets and clears step descriptions without losing other node metadata', () => {
  setup();
  const description = 'Define the goal. Record the acceptance criteria.';
  const result = cli([
    'node',
    'set',
    'plan',
    '--description',
    description,
    '--agent',
    'codex',
    '--json',
  ]);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    description,
    agent: 'codex',
  });
  cli(['mark', 'plan', 'done']);
  expect(readGraph(dir, 'website').nodes.plan.description).toBe(description);
  expect(cli(['node', 'set', 'plan', '--description', '']).status).toBe(0);
  expect(readGraph(dir, 'website').nodes.plan).toMatchObject({
    description: '',
    agent: 'codex',
    status: 'done',
  });
});
it('appends evidence with optional results, links, graph override and session attribution', () => {
  setup();
  vi.stubEnv('MG_SESSION', 'session-review');
  vi.stubEnv('MG_GRAPH', 'missing');
  for (const flags of [
    [],
    ['--ok', '--link', 'reports/tests.txt'],
    ['--fail', '--link', 'https://example.com/check'],
  ]) {
    const result = cli([
      'evidence',
      'plan',
      'Check result',
      '--graph',
      'website',
      '--json',
      ...flags,
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      summary: 'Check result',
      session: 'session-review',
      ts: expect.any(String),
    });
  }
  const graph = readGraph(dir, 'website');
  expect(graph.nodes.plan.status).toBe('pending');
  expect(graph.nodes.plan.evidence).toEqual([
    {
      ts: expect.any(String),
      session: 'session-review',
      summary: 'Check result',
    },
    {
      ts: expect.any(String),
      session: 'session-review',
      summary: 'Check result',
      ok: true,
      link: 'reports/tests.txt',
    },
    {
      ts: expect.any(String),
      session: 'session-review',
      summary: 'Check result',
      ok: false,
      link: 'https://example.com/check',
    },
  ]);
  expect(graph.events.map((e) => e.type)).toEqual([
    'evidence',
    'evidence',
    'evidence',
  ]);
  expect(graph.events[2]).toMatchObject({
    type: 'evidence',
    node: 'plan',
    by: 'mg',
    ...graph.nodes.plan.evidence![2],
  });
});
it('rejects conflicting evidence flags and invalid evidence without changing files', () => {
  setup();
  const before = readGraph(dir, 'website');
  for (const args of [
    ['evidence', 'plan', 'Check', '--ok', '--fail'],
    ['evidence', 'plan', '   '],
    ['evidence', 'missing', 'Check'],
    ['evidence', 'plan', 'Check', '--link'],
    ['evidence', 'plan', 'Check', '--link', ''],
    ['evidence', 'plan', 'Check', '--ok', 'false'],
    ['evidence', 'plan', 'Check', '--ok', '--ok'],
  ]) {
    const result = cli(args);
    expect(result.status, args.join(' ')).not.toBe(0);
    expect(result.stderr).toMatch(/mg: .+/);
  }
  expect(readGraph(dir, 'website')).toEqual(before);
});

it('runs the shipped graph-create example with ordered phases and descriptions', () => {
  const skill = readFileSync(join(dir, 'skills/graph-create/SKILL.md'), 'utf8');
  const script = /```sh\n([\s\S]*?)```/.exec(skill)![1];
  const result = spawnSync(
    '/bin/sh',
    [
      '-c',
      `set -e
mg() { "$MG_TEST_NODE" --import "$MG_TEST_LOADER" "$MG_TEST_ENTRY" "$@"; }
${script}`,
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        METAENGINEER_HOME: f.home,
        MG_TEST_NODE: process.execPath,
        MG_TEST_LOADER: loader,
        MG_TEST_ENTRY: entry,
      },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const graph = readGraph(dir, 'website');
  expect(graph.phases).toEqual([
    { id: 'build', title: 'Build and review', nodes: ['implement', 'review'] },
    { id: 'ship', title: 'Release', nodes: ['approve', 'release'] },
  ]);
  for (const node of Object.values(graph.nodes))
    expect(node.description).toBeTruthy();
  expect(graph.nodes.approve.owner).toBe('human');
});
it('attaches unattributed evidence to an open gate without deciding it', () => {
  setup();
  vi.stubEnv('MG_SESSION', '');
  cli(['node', 'set', 'approve', '--owner', 'human']);
  cli(['gate', 'open', 'approve']);
  const result = cli([
    'evidence',
    'approve',
    'Human review requested',
    '--json',
  ]);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    ts: expect.any(String),
    summary: 'Human review requested',
  });
  expect(readGraph(dir, 'website').nodes.approve).toMatchObject({
    status: 'waiting_human',
    evidence: [JSON.parse(result.stdout)],
  });
  expect(readGraph(dir, 'website').nodes.approve.decision).toBeUndefined();
});

it('shows old graphs as off and has no autonomy on command', () => {
  setup();
  const shown = cli(['autonomy', 'show', '--json']);
  expect(shown.status, shown.stderr).toBe(0);
  expect(shown.stdout.trim()).toBe('{"on":false}');
  const on = cli(['autonomy', 'on']);
  expect(on.status).toBe(1);
  expect(on.stderr).toContain('Unknown command: autonomy on');
  const off = cli(['autonomy', 'off']);
  expect(off.status).toBe(1);
  expect(off.stderr).toContain('--reason is required');
});
