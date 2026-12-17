import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './helpers.js';
import { installExample } from '../src/core/examples.js';
import { readGraph, setNode } from '../src/core/graphs.js';
import { turnOn, turnOff } from '../src/core/autonomy.js';
import { writeJson } from '../src/core/files.js';
import { withGraphLock } from '../src/core/lock.js';
import { collectSwarm, startSwarm } from '../src/core/swarm.js';
import {
  listWork,
  readWork,
  workPath,
  stopAll,
  applyExit,
} from '../src/core/work.js';
import * as work from '../src/core/work.js';
import * as worktrees from '../src/core/worktrees.js';
import { getHarness } from '../src/core/harnesses/index.js';
import { createLauncher } from '../src/server/launcher.js';
let f: ReturnType<typeof fixture>, dir: string;
let launcher: ReturnType<typeof createLauncher>;
async function poll(check: () => boolean | Promise<boolean>, ms = 30000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Swarm deadline exceeded');
}
function snapshot(path: string): string {
  const h = createHash('sha256');
  function walk(p: string) {
    h.update(p);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) h.update(readlinkSync(p));
    else if (st.isDirectory())
      for (const n of readdirSync(p).sort()) walk(join(p, n));
    else h.update(readFileSync(p));
  }
  walk(path);
  return h.digest('hex');
}
beforeEach(() => {
  f = fixture();
  installExample(f.home, 'swarm-demo');
  dir = join(f.home, 'swarm-demo');
  launcher = createLauncher(f.home, { graceMs: 100 });
});
afterEach(async () => {
  launcher.stop();
  // Reuse the production identity checks rather than inventing a signalling path.
  stopAll(dir, 'swarm-demo');
  await poll(async () => {
    await launcher.tick();
    return listWork(dir, 'swarm-demo').every(
      (r) => !['queued', 'running'].includes(r.result),
    );
  }, 8000).catch(() => {});
  vi.restoreAllMocks();
  if (!listWork(dir, 'swarm-demo').some((r) => r.result === 'running'))
    f.cleanup();
});
it.each([
  [1, 3],
  [3, 1],
])(
  'rechecks node max %s and graph parallel %s before checkout (3)',
  async (max, parallel) => {
    setNode(dir, 'swarm-demo', 'work-items', {
      swarm: { items: 'file:swarm-items.json', harnesses: ['fake'], max },
    });
    const rows = startSwarm(dir, 'swarm-demo', 'work-items').created;
    turnOn(dir, 'swarm-demo', { parallel });
    withGraphLock(dir, 'swarm-demo', () =>
      writeJson(workPath(dir, 'swarm-demo', rows[0].id), {
        ...rows[0],
        result: 'running',
        startedAt: new Date().toISOString(),
      }),
    );
    vi.spyOn(work, 'processSnapshot').mockResolvedValue(null);
    await launcher.tick();
    const queued = rows.slice(1).map((r) => readWork(dir, 'swarm-demo', r.id));
    expect(queued.every((r) => r.result === 'queued' && !r.worktree)).toBe(
      true,
    );
    expect(
      readGraph(dir, 'swarm-demo').events.filter((e) => e.result === 'running'),
    ).toEqual([]);
    // Synthetic running row has no process; terminate the test fixture under its lock.
    withGraphLock(dir, 'swarm-demo', () =>
      writeJson(workPath(dir, 'swarm-demo', rows[0].id), {
        ...rows[0],
        result: 'stopped',
      }),
    );
  },
);
it('[ps] runs five fake items under max two, preserves base/gate, and counts once across collect/restart (3, 4, 5, 6)', async () => {
  const repo = join(f.home, '_repos/swarm-demo-site');
  const head = () =>
    execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
  const base = head(),
    gate = readGraph(dir, 'swarm-demo').nodes.approve;
  writeJson(
    join(dir, 'swarm-items.json'),
    Array.from({ length: 5 }, (_, i) => ({
      id: `item-${i}`,
      title: `Item ${i}`,
      brief: `FAKE_WRITE item-${i}.html item ${i}\nFAKE_SLEEP 1`,
    })),
  );
  setNode(dir, 'swarm-demo', 'work-items', {
    swarm: { items: 'file:swarm-items.json', harnesses: ['fake'], max: 2 },
  });
  startSwarm(dir, 'swarm-demo', 'work-items');
  turnOn(dir, 'swarm-demo', { parallel: 3 });
  let peak = 0;
  launcher.start();
  await poll(() => {
    const rows = listWork(dir, 'swarm-demo');
    const running = rows.filter((r) => r.result === 'running').length;
    peak = Math.max(peak, running);
    expect(running).toBeLessThanOrEqual(2);
    expect(
      rows.filter((r) => r.result === 'failed').map((r) => r.reason),
    ).toEqual([]);
    return rows.every((r) => r.result === 'delivered');
  });
  launcher.stop();
  await launcher.tick();
  expect(peak).toBe(2);
  expect(head()).toBe(base);
  expect(readGraph(dir, 'swarm-demo').nodes.approve).toEqual(gate);
  turnOff(dir, 'swarm-demo', 'Test finished', 'mg');
  const before = snapshot(dir),
    graph = readGraph(dir, 'swarm-demo');
  expect(collectSwarm(dir, 'swarm-demo', 'work-items')).toHaveLength(5);
  collectSwarm(dir, 'swarm-demo', 'work-items');
  expect(snapshot(dir)).toBe(before);
  const row = listWork(dir, 'swarm-demo')[0];
  withGraphLock(dir, 'swarm-demo', () =>
    writeJson(workPath(dir, 'swarm-demo', row.id), {
      ...row,
      result: 'running',
      applied: undefined,
    }),
  );
  launcher = createLauncher(f.home, { graceMs: 100 });
  await launcher.tick();
  applyExit(dir, 'swarm-demo', row.id, getHarness('fake').parse);
  const after = readGraph(dir, 'swarm-demo');
  expect(after.nodes['work-items'].evidence).toEqual(
    graph.nodes['work-items'].evidence,
  );
  expect(after.nodes['work-items'].evidence).toHaveLength(5);
  expect(after.autonomy!.used).toEqual(graph.autonomy!.used);
  expect(after.autonomy!.used).toMatchObject({ workers: 5, tokens: 5000 });
  expect(after.events.filter((e) => e.type === 'work')).toEqual(
    graph.events.filter((e) => e.type === 'work'),
  );
}, 45000);

it('[ps] runs the offline demo through the real server, API and bin/mg with a deadline', async () => {
  const result = await new Promise<{ code: number | null; output: string }>(
    (done, reject) => {
      const child = spawn(process.execPath, ['scripts/demo-swarm.mjs'], {
        cwd: resolve('.'),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, OPENAI_API_KEY: '', ANTHROPIC_API_KEY: '' },
      });
      let output = '';
      child.stdout.on('data', (data) => {
        output += data;
      });
      child.stderr.on('data', (data) => {
        output += data;
      });
      const timer = setTimeout(() => child.kill('SIGTERM'), 150000);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        done({ code, output });
      });
    },
  );
  const home = /^METAENGINEER_HOME=(.+)$/m.exec(result.output)?.[1];
  try {
    expect(result.code, result.output).toBe(0);
    expect(result.output).toContain('3 delivered · 0 failed · tokens 3,000');
    expect(result.output).toContain('approve\twaiting_human\thuman');
    expect(result.output).toContain(
      'Stopped at the human gate. Nothing was merged.',
    );
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
  }
}, 160000);

it('[ps] runs fake workers when the home path goes through a symlink', async () => {
  // macOS /tmp is a symlink to /private/tmp; METAENGINEER_HOME often sits there.
  // The link is a parent of the home, so managed-storage checks below it pass.
  symlinkSync(f.root, join(f.root, 'alias'));
  const link = join(f.root, 'alias', 'home');
  const linkedDir = join(link, 'swarm-demo');
  writeJson(
    join(dir, 'swarm-items.json'),
    [0, 1].map((i) => ({
      id: `item-${i}`,
      title: `Item ${i}`,
      brief: `FAKE_WRITE item-${i}.html item ${i}`,
    })),
  );
  setNode(linkedDir, 'swarm-demo', 'work-items', {
    swarm: { items: 'file:swarm-items.json', harnesses: ['fake'], max: 2 },
  });
  startSwarm(linkedDir, 'swarm-demo', 'work-items');
  turnOn(linkedDir, 'swarm-demo', { parallel: 2 });
  launcher.stop();
  launcher = createLauncher(link, { graceMs: 100 });
  await poll(async () => {
    await launcher.tick();
    const rows = listWork(dir, 'swarm-demo');
    expect(
      rows.filter((r) => r.result === 'failed').map((r) => r.reason),
    ).toEqual([]);
    return rows.length === 2 && rows.every((r) => r.result === 'delivered');
  });
}, 45000);

it('fails a worker with the symlinked component instead of a bare shim exit', async () => {
  symlinkSync(f.root, join(f.root, 'alias'));
  const real = worktrees.planWorktree;
  vi.spyOn(worktrees, 'planWorktree').mockImplementation((...args) => {
    const planned = real(...args);
    return {
      ...planned,
      path: planned.path.replace(f.root, join(f.root, 'alias')),
    };
  });
  writeJson(join(dir, 'swarm-items.json'), [
    { id: 'item-0', title: 'Item 0', brief: 'FAKE_WRITE item-0.html item 0' },
  ]);
  setNode(dir, 'swarm-demo', 'work-items', {
    swarm: { items: 'file:swarm-items.json', harnesses: ['fake'], max: 1 },
  });
  startSwarm(dir, 'swarm-demo', 'work-items');
  turnOn(dir, 'swarm-demo', { parallel: 1 });
  await poll(async () => {
    await launcher.tick();
    return listWork(dir, 'swarm-demo')[0]?.result === 'failed';
  });
  const [row] = listWork(dir, 'swarm-demo');
  expect(row.reason).toBe(
    `Worker path goes through a symlink: ${join(f.root, 'alias')}`,
  );
  expect(row.shim).toBeUndefined();
  expect(row.checkout).toBeUndefined();
  expect(existsSync(row.worktree!.path)).toBe(false);
  expect(existsSync(workPath(dir, 'swarm-demo', row.id, 'launch.json'))).toBe(
    false,
  );
}, 45000);
