import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { readProductFile } from '../src/server/productFiles.js';
import { createProduct } from '../src/core/products.js';
import { createApp } from '../src/server/app.js';
import { fixture } from './helpers.js';

let f: ReturnType<typeof fixture>;
let app: Awaited<ReturnType<typeof createApp>>;
let ws: WebSocket | undefined;
beforeEach(async () => {
  f = fixture();
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'site', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  app = await createApp({ home: f.home, port: 0 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  ws?.terminate();
  ws = undefined;
  await app.close();
  f.cleanup();
});
function get(path = '', content = false, token = app.token) {
  return fetch(
    `${app.origin}/api/products/demo/files${content ? '/content' : ''}?path=${encodeURIComponent(path)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
}
it('lists lazy product and registered repo directories, with safe metadata and sorted entries', async () => {
  writeFileSync(join(f.repo, 'README.md'), '# Hello');
  const root = await (await get()).json();
  expect(root.entries).toContainEqual(
    expect.objectContaining({ name: 'repos', kind: 'directory' }),
  );
  const repos = await (await get('repos')).json();
  expect(repos.entries).toContainEqual(
    expect.objectContaining({
      name: 'site',
      path: 'repos/site',
      kind: 'directory',
    }),
  );
  const file = await (await get('repos/site/README.md', true)).json();
  expect(file).toMatchObject({
    path: 'repos/site/README.md',
    size: 7,
    content: '# Hello',
    kind: 'text',
  });
  expect(Date.parse(file.modifiedAt)).toBeGreaterThan(0);
});
it('rejects traversal, outside absolute paths, escaping symlinks and prefix siblings', async () => {
  writeFileSync(join(f.root, 'secret'), 'secret');
  symlinkSync(join(f.root, 'secret'), join(f.repo, 'escape'));
  mkdirSync(join(f.root, 'existing-sibling'));
  writeFileSync(join(f.root, 'existing-sibling', 'secret'), 'secret');
  for (const path of [
    '../secret',
    'repos/site/../../../secret',
    join(f.root, 'secret'),
    join(f.root, 'existing-sibling', 'secret'),
    'repos/site/escape',
  ]) {
    expect((await get(path, true)).status, path).toBe(403);
  }
  expect(
    (await (await get('repos/site')).json()).entries.map(
      (e: { name: string }) => e.name,
    ),
  ).not.toContain('escape');
});
it('hides and denies .git and node_modules, including symlink aliases', async () => {
  mkdirSync(join(f.repo, 'node_modules'));
  writeFileSync(join(f.repo, 'node_modules', 'secret'), 'secret');
  symlinkSync(join(f.repo, '.git'), join(f.repo, 'alias'));
  const listing = await (await get('repos/site')).json();
  for (const name of ['.git', 'node_modules', 'alias'])
    expect(listing.entries.map((e: { name: string }) => e.name)).not.toContain(
      name,
    );
  for (const path of [
    'repos/site/.git/config',
    'repos/site/node_modules/secret',
    'repos/site/alias/config',
  ])
    expect((await get(path, true)).status).toBe(403);
});
it('accepts absolute paths within registered roots and reports missing/wrong-kind paths', async () => {
  writeFileSync(join(f.repo, 'a.txt'), 'ok');
  expect((await get(join(f.repo, 'a.txt'), true)).status).toBe(200);
  expect((await get('missing', true)).status).toBe(404);
  expect((await get('repos/site', true)).status).toBe(400);
  expect((await get('repos/site/a.txt')).status).toBe(400);
});
it('caps reads at 1 MiB and detects binary NUL only within the first 8 KiB', async () => {
  writeFileSync(join(f.repo, 'large'), Buffer.alloc(1024 * 1024 + 1, 65));
  writeFileSync(join(f.repo, 'limit'), Buffer.alloc(1024 * 1024, 65));
  writeFileSync(join(f.repo, 'binary'), Buffer.from('abc\0def'));
  const late = Buffer.alloc(8193, 65);
  late[8192] = 0;
  writeFileSync(join(f.repo, 'late'), late);
  const large = await (await get('repos/site/large', true)).json();
  expect(large).toMatchObject({ kind: 'too_large', size: 1048577 });
  expect(large.content).toBeUndefined();
  const binary = await (await get('repos/site/binary', true)).json();
  expect(binary.kind).toBe('binary');
  expect(binary.content).toBeUndefined();
  expect((await (await get('repos/site/limit', true)).json()).kind).toBe(
    'text',
  );
  expect((await (await get('repos/site/late', true)).json()).kind).toBe('text');
});
it('protects both read-only routes with the existing token and Origin checks', async () => {
  for (const content of [false, true]) {
    expect((await get('', content, 'bad')).status).toBe(401);
    const url = `${app.origin}/api/products/demo/files${content ? '/content' : ''}`;
    expect(
      (
        await fetch(url, {
          headers: {
            Authorization: `Bearer ${app.token}`,
            Origin: 'https://evil.test',
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${app.token}` },
        })
      ).status,
    ).toBe(405);
  }
});
function message(type: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No ${type} event`)), 4000);
    const listener = (raw: WebSocket.RawData) => {
      const data = JSON.parse(raw.toString());
      if (data.type === type) {
        clearTimeout(timer);
        ws!.off('message', listener);
        resolve(data);
      }
    };
    ws!.on('message', listener);
  });
}
it('watches just the open file over the existing socket, surviving atomic replacement and denying escape', async () => {
  const path = join(f.repo, 'open.md');
  writeFileSync(path, 'one');
  ws = new WebSocket(
    `${app.origin.replace('http', 'ws')}/ws?token=${app.token}&product=demo`,
    { origin: app.origin },
  );
  await once(ws, 'open');
  let result = message('file-watching');
  ws.send(JSON.stringify({ type: 'watch-file', path: 'repos/site/open.md' }));
  await result;
  result = message('file-changed');
  writeFileSync(join(f.repo, 'temp'), 'two');
  renameSync(join(f.repo, 'temp'), path);
  expect(await result).toMatchObject({
    product: 'demo',
    path: 'repos/site/open.md',
  });
  result = message('file-changed');
  writeFileSync(path, 'three');
  await result;
  result = message('error');
  ws.send(JSON.stringify({ type: 'watch-file', path: '../secret' }));
  expect((await result).message).toMatch(/forbidden|outside/i);
  result = message('file-watching');
  ws.send(JSON.stringify({ type: 'watch-file', path: null }));
  await result;
});

it('keeps product files readable when a registered repo is temporarily missing', async () => {
  renameSync(f.repo, `${f.repo}-offline`);
  expect((await get('AGENTS.md', true)).status).toBe(200);
  expect((await get()).status).toBe(200);
});
it('accepts canonical-contained absolute aliases and returns a product-relative viewer path', async () => {
  writeFileSync(join(f.repo, 'readme.md'), 'hello');
  symlinkSync(f.repo, join(f.root, 'repo-alias'));
  const response = await get(join(f.root, 'repo-alias', 'readme.md'), true);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    path: 'repos/site/readme.md',
    content: 'hello',
  });
});

it('denies a parent-directory symlink swap between validation and open', async () => {
  const docs = join(f.repo, 'docs');
  const outside = join(f.root, 'outside');
  mkdirSync(docs);
  mkdirSync(outside);
  writeFileSync(join(docs, 'secret.txt'), 'inside');
  writeFileSync(join(outside, 'secret.txt'), 'outside secret');
  const original = fs.open;
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] === join(docs, 'secret.txt')) {
      renameSync(docs, `${docs}-old`);
      symlinkSync(outside, docs);
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  await expect(
    readProductFile(join(f.home, 'demo'), 'repos/site/docs/secret.txt'),
  ).rejects.toMatchObject({ status: 403 });
  expect(spy).toHaveBeenCalled();
});
it('can resubscribe to a deleted open file and reload it when recreated', async () => {
  ws = new WebSocket(
    `${app.origin.replace('http', 'ws')}/ws?token=${app.token}&product=demo`,
    { origin: app.origin },
  );
  await once(ws, 'open');
  let result = message('file-watching');
  ws.send(JSON.stringify({ type: 'watch-file', path: 'repos/site/absent.md' }));
  await result;
  result = message('file-changed');
  writeFileSync(join(f.repo, 'absent.md'), 'created');
  await result;
  result = message('file-changed');
  unlinkSync(join(f.repo, 'absent.md'));
  await result;
  result = message('file-changed');
  writeFileSync(join(f.repo, 'absent.md'), 'restored');
  await result;
});
