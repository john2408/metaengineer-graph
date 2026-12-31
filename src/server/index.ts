import { createApp } from './app.js';
import { homeDir } from '../core/products.js';
import {
  clearServerState,
  findServer,
  serverUrl,
  writeServerState,
} from '../core/server.js';

const port = Number(process.env.PORT ?? 4410);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error('PORT must be an integer from 0 to 65535');
const home = homeDir();
const running = await findServer(home);
if (running) {
  // One server per home: a second one would run a second launcher.
  console.log(
    `MetaEngineer Graph is already running (pid ${running.pid}): ${serverUrl(running)}`,
  );
} else {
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
  });
  console.log(`MetaEngineer Graph: ${app.origin}/?token=${app.token}`);
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      if (closing) return;
      closing = true;
      clearServerState(home);
      app
        .close()
        .then(() => {
          process.exitCode = 0;
        })
        .catch((error) => {
          console.error(error);
          process.exitCode = 1;
        });
    });
  }
}
