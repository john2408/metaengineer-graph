import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture } from './helpers.js';
import {
  clearHarnessStatus,
  harnessStatus,
  onPath,
  versionToken,
} from '../src/server/harnessStatus.js';

let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
  clearHarnessStatus();
});
afterEach(() => {
  vi.unstubAllEnvs();
  clearHarnessStatus();
  f.cleanup();
});
// An invented CLI that counts its runs and prints a path and a secret-looking
// value next to its version, which must never reach the browser.
function fakeCli(name: string, output: string) {
  const file = join(f.repo, name);
  writeFileSync(
    file,
    `#!/bin/sh\necho run >> "${f.root}/${name}.runs"\necho "${output}"\n`,
  );
  chmodSync(file, 0o755);
}
it('reports found CLIs with only a version token, and missing ones as not found', async () => {
  fakeCli('claude', `9.1.0 (Claude Code) ${f.root} TOKEN=abc123`);
  fakeCli('codex', 'codex-cli 4.5.6-beta.2');
  vi.stubEnv('PATH', `relative/bin:${f.repo}`);
  const status = await harnessStatus();
  const byId = Object.fromEntries(status.map((s) => [s.id, s]));
  expect(byId.claude).toMatchObject({
    found: true,
    version: '9.1.0',
    sandboxed: true,
    interactive: true,
  });
  expect(byId.codex).toMatchObject({ found: true, version: '4.5.6-beta.2' });
  expect(byId.opencode).toMatchObject({ found: false, version: null });
  expect(byId.antigravity).toMatchObject({
    found: false,
    version: null,
    sandboxed: false,
    readOnlyEnforced: true,
    reviewerOnly: true,
    interactive: false,
  });
  expect(byId.fake).toMatchObject({ found: true, interactive: false });
  const text = JSON.stringify(status);
  expect(text).not.toContain(f.root);
  expect(text).not.toContain('abc123');
});
it('caches detection, so opening New session runs no CLI again', async () => {
  fakeCli('claude', '9.1.0');
  vi.stubEnv('PATH', f.repo);
  await harnessStatus(1000);
  await harnessStatus(2000);
  expect(readFileSync(join(f.root, 'claude.runs'), 'utf8')).toBe('run\n');
  await harnessStatus(1000 + 6 * 60_000);
  expect(readFileSync(join(f.root, 'claude.runs'), 'utf8')).toBe('run\nrun\n');
});
it('only looks up plain names and ignores non-executable files', () => {
  writeFileSync(join(f.repo, 'codex'), 'not executable');
  expect(onPath('codex', f.repo)).toBe(false);
  expect(onPath('../codex', f.repo)).toBe(false);
  expect(onPath('sh', '/bin')).toBe(true);
  expect(versionToken('no version here')).toBeUndefined();
  // A numeric secret before or instead of the version never becomes the version.
  for (const secret of [
    'TOKEN=123.456.789\nclaude 2.1.346',
    'TOKEN: 123.456.789',
    'API_KEY = 123.456.789',
    'KEY 123.456.789',
    'key 1.2.3.4.5',
  ])
    expect(versionToken(secret, ['claude'])).toBeUndefined();
  expect(versionToken('\nv2.1.346 (Claude Code)', ['claude'])).toBe('2.1.346');
  expect(versionToken('codex-cli 4.5.6-beta.2', ['codex'])).toBe(
    '4.5.6-beta.2',
  );
  expect(versionToken('agy 1.5.12', ['antigravity', 'agy'])).toBe('1.5.12');
  expect(versionToken('claude 1.2.3', ['c.*'])).toBeUndefined();
});
