import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installExample } from '../src/core/examples.js';
import { currentGraph, readGraph } from '../src/core/graphs.js';
import { listProducts } from '../src/core/products.js';
import { fixture } from './helpers.js';

let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
});
afterEach(() => {
  f.cleanup();
  vi.unstubAllEnvs();
});

it('installs a listed product with the finished graph, linked site, skills and one git commit', () => {
  const product = installExample(f.home, 'bike-shop');
  const dir = join(f.home, 'bike-shop');
  const repo = join(f.home, '_repos', 'bike-shop-site');
  expect(product).toMatchObject({
    id: 'bike-shop',
    pattern: 'monorepo',
    repos: [{ name: 'bike-shop-site', path: repo }],
  });
  expect(listProducts(f.home)).toEqual([product]);
  expect(realpathSync(join(dir, 'repos/bike-shop-site'))).toBe(repo);
  expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
  expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain(
    'MetaEngineer Graph',
  );
  for (const folder of ['skills', '.claude/skills'])
    expect(existsSync(join(dir, folder, 'graph-run/SKILL.md'))).toBe(true);
  expect(currentGraph(dir)).toBe('bike-shop-site');
  const graph = readGraph(dir, 'bike-shop-site');
  expect(Object.values(graph.nodes).map((n) => n.status)).toEqual(
    Array(10).fill('done'),
  );
  expect(graph.events).toHaveLength(53);
  expect(JSON.stringify(graph)).not.toContain('website-demo');
  expect(graph.nodes.plan.evidence![0]).toMatchObject({
    link: 'repos/bike-shop-site/docs/PLAN.md',
    session: expect.any(String),
  });
  expect(existsSync(join(dir, graph.nodes.plan.evidence![0].link!))).toBe(true);
  expect(readFileSync(join(repo, 'img/photos/hero.jpg'))).toEqual(
    readFileSync('examples/bike-shop/site/img/photos/hero.jpg'),
  );
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  expect(git('rev-parse', '--show-toplevel')).toBe(repo);
  expect(git('rev-list', '--count', 'HEAD')).toBe('1');
  expect(git('log', '-1', '--format=%s')).toBe('Bike shop demo site');
  expect(git('status', '--porcelain')).toBe('');
});

it('supports a custom product id and repository directory', () => {
  const repoDir = join(f.root, 'custom site');
  const result = installExample(f.home, 'bike-shop', {
    id: 'my-demo',
    repoDir,
  });
  expect(result).toMatchObject({
    id: 'my-demo',
    repos: [{ name: 'bike-shop-site', path: repoDir }],
  });
  expect(currentGraph(join(f.home, 'my-demo'))).toBe('bike-shop-site');
});

it('keeps the product discoverable when a custom repo is directly under home', () => {
  const product = installExample(f.home, 'bike-shop', {
    repoDir: join(f.home, 'custom-site'),
  });
  expect(listProducts(f.home)).toEqual([product]);
});

it('refuses existing products and repositories without changing them', () => {
  installExample(f.home, 'bike-shop');
  const dir = join(f.home, 'bike-shop');
  const before = readFileSync(join(dir, 'product.json'), 'utf8');
  expect(() =>
    installExample(f.home, 'bike-shop', { repoDir: join(f.root, 'unused') }),
  ).toThrow(/Product already exists/);
  expect(readFileSync(join(dir, 'product.json'), 'utf8')).toBe(before);
  expect(existsSync(join(f.root, 'unused'))).toBe(false);
  const repoDir = join(f.root, 'occupied');
  mkdirSync(repoDir);
  writeFileSync(join(repoDir, 'keep'), 'original');
  expect(() =>
    installExample(f.home, 'bike-shop', { id: 'other', repoDir }),
  ).toThrow(/Repo directory already exists/);
  expect(readFileSync(join(repoDir, 'keep'), 'utf8')).toBe('original');
  expect(existsSync(join(f.home, 'other'))).toBe(false);
});

it('rejects unknown examples, invalid ids and repositories inside the product before writing', () => {
  expect(() => installExample(f.home, '../bad')).toThrow(/Unknown example/);
  expect(() => installExample(f.home, 'bike-shop', { id: '../bad' })).toThrow(
    /Invalid id/,
  );
  expect(() =>
    installExample(f.home, 'bike-shop', {
      repoDir: join(f.home, 'bike-shop', 'repo'),
    }),
  ).toThrow(/outside the product/);
  expect(existsSync(f.home)).toBe(false);
});

it('explains missing git before creating a product or repository', () => {
  vi.stubEnv('PATH', join(f.root, 'no-git'));
  expect(() => installExample(f.home, 'bike-shop')).toThrow(/Git is required/);
  expect(existsSync(f.home)).toBe(false);
});

it('installs the offline swarm demo without overwriting products or repos', () => {
  const product = installExample(f.home, 'swarm-demo');
  const dir = join(f.home, product.id);
  expect(currentGraph(dir)).toBe('swarm-demo');
  const graph = readGraph(dir, 'swarm-demo');
  expect(graph.nodes['work-items'].swarm).toMatchObject({
    items: 'file:swarm-items.json',
    harnesses: ['fake'],
    max: 3,
  });
  expect(graph.nodes.approve).toMatchObject({
    owner: 'human',
    status: 'pending',
  });
  expect(
    JSON.parse(readFileSync(join(dir, 'swarm-items.json'), 'utf8')),
  ).toHaveLength(3);
  expect(existsSync(join(product.repos[0].path, 'index.html'))).toBe(true);
  const before = readFileSync(join(dir, 'product.json'), 'utf8');
  expect(() => installExample(f.home, 'swarm-demo')).toThrow(/already exists/);
  expect(readFileSync(join(dir, 'product.json'), 'utf8')).toBe(before);
  expect(() =>
    installExample(f.home, 'swarm-demo', {
      id: 'other',
      repoDir: product.repos[0].path,
    }),
  ).toThrow(/already exists/);
  expect(existsSync(join(f.home, 'other'))).toBe(false);
});
