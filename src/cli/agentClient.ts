/**
 * API-only mode (plan §2): when a capability is present, the CLI never writes
 * graph files or the ledger itself. The commands agents need go to the
 * server's `/api/agent/*` with the capability; every other command is
 * refused. The token is never printed, logged or put in an error message.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noSymlink } from '../core/files.js';
import {
  attachedRuns,
  readMasterToken,
  removeMasterToken,
} from '../core/secrets.js';
import { findProduct, homeDir } from '../core/products.js';
import { findServerOrigin, noServerMessage } from '../core/server.js';
import type { parseArgs } from './args.js';

type Args = ReturnType<typeof parseArgs>;
export const CAPABILITY_ENV = 'MG_CAPABILITY';
export const CAPABILITY_FILE_ENV = 'MG_CAPABILITY_FILE';
/** Origin of the server that issued the capability, set by the launcher. */
export const SERVER_ENV = 'MG_SERVER';

/**
 * The capability from MG_CAPABILITY, else from the file MG_CAPABILITY_FILE
 * names. Either variable being set at all, even empty, means API-only mode:
 * an empty or unreadable value fails closed instead of falling back to
 * direct writes. Undefined only when neither is set.
 */
export function readCapability(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const direct = env[CAPABILITY_ENV];
  const file = env[CAPABILITY_FILE_ENV];
  if (direct === undefined && file === undefined) return undefined;
  if (direct !== undefined) {
    if (!direct.trim())
      throw new Error(
        `${CAPABILITY_ENV} is set but empty; refusing to run without the agent API`,
      );
    return direct.trim();
  }
  if (!file!.trim())
    throw new Error(
      `${CAPABILITY_FILE_ENV} is set but empty; refusing to run without the agent API`,
    );
  const path = resolve(file!);
  noSymlink(path);
  const token = readFileSync(path, 'utf8').trim();
  if (!token)
    throw new Error(
      `${CAPABILITY_FILE_ENV} names an empty file; refusing to run without the agent API`,
    );
  return token;
}

/** Commands API-only mode supports, with their argument count and options. */
const SUPPORTED: Record<string, [number, string[]]> = {
  status: [1, ['graph']],
  mark: [3, ['graph', 'note']],
  evidence: [3, ['graph', 'link', 'ok', 'fail']],
  'agent heartbeat': [2, []],
  'agent report': [3, []],
};

/**
 * The token goes only to the local server: http://127.0.0.1:<port>, the
 * only address it binds and the only Host it accepts. Anything else is
 * refused before sending.
 */
export function loopbackOrigin(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${SERVER_ENV} is not a URL`);
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.username ||
    url.password ||
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash
  )
    throw new Error(`${SERVER_ENV} must be http://127.0.0.1:<port>`);
  return url.origin;
}

async function serverOrigin() {
  const origin = process.env[SERVER_ENV];
  if (origin !== undefined) return loopbackOrigin(origin);
  // Same record as mg serve, but the startup token is never read here.
  const home = homeDir();
  const found = await findServerOrigin(home);
  if (!found) throw new Error(noServerMessage(home));
  return loopbackOrigin(found);
}

async function call(
  /** Undefined only for the pairing routes, which take no credentials. */
  token: string | undefined,
  product: string,
  action: string,
  body?: Record<string, unknown>,
  query?: Record<string, string>,
) {
  const url = new URL(
    `/api/agent/${encodeURIComponent(product)}/${action}`,
    await serverOrigin(),
  );
  for (const [key, value] of Object.entries(query ?? {}))
    url.searchParams.set(key, value);
  let response: Response;
  try {
    response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(
      `cannot reach the MetaEngineer Graph server at ${url.origin}: ${(error as Error).message}`,
    );
  }
  const value = (await response.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
  };
  if (!response.ok)
    throw new Error(
      `agent API refused ${action}: ${value.error ?? response.statusText}${value.code ? ` (${value.code})` : ''}`,
    );
  return value as Record<string, unknown>;
}

export const MASTER_ENV = 'MG_MASTER';
export const RUN_ENV = 'MG_RUN';
function productName(args: Args) {
  return basename(
    findProduct(
      resolve(args.value('product') ?? process.cwd()),
      args.has('product') ? undefined : process.env.MG_PRODUCT,
    ),
  );
}
/**
 * The attached master's token from $METAENGINEER_HOME/.secrets (never
 * printed): the given run, else the product's only attached run whose token
 * the server still accepts. Token files the server refuses (revoked,
 * expired, run ended) are ignored and removed.
 */
async function masterToken(product: string, run: string | undefined) {
  const home = homeDir();
  const live: { run: string; token: string }[] = [];
  for (const candidate of run !== undefined
    ? [run]
    : attachedRuns(home, product)) {
    const token = readMasterToken(home, product, candidate);
    if (!token) continue;
    try {
      await call(token, product, 'status');
      live.push({ run: candidate, token });
    } catch (error) {
      if (!/\(capability_[a-z]+\)$/.test((error as Error).message)) throw error;
      removeMasterToken(home, product, candidate);
    }
  }
  if (live.length > 1)
    throw new Error(
      `several attached runs (${live.map((l) => l.run).join(', ')}): set ${RUN_ENV} or pass --run`,
    );
  if (!live.length)
    throw new Error(
      `no attached master for ${product}${run ? ` run ${run}` : ''}; run mg master attach`,
    );
  return live[0].token;
}
/**
 * With MG_MASTER=1 (the attached master's shell) mg loads the master
 * capability from the secrets folder and runs API-only, as with
 * MG_CAPABILITY. It fails closed when no live token is there.
 */
export async function masterCapability(
  args: Args,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (env[MASTER_ENV] === undefined) return undefined;
  if (env[MASTER_ENV] !== '1')
    throw new Error(`${MASTER_ENV} must be 1 when set`);
  return masterToken(productName(args), env[RUN_ENV] || undefined);
}

/** Runs one command through the agent API; refuses everything else. */
export async function runAgentCommand(
  args: Args,
  token: string,
  emit: (value: unknown, plain: string) => void,
) {
  const [command, action, id] = args.words;
  const key = command === 'agent' ? `${command} ${action}` : command;
  if (!Object.hasOwn(SUPPORTED, key))
    throw new Error(
      `with a capability (${CAPABILITY_ENV}) mg changes state only through the agent API; ${[command, action].filter(Boolean).join(' ')} is not available (supported: ${Object.keys(SUPPORTED).join(', ')})`,
    );
  args.check(...SUPPORTED[key]);
  if (args.has('ok') && args.has('fail'))
    throw new Error('--ok and --fail are mutually exclusive');
  // Reads product.json only; the server resolves the graph from the run.
  const product = basename(
    findProduct(
      resolve(args.value('product') ?? process.cwd()),
      args.has('product') ? undefined : process.env.MG_PRODUCT,
    ),
  );
  const graph = args.value('graph') ?? process.env.MG_GRAPH;
  const scoped: Record<string, string> = graph === undefined ? {} : { graph };
  if (key === 'status') {
    const result = await call(token, product, 'status', undefined, scoped);
    const nodes = result.nodes as Record<
      string,
      { status: string; owner: string; agent?: string; note?: string }
    >;
    emit(
      result,
      `${String(result.title)}\n${Object.entries(nodes)
        .map(
          ([node, state]) =>
            `${node}\t${state.status}\t${state.owner}\t${state.agent ?? ''}${state.note ? `\t${state.note}` : ''}`,
        )
        .join('\n')}`,
    );
  } else if (key === 'mark') {
    const node = await call(token, product, 'mark', {
      ...scoped,
      node: action,
      status: id,
      ...(args.has('note') ? { note: args.value('note') } : {}),
    });
    emit(
      node,
      `${action}: ${String(node.status)}${node.note ? ` — ${String(node.note)}` : ''}`,
    );
  } else if (key === 'evidence') {
    const evidence = await call(token, product, 'evidence', {
      ...scoped,
      node: action,
      summary: id,
      ...(args.has('link') ? { link: args.value('link') } : {}),
      ...(args.has('ok')
        ? { ok: true }
        : args.has('fail')
          ? { ok: false }
          : {}),
    });
    emit(evidence, `${action}: ${String(evidence.summary)}`);
  } else if (key === 'agent heartbeat') {
    const beat = await call(token, product, 'heartbeat', {});
    emit(beat, `heartbeat ${String(beat.heartbeatAt)}`);
  } else {
    if (id !== 'done' && id !== 'failed')
      throw new Error('mg agent report needs done or failed');
    const report = await call(token, product, 'report', { status: id });
    emit(report, `reported ${id}`);
  }
}

/** The plugin client this shell runs in, as a label for the pairing request. */
export function detectClient(env: NodeJS.ProcessEnv = process.env) {
  if (env.CLAUDECODE) return 'claude';
  if (Object.keys(env).some((key) => key.startsWith('CODEX_'))) return 'codex';
  if (env.OPENCODE) return 'opencode';
  return 'shell';
}
// src/ and dist/ have the same depth below the package root.
const masterHook = fileURLToPath(
  new URL('../../bin/hooks/mg-master-pretooluse', import.meta.url),
);
/**
 * How to turn on the master PreToolUse hook (slice 19); never written for
 * the user. Without the hook in this mg version, a pointer to the docs.
 */
export function masterHookHint(hook = masterHook) {
  if (!existsSync(hook))
    return 'Native subagents are not blocked by a hook in this mg version; see the plugin install guide (docs: getting-started/plugins) for the master hook.';
  const settings = {
    hooks: {
      PreToolUse: [
        {
          // Same as MASTER_HOOK_MATCHER in src/server/terminal.ts (which loads
          // node-pty, so it is not imported here); a test keeps them equal.
          matcher:
            'Bash|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|Glob|Task|Agent|Workflow',
          hooks: [{ type: 'command', command: hook }],
        },
      ],
    },
  };
  return `To apply the master rules (no native subagents) in this Claude Code session, start it with MG_MASTER=1 and add to .claude/settings.local.json:\n${JSON.stringify(settings)}`;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
/**
 * mg master attach | detach (slice 9b). Attach asks the server for a pairing,
 * prints the code for the operator to type in the UI and waits. The server
 * writes the master capability to the secrets folder; it never reaches this
 * process's output. Detach revokes it and removes the file.
 */
export async function runMasterCommand(
  args: Args,
  emit: (value: unknown, plain: string) => void,
  log: (line: string) => void = (line) => console.error(line),
) {
  const [, action] = args.words;
  if (action !== 'attach' && action !== 'detach' && action !== 'status')
    throw new Error('usage: mg master attach|detach|status [--run <id>]');
  if (process.env.MG_WORK || process.env.MG_SESSION)
    throw new Error(
      'mg master attach is for your own Claude Code, Codex or OpenCode session, not an agent or app terminal',
    );
  args.check(2, action === 'attach' ? ['run', 'client', 'timeout'] : ['run']);
  const product = productName(args);
  const run = args.value('run');
  if (action === 'status') {
    const result = await call(
      await masterToken(product, run),
      product,
      'status',
    );
    const cap = result.capability as { run: string; expiresAt: string };
    emit(
      result,
      `Master of run ${cap.run} (${String(result.id)}), expires ${cap.expiresAt}`,
    );
    return;
  }
  if (action === 'detach') {
    const token = await masterToken(product, run);
    const result = await call(token, product, 'detach', {});
    emit(result, `Detached from run ${String(result.run)}; token removed`);
    return;
  }
  const timeout = Number(args.value('timeout') ?? 600);
  if (!Number.isFinite(timeout) || timeout <= 0)
    throw new Error('--timeout must be a positive number of seconds');
  const request = await call(undefined, product, 'pairing', {
    ...(run !== undefined ? { run } : {}),
    client: args.value('client') ?? detectClient(),
  });
  log(
    `Pairing code: ${String(request.code)}\nOpen MetaEngineer Graph (product ${product}) and type this code to approve this session as master of run ${String(request.run)}.`,
  );
  const deadline = Date.now() + timeout * 1000;
  for (;;) {
    const state = await call(
      undefined,
      product,
      `pairing/${encodeURIComponent(String(request.id))}`,
    );
    if (state.status === 'approved') {
      emit(
        { run: state.run, graph: state.graph, tokenFile: state.tokenFile },
        `Attached as master of run ${String(state.run)}. The capability is in ${String(state.tokenFile)} (not shown).\n${masterHookHint()}`,
      );
      return;
    }
    if (state.status !== 'pending')
      throw new Error(`pairing ${String(state.status)}; nothing was attached`);
    if (Date.now() > deadline)
      throw new Error(
        'pairing not approved in time; run mg master attach again',
      );
    await sleep(1000);
  }
}
