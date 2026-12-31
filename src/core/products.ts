import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  atomicWrite,
  isMissing,
  readJson,
  safePath,
  text,
  validateId,
  writeJson,
} from './files.js';
import type { Product, ProductInput, ProductSummary } from './types.js';

export function homeDir() {
  return resolve(
    process.env.METAENGINEER_HOME || join(homedir(), 'metaengineer'),
  );
}
export function productDir(home: string, id: string) {
  validateId(id);
  return safePath(home, id);
}
export function readProduct(dir: string): Product {
  return readJson<Product>(safePath(dir, 'product.json'));
}
export function listProducts(home: string): ProductSummary[] {
  try {
    return readdirSync(home, { withFileTypes: true })
      .filter(
        (e) =>
          e.isDirectory() && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(e.name),
      )
      .filter((e) => existsSync(safePath(home, e.name, 'product.json')))
      .map((e) => ({ id: e.name, ...readProduct(productDir(home, e.name)) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}
export const productSkills = [
  'graph-create',
  'graph-run',
  'graph-architecture',
] as const;
function skillSource(name: string) {
  const root = fileURLToPath(new URL('../../skills/', import.meta.url));
  return readFileSync(join(root, name, 'SKILL.md'), 'utf8');
}
function checkRepo(repo: ProductInput['repos'][number]) {
  if (repo.mode === 'existing') {
    try {
      const top = execFileSync(
        'git',
        ['-C', repo.path, 'rev-parse', '--show-toplevel'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
      if (realpathSync(top) !== realpathSync(repo.path)) throw new Error();
    } catch {
      throw new Error(`Not a git repo root: ${repo.path}`);
    }
  } else if (repo.mode === 'new') {
    if (existsSync(repo.path) && readdirSync(repo.path).length)
      throw new Error('New repo path must be absent or empty');
  } else throw new Error('Repo mode must be existing or new');
}
function linkRepo(repo: ProductInput['repos'][number], link: string) {
  if (repo.mode === 'new') {
    mkdirSync(repo.path, { recursive: true });
    execFileSync('git', ['init', '-q', repo.path], { stdio: 'pipe' });
  }
  symlinkSync(realpathSync(repo.path), link, 'dir');
}
export function createProduct(
  home: string,
  input: ProductInput,
): ProductSummary {
  validateId(input.id);
  text(input.name, 'Name', true);
  text(input.rules, 'Rules');
  if (!['monorepo', 'multirepo'].includes(input.pattern))
    throw new Error('Pattern must be monorepo or multirepo');
  if (!Array.isArray(input.repos)) throw new Error('Repos must be an array');
  if (input.pattern === 'monorepo' && input.repos.length !== 1)
    throw new Error('Monorepo requires exactly one repo');
  if (!input.repos.length)
    throw new Error('Multirepo requires at least one repo');
  const target = productDir(home, input.id);
  if (existsSync(target)) throw new Error('Product already exists');
  const names = new Set<string>();
  const paths = new Set<string>();
  for (const repo of input.repos) {
    validateId(repo.name);
    if (names.has(repo.name)) throw new Error('Repo names must be unique');
    names.add(repo.name);
    if (typeof repo.path !== 'string' || !isAbsolute(repo.path))
      throw new Error('Repo path must be absolute');
    if (paths.has(resolve(repo.path)))
      throw new Error('Repo paths must be unique');
    paths.add(resolve(repo.path));
    checkRepo(repo);
  }
  mkdirSync(home, { recursive: true });
  const staging = safePath(home, `.tmp-${randomUUID()}`);
  mkdirSync(staging);
  try {
    mkdirSync(join(staging, 'repos'));
    mkdirSync(join(staging, 'graphs'));
    for (const repo of input.repos)
      linkRepo(repo, join(staging, 'repos', repo.name));
    const product: Product = {
      name: input.name,
      pattern: input.pattern,
      repos: input.repos.map((r) => ({
        name: r.name,
        path: realpathSync(r.path),
      })),
      createdAt: new Date().toISOString(),
    };
    writeJson(join(staging, 'product.json'), product);
    atomicWrite(
      join(staging, 'AGENTS.md'),
      `${input.rules.trim()}\n\n## MetaEngineer Graph\n\nUse mg from this folder (or --product <dir>). Run mg --help for commands.\nRepos are linked under repos/. Files in graphs/ are the source of truth.\n\nRead skills/graph-create/SKILL.md to plan work; skills/graph-run/SKILL.md\nto execute; skills/graph-architecture/SKILL.md to connect existing graphs.\nMark progress with one-line notes. Attach results using mg evidence <node> "Summary"\nwith --ok or --fail and optional --link <url-or-path>, before marking reviews done\nand before opening any gate. Failed checks use --fail.\nOnly the human decides gates in the UI.\nNever bypass a human gate or decide one through files or the API.\n`,
    );
    atomicWrite(join(staging, 'CLAUDE.md'), '@AGENTS.md\n');
    for (const name of productSkills) {
      const source = skillSource(name);
      for (const folder of ['skills', '.claude/skills'])
        atomicWrite(join(staging, folder, name, 'SKILL.md'), source);
    }
    renameSync(staging, target);
    return { id: input.id, ...product };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
/** Link one more repo into an existing multirepo product. */
export function addRepo(
  dir: string,
  repo: ProductInput['repos'][number],
): Product {
  const product = readProduct(dir);
  if (product.pattern === 'monorepo')
    throw new Error('Monorepo products have exactly one repo');
  validateId(repo.name);
  if (typeof repo.path !== 'string' || !isAbsolute(repo.path))
    throw new Error('Repo path must be absolute');
  if (product.repos.some((r) => r.name === repo.name))
    throw new Error(`Repo ${repo.name} already exists`);
  const path = existsSync(repo.path)
    ? realpathSync(repo.path)
    : resolve(repo.path);
  if (product.repos.some((r) => r.path === path))
    throw new Error('Repo paths must be unique');
  checkRepo(repo);
  const link = safePath(dir, 'repos', repo.name);
  if (existsSync(link)) throw new Error(`repos/${repo.name} already exists`);
  mkdirSync(safePath(dir, 'repos'), { recursive: true });
  linkRepo(repo, link);
  const next: Product = {
    ...product,
    repos: [
      ...product.repos,
      { name: repo.name, path: realpathSync(repo.path) },
    ],
  };
  writeJson(safePath(dir, 'product.json'), next);
  return next;
}
/** Overwrite a product's copied skills with the tool's current ones. */
export function syncSkills(dir: string): string[] {
  readProduct(dir);
  for (const name of productSkills) {
    const source = skillSource(name);
    for (const folder of ['skills', '.claude/skills'])
      atomicWrite(safePath(dir, folder, name, 'SKILL.md'), source);
  }
  return [...productSkills];
}
export function findProduct(start: string, fallback?: string): string {
  let path = resolve(start);
  for (;;) {
    if (existsSync(safePath(path, 'product.json'))) {
      readProduct(path);
      return path;
    }
    const parent = dirname(path);
    if (parent === path) {
      if (fallback) {
        const dir = resolve(fallback);
        readProduct(dir);
        return dir;
      }
      throw new Error(
        'No product.json found; run inside a product, set MG_PRODUCT or use --product <dir>',
      );
    }
    path = parent;
  }
}
