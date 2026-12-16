import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import {
  createWorktree,
  refreshRemote,
  removeWorktree,
} from '../src/core/worktrees.js';

let f: ReturnType<typeof fixture>, dir: string;
function git(...args: string[]) {
  return execFileSync('git', ['-C', f.repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
beforeEach(() => {
  f = fixture();
  git('checkout', '-b', 'main');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  );
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
});
afterEach(() => f.cleanup());
it('creates offline from current branch, uses unique slugs and writes exclude once', () => {
  const first = createWorktree(dir, 'Hello, world!');
  expect(first).toEqual({
    repo: 'app',
    path: join(f.repo, '.worktrees', 'hello-world'),
    branch: 'work/hello-world',
    base: 'main',
  });
  expect(createWorktree(dir, 'Hello, world!').branch).toBe(
    'work/hello-world-2',
  );
  expect(
    readFileSync(join(f.repo, '.git/info/exclude'), 'utf8').match(
      /\/\.worktrees\//g,
    ),
  ).toHaveLength(1);
  expect(existsSync(join(f.repo, '.gitignore'))).toBe(false);
  // A branch left behind without its folder is skipped, not an error.
  git('branch', 'work/taken');
  expect(createWorktree(dir, 'Taken')).toMatchObject({
    branch: 'work/taken-2',
    path: join(f.repo, '.worktrees', 'taken-2'),
  });
});
it('caps unique slugs at 48 characters and refuses directory escapes', () => {
  const first = createWorktree(dir, 'A'.repeat(80));
  const second = createWorktree(dir, 'A'.repeat(80));
  expect(first.path.split('/').at(-1)).toHaveLength(48);
  expect(second.path.split('/').at(-1)).toHaveLength(48);
  expect(second.branch).toMatch(/-2$/);
  expect(() => removeWorktree(dir, { ...first, path: f.repo }, true)).toThrow(
    /path/i,
  );
  expect(() => createWorktree(dir, 'Task', '../escape')).toThrow();
});
it('rejects symlinked worktree roots', () => {
  symlinkSync(f.root, join(f.repo, '.worktrees'));
  expect(() => createWorktree(dir, 'Escape')).toThrow(/symlink/i);
});
it('checks the actual worktree HEAD if the user switched branches', () => {
  const worktree = createWorktree(dir, 'Changed');
  execFileSync('git', ['-C', worktree.path, 'checkout', '-b', 'different']);
  execFileSync('git', [
    '-C',
    worktree.path,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Unpushed',
  ]);
  expect(() => removeWorktree(dir, worktree)).toThrow(/not.*push|unpushed/i);
});
it('prefers origin/HEAD and a cached remote ref even when fetch fails', () => {
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('checkout', '-b', 'other');
  expect(createWorktree(dir, 'Bug', 'app', 'fix/')).toMatchObject({
    base: 'origin/main',
    branch: 'fix/bug',
  });
});
it('refuses dirty or unpushed work, permits force and keeps the branch', () => {
  const worktree = createWorktree(dir, 'Dirty');
  writeFileSync(join(worktree.path, 'file.txt'), 'work');
  expect(() => removeWorktree(dir, worktree)).toThrow(/uncommitted/i);
  execFileSync('git', ['-C', worktree.path, 'add', '.']);
  execFileSync('git', [
    '-C',
    worktree.path,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'Work',
  ]);
  expect(() => removeWorktree(dir, worktree)).toThrow(/not.*push|unpushed/i);
  removeWorktree(dir, worktree, true);
  expect(existsSync(worktree.path)).toBe(false);
  expect(git('branch', '--list', worktree.branch)).toContain(worktree.branch);
});
it('removes clean worktrees and work whose commits are on a remote', () => {
  const worktree = createWorktree(dir, 'Pushed');
  execFileSync('git', [
    '-C',
    worktree.path,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Work',
  ]);
  git('update-ref', `refs/remotes/origin/${worktree.branch}`, worktree.branch);
  removeWorktree(dir, worktree);
  expect(existsSync(worktree.path)).toBe(false);
  const clean = createWorktree(dir, 'Clean');
  removeWorktree(dir, clean);
  expect(existsSync(clean.path)).toBe(false);
});
it('fetches again for a worktree when the last background fetch failed', async () => {
  const origin = join(f.root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git('remote', 'add', 'origin', join(f.root, 'missing.git'));
  // A background fetch fails (unreachable remote)...
  await refreshRemote(f.repo, 0);
  // ...then the remote becomes reachable and gains a commit.
  git('remote', 'set-url', 'origin', origin);
  git('push', '-q', 'origin', 'main');
  const clone = join(f.root, 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  execFileSync('git', [
    '-C',
    clone,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'Newer',
  ]);
  execFileSync('git', ['-C', clone, 'push', '-q', 'origin', 'main']);
  const worktree = createWorktree(dir, 'After failure');
  // A failed fetch does not count as fresh: the worktree starts from Newer.
  expect(
    execFileSync('git', ['-C', worktree.path, 'log', '-1', '--format=%s'], {
      encoding: 'utf8',
    }).trim(),
  ).toBe('Newer');
});
