import { jsonEvents, record, tokenSum } from './types.js';
import type { HarnessAdapter } from './types.js';

export const codex: HarnessAdapter = {
  id: 'codex',
  sandbox: {
    sandboxed: true,
    readOnlyEnforced: true,
    testedVersion: 'codex-cli 0.163.0',
    testedOn: '2026-12-16',
    note: 'OS sandbox: workspace-write without temp dirs; read-only for review',
  },
  orchestration: {
    // No command-line option verified that removes spawn_agent.
    canOrchestrate: false,
    localhost: true,
    // workspace-write already reaches 127.0.0.1 while DNS for other hosts
    // fails; network_access=true would open every host, so it is not used.
    localhostArgs: [],
    disallowedToolsArgs: null,
    secretsReadable: true,
    testedVersion: 'codex-cli 0.163.0',
    testedOn: '2026-12-31',
    note: 'localhost reached in workspace-write without network_access; spawn_agent still ran with --disable multi_agent, multi_agent_v2 (and code_mode_host, which also disabled the shell); exec loads user MCP servers from ~/.codex/config.toml; secrets dir readable (slice 9b)',
  },
  versionCommand: ['codex', '--version'],
  // Caller must spawn with stdin ignored: exec appends piped stdin to the prompt.
  command: ({ brief, cwd, readOnly, model, lastMessageFile }) => [
    'codex',
    'exec',
    '-s',
    readOnly ? 'read-only' : 'workspace-write',
    // workspace-write also allows $TMPDIR and /tmp by default; worktrees never need them.
    ...(readOnly
      ? []
      : [
          '-c',
          'sandbox_workspace_write.exclude_tmpdir_env_var=true',
          '-c',
          'sandbox_workspace_write.exclude_slash_tmp=true',
        ]),
    '-C',
    cwd,
    '--skip-git-repo-check',
    '--json',
    ...(model !== undefined ? ['-m', model] : []),
    ...(lastMessageFile !== undefined ? ['-o', lastMessageFile] : []),
    '--', // a brief that starts with "-" stays the prompt
    brief,
  ],
  parse(log) {
    let summary: string | undefined;
    const turns: (number | undefined)[] = [];
    let failed = false;
    for (const event of jsonEvents(log)) {
      const item = record(event.item);
      if (item.type === 'agent_message' && typeof item.text === 'string')
        summary = item.text;
      if (event.type === 'turn.failed' || event.type === 'error') failed = true;
      if (event.type === 'turn.completed') {
        const usage = record(event.usage);
        // input_tokens already includes cached_input_tokens. Do not add reasoning:
        // its inclusion in output_tokens is not independently verified for this CLI.
        turns.push(tokenSum([usage.input_tokens, usage.output_tokens]));
      }
    }
    const tokens =
      turns.length && turns.every((n) => n !== undefined)
        ? tokenSum(turns)
        : undefined;
    return {
      ...(summary !== undefined ? { summary } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(failed || turns.length ? { ok: !failed && turns.length > 0 } : {}),
    };
  },
};
