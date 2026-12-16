import { afterEach, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './helpers.js';
let f: ReturnType<typeof fixture> | undefined;
afterEach(() => f?.cleanup());
it('interruption stops the server and reaches awaited cleanup instead of leaking children', async () => {
  f = fixture();
  const marker = join(f.root, 'server-stopped'),
    preload = join(f.root, 'preload.mjs');
  // Simulate process handles for this lifecycle check; no ps or real worker is needed.
  writeFileSync(
    preload,
    `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';
cp.spawn = (command, args) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  child.exitCode = null; child.signalCode = null;
  const keepAlive = setInterval(() => {}, 1000);
  child.kill = () => { clearInterval(keepAlive); writeFileSync(${JSON.stringify(marker)}, 'stopped'); child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0)); };
  queueMicrotask(() => {
    if (args.some(arg => arg.endsWith('/dist/server/index.js') || arg.endsWith('/src/server/index.ts'))) child.stdout.emit('data', 'MetaEngineer Graph: http://127.0.0.1:12345/?token=fake\\n');
    else { clearInterval(keepAlive); child.exitCode = 0; child.emit('exit', 0); }
  });
  return child;
};
syncBuiltinESMExports();
globalThis.fetch = (_, options) => new Promise((_, reject) => {
  options.signal.addEventListener('abort', () => reject(new Error('interrupted')));
  setTimeout(() => process.kill(process.pid, 'SIGTERM'), 10);
});
`,
  );
  const result = await new Promise<{
    code: string | number | null | undefined;
    signal: string | undefined;
    output: string;
  }>((done) => {
    execFile(
      process.execPath,
      ['--import', preload, resolve('scripts/demo-swarm.mjs')],
      { cwd: resolve('.'), timeout: 5000 },
      (error, stdout, stderr) =>
        done({
          code: error?.code,
          signal: error?.signal ?? undefined,
          output: stdout + stderr,
        }),
    );
  });
  const home = /^METAENGINEER_HOME=(.+)$/m.exec(result.output)?.[1];
  if (home) rmSync(home, { recursive: true, force: true });
  expect(result.signal, result.output).toBeUndefined();
  expect(result.code, result.output).toBe(1);
  expect(existsSync(marker)).toBe(true);
  expect(readFileSync(marker, 'utf8')).toBe('stopped');
  expect(result.output).toContain(
    'Temp home kept. Open it to approve in the UI:',
  );
});
