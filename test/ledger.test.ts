import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  BUSY_TIMEOUT_MS,
  SCHEMA_VERSION,
  type Ledger,
  ledgerPath,
  openLedger,
  schemaVersion,
} from '../src/core/ledger.js';
import { fixture } from './helpers.js';

let f: ReturnType<typeof fixture>, product: string;
const open: Ledger[] = [];
function track(ledger: Ledger) {
  open.push(ledger);
  return ledger;
}
beforeEach(() => {
  f = fixture();
  product = f.root;
});
afterEach(() => {
  for (const ledger of open.splice(0)) ledger.close();
  f.cleanup();
});

const addRun = (ledger: Ledger, id: string) =>
  ledger.write((db) =>
    db
      .prepare(
        'INSERT INTO runs (id, graph, started_at, status) VALUES (?, ?, ?, ?)',
      )
      .run(id, 'work', new Date().toISOString(), 'running'),
  );
const count = (ledger: Ledger) =>
  (ledger.db.prepare('SELECT count(*) AS n FROM runs').get() as { n: number })
    .n;

function child(script: string) {
  const proc = spawn(process.execPath, [
    '--import',
    resolve('node_modules/tsx/dist/loader.mjs'),
    '--input-type=module',
    '-e',
    `import { openLedger } from ${JSON.stringify(resolve('src/core/ledger.ts'))};
     const product = ${JSON.stringify(product)};
     ${script}`,
  ]);
  let stdout = '',
    stderr = '';
  proc.stdout.on('data', (data) => (stdout += data));
  proc.stderr.on('data', (data) => (stderr += data));
  return {
    proc,
    done: once(proc, 'close').then(([code]) => ({ code, stdout, stderr })),
  };
}

it('creates the ledger at the current schema, WAL and a busy timeout', () => {
  const ledger = track(openLedger(product));
  expect(ledger.path).toBe(join(product, '.mg', 'ledger.db'));
  expect(ledgerPath(product)).toBe(ledger.path);
  expect(existsSync(ledger.path)).toBe(true);
  expect(schemaVersion(ledger)).toBe(SCHEMA_VERSION);
  expect(SCHEMA_VERSION).toBe(2);
  expect(ledger.db.prepare('PRAGMA journal_mode').get()).toEqual({
    journal_mode: 'wal',
  });
  expect(ledger.db.prepare('PRAGMA busy_timeout').get()).toEqual({
    timeout: BUSY_TIMEOUT_MS,
  });
  const tables = (
    ledger.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
  expect(tables).toEqual([
    'agents',
    'capabilities',
    'lesson_searches',
    'lesson_seen',
    'lesson_sources',
    'lessons',
    'nonces',
    'runs',
    'verdicts',
  ]);
});

it('enforces the verdict values', () => {
  const ledger = track(openLedger(product));
  const insert = (verdict: string) =>
    ledger.write((db) =>
      db
        .prepare(
          'INSERT INTO verdicts (agent, reviewer_agent, head_sha, verdict, at) VALUES (?, ?, ?, ?, ?)',
        )
        .run('a1', 'r1', 'abc123', verdict, '2026-01-01T00:00:00Z'),
    );
  insert('GO');
  insert('NO_GO');
  expect(() => insert('MAYBE')).toThrow(/CHECK constraint/);
});

it('applies migrations once and keeps data on reopen', () => {
  const first = openLedger(product);
  addRun(first, 'r1');
  first.close();
  const second = track(openLedger(product));
  const third = track(openLedger(product));
  expect(schemaVersion(second)).toBe(SCHEMA_VERSION);
  expect(schemaVersion(third)).toBe(SCHEMA_VERSION);
  expect(count(second)).toBe(1);
});

it('refuses a ledger from a newer schema', () => {
  const ledger = openLedger(product);
  ledger.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  ledger.close();
  expect(() => openLedger(product)).toThrow(/newer than this version/);
  expect(() => openLedger(product, { readOnly: true })).toThrow(
    /does not match/,
  );
});

it('rolls a failed write back and rejects nested writes', () => {
  const ledger = track(openLedger(product));
  expect(() =>
    ledger.write((db) => {
      db.prepare(
        'INSERT INTO runs (id, graph, started_at, status) VALUES (?, ?, ?, ?)',
      ).run('r1', 'work', 'now', 'running');
      throw new Error('boom');
    }),
  ).toThrow('boom');
  expect(count(ledger)).toBe(0);
  expect(() => ledger.write(() => ledger.write(() => 1))).toThrow(/nest/);
  addRun(ledger, 'r2');
  expect(count(ledger)).toBe(1);
});

it('opens read-only without writing', () => {
  expect(() => openLedger(product, { readOnly: true })).toThrow(/No ledger/);
  expect(existsSync(join(product, '.mg'))).toBe(false);
  const writer = track(openLedger(product));
  addRun(writer, 'r1');
  const reader = track(openLedger(product, { readOnly: true }));
  expect(reader.readOnly).toBe(true);
  expect(count(reader)).toBe(1);
  expect(() => addRun(reader, 'r2')).toThrow(/read-only/);
  expect(() =>
    reader.db.exec(
      "INSERT INTO runs (id, graph, started_at, status) VALUES ('x', 'g', 'now', 's')",
    ),
  ).toThrow(/readonly/);
  addRun(writer, 'r3');
  expect(count(reader)).toBe(2);
});

it('lets two processes create and write at once without busy errors', async () => {
  const script = (tag: string) => `
    const ledger = openLedger(product);
    for (let i = 0; i < 150; i++)
      ledger.write((db) =>
        db.prepare('INSERT INTO runs (id, graph, started_at, status) VALUES (?, ?, ?, ?)')
          .run('${tag}' + i, 'work', new Date().toISOString(), 'running'));
    ledger.close();`;
  const [a, b] = await Promise.all([
    child(script('a')).done,
    child(script('b')).done,
  ]);
  expect(a).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(b).toEqual({ code: 0, stdout: '', stderr: '' });
  expect(count(track(openLedger(product, { readOnly: true })))).toBe(300);
});

it('waits behind a held write lock instead of failing', async () => {
  const holder = track(openLedger(product));
  holder.db.exec('BEGIN IMMEDIATE');
  const writer = child(`
    const ledger = openLedger(product);
    console.log('ready');
    ledger.write((db) =>
      db.prepare("INSERT INTO runs (id, graph, started_at, status) VALUES ('c', 'g', 'now', 's')").run());
    ledger.close();`);
  try {
    await new Promise<void>((res, rej) => {
      writer.proc.stdout.once('data', () => res());
      writer.proc.once('exit', () => rej(new Error('Exited before waiting')));
    });
    await new Promise((res) => setTimeout(res, 300));
    expect(writer.proc.exitCode).toBe(null);
  } finally {
    holder.db.exec('COMMIT');
  }
  expect(await writer.done).toEqual({
    code: 0,
    stdout: 'ready\n',
    stderr: '',
  });
  expect(count(holder)).toBe(1);
});

it('recovers from a write that timed out behind another writer', () => {
  const holder = track(openLedger(product));
  const ledger = track(openLedger(product, { busyTimeoutMs: 50 }));
  expect(ledger.db.prepare('PRAGMA busy_timeout').get()).toEqual({
    timeout: 50,
  });
  holder.db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => addRun(ledger, 'r1')).toThrow(/locked/);
  } finally {
    holder.db.exec('COMMIT');
  }
  addRun(ledger, 'r2');
  expect(count(ledger)).toBe(1);
});
