import { jsonEvents, record, tokenSum } from './types.js';
import type { HarnessAdapter } from './types.js';

export const opencode: HarnessAdapter = {
  id: 'opencode',
  sandbox: {
    sandboxed: false,
    readOnlyEnforced: false,
    testedVersion: '1.17.0',
    testedOn: '2026-12-16',
    note: 'no OS sandbox: an implement run wrote outside its cwd; the plan agent is not an enforced read-only mode',
  },
  versionCommand: ['opencode', '--version'],
  command: ({ brief, cwd, readOnly, model }) => [
    'opencode',
    'run',
    '--format',
    'json',
    '--dir',
    cwd,
    ...(model !== undefined ? ['-m', model] : []),
    ...(readOnly ? ['--agent', 'plan'] : []),
    '--', // a brief that starts with "-" stays the prompt
    brief,
  ],
  parse(log) {
    let summary: string | undefined;
    let texts: string[] = [];
    const steps: (number | undefined)[] = [];
    let failed = false;
    for (const event of jsonEvents(log)) {
      const part = record(event.part);
      if (event.type === 'error') failed = true;
      if (event.type === 'step_start') texts = [];
      if (event.type === 'text' && typeof part.text === 'string')
        texts.push(part.text);
      if (event.type === 'step_finish') {
        summary = texts.length ? texts.join('\n') : undefined;
        texts = [];
        const tokens = record(part.tokens);
        const cache = record(tokens.cache);
        steps.push(
          tokenSum([tokens.total]) ??
            tokenSum(
              [tokens.input, tokens.output],
              [tokens.reasoning, cache.read, cache.write],
            ),
        );
      }
    }
    const tokens =
      steps.length && steps.every((n) => n !== undefined)
        ? tokenSum(steps)
        : undefined;
    return {
      ...(summary !== undefined ? { summary } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(failed || steps.length ? { ok: !failed && steps.length > 0 } : {}),
    };
  },
};
