import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixture } from './helpers.js';
import { withGraphLock } from '../src/core/lock.js';
import { createProduct } from '../src/core/products.js';
import { readJson, writeJson } from '../src/core/files.js';
import {
  createGraph,
  currentGraph,
  openGate,
  readEvents,
  readGraph,
  setNode,
  useGraph,
  writeGraph,
} from '../src/core/graphs.js';
import type { TerminalSession } from '../src/core/types.js';
import {
  masterHookSettings,
  shellLaunch,
  terminals,
} from '../src/server/terminal.js';
import { api } from '../src/server/api.js';
import { spawn } from 'node-pty';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

vi.mock('node-pty', () => ({
  spawn: vi.fn(() => ({
    process: 'zsh',
    write: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn(),
    onExit: vi.fn(),
  })),
}));
// The server loads node-pty lazily through require, which vi.mock does not
// reach: hand it the mocked module.
vi.mock('../src/server/pty.js', async () => {
  const pty = await import('node-pty');
  return { loadPty: () => pty };
});

let f: ReturnType<typeof fixture>;
let registry: ReturnType<typeof terminals>;
beforeEach(() => {
  vi.clearAllMocks();
  f = fixture();
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  createGraph(join(f.home, 'demo'), 'work', { title: 'Work' });
  registry = terminals(f.home);
});
afterEach(() => {
  registry.close();
  f.cleanup();
});

/** Close a session and let its (mocked) process confirm the exit. */
function endSession(id: string) {
  registry.closeSession('demo', id);
  const calls = vi.mocked(spawn).mock.calls;
  let index = calls.length - 1;
  while (index >= 0 && calls[index][2]?.env?.MG_SESSION !== id) index--;
  vi.mocked(spawn).mock.results[index]!.value.onExit.mock.calls[0][0]({
    exitCode: 0,
  });
}

it('creates a template session in a worktree, reopens in it and removes only after exit', () => {
  execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  ]);
  const first = registry.create('demo', {
    title: 'Fix login',
    templateId: 'bug-fix',
    worktree: true,
  });
  expect(first).toMatchObject({
    title: 'Fix login',
    graphId: 'bug-fix-fix-login',
    worktree: { branch: 'fix/fix-login', repo: 'app' },
  });
  expect(vi.mocked(spawn).mock.calls.at(-1)![2]).toMatchObject({
    cwd: first.worktree!.path,
    env: {
      MG_PRODUCT: join(f.home, 'demo'),
      MG_GRAPH: first.graphId,
      MG_SESSION: first.id,
    },
  });
  expect(() => registry.removeWorktree('demo', first.id)).toThrow(/exited/);
  registry.close();
  registry = terminals(f.home);
  const next = registry.reopen('demo', first.id);
  expect(next.worktree).toEqual(first.worktree);
  expect(vi.mocked(spawn).mock.calls.at(-1)![2]?.cwd).toBe(
    first.worktree!.path,
  );
  registry.closeSession('demo', next.id);
  writeFileSync(join(next.worktree!.path, 'dirty'), 'keep');
  expect(() => registry.removeWorktree('demo', next.id)).toThrow(/uncommitted/);
  registry.removeWorktree('demo', next.id, true);
  expect(existsSync(next.worktree!.path)).toBe(false);
  expect(registry.inspect('demo', next.id).session.worktree).toBeUndefined();
  expect(readEvents(join(f.home, 'demo'), next.graphId).at(-1)).toMatchObject({
    type: 'worktree-removed',
    session: next.id,
  });
});

it('never types into the terminal on its own; the wrapper claims the first message once', async () => {
  vi.useFakeTimers();
  try {
    registry.close();
    registry = terminals(f.home);
    const session = registry.create('demo', {
      title: 'Review task',
      templateId: 'quick-task',
      worktree: false,
      harness: 'codex',
    });
    const proc = vi.mocked(spawn).mock.results.at(-1)!.value;
    const env = vi.mocked(spawn).mock.calls.at(-1)![2]!.env as Record<
      string,
      string
    >;
    // The prompt waits in a file for the wrapper to claim.
    expect(readFileSync(env.MG_PROMPT_FILE, 'utf8')).toBe(session.startPrompt);
    expect(session.startPrompt).toContain(session.graphId);
    proc.process = 'codex';
    await vi.advanceTimersByTimeAsync(5000);
    expect(proc.write).toHaveBeenCalledExactlyOnceWith('codex\r');
    // The wrapper claimed it.
    rmSync(env.MG_PROMPT_FILE);
    await vi.advanceTimersByTimeAsync(1000);
    expect(registry.inspect('demo', session.id).session).toMatchObject({
      promptSent: true,
    });
  } finally {
    vi.useRealTimers();
  }
});
it('resends the graph instructions on request, only to a running agent', async () => {
  vi.useFakeTimers();
  registry.close();
  registry = terminals(f.home);
  try {
    const session = registry.create('demo', {
      title: 'Resend',
      templateId: 'quick-task',
      worktree: false,
    });
    const shell = vi.mocked(spawn).mock.results.at(-1)!.value;
    const env = vi.mocked(spawn).mock.calls.at(-1)![2]!.env as Record<
      string,
      string
    >;
    await expect(registry.sendPrompt('demo', session.id)).rejects.toThrow(
      /Start an agent/,
    );
    // A program that merely looks like an agent is not one.
    shell.process = 'my-codex-helper';
    await expect(registry.sendPrompt('demo', session.id)).rejects.toThrow(
      /Start an agent/,
    );
    shell.process = 'codex';
    const first = registry.sendPrompt('demo', session.id);
    // A second click while sending is ignored.
    const second = registry.sendPrompt('demo', session.id);
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([first, second]);
    expect(shell.write.mock.calls.map((c: string[]) => c[0])).toEqual([
      session.startPrompt,
      '\r',
    ]);
    // The agent exits before Enter: reported, not recorded as sent.
    shell.write.mockClear();
    const late = registry.sendPrompt('demo', session.id);
    shell.process = 'zsh';
    const settled = late.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(200);
    expect(await settled).toMatch(/exited before/);
    expect(shell.write.mock.calls.map((c: string[]) => c[0])).toEqual([
      session.startPrompt,
    ]);
    shell.process = 'codex';
    // Sent by hand: a later plain start does not get it again.
    expect(existsSync(env.MG_PROMPT_FILE)).toBe(false);
    expect(registry.inspect('demo', session.id).session).toMatchObject({
      promptSent: true,
    });
  } finally {
    vi.useRealTimers();
  }
});
it('gives every session terminal the graph rule and the agent wrappers', () => {
  const session = registry.create('demo', {
    title: 'Rule',
    templateId: 'quick-task',
    worktree: false,
  });
  const env = vi.mocked(spawn).mock.calls.at(-1)![2]!.env as Record<
    string,
    string
  >;
  expect(env.MG_SESSION_RULE).toContain(session.graphId);
  expect(env.MG_SESSION_RULE).toContain('graph-run/SKILL.md');
  expect(env.MG_SESSION_RULE).not.toMatch(/[\r\n]/);
  expect(env.MG_CODEX_INSTRUCTIONS.startsWith('"')).toBe(true);
  // OpenCode gets the same rule as an instructions file in its inline config.
  const { instructions } = JSON.parse(env.MG_OPENCODE_CONFIG) as {
    instructions: string[];
  };
  expect(JSON.parse(env.MG_CLAUDE_SETTINGS)).toEqual(masterHookSettings());
  expect(instructions).toHaveLength(1);
  expect(readFileSync(instructions[0], 'utf8')).toBe(
    `${env.MG_SESSION_RULE}\n`,
  );
  expect(env.PATH.split(':')[0]).toMatch(/bin\/agents$/);
  expect(env.MG_AGENTS_DIR).toMatch(/bin\/agents$/);
});
it('asks the agent to plan a blank session graph, with the goal on one line', async () => {
  vi.useFakeTimers();
  registry.close();
  registry = terminals(f.home);
  try {
    const session = registry.create('demo', {
      title: 'Checkout redesign',
      goal: 'Split the form\ninto two steps',
      worktree: false,
      harness: 'claude',
    });
    const prompt = session.startPrompt!;
    expect(prompt).toContain('graph-create/SKILL.md');
    expect(prompt).toContain(session.graphId);
    expect(prompt).toContain('Goal: Split the form into two steps');
    expect(prompt).not.toMatch(/[\r\n]/);
  } finally {
    vi.useRealTimers();
  }
});
it('strips control characters from the title and details typed into the agent', async () => {
  vi.useFakeTimers();
  registry.close();
  registry = terminals(f.home);
  try {
    const session = registry.create('demo', {
      title: 'Evil\u001b[2J\nTitle\u0003',
      goal: 'stop\u0004 now\u007f',
      templateId: 'quick-task',
      worktree: false,
      harness: 'codex',
    });
    const prompt = session.startPrompt!;
    // eslint-disable-next-line no-control-regex
    expect(prompt).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(prompt).toContain('Goal: stop now');
  } finally {
    vi.useRealTimers();
  }
});
it('starts an architecture session on a new architecture graph', async () => {
  vi.useFakeTimers();
  registry.close();
  registry = terminals(f.home);
  try {
    const session = registry.create('demo', {
      title: 'Product map',
      kind: 'architecture',
      worktree: false,
      harness: 'claude',
    });
    expect(readGraph(join(f.home, 'demo'), session.graphId).kind).toBe(
      'architecture',
    );
    expect(session.startPrompt).toContain('graph-architecture/SKILL.md');
    expect(() =>
      registry.create('demo', {
        title: 'Mixed',
        kind: 'architecture',
        templateId: 'quick-task',
        worktree: false,
      }),
    ).toThrow(/architecture session/);
  } finally {
    vi.useRealTimers();
  }
});
it('does not create a graph when worktree creation fails', () => {
  const before = registry.list('demo');
  expect(() =>
    registry.create('demo', {
      title: 'Needs commit',
      templateId: 'bug-fix',
      worktree: true,
    }),
  ).toThrow(/initial commit/);
  expect(registry.list('demo')).toEqual(before);
  expect(
    existsSync(join(f.home, 'demo', 'graphs', 'bug-fix-needs-commit.mmd')),
  ).toBe(false);
});

it.each([
  ['claude', 'claude --continue\r'],
  ['codex', 'codex resume --last\r'],
  ['opencode', 'opencode --continue\r'],
  ['shell', undefined],
])(
  'reopens %s, preserves title, and persists replacement across restart',
  (harness, command) => {
    const old: TerminalSession = {
      id: 'session-old',
      graphId: 'work',
      title: 'My custom title',
      harness,
      state: 'live',
      createdAt: '',
      lastActiveAt: '',
    };
    const metaPath = join(f.home, 'demo', 'sessions', `${old.id}.json`);
    writeJson(metaPath, old);
    registry.close();
    registry = terminals(f.home);
    expect(readJson<TerminalSession>(metaPath).state).toBe('exited');
    const next = registry.reopen('demo', old.id);
    const proc = vi.mocked(spawn).mock.results.at(-1)!.value;
    expect(next).toMatchObject({
      graphId: 'work',
      title: old.title,
      harness,
      state: 'live',
    });
    expect(next.id).not.toBe(old.id);
    if (command) expect(proc.write).toHaveBeenCalledExactlyOnceWith(command);
    else expect(proc.write).not.toHaveBeenCalled();
    expect(registry.list('demo').map((s) => s.id)).toEqual([next.id]);
    expect(readJson(metaPath)).toMatchObject({ replacedBy: next.id });
    expect(() => registry.reopen('demo', old.id)).toThrow(/reopened/);
    registry.close();
    registry = terminals(f.home);
    expect(registry.list('demo')).toMatchObject([
      { id: next.id, state: 'exited' },
    ]);
  },
);

it.each(['approved', 'rejected'] as const)(
  'UI %s notifies only live agent foregrounds on this product/graph, without the comment',
  async (decision) => {
    const dir = join(f.home, 'demo');
    writeGraph(dir, 'work', 'flowchart TB\ngate{Ship?}');
    setNode(dir, 'work', 'gate', { owner: 'human' });
    openGate(dir, 'work', 'gate');
    const notified: string[] = [];
    const checks: { proc: ReturnType<typeof spawn>; notify: boolean }[] = [];
    for (const foreground of [
      'claude',
      'codex',
      'opencode',
      'node',
      '2.1.317',
      'zsh',
      'unknown',
      'exited',
      'throws',
      'other',
    ]) {
      if (foreground === 'other') createGraph(dir, 'other', { title: 'Other' });
      const session = registry.create('demo', {
        graphId: foreground === 'other' ? 'other' : 'work',
      });
      const proc = vi.mocked(spawn).mock.results.at(-1)!.value;
      proc.process =
        foreground === 'other' || foreground === 'exited'
          ? 'claude'
          : foreground;
      // A remembered harness must not override an actual shell/unknown foreground.
      registry.quick('demo', session.id, 'claude');
      if (foreground === 'exited') registry.closeSession('demo', session.id);
      if (foreground === 'throws')
        Object.defineProperty(proc, 'process', {
          get() {
            throw new Error('PTY gone');
          },
        });
      const notify = [
        'claude',
        'codex',
        'opencode',
        'node',
        '2.1.317',
      ].includes(foreground);
      if (notify) notified.push(session.id);
      checks.push({ proc, notify });
    }
    createProduct(f.home, {
      id: 'another',
      name: 'Another',
      pattern: 'monorepo',
      repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
      rules: '',
    });
    createGraph(join(f.home, 'another'), 'work', { title: 'Work' });
    registry.create('another', { graphId: 'work' });
    const otherProduct = vi.mocked(spawn).mock.results.at(-1)!.value;
    otherProduct.process = 'claude';
    checks.push({ proc: otherProduct, notify: false });
    const comment = 'PRIVATE\n$(echo untrusted)\r\u001b[31m';
    const request = Readable.from([
      Buffer.from(JSON.stringify({ decision, comment })),
    ]) as IncomingMessage;
    request.method = 'POST';
    request.headers = { 'content-type': 'application/json' };
    const response = { writeHead: vi.fn(), end: vi.fn() };
    await api(
      request,
      response as unknown as ServerResponse,
      new URL(
        'http://localhost/api/products/demo/graphs/work/nodes/gate/decision',
      ),
      f.home,
      registry,
      { kind: 'local', hostname: 'test-host', reason: 'Test loopback host' },
    );
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything());
    // The response names exactly the notified sessions; the UI relies on it.
    expect(JSON.parse(response.end.mock.calls[0][0]).notified).toEqual(
      notified,
    );
    for (const { proc, notify } of checks) {
      if (notify)
        expect(proc.write).toHaveBeenCalledExactlyOnceWith(
          `Gate gate was ${decision} in MetaEngineer Graph. Run: mg gate wait gate --json, then continue the graph.`,
        );
      else expect(proc.write).not.toHaveBeenCalled();
    }
    // Enter follows separately so agent TUIs submit rather than paste.
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const { proc, notify } of checks)
      if (notify) expect(proc.write).toHaveBeenLastCalledWith('\r');
    expect(readGraph(dir, 'work').nodes.gate.decision?.comment).toBe(comment);
    const events = readEvents(dir, 'work').filter(
      (e) => e.type === 'gate-notified',
    );
    expect(events.map((e) => e.session)).toEqual(notified);
    expect(events.every((e) => e.node === 'gate' && e.by === 'ui')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
  },
);
it('starts zsh and bash with startup files that keep the wrappers first', () => {
  expect(shellLaunch('/bin/zsh', { HOME: '/h' })).toMatchObject({
    args: [],
    env: {
      MG_USER_ZDOTDIR: '/h',
      ZDOTDIR: expect.stringMatching(/shell\/zsh$/),
    },
  });
  expect(
    shellLaunch('/bin/zsh', { HOME: '/h', ZDOTDIR: '/z' }).env,
  ).toMatchObject({ MG_USER_ZDOTDIR: '/z' });
  expect(shellLaunch('/usr/local/bin/bash', {}).args).toEqual([
    '--rcfile',
    expect.stringMatching(/shell\/bash\/rc$/),
  ]);
  expect(shellLaunch('/bin/fish', {})).toEqual({ args: [], env: {} });
});

it('archives a session (ending its terminal), keeps it across restarts and restores it', () => {
  const session = registry.create('demo', { graphId: 'work', title: 'Triage' });
  const archived = registry.archive('demo', session.id);
  expect(archived).toMatchObject({ state: 'exited' });
  expect(archived.archivedAt).toBeTruthy();
  expect(vi.mocked(spawn).mock.results.at(-1)!.value.kill).toHaveBeenCalled();
  registry.close();
  registry = terminals(f.home);
  expect(
    registry.list('demo').find((s) => s.id === session.id)?.archivedAt,
  ).toBeTruthy();
  const restored = registry.restore('demo', session.id);
  expect(restored.archivedAt).toBeUndefined();
  expect(registry.reopen('demo', session.id).title).toBe('Triage');
});

it('deletes a session with its reopened predecessors, files and worktree; refuses to lose work unless forced', () => {
  execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  ]);
  const first = registry.create('demo', {
    title: 'Fix login',
    templateId: 'bug-fix',
    worktree: true,
  });
  endSession(first.id);
  const next = registry.reopen('demo', first.id);
  expect(() => registry.deleteSession('demo', first.id)).toThrow(
    /reopened session/,
  );
  writeFileSync(join(next.worktree!.path, 'dirty'), 'keep');
  // A live terminal could write into the worktree while git removes it.
  expect(() => registry.deleteSession('demo', next.id, true)).toThrow(
    /End the terminal first/,
  );
  expect(existsSync(join(next.worktree!.path, 'dirty'))).toBe(true);
  const exit = vi.mocked(spawn).mock.results.at(-1)!.value.onExit.mock
    .calls[0][0];
  endSession(next.id);
  expect(() => registry.deleteSession('demo', next.id)).toThrow(/uncommitted/);
  expect(existsSync(join(f.home, 'demo', 'sessions', `${next.id}.json`))).toBe(
    true,
  );
  expect(registry.deleteSession('demo', next.id, true)).toEqual({
    deleted: [next.id, first.id],
  });
  // A late PTY exit must not write the deleted session back.
  exit({ exitCode: 0 });
  expect(existsSync(next.worktree!.path)).toBe(false);
  for (const id of [first.id, next.id])
    for (const ext of ['json', 'log', 'prompt', 'rule.md'])
      expect(existsSync(join(f.home, 'demo', 'sessions', `${id}.${ext}`))).toBe(
        false,
      );
  registry.close();
  registry = terminals(f.home);
  expect(registry.list('demo').map((s) => s.id)).not.toContain(next.id);
  expect(readEvents(join(f.home, 'demo'), next.graphId).at(-1)).toMatchObject({
    type: 'session-deleted',
    session: next.id,
  });
});

it('refuses to reopen an archived session until it is restored', () => {
  const session = registry.create('demo', { graphId: 'work', title: 'Triage' });
  registry.archive('demo', session.id);
  expect(() => registry.reopen('demo', session.id)).toThrow(/Restore/);
  registry.restore('demo', session.id);
  expect(registry.reopen('demo', session.id).archivedAt).toBeUndefined();
});

it('keeps untracked work even when git hides untracked files, and a worktree another product uses', () => {
  execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  ]);
  execFileSync('git', [
    '-C',
    f.repo,
    'config',
    'status.showUntrackedFiles',
    'no',
  ]);
  const session = registry.create('demo', {
    title: 'Fix login',
    templateId: 'bug-fix',
    worktree: true,
  });
  endSession(session.id);
  writeFileSync(join(session.worktree!.path, 'new-source.ts'), 'work');
  expect(() => registry.deleteSession('demo', session.id)).toThrow(
    /uncommitted/,
  );
  expect(existsSync(join(session.worktree!.path, 'new-source.ts'))).toBe(true);
  rmSync(join(session.worktree!.path, 'new-source.ts'));

  // A session in another product points at the same worktree.
  createProduct(f.home, {
    id: 'other',
    name: 'Other',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  const shared: TerminalSession = {
    ...readJson<TerminalSession>(
      join(f.home, 'demo', 'sessions', `${session.id}.json`),
    ),
    id: 'session-other',
    state: 'exited',
  };
  writeJson(join(f.home, 'other', 'sessions', 'session-other.json'), shared);
  registry.close();
  registry = terminals(f.home);
  registry.deleteSession('demo', session.id);
  expect(existsSync(session.worktree!.path)).toBe(true);
  expect(
    readEvents(join(f.home, 'demo'), session.graphId).at(-1)?.note,
  ).toMatch(/kept: another session uses it/);
});

it('refuses to delete a locked worktree before ending its terminal', () => {
  execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  ]);
  const session = registry.create('demo', {
    title: 'Locked fix',
    templateId: 'bug-fix',
    worktree: true,
  });
  execFileSync('git', [
    '-C',
    f.repo,
    'worktree',
    'lock',
    session.worktree!.path,
  ]);
  endSession(session.id);
  for (const force of [false, true])
    expect(() => registry.deleteSession('demo', session.id, force)).toThrow(
      /locked/,
    );
  expect(existsSync(session.worktree!.path)).toBe(true);
  expect(registry.inspect('demo', session.id).session.title).toBe('Locked fix');
});

it('refuses a worktree with an initialized submodule unless forced, before ending its terminal', () => {
  const sub = join(f.root, 'sub');
  const id = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
  execFileSync('git', ['init', '-q', sub]);
  execFileSync('git', [
    '-C',
    sub,
    ...id,
    'commit',
    '--allow-empty',
    '-qm',
    'sub',
  ]);
  const allow = ['-c', 'protocol.file.allow=always'];
  execFileSync('git', [
    '-C',
    f.repo,
    ...allow,
    'submodule',
    'add',
    '-q',
    sub,
    'lib',
  ]);
  execFileSync('git', ['-C', f.repo, ...id, 'commit', '-qm', 'Add submodule']);
  const session = registry.create('demo', {
    title: 'Sub fix',
    templateId: 'bug-fix',
    worktree: true,
  });
  execFileSync('git', [
    '-C',
    session.worktree!.path,
    ...allow,
    'submodule',
    'update',
    '--init',
    '-q',
  ]);
  endSession(session.id);
  expect(() => registry.deleteSession('demo', session.id)).toThrow(
    /submodules/,
  );
  // Deinit leaves git's modules folder, which still blocks removal.
  execFileSync('git', [
    '-C',
    session.worktree!.path,
    'submodule',
    'deinit',
    '--all',
    '-q',
  ]);
  expect(() => registry.deleteSession('demo', session.id)).toThrow(
    /submodules/,
  );
  registry.deleteSession('demo', session.id, true);
  expect(existsSync(session.worktree!.path)).toBe(false);
});

it('waits for the terminal process to exit before a delete can remove anything', () => {
  vi.useFakeTimers();
  try {
    const session = registry.create('demo', { graphId: 'work', title: 'Slow' });
    const pty = vi.mocked(spawn).mock.results.at(-1)!.value;
    registry.closeSession('demo', session.id);
    expect(() => registry.deleteSession('demo', session.id)).toThrow(
      /still shutting down/,
    );
    vi.advanceTimersByTime(3000);
    expect(pty.kill).toHaveBeenLastCalledWith('SIGKILL');
    pty.onExit.mock.calls[0][0]({ exitCode: 137 });
    expect(registry.deleteSession('demo', session.id)).toEqual({
      deleted: [session.id],
    });
  } finally {
    vi.useRealTimers();
  }
});

it('stops the terminal process group and waits for every process in it before delete', () => {
  vi.useFakeTimers();
  const alive = new Set([4242]);
  const kill = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: string | number,
  ) => {
    if (pid === -4242 && signal === 'SIGKILL') alive.clear();
    if (!alive.has(-pid))
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    return true;
  }) as typeof process.kill);
  try {
    vi.mocked(spawn).mockReturnValueOnce({
      pid: 4242,
      process: 'zsh',
      write: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn(),
    } as never);
    const session = registry.create('demo', { graphId: 'work', title: 'Kids' });
    const pty = vi.mocked(spawn).mock.results.at(-1)!.value;
    registry.closeSession('demo', session.id);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGHUP');
    // The shell exits, but a child in its group ignores SIGHUP.
    pty.onExit.mock.calls[0][0]({ exitCode: 0 });
    expect(() => registry.deleteSession('demo', session.id)).toThrow(
      /still shutting down/,
    );
    vi.advanceTimersByTime(3000);
    expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    expect(registry.deleteSession('demo', session.id)).toEqual({
      deleted: [session.id],
    });
  } finally {
    kill.mockRestore();
    vi.useRealTimers();
  }
});

it('stops children that outlive a shell which exited on its own, then deletes', () => {
  vi.useFakeTimers();
  const alive = new Set([5151]);
  const kill = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal?: string | number,
  ) => {
    if (pid === -5151 && signal === 'SIGKILL') alive.clear();
    if (!alive.has(-pid))
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    return true;
  }) as typeof process.kill);
  try {
    vi.mocked(spawn).mockReturnValueOnce({
      pid: 5151,
      process: 'zsh',
      write: vi.fn(),
      kill: vi.fn(),
      onData: vi.fn(),
      onExit: vi.fn(),
    } as never);
    const session = registry.create('demo', { graphId: 'work', title: 'Exit' });
    // The shell exits by itself; a child stays in its group.
    vi.mocked(spawn).mock.results.at(-1)!.value.onExit.mock.calls[0][0]({
      exitCode: 0,
    });
    expect(() => registry.deleteSession('demo', session.id)).toThrow(
      /still shutting down/,
    );
    expect(kill).toHaveBeenCalledWith(-5151, 'SIGHUP');
    vi.advanceTimersByTime(3000);
    expect(registry.deleteSession('demo', session.id)).toEqual({
      deleted: [session.id],
    });
  } finally {
    kill.mockRestore();
    vi.useRealTimers();
  }
});

it('archives, restores and deletes a graph session as one: graph, sessions and worktree', () => {
  execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  ]);
  const dir = join(f.home, 'demo');
  const session = registry.create('demo', {
    title: 'Fix login',
    templateId: 'bug-fix',
    worktree: true,
  });
  const graphId = session.graphId;
  useGraph(dir, graphId);
  // Archive ends the terminal and hides graph and session together.
  expect(registry.archiveGraph('demo', graphId).archivedAt).toBeTruthy();
  vi.mocked(spawn).mock.results.at(-1)!.value.onExit.mock.calls[0][0]({
    exitCode: 0,
  });
  expect(registry.inspect('demo', session.id).session.archivedAt).toBeTruthy();
  expect(currentGraph(dir)).toBe('work');
  expect(registry.restoreGraph('demo', graphId).archivedAt).toBeUndefined();
  expect(
    registry.inspect('demo', session.id).session.archivedAt,
  ).toBeUndefined();
  // Restoring one session brings its archived graph back too.
  registry.archiveGraph('demo', graphId);
  registry.restore('demo', session.id);
  expect(readGraph(dir, graphId).archivedAt).toBeUndefined();

  const next = registry.reopen('demo', session.id);
  expect(() => registry.deleteGraph('demo', graphId)).toThrow(
    /End the terminal first/,
  );
  expect(existsSync(join(dir, 'graphs', `${graphId}.mmd`))).toBe(true);
  endSession(next.id);
  writeFileSync(join(next.worktree!.path, 'dirty'), 'keep');
  // Lost work blocks the delete, and the graph stays.
  expect(() => registry.deleteGraph('demo', graphId)).toThrow(/uncommitted/);
  expect(existsSync(join(dir, 'graphs', `${graphId}.mmd`))).toBe(true);
  useGraph(dir, graphId);
  expect(registry.deleteGraph('demo', graphId, true)).toEqual({
    graph: graphId,
    sessions: [next.id, session.id],
  });
  for (const ext of ['mmd', 'json', 'events.jsonl'])
    expect(existsSync(join(dir, 'graphs', `${graphId}.${ext}`))).toBe(false);
  expect(existsSync(next.worktree!.path)).toBe(false);
  expect(registry.list('demo')).toEqual([]);
  // The deleted graph is no longer current.
  expect(currentGraph(dir)).toBe('work');
});

it('refuses a graph delete before touching anything when any session would lose work', () => {
  execFileSync('git', [
    '-C',
    f.repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '--allow-empty',
    '-m',
    'Initial',
  ]);
  const dir = join(f.home, 'demo');
  const clean = registry.create('demo', {
    graphId: 'work',
    title: 'Clean',
    worktree: true,
  });
  const dirty = registry.create('demo', {
    graphId: 'work',
    title: 'Dirty',
    worktree: true,
  });
  endSession(clean.id);
  endSession(dirty.id);
  writeFileSync(join(dirty.worktree!.path, 'dirty'), 'keep');
  expect(() => registry.deleteGraph('demo', 'work')).toThrow(/uncommitted/);
  // The clean session was not deleted on the way to the refusal.
  expect(existsSync(clean.worktree!.path)).toBe(true);
  expect(existsSync(join(dir, 'sessions', `${clean.id}.json`))).toBe(true);
  expect(existsSync(join(dir, 'graphs', 'work.mmd'))).toBe(true);
  expect(registry.deleteGraph('demo', 'work', true).sessions).toHaveLength(2);
  expect(existsSync(dirty.worktree!.path)).toBe(false);
});

it('swarm notices share gate delivery rules, including a foreground change before Enter', async () => {
  vi.useFakeTimers();
  try {
    const dir = join(f.home, 'demo');
    createGraph(dir, 'other', { title: 'Other' });
    const checks: { proc: ReturnType<typeof spawn>; notify: boolean }[] = [];
    for (const foreground of [
      'claude',
      'codex',
      'zsh',
      'unknown',
      'exited',
      'other',
    ]) {
      const session = registry.create('demo', {
        graphId: foreground === 'other' ? 'other' : 'work',
      });
      const proc = vi.mocked(spawn).mock.results.at(-1)!.value;
      proc.process = ['other', 'exited'].includes(foreground)
        ? 'claude'
        : foreground;
      if (foreground === 'exited') endSession(session.id);
      checks.push({ proc, notify: ['claude', 'codex'].includes(foreground) });
    }
    let foregroundReads = 0;
    Object.defineProperty(checks[0].proc, 'process', {
      get() {
        foregroundReads++;
        if (existsSync(join(dir, 'graphs/.work.lock')))
          throw new Error('Foreground lookup under graph lock');
        return 'claude';
      },
      configurable: true,
    });
    const notice = registry.prepareSwarmNotification('demo', 'work');
    const readsBeforeLock = foregroundReads;
    const recipients = withGraphLock(dir, 'work', () => notice.recipients());
    expect(recipients).toHaveLength(2);
    expect(foregroundReads).toBe(readsBeforeLock);
    for (const { proc } of checks) expect(proc.write).not.toHaveBeenCalled();
    // A newly eligible session cannot receive a notice claimed for others.
    Object.defineProperty(checks[2].proc, 'process', { value: 'claude' });
    notice.send('a', { delivered: 3, failed: 0 }, recipients);
    for (const { proc, notify } of checks) {
      if (notify)
        expect(proc.write).toHaveBeenCalledExactlyOnceWith(
          'Swarm a finished: 3 delivered, 0 failed. Run: mg swarm collect a --json, then continue the graph.',
        );
      else expect(proc.write).not.toHaveBeenCalled();
    }
    Object.defineProperty(checks[0].proc, 'process', {
      value: 'zsh',
      configurable: true,
    });
    await vi.advanceTimersByTimeAsync(150);
    expect(checks[0].proc.write).toHaveBeenCalledTimes(1);
    expect(checks[1].proc.write).toHaveBeenLastCalledWith('\r');
  } finally {
    vi.useRealTimers();
  }
});
