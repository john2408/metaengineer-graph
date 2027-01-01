import { jsonEvents, record, tokenSum } from './types.js';
import type { HarnessAdapter, HarnessParseResult } from './types.js';
import { secretsDenyPaths, secretsDir } from '../secrets.js';

/**
 * Read-deny for $METAENGINEER_HOME/.secrets (slice 9b): the Bash sandbox
 * gets filesystem.denyRead, the Read/Glob/Grep tools a Read deny rule ("//"
 * marks an absolute path). Both spellings of a symlinked home are listed.
 */
export function claudeSecretsDeny(dir = secretsDir()) {
  const paths = secretsDenyPaths(dir);
  return {
    denyRead: paths,
    deny: paths.flatMap((path) => [`Read(/${path})`, `Read(/${path}/**)`]),
  };
}
// Bash sandbox settings; file edits still use acceptEdits permissions.
export function claudeSandboxSettings(dir?: string) {
  const { denyRead, deny } = claudeSecretsDeny(dir);
  return JSON.stringify({
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: { denyRead },
    },
    permissions: { deny },
  });
}
// Review runs have no Bash; the Read deny rule covers Read, Glob and Grep.
export function claudeReviewSettings(dir?: string) {
  return JSON.stringify({ permissions: { deny: claudeSecretsDeny(dir).deny } });
}
// Orchestrator launch class (slice 10): the same Bash sandbox, with network
// limited to the local server. Without allowedDomains, curl to 127.0.0.1 is
// refused; other hosts stay denied (spike 2026-12-31). A later --settings
// replaces the earlier sandbox object (probe 2027-01-01: the denyRead of the
// implement settings was lost), so it repeats the secrets read-deny.
export function claudeOrchestratorSettings(dir?: string) {
  const { denyRead, deny } = claudeSecretsDeny(dir);
  return JSON.stringify({
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: { denyRead },
      network: {
        allowLocalBinding: true,
        allowedDomains: ['127.0.0.1', 'localhost'],
      },
    },
    permissions: { deny },
  });
}
export function parseClaude(log: string): HarnessParseResult {
  const result = jsonEvents(log)
    .filter((event) => event.type === 'result')
    .at(-1);
  if (!result) return {};
  const usage = record(result.usage);
  const tokens = tokenSum(
    [usage.input_tokens, usage.output_tokens],
    [usage.cache_creation_input_tokens, usage.cache_read_input_tokens],
  );
  return {
    ...(typeof result.result === 'string' ? { summary: result.result } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ok: !result.is_error && result.subtype === 'success',
  };
}
/**
 * Claude Code's own temp folder. Its Bash sandbox lets an implement run write
 * here besides the worktree. Accepted as part of the sandbox boundary (John,
 * 2026-12-16): "own worktree + the CLI's own temp folder". It is shared by
 * every Claude Code session of the same user, so a worker can read and write
 * other sessions' temp files there.
 */
export function claudeOwnTemp(uid = process.getuid?.() ?? 0) {
  return `/tmp/claude-${uid}/`;
}
export const claude: HarnessAdapter = {
  id: 'claude',
  sandbox: {
    // Boundary: the worktree plus claudeOwnTemp() for implement runs. The
    // escape test checks that $TMPDIR, /tmp, other /tmp/claude* folders and
    // the home folder stay blocked.
    sandboxed: true,
    readOnlyEnforced: true,
    testedVersion: '2.1.346 (Claude Code)',
    testedOn: '2026-12-16',
    note: "implement: writes only in the worktree and Claude Code's own temp folder /tmp/claude-<uid>/ (accepted boundary; shared by all Claude Code sessions of the user); review: no write tools",
  },
  // Reaches 127.0.0.1 with the orchestrator settings (localhostArgs).
  agentApi: true,
  secrets: {
    canProtectSecrets: true,
    testedVersion: '2.1.358 (Claude Code)',
    testedOn: '2027-01-02',
    note: 'implement: sandbox.filesystem.denyRead blocks cat in Bash and the Read deny rule blocks the Read tool; review: the Read deny rule blocks Read, Grep and Glob on the folder (stream-json tool_result errors; implement offers only Bash and Read); without the rule the same probe read the token',
  },
  orchestration: {
    canOrchestrate: true,
    localhost: true,
    // A getter: the read-deny follows $METAENGINEER_HOME when it is read.
    get localhostArgs() {
      return ['--settings', claudeOrchestratorSettings()];
    },
    // Agent is the subagent tool (Task its old name); Workflow also starts
    // subagents. With them disallowed the init tool list has neither.
    disallowedToolsArgs: ['--disallowedTools', 'Agent,Task,Workflow'],
    secretsReadable: false,
    testedVersion: '2.1.358 (Claude Code)',
    testedOn: '2026-12-31',
    note: 'localhost needs sandbox.network.allowedDomains 127.0.0.1/localhost (refused with the implement settings); example.com stays denied; Skill can still run a skill in a subagent, none load with --setting-sources ""; secrets dir unreadable with the slice 9b read-deny rule (readable without it, 2026-12-31)',
  },
  versionCommand: ['claude', '--version'],
  command: ({ brief, readOnly, model, secretsDir: dir }) => [
    'claude',
    '-p',
    '--output-format',
    'json',
    // Load no user/project settings or MCP servers: their hooks and servers
    // run outside the permission rules (an MCP server wrote into the cwd in
    // the review escape test). OAuth login still works.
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
          claudeReviewSettings(dir),
        ]
      : ['acceptEdits', '--settings', claudeSandboxSettings(dir)]),
    ...(model !== undefined ? ['--model', model] : []),
    // `--` keeps a brief that starts with "-" from being read as a flag.
    '--',
    brief,
  ],
  parse: parseClaude,
};
