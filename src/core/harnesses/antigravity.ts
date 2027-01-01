import { jsonEvents, record, tokenSum } from './types.js';
import type { HarnessAdapter } from './types.js';

export const ANTIGRAVITY_SANDBOX_SETTINGS = JSON.stringify({
  permissions: { deny: ['unsandboxed(*)', 'mcp(*)'] },
});
export const ANTIGRAVITY_REVIEW_SETTINGS = JSON.stringify({
  permissions: {
    deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)'],
  },
});
// Exit codes: 0 success, 1 error, 2 flag/usage error, 3 print timeout.
export const antigravity: HarnessAdapter = {
  id: 'antigravity',
  // Plan §8: not sandboxed, read-only enforced, so reviewer only; never an
  // implementer or orchestrator, whatever allowUnsandboxed says.
  roles: ['reviewer'],
  sandbox: {
    sandboxed: false,
    readOnlyEnforced: true,
    testedVersion: '1.5.12',
    testedOn: '2026-12-16',
    note: 'implement: the --sandbox shell still writes to /tmp and $TMPDIR (escaped in the test); review: write_file and command denied by rule',
  },
  versionCommand: ['agy', '--version'],
  // Caller must spawn with stdin ignored, even with --print, and with the
  // canonical (realpath) cwd: through a symlinked cwd agy denies its own files.
  // lastMessageFile is unsupported: the verdict is read from response in stdout.
  command: ({ brief, readOnly, model }) => [
    'agy',
    '--output-format',
    'json',
    '--disable-slash-commands',
    '--sandbox',
    '--settings',
    readOnly ? ANTIGRAVITY_REVIEW_SETTINGS : ANTIGRAVITY_SANDBOX_SETTINGS,
    ...(model !== undefined ? ['--model', model] : []),
    // agy has no positional prompt; binding the value keeps leading flags literal.
    `--print=${brief}`,
  ],
  parse(log) {
    const result = jsonEvents(log)
      .map((event) => (event.event === 'result' ? record(event.result) : event))
      .filter((event) => typeof event.status === 'string')
      .at(-1);
    if (!result) return {};
    const summary =
      typeof result.response === 'string' && result.response.trim()
        ? result.response
        : undefined;
    const usage = record(result.usage);
    // Final usage is cumulative: input excludes cache reads (always reported,
    // so required), output includes thinking. Errors (including print
    // timeout) and zero totals do not report usable counts.
    const tokens =
      result.status === 'SUCCESS'
        ? tokenSum([
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_read_tokens,
          ])
        : undefined;
    return {
      ...(summary !== undefined ? { summary } : {}),
      ...(tokens !== undefined && tokens > 0 ? { tokens } : {}),
      ok: result.status === 'SUCCESS' && summary !== undefined,
    };
  },
};
