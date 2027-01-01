import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_HARNESS_IDS,
  getHarness,
  listHarnesses,
  loadGenericHarnesses,
} from '../src/core/harnesses/index.js';
import { parseVerdict } from '../src/core/harnesses/types.js';
import {
  ANTIGRAVITY_SANDBOX_SETTINGS,
  ANTIGRAVITY_REVIEW_SETTINGS,
} from '../src/core/harnesses/antigravity.js';
import {
  claudeOwnTemp,
  claudeReviewSettings,
} from '../src/core/harnesses/claude.js';

const brief = '--help spaces "quotes"\n$(touch /tmp/never-run)';
const cwd = '/tmp/worktree';
const script = fileURLToPath(
  new URL('../bin/mg-fake-harness', import.meta.url),
);
const secretsDir = '/home/example/.secrets';
const settings = `{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true,"allowUnsandboxedCommands":false,"filesystem":{"denyRead":["${secretsDir}"]}},"permissions":{"deny":["Read(/${secretsDir})","Read(/${secretsDir}/**)"]}}`;
const dirs: string[] = [];
afterEach(() =>
  dirs
    .splice(0)
    .forEach((dir) => rmSync(dir, { recursive: true, force: true })),
);
function product(config?: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'mg-harness-'));
  dirs.push(dir);
  if (config !== undefined)
    writeFileSync(join(dir, 'harnesses.json'), JSON.stringify(config));
  return dir;
}
function fixture(name: string) {
  return readFileSync(
    new URL(`./fixtures/harness-outputs/${name}`, import.meta.url),
    'utf8',
  );
}

describe('harness argv', () => {
  for (const readOnly of [false, true]) {
    for (const model of [undefined, 'example/model']) {
      for (const lastMessageFile of [undefined, '/tmp/last-message']) {
        it(`keeps prompt literal (review=${readOnly}, model=${model}, output=${lastMessageFile})`, () => {
          const input = {
            brief,
            cwd,
            readOnly,
            model,
            lastMessageFile,
            secretsDir,
          };
          const modelArgs = model ? ['-m', model] : [];
          expect(getHarness('claude').command(input)).toEqual([
            'claude',
            '-p',
            '--output-format',
            'json',
            '--strict-mcp-config',
            '--setting-sources',
            '',
            '--permission-mode',
            ...(readOnly
              ? [
                  'plan',
                  '--tools',
                  'Read,Glob,Grep',
                  '--settings',
                  claudeReviewSettings(secretsDir),
                ]
              : ['acceptEdits', '--settings', settings]),
            ...(model ? ['--model', model] : []),
            '--',
            brief,
          ]);
          expect(getHarness('codex').command(input)).toEqual([
            'codex',
            'exec',
            '-c',
            'default_permissions="metaengineer"',
            '-c',
            `permissions.metaengineer.filesystem={":root"="read",${readOnly ? '' : '":project_roots"="write",'}"${secretsDir}"="none"}`,
            '-C',
            cwd,
            '--skip-git-repo-check',
            '--json',
            ...modelArgs,
            ...(lastMessageFile ? ['-o', lastMessageFile] : []),
            '--',
            brief,
          ]);
          expect(getHarness('opencode').command(input)).toEqual([
            'opencode',
            'run',
            '--format',
            'json',
            '--dir',
            cwd,
            ...modelArgs,
            ...(readOnly ? ['--agent', 'plan'] : []),
            '--',
            brief,
          ]);
          expect(getHarness('antigravity').command(input)).toEqual([
            'agy',
            '--output-format',
            'json',
            '--disable-slash-commands',
            '--sandbox',
            '--settings',
            JSON.stringify({
              permissions: {
                deny: readOnly
                  ? ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)']
                  : ['unsandboxed(*)', 'mcp(*)'],
              },
            }),
            ...(model ? ['--model', model] : []),
            `--print=${brief}`,
          ]);
          expect(getHarness('fake').command(input)).toEqual([
            process.execPath,
            script,
            '--cwd',
            cwd,
            ...(readOnly ? ['--read-only'] : []),
            '--brief',
            brief,
          ]);
        });
      }
    }
  }
  it('keeps Antigravity slash commands literal in both modes', () => {
    for (const readOnly of [false, true]) {
      for (const brief of ['/config', '/usage']) {
        const argv = getHarness('antigravity').command({
          brief,
          cwd,
          readOnly,
        });
        expect(argv).toContain('--disable-slash-commands');
        expect(argv.at(-1)).toBe(`--print=${brief}`);
        expect(argv).not.toContain('--');
      }
    }
  });
  it('exports Antigravity sandbox and review permission settings', () => {
    expect(JSON.parse(ANTIGRAVITY_SANDBOX_SETTINGS)).toEqual({
      permissions: { deny: ['unsandboxed(*)', 'mcp(*)'] },
    });
    expect(JSON.parse(ANTIGRAVITY_REVIEW_SETTINGS)).toEqual({
      permissions: {
        deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)'],
      },
    });
  });
});

describe('real output parsers', () => {
  it.each([
    [
      'claude',
      'claude-implement.json',
      109665,
      'Appended `bye` to `a.txt` (now `hi` / `bye`).',
    ],
    ['codex', 'codex-review.jsonl', 55830, 'VERDICT: GO abc1234'],
    ['opencode', 'opencode-run.jsonl', 17085, 'OK'],
    [
      'antigravity',
      'antigravity-implement.json',
      30479,
      'I created [a.txt](file:///tmp/worktree/a.txt) with the line `hi` and verified its contents by running `cat a.txt`.\n',
    ],
  ] as const)(
    'parses %s capture with mixed stderr and a partial last line',
    (id, name, tokens, summary) => {
      expect(
        getHarness(id).parse(`stderr warning\n${fixture(name)}\n{"partial":`),
      ).toEqual({ tokens, summary, ok: true });
    },
  );
  for (const id of ['claude', 'codex', 'opencode', 'antigravity'] as const) {
    const ext = id === 'claude' || id === 'antigravity' ? 'json' : 'jsonl';
    it(`${id}: unknown usage and failure`, () => {
      expect(getHarness(id).parse(fixture(`${id}-no-usage.${ext}`))).toEqual({
        summary: 'OK',
        ok: true,
      });
      expect(getHarness(id).parse(fixture(`${id}-error.${ext}`)).ok).toBe(
        false,
      );
    });
  }
  it.each(BUILTIN_HARNESS_IDS)(
    '%s tolerates empty, garbage and malformed structures',
    (id) => {
      for (const log of [
        '',
        'garbage\n{',
        'null\n42\n[]',
        '{"type":"turn.completed","usage":null}\n{"type":"step_finish","part":null}',
      ]) {
        expect(() => getHarness(id).parse(log)).not.toThrow();
        expect(getHarness(id).parse(log).tokens).toBeUndefined();
      }
    },
  );
  it('sums Codex turns and treats either error event as a failure', () => {
    const log = fixture('codex-review.jsonl');
    expect(getHarness('codex').parse(log + log).tokens).toBe(111660);
    for (const type of ['turn.failed', 'error']) {
      expect(
        getHarness('codex').parse(`${log}\n${JSON.stringify({ type })}`).ok,
      ).toBe(false);
    }
  });
  it('uses the final Claude result and shares it with fake', () => {
    const log =
      fixture('claude-implement.json') + fixture('claude-no-usage.json');
    expect(getHarness('claude').parse(log)).toEqual({
      summary: 'OK',
      ok: true,
    });
    expect(getHarness('fake').parse(log)).toEqual({ summary: 'OK', ok: true });
  });
  it('uses the final Antigravity result, including stream wrappers', () => {
    const adapter = getHarness('antigravity');
    const success = fixture('antigravity-implement.json');
    const error = fixture('antigravity-error.json');
    const wrapped = JSON.stringify({
      event: 'result',
      result: JSON.parse(success),
    });
    expect(adapter.parse(`${error}\n${wrapped}`)).toEqual({
      summary: JSON.parse(success).response,
      tokens: 30479,
      ok: true,
    });
    expect(adapter.parse(`${wrapped}\n${error}`)).toEqual({ ok: false });
    expect(
      adapter.parse(
        `${success}\n${fixture('antigravity-no-usage.json')}\n{"status":null}`,
      ),
    ).toEqual({ summary: 'OK', ok: true });
    expect(adapter.parse('{"event":"init","cwd":"/tmp/worktree"}')).toEqual({});
    expect(adapter.parse('{"event":"result","result":null}')).toEqual({});
  });
  it('counts cumulative Antigravity input, output and cache reads only once', () => {
    const result = {
      status: 'SUCCESS',
      response: '4',
      usage: {
        input_tokens: 2690,
        output_tokens: 5875,
        thinking_tokens: 5873,
        cache_read_tokens: 7652,
        total_tokens: 8565,
      },
    };
    const log = JSON.stringify(result);
    expect(getHarness('antigravity').parse(`${log}\n${log}`)).toEqual({
      summary: '4',
      tokens: 16217,
      ok: true,
    });
    for (const status of ['ERROR', 'CANCELLED']) {
      expect(
        getHarness('antigravity').parse(JSON.stringify({ ...result, status })),
      ).toEqual({ summary: '4', ok: false });
    }
  });
  it('treats Antigravity errors, timeouts and empty responses as incomplete', () => {
    for (const name of ['antigravity-error.json', 'antigravity-timeout.json']) {
      expect(getHarness('antigravity').parse(fixture(name))).toEqual({
        ok: false,
      });
    }
    // Real capture: a permission auto-denied in headless mode ends the turn
    // with status SUCCESS and an empty response.
    expect(
      getHarness('antigravity').parse(fixture('antigravity-denied.json')),
    ).toEqual({ tokens: 10512, ok: false });
    for (const response of ['', ' \n\t', null]) {
      expect(
        getHarness('antigravity').parse(
          JSON.stringify({ status: 'SUCCESS', response }),
        ),
      ).toEqual({ ok: false });
    }
  });
  it('leaves incomplete or zero Antigravity usage unknown', () => {
    for (const usage of [
      { input_tokens: 5 },
      { output_tokens: 5, cache_read_tokens: 9 },
      { input_tokens: 5, output_tokens: 2 },
      { input_tokens: 5, output_tokens: 2, cache_read_tokens: null },
      { input_tokens: 5, output_tokens: 2, cache_read_tokens: -1 },
      { input_tokens: 5, output_tokens: -1 },
      {
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 0,
      },
    ]) {
      expect(
        getHarness('antigravity').parse(
          JSON.stringify({ status: 'SUCCESS', response: 'OK', usage }),
        ),
      ).toEqual({ summary: 'OK', ok: true });
    }
  });
  it('uses only final OpenCode step text, sums steps, and falls back to token components', () => {
    const log =
      fixture('opencode-run.jsonl') +
      [
        { type: 'step_start', part: { type: 'step-start' } },
        { type: 'text', part: { type: 'text', text: 'Final' } },
        { type: 'text', part: { type: 'text', text: 'answer' } },
        {
          type: 'step_finish',
          part: {
            tokens: {
              input: 10,
              output: 2,
              reasoning: 3,
              cache: { read: 4, write: 5 },
            },
          },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join('\n');
    expect(getHarness('opencode').parse(log)).toEqual({
      summary: 'Final\nanswer',
      tokens: 17109,
      ok: true,
    });
    expect(
      getHarness('opencode').parse(log + '\n' + fixture('opencode-error.jsonl'))
        .ok,
    ).toBe(false);
  });
  it('does not turn a partially unreported multi-step run into a known total', () => {
    for (const [id, first, second] of [
      ['codex', 'codex-review.jsonl', 'codex-no-usage.jsonl'],
      ['opencode', 'opencode-run.jsonl', 'opencode-no-usage.jsonl'],
    ])
      expect(
        getHarness(id).parse(fixture(first) + fixture(second)).tokens,
      ).toBeUndefined();
  });
  it('treats usage missing a required count as unknown, not a smaller total', () => {
    const claudeLog = (usage: object) =>
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'x',
        usage,
      });
    expect(
      getHarness('claude').parse(claudeLog({ input_tokens: 5 })).tokens,
    ).toBeUndefined();
    expect(
      getHarness('claude').parse(
        claudeLog({ output_tokens: 5, cache_read_input_tokens: 9 }),
      ).tokens,
    ).toBeUndefined();
    expect(
      getHarness('claude').parse(
        claudeLog({ input_tokens: 5, output_tokens: 2 }),
      ).tokens,
    ).toBe(7);
    const codexTurn = (usage: object) =>
      `{"type":"turn.completed","usage":${JSON.stringify(usage)}}`;
    expect(
      getHarness('codex').parse(codexTurn({ input_tokens: 5 })).tokens,
    ).toBeUndefined();
    expect(
      getHarness('codex').parse(
        codexTurn({ input_tokens: 5, output_tokens: -1 }),
      ).tokens,
    ).toBeUndefined();
    const step = (tokens: object) =>
      JSON.stringify({ type: 'step_finish', part: { tokens } });
    expect(
      getHarness('opencode').parse(step({ input: 5 })).tokens,
    ).toBeUndefined();
    expect(
      getHarness('opencode').parse(
        step({ input: 5, output: 1, cache: { read: 4 } }),
      ).tokens,
    ).toBe(10);
  });
});

describe('generic harnesses and registry', () => {
  it('loads templates, substitutes inside elements, and uses reviewArgv', () => {
    const generic = loadGenericHarnesses(
      product({
        aider: {
          argv: [
            'aider',
            '--model={{model}}',
            '{{brief}}',
            '{{cwd}}',
            '{{model}}',
            '{{readOnly}}',
          ],
          reviewArgv: ['review', '{{brief}}', '{{readOnly}}'],
        },
      }),
    );
    expect(
      generic.aider.command({ brief, cwd, model: 'x', readOnly: false }),
    ).toEqual(['aider', '--model=x', brief, cwd, 'x', 'false']);
    expect(generic.aider.command({ brief, cwd, readOnly: true })).toEqual([
      'review',
      brief,
      'true',
    ]);
    expect(() =>
      generic.aider.command({ brief, cwd, readOnly: false }),
    ).toThrow(/model/);
    expect(generic.aider.sandbox).toMatchObject({
      sandboxed: false,
      readOnlyEnforced: false,
    });
    expect(getHarness('aider', { genericHarnesses: generic })).toBe(
      generic.aider,
    );
    expect(generic.aider.parse('first\n  final  \n')).toEqual({
      summary: 'final',
    });
    expect(generic.aider.parse('x'.repeat(600)).summary).toHaveLength(500);
    expect(generic.aider.parse(' \n')).toEqual({});
  });
  it('falls back to argv for review and never recursively substitutes prompt text', () => {
    const { custom } = loadGenericHarnesses(
      product({ custom: { argv: ['tool', '{{brief}}', '{{readOnly}}'] } }),
    );
    expect(custom.command({ brief: '{{model}}', cwd, readOnly: true })).toEqual(
      ['tool', '{{model}}', 'true'],
    );
  });
  it('returns an empty registry for a missing file', () =>
    expect(loadGenericHarnesses(product())).toEqual({}));
  it.each([
    { custom: { argv: [] } },
    { custom: { argv: [1] } },
    { custom: { argv: [''] } },
    { custom: { argv: ['tool'], reviewArgv: [] } },
    { custom: { argv: 'tool' } },
    { 'Bad-id': { argv: ['tool'] } },
    { ['a'.repeat(33)]: { argv: ['tool'] } },
    { custom: null },
    [],
    null,
    ...BUILTIN_HARNESS_IDS.map((id) => ({ [id]: { argv: ['tool'] } })),
  ])('rejects invalid configuration %j', (config) =>
    expect(() => loadGenericHarnesses(product(config))).toThrow(),
  );
  it('names unknown placeholders and the harness at load time', () => {
    expect(() =>
      loadGenericHarnesses(
        product({ custom: { argv: ['tool', '{{unknown}}'] } }),
      ),
    ).toThrow(/custom.*unknown/);
    expect(() =>
      loadGenericHarnesses(
        product({ custom: { argv: ['tool'], reviewArgv: ['{{bad}}'] } }),
      ),
    ).toThrow(/custom.*bad/);
    for (const argv of [
      ['sh', '-c', '{{brief}}'],
      ['/bin/bash', '{{brief}}'],
      ['env', 'aider', '{{brief}}'],
      ['tool', '-e', '{{brief}}'],
      ['tool', '--message={{brief}}'],
      ['awk', '{{brief}}', '/dev/null'],
      ['/usr/bin/sed', '{{brief}}'],
    ])
      expect(() => loadGenericHarnesses(product({ custom: { argv } }))).toThrow(
        /custom.*brief/,
      );
    expect(
      loadGenericHarnesses(
        product({
          custom: { argv: ['aider', '--message', '--', '{{brief}}'] },
        }),
      ).custom.command({ brief: '-x; rm -rf /', cwd: '/w', readOnly: false }),
    ).toEqual(['aider', '--message', '--', '-x; rm -rf /']);
    for (const exe of ['{{brief}}', '{{cwd}}/tool', 'x{{model}}'])
      for (const key of ['argv', 'reviewArgv'])
        expect(() =>
          loadGenericHarnesses(
            product({ custom: { argv: ['tool'], [key]: [exe, '{{brief}}'] } }),
          ),
        ).toThrow(/custom.*executable/);
  });
  it('records the Claude boundary as worktree plus its own temp folder', () => {
    const record = getHarness('claude').sandbox;
    expect(record.sandboxed).toBe(true);
    expect(record.note).toContain('/tmp/claude-<uid>/');
    expect(claudeOwnTemp(501)).toBe('/tmp/claude-501/');
  });
  it('lists built-ins with sandbox records and rejects unknown/prototype ids', () => {
    expect(listHarnesses().map((h) => h.id)).toEqual([
      'claude',
      'codex',
      'opencode',
      'antigravity',
      'fake',
    ]);
    const records = Object.fromEntries(
      listHarnesses().map((h) => [h.id, h.sandbox]),
    );
    expect(records).toMatchObject({
      claude: { sandboxed: true, readOnlyEnforced: true },
      codex: { sandboxed: true, readOnlyEnforced: true },
      opencode: { sandboxed: false, readOnlyEnforced: false },
      antigravity: {
        sandboxed: false,
        readOnlyEnforced: true,
        testedVersion: '1.5.12',
      },
      fake: {
        sandboxed: true,
        readOnlyEnforced: true,
        testedVersion: 'fake-1',
      },
    });
    expect(getHarness('antigravity').versionCommand).toEqual([
      'agy',
      '--version',
    ]);
    for (const record of Object.values(records)) {
      expect(record.testedVersion).toEqual(expect.any(String));
      expect(record.testedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(record.note).toEqual(expect.any(String));
      // sandboxed implies an enforced read-only mode
      if (record.sandboxed) expect(record.readOnlyEnforced).toBe(true);
    }
    for (const id of ['missing', 'toString', '__proto__'])
      expect(() => getHarness(id)).toThrow(/Unknown harness/);
  });
});

describe('parseVerdict', () => {
  it('reads GO, NO_GO and the last matching line', () => {
    expect(parseVerdict('VERDICT: GO abc1234')).toEqual({
      verdict: 'GO',
      commit: 'abc1234',
    });
    expect(
      parseVerdict('VERDICT: GO abc1234\nVERDICT: NO_GO deadbeef findings'),
    ).toEqual({ verdict: 'NO_GO', commit: 'deadbeef' });
  });
  it.each([
    '',
    'VERDICT: GO abc123',
    'VERDICT: GO xyz1234',
    `VERDICT: GO ${'a'.repeat(41)}`,
    'prefix VERDICT: GO abc1234',
  ])('rejects %s', (text) => expect(parseVerdict(text)).toBeNull());
});
