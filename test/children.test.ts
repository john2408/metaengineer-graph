import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app.js';
import { createProduct } from '../src/core/products.js';
import {
  createGraph,
  decideGate,
  markNode,
  openGate,
  readGraph,
  setNode,
  writeGraph,
} from '../src/core/graphs.js';
import { turnOn } from '../src/core/autonomy.js';
import { type Ledger, openLedger } from '../src/core/ledger.js';
import { issueCapability, type Role } from '../src/core/capabilities.js';
import { getHarness } from '../src/core/harnesses/index.js';
import {
  getAgent,
  remainingBudget,
  spawnAgent,
  SpawnError,
  stopAgent,
} from '../src/core/hierarchy.js';
import {
  CHILD_DEFAULTS,
  childGraphId,
  childMermaid,
  childThresholds,
  childTrigger,
  childTriggers,
  getChildTemplate,
  listChildren,
  rollUpChildren,
  rollupStatus,
  spawnChild,
} from '../src/core/children.js';
import { parseGraph } from '../src/core/mermaid.js';
import { writeJson } from '../src/core/files.js';
import { fixture } from './helpers.js';

const run = promisify(execFile);
let f: ReturnType<typeof fixture>;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let ledger: Ledger;
let dir: string;
const TEMPLATE = 'implement-review-verify';

function items(ids: string[]) {
  writeJson(
    join(dir, 'items.json'),
    ids.map((id) => ({ id, title: `Item ${id}`, brief: `Do ${id}` })),
  );
}
function cap(role: Role, agent: string) {
  return issueCapability(ledger, { role, run: 'r1', agent });
}
/** An orchestrator row below the run's master, with its capability. */
function orchestrator(budget?: number) {
  const master = cap('master', 'r1-m').capability;
  const row = spawnAgent(
    ledger,
    master,
    { role: 'orchestrator', harness: 'fake', ...(budget ? { budget } : {}) },
    getHarness,
  );
  return { row, ...cap('orchestrator', row.id) };
}
const child = (
  o: ReturnType<typeof orchestrator>,
  ids: string[],
  extra: { budget?: number; brief?: string; node?: string } = {},
) =>
  spawnChild(
    ledger,
    dir,
    o.capability,
    {
      harness: 'fake',
      template: TEMPLATE,
      node: 'build',
      items: ids,
      ...extra,
    },
    getHarness,
  );

beforeEach(() => {
  f = fixture();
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
  createProduct(f.home, {
    id: 'demo',
    name: 'demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
  createGraph(dir, 'task', { title: 'Task' });
  writeGraph(
    dir,
    'task',
    'flowchart TB\nplan{Approve plan} --> build[Build] --> ship[Ship]',
  );
  items(['a', 'b']);
  setNode(dir, 'task', 'build', {
    swarm: { items: 'file:items.json', harnesses: ['fake'] },
  });
  setNode(dir, 'task', 'plan', { owner: 'human' });
  ledger = openLedger(dir);
  ledger.write((db) => {
    db.prepare(
      'INSERT INTO runs (id, graph, started_at, status, budget) VALUES (?, ?, ?, ?, ?)',
    ).run('r1', 'task', new Date().toISOString(), 'running', 10_000);
    db.prepare(
      'INSERT INTO agents (id, run, role, status) VALUES (?, ?, ?, ?)',
    ).run('r1-m', 'r1', 'master', 'running');
  });
});
afterEach(async () => {
  if (app) {
    await app.hierarchy.stop();
    await app.hierarchy.idle();
    await app.close();
  }
  app = undefined;
  ledger.close();
  f.cleanup();
  vi.unstubAllEnvs();
});

it('generates the template sub-graph per item, linked to the parent node', () => {
  const template = getChildTemplate(dir, TEMPLATE);
  expect(template.steps.map((s) => s.id)).toEqual([
    'implement',
    'review',
    'verify',
  ]);
  const parsed = parseGraph(
    childMermaid(template, [
      { id: 'a', title: 'Item "a"' },
      { id: 'b', title: 'Item b' },
    ]),
  );
  expect(parsed.nodes.map((n) => n.id)).toEqual([
    'a-implement',
    'a-review',
    'a-verify',
    'b-implement',
    'b-review',
    'b-verify',
  ]);
  expect(parsed.nodes[0].label).toBe('Item "a": Implement');
  expect(parsed.edges.map((e) => `${e.from}>${e.to}`)).toEqual([
    'a-implement>a-review',
    'a-review>a-verify',
    'b-implement>b-review',
    'b-review>b-verify',
  ]);
  expect(parsed.subgraphs.map((s) => [s.id, s.nodes.length])).toEqual([
    ['a', 3],
    ['b', 3],
  ]);
  // Ids that would collide are refused, not merged.
  expect(() =>
    childMermaid(template, [
      { id: 'a', title: 'A' },
      { id: 'a-implement', title: 'B' },
    ]),
  ).toThrow(/collides/);
  expect(() => getChildTemplate(dir, 'nope')).toThrow(/Unknown child template/);

  const o = orchestrator(8000);
  const { agent, graph } = child(o, ['a', 'b']);
  expect(graph).toBe(childGraphId('task', agent.id));
  expect(agent).toMatchObject({
    role: 'child',
    status: 'queued',
    parent_id: o.row.id,
    node: 'build',
    origin: 'spawn',
    budget: 4000,
  });
  expect(agent.brief).toContain(`Your sub-graph is ${graph}`);
  // Auditable like any graph: .mmd + .json with the parent link.
  expect(existsSync(join(dir, 'graphs', `${graph}.mmd`))).toBe(true);
  const sub = readGraph(dir, graph);
  expect(Object.keys(sub.nodes)).toHaveLength(6);
  expect(Object.values(sub.nodes).every((n) => n.owner === 'agent')).toBe(true);
  expect(sub.parent).toMatchObject({
    graph: 'task',
    node: 'build',
    run: 'r1',
    agent: agent.id,
    parentAgent: o.row.id,
    template: TEMPLATE,
    items: ['a', 'b'],
    budget: 4000,
  });
  expect(sub.autonomy).toBeUndefined();
  const parent = readGraph(dir, 'task');
  expect(parent.nodes.build.links).toEqual([graph]);
  expect(parent.events.at(-1)).toMatchObject({
    type: 'node_set',
    node: 'build',
    agent: o.row.id,
    by: 'agent-api',
  });
  // The structure is fixed: anything outside the template is refused.
  expect(() => writeGraph(dir, graph, 'flowchart TB\nx[Other plan]')).toThrow(
    /structure is fixed/,
  );
  // Read-only listing.
  expect(listChildren(dir, 'task')).toEqual([
    expect.objectContaining({
      graph,
      node: 'build',
      agent: agent.id,
      agentStatus: 'queued',
      status: 'running',
      items: ['a', 'b'],
      steps: { done: 0, total: 6 },
    }),
  ]);
});

it('refuses children outside an approved swarm node, taken items and depth', () => {
  const o = orchestrator(8000);
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return (error as SpawnError).code ?? (error as Error).message;
    }
    return 'ok';
  };
  expect(code(() => child(o, ['a'], { node: 'ship' }))).toBe('node_refused');
  expect(code(() => child(o, ['zzz']))).toBe('item_refused');
  expect(code(() => child(o, []))).toBe('invalid_request');
  expect(code(() => child(o, ['a', 'a']))).toBe('invalid_request');
  expect(
    code(() =>
      spawnChild(
        ledger,
        dir,
        o.capability,
        { harness: 'fake', template: 'nope', node: 'build', items: ['a'] },
        getHarness,
      ),
    ),
  ).toBe('template_refused');
  const first = child(o, ['a']);
  expect(code(() => child(o, ['a', 'b']))).toBe('item_refused');
  // The budget carve never exceeds what the orchestrator has left.
  expect(remainingBudget(ledger.db, getAgent(ledger.db, o.row.id)!)).toBe(4000);
  expect(code(() => child(o, ['b'], { budget: 4001 }))).toBe('budget_exceeded');
  // A refused spawn leaves no row and no sub-graph behind.
  expect(
    ledger.db
      .prepare("SELECT COUNT(*) AS n FROM agents WHERE role = 'child'")
      .get(),
  ).toEqual({ n: 1 });
  // Depth: a child can start workers, never children.
  const c = cap('child', first.agent.id).capability;
  expect(
    code(() =>
      spawnChild(
        ledger,
        dir,
        c,
        { harness: 'fake', template: TEMPLATE, node: 'build', items: ['b'] },
        getHarness,
      ),
    ),
  ).toBe('spawn_refused');
  expect(
    code(() =>
      spawnAgent(ledger, c, { role: 'child', harness: 'fake' }, getHarness),
    ),
  ).toBe('op_denied');
  // A failed child frees its items for another.
  stopAgent(ledger, first.agent.id, 'failed', 'test');
  expect(code(() => child(o, ['a', 'b']))).toBe('ok');
});

it('rolls a child up to its parent node: done, failed and blocked', () => {
  items(['a', 'b', 'c']);
  const o = orchestrator(9000);
  const one = child(o, ['a', 'b']);
  const two = child(o, ['c']);
  const mark = (graph: string, nodes: string[], status: 'done' | 'failed') =>
    nodes.forEach((n) => markNode(dir, graph, n, status));
  mark(one.graph, ['a-implement', 'a-review', 'a-verify'], 'done');
  rollUpChildren(ledger, dir);
  expect(readGraph(dir, 'task').nodes.build.evidence).toBeUndefined();
  mark(one.graph, ['b-implement', 'b-review', 'b-verify'], 'done');
  rollUpChildren(ledger, dir);
  rollUpChildren(ledger, dir);
  let build = readGraph(dir, 'task').nodes.build;
  expect(build.evidence).toEqual([
    expect.objectContaining({
      summary: `child ${one.agent.id} done: 6/6 steps of ${one.graph}`,
      link: `graphs/${one.graph}.mmd`,
      ok: true,
      agent: one.agent.id,
      run: 'r1',
    }),
  ]);
  // Item c is not finished yet, so the node is not done.
  expect(build.status).toBe('pending');

  // An ended child with an unfinished sub-graph is blocked.
  stopAgent(ledger, two.agent.id, 'stopped', 'maxTurns');
  expect(rollupStatus(readGraph(dir, two.graph).nodes, 'stopped')).toBe(
    'blocked',
  );
  rollUpChildren(ledger, dir);
  build = readGraph(dir, 'task').nodes.build;
  expect(build.evidence?.at(-1)).toMatchObject({
    summary: `child ${two.agent.id} blocked: 0/3 steps of ${two.graph}`,
    ok: false,
  });
  expect(build.status).toBe('pending');
  expect(listChildren(dir, 'task').map((c) => c.status)).toEqual([
    'done',
    'blocked',
  ]);

  // A failed step fails the child and the parent node.
  mark(two.graph, ['c-implement'], 'failed');
  rollUpChildren(ledger, dir);
  build = readGraph(dir, 'task').nodes.build;
  expect(build.status).toBe('failed');
  expect(build.evidence?.at(-1)).toMatchObject({
    summary: `child ${two.agent.id} failed: 0/3 steps of ${two.graph}`,
    ok: false,
  });
  expect(rollupStatus({}, 'running')).toBe('running');
  expect(rollupStatus({ x: { status: 'pending' } }, 'failed')).toBe('failed');
  expect(rollupStatus({ x: { status: 'skipped' } }, 'done')).toBe('done');
});

it('trigger rule: more than childAfter waiting, or released and not picked up', () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  const at = (minutes: number) =>
    new Date(now - minutes * 60_000).toISOString();
  expect(childTrigger({ node: 'n', waiting: ['a', 'b', 'c'] }, now)).toBe(
    undefined,
  );
  expect(
    childTrigger({ node: 'n', waiting: ['a', 'b', 'c', 'd'] }, now),
  ).toEqual({ node: 'n', items: ['a', 'b', 'c', 'd'], reason: 'backlog' });
  expect(
    childTrigger({ node: 'n', waiting: ['a'], releasedAt: at(4.9) }, now),
  ).toBe(undefined);
  expect(
    childTrigger({ node: 'n', waiting: ['a'], releasedAt: at(5) }, now),
  ).toEqual({ node: 'n', items: ['a'], reason: 'released_not_picked_up' });
  expect(
    childTrigger({ node: 'n', waiting: [], releasedAt: at(60) }, now),
  ).toBe(undefined);
  // Configurable per product; invalid values fall back.
  expect(childThresholds({})).toEqual(CHILD_DEFAULTS);
  expect(
    childThresholds({
      orchestration: { childAfter: 1, childAfterMinutes: 0.5 },
    }),
  ).toEqual({ childAfter: 1, childAfterMinutes: 0.5 });
  expect(
    childThresholds({
      orchestration: { childAfter: 1.5, childAfterMinutes: -1 },
    }),
  ).toEqual(CHILD_DEFAULTS);
  expect(
    childTrigger({ node: 'n', waiting: ['a', 'b'] }, now, {
      childAfter: 1,
      childAfterMinutes: 5,
    })?.reason,
  ).toBe('backlog');
});

it('supervisor hook: ready nodes only, picked-up items excluded', () => {
  items(['a', 'b', 'c', 'd']);
  const triggers = (minutes = 0) =>
    childTriggers(
      dir,
      readGraph(dir, 'task'),
      ledger.db,
      CHILD_DEFAULTS,
      Date.now() + minutes * 60_000,
    );
  // The gate before build is not decided: nothing is waiting yet.
  expect(triggers()).toEqual([]);
  openGate(dir, 'task', 'plan');
  decideGate(dir, 'task', 'plan', 'approved');
  expect(triggers()).toEqual([
    { node: 'build', items: ['a', 'b', 'c', 'd'], reason: 'backlog' },
  ]);
  const o = orchestrator(8000);
  child(o, ['a', 'b']);
  // Two left: below the backlog threshold until the release is 5 min old.
  expect(triggers()).toEqual([]);
  expect(triggers(5)).toEqual([
    { node: 'build', items: ['c', 'd'], reason: 'released_not_picked_up' },
  ]);
  // A spawned worker holding an item picks it up.
  spawnAgent(
    ledger,
    o.capability,
    { role: 'worker', harness: 'fake', node: 'build', item: 'c', budget: 100 },
    getHarness,
  );
  expect(triggers(5)).toEqual([
    { node: 'build', items: ['d'], reason: 'released_not_picked_up' },
  ]);
  markNode(dir, 'task', 'build', 'done');
  expect(triggers(5)).toEqual([]);
});

async function post(token: string, action: string, body: unknown) {
  const response = await fetch(`${app!.origin}/api/agent/demo/${action}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}
async function status(token: string, graph?: string) {
  const response = await fetch(
    `${app!.origin}/api/agent/demo/status${graph ? `?graph=${graph}` : ''}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

it('agent API: child spawn needs a template; a child works on its own sub-graph', async () => {
  app = await createApp({
    home: f.home,
    port: 0,
    hierarchy: { intervalMs: 3_600_000 },
  });
  const o = orchestrator(8000);
  // D8: no template, no child.
  expect(
    await post(o.token, 'spawn', { role: 'child', harness: 'fake' }),
  ).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
  openGate(dir, 'task', 'plan');
  decideGate(dir, 'task', 'plan', 'approved');
  writeFileSync(
    join(dir, 'product.json'),
    JSON.stringify({
      ...JSON.parse(readFileSync(join(dir, 'product.json'), 'utf8')),
      orchestration: { childAfter: 1 },
    }),
  );
  expect((await status(o.token)).body.childTriggers).toEqual([
    { node: 'build', items: ['a', 'b'], reason: 'backlog' },
  ]);
  const spawned = await post(o.token, 'spawn', {
    role: 'child',
    harness: 'fake',
    template: TEMPLATE,
    node: 'build',
    items: ['a'],
  });
  expect(spawned.status).toBe(200);
  const sub = spawned.body.graph as string;
  expect(sub).toBe(childGraphId('task', spawned.body.id as string));
  const c = cap('child', spawned.body.id as string).token;
  // Defaults to its sub-graph; naming it works too; other graphs do not.
  const own = await status(c);
  expect(own.body).toMatchObject({ id: sub, parent: { node: 'build' } });
  expect(own.body.childTriggers).toBeUndefined();
  expect(
    await post(c, 'mark', { node: 'a-implement', status: 'done' }),
  ).toMatchObject({ status: 200, body: { status: 'done' } });
  expect(
    await post(c, 'mark', { graph: sub, node: 'a-review', status: 'done' }),
  ).toMatchObject({ status: 200 });
  createGraph(dir, 'other', { title: 'Other' });
  expect((await status(c, 'other')).status).toBe(403);
  // The orchestrator cannot reach into the child's sub-graph.
  expect((await status(o.token, sub)).status).toBe(403);
  expect(readGraph(dir, sub).events.at(-1)).toMatchObject({
    agent: spawned.body.id,
    by: 'agent-api',
  });
  // A child cannot start a child, even with a template.
  expect(
    await post(c, 'spawn', {
      role: 'child',
      harness: 'fake',
      template: TEMPLATE,
      node: 'build',
      items: ['b'],
    }),
  ).toMatchObject({ status: 403, body: { code: 'op_denied' } });

  // The CLI in API-only mode, and the read-only listing.
  const cli = (args: string[], env: Record<string, string>) =>
    run(
      process.execPath,
      [
        '--import',
        pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
        resolve('src/cli/index.ts'),
        ...args,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          METAENGINEER_HOME: f.home,
          ...env,
        },
      },
    );
  const queued = await cli(
    [
      'agent',
      'spawn',
      '--role',
      'child',
      '--harness',
      'fake',
      '--template',
      TEMPLATE,
      '--node',
      'build',
      '--items',
      'b',
    ],
    { MG_CAPABILITY: o.token, MG_SERVER: app.origin, MG_PRODUCT: dir },
  );
  expect(queued.stdout).toMatch(
    /queued child ag_[0-9a-f]+ .*sub-graph task-child-/,
  );
  await expect(
    cli(['agent', 'spawn', '--role', 'child', '--harness', 'fake'], {
      MG_CAPABILITY: o.token,
      MG_SERVER: app.origin,
      MG_PRODUCT: dir,
    }),
  ).rejects.toMatchObject({ stderr: expect.stringMatching(/--template/) });
  const listed = await cli(['graph', 'children', 'task'], {});
  const lines = listed.stdout.trim().split('\n');
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(
    new RegExp(
      `^${sub}\\tbuild\\trunning\\t2/3\\t${spawned.body.id} \\(queued\\)\\t${TEMPLATE}\\ta$`,
    ),
  );
});

it('inherits autonomy: a child launches only while the run graph autonomy is on, then rolls up', async () => {
  app = await createApp({
    home: f.home,
    port: 0,
    hierarchy: { intervalMs: 3_600_000, debounceMs: 100, idleMs: 3_600_000 },
  });
  const until = async (check: () => boolean, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await app!.hierarchy.tick();
      await app!.hierarchy.idle();
      await sleep(25);
    }
  };
  const steps = ['a', 'b']
    .flatMap((i) => ['implement', 'review', 'verify'].map((s) => `${i}-${s}`))
    .map((n) => `FAKE_ORCH 1 mark ${n} done`);
  const childBrief = [...steps, 'FAKE_ORCH 1 report done'].join('\\n');
  const o = orchestrator(8000);
  ledger.write((db) =>
    db
      .prepare('UPDATE agents SET brief = ? WHERE id = ?')
      .run(
        [
          `FAKE_ORCH 1 spawn-child fake ${TEMPLATE} build a,b budget=3000 ${childBrief}`,
          'FAKE_ORCH * finish-when-children-done',
        ].join('\n'),
        o.row.id,
      ),
  );
  // Autonomy off in the parent: nothing launches, so no child either.
  await app.hierarchy.tick();
  expect(getAgent(ledger.db, o.row.id)!.status).toBe('queued');
  turnOn(dir, 'task');
  const childRow = () =>
    ledger.db.prepare("SELECT * FROM agents WHERE role = 'child'").get() as
      { id: string; status: string; budget: number } | undefined;
  await until(() => childRow() !== undefined);
  expect(childRow()!.budget).toBe(3000);
  // Parent autonomy off again: the queued child is not launched.
  const { turnOff } = await import('../src/core/autonomy.js');
  turnOff(dir, 'task', 'pause', 'ui');
  for (let i = 0; i < 3; i++) {
    await app.hierarchy.tick();
    await app.hierarchy.idle();
  }
  expect(childRow()!.status).toBe('queued');
  turnOn(dir, 'task');
  await until(() => getAgent(ledger.db, o.row.id)!.status === 'done');
  expect(childRow()!.status).toBe('done');
  await until(() => readGraph(dir, 'task').nodes.build.status === 'done');
  const sub = childGraphId('task', childRow()!.id);
  expect(readGraph(dir, 'task').nodes.build).toMatchObject({
    status: 'done',
    links: [sub],
    evidence: [
      expect.objectContaining({ link: `graphs/${sub}.mmd`, ok: true }),
    ],
  });
});

it('refuses autonomy on a child sub-graph and launching a child without one', async () => {
  const o = orchestrator(8000);
  const { graph } = child(o, ['a']);
  const { turnOff } = await import('../src/core/autonomy.js');
  expect(() => turnOn(dir, graph)).toThrow(
    `${graph} is a child sub-graph; it inherits autonomy from its run graph task`,
  );
  expect(() => turnOff(dir, graph, 'stop', 'ui')).toThrow(
    /inherits autonomy from its run graph task/,
  );
  expect(readGraph(dir, graph).autonomy).toBeUndefined();
  // Core spawn refuses a child without a template.
  expect(() =>
    spawnAgent(
      ledger,
      o.capability,
      { role: 'child', harness: 'fake' },
      getHarness,
    ),
  ).toThrow(SpawnError);
  // A child row written past the spawn path is refused at launch.
  ledger.write((db) =>
    db
      .prepare(
        `INSERT INTO agents (id, run, parent_id, role, harness, status, started_at, origin, tokens)
         VALUES ('ag_000000000bad', 'r1', ?, 'child', 'fake', 'queued', ?, 'spawn', 0)`,
      )
      .run(o.row.id, new Date().toISOString()),
  );
  app = await createApp({
    home: f.home,
    port: 0,
    hierarchy: { intervalMs: 3_600_000 },
  });
  turnOn(dir, 'task');
  for (let i = 0; i < 20; i++) {
    await app.hierarchy.tick();
    await app.hierarchy.idle();
    if (getAgent(ledger.db, 'ag_000000000bad')!.status === 'failed') break;
    await sleep(25);
  }
  expect(getAgent(ledger.db, 'ag_000000000bad')).toMatchObject({
    status: 'failed',
    note: 'child has no template sub-graph',
    turns: 0,
  });
});
