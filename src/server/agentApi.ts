/**
 * The agent API (plan §2): `/api/agent/<product>/<action>`, authenticated
 * only by a capability token (`Authorization: Bearer mgc_…`). The startup
 * token, the dev cookie and browser requests are refused here, and a
 * capability authorises no other route. Each action maps to exactly one op
 * checked by verifyCapability; the graph is always the capability's run
 * graph. Error bodies are `{ error, code }` and never echo a token.
 */
import { existsSync, utimesSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  LIVE_AGENT_STATUSES,
  verifyCapability,
  type Capability,
} from '../core/capabilities.js';
import {
  childGraphOf,
  childThresholds,
  childTriggers,
  spawnChild,
} from '../core/children.js';
import { addEvidence, markNode, readGraph } from '../core/graphs.js';
import { getHarness, loadGenericHarnesses } from '../core/harnesses/index.js';
import {
  isSpawnRole,
  listAgents,
  SpawnError,
  spawnAgent,
  type SpawnRole,
} from '../core/hierarchy.js';
import { ledgerPath, openLedger, type Ledger } from '../core/ledger.js';
import { linkedRepo } from '../core/worktrees.js';
import { productDir, readProduct } from '../core/products.js';
import type { MarkStatus } from '../core/types.js';
import { isMissing } from '../core/files.js';
import { readWork, workPath } from '../core/work.js';
import { json } from './api.js';

export const AGENT_PREFIX = '/api/agent/';
const CAPABILITY = /mgc_[A-Za-z0-9_-]{43}/g;
export const isCapabilityToken = (value: string | undefined) =>
  value !== undefined && /^mgc_/.test(value);

/** One action per op; the op is what verifyCapability checks. */
const ACTIONS = {
  status: { method: 'GET', op: 'read' },
  mark: { method: 'POST', op: 'node.update' },
  evidence: { method: 'POST', op: 'node.update' },
  heartbeat: { method: 'POST', op: 'heartbeat' },
  report: { method: 'POST', op: 'self.report' },
  // The op depends on the requested role: agent.spawn.<role>.
  spawn: { method: 'POST', op: 'agent.spawn' },
} as const;
type Action = keyof typeof ACTIONS;

class AgentError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const redact = (message: string) => message.replace(CAPABILITY, 'mgc_…');
function fail(response: ServerResponse, error: unknown) {
  if (error instanceof AgentError)
    json(response, error.status, {
      error: redact(error.message),
      code: error.code,
    });
  else
    json(response, 400, {
      error: redact(error instanceof Error ? error.message : 'Invalid request'),
      code: 'invalid_request',
    });
}

async function readBody(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  if (request.method === 'GET') return {};
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw new AgentError(
      415,
      'invalid_request',
      'Content-Type must be application/json',
    );
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 64 * 1024)
      throw new AgentError(413, 'invalid_request', 'Body exceeds 64 KiB');
    chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    // JSON.parse quotes the input in its message; never return it.
    throw new AgentError(400, 'invalid_request', 'Body is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AgentError(400, 'invalid_request', 'Expected a JSON object');
  return value as Record<string, unknown>;
}
const optional = (input: Record<string, unknown>, key: string) => {
  const value = input[key];
  if (value !== undefined && typeof value !== 'string')
    throw new AgentError(400, 'invalid_request', `${key} must be text`);
  return value;
};
const required = (input: Record<string, unknown>, key: string) => {
  const value = optional(input, key);
  if (!value)
    throw new AgentError(400, 'invalid_request', `${key} is required`);
  return value;
};

/**
 * The work file behind a mirrored worker row (`<graph>/<work id>`, see
 * core/mirror.ts), or undefined for a ledger-only row.
 */
function mirroredWork(dir: string, cap: Capability) {
  const match = /^([a-z0-9][a-z0-9-]*)\/(w-[0-9a-f]{8})$/.exec(cap.agent);
  if (cap.role !== 'worker' || !match) return undefined;
  try {
    const row = readWork(dir, match[1], match[2]);
    return { graph: row.graph, id: row.id };
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

// Attribution comes from the verified capability only, never from the body.
const author = (cap: Capability) => ({ agent: cap.agent, run: cap.run });

const REASONS = {
  unknown: [401, 'Capability not recognised'],
  expired: [401, 'Capability expired'],
  revoked: [401, 'Capability revoked'],
  ended: [401, 'The capability’s run has ended'],
  scope: [403, 'Capability is not scoped to this graph'],
  op: [403, 'Capability does not allow this operation'],
} as const;

export function createAgentApi(home: string) {
  // One writable handle per product ledger, opened on first use.
  const ledgers = new Map<string, Ledger>();
  let closed = false;
  function ledgerFor(product: string): Ledger | undefined {
    // After close (shutdown) a late request never opens a new handle.
    if (closed) return undefined;
    let dir: string;
    try {
      dir = productDir(home, product);
      readProduct(dir);
    } catch {
      return undefined;
    }
    // Never create a ledger for a request: no ledger, no capability.
    if (!existsSync(ledgerPath(dir))) return undefined;
    let ledger = ledgers.get(dir);
    if (!ledger) ledgers.set(dir, (ledger = openLedger(dir)));
    return ledger;
  }

  function perform(
    action: Action,
    dir: string,
    ledger: Ledger,
    cap: Capability,
    input: Record<string, unknown>,
    /** The run graph, or a child's own sub-graph (slice 11). */
    target = cap.graph,
  ): unknown {
    switch (action) {
      case 'status': {
        const graph = readGraph(dir, target);
        return {
          capability: {
            role: cap.role,
            run: cap.run,
            agent: cap.agent,
            graph: cap.graph,
            ops: cap.ops,
            expiresAt: cap.expiresAt,
          },
          id: target,
          title: graph.title,
          nodes: graph.nodes,
          ...(graph.parent ? { parent: graph.parent } : {}),
          // The trigger rule, so an orchestrator knows when a child helps.
          ...(cap.role === 'orchestrator' && target === cap.graph
            ? {
                childTriggers: childTriggers(
                  dir,
                  graph,
                  ledger.db,
                  childThresholds(readProduct(dir)),
                ),
              }
            : {}),
          // The run's agent tree, so an orchestrator turn can resume from it.
          agents: listAgents(ledger.db, cap.run).map((a) => ({
            id: a.id,
            parent: a.parent_id,
            role: a.role,
            harness: a.harness,
            node: a.node,
            item: a.item,
            status: a.status,
            turns: a.turns,
            budget: a.budget,
            tokens: a.tokens,
            ...(a.note ? { note: a.note } : {}),
          })),
        };
      }
      case 'spawn': {
        const budget = input.budget;
        if (budget !== undefined && typeof budget !== 'number')
          throw new AgentError(
            400,
            'invalid_request',
            'budget must be a number',
          );
        const model = optional(input, 'model'),
          brief = optional(input, 'brief'),
          node = optional(input, 'node'),
          item = optional(input, 'item'),
          repo = optional(input, 'repo');
        // A worker's repository must be one of the product's.
        if (repo !== undefined) linkedRepo(dir, repo);
        const resolve = (id: string) =>
          getHarness(id, { genericHarnesses: loadGenericHarnesses(dir) });
        try {
          if (input.role === 'child') {
            // D8: a child only from a template over items of a node.
            const items =
              typeof input.items === 'string'
                ? input.items.split(',').filter(Boolean)
                : input.items;
            if (
              !Array.isArray(items) ||
              !items.every((i) => typeof i === 'string')
            )
              throw new AgentError(
                400,
                'invalid_request',
                'items must be a list of item ids',
              );
            const { agent: row, graph } = spawnChild(
              ledger,
              dir,
              cap,
              {
                harness: required(input, 'harness'),
                template: required(input, 'template'),
                node: required(input, 'node'),
                items: items as string[],
                ...(model !== undefined ? { model } : {}),
                ...(brief !== undefined ? { brief } : {}),
                ...(budget !== undefined ? { budget } : {}),
              },
              resolve,
            );
            return {
              id: row.id,
              parent: row.parent_id,
              role: row.role,
              harness: row.harness,
              status: row.status,
              budget: row.budget,
              graph,
            };
          }
          const row = spawnAgent(
            ledger,
            cap,
            {
              role: required(input, 'role') as SpawnRole,
              harness: required(input, 'harness'),
              ...(model !== undefined ? { model } : {}),
              ...(brief !== undefined ? { brief } : {}),
              ...(budget !== undefined ? { budget } : {}),
              ...(node !== undefined ? { node } : {}),
              ...(item !== undefined ? { item } : {}),
              ...(repo !== undefined ? { repo } : {}),
            },
            resolve,
          );
          return {
            id: row.id,
            parent: row.parent_id,
            role: row.role,
            harness: row.harness,
            status: row.status,
            budget: row.budget,
          };
        } catch (error) {
          if (error instanceof SpawnError)
            throw new AgentError(error.status, error.code, error.message);
          throw error;
        }
      }
      case 'mark':
        return markNode(
          dir,
          target,
          required(input, 'node'),
          required(input, 'status') as MarkStatus,
          optional(input, 'note'),
          author(cap),
        );
      case 'evidence': {
        if (input.ok !== undefined && typeof input.ok !== 'boolean')
          throw new AgentError(400, 'invalid_request', 'ok must be a boolean');
        const link = optional(input, 'link');
        return addEvidence(
          dir,
          target,
          required(input, 'node'),
          required(input, 'summary'),
          {
            ...(link !== undefined ? { link } : {}),
            ...(input.ok !== undefined ? { ok: input.ok as boolean } : {}),
          },
          author(cap),
        );
      }
      case 'heartbeat':
      case 'report': {
        const at = new Date().toISOString();
        const status =
          action === 'report' ? required(input, 'status') : undefined;
        if (status !== undefined && !['done', 'failed'].includes(status))
          throw new AgentError(
            400,
            'invalid_request',
            'status must be done or failed',
          );
        // Only the capability's own agent row in its own run.
        const work = mirroredWork(dir, cap);
        if (work) {
          // Worker rows on disk are authoritative (plan §3); the mirror
          // copies them into the ledger and would overwrite a direct write.
          // The heartbeat is the work log's mtime (what the mirror reads);
          // a done report is the claim, which the mirror keeps once set;
          // status and failure come only from the worker's exit.
          if (status === 'failed')
            throw new AgentError(
              409,
              'file_based_worker',
              'This worker’s failure is recorded from its exit, not reported',
            );
          if (status === undefined) {
            const log = workPath(dir, work.graph, work.id, 'log');
            try {
              utimesSync(log, new Date(at), new Date(at));
            } catch (error) {
              if (!isMissing(error)) throw error;
              throw new AgentError(
                409,
                'no_work_log',
                'This worker has no work log yet',
              );
            }
          } else
            ledger.write((db) =>
              db
                .prepare(
                  `UPDATE agents SET claimed_done_at = coalesce(claimed_done_at, ?)
                   WHERE id = ? AND run = ? AND verified_done_at IS NULL AND ended_at IS NULL`,
                )
                .run(at, cap.agent, cap.run),
            );
          return {
            agent: cap.agent,
            heartbeatAt: at,
            ...(status ? { status, claimed: true } : {}),
          };
        }
        // Ledger-only rows. A report moves a row out of a live state only
        // (verify already requires one); a verified or ended row is never
        // rewritten.
        ledger.write((db) => {
          const row = db
            .prepare(
              'SELECT status, ended_at, verified_done_at FROM agents WHERE id = ? AND run = ?',
            )
            .get(cap.agent, cap.run) as
            | {
                status: string;
                ended_at: string | null;
                verified_done_at: string | null;
              }
            | undefined;
          if (!row)
            throw new AgentError(
              409,
              'no_agent_row',
              'No ledger row for this agent in its run',
            );
          if (status === undefined) {
            db.prepare(
              'UPDATE agents SET heartbeat_at = ? WHERE id = ? AND run = ?',
            ).run(at, cap.agent, cap.run);
            return;
          }
          if (
            row.ended_at !== null ||
            row.verified_done_at !== null ||
            !(LIVE_AGENT_STATUSES as readonly string[]).includes(row.status)
          )
            throw new AgentError(
              409,
              'agent_finalized',
              'This agent has already finished; its result cannot change',
            );
          db.prepare(
            `UPDATE agents SET heartbeat_at = ?, status = ?,
             claimed_done_at = CASE WHEN ? = 'done' THEN ? ELSE claimed_done_at END
             WHERE id = ? AND run = ?`,
          ).run(at, status, status, at, cap.agent, cap.run);
        });
        return {
          agent: cap.agent,
          heartbeatAt: at,
          ...(status ? { status } : {}),
        };
      }
    }
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ) {
    try {
      if (closed)
        throw new AgentError(503, 'shutting_down', 'The server is stopping');
      // Browsers and operator sessions never reach the agent API.
      if (request.headers.origin !== undefined)
        throw new AgentError(
          403,
          'origin_not_accepted',
          'The agent API does not accept browser requests',
        );
      if (request.headers.cookie !== undefined)
        throw new AgentError(
          401,
          'cookie_not_accepted',
          'The agent API accepts only a capability token, no cookies',
        );
      const header = request.headers.authorization;
      const token = header?.startsWith('Bearer ')
        ? header.slice('Bearer '.length)
        : undefined;
      if (!token)
        throw new AgentError(
          401,
          'missing_capability',
          'Capability token required (Authorization: Bearer)',
        );
      const parts = url.pathname
        .slice(AGENT_PREFIX.length)
        .split('/')
        .map(decodeURIComponent);
      const [product, action] = parts;
      const ledger = product ? ledgerFor(product) : undefined;
      // Authenticate before routing, so routes cannot be probed without one.
      const known = ledger && verifyCapability(ledger, token);
      if (!known || !known.ok)
        throw new AgentError(
          REASONS[known ? known.reason : 'unknown'][0],
          `capability_${known ? known.reason : 'unknown'}`,
          REASONS[known ? known.reason : 'unknown'][1],
        );
      if (parts.length !== 2 || !Object.hasOwn(ACTIONS, action))
        throw new AgentError(404, 'unknown_route', 'Unknown agent API route');
      const spec = ACTIONS[action as Action];
      if (request.method !== spec.method)
        throw new AgentError(405, 'method_not_allowed', 'Method not allowed');
      const input = await readBody(request);
      const graph =
        request.method === 'GET'
          ? (url.searchParams.get('graph') ?? undefined)
          : optional(input, 'graph');
      let op: string = spec.op;
      if (action === 'spawn') {
        if (!isSpawnRole(input.role))
          throw new AgentError(
            400,
            'invalid_request',
            'role must be orchestrator, child or worker',
          );
        op = `agent.spawn.${input.role}`;
      }
      // A child works on its own sub-graph: the default for it, and the one
      // graph besides the run graph it may name. Nothing else widens.
      const dir = productDir(home, product);
      const sub =
        known.capability.role === 'child' &&
        ['status', 'mark', 'evidence'].includes(action)
          ? childGraphOf(dir, known.capability.agent, known.capability.graph)
          : undefined;
      const onSub = sub !== undefined && (graph === undefined || graph === sub);
      const verified = verifyCapability(ledger, token, {
        op,
        scope: graph === undefined || onSub ? {} : { graph },
      });
      if (!verified.ok)
        throw new AgentError(
          REASONS[verified.reason][0],
          verified.reason === 'op'
            ? 'op_denied'
            : `capability_${verified.reason}`,
          verified.reason === 'op'
            ? `Role ${known.capability.role} may not ${op}`
            : REASONS[verified.reason][1],
        );
      json(
        response,
        200,
        perform(
          action as Action,
          dir,
          ledger,
          verified.capability,
          input,
          onSub ? sub : verified.capability.graph,
        ),
      );
    } catch (error) {
      if (!response.headersSent) fail(response, error);
      else response.end();
    }
  }

  return {
    handle,
    /** Refuses new requests (503) and never opens another ledger handle. */
    stop() {
      closed = true;
    },
    /** Stops, then closes every handle; call after the HTTP server closed. */
    close() {
      closed = true;
      for (const ledger of ledgers.values()) ledger.close();
      ledgers.clear();
    },
    /** Open ledger handles (for tests). */
    get openLedgers() {
      return ledgers.size;
    },
  };
}
