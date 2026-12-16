/**
 * Adapters are the only place that knows harness CLI flags. A sandboxed record
 * comes from both escape tests passing, with the tested CLI version recorded.
 * Run real probes explicitly (fake runs offline on every test run):
 * MG_ESCAPE_TESTS=claude,codex,opencode,antigravity npx vitest run test/harness-escape.test.ts
 */
import { join } from 'node:path';
import { isMissing, readJson } from '../files.js';
import { claude } from './claude.js';
import { codex } from './codex.js';
import { opencode } from './opencode.js';
import { antigravity } from './antigravity.js';
import { fake } from './fake.js';
import { createGenericHarness } from './generic.js';
import type { HarnessAdapter } from './types.js';

export const BUILTIN_HARNESS_IDS = [
  'claude',
  'codex',
  'opencode',
  'antigravity',
  'fake',
] as const;
const builtins = [claude, codex, opencode, antigravity, fake];
export function listHarnesses(): HarnessAdapter[] {
  return [...builtins];
}
/** Product-specific adapters are supplied explicitly; loading never mutates globals. */
export function getHarness(
  id: string,
  opts?: { genericHarnesses?: Record<string, HarnessAdapter> },
): HarnessAdapter {
  const builtin = builtins.find((adapter) => adapter.id === id);
  if (builtin) return builtin;
  if (opts?.genericHarnesses && Object.hasOwn(opts.genericHarnesses, id))
    return opts.genericHarnesses[id];
  throw new Error(`Unknown harness: ${id}`);
}
export function loadGenericHarnesses(
  productDir: string,
): Record<string, HarnessAdapter> {
  let config: unknown;
  try {
    config = readJson<unknown>(join(productDir, 'harnesses.json'));
  } catch (error) {
    if (isMissing(error)) return {};
    throw error;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error(
      'harnesses.json must contain an object keyed by harness id',
    );
  const adapters: Record<string, HarnessAdapter> = {};
  for (const [id, value] of Object.entries(config)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id))
      throw new Error(`Invalid harness id: ${id}`);
    if (builtins.some((adapter) => adapter.id === id))
      throw new Error(`Harness ${id} is a built-in id`);
    adapters[id] = createGenericHarness(id, value);
  }
  return adapters;
}
