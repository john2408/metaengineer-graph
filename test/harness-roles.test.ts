import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fixture } from './helpers.js';
import { createProduct, readProduct } from '../src/core/products.js';
import { createGraph, writeGraph } from '../src/core/graphs.js';
import { writeJson } from '../src/core/files.js';
import { reserveWork } from '../src/core/work.js';
import {
  getHarness,
  listHarnesses,
  loadGenericHarnesses,
} from '../src/core/harnesses/index.js';
import {
  assertRole,
  eligibleRoles,
  roleEligibility,
  roleOfWork,
} from '../src/core/harnesses/roles.js';
import type { HarnessRole } from '../src/core/harnesses/types.js';
import {
  MASTER_HOOK_MATCHER,
  masterHookSettings,
} from '../src/server/terminal.js';

let f: ReturnType<typeof fixture>, dir: string;
beforeEach(() => {
  f = fixture();
  createProduct(f.home, {
    id: 'demo',
    name: 'Demo',
    pattern: 'monorepo',
    repos: [{ name: 'app', path: f.repo, mode: 'existing' }],
    rules: '',
  });
  dir = join(f.home, 'demo');
  createGraph(dir, 'work', { title: 'Work' });
  writeGraph(dir, 'work', 'flowchart LR\na --> gate{Ship?}');
});
afterEach(() => f.cleanup());

const matrix = (allowUnsandboxed: boolean) =>
  Object.fromEntries(
    listHarnesses().map((adapter) => [
      adapter.id,
      Object.entries(eligibleRoles(adapter, { allowUnsandboxed }))
        .filter(([, result]) => result.eligible)
        .map(([role]) => role),
    ]),
  );
it('derives each built-in harness’s roles from its sandbox and orchestration records', () => {
  expect(matrix(false)).toEqual({
    claude: ['implementer', 'reviewer', 'orchestrator'],
    codex: ['implementer', 'reviewer'],
    opencode: [],
    antigravity: ['reviewer'],
    // Slice 10: the fake harness has a scripted orchestrator mode.
    fake: ['implementer', 'reviewer', 'orchestrator'],
  });
  // allowUnsandboxed lifts the sandbox rule for workers only: never the
  // orchestrator rule, never Antigravity's reviewer-only limit.
  expect(matrix(true)).toEqual({
    claude: ['implementer', 'reviewer', 'orchestrator'],
    codex: ['implementer', 'reviewer'],
    opencode: ['implementer', 'reviewer'],
    antigravity: ['reviewer'],
    // Slice 10: the fake harness has a scripted orchestrator mode.
    fake: ['implementer', 'reviewer', 'orchestrator'],
  });
  expect(
    roleEligibility(getHarness('opencode'), 'implementer', {
      allowUnsandboxed: true,
    }),
  ).toMatchObject({ eligible: true, unsandboxed: true });
  expect(roleEligibility(getHarness('codex'), 'orchestrator').reason).toMatch(
    /cannot orchestrate \(/,
  );
});
it('maps work kinds to roles', () => {
  expect(roleOfWork('implement')).toBe('implementer');
  expect(roleOfWork('classify')).toBe('implementer');
  expect(roleOfWork('review')).toBe('reviewer');
});
it('refuses Antigravity as implementer or orchestrator with a clear error', () => {
  const agy = getHarness('antigravity');
  for (const role of ['implementer', 'orchestrator'] as HarnessRole[])
    for (const allowUnsandboxed of [false, true])
      expect(() => assertRole(agy, role, { allowUnsandboxed })).toThrow(
        `Harness antigravity is reviewer only; it cannot run as ${role}`,
      );
  expect(() => assertRole(agy, 'reviewer')).not.toThrow();
});
it('refuses implement and classify work on Antigravity before any row exists', () => {
  writeJson(join(dir, 'product.json'), {
    ...readProduct(dir),
    allowUnsandboxed: true,
  });
  const input = {
    node: 'a',
    item: 'item-a',
    round: 1,
    harness: 'antigravity',
    brief: 'Review the change',
  };
  for (const kind of ['implement', 'classify'] as const)
    expect(() => reserveWork(dir, 'work', { ...input, kind })).toThrow(
      /reviewer only; it cannot run as implementer/,
    );
  expect(reserveWork(dir, 'work', { ...input, kind: 'review' })).toMatchObject({
    harness: 'antigravity',
    kind: 'review',
    result: 'queued',
  });
});
it('gives harnesses.json adapters worker roles only, never orchestration', () => {
  writeJson(join(dir, 'harnesses.json'), {
    grokish: { argv: ['grokish', '--print', '--', '{{brief}}'] },
  });
  const generic = loadGenericHarnesses(dir).grokish;
  expect(generic.roles).toEqual(['implementer', 'reviewer']);
  expect(eligibleRoles(generic)).toMatchObject({
    implementer: { eligible: false },
    reviewer: { eligible: false },
    orchestrator: { eligible: false },
  });
  const allowed = eligibleRoles(generic, { allowUnsandboxed: true });
  expect(allowed.implementer.eligible).toBe(true);
  expect(allowed.reviewer.eligible).toBe(true);
  expect(allowed.orchestrator).toMatchObject({
    eligible: false,
    reason:
      'Harness grokish is implementer and reviewer only; it cannot run as orchestrator',
  });
});

const hook = fileURLToPath(
  new URL('../bin/hooks/mg-master-pretooluse', import.meta.url),
);
function runHook(input: unknown, env: Record<string, string> = {}) {
  const out = spawnSync(hook, [], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: f.root,
      METAENGINEER_HOME: f.home,
      MG_MASTER: '1',
      ...env,
    },
  });
  expect(out.status).toBe(0);
  if (!out.stdout) return 'allow';
  const decision = JSON.parse(out.stdout) as {
    hookSpecificOutput: {
      hookEventName: string;
      permissionDecision: string;
      permissionDecisionReason: string;
    };
  };
  expect(decision.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  expect(decision.hookSpecificOutput.permissionDecision).toBe('deny');
  return decision.hookSpecificOutput.permissionDecisionReason;
}
// Invented hook inputs in Claude Code's PreToolUse shape; cwd is the product.
const call = (tool_name: string, tool_input: Record<string, unknown>) => ({
  session_id: 'fake-session',
  transcript_path: '/tmp/fake-transcript.jsonl',
  cwd: dir,
  hook_event_name: 'PreToolUse',
  tool_name,
  tool_input,
});
const bash = (command: string) => call('Bash', { command });
function secrets() {
  // A fake capability file and a symlink to its folder inside the product.
  mkdirSync(join(f.home, '.secrets'), { recursive: true });
  writeFileSync(join(f.home, '.secrets', 'master-r1.token'), 'FAKE\n');
  symlinkSync(join(f.home, '.secrets'), join(dir, 'keys'));
}
it('master hook: allows reads, mg and read-only lookups with no output', () => {
  secrets();
  for (const input of [
    call('Read', { file_path: join(dir, 'graphs', 'work.json') }),
    call('Grep', { pattern: 'token', path: join(dir, 'graphs') }),
    call('Glob', { pattern: '*.mmd', path: join(dir, 'graphs') }),
    // A repository outside the home holds no ledger.
    call('Grep', { pattern: 'x', path: f.repo }),
    bash('mg graph show g --json'),
    bash('  mg status'),
    // mg arguments are data for the server, whatever they say.
    bash('mg mark review done --note "git commit done by worker"'),
    bash("mg evidence a 'gh pr merge 12 | tee graphs/g.json; ok' --ok"),
    bash('mg gate open ship --note "a; b && c > d"'),
    bash("MG_GRAPH=x mg evidence a 'done' --note 'git commit'"),
    bash('MG_GRAPH=x MG_GRAPH="my graph" mg status'),
    bash("mg note add --text '.secrets/x'"),
    bash('mg evidence a "say \\"hi\\" $HOME" --ok'),
    bash('mg evidence a it\\;s --ok'),
    bash('cat graphs/work.json'),
    bash('head -n 5 AGENTS.md'),
    bash('tail -20 graphs/work.events.jsonl'),
    bash('ls -la'),
    bash('ls graphs'),
    bash('pwd'),
    bash('git status'),
    bash('git --no-pager log --oneline -3'),
    bash('git diff main...HEAD'),
    bash('git show HEAD:src/a.ts'),
    bash('git rev-parse --abbrev-ref HEAD'),
    bash("git branch --list 'feat/x'"),
  ])
    expect([input, runHook(input)]).toEqual([input, 'allow']);
});
it('master hook: denies subagents, file writes, secrets and every other shell command', () => {
  secrets();
  const only = /only one plain command runs here/;
  const secret = /secrets and the ledger are read only through mg/;
  const token = join(f.home, '.secrets', 'master-r1.token');
  const denied: [unknown, RegExp][] = [
    [call('Agent', { prompt: 'x' }), /native subagents/],
    [call('Task', { prompt: 'x' }), /native subagents/],
    [call('Workflow', { script: 'x' }), /native subagents/],
    [call('Write', { file_path: 'a.ts', content: 'x' }), /does not write/],
    [call('Edit', { file_path: 'a.ts' }), /does not write/],
    [call('MultiEdit', { file_path: 'a.ts' }), /does not write/],
    [call('NotebookEdit', { notebook_path: 'a.ipynb' }), /does not write/],
    // Read, Grep and Glob: the secrets and the ledger, also through a
    // symlink, a relative path or a search root that contains them.
    [call('Read', { file_path: token }), secret],
    [call('Read', { file_path: 'keys/master-r1.token' }), secret],
    [call('Read', { file_path: '.mg/ledger.db' }), secret],
    [call('Grep', { pattern: 'x', path: f.home }), secret],
    [call('Grep', { pattern: 'x', path: f.root }), secret],
    [call('Grep', { pattern: 'x', path: 'keys' }), secret],
    [call('Grep', { pattern: 'x', glob: '.secrets/*' }), secret],
    [call('Glob', { pattern: '**/.mg/*' }), secret],
    // Codex r3: a search rooted at or above a product reaches its ledger,
    // also by default (the root is the cwd, here the product).
    [call('Grep', { pattern: 'x' }), secret],
    [call('Grep', { pattern: 'x', path: dir }), secret],
    [call('Glob', { pattern: '**/*.db' }), secret],
    [call('Glob', { pattern: '*', path: '.' }), secret],
    [call('Glob', { pattern: '*', path: join(f.home, '.secrets') }), secret],
    // Codex r1: quoting or global options must not hide a command.
    [bash("git 'commit' -m x"), only],
    [bash('git "push" origin HEAD'), only],
    [bash('g\\it commit -m x'), only],
    [bash('gh -R o/r pr merge 12'), only],
    [bash('gh pr merge 12 --squash'), only],
    [bash("echo 'git commit'"), only],
    // Codex r2: reads that reach the secrets or the ledger.
    [bash(`cat ${token}`), secret],
    [bash("cat .sec'rets'/x"), secret],
    [bash('cat keys/master-r1.token'), secret],
    [bash('head -c 10 ../.secrets/master-r1.token'), secret],
    [bash('cat .mg/ledger.db'), secret],
    [bash('ls keys'), secret],
    [bash('cat .sec*/x'), only],
    [bash('cat .secret?/x'), only],
    [bash('cat .sec[r]ets/x'), only],
    [bash('cat .{secrets,x}/y'), only],
    [bash('cat ~/metaengineer/.secrets/x'), only],
    [bash('cat $HOME/x'), only],
    [bash('cat "$HOME/x"'), only],
    [bash("cat $'\\x2esecrets/x'"), only],
    [bash('cat $"x"'), only],
    [bash('grep -R token .'), only],
    [bash('rg token'), only],
    [bash('ls -R ..'), only],
    [bash('ls -laR'), only],
    [bash('cat'), only],
    [bash('git log --show-signature'), only],
    [bash('git -C repos/app status'), only],
    [bash('git -c core.pager=sh log'), only],
    [bash('git diff --no-index ../.secrets/x /dev/null'), only],
    [bash('git show HEAD:.mg/ledger.db'), secret],
    // Anything else not on the allowlist.
    [bash('git commit -m wip'), only],
    [bash('git diff --output=graphs/g.json'), only],
    [bash('git log --ext-diff'), only],
    [bash('git branch -D main'), only],
    [bash('git branch --list -D x'), only],
    [bash('which mg'), only],
    [bash('pwd -P x'), only],
    [bash('npm test'), only],
    [bash("sqlite3 .mg/ledger.db 'delete from agents'"), only],
    [bash("'mg' status"), only],
    [bash('$MG status'), only],
    [bash('PATH=/tmp/evil mg status'), only],
    [bash('GIT_PAGER=sh git log'), only],
    [bash("'MG_X'=1 git commit"), only],
    // Codex r3: assignments that clear a guard or point mg elsewhere.
    [bash('MG_SESSION= mg open'), only],
    [bash('MG_MASTER=0 mg status'), only],
    [bash('MG_CAPABILITY=x mg status'), only],
    [bash('MG_CAPABILITY_FILE=/tmp/t mg status'), only],
    [bash('MG_SERVER=http://127.0.0.1:1 mg status'), only],
    [bash('MG_PRODUCT=/tmp/p mg status'), only],
    [bash('METAENGINEER_HOME=/tmp/h mg status'), only],
    [bash('MG_GRAPH=x MG_SESSION= mg open'), only],
    [bash(''), only],
    [bash('MG_GRAPH=x'), only],
    // Tokenizer: chaining, redirects and substitution outside quotes.
    [bash('mg status; git commit -m x'), only],
    [bash('mg status && git push'), only],
    [bash('mg status || true'), only],
    [bash('mg status & sleep 1'), only],
    [bash('mg status | tee graphs/g.json'), only],
    [bash('mg status > graphs/g.json'), only],
    [bash('mg graph write g < plan.mmd'), only],
    [bash('cat graphs/g.json 2>/dev/null'), only],
    [bash('mg mark a done --note "$(git commit -m x)"'), only],
    [bash('mg mark a done --note `git push`'), only],
    [bash('mg status $(git push)'), only],
    [bash("mg status $'a'"), only],
    [bash('mg status\ngit commit -m x'), only],
    [bash('mg status \\\ngit push'), only],
    [bash('(mg status)'), only],
    [bash('mg mark a done --note "unclosed'), only],
    [bash("mg mark a done --note 'unclosed"), only],
    [bash('mg status \\'), only],
    [call('Bash', {}), /unreadable Bash command/],
    [{}, /unreadable hook input/],
    ['not json', /unreadable hook input/],
  ];
  for (const [input, reason] of denied)
    expect([input, runHook(input)]).toEqual([
      input,
      expect.stringMatching(reason),
    ]);
});
it('master hook: acts for masters only, not for every product terminal', () => {
  // A product terminal that is not a master session (MG_SESSION only).
  for (const env of [
    { MG_MASTER: '', MG_SESSION: 's-1' },
    { MG_MASTER: '0', MG_SESSION: 's-1' },
  ]) {
    expect(runHook(call('Agent', { prompt: 'x' }), env)).toBe('allow');
    expect(runHook('not json', env)).toBe('allow');
  }
  expect(runHook(bash('git commit -m x'), { MG_MASTER: '1' })).toMatch(
    /only one plain command/,
  );
});
it('registers the hook for every tool it decides on in session terminals', () => {
  const settings = masterHookSettings();
  const [entry] = settings.hooks.PreToolUse;
  expect(entry.hooks).toEqual([{ type: 'command', command: hook }]);
  const tools = entry.matcher.split('|');
  for (const tool of [
    'Bash',
    'Write',
    'Edit',
    'MultiEdit',
    'NotebookEdit',
    'Read',
    'Grep',
    'Glob',
    'Task',
    'Agent',
    'Workflow',
  ])
    expect(tools).toContain(tool);
  // The README's manual snippet uses the same matcher.
  expect(
    readFileSync(
      fileURLToPath(new URL('../README.md', import.meta.url)),
      'utf8',
    ),
  ).toContain(`"matcher": "${MASTER_HOOK_MATCHER}"`);
});
