import { join } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture } from './helpers.js';
import { createProduct } from '../src/core/products.js';
import { appendEvent, createGraph } from '../src/core/graphs.js';
import {
  terminals,
  appendScrollback,
  SCROLLBACK_LIMIT,
  detectHarness,
} from '../src/server/terminal.js';
let f: ReturnType<typeof fixture>, registry: ReturnType<typeof terminals>;
beforeEach(() => {
  f = fixture();
  vi.stubEnv('METAENGINEER_HOME', f.home);
  vi.stubEnv('SHELL', '/bin/sh');
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  registry = terminals(f.home);
});
afterEach(() => {
  registry.close();
  f.cleanup();
  vi.unstubAllEnvs();
});
it('creates graph-bound shells, saves sessions, exits after restart and reopens with a new id', () => {
  const created = registry.create('demo', { title: 'My graph' });
  expect(created).toMatchObject({
    graphId: expect.stringMatching(/^my-graph/),
    state: 'live',
    harness: 'shell',
  });
  createGraph(join(f.home, 'demo'), 'existing', { title: 'Existing' });
  const existing = registry.create('demo', { graphId: 'existing' });
  expect(existing.graphId).toBe('existing');
  expect(registry.list('demo')).toHaveLength(2);
  registry.close();
  registry = terminals(f.home);
  expect(registry.list('demo').every((s) => s.state === 'exited')).toBe(true);
  const reopened = registry.reopen('demo', existing.id);
  expect(reopened.id).not.toBe(existing.id);
  expect(reopened.graphId).toBe('existing');
  expect(reopened.state).toBe('live');
  expect(() => registry.create('demo', { graphId: 'missing' })).toThrow();
});
it('caps saved scrollback by bytes and drops oldest output', () => {
  const path = join(f.home, 'demo', 'sessions', 'test.log');
  appendScrollback(path, Buffer.from('old\n'));
  appendScrollback(path, Buffer.from('x'.repeat(SCROLLBACK_LIMIT + 100)));
  appendScrollback(path, Buffer.from('end'));
  expect(statSync(path).size).toBeLessThanOrEqual(1024 * 1024);
  expect(readFileSync(path, 'utf8')).toMatch(/x+end$/);
  expect(readFileSync(path, 'utf8')).not.toContain('old');
});
// API/WS integration is exercised against the real PTY in server.test.ts.

it('detects foreground harnesses and falls back to the last quick button', () => {
  expect(detectHarness('/bin/zsh', 'claude')).toBe('shell');
  expect(detectHarness('/usr/local/bin/codex', 'shell')).toBe('codex');
  expect(detectHarness('node', 'opencode')).toBe('opencode');
  expect(detectHarness('', 'claude')).toBe('claude');
});

it('ignores graph-wide events when reporting session activity', () => {
  const session = registry.create('demo', { title: 'Activity' });
  const dir = join(f.home, 'demo');
  const mark = {
    ts: '2026-12-16T00:00:00Z',
    type: 'mark' as const,
    by: 'mg' as const,
    session: session.id,
    node: 'step',
  };
  appendEvent(dir, session.graphId, mark);
  appendEvent(dir, session.graphId, {
    ts: '2026-12-16T00:00:01Z',
    type: 'mark',
    by: 'supervisor',
    session: session.id,
  });
  expect(registry.list('demo')[0].activity).toEqual(mark);
  expect(registry.inspect('demo', session.id).session.activity).toEqual(mark);
});
