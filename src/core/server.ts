import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  linkSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { atomicWrite, isMissing, noSymlink } from './files.js';
import { serverTokenPath, writeSecret } from './secrets.js';

// One app server per storage home. The running server records where it
// listens so `mg serve`, `mg open` and launch commands find it. The record
// (.server.json) holds no secret: the startup token lives in
// .secrets/server.token, which every sandboxed launch is denied reading
// (slice 9b), so an agent cannot act as the operator (e.g. approve its own
// master pairing). Both files carry the same instance id.
export interface ServerState {
  pid: number;
  origin: string;
  token: string;
  startedAt: string;
  instance?: string;
}
/** The record without the token, as an agent (no .secrets access) sees it. */
export type ServerRecord = Omit<ServerState, 'token'>;
export function serverStatePath(home: string) {
  return join(home, '.server.json');
}
export function writeServerState(home: string, state: ServerState) {
  const { token, ...record } = state;
  const instance = record.instance ?? randomUUID();
  writeSecret(
    home,
    serverTokenPath(home),
    `${JSON.stringify({ instance, token })}\n`,
  );
  atomicWrite(
    serverStatePath(home),
    `${JSON.stringify({ ...record, instance }, null, 2)}\n`,
  );
}
function readRecord(
  home: string,
): (ServerRecord & { token?: unknown }) | undefined {
  const path = serverStatePath(home);
  try {
    noSymlink(path);
    const state = JSON.parse(readFileSync(path, 'utf8')) as ServerRecord & {
      token?: unknown;
    };
    return Number.isInteger(state.pid) && typeof state.origin === 'string'
      ? state
      : undefined;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
function readToken(home: string, instance: string | undefined) {
  const path = serverTokenPath(home);
  try {
    noSymlink(path);
    const value = JSON.parse(readFileSync(path, 'utf8')) as {
      instance?: unknown;
      token?: unknown;
    };
    return value.instance === instance && typeof value.token === 'string'
      ? value.token
      : undefined;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}
function readServerState(
  home: string,
): (ServerState & { legacy: boolean }) | undefined {
  const record = readRecord(home);
  if (!record) return undefined;
  // A record from before slice 9b may still hold its token inline; the
  // first CLI that finds that server running moves it (migrateLegacy).
  if (typeof record.token === 'string')
    return { ...record, token: record.token, legacy: true };
  const token = readToken(home, record.instance);
  return token === undefined ? undefined : { ...record, token, legacy: false };
}
/**
 * Moves a running legacy server's inline token to .secrets/server.token and
 * rewrites .server.json without it. A server that cannot be migrated is
 * refused: its token would stay readable by every agent.
 */
function migrateLegacy(home: string, state: ServerState) {
  try {
    writeServerState(home, state);
  } catch (error) {
    throw new Error(
      `the MetaEngineer Graph server for ${home} (pid ${state.pid}) keeps its startup token in .server.json and it could not be moved to .secrets (${(error as Error).message}); restart the server`,
    );
  }
}
/** Removes the record only if it still belongs to this server process. */
export function clearServerState(home: string, pid = process.pid) {
  const record = readRecord(home);
  if (record?.pid === pid) {
    rmSync(serverStatePath(home), { force: true });
    if (readToken(home, record.instance) !== undefined)
      rmSync(serverTokenPath(home), { force: true });
  }
}
/**
 * The running server's origin without reading the startup token (agent
 * shells, which must never read .secrets). A live pid whose origin answers
 * the agent API's missing-capability error counts as this server.
 */
export async function findServerOrigin(
  home: string,
): Promise<string | undefined> {
  const record = readRecord(home);
  if (!record || !alive(record.pid)) return undefined;
  try {
    const response = await fetch(`${record.origin}/api/agent/`, {
      signal: AbortSignal.timeout(2000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      code?: string;
    };
    return body.code === 'missing_capability' ? record.origin : undefined;
  } catch {
    return undefined;
  }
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
    const seen = observeLock(path);
    // An empty lock is a start between create and write; give it time,
    // but not forever (a crash right after create).
    if (
      seen &&
      (seen.pid === undefined
        ? Date.now() - seen.mtimeMs > 5000
        : !alive(seen.pid))
    ) {
      takeOverStaleLock(path, seen);
      continue;
    }
    if (Date.now() > deadline)
      throw new Error(`another server start holds ${path}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}
export interface LockObservation {
  ino: number;
  mtimeMs: number;
  content: string;
  pid?: number;
}
export function observeLock(path: string): LockObservation | undefined {
  try {
    const { ino, mtimeMs } = statSync(path);
    const content = readFileSync(path, 'utf8');
    const pid = Number(content);
    return {
      ino,
      mtimeMs,
      content,
      ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}),
    };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
/**
 * Removes a stale lock only if it is still the one observed. The rename is
 * atomic, so a concurrent remover cannot delete a newer owner's lock: if
 * the renamed file is not the observed one, it is linked back (never over
 * an existing lock) and the caller retries with O_EXCL.
 */
export function takeOverStaleLock(path: string, seen: LockObservation) {
  const aside = `${path}.stale-${randomUUID()}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  const moved = observeLock(aside);
  if (
    moved &&
    moved.ino === seen.ino &&
    moved.mtimeMs === seen.mtimeMs &&
    moved.content === seen.content
  ) {
    rmSync(aside, { force: true });
    return true;
  }
  try {
    linkSync(aside, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  rmSync(aside, { force: true });
  return false;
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
export type ServerStatus =
  | { status: 'absent' }
  | { status: 'running' | 'unresponsive'; state: ServerState };
/**
 * The recorded server's status. A dead pid, a refused connection or another
 * token on the port (pid or port reused) mean absent. A live pid that does
 * not answer in time is unresponsive, never absent: a second server for the
 * same home would run a second launcher.
 */
export async function serverStatus(home: string): Promise<ServerStatus> {
  const found = readServerState(home);
  if (!found || !alive(found.pid)) return { status: 'absent' };
  const { legacy, ...state } = found;
  let ok = false;
  try {
    const response = await fetch(`${state.origin}/api/info`, {
      headers: {
        authorization: `Bearer ${state.token}`,
        origin: state.origin,
      },
      signal: AbortSignal.timeout(2000),
    });
    await response.body?.cancel();
    ok = response.ok;
    if (!ok && response.status === 401) return { status: 'absent' };
  } catch (error) {
    const code = ((error as Error).cause as NodeJS.ErrnoException | undefined)
      ?.code;
    if (code === 'ECONNREFUSED') return { status: 'absent' };
  }
  if (!ok) return { status: 'unresponsive', state };
  if (legacy) migrateLegacy(home, state);
  return { status: 'running', state };
}
export function unresponsiveMessage(home: string, state: ServerState) {
  return `the MetaEngineer Graph server for ${home} (pid ${state.pid}, ${state.origin}) is not answering; wait, or stop that process, then retry`;
}
/** The running server; throws if one is recorded but not answering. */
export async function findServer(
  home: string,
): Promise<ServerState | undefined> {
  const found = await serverStatus(home);
  if (found.status === 'unresponsive')
    throw new Error(unresponsiveMessage(home, found.state));
  return found.status === 'running' ? found.state : undefined;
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
