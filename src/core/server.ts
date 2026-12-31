import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { atomicWrite, isMissing, noSymlink } from './files.js';

// One app server per storage home. The running server records where it
// listens so `mg serve`, `mg open` and launch commands find it. The file holds
// the startup token, so it is written owner-only (atomicWrite uses 0600).
export interface ServerState {
  pid: number;
  origin: string;
  token: string;
  startedAt: string;
}
export function serverStatePath(home: string) {
  return join(home, '.server.json');
}
export function writeServerState(home: string, state: ServerState) {
  atomicWrite(serverStatePath(home), `${JSON.stringify(state, null, 2)}\n`);
}
function readServerState(home: string): ServerState | undefined {
  const path = serverStatePath(home);
  try {
    noSymlink(path);
    const state = JSON.parse(readFileSync(path, 'utf8')) as ServerState;
    return Number.isInteger(state.pid) &&
      typeof state.origin === 'string' &&
      typeof state.token === 'string'
      ? state
      : undefined;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
/** Removes the record only if it still belongs to this server process. */
export function clearServerState(home: string, pid = process.pid) {
  if (readServerState(home)?.pid === pid)
    rmSync(serverStatePath(home), { force: true });
}
/**
 * Runs `start` holding an exclusive start lock for the home, so two
 * concurrent starts cannot both find no server and both bind. A lock whose
 * pid is dead is taken over; a live one is waited for.
 */
export async function withStartLock<T>(
  home: string,
  start: () => Promise<T>,
  timeoutMs = 30_000,
): Promise<T> {
  mkdirSync(home, { recursive: true });
  const path = join(home, '.server.lock');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (fd !== undefined) {
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      try {
        return await start();
      } finally {
        if (lockOwner(path) === process.pid) rmSync(path, { force: true });
      }
    }
    const owner = lockOwner(path);
    // An empty lock is a start between create and write; give it time,
    // but not forever (a crash right after create).
    if (owner === undefined ? lockAgeMs(path) > 5000 : !alive(owner)) {
      rmSync(path, { force: true });
      continue;
    }
    if (Date.now() > deadline)
      throw new Error(`another server start holds ${path}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}
function lockAgeMs(path: string) {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}
function lockOwner(path: string) {
  try {
    const pid = Number(readFileSync(path, 'utf8'));
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}
/** Opens (creating 0600) an owner-only append log; refuses symlinks. */
export function openPrivateLog(path: string) {
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      (process.getuid !== undefined && stat.uid !== process.getuid())
    )
      throw new Error(`${path} must be a regular file you own`);
    fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
/** The recorded server, if its process lives and it accepts its token. */
export async function findServer(
  home: string,
): Promise<ServerState | undefined> {
  const state = readServerState(home);
  if (!state || !alive(state.pid)) return undefined;
  try {
    const response = await fetch(`${state.origin}/api/info`, {
      headers: {
        authorization: `Bearer ${state.token}`,
        origin: state.origin,
      },
      signal: AbortSignal.timeout(2000),
    });
    await response.body?.cancel();
    return response.ok ? state : undefined;
  } catch {
    return undefined;
  }
}
export function serverUrl(
  state: ServerState,
  open?: { product: string; graph: string },
) {
  const url = new URL('/', state.origin);
  url.searchParams.set('token', state.token);
  if (open) {
    url.searchParams.set('product', open.product);
    url.searchParams.set('graph', open.graph);
  }
  return url.toString();
}
export function noServerMessage(home: string) {
  return `no MetaEngineer Graph server is running for ${home}; the launcher lives in the server. Start it with: mg serve (or mg serve --detach)`;
}
