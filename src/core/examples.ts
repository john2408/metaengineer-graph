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

export const exampleNames = [
  'bike-shop',
  'swarm-demo',
  'bike-shop-live',
] as const;

// site: the repository's first commit; base: files added on top of it;
// items: swarm item files copied into the product.
const examples = {
  'bike-shop': {
    title: 'Bike shop demo',
    repo: 'bike-shop-site',
    graph: 'bike-shop-site',
    site: 'bike-shop/site',
    commit: 'Bike shop demo site',
    rules:
      'A finished bicycle-shop example. The graph preserves the original run and reviews.',
    items: [],
  },
  'swarm-demo': {
    title: 'Offline swarm demo',
    repo: 'swarm-demo-site',
    graph: 'swarm-demo',
    site: 'swarm-demo/site',
    commit: 'Swarm demo site',
    rules:
      'Offline fake workers deliver branches. Stop at the existing human gate before any ordinary merge.',
    items: ['swarm-items.json'],
  },
  'bike-shop-live': {
    title: 'Bike shop goes live',
    repo: 'bike-shop-live-site',
    graph: 'bike-shop-live',
    site: 'bike-shop/site',
    base: 'bike-shop-live/base',
    commit: 'Static bike shop site',
    rules:
      'Fake data only. Workers deliver migrations, API and pages on branches; humans decide every gate before migrations are applied or anything is merged.',
    items: ['schema-items.json', 'build-items.json'],
  },
} as const;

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
  const example: (typeof examples)[keyof typeof examples] =
    examples[name as keyof typeof examples];
  const { title, repo: repoName } = example;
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
    const examplesDir = join(source, '..');
    cpSync(join(examplesDir, example.site), repoDir, { recursive: true });
    if ('base' in example)
      for (const file of readdirSync(join(examplesDir, example.base)))
        // npm drops dotfiles like .gitignore from packages: they ship without the dot.
        cpSync(
          join(examplesDir, example.base, file),
          join(repoDir, file === 'gitignore' ? '.gitignore' : file),
        );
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
      example.commit,
    );
    const product = createProduct(home, {
      id,
      name: title,
      pattern: 'monorepo',
      repos: [{ name: repoName, path: repoDir, mode: 'existing' }],
      rules: example.rules,
    });
    productCreated = true;
    for (const { file, content } of graphFiles)
      atomicWrite(join(target, 'graphs', file), content);
    for (const file of example.items)
      atomicWrite(join(target, file), readFileSync(join(source, file), 'utf8'));
    useGraph(target, example.graph);
    return product;
  } catch (error) {
    if (productCreated) rmSync(target, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    throw error;
  }
}
