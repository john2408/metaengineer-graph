#!/usr/bin/env node
import { clearTimeout } from 'node:timers';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const built =
  existsSync(join(root, 'dist/server/index.js')) &&
  existsSync(join(root, 'dist/cli/index.js'));
if (!built && !existsSync(join(root, 'node_modules/tsx'))) {
  console.error('Run npm ci (or npm run build) first');
  process.exit(1);
}
const serverArgs = built
  ? [join(root, 'dist/server/index.js')]
  : [
      '--import',
      join(root, 'node_modules/tsx/dist/loader.mjs'),
      join(root, 'src/server/index.ts'),
    ];
console.log(`Swarm demo mode: ${built ? 'built' : 'source'}`);
const home = realpathSync(mkdtempSync(join(tmpdir(), 'mg-swarm-demo-')));
console.log(`METAENGINEER_HOME=${home}`);
const env = { ...process.env, METAENGINEER_HOME: home, PORT: '0' };
for (const key of Object.keys(env)) if (key.startsWith('MG_')) delete env[key];
const product = join(home, 'swarm-demo');
let server;
let serverExited;
let activeCommand;
const interrupted = new globalThis.AbortController();
function interrupt() {
  process.exitCode = 1;
  interrupted.abort();
  activeCommand?.kill('SIGTERM');
  if (server && server.exitCode === null && server.signalCode === null)
    server.kill('SIGTERM');
}
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
function mg(args, withProduct = true) {
  interrupted.signal.throwIfAborted();
  const argv = [...args, ...(withProduct ? ['--product', product] : [])];
  console.log(`$ mg ${argv.join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn(join(root, 'bin/mg'), argv, {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeCommand = child;
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (data) => {
      stdout += data;
      process.stdout.write(data);
    });
    child.stderr.on('data', (data) => {
      stderr += data;
      process.stderr.write(data);
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), 130_000);
    child.once('error', (error) => {
      activeCommand = undefined;
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      activeCommand = undefined;
      clearTimeout(timer);
      if (code !== 0)
        reject(
          new Error(`mg ${args.join(' ')} exited ${code}: ${stderr.trim()}`),
        );
      else resolve(stdout);
    });
  });
}
try {
  await mg(['example', 'swarm-demo'], false);
  interrupted.signal.throwIfAborted();
  server = spawn(process.execPath, serverArgs, {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverExited = new Promise((resolve, reject) => {
    server.once('exit', (code) => resolve(code));
    server.once('error', reject);
  });
  server.stderr.on('data', (data) => process.stderr.write(data));
  const url = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(
      () => reject(new Error('Server did not start within 15 seconds')),
      15_000,
    );
    server.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    server.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Server exited before startup'));
    });
    server.stdout.on('data', (data) => {
      buffer += data;
      if (!buffer.includes('\n')) return;
      clearTimeout(timer);
      const first = buffer.split('\n')[0];
      if (!first.startsWith('MetaEngineer Graph: '))
        reject(new Error(`Unexpected server startup line: ${first}`));
      else resolve(new URL(first.slice('MetaEngineer Graph: '.length).trim()));
    });
  });
  // The same authenticated route and body as the human UI switch; never a CLI bypass.
  const response = await fetch(
    `${url.origin}/api/products/swarm-demo/graphs/swarm-demo/autonomy`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${url.searchParams.get('token')}`,
        origin: url.origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        on: true,
        budget: {
          parallel: 3,
          workerMinutes: 5,
          runMinutes: 30,
          tokens: 100000,
        },
      }),
      signal: globalThis.AbortSignal.any([
        interrupted.signal,
        globalThis.AbortSignal.timeout(10_000),
      ]),
    },
  );
  if (!response.ok)
    throw new Error(
      `Could not enable autonomy: ${response.status} ${await response.text()}`,
    );
  await mg(['swarm', 'start', 'work-items']);
  await mg(['swarm', 'wait', 'work-items', '--timeout', '120']);
  await mg(['swarm', 'collect', 'work-items']);
  const rows = JSON.parse(
    await mg(['swarm', 'collect', 'work-items', '--json']),
  );
  if (
    rows.length !== 3 ||
    rows.some((row) => row.result !== 'delivered' || !row.branch) ||
    new Set(rows.map((row) => row.branch)).size !== 3
  )
    throw new Error('Expected three delivered branches');
  await mg(['mark', 'work-items', 'done']);
  await mg([
    'gate',
    'open',
    'approve',
    '--note',
    'Three independent branches delivered. Inspect the work-items evidence and approve or reject in the UI before an ordinary merge.',
  ]);
  await mg(['status']);
  const status = JSON.parse(await mg(['status', '--json']));
  if (
    status.nodes.approve.status !== 'waiting_human' ||
    status.nodes.approve.owner !== 'human' ||
    status.nodes.approve.decision
  )
    throw new Error('Expected the human gate to remain waiting');
  console.log('Stopped at the human gate. Nothing was merged.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (server) {
    if (server.exitCode === null && server.signalCode === null)
      server.kill('SIGTERM');
    await serverExited;
  }
  console.log(
    `Temp home kept. Open it to approve in the UI:\nMETAENGINEER_HOME=${home} npm start`,
  );
}
