import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture } from './helpers.js';
import { writeJson } from '../src/core/files.js';
import {
  createGraph,
  writeGraph,
  setNode,
  addEvidence,
  markNode,
  openGate,
} from '../src/core/graphs.js';
import { api as handleApi } from '../src/server/api.js';
import { terminals } from '../src/server/terminal.js';
let f: ReturnType<typeof fixture>;
let registry: ReturnType<typeof terminals>;
beforeEach(() => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  registry = terminals(f.home);
});
afterEach(() => {
  registry.close();
  f.cleanup();
  vi.unstubAllEnvs();
});
async function api(path: string, method = 'GET', body?: unknown) {
  const request = Readable.from(
    body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
  ) as IncomingMessage;
  request.method = method;
  request.headers = { 'content-type': 'application/json' };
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
    new URL(`/api${path}`, 'http://localhost'),
    f.home,
    registry,
    { kind: 'local', hostname: 'test-host', reason: 'Test loopback host' },
  );
  return { status, json: async () => JSON.parse(data) };
}
function session(id: string) {
  const meta = {
    id,
    graphId: 'work',
    title: 'Work',
    harness: 'shell',
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    state: 'exited',
  };
  writeJson(join(f.home, 'demo', 'sessions', `${id}.json`), meta);
  return meta;
}
it('exposes ordered Mermaid phases, descriptions and evidence through the graph API', async () => {
  await api('/products', 'POST', {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const dir = join(f.home, 'demo');
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(
    dir,
    'work',
    `flowchart TB
subgraph define [Define]
a[Plan]
subgraph detail [Detail]
b[Specify]
end
end
subgraph deliver [Deliver]
c[Build] --> gate{Ship?}
end
b --> c`,
  );
  setNode(dir, 'work', 'a', { description: 'Agree on acceptance criteria.' });
  vi.stubEnv('MG_SESSION', 'session-one');
  const evidence = addEvidence(dir, 'work', 'a', 'Plan reviewed', {
    ok: true,
    link: 'plan.md',
  });
  const response = await api('/products/demo/graphs/work');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    phases: [
      { id: 'define', title: 'Define', nodes: ['a', 'b'] },
      { id: 'detail', title: 'Detail', parent: 'define', nodes: ['b'] },
      { id: 'deliver', title: 'Deliver', nodes: ['c', 'gate'] },
    ],
    nodes: {
      a: { description: 'Agree on acceptance criteria.', evidence: [evidence] },
    },
    events: expect.arrayContaining([
      expect.objectContaining({ type: 'evidence', ...evidence }),
    ]),
  });
  writeGraph(dir, 'work', 'flowchart TB\na');
  expect(
    (await (await api('/products/demo/graphs/work')).json()).phases,
  ).toEqual([]);
});
it('returns each session’s latest mark or gate open, surviving restart and ignoring other event types', async () => {
  await api('/products', 'POST', {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const dir = join(f.home, 'demo');
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart TB\na --> gate{Ship?}');
  const first = session('session-first');
  const second = session('session-second');
  const idle = session('session-idle');
  expect(
    (await (await api(`/products/demo/sessions/${idle.id}`)).json()).session
      .activity,
  ).toBeNull();
  vi.stubEnv('MG_SESSION', first.id);
  markNode(dir, 'work', 'a', 'running', 'Building');
  vi.stubEnv('MG_SESSION', second.id);
  markNode(dir, 'work', 'a', 'done', 'Reviewed');
  vi.stubEnv('MG_SESSION', first.id);
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate', 'Ready');
  addEvidence(dir, 'work', 'a', 'Tests pass', { ok: true });
  setNode(dir, 'work', 'a', { description: 'New description' });
  vi.stubEnv('MG_SESSION', '');
  markNode(dir, 'work', 'a', 'pending');
  await api('/products/demo/graphs/work/nodes/gate/decision', 'POST', {
    decision: 'approved',
  });
  const check = async () => {
    const sessions = await (await api('/products/demo/sessions')).json();
    expect(
      sessions.find((s: { id: string }) => s.id === first.id).activity,
    ).toMatchObject({
      node: 'gate',
      type: 'gate_open',
      status: 'waiting_human',
      note: 'Ready',
      session: first.id,
    });
    expect(
      sessions.find((s: { id: string }) => s.id === second.id).activity,
    ).toMatchObject({
      node: 'a',
      type: 'mark',
      status: 'done',
      session: second.id,
    });
    expect(
      sessions.find((s: { id: string }) => s.id === idle.id).activity,
    ).toBeNull();
    expect(
      (await (await api(`/products/demo/sessions/${first.id}`)).json()).session
        .activity,
    ).toMatchObject({ node: 'gate', type: 'gate_open' });
  };
  await check();
  registry.close();
  registry = terminals(f.home);
  await check();
});
