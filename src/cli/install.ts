import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  liveServerState,
  observeLock,
  serverStatus,
  withFileLock,
} from '../core/server.js';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// dist/cli/install.js and src/cli/install.ts both sit two levels below the
// package root.
export const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

type Manifest = {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

function manifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

export function packageVersion(root = packageRoot) {
  return manifest(root).version;
}

/** The node_modules directory the package was installed into, if any. */
function installedIn(root: string) {
  const parent = dirname(resolve(root));
  if (basename(parent) === 'node_modules') return parent;
  // A scoped package: node_modules/@scope/name.
  const grand = dirname(parent);
  if (basename(parent).startsWith('@') && basename(grand) === 'node_modules')
    return grand;
  return undefined;
}

/** Node's lookup: <dir>/node_modules/<name>, then each parent directory. */
function findDependency(from: string, name: string) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

const inside = (dir: string, parent: string) =>
  dir === parent || dir.startsWith(parent + sep);

/**
 * The package and the runtime dependencies it resolves (dependencies and the
 * optional ones that installed), as directories to copy into one flat
 * node_modules. Dependencies nested below a copied directory come with it.
 */
export function runtimeClosure(packageDir: string) {
  const root = resolve(packageDir);
  const copies = new Map<string, string>([[manifest(root).name, root]]);
  const queue = [root];
  while (queue.length) {
    const dir = queue.shift()!;
    const { dependencies = {}, optionalDependencies = {} } = manifest(dir);
    const names = new Set([
      ...Object.keys(dependencies),
      ...Object.keys(optionalDependencies),
    ]);
    for (const name of names) {
      const found = findDependency(dir, name);
      if (!found) {
        if (name in optionalDependencies) continue;
        throw new Error(`${manifest(dir).name} needs ${name}, not installed`);
      }
      if ([...copies.values()].some((copied) => inside(found, copied)))
        continue;
      const taken = copies.get(name);
      if (taken && taken !== found)
        throw new Error(`two copies of ${name}: ${taken} and ${found}`);
      copies.set(name, found);
      queue.push(found);
    }
  }
  return copies;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function shimScript(version: string, node: string, entry: string) {
  return `#!/bin/sh
# Written by mg install (metaengineer-graph ${version}). Run mg install again
# from a newer release to update.
NODE=${shellQuote(node)}
[ -x "$NODE" ] || NODE=node
exec "$NODE" ${shellQuote(entry)} "$@"
`;
}

export type InstallResult = {
  version: string;
  shim: string;
  /** Where the shim runs mg from. */
  root: string;
  /** False when mg runs from a checkout, which the shim points at in place. */
  copied: boolean;
  /** A running server for this home that still runs another copy. */
  restart?: { pid: number; root?: string };
};

/** Copies `mg install --prune` keeps besides the shim's: the newest ones. */
export const keepCopies = 2;

/**
 * Writes a stable mg to <home>/bin. From an installed package (npx, npm
 * install) it first copies the package and its runtime dependencies to a new
 * <home>/lib/<version>-<id>, so the shim survives an npx cache clean-up; from
 * a checkout it points at the checkout.
 *
 * One install at a time per home (lib/.install.lock). The copy is staged and
 * renamed to a fresh name and the shim swapped atomically, so the shim only
 * ever points at a complete copy and an interrupted install keeps the
 * previous mg. It never deletes a previous copy (a server may still run
 * from it) and never stops a server, only reports one; see prune().
 */
export async function install(
  home: string,
  root = packageRoot,
  node = process.execPath,
  hooks: { beforeShim?: () => void | Promise<void> } = {},
): Promise<InstallResult> {
  const version = packageVersion(root);
  const { name } = manifest(root);
  const copied = installedIn(root) !== undefined;
  const lib = join(home, 'lib');
  mkdirSync(lib, { recursive: true });
  const result = await withFileLock(
    join(lib, '.install.lock'),
    async () => {
      let target = resolve(root);
      let final: string | undefined;
      if (copied) {
        // Under the lock no other install is staging: leftovers are stale.
        for (const entry of readdirSync(lib))
          if (entry.startsWith('.') && entry.endsWith('.tmp'))
            rmSync(join(lib, entry), { recursive: true, force: true });
        // The stamp orders copies for pruning; it grows even within one ms.
        const stamp = Math.max(
          Date.now(),
          ...listCopies(lib).map((copy) => copy.stamp + 1),
        );
        const id = `${stamp}-${randomBytes(4).toString('hex')}`;
        final = join(lib, `${version}-${id}`);
        const temp = join(lib, `.${version}-${id}.tmp`);
        mkdirSync(join(temp, 'node_modules'), { recursive: true });
        try {
          for (const [dep, dir] of runtimeClosure(root))
            cpSync(dir, join(temp, 'node_modules', dep), {
              recursive: true,
              verbatimSymlinks: true,
            });
          renameSync(temp, final);
        } catch (error) {
          rmSync(temp, { recursive: true, force: true });
          throw error;
        }
        target = join(final, 'node_modules', name);
      }
      const entry = join(target, 'dist', 'cli', 'index.js');
      const bin = join(home, 'bin');
      const shim = join(bin, 'mg');
      const temp = `${shim}.${process.pid}.tmp`;
      try {
        if (!existsSync(entry))
          throw new Error(`${entry} is missing; run npm run build first`);
        await hooks.beforeShim?.();
        mkdirSync(bin, { recursive: true });
        writeFileSync(temp, shimScript(version, node, entry));
        chmodSync(temp, 0o755);
        renameSync(temp, shim);
      } catch (error) {
        rmSync(temp, { force: true });
        if (final) rmSync(final, { recursive: true, force: true });
        throw error;
      }
      // Old copies stay: a server may still run from one. mg install --prune
      // removes them when no server runs.
      const server = liveServerState(home);
      const serverRoot = server?.root ? resolve(server.root) : undefined;
      return {
        version,
        shim,
        root: target,
        copied,
        ...(server && serverRoot !== target
          ? { restart: { pid: server.pid, root: serverRoot } }
          : {}),
      };
    },
    120_000,
    'another mg install',
  );
  return result;
}

/** Copies in <lib>, newest first (by the stamp in their name). */
function listCopies(lib: string) {
  return readdirSync(lib)
    .map((entry) => ({
      dir: join(lib, entry),
      stamp: Number(/^\d[^/]*-(\d+)-[0-9a-f]{8}$/.exec(entry)?.[1]),
    }))
    .filter((copy) => Number.isSafeInteger(copy.stamp))
    .sort((a, b) => b.stamp - a.stamp);
}

/** The copy directory the shim in <home>/bin runs, if it is one in <lib>. */
function shimCopy(home: string) {
  try {
    const shim = readFileSync(join(home, 'bin', 'mg'), 'utf8');
    const entry = /^exec "\$NODE" '((?:[^']|'\\'')*)'/m.exec(shim)?.[1];
    if (!entry) return undefined;
    const path = entry.replace(/'\\''/g, "'");
    const lib = join(home, 'lib');
    return inside(path, lib)
      ? join(lib, path.slice(lib.length + 1).split(sep)[0])
      : undefined;
  } catch {
    return undefined;
  }
}

export type PruneResult = { kept: string[]; removed: string[] };

/**
 * Removes old copies in <home>/lib: keeps the newest `keepCopies` and the one
 * the shim runs. It refuses while any server for the home runs, answers or
 * not, or is starting, because that server may run an old copy; it never
 * stops one. Holds the install lock, so no install runs meanwhile.
 */
export async function prune(home: string): Promise<PruneResult> {
  const lib = join(home, 'lib');
  mkdirSync(lib, { recursive: true });
  const refuse = (what: string) => {
    throw new Error(
      `${what} for ${home}; stop it first, then run mg install --prune`,
    );
  };
  return withFileLock(
    join(lib, '.install.lock'),
    async () => {
      const found = await serverStatus(home);
      if (found.status !== 'absent')
        refuse(`a server (pid ${found.state.pid}) is ${found.status}`);
      const starting = observeLock(join(home, '.server.lock'));
      if (
        starting &&
        (starting.pid === undefined || liveServerPid(starting.pid))
      )
        refuse('a server is starting');
      const current = shimCopy(home);
      const kept: string[] = [];
      const removed: string[] = [];
      listCopies(lib).forEach(({ dir }, index) => {
        if (index < keepCopies || dir === current) kept.push(dir);
        else {
          rmSync(dir, { recursive: true, force: true });
          removed.push(dir);
        }
      });
      return { kept, removed };
    },
    120_000,
    'another mg install',
  );
}

function liveServerPid(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
