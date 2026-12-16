import { fileURLToPath } from 'node:url';
import { parseClaude } from './claude.js';
import type { HarnessAdapter } from './types.js';

// src/ and dist/ have the same depth below the package root.
const script = fileURLToPath(
  new URL('../../../bin/mg-fake-harness', import.meta.url),
);
export const fake: HarnessAdapter = {
  id: 'fake',
  sandbox: {
    sandboxed: true,
    readOnlyEnforced: true,
    testedVersion: 'fake-1',
    testedOn: '2026-12-16',
    note: 'own fixed script; writes only under its cwd (resolved, symlinks refused)',
  },
  command: ({ brief, cwd, readOnly }) => [
    process.execPath,
    script,
    '--cwd',
    cwd,
    ...(readOnly ? ['--read-only'] : []),
    '--brief',
    brief,
  ],
  parse: parseClaude,
};
