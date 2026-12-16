import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isMissing, safePath, validateId } from './files.js';
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
function release(path: string, token: string) {
  try {
    if (fs.readFileSync(path, 'utf8') === token) fs.unlinkSync(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}
export function withGraphLock<T>(dir: string, id: string, apply: () => T): T {
  validateId(id);
  const path = safePath(dir, 'graphs', `.${id}.lock`);
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    const token = `${process.pid} ${Date.now()}`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(path, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (fd !== undefined) {
      try {
        fs.writeFileSync(fd, token);
        return apply();
      } finally {
        fs.closeSync(fd);
        release(path, token);
      }
    }
    try {
      const token = fs.readFileSync(path, 'utf8');
      const [pid, timestamp] = token.split(' ').map(Number);
      // An empty file can belong to a contender still writing its token.
      if (pid > 0 && (Date.now() - timestamp > 10000 || !alive(pid))) {
        if (fs.readFileSync(path, 'utf8') !== token) continue;
        const temp = `${path}.${randomUUID()}`;
        fs.renameSync(path, temp);
        fs.unlinkSync(temp);
        continue;
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  throw new Error(`Timed out waiting for graph lock: ${id}`);
}
