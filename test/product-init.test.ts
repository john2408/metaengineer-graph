import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  addRepo,
  addRepos,
  createProduct,
  readProduct,
  syncSkills,
} from '../src/core/products.js';
import { parseArgs } from '../src/cli/args.js';
import { fixture } from './helpers.js';

const entry = resolve('src/cli/index.ts');
const loader = resolve('node_modules/tsx/dist/loader.mjs');
let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
});
afterEach(() => f.cleanup());
function cli(args: string[], cwd = f.root, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', loader, entry, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, METAENGINEER_HOME: f.home, ...env },
  });
}
function gitRepo(name: string) {
  const path = join(f.root, name);
  mkdirSync(path);
  execFileSync('git', ['init', '-q', path]);
  return path;
}

it('creates a multirepo product like the wizard, with relative and new repos', () => {
  gitRepo('api');
  writeFileSync(join(f.root, 'rules.md'), '# Shop rules\n');
  const result = cli([
    'product',
    'init',
    'shop',
    '--pattern',
    'multirepo',
    '--repo',
    `web=${f.repo}`,
    '--repo',
    'api=api',
    '--repo',
    'docs=fresh/docs',
    '--rules',
    'rules.md',
    '--json',
  ]);
  expect(result.status, result.stderr).toBe(0);
  const dir = join(f.home, 'shop');
  const product = readProduct(dir);
  expect(JSON.parse(result.stdout)).toMatchObject({ id: 'shop', name: 'shop' });
  expect(product.pattern).toBe('multirepo');
  expect(product.repos).toEqual([
    { name: 'web', path: f.repo },
    { name: 'api', path: join(f.root, 'api') },
    { name: 'docs', path: join(f.root, 'fresh/docs') },
  ]);
  expect(existsSync(join(f.root, 'fresh/docs/.git'))).toBe(true);
  expect(realpathSync(join(dir, 'repos/api'))).toBe(join(f.root, 'api'));
  expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toMatch(/^# Shop rules/);
  for (const folder of ['skills', '.claude/skills'])
    expect(existsSync(join(dir, folder, 'graph-run/SKILL.md'))).toBe(true);
});

it('refuses an existing product unless --add-repo is used, then adds repos', () => {
  const create = cli([
    'product',
    'init',
    'shop',
    '--pattern',
    'multirepo',
    '--repo',
    `web=${f.repo}`,
  ]);
  expect(create.status, create.stderr).toBe(0);
  const again = cli([
    'product',
    'init',
    'shop',
    '--pattern',
    'multirepo',
    '--repo',
    `web=${f.repo}`,
  ]);
  expect(again.status).toBe(1);
  expect(again.stderr).toMatch(/already exists; use --add-repo/);
  const api = gitRepo('api');
  const added = cli(['product', 'init', 'shop', '--add-repo', 'api=api']);
  expect(added.status, added.stderr).toBe(0);
  const dir = join(f.home, 'shop');
  expect(readProduct(dir).repos.map((r) => r.name)).toEqual(['web', 'api']);
  expect(realpathSync(join(dir, 'repos/api'))).toBe(api);
  for (const [spec, message] of [
    ['api=other', /already exists/],
    [`other=${api}`, /unique/],
  ] as [string, RegExp][]) {
    const result = cli(['product', 'init', 'shop', '--add-repo', spec]);
    expect(result.status, spec).toBe(1);
    expect(result.stderr).toMatch(message);
  }
  expect(readProduct(dir).repos).toHaveLength(2);
});

it('addRepo refuses monorepos, non-git paths and unknown products', () => {
  const dir = join(f.home, 'mono');
  createProduct(f.home, {
    id: 'mono',
    name: 'Mono',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const api = gitRepo('api');
  expect(() =>
    addRepo(dir, { name: 'api', path: api, mode: 'existing' }),
  ).toThrow(/Monorepo/);
  const multi = createProduct(f.home, {
    id: 'multi',
    name: 'Multi',
    pattern: 'multirepo',
    repos: [{ name: 'app', path: api, mode: 'existing' }],
    rules: '',
  });
  const plain = join(f.root, 'plain');
  mkdirSync(plain);
  writeFileSync(join(plain, 'file.txt'), 'x');
  expect(() =>
    addRepo(join(f.home, multi.id), {
      name: 'plain',
      path: plain,
      mode: 'existing',
    }),
  ).toThrow(/Not a git repo root/);
  expect(existsSync(join(f.home, 'multi/repos/plain'))).toBe(false);
  const missing = cli(['product', 'init', 'ghost', '--add-repo', 'a=api']);
  expect(missing.status).toBe(1);
  expect(missing.stderr).toMatch(/does not exist/);
});

it('sync-skills restores copied skills from the tool', () => {
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: 'Rules',
  });
  const dir = join(f.home, 'demo');
  const copy = join(dir, '.claude/skills/graph-create/SKILL.md');
  writeFileSync(copy, 'stale');
  writeFileSync(join(dir, 'skills/graph-run/SKILL.md'), 'stale');
  expect(syncSkills(dir)).toEqual([
    'graph-create',
    'graph-run',
    'graph-architecture',
  ]);
  expect(readFileSync(copy, 'utf8')).toBe(
    readFileSync('skills/graph-create/SKILL.md', 'utf8'),
  );
  writeFileSync(join(dir, 'skills/graph-run/SKILL.md'), 'stale');
  const result = cli(['product', 'sync-skills', '--json'], join(dir, 'repos'));
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout).skills).toHaveLength(3);
  expect(readFileSync(join(dir, 'skills/graph-run/SKILL.md'), 'utf8')).toBe(
    readFileSync('skills/graph-run/SKILL.md', 'utf8'),
  );
  const worker = cli(['product', 'sync-skills'], dir, { MG_WORK: 'w1' });
  expect(worker.status).toBe(1);
  expect(worker.stderr).toMatch(/workers cannot run product sync-skills/);
});

it('rejects bad product arguments without creating anything', () => {
  for (const args of [
    ['product', 'init'],
    [
      'product',
      'init',
      'Bad_Id',
      '--pattern',
      'monorepo',
      '--repo',
      `a=${f.repo}`,
    ],
    ['product', 'init', 'shop', '--repo', `a=${f.repo}`],
    ['product', 'init', 'shop', '--pattern', 'monorepo'],
    ['product', 'init', 'shop', '--pattern', 'tree', '--repo', `a=${f.repo}`],
    ['product', 'init', 'shop', '--pattern', 'monorepo', '--repo', f.repo],
    ['product', 'init', 'shop', '--pattern', 'monorepo', '--repo', 'a='],
    ['product', 'init', 'shop', '--pattern', 'monorepo', '--repo'],
    [
      'product',
      'init',
      'shop',
      '--pattern',
      'monorepo',
      '--repo',
      `a=${f.repo}`,
      '--repo',
      `b=${gitRepo('second')}`,
    ],
    [
      'product',
      'init',
      'shop',
      '--pattern',
      'monorepo',
      '--repo',
      `a=${f.repo}`,
      '--rules',
      'missing.md',
    ],
    [
      'product',
      'init',
      'shop',
      '--add-repo',
      `a=${f.repo}`,
      '--pattern',
      'multirepo',
    ],
    [
      'product',
      'init',
      'shop',
      '--pattern',
      'monorepo',
      '--repo',
      `a=${f.repo}`,
      '--bogus',
      'x',
    ],
    ['product', 'nope'],
  ]) {
    const result = cli(args);
    expect(result.status, args.join(' ')).toBe(1);
    expect(result.stderr).toMatch(/mg: .+/);
  }
  expect(existsSync(join(f.home, 'shop'))).toBe(false);
  const worker = cli(
    [
      'product',
      'init',
      'shop',
      '--pattern',
      'monorepo',
      '--repo',
      `a=${f.repo}`,
    ],
    f.root,
    { MG_WORK: 'w1' },
  );
  expect(worker.stderr).toMatch(/workers cannot run product init/);
});

it('keeps single-value options strict while --repo repeats', () => {
  const parsed = parseArgs(['--repo', 'a=1', '--repo', 'b=2']);
  expect(parsed.values('repo')).toEqual(['a=1', 'b=2']);
  expect(() => parsed.value('repo')).toThrow(/Duplicate option --repo/);
  expect(parseArgs(['--repo', 'x']).value('repo')).toBe('x');
  expect(() => parseArgs(['--graph', 'a', '--graph', 'b'])).toThrow(
    /Duplicate/,
  );
});

it('never runs git init through a symlinked repo path', () => {
  const target = join(f.root, 'target');
  mkdirSync(target);
  symlinkSync(target, join(f.root, 'link'), 'dir');
  const result = cli([
    'product',
    'init',
    'shop',
    '--pattern',
    'monorepo',
    '--repo',
    'app=link',
  ]);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Not a git repo root/);
  expect(() =>
    createProduct(f.home, {
      id: 'shop',
      name: 'Shop',
      pattern: 'monorepo',
      repos: [{ name: 'app', path: join(f.root, 'link'), mode: 'new' }],
      rules: '',
    }),
  ).toThrow(/must not be a symlink/);
  expect(existsSync(join(target, '.git'))).toBe(false);
  expect(existsSync(join(f.home, 'shop'))).toBe(false);
});

it('rejects repo paths inside the product before writing anything', () => {
  const inside = join(f.home, 'shop', 'app');
  const result = cli([
    'product',
    'init',
    'shop',
    '--pattern',
    'monorepo',
    '--repo',
    `app=${inside}`,
  ]);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/outside the product/);
  expect(existsSync(join(f.home, 'shop'))).toBe(false);
  createProduct(f.home, {
    id: 'multi',
    name: 'Multi',
    pattern: 'multirepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  expect(() =>
    addRepo(join(f.home, 'multi'), {
      name: 'docs',
      path: join(f.home, 'multi', 'docs'),
      mode: 'new',
    }),
  ).toThrow(/outside the product/);
  expect(existsSync(join(f.home, 'multi', 'docs'))).toBe(false);
});

it('applies repeated --add-repo all or nothing', () => {
  createProduct(f.home, {
    id: 'multi',
    name: 'Multi',
    pattern: 'multirepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const dir = join(f.home, 'multi');
  const before = readFileSync(join(dir, 'product.json'), 'utf8');
  gitRepo('api');
  const result = cli([
    'product',
    'init',
    'multi',
    '--add-repo',
    'api=api',
    '--add-repo',
    'docs=fresh/docs',
    '--add-repo',
    'app=other',
  ]);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Repo app already exists/);
  expect(readFileSync(join(dir, 'product.json'), 'utf8')).toBe(before);
  expect(existsSync(join(dir, 'repos/api'))).toBe(false);
  expect(existsSync(join(f.root, 'fresh'))).toBe(false);
  const ok = cli([
    'product',
    'init',
    'multi',
    '--add-repo',
    'api=api',
    '--add-repo',
    'docs=fresh/docs',
  ]);
  expect(ok.status, ok.stderr).toBe(0);
  expect(readProduct(dir).repos.map((r) => r.name)).toEqual([
    'app',
    'api',
    'docs',
  ]);
});

it('treats <product>/..name as inside the product', () => {
  const result = cli([
    'product',
    'init',
    'shop',
    '--pattern',
    'monorepo',
    '--repo',
    `app=${join(f.home, 'shop', '..repo')}`,
  ]);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/outside the product/);
  expect(existsSync(join(f.home, 'shop'))).toBe(false);
});

it('refuses overlapping --add-repo paths and rolls back failed links', () => {
  createProduct(f.home, {
    id: 'multi',
    name: 'Multi',
    pattern: 'multirepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const dir = join(f.home, 'multi');
  const before = readFileSync(join(dir, 'product.json'), 'utf8');
  const overlap = cli([
    'product',
    'init',
    'multi',
    '--add-repo',
    'one=new',
    '--add-repo',
    'two=new/.git/config',
  ]);
  expect(overlap.status).toBe(1);
  expect(overlap.stderr).toMatch(/must not overlap/);
  expect(existsSync(join(f.root, 'new'))).toBe(false);
  // Passes validation, fails while linking: the parent is a file.
  writeFileSync(join(f.root, 'file'), 'x');
  mkdirSync(join(f.root, 'empty'));
  expect(() =>
    addRepos(dir, [
      { name: 'one', path: join(f.root, 'fresh/one'), mode: 'new' },
      { name: 'two', path: join(f.root, 'empty'), mode: 'new' },
      { name: 'three', path: join(f.root, 'file/three'), mode: 'new' },
    ]),
  ).toThrow();
  expect(existsSync(join(f.root, 'fresh'))).toBe(false);
  expect(existsSync(join(f.root, 'empty'))).toBe(true);
  expect(existsSync(join(f.root, 'empty/.git'))).toBe(false);
  for (const name of ['one', 'two', 'three'])
    expect(lstatSync(join(dir, 'repos', name), { throwIfNoEntry: false })).toBe(
      undefined,
    );
  expect(readFileSync(join(dir, 'product.json'), 'utf8')).toBe(before);
});

it('refuses --add-repo paths that overlap registered repos', () => {
  const app = join(f.root, 'work', 'app');
  mkdirSync(app, { recursive: true });
  execFileSync('git', ['init', '-q', app]);
  createProduct(f.home, {
    id: 'multi',
    name: 'Multi',
    pattern: 'multirepo',
    repos: [{ name: 'app', path: app, mode: 'existing' }],
    rules: '',
  });
  const dir = join(f.home, 'multi');
  const before = readFileSync(join(dir, 'product.json'), 'utf8');
  for (const spec of [`nested=${join(app, 'nested')}`, 'outer=work']) {
    const result = cli(['product', 'init', 'multi', '--add-repo', spec]);
    expect(result.status, spec).toBe(1);
    expect(result.stderr).toMatch(/must not overlap/);
  }
  expect(existsSync(join(app, 'nested'))).toBe(false);
  expect(existsSync(join(f.root, 'work/.git'))).toBe(false);
  expect(readFileSync(join(dir, 'product.json'), 'utf8')).toBe(before);
});
