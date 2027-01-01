import { spawn } from 'node:child_process';
import { closeSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findServer,
  openPrivateLog,
  type ServerState,
} from '../core/server.js';

// The server entry next to this CLI: dist/server/index.js when built,
// src/server/index.ts (through the tsx loader in execArgv) from source.
const serverEntry = new URL(
  `../server/index.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`,
  import.meta.url,
);

export function parsePort(value: string | undefined) {
  if (value === undefined) return undefined;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > 65535)
    throw new Error('--port must be an integer from 0 to 65535');
  return port;
}

/** Runs the server in this process until it is stopped (Ctrl-C). */
export async function serveForeground(port: number | undefined) {
  if (port !== undefined) process.env.PORT = String(port);
  await import(serverEntry.href);
}

/** Starts the server in the background and waits until it answers. */
export async function serveDetached(
  home: string,
  port: number | undefined,
  timeoutMs = 20_000,
): Promise<{ state: ServerState; started: boolean }> {
  mkdirSync(home, { recursive: true });
  const log = join(home, '.server.log');
  const fd = openPrivateLog(log);
  let exited: number | null | undefined;
  let pid: number | undefined;
  try {
    const child = spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(serverEntry)],
      {
        detached: true,
        stdio: ['ignore', fd, fd],
        env: {
          ...process.env,
          METAENGINEER_HOME: home,
          MG_SERVE_DETACHED: '1',
          ...(port === undefined ? {} : { PORT: String(port) }),
        },
      },
    );
    pid = child.pid;
    child.once('exit', (code) => (exited = code));
    child.unref();
  } finally {
    closeSync(fd);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await findServer(home);
    // A concurrent start may have won the start lock: then that one answers.
    if (state) return { state, started: state.pid === pid };
    if (exited !== undefined)
      throw new Error(`the server exited (code ${exited}); see ${log}`);
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(`the server did not start in time; see ${log}`);
}

function opener(url: string): [string, string[], boolean] {
  if (process.platform === 'darwin') return ['open', [url], false];
  if (process.platform === 'win32')
    // cmd treats & as a separator; escape it for `start`.
    return ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')], true];
  return ['xdg-open', [url], false];
}

/** Opens the URL in the default browser; false if no opener could start. */
export function openBrowser(url: string): Promise<boolean> {
  const [command, args, verbatim] = opener(url);
  return new Promise((done) => {
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: verbatim,
      });
      // Openers return at once; a failing one (no browser) exits non-zero.
      const settle = setTimeout(() => {
        child.unref();
        done(true);
      }, 3000);
      child.once('error', () => {
        clearTimeout(settle);
        done(false);
      });
      child.once('exit', (code) => {
        clearTimeout(settle);
        done(code === 0);
      });
    } catch {
      done(false);
    }
  });
}
