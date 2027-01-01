/**
 * API-only mode (plan §2): when a capability is present, the CLI never writes
 * graph files or the ledger itself. The commands agents need go to the
 * server's `/api/agent/*` with the capability; every other command is
 * refused. The token is never printed, logged or put in an error message.
 */
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { noSymlink } from '../core/files.js';
import { findProduct, homeDir } from '../core/products.js';
import { findServer, noServerMessage } from '../core/server.js';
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
  'agent spawn': [
    2,
    [
      'role',
      'harness',
      'model',
      'brief',
      'budget',
      'node',
      'item',
      'repo',
      'template',
      'items',
    ],
  ],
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
  // Same discovery as mg serve; only the origin is used, never its token.
  const home = homeDir();
  const state = await findServer(home);
  if (!state) throw new Error(noServerMessage(home));
  return loopbackOrigin(state.origin);
}

async function call(
  token: string,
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
        authorization: `Bearer ${token}`,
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
  } else if (key === 'agent spawn') {
    const role = args.value('role');
    if (!role)
      throw new Error('mg agent spawn needs --role orchestrator|child|worker');
    const budget = args.value('budget');
    if (budget !== undefined && !/^[1-9]\d*$/.test(budget))
      throw new Error('--budget must be a positive integer (tokens)');
    const body: Record<string, unknown> = {
      role,
      harness: args.value('harness') ?? 'claude',
      ...(budget !== undefined ? { budget: Number(budget) } : {}),
    };
    for (const option of ['model', 'brief', 'node', 'item', 'repo', 'template'])
      if (args.has(option)) body[option] = args.value(option);
    // A child comes only from a template over items of a node (D8).
    if (role === 'child' && (!args.has('template') || !args.has('items')))
      throw new Error(
        'mg agent spawn --role child needs --template <name> --node <node> --items <a,b,…>',
      );
    if (args.has('items'))
      body.items = (args.value('items') ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    // Queues a row only; the server's launcher starts it.
    const queued = await call(token, product, 'spawn', body);
    emit(
      queued,
      `queued ${String(queued.role)} ${String(queued.id)} (${String(queued.harness)}${queued.budget === null ? '' : `, budget ${String(queued.budget)} tokens`})${queued.graph ? `, sub-graph ${String(queued.graph)}` : ''}`,
    );
  } else {
    if (id !== 'done' && id !== 'failed')
      throw new Error('mg agent report needs done or failed');
    const report = await call(token, product, 'report', { status: id });
    emit(report, `reported ${id}`);
  }
}
