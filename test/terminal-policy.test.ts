import { describe, expect, it } from 'vitest';
import type { TerminalSession } from '../src/core/types.js';
import {
  gateNotification,
  terminalEnv,
  resumeCommand,
  shouldNotifyGate,
} from '../src/server/terminalPolicy.js';

const session: TerminalSession = {
  id: 'session-one',
  graphId: 'work',
  title: 'Work',
  harness: 'claude',
  state: 'live',
  createdAt: '',
  lastActiveAt: '',
};

it.each(['claude', 'codex', 'opencode', '/usr/local/bin/claude'])(
  'notifies a live agent foreground process: %s',
  (foreground) => {
    expect(shouldNotifyGate(session, 'work', foreground)).toBe(true);
  },
);
it('accepts node and native version titles only for a known Claude session', () => {
  for (const foreground of ['/usr/bin/node', '2.1.317']) {
    expect(shouldNotifyGate(session, 'work', foreground)).toBe(true);
    for (const harness of ['shell', 'codex', 'opencode', 'unknown'])
      expect(
        shouldNotifyGate({ ...session, harness }, 'work', foreground),
      ).toBe(false);
  }
});
it.each([
  'bash',
  'zsh',
  'sh',
  'fish',
  '/bin/zsh',
  '-zsh',
  'dash',
  '',
  'vim',
  'my-claude-wrapper',
  'claude --help',
  undefined,
  '2.1.317-other',
])('never notifies a shell or unknown process: %s', (foreground) => {
  expect(shouldNotifyGate(session, 'work', foreground)).toBe(false);
});
it('ignores exited sessions and sessions on another graph', () => {
  expect(
    shouldNotifyGate({ ...session, state: 'exited' }, 'work', 'claude'),
  ).toBe(false);
  expect(shouldNotifyGate(session, 'other', 'claude')).toBe(false);
});
it.each([
  ['claude', 'claude --continue'],
  ['codex', 'codex resume --last'],
  ['opencode', 'opencode --continue'],
  ['shell', undefined],
  ['unknown', undefined],
])('resumes %s with %s', (harness, command) => {
  expect(resumeCommand(harness!)).toBe(command);
});
it.each(['approved', 'rejected'] as const)(
  'builds one fixed %s notification without human comments',
  (decision) => {
    const result = gateNotification('ship', {
      decision,
      decidedAt: '',
      comment: 'PRIVATE\nrm -rf /; echo "hello"\r\u001b[31m',
    });
    expect(result).toBe(
      `Gate ship was ${decision} in MetaEngineer Graph. Run: mg gate wait ship --json, then continue the graph.`,
    );
    expect(result).not.toContain('PRIVATE');
  },
);

describe('terminalEnv', () => {
  it('drops parent agent-session markers and keeps user configuration', () => {
    const env = terminalEnv({
      PATH: '/bin',
      CLAUDECODE: '1',
      CLAUDE_PID: '42',
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDE_CODE_SESSION_ID: 'abc',
      CLAUDE_CODE_MESSAGING_TOKEN: 'secret',
      CLAUDE_CODE_USE_BEDROCK: '1',
    });
    expect(env).toEqual({ PATH: '/bin', CLAUDE_CODE_USE_BEDROCK: '1' });
  });
});
