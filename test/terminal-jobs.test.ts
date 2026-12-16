import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import { createGraph } from '../src/core/graphs.js';
import {
  descendantGroups,
  parseProcesses,
  terminals,
} from '../src/server/terminal.js';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let cleanup = () => {};
afterEach(() => cleanup());

it('finds every process group below a shell', () => {
  const rows = parseProcesses(
    ' 10 1 10\n 11 10 10\n 12 10 12\n 13 12 12\n 20 1 20\n bad\n',
  );
  expect([...descendantGroups(rows, 10)].sort()).toEqual([10, 12]);
});

it('a background job in its own group, surviving its shell, blocks delete until it is stopped', async () => {
  const f = fixture();
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const registry = terminals(f.home);
  const marker = `sleep 59.${(process.pid % 900) + 100}`;
  cleanup = () => {
    registry.close();
    process.env.SHELL = shell;
    try {
      execFileSync('pkill', ['-f', marker]);
    } catch {
      // Nothing left.
    }
    f.cleanup();
  };
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(join(f.home, 'demo'), 'work', { title: 'Work' });
  const session = registry.create('demo', { graphId: 'work', title: 'Jobs' });
  await wait(500);
  const alive = () => {
    try {
      execFileSync('pgrep', ['-f', marker]);
      return true;
    } catch {
      return false;
    }
  };
  // An interactive shell gives the job its own process group.
  const ws = { readyState: 1, send() {} };
  const active = registry.attach('demo', session.id, ws as never);
  registry.input(active, `set -m; trap "" HUP; ${marker} & sleep 3; exit\r`);
  await wait(4500);
  expect(alive()).toBe(true);
  expect(() => registry.deleteSession('demo', session.id)).toThrow(
    /still shutting down/,
  );
  await wait(3500);
  expect(alive()).toBe(false);
  expect(registry.deleteSession('demo', session.id)).toEqual({
    deleted: [session.id],
  });
}, 20_000);

it('Close leaves the shell no chance to start a new job from a HUP trap', async () => {
  const f = fixture();
  const shell = process.env.SHELL;
  process.env.SHELL = '/bin/sh';
  const registry = terminals(f.home);
  const marker = `sleep 58.${(process.pid % 900) + 100}`;
  cleanup = () => {
    registry.close();
    process.env.SHELL = shell;
    try {
      execFileSync('pkill', ['-f', marker]);
    } catch {
      // Nothing left.
    }
    f.cleanup();
  };
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(join(f.home, 'demo'), 'work', { title: 'Work' });
  const session = registry.create('demo', { graphId: 'work', title: 'Trap' });
  await wait(500);
  const ws = { readyState: 1, send() {} };
  const active = registry.attach('demo', session.id, ws as never);
  registry.input(active, `set -m; trap 'trap "" HUP; ${marker} & exit' HUP\r`);
  await wait(500);
  registry.closeSession('demo', session.id);
  await wait(4000);
  let alive = true;
  try {
    execFileSync('pgrep', ['-f', marker]);
  } catch {
    alive = false;
  }
  expect(alive).toBe(false);
  expect(registry.deleteSession('demo', session.id)).toEqual({
    deleted: [session.id],
  });
}, 20_000);
