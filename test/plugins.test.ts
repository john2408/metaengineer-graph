import { afterEach, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture } from './helpers.js';

const repo = resolve(import.meta.dirname, '..');
const script = join(repo, 'scripts/sync-plugins.mjs');
const generated = [
  '.claude-plugin/plugin.json',
  '.claude-plugin/marketplace.json',
  '.codex-plugin/plugin.json',
  '.agents/plugins/marketplace.json',
  '.opencode/plugins/metaengineer-graph.js',
];
const readJson = (file: string) =>
  JSON.parse(readFileSync(join(repo, file), 'utf8'));
const sync = (root: string, ...args: string[]) =>
  spawnSync(process.execPath, [script, '--root', root, ...args], {
    encoding: 'utf8',
  });

let f: ReturnType<typeof fixture> | undefined;
afterEach(() => f?.cleanup());

function copyCheckout() {
  f = fixture();
  for (const file of ['plugin.source.json', 'package.json', 'skills'])
    cpSync(join(repo, file), join(f.root, file), { recursive: true });
  return f.root;
}

const snapshot = (root: string) =>
  generated.map((file) => readFileSync(join(root, file), 'utf8'));

it('generates the committed plugin files deterministically', () => {
  const root = copyCheckout();
  expect(sync(root).status).toBe(0);
  const first = snapshot(root);
  const again = sync(root);
  expect(again.status).toBe(0);
  expect(again.stdout).toContain('up to date');
  expect(snapshot(root)).toEqual(first);
  expect(first).toEqual(snapshot(repo));
  expect(sync(repo, '--check').status).toBe(0);
});

it('--check fails on drift and writes nothing', () => {
  const root = copyCheckout();
  expect(sync(root).status).toBe(0);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ ...pkg, version: '9.9.9' }),
  );
  rmSync(join(root, '.opencode/plugins/metaengineer-graph.js'));
  const kept = generated.slice(0, 4);
  const read = () => kept.map((file) => readFileSync(join(root, file), 'utf8'));
  const before = read();
  const result = sync(root, '--check');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('.claude-plugin/plugin.json');
  expect(result.stderr).toContain('.codex-plugin/plugin.json');
  expect(result.stderr).toContain('.opencode/plugins/metaengineer-graph.js');
  expect(result.stderr).not.toContain('marketplace.json');
  expect(read()).toEqual(before);
  expect(
    existsSync(join(root, '.opencode/plugins/metaengineer-graph.js')),
  ).toBe(false);
});

it.each([
  ['name', '../evil', 'kebab-case'],
  ['name', 'a/b', 'kebab-case'],
  ['skills', '../skills', 'relative folder'],
  ['skills', '/tmp', 'relative folder'],
  ['skills', 'missing', 'existing folder'],
  ['skills', 'outside', 'existing folder'],
])('rejects an unsafe %s %j before writing', (key, value, message) => {
  const root = copyCheckout();
  // A link to a folder outside the checkout (the temp folder's parent).
  symlinkSync(dirname(root), join(root, 'outside'));
  const file = join(root, 'plugin.source.json');
  const source = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...source, [key]: value }));
  const result = sync(root);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(existsSync(join(root, '.claude-plugin'))).toBe(false);
});

it('manifests carry the package version and point at existing skills', () => {
  const { version } = readJson('package.json');
  const skills = readdirSync(join(repo, 'skills')).sort();
  expect(skills.length).toBeGreaterThan(0);
  for (const name of skills) {
    const text = readFileSync(join(repo, 'skills', name, 'SKILL.md'), 'utf8');
    expect(text).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: .+`));
  }

  const claude = readJson('.claude-plugin/plugin.json');
  const codex = readJson('.codex-plugin/plugin.json');
  expect(claude.version).toBe(version);
  expect(codex.version).toBe(version);
  // Claude Code scans skills/ by default; Codex names it explicitly.
  expect(claude.skills).toBeUndefined();
  expect(existsSync(join(repo, codex.skills))).toBe(true);
  expect(readdirSync(join(repo, codex.skills)).sort()).toEqual(skills);

  const claudeMarket = readJson('.claude-plugin/marketplace.json');
  const codexMarket = readJson('.agents/plugins/marketplace.json');
  expect(claudeMarket.plugins).toHaveLength(1);
  expect(claudeMarket.plugins[0].name).toBe(claude.name);
  expect(codexMarket.plugins[0].name).toBe(codex.name);
  for (const path of [
    claudeMarket.plugins[0].source,
    codexMarket.plugins[0].source.path,
  ]) {
    expect(path).toBe('./');
    expect(existsSync(join(repo, path, 'skills'))).toBe(true);
  }
});

it('the OpenCode plugin registers the skills folder in place', async () => {
  const file = join(repo, '.opencode/plugins/metaengineer-graph.js');
  const plugin = (await import(pathToFileURL(file).href)).default;
  expect(plugin.id).toBe('metaengineer-graph');
  const skillsDir = join(repo, 'skills');

  // OpenCode 1.x: the config hook adds the folder once.
  const hooks = await plugin.server();
  const config: { skills?: { paths?: string[] } } = {};
  await hooks.config(config);
  await hooks.config(config);
  expect(config.skills?.paths).toEqual([skillsDir]);

  // OpenCode 2.x: setup adds each SKILL.md where it lies.
  const added: { id: string; path: string; content: string }[] = [];
  await plugin.setup({
    skill: {
      transform: async (
        edit: (editor: {
          get(id: string): unknown;
          add(s: never): void;
        }) => void,
      ) =>
        edit({
          get: (id) => (id === 'graph-run' ? {} : undefined),
          add: (skill) => added.push(skill),
        }),
    },
  });
  expect(added.map((skill) => skill.id)).toEqual(
    readdirSync(skillsDir)
      .filter((name) => name !== 'graph-run')
      .sort(),
  );
  for (const skill of added) {
    expect(skill.path).toBe(join(skillsDir, skill.id, 'SKILL.md'));
    expect(skill.content.startsWith('---')).toBe(false);
    expect(skill.content).toMatch(/^# /);
  }
});
