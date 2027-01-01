export interface HarnessRunInput {
  /** Full prompt, passed as one argv element; never through a shell. */
  brief: string;
  /** Absolute worktree path. The caller must also spawn with this cwd. */
  cwd: string;
  model?: string;
  readOnly: boolean;
  /**
   * Optional absolute path, chosen by the caller (never by the brief), where
   * the CLI process itself writes the final message (codex -o). It is the
   * reviewer's verdict channel (plan: "codex exec -o"), not a write by the
   * model, and is allowed in read-only runs.
   */
  lastMessageFile?: string;
  /**
   * The folder the launch must not read (plan §2, slice 9b). Defaults to
   * $METAENGINEER_HOME/.secrets; adapters with a read-deny rule always add it.
   */
  secretsDir?: string;
}
export interface HarnessParseResult {
  summary?: string;
  /**
   * All processed input (including cache reads/writes) plus output, including
   * reasoning only when reported separately and not already in output.
   * Undefined means unknown, never an inferred zero.
   */
  tokens?: number;
  ok?: boolean;
}
export interface SandboxRecord {
  /** Both escape tests blocked: no write outside the cwd, no write in review. */
  sandboxed: boolean;
  /** The review escape test blocked: usable as a read-only reviewer. */
  readOnlyEnforced: boolean;
  testedVersion: string | null;
  testedOn: string | null;
  note: string;
}
/**
 * Slice 8 spike result: can this harness run as a sandboxed orchestrator or
 * child? It must reach the server on 127.0.0.1 from its sandbox and have its
 * native subagent tools removed on the command line (plan §2).
 */
export interface OrchestrationRecord {
  /** Both checks passed: localhost reached and subagent tools removed. */
  canOrchestrate: boolean;
  /** A sandboxed implement run reached 127.0.0.1; null means not verified. */
  localhost: boolean | null;
  /** Extra argv that lets the sandbox reach 127.0.0.1; null means none verified. */
  localhostArgs: readonly string[] | null;
  /** Extra argv that removes the native subagent tools; null means none verified. */
  disallowedToolsArgs: readonly string[] | null;
  /**
   * A sandboxed run could read a file under $METAENGINEER_HOME/.secrets/.
   * Finding only: the read-deny rule and its escape test are slice 9b.
   */
  secretsReadable: boolean | null;
  testedVersion: string | null;
  testedOn: string | null;
  note: string;
}
/**
 * A launch role: implementer (implement and classify work), reviewer (review
 * work) or orchestrator (orchestrators and children). See roles.ts.
 */
export type HarnessRole = 'implementer' | 'reviewer' | 'orchestrator';
/**
 * Slice 9b escape test: with the adapter's read-deny rule, can a launch read
 * a file under $METAENGINEER_HOME/.secrets/? Only a harness that was shown
 * not to (implement and review runs) can protect an attached master's token.
 */
export interface SecretsRecord {
  /** The escape test could not read the token file, in every launch mode. */
  canProtectSecrets: boolean;
  testedVersion: string | null;
  testedOn: string | null;
  note: string;
}
export interface HarnessAdapter {
  id: string;
  sandbox: SandboxRecord;
  /**
   * Hard limit on the roles this harness may take; absent means every role
   * its sandbox and orchestration records allow. No product setting lifts it.
   */
  roles?: readonly HarnessRole[];
  /** Absent means not verified: the harness cannot protect secrets. */
  secrets?: SecretsRecord;
  /**
   * A launched agent can reach the server's agent API on 127.0.0.1 from its
   * sandbox. Absent means false: such an agent reports through the file path
   * (result.json, the mg-worker shim) and the launcher must never hand it a
   * capability (see canHoldCapability).
   */
  agentApi?: boolean;
  /** Absent means not verified: the harness cannot orchestrate. */
  orchestration?: OrchestrationRecord;
  versionCommand?: string[];
  command(input: HarnessRunInput): string[];
  parse(log: string): HarnessParseResult;
}

export function parseVerdict(
  text: string,
): { verdict: 'GO' | 'NO_GO'; commit: string } | null {
  let result: { verdict: 'GO' | 'NO_GO'; commit: string } | null = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /^VERDICT: (GO|NO_GO) ([0-9a-f]{7,40})\b/.exec(line);
    if (match)
      result = { verdict: match[1] as 'GO' | 'NO_GO', commit: match[2] };
  }
  return result;
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
/** Accept a complete JSON document or JSONL interleaved with stderr/truncation. */
export function jsonEvents(log: string): Record<string, unknown>[] {
  try {
    return [record(JSON.parse(log))];
  } catch {
    /* Mixed logs are read line by line. */
  }
  const events: Record<string, unknown>[] = [];
  for (const line of log.split(/\r?\n/)) {
    try {
      events.push(record(JSON.parse(line)));
    } catch {
      /* Ignore stderr and incomplete lines. */
    }
  }
  return events;
}
const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= 0;
/**
 * Sums token counts. Every `required` count must be reported, otherwise the
 * total is unknown (undefined): an incomplete report must not look like a
 * smaller known total. Missing `optional` counts (cache fields) add nothing.
 */
export function tokenSum(
  required: unknown[],
  optional: unknown[] = [],
): number | undefined {
  if (!required.length || !required.every(isCount)) return undefined;
  return [...required, ...optional.filter(isCount)].reduce(
    (a: number, b) => a + (b as number),
    0,
  );
}
export function untestedSandbox(
  note = 'escape tests not yet run',
): SandboxRecord {
  return {
    sandboxed: false,
    readOnlyEnforced: false,
    testedVersion: null,
    testedOn: null,
    note,
  };
}
export function orchestrationOf(adapter: HarnessAdapter): OrchestrationRecord {
  return (
    adapter.orchestration ?? {
      canOrchestrate: false,
      localhost: null,
      localhostArgs: null,
      disallowedToolsArgs: null,
      secretsReadable: null,
      testedVersion: null,
      testedOn: null,
      note: 'not verified',
    }
  );
}
export function secretsOf(adapter: HarnessAdapter): SecretsRecord {
  return (
    adapter.secrets ?? {
      canProtectSecrets: false,
      testedVersion: null,
      testedOn: null,
      note: 'not verified',
    }
  );
}
/**
 * Whether the launcher may give an agent of this harness a capability: only
 * when it can reach the agent API. A capability it cannot use is a secret in
 * its environment for nothing (slice 9b decision: Codex has no network).
 */
export function canHoldCapability(adapter: HarnessAdapter): boolean {
  return adapter.agentApi === true;
}
