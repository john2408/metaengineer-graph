import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const agents = fileURLToPath(new URL('../bin/agents', import.meta.url));
const RULE = 'Graph g: "quoted" rule';
const CODEX_RULE = '"Graph g: \\"quoted\\" rule"';
const OPENCODE_CONFIG = '{"instructions":["/product/sessions/s-1.rule.md"]}';
let root: string, real: string, prompt: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mg-wrap-')));
  real = join(root, 'real');
  mkdirSync(real);
  for (const name of ['claude', 'codex', 'opencode']) {
    // A fake CLI that prints its arguments, one per line.
    writeFileSync(join(real, name), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(join(real, name), 0o755);
  }
  prompt = join(root, 'session.prompt');
  writeFileSync(prompt, 'Follow graph g');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function run(
  name: string,
  args: string[],
  env: Record<string, string> = {},
  cwd = root,
) {
  const out = execFileSync(join(agents, name), args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: `${agents}:${real}:/usr/bin:/bin`,
      MG_SESSION_RULE: RULE,
      MG_CODEX_INSTRUCTIONS: CODEX_RULE,
      MG_OPENCODE_CONFIG: OPENCODE_CONFIG,
      MG_PROMPT_FILE: prompt,
      ...env,
    },
  });
  return out ? out.replace(/\n$/, '').split('\n') : [];
}
it('gives a plain claude start the rule and the first message, once', () => {
  expect(run('claude', [])).toEqual([
    '--append-system-prompt',
    RULE,
    'Follow graph g',
  ]);
  expect(existsSync(prompt)).toBe(false);
  expect(run('claude', [])).toEqual(['--append-system-prompt', RULE]);
});
it('registers the master hook for master sessions only, as one --settings', () => {
  const hook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'h' }] };
  const settings = JSON.stringify({ hooks: { PreToolUse: [hook] } });
  // The merge helper runs on node, as mg does (after the fake CLIs on PATH).
  const master = {
    MG_MASTER: '1',
    MG_CLAUDE_SETTINGS: settings,
    PATH: `${agents}:${real}:${dirname(process.execPath)}:/usr/bin:/bin`,
  };
  expect(run('claude', [], master)).toEqual([
    '--append-system-prompt',
    RULE,
    '--settings',
    settings,
    'Follow graph g',
  ]);
  expect(run('claude', ['--continue'], master)).toEqual([
    '--append-system-prompt',
    RULE,
    '--settings',
    settings,
    '--continue',
  ]);
  // Not a master session: an ordinary product terminal gets no hook.
  expect(
    run('claude', ['--continue'], { MG_CLAUDE_SETTINGS: settings }),
  ).toEqual(['--append-system-prompt', RULE, '--continue']);
  expect(run('claude', ['-p', 'hi'], master)).toEqual(['-p', 'hi']);
  expect(run('claude', ['mcp', 'list'], master)).toEqual(['mcp', 'list']);
  // The user's own --settings (inline, as a file, or --settings=) gets the
  // hook merged into a copy: one --settings, keeping both.
  const own = {
    model: 'x',
    hooks: { PreToolUse: [{ matcher: 'Read', hooks: [] }], Stop: [] },
  };
  const merged = {
    model: 'x',
    hooks: { PreToolUse: [{ matcher: 'Read', hooks: [] }, hook], Stop: [] },
  };
  const file = join(root, 'own.json');
  writeFileSync(file, JSON.stringify(own));
  for (const args of [
    ['--settings', JSON.stringify(own), '--continue'],
    ['--settings', file, '--continue'],
  ]) {
    const out = run('claude', args, master);
    expect(out.filter((a) => a === '--settings')).toHaveLength(1);
    expect(out.slice(0, 3)).toEqual([
      '--append-system-prompt',
      RULE,
      '--settings',
    ]);
    expect(JSON.parse(out[3])).toEqual(merged);
    expect(out[4]).toBe('--continue');
  }
  const eq = run('claude', [`--settings=${file}`], master);
  expect(eq).toHaveLength(3);
  expect(JSON.parse(eq[2].slice('--settings='.length))).toEqual(merged);
  // After `--`, "--settings" is prompt text: ours is added, nothing merged.
  expect(run('claude', ['--', '--settings', 'x'], master)).toEqual([
    '--append-system-prompt',
    RULE,
    '--settings',
    settings,
    '--',
    '--settings',
    'x',
  ]);
  // A --settings that cannot be merged stops the start instead of dropping
  // the hook.
  expect(() =>
    run('claude', ['--settings', join(root, 'missing.json')], master),
  ).toThrow();
});
it('keeps the first message for a later plain start when claude gets arguments', () => {
  expect(run('claude', ['--continue'])).toEqual([
    '--append-system-prompt',
    RULE,
    '--continue',
  ]);
  expect(existsSync(prompt)).toBe(true);
});
it('leaves one-off and management claude runs untouched', () => {
  expect(run('claude', ['-p', 'hi'])).toEqual(['-p', 'hi']);
  expect(run('claude', ['--model', 'x', '--print', 'hi'])).toEqual([
    '--model',
    'x',
    '--print',
    'hi',
  ]);
  expect(run('claude', ['mcp', 'list'])).toEqual(['mcp', 'list']);
  // After `--`, -p is the prompt text, not the print flag.
  expect(run('claude', ['--', '-p'])).toEqual([
    '--append-system-prompt',
    RULE,
    '--',
    '-p',
  ]);
  expect(existsSync(prompt)).toBe(true);
});
it('classifies codex subcommands past option values and `--`', () => {
  expect(run('codex', ['-m', 'model', 'exec', 'task'])).toEqual([
    '-m',
    'model',
    'exec',
    'task',
  ]);
  expect(run('codex', ['exec', 'review this'])).toEqual([
    'exec',
    'review this',
  ]);
  expect(run('codex', ['--', 'exec'])).toEqual([
    '-c',
    `developer_instructions=${CODEX_RULE}`,
    '--',
    'exec',
  ]);
  expect(run('codex', ['resume', '--last'])).toEqual([
    '-c',
    `developer_instructions=${CODEX_RULE}`,
    'resume',
    '--last',
  ]);
  expect(existsSync(prompt)).toBe(true);
  expect(run('codex', [])).toEqual([
    '-c',
    `developer_instructions=${CODEX_RULE}`,
    'Follow graph g',
  ]);
  expect(existsSync(prompt)).toBe(false);
});
it('gives a plain opencode start the rule file and the first message, once', () => {
  expect(existsSync(prompt)).toBe(true);
  expect(run('opencode', [])).toEqual(['--prompt', 'Follow graph g']);
  expect(existsSync(prompt)).toBe(false);
  // No arguments at all: the fake prints one empty line.
  expect(run('opencode', [])).toEqual(['']);
});
it('passes the graph rule to the opencode TUI through its inline config', () => {
  writeFileSync(
    join(real, 'opencode'),
    '#!/bin/sh\nprintf "%s\\n" "${OPENCODE_CONFIG_CONTENT:-none}" "$@"\n',
  );
  expect(run('opencode', ['--model', 'p/m', '.'])).toEqual([
    OPENCODE_CONFIG,
    '--model',
    'p/m',
    '.',
  ]);
  // A prompt is never read as an opencode option.
  writeFileSync(prompt, '--help');
  expect(run('opencode', [])).toEqual([OPENCODE_CONFIG, '--prompt', ' --help']);
  // One-off and management runs stay untouched and get no rule.
  expect(run('opencode', ['run', 'hi'])).toEqual(['none', 'run', 'hi']);
  expect(run('opencode', ['-m', 'p/m', 'run', 'x'])).toEqual([
    'none',
    '-m',
    'p/m',
    'run',
    'x',
  ]);
  expect(run('opencode', ['auth', 'list'])).toEqual(['none', 'auth', 'list']);
  // An option value that looks like a subcommand is not one.
  expect(run('opencode', ['--agent', 'run'])).toEqual([
    OPENCODE_CONFIG,
    '--agent',
    'run',
  ]);
  // The user's own inline config wins; the wrapper says so on stderr.
  expect(
    run('opencode', ['x'], { OPENCODE_CONFIG_CONTENT: '{"theme":"t"}' }),
  ).toEqual(['{"theme":"t"}', 'x']);
  // Outside a session it is a plain pass-through.
  expect(run('opencode', ['x'], { MG_OPENCODE_CONFIG: '' })).toEqual([
    'none',
    'x',
  ]);
});
it('passes through outside a session; leftover guard variables change nothing', () => {
  expect(run('claude', ['x'], { MG_SESSION_RULE: '' })).toEqual(['x']);
  expect(
    run('codex', ['x'], { MG_AGENT_WRAPPED: '1', MG_AGENT_DEPTH: '9' }),
  ).toEqual(['-c', `developer_instructions=${CODEX_RULE}`, 'x']);
  expect(existsSync(prompt)).toBe(true);
});
it('skips physical copies of the wrappers instead of looping', () => {
  const a = join(root, 'copy-a');
  const b = join(root, 'copy-b');
  for (const dir of [a, b]) {
    mkdirSync(dir);
    for (const file of ['claude', '.mg-agent-lib.sh'])
      writeFileSync(join(dir, file), readFileSync(join(agents, file)), {
        mode: 0o755,
      });
  }
  const out = execFileSync(join(a, 'claude'), ['-p', 'x'], {
    encoding: 'utf8',
    env: { PATH: `${a}:${b}:${real}:/usr/bin:/bin`, MG_SESSION_RULE: RULE },
  });
  expect(out).toBe('-p\nx\n');
});
it('never lets a first message be read as a CLI option', () => {
  writeFileSync(prompt, '--help');
  expect(run('claude', [])).toEqual([
    '--append-system-prompt',
    RULE,
    ' --help',
  ]);
});
it('finds the real CLI past symlinks to the wrapper and through empty PATH entries', () => {
  const loop = join(root, 'loop');
  mkdirSync(loop);
  symlinkSync(join(agents, 'claude'), join(loop, 'claude'));
  expect(
    run('claude', ['-p', 'x'], { PATH: `${agents}:${loop}:${real}:/bin` }),
  ).toEqual(['-p', 'x']);
  // An empty PATH entry means the current directory.
  expect(run('claude', ['-p', 'y'], { PATH: `${agents}::/bin` }, real)).toEqual(
    ['-p', 'y'],
  );
  // A PATH entry with a wildcard is a folder name, never a glob.
  expect(() =>
    run('claude', ['-p', 'z'], { PATH: `${agents}:${root}/*:/bin` }),
  ).toThrow();
});
const shellDir = fileURLToPath(new URL('../bin/shell/', import.meta.url));
it.skipIf(!existsSync('/bin/zsh'))(
  'keeps the wrappers first on PATH after the user’s .zshrc runs',
  () => {
    const user = join(root, 'zdot');
    mkdirSync(user);
    // A typical .zshrc that prepends its own folder and sets a marker.
    writeFileSync(
      join(user, '.zshrc'),
      'export PATH="/user/first:$PATH"\nexport MG_TEST_RC=loaded\n',
    );
    const out = execFileSync(
      '/bin/zsh',
      ['-i', '-c', 'print -r -- "$MG_TEST_RC $PATH"'],
      {
        encoding: 'utf8',
        env: {
          HOME: root,
          ZDOTDIR: `${shellDir}zsh`,
          MG_USER_ZDOTDIR: user,
          MG_AGENTS_DIR: agents,
          PATH: `${agents}:/usr/bin:/bin`,
        },
      },
    ).trim();
    const [marker, path] = out.split(' ');
    expect(marker).toBe('loaded');
    expect(path.split(':')[0]).toBe(agents);
    expect(path.split(':').filter((p) => p === agents)).toHaveLength(1);
    expect(path).toContain('/user/first');
  },
);
it.skipIf(!existsSync('/bin/bash'))(
  'keeps the wrappers first on PATH after the user’s .bashrc runs',
  () => {
    writeFileSync(
      join(root, '.bashrc'),
      'export PATH="/user/first:$PATH"\nexport MG_TEST_RC=loaded\n',
    );
    const out = execFileSync(
      '/bin/bash',
      [
        '--rcfile',
        `${shellDir}bash/rc`,
        '-i',
        '-c',
        'echo "$MG_TEST_RC $PATH"',
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          HOME: root,
          MG_AGENTS_DIR: agents,
          PATH: `${agents}:/usr/bin:/bin`,
        },
      },
    ).trim();
    const [marker, path] = out.split(' ');
    expect(marker).toBe('loaded');
    expect(path.split(':')[0]).toBe(agents);
    expect(path.split(':').filter((p) => p === agents)).toHaveLength(1);
  },
);
it.skipIf(!existsSync('/bin/zsh'))(
  'keeps zsh history in the user’s place and follows a ZDOTDIR their .zshenv unsets',
  () => {
    const user = join(root, 'zdot');
    mkdirSync(user);
    writeFileSync(join(user, '.zshenv'), 'unset ZDOTDIR\n');
    // With ZDOTDIR unset, zsh reads $HOME/.zshrc.
    writeFileSync(join(root, '.zshrc'), 'export MG_TEST_RC=home\n');
    const out = execFileSync(
      '/bin/zsh',
      ['-i', '-c', 'print -r -- "$MG_TEST_RC|$HISTFILE"'],
      {
        encoding: 'utf8',
        env: {
          HOME: root,
          ZDOTDIR: `${shellDir}zsh`,
          MG_USER_ZDOTDIR: user,
          MG_AGENTS_DIR: agents,
          PATH: `${agents}:/usr/bin:/bin`,
          // As /etc/zshrc on macOS would have set it.
          HISTFILE: `${shellDir}zsh/.zsh_history`,
        },
      },
    ).trim();
    const [marker, history] = out.split('|');
    expect(marker).toBe('home');
    expect(history).toBe(join(root, '.zsh_history'));
  },
);
