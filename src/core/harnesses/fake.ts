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
  // Offline stand-in for tests: FAKE_ORCH lines script its turns.
  orchestration: {
    canOrchestrate: true,
    localhost: true,
    localhostArgs: [],
    disallowedToolsArgs: ['--no-subagents'],
    secretsReadable: null,
    testedVersion: 'fake-1',
    testedOn: '2027-01-01',
    note: 'own fixed script; calls only MG_SERVER; has no subagent tool',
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
