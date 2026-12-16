import { afterEach, beforeEach, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import {
  addEvidence,
  appendEvent,
  createGraph,
  decideGate,
  markNode,
  openGate,
  readGraph,
  setGraphArchived,
  setNode,
  writeGraph,
} from '../src/core/graphs.js';
import {
  budgetUsage,
  checkAll,
  checkAutonomy,
  crossed,
  defaultBudget,
  readAutonomy,
  turnOff,
  turnOn,
} from '../src/core/autonomy.js';
import { sessionTracks } from '../src/web/graph/parse.js';
import type { AutonomyUsed, GraphMeta } from '../src/core/types.js';

let f: ReturnType<typeof fixture>, dir: string;
const zeros: AutonomyUsed = {
  minutes: 0,
  tokens: 0,
  tokensUnknownRuns: 0,
  workers: 0,
};
beforeEach(() => {
  f = fixture();
  dir = join(f.home, 'demo');
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> gate{Ship?}');
});
afterEach(() => f.cleanup());
function edit(apply: (meta: GraphMeta) => void, id = 'work') {
  const path = join(dir, `graphs/${id}.json`);
  const meta = JSON.parse(readFileSync(path, 'utf8')) as GraphMeta;
  apply(meta);
  writeFileSync(path, JSON.stringify(meta));
}
it('defaults to off without persisting and preserves autonomy through node and archive writes', () => {
  expect(readAutonomy(dir, 'work')).toEqual({
    on: false,
    budget: defaultBudget,
    used: zeros,
    stoppedReason: null,
  });
  expect(readGraph(dir, 'work').autonomy).toBeUndefined();
  const on = turnOn(dir, 'work', { parallel: 2 });
  markNode(dir, 'work', 'a', 'running');
  setNode(dir, 'work', 'a', { agent: 'codex' });
  addEvidence(dir, 'work', 'a', 'Checked');
  setGraphArchived(dir, 'work', true);
  expect(readGraph(dir, 'work').autonomy).toEqual(on);
  expect(() => turnOn(dir, 'work')).toThrow('archived');
});
it('updates budgets while on without resetting use, and resets a new period', () => {
  const on = turnOn(dir, 'work');
  edit((g) => {
    g.autonomy!.used = { ...zeros, minutes: 9, workers: 2 };
  });
  const changed = turnOn(dir, 'work', { tokens: 100 });
  expect(changed.since).toBe(on.since);
  expect(changed.used.minutes).toBe(9);
  expect(changed.budget).toEqual({ ...defaultBudget, tokens: 100 });
  expect(checkAutonomy(dir, 'work')).toBeNull();
  turnOff(dir, 'work', 'Done', 'mg');
  const path = join(dir, 'graphs/work.json');
  const saved = readFileSync(path, 'utf8');
  turnOff(dir, 'work', 'Again', 'mg');
  expect(readFileSync(path, 'utf8')).toBe(saved);
  expect(readGraph(dir, 'work').events).toHaveLength(3);
  expect(turnOn(dir, 'work').used).toEqual(zeros);
});
it('rejects invalid budgets and reasons without writing', () => {
  for (const budget of [
    { parallel: 0 },
    { workerMinutes: -1 },
    { runMinutes: 1.5 },
    { tokens: Infinity },
    { parallel: 101 },
    { tokens: 100_000_000_001 },
    { extra: 1 },
    null,
    [],
  ]) {
    expect(() => turnOn(dir, 'work', budget as never)).toThrow('Budget');
  }
  turnOn(dir, 'work');
  for (const reason of ['', ' ', 'two\nlines', undefined])
    expect(() => turnOff(dir, 'work', reason as string, 'mg')).toThrow(
      'Reason',
    );
  expect(readGraph(dir, 'work').events).toHaveLength(1);
});
it('refuses structural writes until autonomy is off', () => {
  turnOn(dir, 'work');
  expect(() => writeGraph(dir, 'work', 'flowchart LR\nb')).toThrow(
    'Autonomy is on',
  );
  expect(readGraph(dir, 'work').nodes.a).toBeDefined();
  turnOff(dir, 'work', 'Replan', 'ui');
  expect(writeGraph(dir, 'work', 'flowchart LR\nb').nodes.b).toBeDefined();
});
it('writes graph-wide events without changing node history or session markers', () => {
  appendEvent(dir, 'work', {
    ts: '1',
    node: 'a',
    type: 'mark',
    session: 'one',
    by: 'mg',
  });
  const before = readGraph(dir, 'work').events;
  turnOn(dir, 'work');
  appendEvent(dir, 'work', {
    ts: '2',
    type: 'mark',
    session: 'one',
    by: 'supervisor',
  });
  const after = readGraph(dir, 'work').events;
  expect(after.filter((e) => e.node === 'a')).toEqual(before);
  expect(sessionTracks(after)).toEqual(sessionTracks(before));
  expect(after.slice(1).every((e) => !Object.hasOwn(e, 'node'))).toBe(true);
});
it('detects repeated hand edits to on, and does nothing while off or legitimately enabled', () => {
  expect(checkAutonomy(dir, 'work')).toBeNull();
  const state = readAutonomy(dir, 'work');
  for (let attempt = 0; attempt < 2; attempt++) {
    edit((g) => {
      g.autonomy = { ...state, on: true };
    });
    expect(checkAutonomy(dir, 'work')).toMatch(/^Unexpected change/);
    expect(readAutonomy(dir, 'work').on).toBe(false);
    expect(readGraph(dir, 'work').events.slice(-2)).toMatchObject([
      { type: 'autonomy', on: false, by: 'supervisor' },
      { type: 'stop', by: 'supervisor' },
    ]);
    expect(checkAutonomy(dir, 'work')).toBeNull();
  }
  turnOn(dir, 'work');
  const before = readGraph(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
  expect(readGraph(dir, 'work')).toEqual(before);
});
it('requires the last autonomy event to be a UI on event', () => {
  turnOn(dir, 'work');
  appendEvent(dir, 'work', { ts: 'now', type: 'autonomy', on: true, by: 'mg' });
  expect(checkAutonomy(dir, 'work')).toMatch(/^Unexpected change/);
});
it('requires a decision event after the latest gate open', () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate');
  decideGate(dir, 'work', 'gate', 'approved');
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
  const decision = readGraph(dir, 'work').nodes.gate.decision;
  openGate(dir, 'work', 'gate');
  edit((g) => {
    g.nodes.gate.decision = decision;
  });
  expect(checkAutonomy(dir, 'work')).toMatch(/Unexpected change:.*gate/);
});
it('catches a stored decision edited away from its decision event', () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate');
  decideGate(dir, 'work', 'gate', 'rejected', 'not yet');
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
  edit((g) => {
    g.nodes.gate.decision = { ...g.nodes.gate.decision!, decision: 'approved' };
  });
  expect(checkAutonomy(dir, 'work')).toMatch(/Unexpected change:.*gate/);
});
it('catches a status or owner edited by hand on a decided gate', () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate');
  decideGate(dir, 'work', 'gate', 'rejected');
  turnOn(dir, 'work');
  edit((g) => {
    g.nodes.gate.status = 'done';
  });
  expect(checkAutonomy(dir, 'work')).toMatch(/Unexpected change:.*gate/);
  edit((g) => {
    g.nodes.gate.status = 'failed';
  });
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
  edit((g) => {
    g.nodes.gate.owner = 'agent';
    g.nodes.gate.decision = { ...g.nodes.gate.decision!, decision: 'approved' };
  });
  expect(checkAutonomy(dir, 'work')).toMatch(/Unexpected change:.*gate/);
});
it('catches an owner-only edit and refuses owner changes while on', () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate');
  decideGate(dir, 'work', 'gate', 'rejected');
  turnOn(dir, 'work');
  expect(() => setNode(dir, 'work', 'gate', { owner: 'agent' })).toThrow(
    /Autonomy is on/,
  );
  edit((g) => {
    g.nodes.gate.owner = 'agent';
  });
  expect(checkAutonomy(dir, 'work')).toMatch(/Unexpected change:.*owner/);
});
it('accepts an owner change made with mg node set before autonomy', () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate');
  decideGate(dir, 'work', 'gate', 'approved');
  setNode(dir, 'work', 'gate', { owner: 'agent' });
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
});
it('catches an owner edit after an unrelated node set, and a removed decision', () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate');
  decideGate(dir, 'work', 'gate', 'rejected');
  setNode(dir, 'work', 'gate', { description: 'Only text' });
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
  edit((g) => {
    g.nodes.gate.owner = 'agent';
  });
  expect(checkAutonomy(dir, 'work')).toMatch(/Unexpected change:.*owner/);
  edit((g) => {
    g.nodes.gate.owner = 'human';
  });
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
});
it('catches a decision removed by hand', () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  openGate(dir, 'work', 'gate');
  decideGate(dir, 'work', 'gate', 'approved');
  setNode(dir, 'work', 'gate', { description: 'Later change' });
  turnOn(dir, 'work');
  expect(checkAutonomy(dir, 'work')).toBeNull();
  edit((g) => {
    delete g.nodes.gate.decision;
  });
  expect(checkAutonomy(dir, 'work')).toMatch(/Unexpected change:.*removed/);
});
it('catches manual changes from CLI show while the app is closed', () => {
  edit((g) => {
    g.autonomy = { ...readAutonomy(dir, 'work'), on: true };
  });
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      resolve('node_modules/tsx/dist/loader.mjs'),
      resolve('src/cli/index.ts'),
      'autonomy',
      'show',
      '--json',
      '--graph',
      'work',
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    on: false,
    stoppedReason: expect.stringMatching(/^Unexpected change/),
  });
});
it('continues checking other graphs and products after a corrupt file', () => {
  writeFileSync(join(dir, 'graphs/work.json'), '{');
  createGraph(dir, 'next', { title: 'Next' });
  const state = readAutonomy(dir, 'next');
  edit((g) => {
    g.autonomy = { ...state, on: true };
  }, 'next');
  createProduct(f.home, {
    id: 'broken',
    name: 'Broken',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  writeFileSync(join(f.home, 'broken/product.json'), '{');
  expect(() => checkAll(f.home)).not.toThrow();
  expect(readAutonomy(dir, 'next').on).toBe(false);
});
it('computes time and token fractions and all newly crossed thresholds', () => {
  const used = {
    ...zeros,
    minutes: 60,
    tokens: 1_600_000,
    workers: 999,
    tokensUnknownRuns: 999,
  };
  expect(budgetUsage(used, defaultBudget)).toEqual({
    workerMinutes: { fraction: 0, exhausted: false },
    runMinutes: { fraction: 0.5, exhausted: false },
    tokens: { fraction: 0.8, exhausted: false },
  });
  expect(crossed(zeros, used, defaultBudget)).toEqual({
    workerMinutes: [],
    runMinutes: [50],
    tokens: [50, 80],
  });
  const end = { ...used, minutes: 120, tokens: 2_000_000 };
  expect(crossed(used, end, defaultBudget)).toEqual({
    workerMinutes: [],
    runMinutes: [80, 100],
    tokens: [100],
  });
  expect(crossed(end, end, defaultBudget)).toEqual({
    workerMinutes: [],
    runMinutes: [],
    tokens: [],
  });
  expect(budgetUsage(end, defaultBudget)).toEqual({
    workerMinutes: { fraction: 0, exhausted: false },
    runMinutes: { fraction: 1, exhausted: true },
    tokens: { fraction: 1, exhausted: true },
  });
  expect(
    budgetUsage(
      { ...zeros, tokensUnknownRuns: 1_000_000 } as AutonomyUsed,
      defaultBudget,
    ).tokens.exhausted,
  ).toBe(false);
  expect(
    budgetUsage({ ...zeros, workerMinutes: 30 }, defaultBudget).workerMinutes,
  ).toEqual({ fraction: 1, exhausted: true });
  expect(
    crossed(zeros, { ...zeros, workerMinutes: 30 }, defaultBudget)
      .workerMinutes,
  ).toEqual([50, 80, 100]);
});

it('still repairs hand-edited Mermaid while autonomy is off', () => {
  writeFileSync(join(dir, 'graphs/work.mmd'), 'broken syntax');
  expect(
    writeGraph(dir, 'work', 'flowchart LR\nfixed').nodes.fixed,
  ).toBeDefined();
});
