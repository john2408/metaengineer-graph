import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { join, resolve } from 'node:path';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  statSync,
} from 'node:fs';
import { spawn, execFile, ChildProcess } from 'node:child_process';
import * as childProcesses from 'node:child_process';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import {
  createGraph,
  markNode,
  openGate,
  setNode,
  decideGate,
  readGraph,
  writeGraph,
  save,
} from '../src/core/graphs.js';
import { turnOn, turnOff, checkAll } from '../src/core/autonomy.js';
import * as files from '../src/core/files.js';
import * as work from '../src/core/work.js';
import * as worktrees from '../src/core/worktrees.js';
import { writeJson } from '../src/core/files.js';
import { listWork, readWork, reserveWork, workPath } from '../src/core/work.js';
import { createLauncher } from '../src/server/launcher.js';
import {
  checkWork,
  supervise,
  applyAction,
  executeSignalPlan,
  recordSignalResult,
  type SignalPlan,
  type ExitState,
} from '../src/core/supervise.js';
import {
  processSnapshot,
  processStartTime,
  processRunning,
  type WorkPid,
  type WorkExit,
  type ProcessSnapshot,
} from '../src/core/work.js';
import type { WorkRow } from '../src/core/types.js';
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
}));
let f: ReturnType<typeof fixture>, dir: string;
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
const children: ChildProcess[] = [];
const workerPidPaths: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const path of workerPidPaths.splice(0)) {
    if (!existsSync(path)) continue;
    const pid = JSON.parse(readFileSync(path, 'utf8')) as WorkPid;
    for (const pgid of [
      pid.holder?.pgid,
      ...(pid.escapedGroups ?? []).map((g) => g.pgid),
    ]) {
      if (pgid)
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch {
          /* gone */
        }
    }
  }
  const escapedPid = join(f.root, 'escaped-child');
  if (existsSync(escapedPid)) {
    try {
      process.kill(-Number(readFileSync(escapedPid, 'utf8')), 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  for (const child of children.splice(0)) {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      /* already gone */
    }
    child.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null)
      await new Promise<void>((done) => child.once('exit', () => done()));
  }
  f.cleanup();
});
function running(patch: Partial<WorkRow> = {}) {
  const row = reserveWork(dir, 'work', {
    node: 'a',
    item: patch.item ?? 'item',
    round: 1,
    kind: 'implement',
    harness: 'fake',
    brief: 'FAKE_WRITE a.txt hello',
  });
  Object.assign(
    row,
    {
      result: 'running',
      startedAt: new Date(Date.now() - 180_000).toISOString(),
    },
    patch,
  );
  writeJson(workPath(dir, 'work', row.id), row);
  return row;
}
it('C/D: reconciles a lost startup once, with one retry, evidence marker, event and usage', async () => {
  turnOn(dir, 'work');
  const row = running();
  await checkWork(dir, 'work', { snapshot: new Map() });
  await checkWork(dir, 'work', { snapshot: new Map() });
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'stopped',
    reason: 'exited',
  });
  expect(
    listWork(dir, 'work').filter((r) => r.retryOf === row.id),
  ).toHaveLength(1);
  const graph = readGraph(dir, 'work');
  expect(graph.nodes.a.evidence?.filter((e) => e.work === row.id)).toHaveLength(
    1,
  );
  expect(
    graph.events.filter((e) => e.work === row.id && e.result === 'stopped'),
  ).toHaveLength(1);
  expect(graph.autonomy?.used).toMatchObject({
    workers: 1,
    tokensUnknownRuns: 1,
  });
});
it('unknown ps leaves running rows untouched', async () => {
  const row = running();
  await checkWork(dir, 'work', { snapshot: null });
  expect(readWork(dir, 'work', row.id)).toEqual(row);
});
it.each(['missing', 'valid'] as const)(
  'running holder death cannot apply a %s exit while group members survive',
  async (exit) => {
    turnOn(dir, 'work');
    const row = running({ startedAt: new Date().toISOString() });
    pidFile(row, { holder: { ...identity(102), pgid: 102 } });
    if (exit === 'valid') exitFile(row);
    const members = new Map([[103, { ...identity(103), pgid: 102 }]]);
    const signals = vi.spyOn(process, 'kill');
    for (let i = 0; i < 2; i++)
      await checkWork(dir, 'work', { snapshot: members });
    expect(readWork(dir, 'work', row.id)).toEqual(row);
    expect(signals).not.toHaveBeenCalled();
    expect(
      events().filter(
        (e) =>
          e.work === row.id && e.note === 'process group still has members',
      ),
    ).toHaveLength(1);
    expect(readGraph(dir, 'work').nodes.a.evidence ?? []).toHaveLength(0);
    for (let i = 0; i < 2; i++)
      await checkWork(dir, 'work', { snapshot: new Map() });
    expect(readWork(dir, 'work', row.id).result).toBe(
      exit === 'valid' ? 'delivered' : 'stopped',
    );
    assertOnce(row.id);
  },
);
const identity = (pid: number) => ({
  pid,
  startTime: 'Wed Dec 16 10:00:00 2026',
});
function pidFile(row: WorkRow, patch: Partial<WorkPid> = {}) {
  const pid: WorkPid = {
    launchToken: row.launchToken,
    shim: identity(101),
    holder: null,
    harness: null,
    ...patch,
  };
  writeJson(workPath(dir, 'work', row.id, 'pid'), pid);
  return pid;
}
function snapshot(...pids: number[]): ProcessSnapshot {
  return new Map(pids.map((pid) => [pid, { ...identity(pid), pgid: pid }]));
}
function exitFile(row: WorkRow, patch: Partial<WorkExit> = {}) {
  const exit: WorkExit = {
    launchToken: row.launchToken,
    code: 0,
    signal: null,
    reason: 'done',
    commit: 'a'.repeat(40),
    finishedAt: new Date().toISOString(),
    ...patch,
  };
  writeJson(workPath(dir, 'work', row.id, 'exit.json'), exit);
  return exit;
}
function events() {
  const path = join(dir, 'graphs/work.events.jsonl');
  return existsSync(path)
    ? readFileSync(path, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : [];
}
function assertOnce(id: string) {
  const g = readGraph(dir, 'work');
  expect(g.nodes.a.evidence?.filter((e) => e.work === id)).toHaveLength(1);
  expect(
    events().filter(
      (e) =>
        e.work === id && ['delivered', 'failed', 'stopped'].includes(e.result),
    ),
  ).toHaveLength(1);
  expect(g.autonomy?.used).toMatchObject({ workers: 1, tokensUnknownRuns: 1 });
}
it('A: waits for the recorded shim even with a valid exit; then applies the exit exactly once', async () => {
  turnOn(dir, 'work');
  const row = running();
  pidFile(row);
  exitFile(row);
  await checkWork(dir, 'work', { snapshot: snapshot(101) });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  await checkWork(dir, 'work', { snapshot: snapshot() });
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'delivered',
    commit: 'a'.repeat(40),
  });
  assertOnce(row.id);
  expect(listWork(dir, 'work')).toHaveLength(1);
});
it.each(['bad JSON', 'bad reason', 'bad finishedAt', 'token mismatch'])(
  'B: %s waits for both shim and group, then stops with a specific reason',
  async (mode) => {
    const row = running();
    pidFile(row, { holder: { ...identity(102), pgid: 102 } });
    if (mode === 'bad JSON')
      writeFileSync(workPath(dir, 'work', row.id, 'exit.json'), '{');
    else
      exitFile(
        row,
        mode === 'bad reason'
          ? { reason: 'bad' as never }
          : mode === 'bad finishedAt'
            ? { finishedAt: 'yesterday' }
            : { launchToken: 'other' },
      );
    await checkWork(dir, 'work', { snapshot: snapshot(101, 102) });
    expect(readWork(dir, 'work', row.id).result).toBe('running');
    await checkWork(dir, 'work', { snapshot: snapshot() });
    expect(readWork(dir, 'work', row.id)).toMatchObject({
      result: 'stopped',
      reason:
        mode === 'token mismatch'
          ? 'exited (exit file token mismatch)'
          : 'exited (invalid exit file)',
    });
    expect(
      events().filter((e) => e.work === row.id && e.result === 'stopped'),
    ).toHaveLength(1);
  },
);
it.each(['retry', 'off', 'archived'])('C: no retry when %s', async (mode) => {
  turnOn(dir, 'work');
  const row = running(mode === 'retry' ? { retryOf: 'w-11111111' } : {});
  if (mode === 'off') turnOff(dir, 'work', 'test', 'mg');
  if (mode === 'archived') {
    const g = readGraph(dir, 'work');
    g.archivedAt = new Date().toISOString();
    save(dir, g);
  }
  await checkWork(dir, 'work', { snapshot: snapshot() });
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(listWork(dir, 'work')).toHaveLength(1);
  expect(readWork(dir, 'work', row.id).result).toBe(
    mode === 'retry' ? 'failed' : 'stopped',
  );
  assertOnce(row.id);
});
it.each(['retry row', 'evidence', 'terminal event', 'terminal row'])(
  'C: recovers a crash after %s without duplicate writes',
  async (stage) => {
    turnOn(dir, 'work');
    const row = running();
    let crashed = false;
    const original = files.writeJson;
    const spy = vi
      .spyOn(files, 'writeJson')
      .mockImplementation((path, value) => {
        original(path, value);
        const v = value as WorkRow & { nodes?: unknown };
        const hit =
          stage === 'retry row'
            ? v.retryOf === row.id
            : stage === 'evidence'
              ? path.endsWith('graphs/work.json') &&
                JSON.stringify(value).includes('usage unknown')
              : stage === 'terminal row' &&
                v.id === row.id &&
                v.result === 'stopped';
        if (hit && !crashed) {
          crashed = true;
          throw new Error('simulated crash');
        }
      });
    // Event append is a separate crash point, before the terminal row write.
    const rowWrite =
      stage === 'terminal event'
        ? vi.spyOn(files, 'writeJson').mockImplementation((path, value) => {
            if (
              path === workPath(dir, 'work', row.id) &&
              (value as WorkRow).result === 'stopped' &&
              !crashed
            ) {
              crashed = true;
              throw new Error('simulated crash');
            }
            original(path, value);
          })
        : undefined;
    await expect(
      checkWork(dir, 'work', { snapshot: snapshot() }),
    ).rejects.toThrow('simulated crash');
    rowWrite?.mockRestore();
    spy.mockRestore();
    await checkWork(dir, 'work', { snapshot: snapshot() });
    await checkWork(dir, 'work', { snapshot: snapshot() });
    expect(crashed).toBe(true);
    const retry = listWork(dir, 'work').filter((r) => r.retryOf === row.id);
    expect(retry).toHaveLength(1);
    expect(existsSync(workPath(dir, 'work', retry[0].id, 'brief.md'))).toBe(
      true,
    );
    expect(
      events().filter(
        (e) => e.work === retry[0].id && e.note === `retry of ${row.id}`,
      ),
    ).toHaveLength(1);
    assertOnce(row.id);
  },
);
it('D: missing pid file uses row.shim, and only identity-free startup uses the two minute window', async () => {
  const now = Date.now();
  const row = running({ startedAt: new Date(now).toISOString() });
  await checkWork(dir, 'work', { snapshot: snapshot(), now: now + 119_999 });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  row.shim = identity(101);
  writeJson(workPath(dir, 'work', row.id), row);
  await checkWork(dir, 'work', { snapshot: snapshot(101), now: now + 300_000 });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  await checkWork(dir, 'work', { snapshot: snapshot(), now: now + 300_000 });
  expect(readWork(dir, 'work', row.id).result).toBe('stopped');
});
it('D: an empty recorded start time stays unknown, even when its pid is absent', async () => {
  const row = running({ shim: { pid: 101, startTime: '' } });
  exitFile(row);
  const signals = vi.spyOn(process, 'kill');
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  expect(signals).not.toHaveBeenCalled();
});
it.each(['running', 'delivered'] as const)(
  'E: %s orphan group escalates only with a verified leader; terminal rows never change',
  async (result) => {
    const row = running({ result });
    pidFile(row, { holder: { ...identity(102), pgid: 102 } });
    stubPsRows('102 1 102 S Wed Dec 16 10:00:00 2026');
    const before = readFileSync(workPath(dir, 'work', row.id), 'utf8');
    const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
    const escalations = new Map<string, number>();
    const now = Date.now();
    await checkWork(dir, 'work', {
      snapshot: snapshot(102),
      now,
      graceMs: 10,
      escalations,
    });
    expect(signals).toHaveBeenLastCalledWith(-102, 'SIGTERM');
    // A restarted supervisor repeats TERM and grants a fresh grace period.
    escalations.clear();
    await checkWork(dir, 'work', {
      snapshot: snapshot(102),
      now: now + 11,
      graceMs: 10,
      escalations,
    });
    expect(signals).toHaveBeenLastCalledWith(-102, 'SIGTERM');
    await checkWork(dir, 'work', {
      snapshot: snapshot(102),
      now: now + 22,
      graceMs: 10,
      escalations,
    });
    expect(signals).toHaveBeenLastCalledWith(-102, 'SIGKILL');
    expect(readFileSync(workPath(dir, 'work', row.id), 'utf8')).toBe(before);
    await checkWork(dir, 'work', { snapshot: snapshot(), now: now + 23 });
    if (result === 'running')
      expect(readWork(dir, 'work', row.id).result).toBe('stopped');
    else {
      expect(readFileSync(workPath(dir, 'work', row.id), 'utf8')).toBe(before);
      expect(
        events().filter(
          (e) => e.note === 'terminal row has a live holder group',
        ),
      ).toHaveLength(1);
    }
  },
);
it('E: never signals a reused, unknown, or non-leader holder', async () => {
  const row = running();
  const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
  for (const holder of [
    { ...identity(102), pgid: 102, startTime: 'other' },
    { ...identity(102), pgid: 102, startTime: '' },
    { ...identity(102), pgid: 103 },
  ]) {
    writeJson(workPath(dir, 'work', row.id), row);
    pidFile(row, { holder });
    await checkWork(dir, 'work', { snapshot: snapshot(102) });
  }
  expect(signals).not.toHaveBeenCalled();
});
it('E: a matching holder identity that changed groups stays running and is never signalled', async () => {
  const row = running();
  pidFile(row, { holder: { ...identity(102), pgid: 102 } });
  const signals = vi.spyOn(process, 'kill');
  await checkWork(dir, 'work', {
    snapshot: new Map([[102, { ...identity(102), pgid: 103 }]]),
  });
  expect(readWork(dir, 'work', row.id)).toEqual(row);
  expect(signals).not.toHaveBeenCalled();
});
it('F: clears dead checkout and finalizes queued stop before launcher fetch', async () => {
  const row = running({
    result: 'queued',
    stopRequested: true,
    checkout: { ...identity(102), pgid: 102 },
  });
  const fetch = vi
    .spyOn(worktrees, 'refreshRemote')
    .mockRejectedValue(new Error('network unavailable'));
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(snapshot());
  await createLauncher(f.home).tick();
  expect(fetch).not.toHaveBeenCalled();
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'stopped',
    reason: 'stopped before start',
  });
  expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
  expect(
    events().filter((e) => e.work === row.id && e.result === 'stopped'),
  ).toHaveLength(1);
});
it('F: empty checkout identity waits for both pid and pgid absence and reports once', async () => {
  const row = running({
    result: 'queued',
    checkout: { pid: 102, pgid: 102, startTime: '' },
  });
  const signals = vi.spyOn(process, 'kill');
  const members = new Map([[103, { ...identity(103), pgid: 102 }]]);
  await checkWork(dir, 'work', { snapshot: members });
  await checkWork(dir, 'work', { snapshot: members });
  expect(readWork(dir, 'work', row.id).checkout).toEqual(row.checkout);
  expect(
    events().filter((e) => e.note === 'process group still has members'),
  ).toHaveLength(1);
  expect(signals).not.toHaveBeenCalled();
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
});
it('G: flags silence once, clears on log activity, and never signals a stuck worker', async () => {
  const now = Date.now();
  const row = running({ startedAt: new Date(now - 600_001).toISOString() });
  pidFile(row);
  const signals = vi.spyOn(process, 'kill');
  await checkWork(dir, 'work', { snapshot: snapshot(101), now });
  await checkWork(dir, 'work', { snapshot: snapshot(101), now: now + 1 });
  expect(readWork(dir, 'work', row.id).stuckAt).toBeTruthy();
  expect(
    events().filter((e) => e.note === 'stuck: no output for 10 min'),
  ).toHaveLength(1);
  writeFileSync(workPath(dir, 'work', row.id, 'log'), 'output resumed');
  await checkWork(dir, 'work', { snapshot: snapshot(101), now: now + 2 });
  expect(readWork(dir, 'work', row.id).stuckAt).toBeUndefined();
  expect(signals).not.toHaveBeenCalled();
});
it.each(['runMinutes', 'tokens'] as const)(
  'H: %s exhaustion records thresholds once, disables autonomy and leaves running workers alone',
  async (key) => {
    turnOn(dir, 'work', { runMinutes: 10, tokens: 100 });
    const g = readGraph(dir, 'work');
    const now = Date.now();
    g.autonomy!.since = new Date(now - 600_000).toISOString();
    g.autonomy!.accountedAt = g.autonomy!.since;
    if (key === 'tokens') g.autonomy!.used.tokens = 100;
    save(dir, g);
    const row = running({
      createdAt: g.autonomy!.since,
      startedAt: new Date(now - 1000).toISOString(),
    });
    pidFile(row);
    const signals = vi.spyOn(process, 'kill');
    await checkWork(dir, 'work', {
      snapshot: snapshot(101),
      now: key === 'runMinutes' ? now : now - 1,
    });
    await checkWork(dir, 'work', { snapshot: snapshot(101), now });
    const after = readGraph(dir, 'work');
    expect(after.autonomy).toMatchObject({
      on: false,
      stoppedReason: `${key} budget exhausted`,
    });
    expect(
      after.events.filter((e) => e.type === 'budget' && e.budget?.[key]),
    ).toHaveLength(3);
    expect(after.events.filter((e) => e.type === 'stop')).toHaveLength(1);
    expect(
      after.events.filter((e) => e.type === 'autonomy' && e.on === false),
    ).toHaveLength(1);
    expect(readWork(dir, 'work', row.id).result).toBe('running');
    expect(signals).not.toHaveBeenCalled();
  },
);
it('H: accrues without work rows across passes, budget edits and a launcher restart', async () => {
  turnOn(dir, 'work');
  const start = Date.parse(readGraph(dir, 'work').autonomy!.since!);
  expect(existsSync(join(dir, 'work'))).toBe(false);
  await checkWork(dir, undefined, {
    snapshot: snapshot(),
    now: start + 60_000,
  });
  await checkWork(dir, undefined, {
    snapshot: snapshot(),
    now: start + 60_000,
  });
  expect(readGraph(dir, 'work').autonomy!.used.minutes).toBe(1);
  turnOn(dir, 'work', { tokens: 100 });
  vi.spyOn(Date, 'now').mockReturnValue(start + 180_000);
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(snapshot());
  await createLauncher(f.home).tick();
  await createLauncher(f.home).tick();
  expect(readGraph(dir, 'work').autonomy!).toMatchObject({
    used: { minutes: 3 },
    accountedAt: new Date(start + 180_000).toISOString(),
  });
});
it('H: an open human gate pauses accrual even with live rows, then a decision resumes it', async () => {
  setNode(dir, 'work', 'gate', { owner: 'human' });
  turnOn(dir, 'work');
  const start = Date.parse(readGraph(dir, 'work').autonomy!.since!);
  const row = running({ shim: identity(101) });
  await checkWork(dir, 'work', {
    snapshot: snapshot(101),
    now: start + 60_000,
  });
  openGate(dir, 'work', 'gate');
  await checkWork(dir, 'work', {
    snapshot: snapshot(101),
    now: start + 180_000,
  });
  await checkWork(dir, 'work', {
    snapshot: snapshot(101),
    now: start + 180_000,
  });
  expect(readGraph(dir, 'work').autonomy!).toMatchObject({
    on: true,
    used: { minutes: 1 },
    accountedAt: new Date(start + 180_000).toISOString(),
  });
  decideGate(dir, 'work', 'gate', 'approved');
  await checkWork(dir, 'work', {
    snapshot: snapshot(101),
    now: start + 240_000,
  });
  expect(readGraph(dir, 'work').autonomy!.used.minutes).toBe(2);
  expect(readWork(dir, 'work', row.id).result).toBe('running');
});
it.each(['before', 'after'] as const)(
  'H: a crash %s the usage save never separates minutes from the cursor',
  async (when) => {
    turnOn(dir, 'work');
    const start = Date.parse(readGraph(dir, 'work').autonomy!.since!);
    const original = files.writeJson;
    const spy = vi
      .spyOn(files, 'writeJson')
      .mockImplementation((path, value) => {
        if (path.endsWith('graphs/work.json')) {
          if (when === 'after') original(path, value);
          throw new Error('simulated crash');
        }
        original(path, value);
      });
    await expect(
      checkWork(dir, 'work', { snapshot: snapshot(), now: start + 60_000 }),
    ).rejects.toThrow('simulated crash');
    spy.mockRestore();
    await checkWork(dir, 'work', { snapshot: snapshot(), now: start + 60_000 });
    await checkWork(dir, 'work', {
      snapshot: snapshot(),
      now: start + 120_000,
    });
    expect(readGraph(dir, 'work').autonomy!).toMatchObject({
      used: { minutes: 2 },
      accountedAt: new Date(start + 120_000).toISOString(),
    });
  },
);
it('H: counts exit tokens and stops autonomy before launching anything else in the same pass', async () => {
  turnOn(dir, 'work', { tokens: 1 });
  const row = running();
  pidFile(row);
  exitFile(row);
  writeFileSync(
    workPath(dir, 'work', row.id, 'log'),
    JSON.stringify({
      type: 'result',
      result: 'done',
      usage: { input_tokens: 2, output_tokens: 1 },
    }),
  );
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(readGraph(dir, 'work').autonomy).toMatchObject({
    on: false,
    used: { tokens: 3, workers: 1, tokensUnknownRuns: 0 },
  });
});
it('I: reports duplicate once and launcher never fetches or starts the later row while the earlier is live', async () => {
  turnOn(dir, 'work');
  const first = running();
  pidFile(first);
  const later = {
    ...first,
    id: 'w-ffffffff',
    result: 'queued' as const,
    createdAt: new Date(Date.parse(first.createdAt) + 1).toISOString(),
  };
  writeJson(workPath(dir, 'work', later.id), later);
  const fetch = vi.spyOn(worktrees, 'refreshRemote');
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(snapshot(101));
  const launcher = createLauncher(f.home);
  await launcher.tick();
  await launcher.tick();
  expect(
    events().filter(
      (e) => e.work === later.id && e.note === `duplicate of ${first.id}`,
    ),
  ).toHaveLength(1);
  expect(readWork(dir, 'work', later.id).result).toBe('queued');
  expect(fetch).not.toHaveBeenCalled();
});
it('J: supervisor and checkAll tamper checks coexist without duplicate stops', async () => {
  markNode(dir, 'work', 'a', 'pending');
  turnOn(dir, 'work');
  const row = running({ shim: identity(101) });
  const g = readGraph(dir, 'work');
  g.nodes.a.status = 'done';
  save(dir, g);
  await checkWork(dir, 'work', { snapshot: snapshot(101) });
  checkAll(f.home);
  await checkWork(dir, 'work', { snapshot: snapshot(101) });
  checkAll(f.home);
  expect(readGraph(dir, 'work').autonomy).toMatchObject({
    on: false,
    stoppedReason: expect.stringContaining('Unexpected change'),
  });
  expect(events().filter((e) => e.type === 'stop')).toHaveLength(1);
  expect(readWork(dir, 'work', row.id).result).toBe('running');
});
it('stale pure actions are no-ops when a row changes before the graph lock is acquired', () => {
  const row = running();
  const actions = supervise(
    [row],
    new Map(),
    new Map(),
    Date.now(),
    snapshot(),
    readGraph(dir, 'work'),
  );
  row.shim = identity(101);
  writeJson(workPath(dir, 'work', row.id), row);
  const action = actions.find((a) => a.type === 'lost')!;
  expect(applyAction(dir, 'work', action, snapshot(), Date.now())).toBe(false);
  expect(readWork(dir, 'work', row.id).result).toBe('running');
});
it('never removes worktree, row, pid, log, exit or branch metadata', async () => {
  const path = join(f.root, 'worktree');
  mkdirSync(path);
  writeFileSync(join(path, 'keep'), 'important');
  const row = running({
    worktree: { repo: 'app', path, branch: 'swarm/keep', base: 'main' },
  });
  pidFile(row);
  exitFile(row, { launchToken: 'mismatch' });
  writeFileSync(workPath(dir, 'work', row.id, 'log'), 'keep log');
  const paths = [
    path,
    join(path, 'keep'),
    ...['json', 'pid', 'log', 'exit.json'].map((ext) =>
      workPath(dir, 'work', row.id, ext),
    ),
  ];
  await checkWork(dir, 'work', { snapshot: snapshot() });
  await checkWork(dir, 'work', { snapshot: snapshot() });
  for (const path of paths) expect(existsSync(path)).toBe(true);
  expect(readWork(dir, 'work', row.id).worktree).toEqual(row.worktree);
});
it('old products with no work directory do nothing', async () => {
  expect(await checkWork(dir)).toEqual([]);
  expect(existsSync(join(dir, 'work'))).toBe(false);
});
function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>(
    (done) => {
      const child = execFile(
        process.execPath,
        [
          '--import',
          resolve('node_modules/tsx/dist/loader.mjs'),
          resolve('src/cli/index.ts'),
          ...args,
          '--product',
          dir,
        ],
        { env: { ...process.env, MG_WORK: '', ...env }, timeout: 15_000 },
        (error, stdout, stderr) =>
          done({ stdout, stderr, code: error ? Number(error.code) || 1 : 0 }),
      );
      child.stdin?.end();
    },
  );
}
function fakePs() {
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'ps'),
    `#!${process.execPath}\nconsole.log(process.ppid+' 1 '+process.ppid+' S Wed Dec 16 10:00:00 2026');\n`,
  );
  chmodSync(join(bin, 'ps'), 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}
it('CLI: two concurrent work checks reconcile exactly once; graph filter, JSON, stuck list, and MG_WORK refusal', async () => {
  turnOn(dir, 'work');
  const row = running();
  const env = fakePs();
  const results = await Promise.all([
    cli(['work', 'check', '--json'], env),
    cli(['work', 'check', '--graph', 'work', '--json'], env),
  ]);
  for (const result of results) {
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(Array.isArray(JSON.parse(result.stdout))).toBe(true);
  }
  expect(
    listWork(dir, 'work').filter((r) => r.retryOf === row.id),
  ).toHaveLength(1);
  assertOnce(row.id);
  expect(
    (await cli(['work', 'check'], { ...env, MG_WORK: 'w-11111111' })).stderr,
  ).toContain('workers cannot run work check');
  const retry = listWork(dir, 'work').find((r) => r.retryOf === row.id)!;
  writeJson(workPath(dir, 'work', retry.id), {
    ...retry,
    stuckAt: new Date().toISOString(),
  });
  expect((await cli(['work', 'list', '--graph', 'work'])).stdout).toContain(
    '(stuck)',
  );
});
it('ps failure is distinguishable from a successful listing and cannot signal or finalize', async () => {
  const env = fakePs();
  vi.stubEnv('PATH', env.PATH);
  expect((await processSnapshot())?.has(process.pid)).toBe(true);
  writeFileSync(
    join(f.root, 'bin/ps'),
    `#!${process.execPath}\nprocess.exit(2);\n`,
  );
  expect(await processSnapshot()).toBeNull();
  const row = running();
  pidFile(row, { holder: { ...identity(102), pgid: 102 } });
  exitFile(row);
  const before = readFileSync(workPath(dir, 'work', row.id), 'utf8');
  const signals = vi.spyOn(process, 'kill');
  await checkWork(dir, 'work');
  expect(readFileSync(workPath(dir, 'work', row.id), 'utf8')).toBe(before);
  expect(signals).not.toHaveBeenCalled();
});
it.each(['exit 1', 'empty output', 'missing self', 'timeout', 'spawn error'])(
  'untrusted ps observation (%s) cannot prove death, finalize, or signal',
  async (failure) => {
    fakePs();
    // Only the fake: execvp would fall through to the real ps on a spawn error.
    vi.stubEnv('PATH', join(f.root, 'bin'));
    writeFileSync(
      join(f.root, 'bin/ps'),
      `#!${failure === 'spawn error' ? join(f.root, 'missing-interpreter') : process.execPath}
      ${failure === 'exit 1' ? 'process.exit(1);' : failure === 'timeout' ? 'setInterval(()=>{},1000);' : failure === 'missing self' ? "console.log('999999 1 999999 S Wed Dec 16 10:00:00 2026');" : ''}
      `,
    );
    const row = running({ stopRequested: true });
    pidFile(row, { holder: { ...identity(102), pgid: 102 } });
    exitFile(row);
    const checkout = running({
      item: 'checkout',
      result: 'queued',
      checkout: { ...identity(103), pgid: 103 },
    });
    const pidPath = workPath(dir, 'work', row.id, 'pid');
    const before = readFileSync(pidPath);
    const mtime = statSync(pidPath, { bigint: true }).mtimeNs;
    const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
    expect.soft(processRunning(identity(101))).toBeUndefined();
    expect.soft(work.processSnapshotSync()).toBeNull();
    const observed = await processSnapshot();
    expect.soft(observed).toBeNull();
    expect
      .soft(work.groupState({ ...identity(102), pgid: 102 }, observed))
      .toBe('unknown');
    expect.soft(work.signalProcess(identity(101), 'SIGTERM')).toBe(false);
    work.requestStop(dir, 'work', checkout.id);
    await checkWork(dir, 'work');
    expect.soft(readWork(dir, 'work', row.id).result).toBe('running');
    expect.soft(readWork(dir, 'work', checkout.id)).toMatchObject({
      result: 'queued',
      stopRequested: true,
      checkout: checkout.checkout,
    });
    expect.soft(readFileSync(pidPath)).toEqual(before);
    expect.soft(statSync(pidPath, { bigint: true }).mtimeNs).toBe(mtime);
    expect.soft(signals).not.toHaveBeenCalled();
  },
  15_000,
);

it.each(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K'])(
  'pure decision table %s has no effects',
  (label) => {
    const now = Date.now();
    const row = running();
    const graph = readGraph(dir, 'work');
    let snap = snapshot();
    const pids = new Map<string, WorkPid>();
    const exits = new Map<string, ExitState>();
    let type = 'lost';
    const rows = [row];
    if (label === 'A') {
      exits.set(row.id, { kind: 'valid', value: exitFile(row) });
      type = 'exit';
    }
    if (label === 'B') exits.set(row.id, { kind: 'invalid' });
    if (label === 'D' || label === 'K') {
      row.shim = identity(101);
      snap = snapshot(101);
      type = 'budget';
    }
    if (label === 'E') {
      pids.set(row.id, {
        launchToken: row.launchToken,
        shim: identity(101),
        holder: { ...identity(102), pgid: 102 },
        harness: null,
      });
      snap = snapshot(102);
      type = 'stop-group';
    }
    if (label === 'F') {
      row.result = 'queued';
      row.checkout = { ...identity(102), pgid: 102 };
      type = 'clear-checkout';
    }
    if (label === 'G') {
      row.shim = identity(101);
      row.startedAt = new Date(now - 600_001).toISOString();
      snap = snapshot(101);
      type = 'stuck';
    }
    if (label === 'H' || label === 'J') type = 'budget';
    if (label === 'I') {
      rows.push({
        ...row,
        id: 'w-ffffffff',
        createdAt: new Date(now + 1).toISOString(),
      });
      type = 'note';
    }
    const before = readFileSync(workPath(dir, 'work', row.id), 'utf8');
    expect(
      supervise(rows, pids, exits, now, snap, graph).map((a) => a.type),
    ).toContain(type);
    expect(readFileSync(workPath(dir, 'work', row.id), 'utf8')).toBe(before);
  },
);
async function poll(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw new Error('Timed out waiting for process/file');
}
async function standin(detached = true) {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    detached,
    stdio: 'ignore',
  });
  children.push(child);
  let startTime = '';
  await poll(() => {
    startTime = processStartTime(child.pid!) ?? '';
    return !!startTime;
  });
  return { child, identity: { pid: child.pid!, startTime } };
}
async function killChild(child: ChildProcess) {
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  child.kill('SIGKILL');
  await exited;
}
async function fakeHolder() {
  const marker = join(f.root, `ready-${children.length}.txt`);
  const child = spawn(
    process.execPath,
    [
      resolve('bin/mg-worker-holder'),
      JSON.stringify([
        process.execPath,
        resolve('bin/mg-fake-harness'),
        '--cwd',
        f.root,
        '--brief',
        `FAKE_IGNORE_TERM\nFAKE_WRITE ${marker.split('/').at(-1)} ready\nFAKE_SLEEP 60`,
      ]),
      '--wait-go',
    ],
    {
      cwd: f.root,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
    },
  );
  children.push(child);
  (child.stdio[3] as NodeJS.WritableStream).write('go\n');
  await poll(() => existsSync(marker));
  const startTime = processStartTime(child.pid!);
  expect(startTime).toBeTruthy();
  return {
    child,
    identity: { pid: child.pid!, pgid: child.pid!, startTime: startTime! },
  };
}
it('[ps] K: restart reconciles a real live and dead shim; repeat passes never touch the live process', async () => {
  const living = await standin(),
    dead = await standin();
  const first = running({ shim: living.identity });
  pidFile(first, { shim: living.identity });
  const second = running({ item: 'second', shim: dead.identity });
  pidFile(second, { shim: dead.identity });
  await killChild(dead.child);
  const launcher = createLauncher(f.home);
  await launcher.tick();
  await createLauncher(f.home).tick();
  expect(readWork(dir, 'work', first.id).result).toBe('running');
  expect(readWork(dir, 'work', second.id)).toMatchObject({
    result: 'stopped',
    reason: 'exited',
  });
  expect(processRunning(living.identity)).toBe(true);
  expect(
    events().filter((e) => e.work === second.id && e.result === 'stopped'),
  ).toHaveLength(1);
});
it.each([false, true])(
  '[ps] pid reuse with group leader = %s never signals the stand-in',
  async (leader) => {
    const living = await standin(leader);
    const wrong = { ...living.identity, startTime: 'different incarnation' };
    const row = running({ shim: wrong });
    pidFile(row, { shim: wrong, holder: { ...wrong, pgid: wrong.pid } });
    const signals = vi.spyOn(process, 'kill');
    await checkWork(dir, 'work');
    await checkWork(dir, 'work');
    expect(readWork(dir, 'work', row.id).result).toBe(
      leader ? 'running' : 'stopped',
    );
    expect(signals).not.toHaveBeenCalled();
    expect(processRunning(living.identity)).toBe(true);
    expect(
      events().filter((e) => e.work === row.id && e.result === 'stopped'),
    ).toHaveLength(leader ? 0 : 1);
    expect(
      events().filter(
        (e) =>
          e.work === row.id && e.note === 'process group still has members',
      ),
    ).toHaveLength(leader ? 1 : 0);
  },
);
it('[ps] G: a stuck real shim is reported and remains alive', async () => {
  const living = await standin();
  const row = running({
    shim: living.identity,
    startedAt: new Date(Date.now() - 600_001).toISOString(),
  });
  pidFile(row, { shim: living.identity });
  await checkWork(dir, 'work');
  await checkWork(dir, 'work');
  expect(readWork(dir, 'work', row.id).stuckAt).toBeTruthy();
  expect(
    events().filter((e) => e.note === 'stuck: no output for 10 min'),
  ).toHaveLength(1);
  expect(processRunning(living.identity)).toBe(true);
});
it('[ps] E: a dead shim orphan group is killed before finalization, including after a fresh checker starts', async () => {
  const holder = await fakeHolder(),
    dead = await standin();
  await killChild(dead.child);
  const row = running({ shim: dead.identity });
  pidFile(row, { shim: dead.identity, holder: holder.identity });
  await checkWork(dir, 'work', { graceMs: 30 });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  await checkWork(dir, 'work', { graceMs: 30, wait: true });
  expect(processRunning(holder.identity)).toBe(false);
  expect(readWork(dir, 'work', row.id).result).toBe('stopped');
  const snap = await processSnapshot();
  expect(snap).not.toBeNull();
  expect([...snap!.values()].some((p) => p.pgid === holder.identity.pgid)).toBe(
    false,
  );
});
it('[ps] F: leaves a live owners checkout alone, then kills orphaned wait-go holder and clears mark', async () => {
  const owner = await standin(),
    holder = await fakeHolder();
  const row = running({
    result: 'queued',
    checkout: { ...holder.identity, owner: owner.identity },
    worktree: { repo: 'app', path: f.root, branch: 'kept', base: 'main' },
  });
  await checkWork(dir, 'work', { wait: true, graceMs: 30 });
  expect(processRunning(holder.identity)).toBe(true);
  expect(readWork(dir, 'work', row.id).checkout).toBeDefined();
  await killChild(owner.child);
  await checkWork(dir, 'work', { wait: true, graceMs: 30 });
  expect(processRunning(holder.identity)).toBe(false);
  expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
  expect(readWork(dir, 'work', row.id).worktree).toEqual(row.worktree);
  expect(existsSync(f.root)).toBe(true);
});
it.each(['row spawn', 'pid publication'])(
  'snapshot ordering: %s after observation cannot be declared dead by the older snapshot',
  async (mode) => {
    const row = running(mode === 'row spawn' ? { result: 'queued' } : {});
    if (mode === 'pid publication') pidFile(row);
    vi.spyOn(work, 'processSnapshot').mockImplementation(async () => {
      if (mode === 'row spawn')
        writeJson(workPath(dir, 'work', row.id), {
          ...row,
          result: 'running',
          shim: identity(102),
        });
      else pidFile(row, { holder: { ...identity(102), pgid: 102 } });
      return snapshot(); // taken just before that process was born
    });
    await checkWork(dir, 'work');
    expect(readWork(dir, 'work', row.id).result).toBe('running');
    expect(
      events().filter((e) => e.work === row.id && e.result === 'stopped'),
    ).toHaveLength(0);
  },
);
it('queued requestStop writes exactly one terminal event, including recovery after the event append', async () => {
  const row = running({ result: 'queued' });
  const original = files.writeJson;
  const spy = vi.spyOn(files, 'writeJson').mockImplementation((path, value) => {
    if (
      path === workPath(dir, 'work', row.id) &&
      (value as WorkRow).result === 'stopped'
    )
      throw new Error('simulated crash');
    original(path, value);
  });
  expect(() => work.requestStop(dir, 'work', row.id)).toThrow(
    'simulated crash',
  );
  spy.mockRestore();
  work.requestStop(dir, 'work', row.id);
  work.requestStop(dir, 'work', row.id);
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(
    events().filter((e) => e.work === row.id && e.result === 'stopped'),
  ).toHaveLength(1);
});
it('H: an intervening work event cannot duplicate an interrupted budget off event', async () => {
  turnOn(dir, 'work', { tokens: 1 });
  const g = readGraph(dir, 'work');
  g.autonomy!.used.tokens = 1;
  save(dir, g);
  const original = files.writeJson;
  const spy = vi.spyOn(files, 'writeJson').mockImplementation((path, value) => {
    if (
      path.endsWith('graphs/work.json') &&
      (value as { autonomy?: { on: boolean } }).autonomy?.on === false
    )
      throw new Error('simulated crash');
    original(path, value);
  });
  await expect(
    checkWork(dir, 'work', { snapshot: snapshot() }),
  ).rejects.toThrow('simulated crash');
  spy.mockRestore();
  const { appendEvent } = await import('../src/core/graphs.js');
  appendEvent(dir, 'work', {
    ts: new Date().toISOString(),
    type: 'work',
    by: 'launcher',
    note: 'another worker reported',
  });
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(readGraph(dir, 'work').autonomy!.on).toBe(false);
  expect(
    events().filter((e) => e.type === 'autonomy' && e.on === false),
  ).toHaveLength(1);
  expect(events().filter((e) => e.type === 'stop')).toHaveLength(1);
});
it('H: a slow fetch cannot launch after the active-time budget expires', async () => {
  turnOn(dir, 'work', { runMinutes: 1 });
  const now = Date.now();
  const row = running({
    result: 'queued',
    createdAt: new Date(now - 120_000).toISOString(),
  });
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(snapshot());
  vi.spyOn(worktrees, 'refreshRemote').mockImplementation(async () => {
    const g = readGraph(dir, 'work');
    g.autonomy!.since = new Date(now - 120_000).toISOString();
    g.autonomy!.accountedAt = g.autonomy!.since;
    save(dir, g);
  });
  const checkout = vi.spyOn(worktrees, 'addPlannedWorktree');
  await createLauncher(f.home).tick();
  expect(readGraph(dir, 'work').autonomy).toMatchObject({
    on: false,
    stoppedReason: 'runMinutes budget exhausted',
  });
  expect(readWork(dir, 'work', row.id).result).toBe('queued');
  expect(checkout).not.toHaveBeenCalled();
});
it('reconciles all graphs with the shared snapshot before any slow launch preparation', async () => {
  turnOn(dir, 'work');
  running({ result: 'queued' });
  createGraph(dir, 'zzz', { title: 'Other' });
  writeGraph(dir, 'zzz', 'flowchart LR\na --> b');
  const dead = reserveWork(dir, 'zzz', {
    node: 'a',
    item: 'other',
    round: 1,
    kind: 'implement',
    harness: 'fake',
    brief: 'unused',
  });
  writeJson(workPath(dir, 'zzz', dead.id), {
    ...dead,
    result: 'running',
    shim: identity(103),
    startedAt: new Date().toISOString(),
  });
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(snapshot());
  let reconciled = false;
  vi.spyOn(worktrees, 'refreshRemote').mockImplementation(async () => {
    reconciled = readWork(dir, 'zzz', dead.id).result === 'stopped';
    throw new Error('test fetch ends');
  });
  await createLauncher(f.home).tick();
  expect(reconciled).toBe(true);
});
it('I: a duplicate row is reported only once even when the oldest live row changes', async () => {
  const first = running({ shim: identity(101) });
  const second = {
    ...first,
    id: 'w-eeeeeeee',
    createdAt: new Date(Date.parse(first.createdAt) + 1).toISOString(),
  };
  const third = {
    ...first,
    id: 'w-ffffffff',
    createdAt: new Date(Date.parse(first.createdAt) + 2).toISOString(),
  };
  writeJson(workPath(dir, 'work', second.id), second);
  writeJson(workPath(dir, 'work', third.id), third);
  await checkWork(dir, 'work', { snapshot: snapshot(101) });
  writeJson(workPath(dir, 'work', first.id), { ...first, result: 'stopped' });
  await checkWork(dir, 'work', { snapshot: snapshot(101) });
  expect(
    events().filter(
      (e) => e.work === third.id && e.note?.startsWith('duplicate of '),
    ),
  ).toHaveLength(1);
});
it('terminal orphan cleanup leaves every terminal-row field unchanged, including legacy checkout metadata', async () => {
  const row = running({
    result: 'delivered',
    checkout: { ...identity(103), pgid: 103 },
  });
  pidFile(row, { holder: { ...identity(102), pgid: 102 } });
  const before = readFileSync(workPath(dir, 'work', row.id), 'utf8');
  vi.spyOn(process, 'kill').mockReturnValue(true);
  await checkWork(dir, 'work', { snapshot: snapshot(102) });
  expect(readFileSync(workPath(dir, 'work', row.id), 'utf8')).toBe(before);
});
it('H: thresholds and stop audit reset for each autonomy period even when UI switches share a millisecond', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
  try {
    for (let i = 0; i < 2; i++) {
      turnOn(dir, 'work', { tokens: 1 });
      const graph = readGraph(dir, 'work');
      graph.autonomy!.used.tokens = 1;
      save(dir, graph);
      await checkWork(dir, 'work', { snapshot: snapshot() });
    }
    expect(
      events().filter((e) => e.type === 'budget' && e.budget?.tokens),
    ).toHaveLength(6);
    expect(events().filter((e) => e.type === 'stop')).toHaveLength(2);
    expect(
      events().filter((e) => e.type === 'autonomy' && e.on === false),
    ).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
it.each(['queued', 'running'] as const)(
  'repairs a terminal launcher event before its %s row write without changing the outcome or retrying',
  async (result) => {
    turnOn(dir, 'work');
    const row = running({ result });
    const ts = '2026-01-01T00:00:00.000Z';
    const { appendEvent } = await import('../src/core/graphs.js');
    appendEvent(dir, 'work', {
      ts,
      type: 'work',
      by: 'launcher',
      node: 'a',
      work: row.id,
      result: 'failed',
      reason: 'spawn failed',
    });
    await checkWork(dir, 'work', { snapshot: snapshot() });
    await checkWork(dir, 'work', { snapshot: snapshot() });
    expect(readWork(dir, 'work', row.id)).toMatchObject({
      result: 'failed',
      reason: 'spawn failed',
      finishedAt: ts,
    });
    expect(listWork(dir, 'work')).toHaveLength(1);
    expect(
      events().filter((e) => e.work === row.id && e.result === 'failed'),
    ).toHaveLength(1);
  },
);

it.each(['queued', 'running'] as const)(
  'F: %s checkout with a dead holder waits for surviving group members without signalling',
  async (result) => {
    const row = running({
      result,
      stopRequested: true,
      checkout: { ...identity(102), pgid: 102 },
    });
    exitFile(row);
    const members = new Map([[103, { ...identity(103), pgid: 102 }]]);
    const signals = vi.spyOn(process, 'kill');
    for (let i = 0; i < 2; i++)
      await checkWork(dir, 'work', { snapshot: members });
    expect(readWork(dir, 'work', row.id)).toEqual(row);
    expect(signals).not.toHaveBeenCalled();
    expect(
      events().filter(
        (e) =>
          e.work === row.id && e.note === 'process group still has members',
      ),
    ).toHaveLength(1);
    expect(
      events().filter(
        (e) =>
          e.work === row.id &&
          ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
      ),
    ).toHaveLength(0);
    for (let i = 0; i < 2; i++)
      await checkWork(dir, 'work', { snapshot: snapshot() });
    expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
    expect(readWork(dir, 'work', row.id).result).toBe(
      result === 'queued' ? 'stopped' : 'delivered',
    );
  },
);
it.each([false, true])(
  'D: a mismatched pid file never signals or terminalizes, with recorded shim = %s',
  async (hasShim) => {
    const row = running({
      ...(hasShim ? { shim: identity(101) } : {}),
      stopRequested: true,
    });
    pidFile(row, {
      launchToken: 'wrong',
      holder: { ...identity(102), pgid: 102 },
    });
    exitFile(row);
    const signals = vi.spyOn(process, 'kill');
    const now = Date.parse(row.startedAt!) + 3_600_000;
    for (const snap of [snapshot(101, 102), snapshot(), null]) {
      await checkWork(dir, 'work', { snapshot: snap, now });
    }
    expect(readWork(dir, 'work', row.id)).toEqual(row);
    expect(signals).not.toHaveBeenCalled();
    expect(listWork(dir, 'work')).toHaveLength(1);
    expect(
      events().filter(
        (e) => e.work === row.id && e.note === 'pid file token mismatch',
      ),
    ).toHaveLength(1);
    expect(
      events().filter(
        (e) =>
          e.work === row.id &&
          ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
      ),
    ).toHaveLength(0);
  },
);
it('[ps] F: a real checkout group with an exited leader waits for its living member', async () => {
  const marker = join(f.root, 'checkout-member');
  const memberScript = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(()=>{},1000);`;
  const leader = spawn(
    process.execPath,
    [
      '-e',
      `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(memberScript)}], {stdio:'ignore'}); setInterval(()=>{},1000);`,
    ],
    { detached: true, stdio: 'ignore' },
  );
  children.push(leader); // afterEach kills this group even if an assertion fails.
  await poll(() => existsSync(marker) && !!processStartTime(leader.pid!));
  const holder = {
    pid: leader.pid!,
    pgid: leader.pid!,
    startTime: processStartTime(leader.pid!)!,
  };
  const member = { pid: Number(readFileSync(marker, 'utf8')), startTime: '' };
  await poll(() => !!(member.startTime = processStartTime(member.pid) ?? ''));
  const row = running({
    result: 'queued',
    stopRequested: true,
    checkout: holder,
  });
  await killChild(leader);
  expect(processRunning(member)).toBe(true);
  const signals = vi.spyOn(process, 'kill');
  await checkWork(dir, 'work');
  await checkWork(dir, 'work');
  expect(readWork(dir, 'work', row.id)).toEqual(row);
  expect(signals).not.toHaveBeenCalled();
  expect(processRunning(member)).toBe(true);
  expect(
    events().filter(
      (e) => e.work === row.id && e.note === 'process group still has members',
    ),
  ).toHaveLength(1);
  process.kill(member.pid, 'SIGKILL');
  await poll(async () => {
    const snap = await processSnapshot();
    return !!snap && ![...snap.values()].some((p) => p.pgid === holder.pgid);
  });
  await checkWork(dir, 'work');
  await checkWork(dir, 'work');
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'stopped',
    reason: 'stopped before start',
  });
  expect(readWork(dir, 'work', row.id).checkout).toBeUndefined();
  expect(
    events().filter((e) => e.work === row.id && e.result === 'stopped'),
  ).toHaveLength(1);
});

it('H: a corrupt neighbouring graph cannot hide autonomy with no work rows', async () => {
  createGraph(dir, 'broken', { title: 'Broken' });
  writeFileSync(join(dir, 'graphs/broken.json'), '{');
  turnOn(dir, 'work');
  const start = Date.parse(readGraph(dir, 'work').autonomy!.since!);
  vi.spyOn(Date, 'now').mockReturnValue(start + 60_000);
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(snapshot());
  await createLauncher(f.home).tick();
  expect(readGraph(dir, 'work').autonomy!.used.minutes).toBe(1);
});

it('recorded escaped members prevent exit application after the holder group is gone', async () => {
  turnOn(dir, 'work');
  const row = running();
  pidFile(row, {
    holder: { ...identity(102), pgid: 102 },
    escapedGroups: [{ pgid: 103, members: [identity(104)] }],
  });
  exitFile(row);
  const snap = new Map([[104, { ...identity(104), pgid: 103 }]]);
  const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
  await checkWork(dir, 'work', { snapshot: snap });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  expect(readGraph(dir, 'work').nodes.a.evidence ?? []).toHaveLength(0);
  signals.mockRestore();
  await checkWork(dir, 'work', { snapshot: new Map() });
  expect(readWork(dir, 'work', row.id).result).toBe('delivered');
  assertOnce(row.id);
});

it('[ps] orphaned worker stop kills its recorded escaped command before terminalizing', async () => {
  const row = running({ startedAt: new Date().toISOString(), kind: 'review' });
  const marker = join(f.root, 'escaped-marker');
  const spec = {
    id: row.id,
    launchToken: row.launchToken,
    argv: [
      process.execPath,
      resolve('test/fixtures/escaped-harness.mjs'),
      marker,
      join(f.root, 'escaped-child'),
    ],
    cwd: f.root,
    kind: 'review',
    readOnly: true,
    deadlineMs: 60_000,
    graceMs: 50,
    logPath: workPath(dir, 'work', row.id, 'log'),
    pidPath: workPath(dir, 'work', row.id, 'pid'),
    exitPath: workPath(dir, 'work', row.id, 'exit.json'),
    resultPath: workPath(dir, 'work', row.id, 'result.json'),
  };
  writeJson(workPath(dir, 'work', row.id, 'launch.json'), spec);
  workerPidPaths.push(spec.pidPath);
  const shim = spawn(
    process.execPath,
    [resolve('bin/mg-worker'), workPath(dir, 'work', row.id, 'launch.json')],
    { detached: true, stdio: 'ignore' },
  );
  children.push(shim);
  await poll(() => !!work.readWorkPid(dir, row)?.escapedGroups?.length);
  const pid = work.readWorkPid(dir, row)!;
  // Register the holder for cleanup even if the assertions below fail.
  const holderPgid = pid.holder!.pgid;
  try {
    const escaped = pid.escapedGroups![0].members[0];
    await killChild(shim);
    await checkWork(dir, 'work', { graceMs: 50, wait: true });
    await poll(async () => {
      const snap = await processSnapshot();
      return (
        !!snap &&
        !work.processAlive(escaped, snap) &&
        ![...snap.values()].some((p) => p.pgid === holderPgid)
      );
    });
    const size = readFileSync(marker).length;
    const end = Date.now() + 350;
    await poll(() => {
      expect(readFileSync(marker).length).toBe(size);
      return Date.now() >= end;
    });
    expect(readWork(dir, 'work', row.id).result).toBe('stopped');
    expect(
      events().filter((e) => e.work === row.id && e.result === 'stopped'),
    ).toHaveLength(1);
  } finally {
    try {
      process.kill(-holderPgid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}, 12_000);
it('[ps] a slow multi-group stop releases the graph lock while concurrent passes signal and reconcile once', async () => {
  turnOn(dir, 'work');
  const row = running({
    startedAt: new Date().toISOString(),
    lastOutputAt: new Date(Date.now() - 600_001).toISOString(),
  });
  const holder = await fakeHolder();
  const dead = await standin();
  await killChild(dead.child);
  const escaped = await Promise.all(
    Array.from({ length: 14 }, () => standin()),
  );
  pidFile(row, {
    shim: dead.identity,
    holder: holder.identity,
    escapedGroups: escaped.map(({ identity }) => ({
      pgid: identity.pid,
      members: [identity],
    })),
  });
  // Only checker subprocesses see the slow ps. The test can observe progress
  // with real snapshots while their synchronous per-pid verification blocks.
  const realPs = '/bin/ps';
  const bin = join(f.root, 'slow-ps');
  const attempts = join(f.root, 'signal-attempts');
  const acquired = join(f.root, 'lock-acquired');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'ps'),
    `#!${process.execPath}
    const { appendFileSync } = require('node:fs');
    const { spawnSync } = require('node:child_process');
    const args = process.argv.slice(2), index = args.indexOf('-p');
    function run() {
      const result = spawnSync(${JSON.stringify(realPs)}, args, { encoding: 'utf8' });
      process.stdout.write(result.stdout ?? '');
      process.stderr.write(result.stderr ?? '');
      process.exitCode = result.status ?? 1;
    }
    if (index >= 0) {
      appendFileSync(${JSON.stringify(attempts)}, JSON.stringify({ checker: process.ppid, pid: Number(args[index + 1]), at: Date.now() }) + '\\n');
      setTimeout(run, 800);
    } else run();
  `,
  );
  chmodSync(join(bin, 'ps'), 0o755);
  function checker(probe = false) {
    const script = `
      import { writeFileSync } from 'node:fs';
      import { checkWork } from ${JSON.stringify(resolve('src/core/supervise.ts'))};
      import { withGraphLock } from ${JSON.stringify(resolve('src/core/lock.ts'))};
      const dir = ${JSON.stringify(dir)};
      ${probe ? `withGraphLock(dir, 'work', () => writeFileSync(${JSON.stringify(acquired)}, String(Date.now())));` : ''}
      const options = { escalations: new Map(), graceMs: 0 };
      await checkWork(dir, 'work', { ...options, wait: true });
      // The slow KILL exceeds the wait deadline. Only later observations may
      // terminalize; repeated passes must repair/reconcile without duplicates.
      await checkWork(dir, 'work', options);
      await checkWork(dir, 'work', options);
    `;
    const child = spawn(
      process.execPath,
      [
        '--import',
        resolve('node_modules/tsx/dist/loader.mjs'),
        '--input-type=module',
        '-e',
        script,
      ],
      {
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    );
    children.push(child);
    let stderr = '';
    let finishedAt = 0;
    child.stderr!.on('data', (data) => {
      stderr += data;
    });
    child.once('exit', () => {
      finishedAt = Date.now();
    });
    return { child, stderr: () => stderr, finishedAt: () => finishedAt };
  }
  const first = checker();
  let started = 0;
  await poll(() => {
    expect(first.stderr()).toBe('');
    if (!existsSync(attempts)) return false;
    const lines = readFileSync(attempts, 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { checker: number; pid: number; at: number },
      );
    started =
      lines.find(
        (line) =>
          line.checker === first.child.pid &&
          line.pid === escaped[0].identity.pid,
      )?.at ?? 0;
    return started > 0;
  });
  const probeStarted = Date.now();
  const second = checker(true);
  await poll(() => {
    expect(second.stderr()).toBe('');
    return existsSync(acquired);
  }, 2500);
  expect(Number(readFileSync(acquired, 'utf8')) - probeStarted).toBeLessThan(
    2500,
  );
  expect(first.child.exitCode).toBeNull();
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  await poll(() => {
    expect(first.stderr()).toBe('');
    expect(second.stderr()).toBe('');
    return first.child.exitCode !== null && second.child.exitCode !== null;
  }, 25_000);
  expect(first.child.exitCode).toBe(0);
  expect(second.child.exitCode).toBe(0);
  expect(first.finishedAt() - started).toBeGreaterThan(10_000);
  const groups = new Set([
    holder.identity.pgid,
    ...escaped.map(({ identity }) => identity.pid),
  ]);
  await poll(async () => {
    const snap = await processSnapshot();
    return !!snap && ![...snap.values()].some((p) => groups.has(p.pgid));
  });
  expect(readWork(dir, 'work', row.id).result).toBe('stopped');
  expect(
    listWork(dir, 'work').filter((r) => r.retryOf === row.id),
  ).toHaveLength(1);
  expect(events().filter((e) => e.work === row.id && e.note)).toHaveLength(1);
  expect(events().find((e) => e.work === row.id && e.note)?.note).toBe(
    'stuck: no output for 10 min',
  );
  assertOnce(row.id);
}, 40_000);
it('[ps] an escaped member with a reused identity is never signalled', async () => {
  const living = await standin();
  const row = running();
  pidFile(row, {
    escapedGroups: [
      {
        pgid: living.identity.pid,
        members: [{ ...living.identity, startTime: 'different incarnation' }],
      },
    ],
  });
  const signals = vi.spyOn(process, 'kill');
  await checkWork(dir, 'work', { wait: true, graceMs: 10 });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  expect(
    events().filter(
      (e) => e.work === row.id && e.note === 'process group still has members',
    ),
  ).toHaveLength(1);
  expect(signals).not.toHaveBeenCalled();
  expect(processRunning(living.identity)).toBe(true);
});

function stubPsRows(rows: string) {
  const bin = join(f.root, 'fake-ps');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'ps'),
    `#!${process.execPath}
    const rows=${JSON.stringify(`${process.pid} 1 ${process.pid} S Wed Dec 16 10:00:00 2026\n${rows}`)}.split('\\n');
    const args=process.argv.slice(2), index=args.indexOf('-p');
    const selected=(index<0?rows:rows.filter(r=>r.trim().split(/\\s+/)[0]===args[index+1])).map(r=>{if(args.includes('pid=,ppid=,pgid=,stat=,lstart='))return r;const cols=r.trim().split(/\\s+/);cols.splice(1,1);return cols.join(' ')});
    process.stdout.write(selected.join('\\n'));
  `,
  );
  chmodSync(join(bin, 'ps'), 0o755);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
}
it('plans a multi-group stop under the lock without signalling or per-pid ps', () => {
  const row = running({ result: 'failed' });
  const pid = pidFile(row, {
    holder: { ...identity(102), pgid: 102 },
    escapedGroups: [{ pgid: 103, members: [identity(104)] }],
  });
  stubPsRows(
    '102 1 102 S Wed Dec 16 10:00:00 2026\n104 1 103 S Wed Dec 16 10:00:00 2026\n105 102 105 S Wed Dec 16 10:00:00 2026',
  );
  const now = Date.now();
  const key = `${dir}/work/${row.id}/${row.launchToken}/102/${identity(102).startTime}`;
  const escalations = new Map([[key, now - 11]]);
  const action = supervise(
    [row],
    new Map([[row.id, pid]]),
    new Map(),
    now,
    snapshot(102),
    readGraph(dir, 'work'),
  ).find((a) => a.type === 'stop-group')!;
  const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
  const ps = vi.spyOn(childProcesses, 'execFileSync');
  const result = applyAction(dir, 'work', action, snapshot(102), now, {
    escalations,
    graceMs: 10,
  });
  expect(signals).not.toHaveBeenCalled();
  expect(ps.mock.calls.some(([, args]) => args?.includes('-p'))).toBe(false);
  expect(result).toMatchObject({
    key,
    signals: [
      {
        kind: 'escaped',
        identity: identity(104),
        pgid: 103,
        signal: 'SIGKILL',
      },
      {
        kind: 'escaped',
        identity: identity(105),
        pgid: 105,
        signal: 'SIGKILL',
      },
      {
        kind: 'holder',
        identity: { ...identity(102), pgid: 102 },
        pgid: 102,
        signal: 'SIGKILL',
      },
    ],
  });
  expect(escalations.get(key)).toBe(now - 11);
  expect(work.readWorkPid(dir, row)!.escapedGroups).toHaveLength(2);
  expect(
    events().filter(
      (e) =>
        e.work === row.id && e.note === 'terminal row has a live holder group',
    ),
  ).toHaveLength(1);
});
it('replaying signal results preserves the earliest TERM and cannot regress KILL or duplicate audit', () => {
  const row = running({ result: 'failed' });
  const pid = pidFile(row, { holder: { ...identity(102), pgid: 102 } });
  stubPsRows('102 1 102 S Wed Dec 16 10:00:00 2026');
  const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
  const now = Date.now();
  const escalations = new Map<string, number>();
  const action = supervise(
    [row],
    new Map([[row.id, pid]]),
    new Map(),
    now,
    snapshot(102),
    readGraph(dir, 'work'),
  ).find((a) => a.type === 'stop-group')!;
  const term = applyAction(dir, 'work', action, snapshot(102), now, {
    escalations,
    graceMs: 10,
  }) as SignalPlan;
  // Two passes can plan before either records its successful TERM.
  const concurrent = applyAction(dir, 'work', action, snapshot(102), now + 1, {
    escalations,
    graceMs: 10,
  }) as SignalPlan;
  expect(executeSignalPlan(term)).toBe(true);
  expect(executeSignalPlan(concurrent)).toBe(true);
  recordSignalResult(dir, 'work', concurrent, true, now + 1, escalations);
  recordSignalResult(dir, 'work', term, true, now, escalations);
  recordSignalResult(dir, 'work', concurrent, true, now + 1, escalations);
  expect(escalations.get(term.key)).toBe(now);
  const kill = applyAction(dir, 'work', action, snapshot(102), now + 11, {
    escalations,
    graceMs: 10,
  }) as SignalPlan;
  recordSignalResult(dir, 'work', kill, false, now + 11, escalations);
  expect(escalations.get(term.key)).toBe(now);
  expect(executeSignalPlan(kill)).toBe(true);
  for (let i = 0; i < 2; i++) {
    recordSignalResult(dir, 'work', kill, true, now + 11, escalations);
    recordSignalResult(dir, 'work', term, true, now, escalations);
  }
  signals.mockClear();
  const again = applyAction(dir, 'work', action, snapshot(102), now + 12, {
    escalations,
    graceMs: 10,
  }) as SignalPlan;
  expect(executeSignalPlan(again)).toBe(true);
  expect(signals.mock.calls).toEqual([[-102, 'SIGKILL']]);
  expect(readWork(dir, 'work', row.id)).toEqual(row);
  expect(
    events().filter(
      (e) =>
        e.work === row.id && e.note === 'terminal row has a live holder group',
    ),
  ).toHaveLength(1);
});
it.each(['stop-shim', 'stop-group', 'checkout'] as const)(
  'fresh ps prevents a stale %s action from signalling a reused process',
  async (mode) => {
    const row = running(
      mode === 'checkout'
        ? {
            result: 'queued',
            checkout: { ...identity(102), pgid: 102, owner: identity(100) },
          }
        : { stopRequested: true },
    );
    pidFile(
      row,
      mode === 'stop-shim' ? {} : { holder: { ...identity(102), pgid: 102 } },
    );
    const snap = mode === 'stop-shim' ? snapshot(101) : snapshot(102);
    const action = supervise(
      [row],
      new Map([[row.id, work.readWorkPid(dir, row)!]]),
      new Map(),
      Date.now(),
      snap,
      readGraph(dir, 'work'),
    ).find(
      (a) => a.type === (mode === 'stop-shim' ? 'stop-shim' : 'stop-group'),
    )!;
    expect(action).toBeDefined();
    stubPsRows(
      `${mode === 'stop-shim' ? '101 1 101' : '102 1 102'} S different incarnation`,
    );
    const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
    const applied = applyAction(dir, 'work', action, snap, Date.now());
    expect(
      typeof applied === 'boolean' ? applied : executeSignalPlan(applied),
    ).toBe(false);
    expect(signals).not.toHaveBeenCalled();
    expect(readWork(dir, 'work', row.id).result).toBe(row.result);
  },
);

it('an escaped group without a verified member stays unresolved and is never signalled', async () => {
  const row = running();
  pidFile(row, { escapedGroups: [{ pgid: 103, members: [identity(104)] }] });
  exitFile(row);
  const snap = new Map([
    [104, { ...identity(104), startTime: 'different incarnation', pgid: 103 }],
  ]);
  const signals = vi.spyOn(process, 'kill');
  for (let i = 0; i < 2; i++) await checkWork(dir, 'work', { snapshot: snap });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  expect(signals).not.toHaveBeenCalled();
  expect(
    events().filter(
      (e) => e.work === row.id && e.note === 'process group still has members',
    ),
  ).toHaveLength(1);
});
it('persists fresh escaped descendants before TERM and kills them before the holder group', async () => {
  const row = running();
  pidFile(row, {
    holder: { ...identity(102), pgid: 102 },
    escapedGroups: [{ pgid: 103, members: [identity(104)] }],
  });
  stubPsRows(
    '102 1 102 S Wed Dec 16 10:00:00 2026\n104 1 103 S Wed Dec 16 10:00:00 2026\n105 102 105 S Wed Dec 16 10:00:00 2026',
  );
  const signals = vi.spyOn(process, 'kill').mockImplementation(() => {
    expect(work.readWorkPid(dir, row)!.escapedGroups).toEqual([
      { pgid: 103, members: [identity(104)] },
      { pgid: 105, members: [identity(105)] },
    ]);
    return true;
  });
  const escalations = new Map<string, number>(),
    now = Date.now();
  await checkWork(dir, 'work', {
    snapshot: snapshot(102),
    escalations,
    graceMs: 10,
    now,
  });
  expect(signals.mock.calls).toEqual([[-102, 'SIGTERM']]);
  signals.mockClear();
  await checkWork(dir, 'work', {
    snapshot: snapshot(102),
    escalations,
    graceMs: 10,
    now: now + 11,
  });
  expect(signals.mock.calls).toEqual([
    [-103, 'SIGKILL'],
    [-105, 'SIGKILL'],
    [-102, 'SIGKILL'],
  ]);
  expect(readWork(dir, 'work', row.id).result).toBe('running');
});
it('tracking overflow prevents a terminal claim even after recorded processes disappear', async () => {
  const row = running();
  pidFile(row, {
    escapedTrackingError: 'Escaped group tracking limit exceeded',
  });
  exitFile(row);
  await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  expect(
    events().filter(
      (e) =>
        e.work === row.id && e.note === 'Escaped group tracking limit exceeded',
    ),
  ).toHaveLength(1);
});

it.each(['alive', 'unknown', 'empty start'] as const)(
  'leaves pid bytes and mtime untouched while the shim is %s',
  async (state) => {
    const row = running({ result: 'failed' });
    const pid = pidFile(row, {
      shim: {
        ...identity(101),
        ...(state === 'empty start' ? { startTime: '' } : {}),
      },
      holder: { ...identity(102), pgid: 102 },
    });
    stubPsRows(
      '101 1 101 S Wed Dec 16 10:00:00 2026\n102 1 102 S Wed Dec 16 10:00:00 2026\n105 102 105 S Wed Dec 16 10:00:00 2026',
    );
    if (state === 'unknown') {
      // The tree walk succeeds, but the fresh shim listing is unavailable.
      const ps = join(f.root, 'fake-ps', 'ps');
      writeFileSync(
        ps,
        readFileSync(ps, 'utf8').replace(
          'const rows=',
          "if(process.argv.includes('-A') && process.argv.includes('pid=,pgid=,stat=,lstart='))process.exit(1); const rows=",
        ),
      );
    }
    const path = workPath(dir, 'work', row.id, 'pid');
    const before = readFileSync(path);
    const mtime = statSync(path, { bigint: true }).mtimeNs;
    const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
    const escalations = new Map<string, number>(),
      now = Date.now();
    // Even a tick snapshot missing the shim cannot authorize a pid-file write.
    for (const time of [now, now + 11])
      await checkWork(dir, 'work', {
        snapshot: snapshot(102),
        escalations,
        graceMs: 10,
        now: time,
      });
    expect(readFileSync(path)).toEqual(before);
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(mtime);
    expect(work.readWorkPid(dir, row)).toEqual(pid);
    // Fresh descendants still participate in this pass's shutdown in memory.
    expect(signals.mock.calls).toContainEqual([-105, 'SIGKILL']);
  },
);

it('failed shim observation never transfers pid-file ownership or sends a signal', async () => {
  const row = running();
  pidFile(row, { holder: { ...identity(102), pgid: 102 } });
  stubPsRows(
    '102 1 102 S Wed Dec 16 10:00:00 2026\n105 102 105 S Wed Dec 16 10:00:00 2026',
  );
  const ps = join(f.root, 'fake-ps', 'ps');
  writeFileSync(
    ps,
    readFileSync(ps, 'utf8').replace(
      'const rows=',
      "if(!process.argv.includes('pid=,ppid=,pgid=,stat=,lstart='))process.exit(1); const rows=",
    ),
  );
  const path = workPath(dir, 'work', row.id, 'pid');
  const before = readFileSync(path);
  const mtime = statSync(path, { bigint: true }).mtimeNs;
  const signals = vi.spyOn(process, 'kill').mockReturnValue(true);
  for (let i = 0; i < 2; i++)
    await checkWork(dir, 'work', { snapshot: snapshot(102) });
  expect(readFileSync(path)).toEqual(before);
  expect(statSync(path, { bigint: true }).mtimeNs).toBe(mtime);
  expect(readWork(dir, 'work', row.id).result).toBe('running');
  expect(signals).not.toHaveBeenCalled();
});

it('after shim death merges its final publication with fresh escaped descendants', async () => {
  const row = running();
  const pid = pidFile(row, { holder: { ...identity(102), pgid: 102 } });
  stubPsRows(
    '102 1 102 S Wed Dec 16 10:00:00 2026\n105 102 105 S Wed Dec 16 10:00:00 2026',
  );
  const original = work.processRunning;
  vi.spyOn(work, 'processRunning').mockImplementation((member) => {
    // Last shim publication lands after inputs were read, before death is proved.
    writeJson(workPath(dir, 'work', row.id, 'pid'), {
      ...pid,
      escapedGroups: [{ pgid: 106, members: [identity(106)] }],
    });
    return original(member);
  });
  vi.spyOn(process, 'kill').mockReturnValue(true);
  await checkWork(dir, 'work', { snapshot: snapshot(102) });
  expect(work.readWorkPid(dir, row)!.escapedGroups).toEqual([
    { pgid: 106, members: [identity(106)] },
    { pgid: 105, members: [identity(105)] },
  ]);
});

function prepareLaunchFailure() {
  childProcesses.execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '--no-verify',
    '-m',
    'Initial',
  ]);
  turnOn(dir, 'work');
  const row = running({ result: 'queued', startedAt: undefined });
  vi.spyOn(work, 'processSnapshot').mockResolvedValue(snapshot());
  vi.spyOn(worktrees, 'refreshRemote').mockResolvedValue(undefined);
  vi.spyOn(worktrees, 'addPlannedWorktree').mockResolvedValue(undefined);
  vi.spyOn(worktrees, 'worktreeCwd').mockReturnValue(f.repo);
  return row;
}

it.each(['missing shim', 'spawn error', 'after running write'] as const)(
  'accounts a running launch failure exactly once: %s',
  async (mode) => {
    const row = prepareLaunchFailure();
    const child = new ChildProcess();
    vi.spyOn(childProcesses, 'spawn').mockReturnValue(child);
    if (mode === 'after running write') {
      const original = files.writeJson;
      let thrown = false;
      vi.spyOn(files, 'writeJson').mockImplementation((path, value) => {
        original(path, value);
        if (
          !thrown &&
          path === workPath(dir, 'work', row.id) &&
          (value as WorkRow).result === 'running'
        ) {
          thrown = true;
          throw new Error('failure after running write');
        }
      });
    }
    await createLauncher(f.home, {
      shimPath:
        mode === 'missing shim'
          ? join(f.root, 'missing-shim')
          : resolve('bin/mg-worker'),
    }).tick();
    if (mode === 'spawn error') child.emit('error', new Error('spawn failed'));
    await checkWork(dir, 'work', {
      snapshot: snapshot(),
      now: Date.now() + 180_000,
    });
    await checkWork(dir, 'work', {
      snapshot: snapshot(),
      now: Date.now() + 180_000,
    });
    expect(readWork(dir, 'work', row.id)).toMatchObject({
      result: 'failed',
      applied: row.launchToken,
    });
    expect(listWork(dir, 'work')).toHaveLength(1);
    assertOnce(row.id);
  },
);

it.each(['exit intent', 'evidence', 'terminal event', 'terminal row'] as const)(
  'recovers running spawn failure after a crash at %s with exactly-once effects',
  async (stage) => {
    const row = prepareLaunchFailure();
    const child = new ChildProcess();
    vi.spyOn(childProcesses, 'spawn').mockReturnValue(child);
    await createLauncher(f.home).tick();
    expect(readWork(dir, 'work', row.id).result).toBe('running');
    const original = files.writeJson;
    let crashed = false;
    const writer = vi
      .spyOn(files, 'writeJson')
      .mockImplementation((path, value) => {
        const terminal =
          path === workPath(dir, 'work', row.id) &&
          (value as WorkRow).result === 'failed';
        const hit =
          stage === 'exit intent'
            ? path.endsWith('.exit.json')
            : stage === 'evidence'
              ? path.endsWith('graphs/work.json') &&
                JSON.stringify(value).includes(`"work":"${row.id}"`)
              : terminal;
        if (stage !== 'terminal event' || !hit) original(path, value);
        if (hit && !crashed) {
          crashed = true;
          throw new Error('simulated crash');
        }
      });
    child.emit('error', new Error('spawn failed'));
    writer.mockRestore();
    expect(crashed).toBe(true);
    for (let i = 0; i < 2; i++)
      await checkWork(dir, 'work', {
        snapshot: snapshot(),
        now: Date.now() + 180_000,
      });
    expect(readWork(dir, 'work', row.id)).toMatchObject({
      result: 'failed',
      reason: 'spawn failed',
      applied: row.launchToken,
    });
    expect(listWork(dir, 'work')).toHaveLength(1);
    assertOnce(row.id);
  },
);

it('a queued launch failure repairs its event and row without evidence or counters', async () => {
  const row = prepareLaunchFailure();
  vi.spyOn(worktrees, 'refreshRemote').mockRejectedValue(
    new Error('fetch failed'),
  );
  const original = files.writeJson;
  const writer = vi
    .spyOn(files, 'writeJson')
    .mockImplementation((path, value) => {
      if (
        path === workPath(dir, 'work', row.id) &&
        (value as WorkRow).result === 'failed'
      )
        throw new Error('crash before row');
      original(path, value);
    });
  await createLauncher(f.home).tick();
  writer.mockRestore();
  for (let i = 0; i < 2; i++)
    await checkWork(dir, 'work', { snapshot: snapshot() });
  expect(readWork(dir, 'work', row.id)).toMatchObject({
    result: 'failed',
    reason: 'fetch failed',
  });
  const graph = readGraph(dir, 'work');
  expect(graph.nodes.a.evidence ?? []).toHaveLength(0);
  expect(graph.autonomy!.used).toMatchObject({
    workers: 0,
    tokensUnknownRuns: 0,
  });
  expect(
    events().filter((e) => e.work === row.id && e.result === 'failed'),
  ).toHaveLength(1);
});

it('preserves the first spawn failure across a second callback after interrupted finalization', async () => {
  const row = prepareLaunchFailure();
  const child = new ChildProcess();
  vi.spyOn(childProcesses, 'spawn').mockReturnValue(child);
  await createLauncher(f.home).tick();
  const original = files.writeJson;
  const writer = vi
    .spyOn(files, 'writeJson')
    .mockImplementation((path, value) => {
      original(path, value);
      if (path.endsWith('graphs/work.json'))
        throw new Error('crash after evidence');
    });
  child.emit('error', new Error('first spawn failure'));
  writer.mockRestore();
  const exitPath = workPath(dir, 'work', row.id, 'exit.json');
  const first = readFileSync(exitPath);
  child.emit('exit', 1);
  await checkWork(dir, 'work', {
    snapshot: snapshot(),
    now: Date.now() + 180_000,
  });
  expect(readFileSync(exitPath)).toEqual(first);
  expect(readWork(dir, 'work', row.id).reason).toBe('first spawn failure');
  expect(
    events().find((e) => e.work === row.id && e.result === 'failed').reason,
  ).toBe('first spawn failure');
  assertOnce(row.id);
});
