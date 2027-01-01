import { execFileSync, spawnSync } from 'node:child_process';
import Module from 'node:module';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import { workerEnv } from '../src/server/launcher.js';
import { writeServerState } from '../src/core/server.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadPty, ptyMissing, type PtyModule } from '../src/server/pty.js';
import { install, prune, runtimeClosure } from '../src/cli/install.js';
import { fakeServer, fixture } from './helpers.js';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
});
afterEach(() => f.cleanup());

it('loadPty explains a missing node-pty and keeps its cause', () => {
  const missing = Object.assign(new Error("Cannot find module 'node-pty'"), {
    code: 'MODULE_NOT_FOUND',
  });
  expect(() =>
    loadPty(() => {
      throw missing;
    }),
  ).toThrow(ptyMissing);
  try {
    loadPty(() => {
      throw missing;
    });
  } catch (error) {
    expect((error as Error).message).toContain("Cannot find module 'node-pty'");
    expect((error as Error).cause).toBe(missing);
  }
  expect(() => loadPty(() => ({}) as PtyModule)).toThrow(ptyMissing);
  const fake = { spawn: () => undefined } as unknown as PtyModule;
  expect(loadPty(() => fake)).toBe(fake);
  // The real, installed module loads by default.
  expect(typeof loadPty().spawn).toBe('function');
});

it.skipIf(!('registerHooks' in Module))(
  'the server loads without node-pty and a session start says why it fails',
  () => {
    // Node's require resolution fails for node-pty, as on a machine whose
    // optional native build did not install.
    const block = join(f.root, 'block-pty.cjs');
    writeFileSync(
      block,
      // registerHooks covers both import and require (Node 22.15+).
      `require('node:module').registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'node-pty') throw Object.assign(new Error("Cannot find module 'node-pty'"), { code: 'MODULE_NOT_FOUND' });
    return next(specifier, context);
  },
});`,
    );
    const script = `
const { terminals } = await import(${JSON.stringify(join(root, 'src/server/terminal.ts'))});
await import(${JSON.stringify(join(root, 'src/server/app.ts'))});
const registry = terminals(${JSON.stringify(f.home)});
try { registry.create('demo', { title: 'x' }); console.log('created'); }
catch (error) { console.log(error.message); }
`;
    const out = execFileSync(
      process.execPath,
      [
        '--require',
        block,
        '--import',
        join(root, 'node_modules/tsx/dist/loader.mjs'),
        '--input-type=module',
        '-e',
        script,
      ],
      { encoding: 'utf8', env: { ...process.env, METAENGINEER_HOME: f.home } },
    );
    expect(out).toContain(ptyMissing);
    expect(out).not.toContain('created');
  },
);

it('package.json keeps web packages out of the runtime dependencies', () => {
  expect(pkg.optionalDependencies).toEqual({ 'node-pty': expect.any(String) });
  expect(pkg.dependencies['node-pty']).toBeUndefined();
  // Every bare import of the shipped code (core, server, cli) resolves to a
  // runtime or optional dependency; Vite bundles the web packages.
  const shipped = new Set([
    ...Object.keys(pkg.dependencies),
    ...Object.keys(pkg.optionalDependencies),
  ]);
  const imports = new Set<string>();
  for (const dir of ['src/core', 'src/server', 'src/cli']) {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((name) =>
        statSync(join(d, name)).isDirectory()
          ? walk(join(d, name))
          : [join(d, name)],
      );
    for (const file of walk(join(root, dir)).filter((n) => n.endsWith('.ts')))
      for (const match of readFileSync(file, 'utf8').matchAll(
        /\bfrom\s+'([^'.\n][^'\n]*)'|\b(?:import|require)\(\s*'([^'.\n][^'\n]*)'\s*\)/g,
      )) {
        const spec = match[1] ?? match[2];
        if (spec.startsWith('node:')) continue;
        const name = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0];
        imports.add(name);
      }
  }
  expect(imports.has('ws')).toBe(true);
  expect(imports.has('node-pty')).toBe(true);
  // Vite is imported only by `npm run dev` (--dev), never from dist.
  imports.delete('vite');
  for (const name of imports) expect(shipped, name).toContain(name);
  for (const web of ['react', 'react-dom', '@xterm/xterm', 'marked'])
    expect(pkg.devDependencies[web], web).toBeDefined();
});

it('npm pack ships bin, dist, skills and templates but no sources or tests', () => {
  const [result] = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  const files: string[] = result.files.map((entry: { path: string }) =>
    entry.path.replace(/\\/g, '/'),
  );
  for (const required of [
    'package.json',
    'LICENSE',
    'bin/mg',
    'bin/mg-worker',
    'bin/mg-worker-holder',
    'bin/mg-fake-harness',
    'scripts/prepare-pty.mjs',
    'templates/feature.template.json',
    'skills/graph-run/SKILL.md',
  ])
    expect(files, required).toContain(required);
  expect(files.some((p) => p.startsWith('bin/agents/'))).toBe(true);
  expect(files.some((p) => p.startsWith('examples/bike-shop/'))).toBe(true);
  // dist exists after npm run build (the release workflow builds first).
  if (existsSync(join(root, 'dist/cli/index.js')))
    for (const built of [
      'dist/cli/index.js',
      'dist/cli/install.js',
      'dist/server/index.js',
      'dist/server/pty.js',
      'dist/web/index.html',
    ])
      expect(files, built).toContain(built);
  else expect(pkg.files).toContain('dist/');
  const unwanted = files.filter(
    (p) =>
      /^(src|test|website|plans|design|docs|node_modules|\.github)\//.test(p) ||
      /\.(map|tsbuildinfo)$|\.d\.ts$|(^|\/)\.env|\.zsh_history$/.test(p),
  );
  expect(unwanted).toEqual([]);
});

// A package the way npm lays it out: <nm>/node_modules/<name>.
function fakePackage(
  nm: string,
  name: string,
  manifest: Record<string, unknown> = {},
) {
  const dir = join(nm, 'node_modules', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', ...manifest }),
  );
  return dir;
}

function fakeMg(nm: string, deps: Record<string, string>, optional = {}) {
  const dir = fakePackage(nm, 'metaengineer-graph', {
    version: '9.8.7',
    dependencies: deps,
    optionalDependencies: optional,
  });
  mkdirSync(join(dir, 'dist/cli'), { recursive: true });
  writeFileSync(
    join(dir, 'dist/cli/index.js'),
    `import { createRequire } from 'node:module';
const ws = createRequire(import.meta.url)('ws/package.json');
console.log('fake mg', process.argv.slice(2).join(' '), ws.name);`,
  );
  return dir;
}

function npxLayout() {
  // The flat npx layout: dependencies are siblings of the package.
  const nm = join(f.root, 'npx');
  const mg = fakeMg(nm, { ws: '^8' }, { 'node-pty': '^1', absent: '^1' });
  fakePackage(nm, 'ws');
  writeFileSync(join(nm, 'node_modules/ws/index.js'), '');
  fakePackage(nm, 'node-pty', { dependencies: { 'node-addon-api': '^7' } });
  fakePackage(nm, 'node-addon-api');
  fakePackage(nm, 'unrelated');
  return { nm, mg };
}
const copies = () =>
  readdirSync(join(f.home, 'lib'))
    .filter((n) => !n.startsWith('.'))
    .sort();
const copyOf = (result: { root: string }) => result.root.split('/').at(-3)!;
const runs = (shim: string) =>
  execFileSync(shim, ['x'], { encoding: 'utf8' }) === 'fake mg x ws\n';

it('mg install copies the package and its runtime closure and writes a shim', async () => {
  const { nm, mg } = npxLayout();
  expect([...runtimeClosure(mg).keys()].sort()).toEqual([
    'metaengineer-graph',
    'node-addon-api',
    'node-pty',
    'ws',
  ]);
  const result = await install(f.home, mg, process.execPath);
  expect(result).toMatchObject({ version: '9.8.7', copied: true });
  expect(result.restart).toBeUndefined();
  expect(copies()).toEqual([
    expect.stringMatching(/^9\.8\.7-\d+-[0-9a-f]{8}$/),
  ]);
  const lib = join(f.home, 'lib', copies()[0], 'node_modules');
  expect(result.root).toBe(join(lib, 'metaengineer-graph'));
  expect(readdirSync(lib).sort()).toEqual([
    'metaengineer-graph',
    'node-addon-api',
    'node-pty',
    'ws',
  ]);
  expect(statSync(result.shim).mode & 0o111).not.toBe(0);
  const shim = readFileSync(result.shim, 'utf8');
  expect(shim).toContain(process.execPath);
  expect(shim).not.toContain(nm);
  expect(execFileSync(result.shim, ['a', "b'c"], { encoding: 'utf8' })).toBe(
    "fake mg a b'c ws\n",
  );
  expect(existsSync(join(f.home, 'lib/.install.lock'))).toBe(false);
});

it('mg install survives interruptions and keeps the previous copies', async () => {
  const { nm, mg } = npxLayout();
  const first = await install(f.home, mg, process.execPath);
  const second = await install(f.home, mg, process.execPath);
  expect(second.shim).toBe(first.shim);
  expect(second.root).not.toBe(first.root);
  // The previous copy stays: a server started from it keeps working.
  expect(copies()).toEqual([copyOf(first), copyOf(second)].sort());
  expect(runs(second.shim)).toBe(true);
  // Interrupted before the shim swap: the shim and copies are unchanged.
  const before = readFileSync(second.shim, 'utf8');
  await expect(
    install(f.home, mg, process.execPath, {
      beforeShim: () => {
        throw new Error('interrupted');
      },
    }),
  ).rejects.toThrow('interrupted');
  expect(readFileSync(second.shim, 'utf8')).toBe(before);
  expect(copies()).toEqual([copyOf(first), copyOf(second)].sort());
  // A crash mid-copy leaves a stale staging dir; the next install clears it.
  mkdirSync(join(f.home, 'lib/.9.8.7-1-deadbeef.tmp/node_modules'), {
    recursive: true,
  });
  // Interrupted while copying (a dependency vanished): the same.
  rmSync(join(nm, 'node_modules/ws'), { recursive: true });
  await expect(install(f.home, mg, process.execPath)).rejects.toThrow(
    /needs ws/,
  );
  expect(readFileSync(second.shim, 'utf8')).toBe(before);
  expect(copies()).toEqual([copyOf(first), copyOf(second)].sort());
  expect(runs(second.shim)).toBe(true);
  expect(
    readdirSync(join(f.home, 'lib')).filter((n) => n.endsWith('.tmp')),
  ).toEqual([]);
});

it('mg install never deletes old copies and reports a running server', async () => {
  const { mg } = npxLayout();
  const first = await install(f.home, mg, process.execPath);
  // A live server (this test process) started from the first copy.
  writeServerState(f.home, {
    pid: process.pid,
    origin: 'http://127.0.0.1:1',
    token: 'fake-token',
    startedAt: new Date().toISOString(),
    root: join(first.root, '/'),
  });
  const installs = [first];
  for (let i = 0; i < 4; i++)
    installs.push(await install(f.home, mg, process.execPath));
  expect(installs[1].restart).toEqual({ pid: process.pid, root: first.root });
  expect(copies()).toEqual(installs.map(copyOf).sort());
  expect(runs(first.shim)).toBe(true);
});

it('mg install --prune refuses while a server runs and keeps the newest and the current', async () => {
  const { mg } = npxLayout();
  const installs = [];
  for (let i = 0; i < 4; i++)
    installs.push(await install(f.home, mg, process.execPath));
  // An answering server for the home blocks pruning.
  const server = await fakeServer(f.home);
  try {
    await expect(prune(f.home)).rejects.toThrow(/is running.*stop it first/);
  } finally {
    server.stop();
  }
  // So does one that is still starting (it holds the start lock).
  writeFileSync(join(f.home, '.server.lock'), String(process.pid));
  await expect(prune(f.home)).rejects.toThrow(/is starting/);
  rmSync(join(f.home, '.server.lock'));
  expect(copies()).toEqual(installs.map(copyOf).sort());
  // The shim points at an older copy (e.g. a rollback by hand): it is kept.
  const shim = installs[3].shim;
  writeFileSync(
    shim,
    readFileSync(shim, 'utf8').replace(installs[3].root, installs[0].root),
  );
  // A record left by a dead server does not block.
  writeServerState(f.home, {
    pid: 999999999,
    origin: 'http://127.0.0.1:1',
    token: 'fake-token',
    startedAt: new Date().toISOString(),
  });
  const result = await prune(f.home);
  expect(copies()).toEqual(
    [installs[0], installs[2], installs[3]].map(copyOf).sort(),
  );
  expect(result.removed).toEqual([join(f.home, 'lib', copyOf(installs[1]))]);
  expect(runs(shim)).toBe(true);
  expect(existsSync(join(f.home, 'lib/.install.lock'))).toBe(false);
});

it('concurrent installs wait for each other and keep both copies whole', async () => {
  const { mg } = npxLayout();
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  let entered!: () => void;
  const inside = new Promise<void>((done) => (entered = done));
  // The first install holds the lock at its shim swap.
  const slow = install(f.home, mg, process.execPath, {
    beforeShim: async () => {
      entered();
      await held;
    },
  });
  await inside;
  expect(existsSync(join(f.home, 'lib/.install.lock'))).toBe(true);
  let fastDone = false;
  const fast = install(f.home, mg, process.execPath).then((r) => {
    fastDone = true;
    return r;
  });
  await new Promise((done) => setTimeout(done, 300));
  expect(fastDone).toBe(false);
  release();
  const [a, b] = await Promise.all([slow, fast]);
  expect(copies()).toEqual([copyOf(a), copyOf(b)].sort());
  expect(readFileSync(b.shim, 'utf8')).toContain(b.root);
  expect(runs(b.shim)).toBe(true);
  // A lock left by a dead process is taken over.
  writeFileSync(join(f.home, 'lib/.install.lock'), '999999999');
  await expect(install(f.home, mg, process.execPath)).resolves.toMatchObject({
    copied: true,
  });
});

it('workers get the stable mg of their home first on PATH', () => {
  expect(
    workerEnv('w-1', undefined, { PATH: '/bin', MG_X: 'y' }, '/h'),
  ).toEqual({ PATH: `/h/bin${delimiter}/bin`, MG_WORK: 'w-1' });
  expect(workerEnv('w-1', undefined, {}, '/h').PATH).toBe('/h/bin');
  expect(workerEnv('w-1', undefined, { PATH: '/bin' }).PATH).toBe('/bin');
});

it('mg install keeps nested dependencies and refuses a missing one', async () => {
  // The npm install -g layout: dependencies nest below the package.
  const nm = join(f.root, 'global');
  const mg = fakeMg(nm, { ws: '^8' });
  fakePackage(mg, 'ws');
  expect([...runtimeClosure(mg).keys()]).toEqual(['metaengineer-graph']);
  const result = await install(f.home, mg, '/nowhere/node');
  // A pinned Node that is gone falls back to node on PATH.
  expect(execFileSync(result.shim, [], { encoding: 'utf8' })).toBe(
    'fake mg  ws\n',
  );
  const broken = fakeMg(join(f.root, 'broken'), { missing: '^1' });
  await expect(install(f.home, broken)).rejects.toThrow(/needs missing/);
});

it('mg install from a checkout points the shim at the checkout', async () => {
  const checkout = join(f.root, 'checkout');
  mkdirSync(join(checkout, 'dist/cli'), { recursive: true });
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({ name: 'metaengineer-graph', version: '1.0.0' }),
  );
  writeFileSync(join(checkout, 'dist/cli/index.js'), "console.log('checkout')");
  const result = await install(f.home, checkout);
  expect(result).toMatchObject({ copied: false, root: checkout });
  expect(readdirSync(join(f.home, 'lib'))).toEqual([]);
  expect(execFileSync(result.shim, [], { encoding: 'utf8' })).toBe(
    'checkout\n',
  );
  const unbuilt = join(f.root, 'unbuilt');
  mkdirSync(unbuilt);
  writeFileSync(
    join(unbuilt, 'package.json'),
    JSON.stringify({ name: 'metaengineer-graph', version: '1.0.0' }),
  );
  await expect(install(f.home, unbuilt)).rejects.toThrow(/run npm run build/);
});

it('mg --version prints the package version; workers cannot install', () => {
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        join(root, 'node_modules/tsx/dist/loader.mjs'),
        join(root, 'src/cli/index.ts'),
        ...args,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, METAENGINEER_HOME: f.home, ...env },
      },
    );
  expect(run(['--version']).stdout).toBe(`${pkg.version}\n`);
  const refused = run(['install'], { MG_WORK: 'w1' });
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toContain('workers cannot run install');
  const installed = run(['install', '--json']);
  expect(installed.status).toBe(0);
  // From this checkout the shim points at the checkout, once it is built.
  if (existsSync(join(root, 'dist/cli/index.js')))
    expect(JSON.parse(installed.stdout)).toMatchObject({
      copied: false,
      shim: join(f.home, 'bin/mg'),
    });
});
