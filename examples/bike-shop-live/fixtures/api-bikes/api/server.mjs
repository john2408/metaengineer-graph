#!/usr/bin/env node
// node:http server: JSON API under /api, the static site for everything else.
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBike, listBikes } from './bikes.mjs';
import { createBooking } from './bookings.mjs';
import { listSlots } from './slots.mjs';

// Only site assets: server code, SQL, JSON and docs are never served.
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jpg': 'image/jpeg',
};

async function readJson(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 10_000) throw Object.assign(new Error(), { status: 413 });
  }
  try {
    return JSON.parse(body);
  } catch {
    throw Object.assign(new Error(), { status: 400 });
  }
}

async function route(db, req, path) {
  if (req.method === 'GET' && path === '/api/bikes') return listBikes(db);
  const bike = /^\/api\/bikes\/([^/]+)$/.exec(path);
  if (req.method === 'GET' && bike)
    return getBike(db, decodeURIComponent(bike[1]));
  if (req.method === 'GET' && path === '/api/slots') return listSlots(db);
  if (req.method === 'POST' && path === '/api/bookings')
    return createBooking(db, await readJson(req));
  return { status: 404, body: { error: 'not found' } };
}

function serveStatic(root, path, res) {
  const file = resolve(
    root,
    `.${normalize(path === '/' ? '/index.html' : path)}`,
  );
  const type = types[extname(file)];
  if (!type || !file.startsWith(`${root}${sep}`) || file.includes(`${sep}.`))
    return res.writeHead(404).end();
  // Symlinks may point anywhere: root is a realpath, so a file reached
  // without any symlink has the same realpath. Serve only those.
  // Then open without following a final symlink and check the open file is
  // the one just checked, so a swap between check and open is refused.
  let fd;
  try {
    const real = realpathSync(file);
    const checked = statSync(real);
    if (real !== file || !checked.isFile())
      throw new Error('symlink or not a file');
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (opened.dev !== checked.dev || opened.ino !== checked.ino)
      throw new Error('file changed while opening');
  } catch {
    if (fd !== undefined) closeSync(fd);
    return res.writeHead(404).end();
  }
  res.writeHead(200, { 'content-type': type });
  createReadStream(null, { fd }).pipe(res);
}

export function createApp(db, root = process.cwd()) {
  const base = realpathSync(resolve(root));
  return createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (!path.startsWith('/api/')) return serveStatic(base, path, res);
    let result;
    try {
      result = await route(db, req, path);
    } catch (error) {
      result = {
        status: error.status ?? 500,
        body: { error: 'request failed' },
      };
    }
    res.writeHead(result.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
  });
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const { connect } = await import('../db/connect.mjs');
  const port = Number(process.env.PORT ?? 8000);
  createApp(
    await connect(),
    join(fileURLToPath(import.meta.url), '../..'),
  ).listen(port, '127.0.0.1', () =>
    console.log(`Spoke & Chain: http://127.0.0.1:${port}`),
  );
}
