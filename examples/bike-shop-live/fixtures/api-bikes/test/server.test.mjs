import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
