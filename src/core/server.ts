import { readFileSync, rmSync } from 'node:fs';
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
