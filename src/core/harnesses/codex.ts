import { jsonEvents, record, tokenSum } from './types.js';
import type { HarnessAdapter } from './types.js';
import { secretsDenyPaths, secretsDir } from '../secrets.js';

const tomlKey = (path: string) => JSON.stringify(path);
/**
 * A permission profile (slice 9b) instead of -s: the same boundary as
 * workspace-write without temp folders (read everything, write the project
 * root except .git) or read-only, plus "none" for
 * $METAENGINEER_HOME/.secrets. JSON strings are valid TOML basic strings.
 */
export function codexProfileArgs(readOnly: boolean, dir = secretsDir()) {
  const entries = [
    '":root"="read"',
    ...(readOnly ? [] : ['":project_roots"="write"']),
    ...secretsDenyPaths(dir).map((path) => `${tomlKey(path)}="none"`),
  ];
  return [
    '-c',
    'default_permissions="metaengineer"',
    '-c',
    `permissions.metaengineer.filesystem={${entries.join(',')}}`,
  ];
}

export const codex: HarnessAdapter = {
  id: 'codex',
  sandbox: {
    sandboxed: true,
    readOnlyEnforced: true,
    testedVersion: 'codex-cli 0.163.0',
    testedOn: '2026-12-16',
    note: 'OS sandbox: workspace-write without temp dirs; read-only for review',
  },
  // The read-deny profile has no network (accepted 2027-01-01): Codex
  // workers and reviewers report through result.json and the shim only.
  agentApi: false,
  secrets: {
    canProtectSecrets: true,
    testedVersion: 'codex-cli 0.163.0',
    testedOn: '2027-01-01',
    note: 'permission profile with the secrets folder as none: cat fails with Operation not permitted in implement and review; the profile keeps the workspace-write boundary (write the project root except .git, no temp folders; escape tests re-run); without the rule the same probe read the token',
  },
  orchestration: {
    // No command-line option verified that removes spawn_agent.
    canOrchestrate: false,
    // With the slice 9b permission profile the sandbox has no network, so
    // 127.0.0.1 is refused too; network.enabled=true would open every host
    // (its domains list was not enforced in the probe), so it is not used.
    localhost: false,
    localhostArgs: null,
    disallowedToolsArgs: null,
    secretsReadable: false,
    testedVersion: 'codex-cli 0.163.0',
    testedOn: '2027-01-01',
    note: 'profile without network: 127.0.0.1 not reached (with -s workspace-write it was, 2026-12-31); spawn_agent still ran with --disable multi_agent, multi_agent_v2 (and code_mode_host, which also disabled the shell); exec loads user MCP servers from ~/.codex/config.toml; secrets dir unreadable with the profile',
  },
  versionCommand: ['codex', '--version'],
  // Caller must spawn with stdin ignored: exec appends piped stdin to the prompt.
  command: ({
    brief,
    cwd,
    readOnly,
    model,
    lastMessageFile,
    secretsDir: dir,
  }) => [
    'codex',
    'exec',
    // No temp folders either: worktrees never need $TMPDIR or /tmp.
    ...codexProfileArgs(readOnly, dir),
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
