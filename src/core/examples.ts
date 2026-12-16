import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWrite, isMissing, safePath, text } from './files.js';
import { useGraph } from './graphs.js';
import { createProduct, productDir } from './products.js';

export const exampleNames = ['bike-shop', 'swarm-demo'] as const;

export interface ExampleOptions {
  id?: string;
  repoDir?: string;
}

export function installExample(
  home: string,
  name: string,
  opts: ExampleOptions = {},
) {
  if (!exampleNames.includes(name as (typeof exampleNames)[number]))
    throw new Error(
      `Unknown example: ${name}; available: ${exampleNames.join(', ')}`,
    );
  const swarm = name === 'swarm-demo';
  const title = swarm ? 'Offline swarm demo' : 'Bike shop demo';
  const repoName = swarm ? 'swarm-demo-site' : 'bike-shop-site';
  const id = opts.id ?? name;
  const target = productDir(home, id);
  if (existsSync(target)) throw new Error(`Product already exists: ${id}`);
  const repoDir =
    opts.repoDir === undefined
      ? safePath(home, '_repos', `${id}-site`)
      : resolve(text(opts.repoDir, 'Repo directory', true));
  if (repoDir === target || repoDir.startsWith(`${target}${sep}`))
    throw new Error('Repo directory must be outside the product directory');
  try {
    lstatSync(repoDir);
    throw new Error(`Repo directory already exists: ${repoDir}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  try {
    execFileSync('git', ['--version'], { stdio: 'pipe' });
  } catch {
    throw new Error(
      'Git is required to install examples; install git and try again',
    );
  }
  // Both src/core and dist/core are two levels below the package root.
  const source = fileURLToPath(
    new URL(`../../examples/${name}/`, import.meta.url),
  );
  const graphFiles = readdirSync(join(source, 'graphs')).map((file) => ({
    file,
    content: readFileSync(join(source, 'graphs', file), 'utf8')
      .replaceAll('website-demo-repo', 'bike-shop-site')
      .replaceAll('website-demo', id),
  }));
  mkdirSync(dirname(repoDir), { recursive: true });
  mkdirSync(repoDir);
  let productCreated = false;
  try {
    cpSync(join(source, 'site'), repoDir, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('add', '-f', '.');
    git(
      '-c',
      'user.name=MetaEngineer Graph',
      '-c',
      'user.email=demo@metaengineer-graph.local',
      '-c',
      'commit.gpgsign=false',
      '-c',
      `core.hooksPath=${join(repoDir, '.git', 'no-hooks')}`,
      'commit',
      '-q',
      '-m',
      swarm ? 'Swarm demo site' : 'Bike shop demo site',
    );
    const product = createProduct(home, {
      id,
      name: title,
      pattern: 'monorepo',
      repos: [{ name: repoName, path: repoDir, mode: 'existing' }],
      rules: swarm
        ? 'Offline fake workers deliver branches. Stop at the existing human gate before any ordinary merge.'
        : 'A finished bicycle-shop example. The graph preserves the original run and reviews.',
    });
    productCreated = true;
    for (const { file, content } of graphFiles)
      atomicWrite(join(target, 'graphs', file), content);
    if (swarm)
      atomicWrite(
        join(target, 'swarm-items.json'),
        readFileSync(join(source, 'swarm-items.json'), 'utf8'),
      );
    useGraph(target, swarm ? 'swarm-demo' : 'bike-shop-site');
    return product;
  } catch (error) {
    if (productCreated) rmSync(target, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    throw error;
  }
}
