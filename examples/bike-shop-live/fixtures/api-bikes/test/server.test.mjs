import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../api/server.mjs';

test('serves site files but never through a symlink', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'shop-static-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const site = join(tmp, 'site');
  const outside = join(tmp, 'outside');
  mkdirSync(join(site, 'css'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(site, 'index.html'), '<h1>Shop</h1>');
  writeFileSync(join(outside, 'secret.html'), 'secret');
  writeFileSync(join(outside, 'style.css'), 'secret');
  symlinkSync(join(outside, 'secret.html'), join(site, 'leak.html'));
  symlinkSync(outside, join(site, 'linked'));
  const db = { query: async () => ({ rows: [] }) };
  const server = createApp(db, site);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = (path) => fetch(`${origin}${path}`);
  assert.equal(await (await get('/')).text(), '<h1>Shop</h1>');
  for (const path of [
    '/leak.html',
    '/linked/secret.html',
    '/linked/style.css',
    '/css',
  ])
    assert.equal((await get(path)).status, 404, path);
});

function listen(server) {
  return new Promise((done) =>
    server.listen(0, '127.0.0.1', () => done(server.address().port)),
  );
}

test('serves a site whose own path has a hidden folder above it', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'shop-static-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const site = join(tmp, '.cache', 'site');
  mkdirSync(join(site, '.private'), { recursive: true });
  writeFileSync(join(site, 'index.html'), 'home');
  writeFileSync(join(site, '.private', 'x.html'), 'hidden');
  const server = createApp({ query: async () => ({ rows: [] }) }, site);
  const port = await listen(server);
  t.after(() => server.close());
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'home');
  const hidden = await fetch(`http://127.0.0.1:${port}/.private/x.html`);
  assert.equal(hidden.status, 404);
});

test('decodes a JSON body once, even when a character spans two chunks', async (t) => {
  const inserts = [];
  const db = {
    query: async (sql, params) => {
      if (/^\s*select/i.test(sql))
        return { rows: [{ id: 2, taken: false, past: false }] };
      inserts.push(params);
      return { rows: [{ id: 1 }] };
    },
  };
  const server = createApp(db, tmpdir());
  const port = await listen(server);
  t.after(() => server.close());
  const body = Buffer.from(
    JSON.stringify({ slotId: 2, name: 'Zoë Ünal', email: 'zoe@example.test' }),
  );
  const split = body.indexOf(Buffer.from('ë')) + 1; // inside the two-byte ë
  const status = await new Promise((done, fail) => {
    const req = request(
      { port, host: '127.0.0.1', method: 'POST', path: '/api/bookings' },
      (res) => done(res.statusCode),
    );
    req.on('error', fail);
    req.write(body.subarray(0, split));
    setTimeout(() => req.end(body.subarray(split)), 20);
  });
  assert.equal(status, 201);
  assert.equal(inserts[0][2], 'Zoë Ünal');
});

test('answers 413 for a body over 10 kB', async (t) => {
  const server = createApp({ query: async () => ({ rows: [] }) }, tmpdir());
  const port = await listen(server);
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${port}/api/bookings`, {
    method: 'POST',
    body: JSON.stringify({ name: 'x'.repeat(20_000) }),
  });
  assert.equal(res.status, 413);
});
