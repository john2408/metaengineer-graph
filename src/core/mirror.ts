import { readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { isMissing, readJson, safePath } from './files.js';
import { openLedger, type Ledger, type LedgerDb } from './ledger.js';
import {
  readWork,
  readWorkPid,
  workGraphs,
  workPath,
  type WorkExit,
} from './work.js';
import type { WorkRow } from './types.js';
import {
  serverStatus,
  unresponsiveMessage,
  withStartLock,
  type ServerState,
} from './server.js';

/**
 * Worker rows on disk (`work/<graph>/<id>.json` plus the pid and exit files of
 * `bin/mg-worker`) stay authoritative for the shim and supervisor. The ledger
 * `agents` table mirrors them under id `<graph>/<work id>`: upsert by that id,
 * never delete a row, and never touch ledger-only columns (role after insert,
 * parent_id, verified_done_at, a run already set, a claim already recorded)
 * or rows that are not file rows (role worker, or reviewer for review rows).
 */
export interface AgentMirrorRow {
  id: string;
  /** Review rows are reviewers (plan §7); every other file row a worker. */
  role: 'worker' | 'reviewer';
  run: string;
  harness: string;
  model: string | null;
  node: string;
  item: string;
  worktree: string | null;
  branch: string | null;
  pid: number | null;
  status: WorkRow['result'];
  claimed_done_at: string | null;
  started_at: string | null;
  heartbeat_at: string | null;
  ended_at: string | null;
  tokens: number | null;
}
interface RunMirrorRow {
  id: string;
  graph: string;
  started_at: string;
}
export interface RebuildResult {
  agents: number;
  runs: number;
  /** Work files that could not be read, were invalid or failed to write;
   * they are retried, never deleted. */
  skipped: number;
}
export interface LedgerMirror {
  /** Upsert the worker rows that changed since this mirror last wrote them. */
  sync(dir: string): number;
  /** Upsert every worker row from files, whatever this mirror has cached. */
  rebuild(dir: string): RebuildResult;
  /** One BEGIN IMMEDIATE transaction on the product's ledger (verdicts). */
  write<T>(dir: string, apply: (db: LedgerDb) => T): T;
  /** Closes every ledger; a later sync is a no-op and never reopens one. */
  close(): void;
}

/** Until runs arrive with the hierarchy, file workers share one run per graph. */
export const workRunId = (graph: string) => `work:${graph}`;

function optional<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}
const integer = (value: unknown) =>
  Number.isInteger(value) ? (value as number) : null;
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Ledger key: work files are graph-scoped, so the same work id may recur. */
export const agentId = (graph: string, workId: string) => `${graph}/${workId}`;

/**
 * Maps a validated row and its pid and exit files. Throws on an unreadable
 * or malformed pid or exit file: the caller skips and logs that row.
 */
export function agentRow(dir: string, row: WorkRow): AgentMirrorRow {
  const pid = optional(() => readWorkPid(dir, row));
  if (pid !== undefined && (!isObject(pid.shim) || !integer(pid.shim.pid)))
    throw new Error('malformed pid file');
  const exit = optional(() =>
    readJson<WorkExit>(workPath(dir, row.graph, row.id, 'exit.json')),
  );
  if (exit !== undefined && !isObject(exit))
    throw new Error('malformed exit file');
  const own = exit?.launchToken === row.launchToken ? exit : undefined;
  if (own && typeof own.finishedAt !== 'string')
    throw new Error('malformed exit file');
  return {
    id: agentId(row.graph, row.id),
    role: row.kind === 'review' ? 'reviewer' : 'worker',
    run: workRunId(row.graph),
    harness: row.harness,
    model: row.model ?? null,
    node: row.node,
    item: row.item,
    worktree: row.worktree?.path ?? null,
    branch: row.worktree?.branch ?? null,
    pid: integer(pid?.shim.pid ?? row.shim?.pid),
    status: row.result,
    // The shim's clean exit is the worker's claim; verification is ledger-only.
    claimed_done_at:
      own?.reason === 'done' && own.code === 0 && !own.commitError
        ? own.finishedAt
        : null,
    started_at: row.startedAt ?? null,
    heartbeat_at: row.lastOutputAt ?? null,
    ended_at: row.finishedAt ?? null,
    tokens: integer(row.tokens),
  };
}

const RESULTS: readonly string[] = [
  'queued',
  'running',
  'delivered',
  'failed',
  'stopped',
];
const filled = (value: unknown) => typeof value === 'string' && value !== '';
/** Why a parsed row cannot be mirrored, or undefined if it can. */
export function invalidRow(row: WorkRow): string | undefined {
  for (const key of [
    'id',
    'graph',
    'node',
    'item',
    'harness',
    'launchToken',
  ] as const)
    if (!filled(row[key])) return `missing ${key}`;
  if (!RESULTS.includes(row.result)) return 'invalid result';
  if (!filled(row.createdAt) || !Number.isFinite(Date.parse(row.createdAt)))
    return 'invalid createdAt';
  for (const key of ['startedAt', 'finishedAt', 'model'] as const)
    if (row[key] !== undefined && typeof row[key] !== 'string')
      return `invalid ${key}`;
  if (row.worktree !== undefined && typeof row.worktree?.path !== 'string')
    return 'invalid worktree';
  return undefined;
}

function readWorkers(dir: string) {
  const agents: AgentMirrorRow[] = [];
  const invalid: { file: string; reason: string }[] = [];
  const runs = new Map<string, RunMirrorRow>();
  let skipped = 0;
  for (const graph of workGraphs(dir)) {
    let files: string[];
    try {
      files = readdirSync(safePath(dir, 'work', graph));
    } catch {
      skipped++;
      continue;
    }
    for (const file of files) {
      if (!/^w-[0-9a-f]{8}\.json$/.test(file)) continue;
      // One unreadable or malformed row never hides its neighbours.
      let row: WorkRow;
      try {
        row = readWork(dir, graph, file.slice(0, -5));
      } catch (error) {
        invalid.push({ file: `${graph}/${file}`, reason: String(error) });
        continue;
      }
      const reason = invalidRow(row);
      if (reason) {
        invalid.push({ file: `${graph}/${file}`, reason });
        continue;
      }
      try {
        agents.push(agentRow(dir, row));
      } catch (error) {
        invalid.push({ file: `${graph}/${file}`, reason: String(error) });
        continue;
      }
      const run = runs.get(graph);
      if (!run || row.createdAt < run.started_at)
        runs.set(graph, {
          id: workRunId(graph),
          graph,
          started_at: row.createdAt,
        });
    }
  }
  return { agents, runs: [...runs.values()], invalid, skipped };
}

/** Returns the agents that failed; healthy rows commit without them. */
function upsert(db: LedgerDb, agents: AgentMirrorRow[], runs: RunMirrorRow[]) {
  const run = db.prepare(
    `INSERT INTO runs (id, graph, started_at, status)
     VALUES (:id, :graph, :started_at, 'mirrored')
     ON CONFLICT (id) DO UPDATE SET
       started_at = min(runs.started_at, excluded.started_at)`,
  );
  for (const row of runs) run.run({ ...row });
  const agent = db.prepare(
    `INSERT INTO agents (id, run, role, harness, model, node, item, worktree,
       branch, pid, status, claimed_done_at, started_at, heartbeat_at,
       ended_at, tokens)
     VALUES (:id, :run, :role, :harness, :model, :node, :item, :worktree,
       :branch, :pid, :status, :claimed_done_at, :started_at, :heartbeat_at,
       :ended_at, :tokens)
     ON CONFLICT (id) DO UPDATE SET
       run = coalesce(agents.run, excluded.run),
       harness = excluded.harness,
       model = excluded.model,
       node = excluded.node,
       item = excluded.item,
       worktree = excluded.worktree,
       branch = excluded.branch,
       pid = excluded.pid,
       status = excluded.status,
       claimed_done_at = coalesce(agents.claimed_done_at, excluded.claimed_done_at),
       started_at = excluded.started_at,
       heartbeat_at = excluded.heartbeat_at,
       ended_at = excluded.ended_at,
       tokens = excluded.tokens
     WHERE agents.role IN ('worker', 'reviewer')`,
  );
  const failed: { id: string; reason: string }[] = [];
  for (const row of agents) {
    // A savepoint per row: one failing row never rolls back its neighbours.
    db.exec('SAVEPOINT mirror_row');
    try {
      agent.run({ ...row });
      db.exec('RELEASE mirror_row');
    } catch (error) {
      db.exec('ROLLBACK TO mirror_row');
      db.exec('RELEASE mirror_row');
      failed.push({ id: row.id, reason: String(error) });
    }
  }
  return failed;
}

/**
 * The single writer path into `agents` and mirrored `runs`. The server holds
 * one mirror; only one server runs per home (its start lock and
 * `.server.json`), so the server owns its products' ledgers. The CLI uses a
 * short-lived mirror only while it holds that start lock and no server runs.
 */
export function createLedgerMirror(
  options: { log?: (message: string) => void } = {},
): LedgerMirror {
  const log = options.log ?? ((message) => console.warn(message));
  const ledgers = new Map<string, Ledger>();
  const written = new Map<string, Map<string, string>>();
  // Warn once per problem, not on every tick.
  const warned = new Set<string>();
  const warn = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    log(message);
  };
  let closed = false;
  function ledgerFor(dir: string) {
    let ledger = ledgers.get(dir);
    if (!ledger) {
      ledger = openLedger(dir);
      ledgers.set(dir, ledger);
    }
    return ledger;
  }
  function write(dir: string, all: boolean) {
    const { agents, runs, invalid, skipped } = readWorkers(dir);
    for (const { file, reason } of invalid)
      warn(`ledger mirror: skipped ${dir}/work/${file}: ${reason}`);
    const cache = written.get(dir) ?? new Map<string, string>();
    const keys = new Map(agents.map((a) => [a.id, JSON.stringify(a)]));
    const changed = all
      ? agents
      : agents.filter((a) => cache.get(a.id) !== keys.get(a.id));
    // A product without work gets no ledger file from the mirror.
    const failed =
      changed.length || all
        ? ledgerFor(dir).write((db) => upsert(db, changed, runs))
        : [];
    for (const { id, reason } of failed)
      warn(`ledger mirror: could not write ${id}: ${reason}`);
    const failedIds = new Set(failed.map((f) => f.id));
    // Only after the commit: a failed row is retried on the next sync.
    for (const a of changed)
      if (!failedIds.has(a.id)) cache.set(a.id, keys.get(a.id)!);
    written.set(dir, cache);
    return {
      agents: changed.length - failed.length,
      runs: runs.length,
      skipped: skipped + invalid.length + failed.length,
    };
  }
  return {
    // After close (server shutdown) a late tick must never reopen a ledger.
    sync: (dir) => (closed ? 0 : write(dir, false).agents),
    rebuild(dir) {
      if (closed) throw new Error('The ledger mirror is closed');
      return write(dir, true);
    },
    write(dir, apply) {
      if (closed) throw new Error('The ledger mirror is closed');
      return ledgerFor(dir).write(apply);
    },
    close() {
      closed = true;
      for (const ledger of ledgers.values()) ledger.close();
      ledgers.clear();
      written.clear();
    },
  };
}

async function rebuildThroughServer(state: ServerState, product: string) {
  const response = await fetch(
    `${state.origin}/api/products/${encodeURIComponent(product)}/ledger/rebuild`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${state.token}`,
        origin: state.origin,
        'content-type': 'application/json',
      },
      body: '{}',
      signal: AbortSignal.timeout(30_000),
    },
  );
  const value = (await response.json()) as RebuildResult & { error?: string };
  if (!response.ok)
    throw new Error(
      value.error ?? `ledger rebuild failed (${response.status})`,
    );
  return value;
}

/**
 * `mg ledger rebuild`. It holds the server start lock throughout, so no
 * server can start between the check and the write. A running server
 * rebuilds through its own mirror (the only writer); a recorded server that
 * does not answer refuses; without a server the CLI writes the ledger itself
 * while still holding the lock.
 */
export async function rebuildLedger(dir: string): Promise<RebuildResult> {
  const home = dirname(dir);
  return withStartLock(home, async () => {
    const found = await serverStatus(home);
    if (found.status === 'unresponsive')
      throw new Error(unresponsiveMessage(home, found.state));
    if (found.status === 'running')
      return rebuildThroughServer(found.state, basename(dir));
    const mirror = createLedgerMirror();
    try {
      return mirror.rebuild(dir);
    } finally {
      mirror.close();
    }
  });
}
