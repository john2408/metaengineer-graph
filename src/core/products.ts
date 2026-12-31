import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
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
/** Real path of the deepest existing ancestor, plus the missing rest. */
function realish(path: string): string {
  const parent = dirname(path);
  if (existsSync(path)) return realpathSync(path);
  return parent === path ? path : join(realish(parent), basename(path));
}
/** Whether `child` is `parent` or inside it, compared on real paths. */
function inside(parent: string, child: string) {
  const rel = relative(realish(parent), realish(child));
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}
/** One call may not list a repo path inside another one. */
function checkOverlap(repos: ProductInput['repos']) {
  for (const [i, a] of repos.entries())
    for (const b of repos.slice(i + 1))
      if (inside(a.path, b.path) || inside(b.path, a.path))
        throw new Error(`Repo paths must not overlap: ${a.path}, ${b.path}`);
}
function checkRepo(repo: ProductInput['repos'][number], product: string) {
  if (inside(product, repo.path))
    throw new Error(`Repo path must be outside the product: ${repo.path}`);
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
    if (lstatSync(repo.path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`New repo path must not be a symlink: ${repo.path}`);
    if (existsSync(repo.path) && readdirSync(repo.path).length)
      throw new Error('New repo path must be absent or empty');
  } else throw new Error('Repo mode must be existing or new');
}
type Undo = () => void;
/** Create (for new repos) and link one repo; returns how to undo it. */
function linkRepo(repo: ProductInput['repos'][number], link: string): Undo[] {
  const undo: Undo[] = [];
  try {
    if (repo.mode === 'new') {
      const created = mkdirSync(repo.path, { recursive: true });
      const git = join(repo.path, '.git');
      undo.push(() => rmSync(created ?? git, { recursive: true, force: true }));
      execFileSync('git', ['init', '-q', repo.path], { stdio: 'pipe' });
    }
    symlinkSync(realpathSync(repo.path), link, 'dir');
    undo.push(() => unlinkSync(link));
    return undo;
  } catch (error) {
    rollback(undo);
    throw error;
  }
}
function rollback(undo: Undo[]) {
  for (const step of undo.reverse()) {
    try {
      step();
    } catch {
      /* Keep undoing the other steps. */
    }
  }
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
    checkRepo(repo, target);
  }
  checkOverlap(input.repos);
  mkdirSync(home, { recursive: true });
  const staging = safePath(home, `.tmp-${randomUUID()}`);
  mkdirSync(staging);
  const undo: Undo[] = [];
  try {
    mkdirSync(join(staging, 'repos'));
    mkdirSync(join(staging, 'graphs'));
    for (const repo of input.repos)
      undo.push(...linkRepo(repo, join(staging, 'repos', repo.name)));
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
  } catch (error) {
    rollback(undo);
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
/** Link more repos into an existing multirepo product, all or nothing. */
export function addRepos(dir: string, repos: ProductInput['repos']): Product {
  const product = readProduct(dir);
  if (product.pattern === 'monorepo')
    throw new Error('Monorepo products have exactly one repo');
  if (!repos.length) throw new Error('No repos to add');
  const names = new Set(product.repos.map((r) => r.name));
  const paths = new Set(product.repos.map((r) => r.path));
  for (const repo of repos) {
    validateId(repo.name);
    if (typeof repo.path !== 'string' || !isAbsolute(repo.path))
      throw new Error('Repo path must be absolute');
    if (names.has(repo.name))
      throw new Error(`Repo ${repo.name} already exists`);
    names.add(repo.name);
    const path = realish(repo.path);
    if (paths.has(path)) throw new Error('Repo paths must be unique');
    paths.add(path);
    for (const known of product.repos)
      if (inside(known.path, repo.path) || inside(repo.path, known.path))
        throw new Error(
          `Repo paths must not overlap: ${known.path}, ${repo.path}`,
        );
    checkRepo(repo, dir);
    if (lstatSync(safePath(dir, 'repos', repo.name), { throwIfNoEntry: false }))
      throw new Error(`repos/${repo.name} already exists`);
  }
  checkOverlap(repos);
  mkdirSync(safePath(dir, 'repos'), { recursive: true });
  const undo: Undo[] = [];
  try {
    for (const repo of repos)
      undo.push(...linkRepo(repo, safePath(dir, 'repos', repo.name)));
    const next: Product = {
      ...product,
      repos: [
        ...product.repos,
        ...repos.map((r) => ({ name: r.name, path: realpathSync(r.path) })),
      ],
    };
    writeJson(safePath(dir, 'product.json'), next);
    return next;
  } catch (error) {
    rollback(undo);
    throw error;
  }
}
export function addRepo(dir: string, repo: ProductInput['repos'][number]) {
  return addRepos(dir, [repo]);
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
