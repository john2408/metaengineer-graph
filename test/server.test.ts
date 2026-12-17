import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { join } from 'node:path';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createApp } from '../src/server/app.js';
import {
  createGraph,
  markNode,
  openGate,
  readGraph,
  setNode,
  waitGate,
  writeGraph,
} from '../src/core/graphs.js';
import { fixture } from './helpers.js';
import { execFileSync } from 'node:child_process';

let f: ReturnType<typeof fixture>;
let app: Awaited<ReturnType<typeof createApp>>;
const sockets: WebSocket[] = [];
beforeEach(async () => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  vi.stubEnv('SHELL', '/bin/sh');
  vi.stubEnv('ENV', '');
  app = await createApp({ home: f.home, port: 0 });
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  await app.close();
  f.cleanup();
  vi.unstubAllEnvs();
});
function api(path: string, method = 'GET', body?: unknown, token = app.token) {
  return fetch(`${app.origin}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const dirs = (path: string, extra = '') =>
  api(`/fs/dirs?path=${encodeURIComponent(path)}${extra}`);

it('protects template and worktree routes and creates, saves and removes a session worktree', async () => {
  await api('/products', 'POST', {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  ]);
  for (const [path, method] of [
    ['/templates', 'GET'],
    ['/graphs/task/template', 'POST'],
    ['/sessions/task/remove-worktree', 'POST'],
  ]) {
    const route = `/products/demo${path}`;
    expect(
      (await api(route, method, method === 'POST' ? {} : undefined, 'bad'))
        .status,
    ).toBe(401);
    expect(
      (
        await fetch(`${app.origin}/api${route}`, {
          method,
          headers: {
            Authorization: `Bearer ${app.token}`,
            Origin: 'https://other.example',
            'Content-Type': 'application/json',
          },
          body: method === 'POST' ? '{}' : undefined,
        })
      ).status,
    ).toBe(403);
  }
  const templates = await api('/products/demo/templates');
  expect(templates.status).toBe(200);
  expect(await templates.json()).toHaveLength(3);
  expect((await api('/products/demo/templates', 'POST', {})).status).toBe(405);
  const created = await api('/products/demo/sessions', 'POST', {
    title: 'Repair',
    templateId: 'bug-fix',
    worktree: true,
  });
  expect(created.status).toBe(201);
  const session = await created.json();
  expect(session.worktree.branch).toBe('fix/repair');
  const saved = await api(
    `/products/demo/graphs/${session.graphId}/template`,
    'POST',
    { id: 'repair-template' },
  );
  expect(saved.status).toBe(201);
  expect(await saved.json()).toMatchObject({
    id: 'repair-template',
    source: 'Product',
  });
  const route = `/products/demo/sessions/${session.id}/remove-worktree`;
  expect((await api(route, 'POST', {})).status).toBe(400);
  await api(`/products/demo/sessions/${session.id}/close`, 'POST', {});
  expect((await api(route, 'POST', { force: 'yes' })).status).toBe(400);
  expect((await api(route, 'POST', {})).status).toBe(200);
  expect(
    (
      await api('/products/demo/sessions', 'POST', {
        title: 'Bad',
        templateId: '../escape',
      })
    ).status,
  ).toBe(400);
});

it('installs the example through the authenticated API and exposes its completed graph', async () => {
  expect(
    (await api('/examples/bike-shop', 'POST', {}, 'bad-token')).status,
  ).toBe(401);
  const crossOrigin = await fetch(`${app.origin}/api/examples/bike-shop`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${app.token}`,
      Origin: 'https://other.example',
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  expect(crossOrigin.status).toBe(403);
  expect((await api('/examples/bike-shop')).status).toBe(405);
  expect((await api('/examples/unknown', 'POST', {})).status).toBe(400);
  const response = await api('/examples/bike-shop', 'POST', {});
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ id: 'bike-shop' });
  expect(await (await api('/products')).json()).toEqual([
    expect.objectContaining({ id: 'bike-shop' }),
  ]);
  const graph = await (
    await api('/products/bike-shop/graphs/bike-shop-site')
  ).json();
  expect(
    Object.values(graph.nodes).every(
      (n) => (n as { status: string }).status === 'done',
    ),
  ).toBe(true);
  const duplicate = await api('/examples/bike-shop', 'POST', {});
  expect(duplicate.status).toBe(400);
  expect(await duplicate.json()).toMatchObject({
    error: expect.stringMatching(/already exists/),
  });
});

it('serves an authenticated, GET-only startup host snapshot', async () => {
  await app.close();
  vi.stubEnv('SSH_CONNECTION', 'client server');
  app = await createApp({ home: f.home, port: 0 });
  const response = await api('/info');
  expect(response.status).toBe(200);
  const info = await response.json();
  expect(info).toEqual({
    kind: 'remote',
    hostname: expect.any(String),
    reason: expect.stringContaining('SSH_CONNECTION'),
  });
  vi.stubEnv('SSH_CONNECTION', '');
  expect(await (await api('/info')).json()).toEqual(info);
  expect((await fetch(`${app.origin}/api/info`)).status).toBe(401);
  expect((await api('/info', 'GET', undefined, 'bad')).status).toBe(401);
  expect((await api('/info', 'POST', {})).status).toBe(405);
  expect(
    (
      await fetch(`${app.origin}/api/info`, {
        headers: {
          Authorization: `Bearer ${app.token}`,
          Origin: 'https://evil.test',
        },
      })
    ).status,
  ).toBe(403);
});

it('lists the user home by default, independently of product storage', async () => {
  vi.stubEnv('HOME', f.root);
  const response = await api('/fs/dirs');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    path: f.root,
    home: f.root,
    entries: [
      { name: 'existing', path: f.repo, isGitRepo: true },
      { name: 'home', path: f.home, isGitRepo: false },
    ],
  });
});
it('lists only directories, sorts names ignoring case, detects git files and resolves symlinks', async () => {
  mkdirSync(join(f.root, 'Alpha'));
  mkdirSync(join(f.root, 'beta'));
  writeFileSync(join(f.root, 'beta', '.git'), 'gitdir: elsewhere');
  mkdirSync(join(f.root, 'fake-git', '.git'), { recursive: true });
  writeFileSync(join(f.root, 'ordinary-file'), 'text');
  symlinkSync(join(f.root, 'beta'), join(f.root, 'linked'), 'dir');
  symlinkSync(join(f.root, 'absent'), join(f.root, 'broken'), 'dir');
  const response = await dirs(f.root);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    path: f.root,
    entries: [
      { name: 'Alpha', path: join(f.root, 'Alpha'), isGitRepo: false },
      { name: 'beta', path: join(f.root, 'beta'), isGitRepo: true },
      { name: 'existing', path: f.repo, isGitRepo: true },
      { name: 'fake-git', isGitRepo: true },
      { name: 'home', isGitRepo: false },
      {
        name: 'linked',
        path: join(f.root, 'beta'),
        isSymlink: true,
        isGitRepo: true,
      },
    ],
    truncated: false,
  });
  expect(await (await dirs(f.repo)).json()).toMatchObject({ isGitRepo: true });
  expect(await (await dirs('/')).json()).toMatchObject({
    path: '/',
    parent: null,
  });
});
it('hides dot folders unless explicitly requested', async () => {
  mkdirSync(join(f.root, '.hidden'));
  expect((await (await dirs(f.root)).json()).entries).toHaveLength(2);
  expect((await (await dirs(f.root, '&hidden=0')).json()).entries).toHaveLength(
    2,
  );
  expect((await (await dirs(f.root, '&hidden=1')).json()).entries).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: '.hidden' })]),
  );
});
it('caps directory listings at 500 sorted entries and reports truncation', async () => {
  const many = join(f.root, 'many');
  mkdirSync(many);
  for (let i = 500; i >= 0; i--)
    mkdirSync(join(many, String(i).padStart(3, '0')));
  const listing = await (await dirs(many)).json();
  expect(listing.entries).toHaveLength(500);
  expect(listing.entries[0].name).toBe('000');
  expect(listing.entries[499].name).toBe('499');
  expect(listing.truncated).toBe(true);
});
it('rejects relative, missing, non-directory and unreadable paths with clear errors', async () => {
  for (const path of ['relative/path', '']) {
    const response = await dirs(path);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/absolute/i),
    });
  }
  expect((await dirs(join(f.root, 'missing'))).status).toBe(404);
  const file = join(f.root, 'file');
  writeFileSync(file, 'text');
  expect((await dirs(file)).status).toBe(400);
  const locked = join(f.root, 'locked');
  mkdirSync(locked);
  chmodSync(locked, 0);
  try {
    const response = await dirs(locked);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/read|permission|access/i),
    });
  } finally {
    chmodSync(locked, 0o700);
  }
});
it('protects directory listing with the API token, Origin and Host checks and allows only GET', async () => {
  expect((await fetch(`${app.origin}/api/fs/dirs`)).status).toBe(401);
  expect((await api('/fs/dirs', 'GET', undefined, 'bad')).status).toBe(401);
  for (const headers of [
    { Origin: 'https://evil.test' },
    { Host: 'evil.test' },
  ]) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `${app.origin}/api/fs/dirs`,
        {
          headers: { Authorization: `Bearer ${app.token}`, ...headers },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(403);
  }
  expect((await api('/fs/dirs', 'POST', {})).status).toBe(405);
});
async function product() {
  const response = await api('/products', 'POST', {
    id: 'demo',
    name: 'Demo',
    pattern: 'multirepo',
    repos: [
      { name: 'existing', path: f.repo, mode: 'existing' },
      { name: 'new', path: join(f.root, 'new'), mode: 'new' },
    ],
    rules: 'Review changes',
  });
  expect(response.status).toBe(201);
  return join(f.home, 'demo');
}
function connect(origin = app.origin, token = app.token) {
  const ws = new WebSocket(
    `${app.origin.replace('http', 'ws')}/ws?product=demo&token=${token}`,
    { origin },
  );
  sockets.push(ws);
  return ws;
}
function message(
  ws: WebSocket,
  predicate: (value: { type: string; data?: string }) => boolean,
) {
  return new Promise<{ type: string; data?: string }>((resolve, reject) => {
    const seen: string[] = [];
    const timer = setTimeout(() => {
      ws.off('message', listener);
      reject(
        new Error(`WebSocket message timeout; received: ${seen.join(' | ')}`),
      );
    }, 5000);
    const listener = (raw: WebSocket.RawData) => {
      seen.push(raw.toString());
      const value = JSON.parse(raw.toString());
      if (predicate(value)) {
        clearTimeout(timer);
        ws.off('message', listener);
        resolve(value);
      }
    };
    ws.on('message', listener);
  });
}
it('requires a token on every API route, validates product input and returns empty canvas data', async () => {
  expect((await fetch(`${app.origin}/api/products`)).status).toBe(401);
  expect((await api('/products', 'GET', undefined, 'bad')).status).toBe(401);
  expect((await api('/products', 'POST', { id: '../bad' })).status).toBe(400);
  await product();
  expect(await (await api('/products')).json()).toMatchObject([
    { id: 'demo', pattern: 'multirepo' },
  ]);
  expect(await (await api('/products/demo')).json()).toMatchObject({
    product: { name: 'Demo' },
    graphs: [],
    current: null,
  });
  expect((await api('/products/%2e%2e%2fescape')).status).toBe(400);
  expect((await api('/products/demo', 'GET', undefined, '')).status).toBe(401);
  expect(
    (
      await fetch(`${app.origin}/api/products`, {
        headers: {
          Authorization: `Bearer ${app.token}`,
          Origin: 'https://evil.test',
        },
      })
    ).status,
  ).toBe(403);
});
it('creates graphs and decides only open human gates through the API', async () => {
  const dir = await product();
  expect(
    (await api('/products/demo/graphs', 'POST', { id: 'work', title: 'Work' }))
      .status,
  ).toBe(201);
  writeGraph(dir, 'work', 'flowchart LR\nstart --> approve{Approve?}');
  setNode(dir, 'work', 'approve', { owner: 'human' });
  const path = '/products/demo/graphs/work/nodes/approve/decision';
  expect((await api(path, 'POST', { decision: 'approved' })).status).toBe(400);
  openGate(dir, 'work', 'approve');
  expect(
    (
      await api(
        path,
        'POST',
        { decision: 'approved', comment: 'Ready' },
        'wrong',
      )
    ).status,
  ).toBe(401);
  expect(readGraph(dir, 'work').nodes.approve.status).toBe('waiting_human');
  const pending = waitGate(dir, 'work', 'approve', 2);
  expect(
    (await api(path, 'POST', { decision: 'approved', comment: 'Ready' }))
      .status,
  ).toBe(200);
  expect(await pending).toMatchObject({
    decision: 'approved',
    comment: 'Ready',
  });
  openGate(dir, 'work', 'approve');
  expect(
    (await api(path, 'POST', { decision: 'rejected', comment: 'Revise' }))
      .status,
  ).toBe(200);
  expect(readGraph(dir, 'work').nodes.approve.status).toBe('failed');
  expect(
    (await api('/products/demo/current', 'POST', { id: 'work' })).status,
  ).toBe(200);
  expect(await (await api('/products/demo/graphs/work')).json()).toMatchObject({
    id: 'work',
    nodes: { approve: { status: 'failed' } },
  });
});
it('rejects WebSocket origins and missing tokens before upgrading', async () => {
  await product();
  for (const [origin, token, code] of [
    ['https://evil.test', app.token, 403],
    [app.origin, '', 401],
    ['', app.token, 403],
  ] as const) {
    const ws = connect(origin, token);
    const result = new Promise<number>((resolve, reject) => {
      ws.on('unexpected-response', (_, response) => {
        response.resume();
        resolve(response.statusCode!);
      });
      ws.on('open', () => reject(new Error('Unsafe upgrade accepted')));
      ws.on('error', () => {});
    });
    expect(await result).toBe(code);
  }
});
it('pushes CLI/file changes over the product WebSocket', async () => {
  const dir = await product();
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\nstart --> finish');
  const ws = connect();
  await once(ws, 'open');
  const changed = message(ws, (value) => value.type === 'changed');
  markNode(dir, 'work', 'start', 'running', 'Started');
  await changed;
  expect(await (await api('/products/demo/graphs/work')).json()).toMatchObject({
    nodes: { start: { status: 'running' } },
  });
});
it('keeps a graph-bound real PTY and mg on PATH across WebSocket reconnects', async () => {
  await product();
  const session = await (
    await api('/products/demo/sessions', 'POST', { title: 'Terminal work' })
  ).json();
  const ws = connect();
  await once(ws, 'open');
  const ready = message(ws, (v) => v.type === 'terminal-ready');
  ws.send(JSON.stringify({ type: 'terminal', session: session.id }));
  await ready;
  let stream = '';
  ws.on('message', (raw) => {
    const v = JSON.parse(raw.toString());
    if (v.type === 'output') stream += v.data;
  });
  const output = message(
    ws,
    (v) => v.type === 'output' && v.data?.includes('mg-in-path') === true,
  );
  ws.send(
    JSON.stringify({
      type: 'input',
      data: "export MG_SESSION_TEST=still-alive; command -v mg >/dev/null && printf 'mg-in-path\\n'\r",
    }),
  );
  await output;
  ws.close();
  await once(ws, 'close');
  const second = connect();
  await once(second, 'open');
  const resumed = message(second, (v) => v.type === 'terminal-ready');
  second.send(JSON.stringify({ type: 'terminal', session: session.id }));
  await resumed;
  const check = message(
    second,
    (v) =>
      v.type === 'output' && v.data?.includes('session=still-alive') === true,
  );
  second.send(
    JSON.stringify({
      type: 'input',
      data: 'printf \'session=%s\\n\' "$MG_SESSION_TEST"\r',
    }),
  );
  await check;
  expect(stream).toContain('mg-in-path');
});
it('protects the Vite HMR WebSocket with the startup cookie and exact Origin', async () => {
  await app.close();
  app = await createApp({ home: f.home, port: 0, dev: true });
  const page = await fetch(`${app.origin}/?token=${app.token}`);
  expect(page.status).toBe(200);
  expect(page.headers.get('set-cookie')).toContain(`mg-dev-token=${app.token}`);
  const viteClient = await (await fetch(`${app.origin}/@vite/client`)).text();
  const viteToken = /const wsToken = "([^"]+)"/.exec(viteClient)?.[1];
  expect(viteToken).toBeTruthy();
  const hmr = new WebSocket(
    `${app.origin.replace('http', 'ws')}/_hmr?token=${viteToken}`,
    'vite-hmr',
    {
      origin: app.origin,
      headers: { Cookie: `mg-dev-token=${app.token}` },
    },
  );
  sockets.push(hmr);
  const connected = message(hmr, (v) => v.type === 'connected');
  await once(hmr, 'open');
  await connected;
  for (const origin of [app.origin, 'https://evil.test']) {
    const ws = new WebSocket(
      `${app.origin.replace('http', 'ws')}/_hmr`,
      'vite-hmr',
      { origin },
    );
    sockets.push(ws);
    const status = await new Promise<number>((resolve, reject) => {
      ws.on('unexpected-response', (_, response) => {
        response.resume();
        resolve(response.statusCode!);
      });
      ws.on('open', () => reject(new Error('Unauthenticated HMR upgrade')));
      ws.on('error', () => {});
    });
    expect(status).toBe(origin === app.origin ? 401 : 403);
  }
});

it('protects every session route with token, Origin and Host checks', async () => {
  await product();
  const created = await (
    await api('/products/demo/sessions', 'POST', { title: 'Auth graph' })
  ).json();
  const routes: [string, string, unknown][] = [
    ['/products/demo/sessions', 'GET', undefined],
    ['/products/demo/sessions', 'POST', { title: 'Blocked' }],
    [`/products/demo/sessions/${created.id}`, 'GET', undefined],
    [`/products/demo/sessions/${created.id}/reopen`, 'POST', {}],
    [`/products/demo/sessions/${created.id}/close`, 'POST', {}],
  ];
  for (const [path, method, body] of routes) {
    expect((await api(path, method, body, 'bad')).status).toBe(401);
    for (const extra of [
      { Origin: 'https://evil.test' },
      { Host: 'evil.test' },
    ]) {
      const status = await new Promise<number | undefined>(
        (resolve, reject) => {
          const req = httpRequest(
            `${app.origin}/api${path}`,
            {
              method,
              headers: {
                Authorization: `Bearer ${app.token}`,
                'Content-Type': 'application/json',
                ...extra,
              },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          );
          req.on('error', reject);
          req.end(body === undefined ? undefined : JSON.stringify(body));
        },
      );
      expect(status).toBe(403);
    }
  }
  expect(
    (await api(`/products/demo/sessions/${created.id}/close`, 'POST', {}))
      .status,
  ).toBe(200);
  const reopened = await (
    await api(`/products/demo/sessions/${created.id}/reopen`, 'POST', {})
  ).json();
  expect(reopened).toMatchObject({ graphId: created.graphId, state: 'live' });
  expect(reopened.id).not.toBe(created.id);
});
it('reattaches one WebSocket to any session, passes MG_GRAPH/MG_SESSION and preserves replay after restart', async () => {
  await product();
  const first = await (
    await api('/products/demo/sessions', 'POST', { title: 'One' })
  ).json();
  const second = await (
    await api('/products/demo/sessions', 'POST', { graphId: first.graphId })
  ).json();
  const ws = connect();
  await once(ws, 'open');
  let ready = message(ws, (v) => v.type === 'terminal-ready');
  ws.send(JSON.stringify({ type: 'terminal', session: first.id }));
  await ready;
  let output = message(
    ws,
    (v) =>
      v.type === 'output' &&
      Boolean(v.data?.includes(`bound=${first.graphId}:${first.id}`)),
  );
  ws.send(
    JSON.stringify({
      type: 'input',
      data: 'printf \'bound=%s:%s\\n\' "$MG_GRAPH" "$MG_SESSION"\r',
    }),
  );
  await output;
  ready = message(ws, (v) => v.type === 'terminal-ready');
  ws.send(JSON.stringify({ type: 'terminal', session: second.id }));
  await ready;
  output = message(
    ws,
    (v) =>
      v.type === 'output' && Boolean(v.data?.includes(`second=${second.id}`)),
  );
  ws.send(
    JSON.stringify({
      type: 'input',
      data: 'printf \'second=%s\\n\' "$MG_SESSION"\r',
    }),
  );
  await output;
  await app.close();
  app = await createApp({ home: f.home, port: 0 });
  const saved = await (await api(`/products/demo/sessions/${first.id}`)).json();
  expect(saved.session.state).toBe('exited');
  expect(saved.scrollback).toContain(`bound=${first.graphId}:${first.id}`);
  const replay = connect();
  await once(replay, 'open');
  output = message(
    replay,
    (v) =>
      v.type === 'output' &&
      Boolean(v.data?.includes(`bound=${first.graphId}:${first.id}`)),
  );
  replay.send(JSON.stringify({ type: 'terminal', session: first.id }));
  await output;
});

it('enables autonomy through the protected API and stops through the CLI', async () => {
  await api('/products', 'POST', {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const dir = join(f.home, 'demo');
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> b');
  const route = '/products/demo/graphs/work/autonomy';
  expect((await api(route, 'POST', { on: true }, 'bad')).status).toBe(401);
  expect(
    (
      await fetch(`${app.origin}/api${route}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${app.token}`,
          Origin: 'https://other.example',
          'Content-Type': 'application/json',
        },
        body: '{"on":true}',
      })
    ).status,
  ).toBe(403);
  for (const body of [
    {},
    { on: 'true' },
    { on: true, budget: { parallel: 0 } },
    { on: true, budget: [] },
    { on: false, reason: 7 },
  ])
    expect((await api(route, 'POST', body)).status).toBe(400);
  const response = await api(route, 'POST', { on: true });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ on: true, by: 'ui' });
  expect(readGraph(dir, 'work').events).toEqual([
    expect.objectContaining({ type: 'autonomy', on: true, by: 'ui' }),
  ]);
  const { spawnSync } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const cli = (args: string[], input?: string) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        resolve('node_modules/tsx/dist/loader.mjs'),
        resolve('src/cli/index.ts'),
        ...args,
      ],
      { cwd: dir, input, encoding: 'utf8' },
    );
  const blocked = cli(['graph', 'write', 'work'], 'flowchart LR\nx');
  expect(blocked.status).toBe(1);
  expect(blocked.stderr).toContain('Autonomy is on');
  const off = cli(['autonomy', 'off', '--reason', 'x']);
  expect(off.status, off.stderr).toBe(0);
  expect(readGraph(dir, 'work').autonomy).toMatchObject({
    on: false,
    stoppedReason: 'x',
  });
  const events = readGraph(dir, 'work').events;
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({
    type: 'autonomy',
    on: false,
    reason: 'x',
    by: 'mg',
  });
  expect(events.every((e) => !Object.hasOwn(e, 'node'))).toBe(true);
  expect(cli(['graph', 'write', 'work'], 'flowchart LR\nx').status).toBe(0);
  expect(JSON.parse(cli(['autonomy', 'show', '--json']).stdout)).toEqual(
    readGraph(dir, 'work').autonomy,
  );
  expect((await api(route, 'POST', { on: true })).status).toBe(200);
  const stopped = await api(route, 'POST', { on: false });
  expect(await stopped.json()).toMatchObject({
    on: false,
    stoppedReason: 'Stopped in the app',
  });
});

it('checks autonomy every 30 seconds and clears its unref timer on close', async () => {
  // Recreate only this app with interval timers controlled; HTTP and file watches stay real.
  await app.close();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    app = await createApp({ home: f.home, port: 0 });
    const { createProduct } = await import('../src/core/products.js');
    createProduct(f.home, {
      id: 'demo',
      name: 'Demo',
      pattern: 'monorepo',
      repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
      rules: '',
    });
    const dir = join(f.home, 'demo');
    createGraph(dir, 'work', { title: 'Work' });
    const { readAutonomy } = await import('../src/core/autonomy.js');
    const { readFileSync } = await import('node:fs');
    const path = join(dir, 'graphs/work.json');
    const meta = JSON.parse(readFileSync(path, 'utf8'));
    meta.autonomy = { ...readAutonomy(dir, 'work'), on: true };
    writeFileSync(path, JSON.stringify(meta));
    vi.advanceTimersByTime(29_999);
    expect(readAutonomy(dir, 'work').on).toBe(true);
    vi.advanceTimersByTime(1);
    expect(readAutonomy(dir, 'work').on).toBe(false);
    await app.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    // The shared afterEach owns this last app's cleanup.
    app = await createApp({ home: f.home, port: 0 });
  }
});

it('protects work and stop routes with the startup token and Origin check', async () => {
  for (const [path, method] of [
    ['/work', 'GET'],
    ['/work/w-12345678/stop', 'POST'],
    ['/autonomy/stop', 'POST'],
  ]) {
    const route = `/products/demo/graphs/task${path}`;
    const body = method === 'POST' ? '{}' : undefined;
    expect(
      (
        await fetch(`${app.origin}/api${route}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${app.origin}/api${route}`, {
          method,
          headers: {
            Authorization: `Bearer ${app.token}`,
            Origin: 'https://foreign.example',
            'Content-Type': 'application/json',
          },
          body,
        })
      ).status,
    ).toBe(403);
  }
});

it('returns 400 with a clear error for invalid autonomy budgets when the UI is bypassed', async () => {
  await api('/products', 'POST', {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(join(f.home, 'demo'), 'task', { title: 'Task' });
  const invalid = [
    null,
    [],
    'invalid',
    3,
    { extra: 1 },
    ...['parallel', 'workerMinutes', 'runMinutes', 'tokens'].flatMap((key) =>
      [0, -1, 1.5, '2'].map((value) => ({ [key]: value })),
    ),
    { parallel: 101 },
    { workerMinutes: 10081 },
    { runMinutes: 43201 },
    { tokens: 100000000001 },
  ];
  for (const budget of invalid) {
    const response = await api('/products/demo/graphs/task/autonomy', 'POST', {
      on: true,
      budget,
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/Budget/);
    expect(readGraph(join(f.home, 'demo'), 'task').autonomy?.on).not.toBe(true);
  }
});
