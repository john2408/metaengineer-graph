/**
 * Server-issued capability tokens (plan §2). A token is random and returned
 * once at issue; the ledger keeps only its SHA-256 hash with the role, run,
 * allowed operations and expiry. Roles come from a verified capability, never
 * from the environment. Routes that use this arrive in slice 9.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Ledger } from './ledger.js';

export const ROLES = ['master', 'orchestrator', 'child', 'worker'] as const;
export type Role = (typeof ROLES)[number];

/**
 * Operations each role may hold. A capability carries a subset of its role's
 * list. Master refusals (§4): no marking agent steps done, no starting
 * workers, no commits. Children cannot start children. Workers keep the
 * file-based path for their own row and evidence. Orchestrators and children
 * report their own end (self.report), which stops their turns (slice 10).
 */
export const ROLE_OPS = {
  master: [
    'read',
    'run.watch',
    'graph.write',
    'agent.spawn.orchestrator',
    'gate.chat-approve',
    'autonomy.chat-on',
  ],
  orchestrator: [
    'read',
    'heartbeat',
    'graph.write',
    'node.update',
    'item.update',
    'agent.spawn.child',
    'agent.spawn.worker',
    'repo.action',
    'self.report',
  ],
  child: [
    'read',
    'heartbeat',
    'node.update',
    'item.update',
    'agent.spawn.worker',
    'repo.action',
    'self.report',
  ],
  worker: ['read', 'heartbeat', 'self.report'],
} as const satisfies Record<Role, readonly string[]>;
export type Op = (typeof ROLE_OPS)[Role][number];

export const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const TOKEN_PREFIX = 'mgc_';
// Prefix plus 32 random bytes in base64url.
const TOKEN_PATTERN = /^mgc_[A-Za-z0-9_-]{43}$/;

/**
 * Allow-lists: only these states are live, with ended_at unset. Any other
 * state, known or not, ends the capability (fail closed).
 */
export const LIVE_RUN_STATUSES = ['running'] as const;
/**
 * Agent rows follow the work-row results: queued and running are live, and
 * (slice 10) starting (claimed by a launcher) and waiting (an orchestrator or
 * child between two turns).
 */
export const LIVE_AGENT_STATUSES = [
  'queued',
  'starting',
  'running',
  'waiting',
] as const;

export interface Capability {
  id: string;
  agent: string;
  role: Role;
  run: string;
  /** The run's graph, from the ledger runs row. */
  graph: string;
  ops: Op[];
  expiresAt: string;
  revokedAt: string | null;
}
export type VerifyResult =
  | { ok: true; capability: Capability }
  | {
      ok: false;
      reason: 'unknown' | 'expired' | 'revoked' | 'ended' | 'scope' | 'op';
    };
/** What the caller expects the token to be scoped to; every given field must match. */
export interface CapabilityScope {
  run?: string;
  agent?: string;
  graph?: string;
  role?: Role;
}

interface Row {
  id: string;
  agent: string | null;
  role: string;
  run: string | null;
  token_hash: string;
  ops: string;
  expires_at: string | null;
  revoked_at: string | null;
  graph: string | null;
  run_status: string | null;
  run_ended_at: string | null;
  agent_run: string | null;
  agent_role: string | null;
  agent_status: string | null;
  agent_ended_at: string | null;
}
// LEFT JOIN: a capability whose run row is gone is kept readable, then refused.
const SELECT = `SELECT c.*, r.graph AS graph, r.status AS run_status,
  r.ended_at AS run_ended_at, a.run AS agent_run, a.role AS agent_role,
  a.status AS agent_status, a.ended_at AS agent_ended_at
  FROM capabilities c LEFT JOIN runs r ON r.id = c.run
  LEFT JOIN agents a ON a.id = c.agent`;
const live = (
  statuses: readonly string[],
  status: string | null | undefined,
  endedAt: string | null | undefined,
) =>
  typeof status === 'string' && statuses.includes(status) && endedAt === null;
const runLive = (status?: string | null, endedAt?: string | null) =>
  live(LIVE_RUN_STATUSES, status, endedAt);
/**
 * A non-master capability needs a live agents row of the same run and role.
 * The master has no agents row (plan §2: it is the user's own session); its
 * `agent` is a label, and at most one master capability per run is live.
 */
function agentLive(
  role: Role,
  run: string,
  agent: {
    run: string | null;
    role: string | null;
    status: string | null;
    ended_at: string | null;
  } | null,
) {
  if (role === 'master') return true;
  return (
    agent !== null &&
    agent.run === run &&
    agent.role === role &&
    live(LIVE_AGENT_STATUSES, agent.status, agent.ended_at)
  );
}
const nonEmpty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';

const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');
export const isRole = (value: unknown): value is Role =>
  ROLES.includes(value as Role);
export function allowedOps(role: Role): readonly Op[] {
  return ROLE_OPS[role];
}

function toCapability(row: Row): Capability {
  if (
    !isRole(row.role) ||
    row.expires_at === null ||
    row.agent === null ||
    row.run === null
  )
    throw new Error(`Capability ${row.id} is malformed`);
  return {
    id: row.id,
    agent: row.agent,
    role: row.role,
    run: row.run,
    graph: row.graph ?? '',
    ops: JSON.parse(row.ops) as Op[],
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

/**
 * Issues a capability and returns its token once. Every capability is scoped
 * to one agent of one live run (and so to that run's graph). `ops` defaults
 * to the role's full list and must be a subset of it.
 */
export function issueCapability(
  ledger: Ledger,
  input: {
    role: Role;
    run: string;
    agent: string;
    ops?: readonly string[];
    ttlMs?: number;
    now?: Date;
  },
): { capability: Capability; token: string } {
  if (!isRole(input.role)) throw new Error(`Unknown role: ${input.role}`);
  if (!nonEmpty(input.run)) throw new Error('A capability needs a run');
  if (!nonEmpty(input.agent)) throw new Error('A capability needs an agent');
  const allowed: readonly string[] = ROLE_OPS[input.role];
  const ops = [...new Set(input.ops ?? allowed)];
  if (!ops.length) throw new Error('A capability needs at least one op');
  const denied = ops.filter((op) => !allowed.includes(op));
  if (denied.length)
    throw new Error(
      `Role ${input.role} may not hold: ${denied.sort().join(', ')}`,
    );
  const ttlMs = input.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs <= 0)
    throw new Error('ttlMs must be a positive integer');
  const now = input.now ?? new Date();
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const id = `cap_${randomBytes(8).toString('hex')}`;
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const { run, agent, role } = input;
  // Check the run and insert in one transaction, so a run that ends
  // concurrently cannot receive a fresh capability.
  const graph = ledger.write((db) => {
    const runRow = db
      .prepare('SELECT graph, status, ended_at FROM runs WHERE id = ?')
      .get(run) as
      { graph: string; status: string; ended_at: string | null } | undefined;
    if (!runRow) throw new Error(`Unknown run: ${run}`);
    if (!runLive(runRow.status, runRow.ended_at))
      throw new Error(`Run ${run} is not live`);
    if (role === 'master') {
      const masters = db
        .prepare(
          "SELECT count(*) AS n FROM capabilities WHERE run = ? AND role = 'master' AND revoked_at IS NULL AND expires_at > ?",
        )
        .get(run, now.toISOString()) as { n: number };
      if (Number(masters.n) > 0)
        throw new Error(`Run ${run} already has a live master capability`);
    } else {
      const agentRow = (db
        .prepare('SELECT run, role, status, ended_at FROM agents WHERE id = ?')
        .get(agent) ?? null) as Parameters<typeof agentLive>[2];
      if (!agentRow) throw new Error(`Unknown agent: ${agent}`);
      if (agentRow.run !== run || agentRow.role !== role)
        throw new Error(`Agent ${agent} is not a ${role} of run ${run}`);
      if (!agentLive(role, run, agentRow))
        throw new Error(`Agent ${agent} is not live`);
    }
    db.prepare(
      'INSERT INTO capabilities (id, agent, role, run, token_hash, ops, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      agent,
      role,
      run,
      hashToken(token),
      JSON.stringify(ops),
      expiresAt,
    );
    return runRow.graph;
  });
  return {
    capability: {
      id,
      agent,
      role,
      run,
      graph,
      ops: ops as Op[],
      expiresAt,
      revokedAt: null,
    },
    token,
  };
}

/**
 * Checks a presented token: known, not revoked, not expired, its run still
 * live, scoped to what the caller expects and, when `op` is given, allowed to
 * perform it. Never writes, so it works on a read-only ledger. The stored
 * hash is compared in constant time after the lookup.
 */
export function verifyCapability(
  ledger: Ledger,
  token: unknown,
  options: { op?: string; scope?: CapabilityScope; now?: Date } = {},
): VerifyResult {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token))
    return { ok: false, reason: 'unknown' };
  const presented = hashToken(token);
  const row = ledger.db
    .prepare(`${SELECT} WHERE c.token_hash = ?`)
    .get(presented) as Row | undefined;
  if (
    !row ||
    !timingSafeEqual(
      Buffer.from(row.token_hash, 'hex'),
      Buffer.from(presented, 'hex'),
    )
  )
    return { ok: false, reason: 'unknown' };
  const capability = toCapability(row);
  if (capability.revokedAt !== null) return { ok: false, reason: 'revoked' };
  const now = (options.now ?? new Date()).getTime();
  if (!(now < Date.parse(capability.expiresAt)))
    return { ok: false, reason: 'expired' };
  if (
    !runLive(row.run_status, row.run_ended_at) ||
    !agentLive(
      capability.role,
      capability.run,
      row.agent_run === null && row.agent_role === null
        ? null
        : {
            run: row.agent_run,
            role: row.agent_role,
            status: row.agent_status,
            ended_at: row.agent_ended_at,
          },
    )
  )
    return { ok: false, reason: 'ended' };
  const scope = options.scope ?? {};
  if (
    (Object.keys(scope) as (keyof CapabilityScope)[]).some(
      (key) => scope[key] !== undefined && scope[key] !== capability[key],
    )
  )
    return { ok: false, reason: 'scope' };
  // Re-check against the role list too, so a widened row grants nothing.
  if (
    options.op !== undefined &&
    !(
      (capability.ops as string[]).includes(options.op) &&
      (ROLE_OPS[capability.role] as readonly string[]).includes(options.op)
    )
  )
    return { ok: false, reason: 'op' };
  return { ok: true, capability };
}

/** Revokes one capability; false when it is unknown or already revoked. */
export function revokeCapability(
  ledger: Ledger,
  id: string,
  now = new Date(),
): boolean {
  return ledger.write(
    (db) =>
      Number(
        db
          .prepare(
            'UPDATE capabilities SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
          )
          .run(now.toISOString(), id).changes,
      ) > 0,
  );
}

/**
 * Revokes every live capability of a run; call it when the run ends. Verify
 * also refuses tokens of an ended run, so a missed call cannot leave one live.
 */
export function revokeRun(
  ledger: Ledger,
  run: string,
  now = new Date(),
): number {
  return ledger.write((db) =>
    Number(
      db
        .prepare(
          'UPDATE capabilities SET revoked_at = ? WHERE run = ? AND revoked_at IS NULL',
        )
        .run(now.toISOString(), run).changes,
    ),
  );
}

/** Capabilities of a run, oldest expiry first; hashes are never returned. */
export function listCapabilities(ledger: Ledger, run: string): Capability[] {
  return (
    ledger.db
      .prepare(`${SELECT} WHERE c.run = ? ORDER BY c.expires_at, c.id`)
      .all(run) as unknown as Row[]
  ).map(toCapability);
}
