import { execFile, execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isMissing, safePath, text, validateId } from './files.js';
import { readProduct } from './products.js';
import { assertNoLiveWorktree } from './work.js';
import type { SessionWorktree } from './types.js';

export function sessionSlug(title: string) {
  text(title, 'Session title', true);
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 48)
      .replace(/^-+|-+$/g, '') || 'work'
  );
}
export function linkedRepo(dir: string, name?: string) {
  const product = readProduct(dir);
  const repo =
    name === undefined
      ? product.repos[0]
      : product.repos.find((r) => r.name === name);
  if (!repo) throw new Error('Unknown repository');
  validateId(repo.name);
  // Only the registered repos/ link may cross the product boundary.
  const path = realpathSync(join(safePath(dir, 'repos'), repo.name));
  if (path !== realpathSync(repo.path))
    throw new Error('Repository link does not match product');
  return { name: repo.name, path };
}
function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    // Checking out a large repository can take a while.
    timeout: args[0] === 'worktree' ? 120_000 : 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
export function refExists(repo: string, ref: string) {
  try {
    git(repo, 'show-ref', '--verify', '--quiet', ref);
    return true;
  } catch {
    return false;
  }
}
const REGULAR = /^100(644|755) blob ([0-9a-f]+)$/;
const FETCH_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
/** Run git without blocking the event loop. Rejects on a non-zero exit. */
function gitAsync(
  repo: string,
  args: string[],
  input?: string,
  maxBuffer = 8 * 1024 * 1024,
  timeout = 10_000,
) {
  return new Promise<Buffer>((resolveRun, reject) => {
    const child = execFile(
      'git',
      ['-C', repo, ...args],
      {
        encoding: 'buffer',
        timeout,
        maxBuffer,
        env: FETCH_ENV,
      },
      (error, stdout) => (error ? reject(error) : resolveRun(stdout)),
    );
    child.stdin?.end(input);
  });
}
// The remote's default branch as reported by the remote itself, for repos
// without origin/HEAD (common after `git remote add`). In memory only.
const remoteDefaults = new Map<string, string>();
/**
 * The repo's default branch: origin/HEAD, else what the remote reported,
 * else origin/main or origin/master, else the checkout's branch. `remote`
 * says whether origin has it. Undefined for a detached checkout without a
 * remote default.
 */
export function defaultBranch(
  repoPath: string,
): { name: string; remote: boolean } | undefined {
  try {
    const head = git(
      repoPath,
      'symbolic-ref',
      '--short',
      'refs/remotes/origin/HEAD',
    ).replace(/^origin\//, '');
    if (head) return { name: head, remote: true };
  } catch {
    /* origin/HEAD is often unset after `git remote add`. */
  }
  const reported = remoteDefaults.get(repoPath);
  for (const name of [reported, 'main', 'master'])
    if (name && refExists(repoPath, `refs/remotes/origin/${name}`))
      return { name, remote: true };
  try {
    const name = git(repoPath, 'symbolic-ref', '--short', 'HEAD');
    return {
      name,
      remote: refExists(repoPath, `refs/remotes/origin/${name}`),
    };
  } catch {
    return undefined;
  }
}
const fetches = new Map<
  string,
  { startedAt: number; okAt: number; running?: Promise<void> }
>();
function fetchState(repoPath: string) {
  let state = fetches.get(repoPath);
  if (!state) fetches.set(repoPath, (state = { startedAt: 0, okAt: 0 }));
  return state;
}
/**
 * Fetch the default branch in the background, at most once per `maxAge` and
 * never twice at the same time. Learns the remote's default branch when
 * origin/HEAD is missing. Offline or failed fetches resolve quietly.
 */
export function refreshRemote(repoPath: string, maxAge: number) {
  const state = fetchState(repoPath);
  if (state.running) return state.running;
  if (Date.now() - state.startedAt < maxAge) return Promise.resolve();
  state.startedAt = Date.now();
  state.running = (async () => {
    try {
      let name: string | undefined;
      if (!refExists(repoPath, 'refs/remotes/origin/HEAD')) {
        const out = (
          await gitAsync(repoPath, ['ls-remote', '--symref', 'origin', 'HEAD'])
        ).toString();
        name = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out)?.[1];
        if (name) remoteDefaults.set(repoPath, name);
      }
      // Fetch the reported default even before a tracking ref exists for it;
      // the fetch creates origin/<name>.
      name ??= defaultBranch(repoPath)?.name;
      if (!name) return;
      // An explicit refspec creates origin/<name> even when the configured
      // fetch mapping (e.g. a single-branch clone) would not.
      await gitAsync(repoPath, [
        'fetch',
        '--quiet',
        'origin',
        `+refs/heads/${name}:refs/remotes/origin/${name}`,
      ]);
      state.okAt = Date.now();
    } catch {
      /* Offline repos use their cached ref. */
    }
  })().finally(() => {
    state.running = undefined;
  });
  return state.running;
}
/**
 * The freshest commit to branch from: origin/<default>, fetched now unless a
 * fetch *succeeded* within `maxAge` (the cached ref offline), else the local
 * branch.
 */
export function freshBase(repoPath: string, maxAge = 0) {
  const branch = defaultBranch(repoPath);
  if (!branch)
    throw new Error('Repository has no default branch to start from');
  const state = fetchState(repoPath);
  if (Date.now() - state.okAt >= maxAge) {
    try {
      execFileSync('git', ['-C', repoPath, 'fetch', 'origin', branch.name], {
        timeout: 10_000,
        stdio: 'ignore',
        env: FETCH_ENV,
      });
      state.okAt = Date.now();
    } catch {
      /* Offline repos use their cached ref. */
    }
  }
  return refExists(repoPath, `refs/remotes/origin/${branch.name}`)
    ? `origin/${branch.name}`
    : branch.name;
}
const TEMPLATE_FILE = /\.(template\.json|mmd)$/;
export const MAX_TEMPLATE_BYTES = 256 * 1024;
/**
 * Template files directly inside `dir` at an immutable commit, read without
 * blocking: regular blobs ending in .template.json or .mmd (other files are
 * ignored), plus the names of template files that are not regular files
 * (symlinks, trees, submodules), which callers must refuse. Rejects when the
 * tree cannot be read, so a failure is never mistaken for an empty folder.
 */
export async function readTreeFiles(
  repoPath: string,
  commit: string,
  dir: string,
) {
  const out = (
    await gitAsync(repoPath, ['ls-tree', '-z', '-l', commit, '--', `${dir}/`])
  ).toString();
  const blobs: { name: string; sha: string; size: number }[] = [];
  const refused = new Set<string>();
  for (const entry of out.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const name = entry.slice(tab + 1).slice(dir.length + 1);
    if (!TEMPLATE_FILE.test(name)) continue;
    // `-l` adds the size: "<mode> <type> <sha> <size>".
    const [mode, type, sha, size] = entry.slice(0, tab).split(/\s+/);
    if (!REGULAR.test(`${mode} ${type} ${sha}`)) refused.add(name);
    else if (Number(size) > MAX_TEMPLATE_BYTES)
      throw new Error(`Template file is too large: ${name}`);
    else blobs.push({ name, sha, size: Number(size) });
  }
  const files = new Map<string, string>();
  // Read contents in chunks of at most ~4 MiB, one process per chunk:
  // `<sha> blob <size>\n<bytes>\n` per object.
  const CHUNK = 4 * 1024 * 1024;
  for (let i = 0; i < blobs.length;) {
    const chunk: typeof blobs = [];
    let bytes = 0;
    while (
      i < blobs.length &&
      (!chunk.length || bytes + blobs[i].size <= CHUNK)
    ) {
      bytes += blobs[i].size;
      chunk.push(blobs[i++]);
    }
    const batch = await gitAsync(
      repoPath,
      ['cat-file', '--batch'],
      chunk.map((b) => b.sha).join('\n') + '\n',
      // Contents plus one short header line per object.
      bytes + chunk.length * 128,
    );
    for (const [name, content] of parseBatch(batch, chunk, commit))
      files.set(name, content);
  }
  return { files, refused };
}
/**
 * The object a ref points at, without requiring that object to exist (a
 * corrupt or partial repo still reports it). Undefined if there is no ref.
 */
export function refTarget(repo: string, ref: string) {
  try {
    return git(repo, 'rev-parse', '--verify', '--quiet', ref) || undefined;
  } catch {
    return undefined;
  }
}
/**
 * Parse `git cat-file --batch` output for exactly these blobs, in order:
 * `<sha> blob <size>\n<size bytes>\n` each, nothing else. Anything that does
 * not match (missing objects, other sizes, truncation, extra bytes) throws.
 */
export function parseBatch(
  batch: Buffer,
  blobs: { name: string; sha: string; size: number }[],
  commit: string,
) {
  const out = new Map<string, string>();
  let at = 0;
  for (const blob of blobs) {
    const fail = () => {
      throw new Error(`Could not read ${blob.name} at ${commit}`);
    };
    const eol = batch.indexOf(10, at);
    if (eol < 0) fail();
    const header = batch.subarray(at, eol).toString().split(' ');
    if (
      header.length !== 3 ||
      header[0] !== blob.sha ||
      header[1] !== 'blob' ||
      header[2] !== String(blob.size)
    )
      fail();
    const end = eol + 1 + blob.size;
    if (end >= batch.length || batch[end] !== 10) fail();
    out.set(blob.name, batch.subarray(eol + 1, end).toString());
    at = end + 1;
  }
  if (at !== batch.length)
    throw new Error(`Unexpected output reading templates at ${commit}`);
  return out;
}
/** Resolve a ref to its commit SHA, or undefined (e.g. an unborn branch). */
export function commitOf(repoPath: string, ref: string) {
  try {
    return git(repoPath, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  } catch {
    return undefined;
  }
}
export function createWorktree(
  dir: string,
  title: string,
  repoName?: string,
  branchPrefix = 'work/',
): SessionWorktree {
  const worktree = planWorktree(dir, title, repoName, branchPrefix);
  git(
    linkedRepo(dir, worktree.repo).path,
    'worktree',
    'add',
    worktree.path,
    '-b',
    worktree.branch,
    worktree.base,
  );
  return worktree;
}
/**
 * Choose a free folder and branch and prepare the repo for them (the
 * `.worktrees/` exclude), without creating the worktree. `baseMaxAge` is
 * passed to freshBase; Infinity never fetches (callers fetched already).
 */
export function planWorktree(
  dir: string,
  title: string,
  repoName?: string,
  branchPrefix = 'work/',
  baseMaxAge = 120_000,
): SessionWorktree {
  const repo = linkedRepo(dir, repoName);
  text(branchPrefix, 'Branch prefix');
  const root = safePath(repo.path, '.worktrees');
  const slug = sessionSlug(title);
  let unique = slug,
    suffix = 2;
  // Number the name until both its folder and its branch are free.
  while (
    existsSync(safePath(root, unique)) ||
    refExists(repo.path, `refs/heads/${branchPrefix}${unique}`)
  ) {
    const tail = `-${suffix++}`;
    unique = `${slug.slice(0, 48 - tail.length).replace(/-+$/, '')}${tail}`;
  }
  const path = safePath(root, unique),
    branch = `${branchPrefix}${unique}`;
  git(repo.path, 'check-ref-format', '--branch', branch);
  if (refExists(repo.path, `refs/heads/${branch}`))
    throw new Error(`Branch already exists: ${branch}`);
  // Opening New session already fetched in the background; reuse that.
  const base = freshBase(repo.path, baseMaxAge);
  try {
    git(repo.path, 'rev-parse', '--verify', `${base}^{commit}`);
  } catch {
    throw new Error(
      'Repository needs an initial commit before creating a worktree',
    );
  }
  const common = resolve(
    repo.path,
    git(repo.path, 'rev-parse', '--git-common-dir'),
  );
  const exclude = safePath(common, 'info', 'exclude');
  let content = '';
  try {
    content = readFileSync(exclude, 'utf8');
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  if (
    !content
      .split(/\r?\n/)
      .some((line) => ['/.worktrees/', '.worktrees/'].includes(line))
  ) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(
      exclude,
      `${content && !content.endsWith('\n') ? '\n' : ''}/.worktrees/\n`,
    );
  }
  mkdirSync(root, { recursive: true });
  return { repo: repo.name, path, branch, base };
}
/**
 * Create a planned worktree without blocking the event loop. Idempotent for
 * a retry after a crash: an existing folder is checked and kept; a branch
 * left without its folder is checked out again instead of created.
 */
export async function addPlannedWorktree(
  dir: string,
  worktree: SessionWorktree,
  /** Runs `git -C <repo> <args>` for the checkout itself (default: gitAsync). */
  run?: (repoPath: string, args: string[]) => Promise<void>,
) {
  const repo = worktreeLocation(dir, worktree);
  if (existsSync(worktree.path)) {
    worktreeCwd(dir, worktree);
    let branch = '(detached HEAD)';
    try {
      branch = (
        await gitAsync(worktree.path, [
          'symbolic-ref',
          '--quiet',
          '--short',
          'HEAD',
        ])
      )
        .toString()
        .trim();
    } catch (error) {
      if ((error as { code?: number }).code !== 1) throw error;
    }
    if (branch !== worktree.branch)
      throw new Error(
        `Worktree ${worktree.path} is on branch ${branch}, expected ${worktree.branch}`,
      );
    return;
  }
  await gitAsync(repo.path, ['worktree', 'prune'], undefined, undefined);
  const args = refExists(repo.path, `refs/heads/${worktree.branch}`)
    ? ['worktree', 'add', worktree.path, worktree.branch]
    : ['worktree', 'add', worktree.path, '-b', worktree.branch, worktree.base];
  if (run) await run(repo.path, args);
  else await gitAsync(repo.path, args, undefined, undefined, 120_000);
}
function worktreeLocation(dir: string, worktree: SessionWorktree) {
  const repo = linkedRepo(dir, worktree.repo);
  const slug = worktree.path.split('/').at(-1)!;
  if (
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
    !isAbsolute(worktree.path) ||
    safePath(repo.path, '.worktrees', slug) !== worktree.path
  )
    throw new Error('Invalid worktree path');
  return repo;
}
export function worktreeCwd(dir: string, worktree: SessionWorktree) {
  worktreeLocation(dir, worktree);
  // rev-parse from a missing folder must fail, never silently reopen elsewhere.
  if (
    realpathSync(git(worktree.path, 'rev-parse', '--show-toplevel')) !==
    worktree.path
  )
    throw new Error('Worktree is no longer available');
  return worktree.path;
}
/** Refuse removal that would lose work, unless forced; returns the repo. */
export function removeWorktreePreflight(
  dir: string,
  worktree: SessionWorktree,
  force = false,
) {
  const repo = linkedRepo(dir, worktree.repo);
  assertNoLiveWorktree(dir, worktree.path);
  const cwd = worktreeCwd(dir, worktree);
  // git refuses a locked worktree even with --force; find out before
  // anything else (such as ending its terminal) happens.
  // -z: paths may contain newlines. Records are NUL-terminated lines, with
  // an empty line between worktrees.
  const records: string[][] = [[]];
  for (const line of git(
    repo.path,
    'worktree',
    'list',
    '--porcelain',
    '-z',
  ).split('\0'))
    if (line) records.at(-1)!.push(line);
    else records.push([]);
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  if (
    records.some((record) => {
      const path = record.find((l) => l.startsWith('worktree '))?.slice(9);
      return (
        path !== undefined &&
        real(path) === real(cwd ?? worktree.path) &&
        record.some((l) => l === 'locked' || l.startsWith('locked '))
      );
    })
  )
    throw new Error(
      `Worktree is locked; unlock it first: git worktree unlock ${worktree.path}`,
    );
  if (!force) {
    // Untracked files count even when status.showUntrackedFiles hides them.
    if (git(worktree.path, 'status', '--porcelain', '--untracked-files=all'))
      throw new Error('Worktree has uncommitted changes');
    if (
      git(
        worktree.path,
        'rev-list',
        'HEAD',
        '--not',
        worktree.base,
        '--remotes',
      )
    )
      throw new Error('Worktree branch has commits not on base and not pushed');
    // As git worktree remove does: once a submodule was initialized (its
    // modules folder stays after deinit), removal needs --force.
    if (
      existsSync(
        join(git(worktree.path, 'rev-parse', '--absolute-git-dir'), 'modules'),
      ) ||
      (existsSync(join(worktree.path, '.gitmodules')) &&
        git(worktree.path, 'submodule', 'status', '--recursive')
          .split('\n')
          .some((line) => line && !line.startsWith('-')))
    )
      throw new Error(
        'Worktree has initialized submodules; tick discard to remove it',
      );
  }
  return repo;
}
export function removeWorktree(
  dir: string,
  worktree: SessionWorktree,
  force = false,
) {
  const repo = removeWorktreePreflight(dir, worktree, force);
  git(
    repo.path,
    'worktree',
    'remove',
    ...(force ? ['--force'] : []),
    worktree.path,
  );
}
