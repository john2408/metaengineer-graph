/**
 * Agent hierarchy (plan §2, §4): the spawn queue and the orchestrator turn
 * model, all in the ledger. `spawnAgent` only inserts a queued `agents` row;
 * the server's hierarchy launcher starts it with a fresh capability. Depth:
 * master → orchestrator → child → worker; children cannot start children.
 * Budgets are carved from the parent inside one write transaction, so the run
 * total never grows.
 */
import { randomBytes } from 'node:crypto';
import type { Capability, Role } from './capabilities.js';
import { roleEligibility } from './harnesses/roles.js';
import type { HarnessAdapter, HarnessRole } from './harnesses/types.js';
import { existsSync } from 'node:fs';
import {
  ledgerPath,
  openLedger,
  type Ledger,
  type LedgerDb,
} from './ledger.js';
import { withGraphLock } from './lock.js';
import { listWork } from './work.js';
import type { GraphEvent, Product } from './types.js';

export const SPAWN_ROLES = ['orchestrator', 'child', 'worker'] as const;
export type SpawnRole = (typeof SPAWN_ROLES)[number];
export const isSpawnRole = (value: unknown): value is SpawnRole =>
  SPAWN_ROLES.includes(value as SpawnRole);
/** Who may start whom; anything else is a depth or role refusal. */
const PARENT_ROLES: Record<SpawnRole, readonly Role[]> = {
  orchestrator: ['master'],
  child: ['orchestrator'],
  worker: ['orchestrator', 'child'],
};
/** The harness role an agent runs as (slice 19 eligibility). */
export const harnessRoleOf = (role: SpawnRole | string): HarnessRole =>
  role === 'worker' ? 'implementer' : 'orchestrator';
/** master (0) → orchestrator (1) → child (2) → worker (3). */
export const MAX_DEPTH = 3;
/** Agent states that still hold a share of the run. */
export const LIVE_STATUSES = [
  'queued',
  'starting',
  'running',
  'waiting',
] as const;
export const TURN_DEFAULTS = {
  /** Minimum time between two turn starts of one orchestrator. */
  debounceMs: 30_000,
  /** Lifetime turn cap per orchestrator or child. */
  maxTurns: 40,
  /** Relaunch an idle orchestrator after this long without a new event. */
  idleMs: 10 * 60_000,
};

/**
 * Turn settings: product.json `orchestration` over the defaults; explicit
 * overrides (server options, tests) win. Invalid values fall back.
 */
export function turnSettings(
  product: Pick<Product, 'orchestration'>,
  overrides: Partial<typeof TURN_DEFAULTS> = {},
): typeof TURN_DEFAULTS {
  const config = product.orchestration ?? {};
  const valid = (value: unknown, min: number): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= min;
  return {
    maxTurns:
      overrides.maxTurns ??
      (valid(config.maxTurns, 1) && Number.isInteger(config.maxTurns)
        ? config.maxTurns
        : TURN_DEFAULTS.maxTurns),
    debounceMs:
      overrides.debounceMs ??
      (valid(config.debounceSeconds, 0)
        ? config.debounceSeconds * 1000
        : TURN_DEFAULTS.debounceMs),
    idleMs:
      overrides.idleMs ??
      (valid(config.idleMinutes, 0)
        ? config.idleMinutes * 60_000
        : TURN_DEFAULTS.idleMs),
  };
}

export interface AgentRow {
  id: string;
  run: string;
  parent_id: string | null;
  role: string;
  harness: string | null;
  model: string | null;
  node: string | null;
  item: string | null;
  origin: string;
  repo: string | null;
  /** The worker's worktree path, once planned (as mirrored rows). */
  worktree: string | null;
  branch: string | null;
  claimed_by: string | null;
  claimed_at: string | null;
  pid_start: string | null;
  launch_nonce: string | null;
  turn_tokens: number | null;
  charged_turn: number;
  pid: number | null;
  status: string;
  budget: number | null;
  tokens: number | null;
  brief: string | null;
  note: string | null;
  turns: number;
  started_at: string | null;
  ended_at: string | null;
  turn_started_at: string | null;
  turn_ended_at: string | null;
  turn_seen: string | null;
}

export class SpawnError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const isLive = (status: string) =>
  (LIVE_STATUSES as readonly string[]).includes(status);
export function getAgent(db: LedgerDb, id: string): AgentRow | undefined {
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as
    AgentRow | undefined;
}
export function listAgents(db: LedgerDb, run: string): AgentRow[] {
  return db
    .prepare('SELECT * FROM agents WHERE run = ? ORDER BY started_at, id')
    .all(run) as unknown as AgentRow[];
}

/** The parent a row-less master capability stands for. */
function masterParent(caller: Capability): AgentRow {
  return {
    id: caller.agent,
    run: caller.run,
    parent_id: null,
    role: 'master',
    status: 'running',
    budget: null,
    tokens: 0,
  } as AgentRow;
}

function depthOf(db: LedgerDb, agent: AgentRow): number {
  let depth = 0;
  const seen = new Set<string>();
  for (let row: AgentRow | undefined = agent; row?.parent_id;) {
    if (seen.has(row.id)) throw new Error(`Agent parent cycle at ${row.id}`);
    seen.add(row.id);
    depth++;
    row = getAgent(db, row.parent_id);
  }
  return depth;
}

/**
 * Tokens the agent can still hand out or spend: its carved budget minus its
 * own use and its children's carved shares. The master's budget is the run's.
 * Null means unlimited.
 */
export function remainingBudget(db: LedgerDb, agent: AgentRow): number | null {
  let budget: number | null;
  let used: number;
  if (agent.role === 'master') {
    const run = db
      .prepare('SELECT budget FROM runs WHERE id = ?')
      .get(agent.run) as { budget: number | null } | undefined;
    budget = run?.budget ?? null;
    used = 0;
  } else {
    budget = agent.budget;
    used = agent.tokens ?? 0;
  }
  if (budget === null) return null;
  const carved = Number(
    (
      db
        .prepare(
          'SELECT COALESCE(SUM(budget), 0) AS carved FROM agents WHERE parent_id = ?',
        )
        .get(agent.id) as { carved: number }
    ).carved,
  );
  return budget - used - carved;
}

export interface SpawnInput {
  role: SpawnRole;
  harness: string;
  model?: string;
  brief?: string;
  budget?: number;
  node?: string;
  item?: string;
  /** Workers: the product repository for their worktree (default: first). */
  repo?: string;
}

/**
 * Queues an agent below the caller. Refusals are SpawnErrors: role or depth
 * (403 spawn_refused), a harness that cannot take the role (400
 * harness_refused), a budget over the parent's remainder (409
 * budget_exceeded) or a second orchestrator in the run (409).
 */
export function spawnAgent(
  ledger: Ledger,
  caller: Capability,
  input: SpawnInput,
  resolveHarness: (id: string) => HarnessAdapter,
  now = new Date(),
): AgentRow {
  const { role } = input;
  if (!isSpawnRole(role))
    throw new SpawnError(
      400,
      'invalid_request',
      'role must be orchestrator, child or worker',
    );
  if (!(caller.ops as string[]).includes(`agent.spawn.${role}`))
    throw new SpawnError(
      403,
      'op_denied',
      `Role ${caller.role} may not start a ${role}`,
    );
  if (!PARENT_ROLES[role].includes(caller.role))
    throw new SpawnError(
      403,
      'spawn_refused',
      `A ${caller.role} cannot start a ${role} (master → orchestrator → child → worker)`,
    );
  let adapter: HarnessAdapter;
  try {
    adapter = resolveHarness(input.harness);
  } catch (error) {
    throw new SpawnError(400, 'harness_refused', (error as Error).message);
  }
  // Slice 19's role check: orchestrators and children need canOrchestrate,
  // workers the implementer role; never lifted by allowUnsandboxed here.
  const eligibility = roleEligibility(adapter, harnessRoleOf(role));
  if (!eligibility.eligible)
    throw new SpawnError(400, 'harness_refused', eligibility.reason);
  if (
    input.budget !== undefined &&
    (!Number.isSafeInteger(input.budget) || input.budget <= 0)
  )
    throw new SpawnError(
      400,
      'invalid_request',
      'budget must be a positive integer',
    );
  return ledger.write((db) => {
    // A master capability is valid without an agents row (an attached
    // master): the capability itself identifies the parent.
    const parent =
      getAgent(db, caller.agent) ??
      (caller.role === 'master' ? masterParent(caller) : undefined);
    if (!parent || parent.run !== caller.run)
      throw new SpawnError(
        409,
        'no_agent_row',
        'No ledger row for this agent in its run',
      );
    if (parent.role !== caller.role || !isLive(parent.status))
      throw new SpawnError(
        409,
        'spawn_refused',
        `Agent ${parent.id} is ${parent.status} and cannot start agents`,
      );
    if (depthOf(db, parent) + 1 > MAX_DEPTH)
      throw new SpawnError(403, 'spawn_refused', 'Depth limit reached');
    if (
      role === 'orchestrator' &&
      listAgents(db, caller.run).some(
        (a) => a.role === 'orchestrator' && isLive(a.status),
      )
    )
      throw new SpawnError(
        409,
        'spawn_refused',
        'The run already has a live orchestrator',
      );
    const remaining = remainingBudget(db, parent);
    let budget: number | null = input.budget ?? null;
    if (remaining !== null) {
      // The single orchestrator takes the run's remainder; lower levels
      // default to half of their parent's, so the parent can start others.
      budget ??=
        role === 'orchestrator' ? remaining : Math.floor(remaining / 2);
      if (budget <= 0 || budget > remaining)
        throw new SpawnError(
          409,
          'budget_exceeded',
          `Budget ${budget} exceeds the ${remaining} tokens ${parent.id} has left`,
        );
    }
    const id = `ag_${randomBytes(6).toString('hex')}`;
    db.prepare(
      `INSERT INTO agents (id, run, parent_id, role, harness, model, node, item,
        repo, status, budget, brief, started_at, tokens, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, 'spawn')`,
    ).run(
      id,
      caller.run,
      parent.id,
      role,
      adapter.id,
      input.model ?? null,
      input.node ?? null,
      input.item ?? null,
      role === 'worker' ? (input.repo ?? null) : null,
      budget,
      input.brief ?? null,
      now.toISOString(),
    );
    return getAgent(db, id)!;
  });
}

/**
 * What an orchestrator's next turn would start from: its children's states
 * and the graph's gate decisions and finished work. Its own marks and
 * evidence are not part of it, so a turn never triggers itself.
 */
export function turnSignature(
  db: LedgerDb,
  agent: AgentRow,
  events: readonly GraphEvent[],
): string {
  const children = (
    db
      .prepare('SELECT id, status FROM agents WHERE parent_id = ? ORDER BY id')
      .all(agent.id) as { id: string; status: string }[]
  ).map((c) => `${c.id}:${c.status}`);
  const decisions = events.filter((e) => e.type === 'decision').length;
  const work = events.filter(
    (e) =>
      e.type === 'work' &&
      ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
  ).length;
  return JSON.stringify([children, decisions, work]);
}

export type TurnDecision =
  | { action: 'launch' }
  | { action: 'wait' }
  | { action: 'stop'; reason: string };
/**
 * One pending turn per orchestrator: relaunch on a changed signature or after
 * idleMs, never sooner than debounceMs after the last turn started, and stop
 * after maxTurns or when its budget is used.
 */
export function nextTurn(
  agent: AgentRow,
  signature: string,
  remaining: number | null,
  now: number,
  options: Partial<typeof TURN_DEFAULTS> = {},
): TurnDecision {
  const { debounceMs, maxTurns, idleMs } = { ...TURN_DEFAULTS, ...options };
  if (agent.turns >= maxTurns)
    return { action: 'stop', reason: `maxTurns ${maxTurns} reached` };
  if (remaining !== null && remaining <= 0)
    return { action: 'stop', reason: 'budget used' };
  const started = agent.turn_started_at
    ? Date.parse(agent.turn_started_at)
    : -Infinity;
  if (now - started < debounceMs) return { action: 'wait' };
  if (signature !== agent.turn_seen) return { action: 'launch' };
  const ended = agent.turn_ended_at ? Date.parse(agent.turn_ended_at) : now;
  return now - ended >= idleMs ? { action: 'launch' } : { action: 'wait' };
}

/** Spawn-queue agents holding a parallel slot on the graph (ledger side). */
function spawnSlots(db: LedgerDb, graph: string): number {
  return Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM agents a JOIN runs r ON r.id = a.run
           WHERE r.graph = ? AND a.origin = 'spawn'
             AND (a.status IN ('starting', 'running') OR a.pid IS NOT NULL)`,
        )
        .get(graph) as { n: number }
    ).n,
  );
}
const swarmSlots = (dir: string, graph: string) =>
  listWork(dir, graph).filter((w) => w.result === 'running').length;

/**
 * Parallel slots spawn-queue agents hold on a graph, for the swarm launcher.
 * Call it under the graph lock, as claimLaunch counts under it too. A
 * ledger that exists but cannot be read counts as full (fail closed).
 */
export function hierarchySlots(dir: string, graph: string): number {
  if (!existsSync(ledgerPath(dir))) return 0;
  let ledger: Ledger | undefined;
  try {
    ledger = openLedger(dir, { readOnly: true });
    return spawnSlots(ledger.db, graph);
  } catch {
    return Infinity;
  } finally {
    ledger?.close();
  }
}

/**
 * Claims a queued or waiting row for one launch, atomically. Under the graph
 * lock the swarm launcher also takes, it counts both the graph's running
 * swarm workers and its spawn-queue agents, and moves the row to 'starting'
 * in one BEGIN IMMEDIATE transaction: two launchers (hierarchy or swarm) can
 * neither start the same row twice nor overfill the parallel slots. A row
 * whose last turn is not yet charged to the graph budget is not claimed.
 */
export function claimLaunch(
  ledger: Ledger,
  dir: string,
  id: string,
  claimer: string,
  options: { from: 'queued' | 'waiting'; graph: string; parallel: number },
  now = new Date(),
): boolean {
  return withGraphLock(dir, options.graph, () => {
    const swarm = swarmSlots(dir, options.graph);
    return ledger.write((db) => {
      if (spawnSlots(db, options.graph) + swarm >= options.parallel)
        return false;
      return (
        Number(
          db
            .prepare(
              `UPDATE agents SET status = 'starting', claimed_by = ?, claimed_at = ?
               WHERE id = ? AND status = ? AND origin = 'spawn'
                 AND charged_turn = turns`,
            )
            .run(claimer, now.toISOString(), id, options.from).changes,
        ) === 1
      );
    });
  });
}
/** Gives a claim back: the row returns to queued (no turn yet) or waiting. */
export function releaseClaim(
  ledger: Ledger,
  id: string,
  claimer: string | null,
): boolean {
  return ledger.write(
    (db) =>
      Number(
        db
          .prepare(
            `UPDATE agents SET status = CASE WHEN turns = 0 THEN 'queued' ELSE 'waiting' END,
               claimed_by = NULL, claimed_at = NULL, launch_nonce = NULL
             WHERE id = ? AND status = 'starting' AND claimed_by IS ?`,
          )
          .run(id, claimer).changes,
      ) > 0,
  );
}

/**
 * Records, before the spawn, the nonce of the launch a 'starting' row is
 * about to make: after a crash, the nonce names the pid file the launch
 * wrapper writes before it execs the harness.
 */
export function recordLaunch(
  ledger: Ledger,
  id: string,
  claimer: string,
  nonce: string,
): boolean {
  return ledger.write(
    (db) =>
      Number(
        db
          .prepare(
            `UPDATE agents SET launch_nonce = ?
             WHERE id = ? AND status = 'starting' AND claimed_by = ?`,
          )
          .run(nonce, id, claimer).changes,
      ) > 0,
  );
}
/**
 * A dead launcher's 'starting' row whose launch did spawn (its pid file
 * exists): record the turn as running under that pid, for adoption.
 */
export function promoteLaunch(
  ledger: Ledger,
  id: string,
  claimedBy: string | null,
  pid: number,
  pidStart: string,
  now = new Date(),
): boolean {
  return ledger.write(
    (db) =>
      Number(
        db
          .prepare(
            `UPDATE agents SET status = 'running', pid = ?, pid_start = ?,
               turns = turns + 1, turn_started_at = COALESCE(claimed_at, ?),
               turn_tokens = NULL
             WHERE id = ? AND status = 'starting' AND claimed_by IS ?
               AND launch_nonce IS NOT NULL`,
          )
          .run(pid, pidStart, now.toISOString(), id, claimedBy).changes,
      ) > 0,
  );
}

/** Marks a claimed turn started; false when the claim is no longer ours. */
export function startTurn(
  ledger: Ledger,
  id: string,
  claimer: string,
  pid: number,
  pidStart: string,
  signature: string,
  now = new Date(),
): boolean {
  return ledger.write(
    (db) =>
      Number(
        db
          .prepare(
            `UPDATE agents SET status = 'running', pid = ?, pid_start = ?,
               turns = turns + 1, turn_started_at = ?, turn_seen = ?,
               heartbeat_at = ?, turn_tokens = NULL
             WHERE id = ? AND status = 'starting' AND claimed_by = ?`,
          )
          .run(
            pid,
            pidStart,
            now.toISOString(),
            signature,
            now.toISOString(),
            id,
            claimer,
          ).changes,
      ) > 0,
  );
}

/**
 * Ends a turn once: charges its tokens to the agent and the run, then decides
 * the row's state. A reported done/failed stays; a worker ends with its exit; an
 * orchestrator waits for its next turn or stops at maxTurns.
 */
export function endTurn(
  ledger: Ledger,
  id: string,
  /** The turn's process: a turn is open while its pid is recorded. */
  pid: number,
  result: { ok: boolean; tokens?: number },
  maxTurns = TURN_DEFAULTS.maxTurns,
  now = new Date(),
): { row: AgentRow; charged: boolean } | undefined {
  return ledger.write((db) => {
    const row = getAgent(db, id);
    if (!row) return undefined;
    // Ends each turn once: a second watcher of the same pid charges nothing.
    if (row.pid !== pid) return { row, charged: false };
    const run = db
      .prepare('SELECT status, ended_at FROM runs WHERE id = ?')
      .get(row.run) as { status: string; ended_at: string | null } | undefined;
    const runLive = run?.status === 'running' && run.ended_at === null;
    const tokens = result.tokens ?? 0;
    const at = now.toISOString();
    if (tokens > 0)
      db.prepare('UPDATE runs SET used = used + ? WHERE id = ?').run(
        tokens,
        row.run,
      );
    let status = row.status,
      note = row.note;
    if (row.status === 'running') {
      if (!runLive) {
        status = 'stopped';
        note = 'run ended';
      } else if (row.role === 'worker') status = result.ok ? 'done' : 'failed';
      else if (row.turns >= maxTurns) {
        status = 'stopped';
        note = `maxTurns ${maxTurns} reached`;
      } else status = 'waiting';
    }
    const ended = !isLive(status);
    db.prepare(
      `UPDATE agents SET tokens = COALESCE(tokens, 0) + ?, status = ?, note = ?,
         pid = NULL, pid_start = NULL, claimed_by = NULL, claimed_at = NULL,
         launch_nonce = NULL,
         turn_tokens = ?, turn_ended_at = ?,
         ended_at = CASE WHEN ? THEN ? ELSE ended_at END
       WHERE id = ?`,
    ).run(
      tokens,
      status,
      note,
      result.tokens ?? null,
      at,
      ended ? 1 : 0,
      at,
      id,
    );
    return { row: getAgent(db, id)!, charged: true };
  });
}

/** Turns whose usage the graph budget has not taken yet (ended turns only). */
export function unchargedTurns(db: LedgerDb): AgentRow[] {
  return db
    .prepare(
      `SELECT * FROM agents WHERE origin = 'spawn' AND turns > charged_turn
         AND pid IS NULL ORDER BY id`,
    )
    .all() as unknown as AgentRow[];
}
/** Records, after the graph charge succeeded, that turn `turn` is charged. */
export function markCharged(ledger: Ledger, id: string, turn: number) {
  ledger.write((db) =>
    db
      .prepare(
        'UPDATE agents SET charged_turn = ? WHERE id = ? AND charged_turn < ?',
      )
      .run(turn, id, turn),
  );
}

/** Ends a live row without a turn (run ended, budget, refused harness). */
export function stopAgent(
  ledger: Ledger,
  id: string,
  status: 'stopped' | 'failed',
  note: string,
  now = new Date(),
): boolean {
  return ledger.write(
    (db) =>
      Number(
        db
          .prepare(
            `UPDATE agents SET status = ?, note = ?, pid = NULL, ended_at = ?
             WHERE id = ? AND status IN ('queued', 'starting', 'running', 'waiting')`,
          )
          .run(status, note, now.toISOString(), id).changes,
      ) > 0,
  );
}
