import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { homeDir } from '../core/products.js';
import {
  clearServerState,
  findServer,
  serverUrl,
  withStartLock,
  writeServerState,
} from '../core/server.js';

const port = Number(process.env.PORT ?? 4410);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error('PORT must be an integer from 0 to 65535');
// `mg serve --detach` logs to a file: keep the token out of it.
const detached = process.env.MG_SERVE_DETACHED === '1';
delete process.env.MG_SERVE_DETACHED;
const home = homeDir();
// One server per home: a second one would run a second launcher. The lock
// covers the check, the bind and the record.
const started = await withStartLock(home, async () => {
  const running = await findServer(home);
  if (running) return { running };
  const app = await createApp({
    home,
    port,
    dev: process.argv.includes('--dev'),
  });
  writeServerState(home, {
    pid: process.pid,
    origin: app.origin,
    token: app.token,
    startedAt: new Date().toISOString(),
    // mg install reports when the server runs another copy than the shim.
    root: fileURLToPath(new URL('../../', import.meta.url)),
  });
  return { app };
});
if (started.running) {
  console.log(
    detached
      ? `MetaEngineer Graph is already running (pid ${started.running.pid}); run mg open`
      : `MetaEngineer Graph is already running (pid ${started.running.pid}): ${serverUrl(started.running)}`,
  );
} else if (started.app) {
  const app = started.app;
  console.log(
    detached
      ? `MetaEngineer Graph: ${app.origin} (pid ${process.pid}); run mg open for the tokenised URL`
      : `MetaEngineer Graph: ${app.origin}/?token=${app.token}`,
  );
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      if (closing) return;
      closing = true;
      app
        .close()
        .then(() => {
          // Only after the server stopped accepting, and only if still ours.
          clearServerState(home);
          process.exitCode = 0;
        })
        .catch((error) => {
          console.error(error);
          process.exitCode = 1;
        });
    });
  }
}
