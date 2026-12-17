import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';

export function validateId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) ||
    value.length > 100
  ) {
    throw new Error(
      'Invalid id: use lowercase kebab-case, starting with a letter (max 100 characters)',
    );
  }
}
export function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}
export function noSymlink(path: string) {
  try {
    if (lstatSync(path).isSymbolicLink())
      throw new Error(`Symlink not allowed in managed storage: ${path}`);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
/** First symlinked component of an absolute path, walking from the root. */
export function symlinkedComponent(path: string): string | undefined {
  let current: string = sep;
  for (const part of resolve(path).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return current;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return undefined;
}
export function safePath(root: string, ...parts: string[]) {
  noSymlink(root);
  const target = resolve(root, ...parts);
  const rel = relative(resolve(root), target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(sep))
    throw new Error('Path outside managed storage');
  let path = resolve(root);
  for (const part of rel.split(sep).filter(Boolean)) {
    path = join(path, part);
    noSymlink(path);
  }
  return target;
}
export function atomicWrite(path: string, value: string) {
  noSymlink(path);
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.tmp-${randomUUID()}`);
  try {
    writeFileSync(temp, value, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
export function writeJson(path: string, value: unknown) {
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`);
}
export function readJson<T>(path: string): T {
  noSymlink(path);
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}
export function text(value: unknown, name: string, required = false): string {
  if (typeof value !== 'string' || (required && !value.trim()))
    throw new Error(`${name} must be ${required ? 'non-empty ' : ''}text`);
  return value;
}
export function oneLine(value: unknown, name: string): string {
  const result = text(value, name);
  if (/[\r\n]/.test(result)) throw new Error(`${name} must be one line`);
  return result;
}
