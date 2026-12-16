import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { readProduct } from '../core/products.js';
import type { FileContent, FileListing } from '../core/types.js';

const MAX_BYTES = 1024 * 1024;
const hidden = (path: string) =>
  path
    .split(/[\\/]/)
    .some((part) => part === '.git' || part === 'node_modules');
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  );
};
export class FileAccessError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
const forbidden = () =>
  new FileAccessError(
    'Forbidden: path is outside the product or registered repos, or is hidden',
    403,
  );

// Validate both the requested path and its canonical target. Registered repo
// links are the only intentional way out of the product's own directory.
export async function resolveProductFile(
  dir: string,
  input: string,
  allowMissing = false,
) {
  if (input.includes('\0') || hidden(input)) throw forbidden();
  const root = await realpath(dir);
  const repos = (
    await Promise.all(
      readProduct(dir).repos.map(async (repo) => {
        try {
          return { ...repo, root: await realpath(repo.path) };
        } catch {
          return null;
        } // A disconnected repo must not hide the product.
      }),
    )
  ).filter((repo) => repo !== null);
  const roots = [root, ...repos.map((repo) => repo.root)];
  const requested = resolve(root, input);
  if (!isAbsolute(input) && !inside(root, requested)) throw forbidden();
  let target: string;
  try {
    target = await realpath(requested);
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      let parent = dirname(requested);
      for (;;) {
        try {
          target = resolve(await realpath(parent), relative(parent, requested));
          break;
        } catch (error) {
          if (
            (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
            dirname(parent) === parent
          )
            throw error;
          parent = dirname(parent);
        }
      }
    } else {
      if (!roots.some((base) => inside(base, requested))) throw forbidden();
      throw error;
    }
  }
  if (hidden(target) || !roots.some((base) => inside(base, target)))
    throw forbidden();
  let path = relative(root, requested).split(sep).join('/');
  if (isAbsolute(input)) {
    if (inside(root, target))
      path = relative(root, target).split(sep).join('/');
    else {
      const repo = repos.find((repo) => inside(repo.root, target))!;
      const suffix = relative(repo.root, target).split(sep).join('/');
      path = `repos/${repo.name}${suffix ? `/${suffix}` : ''}`;
    }
  }
  return { target, path };
}
export async function listProductFiles(
  dir: string,
  input: string,
): Promise<FileListing> {
  const { target, path } = await resolveProductFile(dir, input);
  if (!(await stat(target)).isDirectory())
    throw new FileAccessError('Path must point to a directory', 400);
  const entries = await readdir(target);
  const safe = await Promise.all(
    entries
      .filter((name) => !hidden(name))
      .map(async (name) => {
        try {
          const child = path ? `${path}/${name}` : name;
          const { target } = await resolveProductFile(dir, child);
          const info = await stat(target);
          if (!info.isDirectory() && !info.isFile()) return null;
          return {
            name,
            path: child,
            kind: info.isDirectory()
              ? ('directory' as const)
              : ('file' as const),
          };
        } catch {
          return null;
        } // Broken, unreadable and escaping links stay hidden.
      }),
  );
  return {
    path,
    entries: safe
      .filter((entry) => entry !== null)
      .sort(
        (a, b) =>
          Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      ),
  };
}
export async function readProductFile(
  dir: string,
  input: string,
): Promise<FileContent> {
  const { target, path } = await resolveProductFile(dir, input);
  // Read a bounded buffer even if the file grows between stat and read.
  const before = await stat(target);
  if (!before.isFile())
    throw new FileAccessError('Path must point to a regular file', 400);
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    // Opening a validated filename is insufficient: a parent may have been
    // replaced since realpath/stat. Pin the opened inode to the checked file,
    // then revalidate containment before reading a single byte.
    const verified = await resolveProductFile(dir, input);
    const current = await stat(verified.target);
    if (
      verified.target !== target ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.dev !== current.dev ||
      info.ino !== current.ino
    )
      throw forbidden();
    if (!info.isFile())
      throw new FileAccessError('Path must point to a regular file', 400);
    const meta = {
      path,
      size: info.size,
      modifiedAt: info.mtime.toISOString(),
    };
    if (info.size > MAX_BYTES) return { ...meta, kind: 'too_large' };
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        length,
        buffer.length - length,
        null,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_BYTES) return { ...meta, size: length, kind: 'too_large' };
    if (buffer.subarray(0, Math.min(length, 8192)).includes(0))
      return { ...meta, kind: 'binary' };
    return {
      ...meta,
      size: length,
      kind: 'text',
      content: buffer.subarray(0, length).toString('utf8'),
    };
  } finally {
    await file.close();
  }
}

// Only the open file is polled. Resolving on every tick handles atomic saves,
// deletion/recreation and retargeted symlinks without recursive repo watchers.
export async function watchProductFile(
  dir: string,
  input: string,
  changed: () => void,
) {
  await resolveProductFile(dir, input, true);
  async function stamp() {
    try {
      const { target } = await resolveProductFile(dir, input);
      const info = await stat(target);
      return `${target}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    } catch {
      return 'unavailable';
    }
  }
  let previous = await stamp();
  let busy = false,
    stopped = false;
  const timer = setInterval(() => {
    if (busy || stopped) return;
    busy = true;
    void stamp()
      .then((next) => {
        if (!stopped && previous !== next) {
          previous = next;
          changed();
        }
      })
      .finally(() => {
        busy = false;
      });
  }, 250);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
