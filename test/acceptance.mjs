import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'mg-acceptance-')));
const home = join(root, 'home');
const existing = join(root, 'existing');
mkdirSync(existing);
assert.equal(spawnSync('git', ['init', '-q', existing]).status, 0);
const env = {
  ...process.env,
  METAENGINEER_HOME: home,
  PORT: '0',
  SHELL: '/bin/sh',
};
const server = spawn(process.execPath, [resolve('dist/server/index.js')], {
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let socket;
let errors = '';
server.stderr.on('data', (chunk) => {
  errors += String(chunk);
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    try {
      const result = await check();
      if (result) return result;
    } catch {
      /* Wait for file writes/server startup. */
    }
    await delay(50);
  }
  throw new Error(`Timed out: ${label}\n${errors}`);
}
try {
  let output = '';
  server.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  const printed = await until(
    () => /http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]+/.exec(output)?.[0],
    'server URL',
  );
  const url = new URL(printed);
  const token = url.searchParams.get('token');
  const origin = url.origin;
  async function api(path, body) {
    const response = await fetch(`${origin}/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(
      response.ok,
      `${path}: ${response.status} ${await response.clone().text()}`,
    );
    return response.json();
  }
  const product = await api('/products', {
    id: 'demo',
    name: 'Demo',
    pattern: 'multirepo',
    repos: [
      { name: 'existing', path: existing, mode: 'existing' },
      { name: 'new', path: join(root, 'new'), mode: 'new' },
    ],
    rules: '# Rules\nIndependent review before release.',
  });
  const dir = join(home, 'demo');
  assert.equal(product.repos.length, 2);
  assert.equal(
    spawnSync(
      'git',
      ['-C', join(root, 'new'), 'rev-parse', '--is-inside-work-tree'],
      { encoding: 'utf8' },
    ).stdout.trim(),
    'true',
  );
  assert.ok(
    readFileSync(join(dir, 'AGENTS.md'), 'utf8').includes(
      'Independent review before release.',
    ),
  );
  assert.deepEqual((await api('/products/demo')).graphs, []);
  console.log(
    '1 PASS: multirepo product, existing + new git repos, saved rules, empty graph list.',
  );

  socket = new WebSocket(
    `${origin.replace('http', 'ws')}/ws?token=${token}&product=demo`,
    { origin },
  );
  const messages = [];
  socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await once(socket, 'open');
  await api('/products/demo/graphs', { id: 'website', title: 'New website' });
  const session = await api('/products/demo/sessions', { graphId: 'website' });
  socket.send(JSON.stringify({ type: 'terminal', session: session.id }));
  await until(
    () => messages.some((m) => m.type === 'terminal-ready'),
    'PTY startup',
  );
  socket.send(
    JSON.stringify({
      type: 'input',
      data: "mg graph write website <<'GRAPH'\rflowchart LR\rplan[Plan] --> implement[Implement]\rimplement --> review[Review]\rreview --> approve{Approve release?}\rapprove -->|approved| ship[Ship]\rapprove -->|rejected| implement\rGRAPH\r",
    }),
  );
  const graph = await until(async () => {
    const g = await api('/products/demo/graphs/website');
    return Object.keys(g.nodes).length === 5 && g;
  }, '5-node graph written through PTY');
  assert.equal(graph.title, 'New website');
  await until(
    () => messages.some((m) => m.type === 'changed'),
    'live graph notification',
  );
  console.log(
    '2 PASS: built mg on PTY PATH wrote the 5-node graph; WebSocket notified without reload.',
  );

  function cli(args, input) {
    const result = spawnSync(resolve('bin/mg'), [...args, '--json'], {
      cwd: dir,
      env,
      input,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  cli(['node', 'set', 'approve', '--owner', 'human']);
  const before = messages.filter((m) => m.type === 'changed').length;
  cli(['mark', 'implement', 'running', '--note', 'Acceptance run started']);
  await until(
    () => messages.filter((m) => m.type === 'changed').length > before,
    'live status notification',
  );
  assert.equal(
    (await api('/products/demo/graphs/website')).nodes.implement.status,
    'running',
  );
  cli(['gate', 'open', 'approve']);
  assert.equal(
    (await api('/products/demo/graphs/website')).nodes.approve.status,
    'waiting_human',
  );
  const waiter = spawn(
    resolve('bin/mg'),
    ['gate', 'wait', 'approve', '--timeout', '8', '--json'],
    { cwd: dir, env },
  );
  let decisionOutput = '';
  waiter.stdout.on('data', (chunk) => {
    decisionOutput += String(chunk);
  });
  const exit = once(waiter, 'exit');
  await delay(200);
  assert.equal(
    waiter.exitCode,
    null,
    'waiter must still be blocking before approval',
  );
  await api('/products/demo/graphs/website/nodes/approve/decision', {
    decision: 'approved',
    comment: 'Verified through API',
  });
  assert.equal((await exit)[0], 0);
  assert.equal(JSON.parse(decisionOutput).comment, 'Verified through API');
  console.log(
    '3 PASS: running state and waiting gate updated live; API approval released mg gate wait with exit 0.',
  );

  cli(['graph', 'new', 'service', '--title', 'Service']);
  cli(['graph', 'write', 'service'], 'flowchart LR\napi[API] --> test[Test]\n');
  cli([
    'graph',
    'new',
    'architecture',
    '--title',
    'Architecture',
    '--kind',
    'architecture',
  ]);
  cli(
    ['graph', 'write', 'architecture'],
    'flowchart LR\nwebsite[Website] --> service[Service]\n',
  );
  cli(['node', 'set', 'website', '--links', 'website']);
  cli(['node', 'set', 'service', '--links', 'service']);
  const overview = await api('/products/demo/graphs/architecture');
  assert.equal((await api('/products/demo')).graphs[0].id, 'architecture');
  for (const id of [
    'website',
    'service',
    'architecture',
    ...overview.nodes.website.links,
    ...overview.nodes.service.links,
  ]) {
    await api('/products/demo/current', { id });
    assert.equal((await api('/products/demo')).current, id);
    assert.equal((await api(`/products/demo/graphs/${id}`)).id, id);
  }
  console.log(
    '4 PASS: second work graph and architecture graph, sorted switcher data, both links and current-graph navigation.',
  );
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('<div id="root"></div>'));
  console.log(
    'PASS: built frontend served. Browser rendering, colours, click targets, pan/zoom and pane toggles require visual verification.',
  );
} finally {
  if (socket) {
    socket.terminate();
  }
  server.kill('SIGTERM');
  await Promise.race([once(server, 'exit').catch(() => {}), delay(3000)]);
  if (server.exitCode === null) {
    server.kill('SIGKILL');
    await once(server, 'exit');
  }
  rmSync(root, { recursive: true, force: true });
}
