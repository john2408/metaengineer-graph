import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import type { DirectoryEntry, DirectoryListing } from '../core/types.js';

async function isGitRepo(path: string) {
  try {
    const info = await stat(join(path, '.git'));
    return info.isFile() || info.isDirectory();
  } catch {
    return false;
  }
}

export async function listDirectories(
  requestedPath = homedir(),
  hidden = false,
): Promise<DirectoryListing> {
  if (!isAbsolute(requestedPath)) throw new Error('Path must be absolute');
  const path = await realpath(requestedPath);
  const children = (await readdir(path, { withFileTypes: true }))
    .filter((entry) => hidden || !entry.name.startsWith('.'))
    .sort(
      (a, b) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
        a.name.localeCompare(b.name),
    );
  const entries: DirectoryEntry[] = [];
  let truncated = false;
  for (const child of children) {
    let target = join(path, child.name);
    const isSymlink = child.isSymbolicLink();
    if (isSymlink) {
      try {
        target = await realpath(target);
        if (!(await stat(target)).isDirectory()) continue;
      } catch {
        // Broken, looping or inaccessible links cannot be browsed.
        continue;
      }
    } else if (!child.isDirectory()) continue;
    if (entries.length === 500) {
      truncated = true;
      break;
    }
    entries.push({
      name: child.name,
      path: target,
      isSymlink,
      isGitRepo: false,
    });
  }
  await Promise.all(
    entries.map(async (entry) => {
      entry.isGitRepo = await isGitRepo(entry.path);
    }),
  );
  const parent = dirname(path);
  return {
    path,
    parent: parent === path ? null : parent,
    home: homedir(),
    isGitRepo: await isGitRepo(path),
    entries,
    truncated,
  };
}
