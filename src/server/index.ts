import { createApp } from './app.js';
import { homeDir } from '../core/products.js';

const port = Number(process.env.PORT ?? 4410);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error('PORT must be an integer from 0 to 65535');
const app = await createApp({
  home: homeDir(),
  port,
  dev: process.argv.includes('--dev'),
});
console.log(`MetaEngineer Graph: ${app.origin}/?token=${app.token}`);
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (closing) return;
    closing = true;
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
