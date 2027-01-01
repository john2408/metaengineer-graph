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
  // A local process without a network sandbox: 127.0.0.1 is reachable.
  agentApi: true,
  secrets: {
    canProtectSecrets: true,
    testedVersion: 'fake-1',
    testedOn: '2027-01-01',
    note: 'own fixed script: reads only its brief and package fixtures (FAKE_COPY, no symlinks), never a path outside them',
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
