import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { withGraphLock } from '../src/core/lock.js';
import { fixture } from './helpers.js';

let f: ReturnType<typeof fixture>, lock: string;
beforeEach(() => {
  f = fixture();
  mkdirSync(join(f.root, 'graphs'));
  lock = join(f.root, 'graphs/.work.lock');
});
afterEach(() => f.cleanup());

it('breaks a fresh lock from a dead pid', () => {
  const dead = spawnSync(process.execPath, ['-e', '']);
  expect(dead.status).toBe(0);
  writeFileSync(lock, `${dead.pid} ${Date.now()}`);
  const start = Date.now();
  expect(withGraphLock(f.root, 'work', () => 'acquired')).toBe('acquired');
  expect(Date.now() - start).toBeLessThan(2000);
  expect(existsSync(lock)).toBe(false);
});

it('blocks behind a fresh live owner until it releases the lock', async () => {
  writeFileSync(lock, `${process.pid} ${Date.now()}`);
  const child = spawn(process.execPath, [
    '--import',
    resolve('node_modules/tsx/dist/loader.mjs'),
    '--input-type=module',
    '-e',
    `import { withGraphLock } from ${JSON.stringify(resolve('src/core/lock.ts'))};
     console.log('ready');
     withGraphLock(${JSON.stringify(f.root)}, 'work', () => console.log('acquired'));`,
  ]);
  const closed = once(child, 'close');
  let output = '',
    error = '';
  child.stdout.on('data', (data) => (output += data));
  child.stderr.on('data', (data) => (error += data));
  try {
    await new Promise<void>((res, rej) => {
      child.stdout.once('data', () => res());
      child.once('error', rej);
      child.once('exit', () =>
        rej(new Error(error || 'Exited before waiting')),
      );
    });
    await new Promise((res) => setTimeout(res, 150));
    expect(output).toBe('ready\n');
    expect(readFileSync(lock, 'utf8')).toMatch(new RegExp(`^${process.pid} `));
    unlinkSync(lock);
    expect((await closed)[0], error).toBe(0);
    expect(output).toBe('ready\nacquired\n');
    expect(existsSync(lock)).toBe(false);
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
  }
});

it('leaves a replacement owner’s lock intact on release', () => {
  const replacement = `${process.pid} ${Date.now() + 60000}`;
  withGraphLock(f.root, 'work', () => writeFileSync(lock, replacement));
  expect(readFileSync(lock, 'utf8')).toBe(replacement);
});
