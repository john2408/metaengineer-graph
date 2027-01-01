import { existsSync } from 'node:fs';
import { ledgerPath, openLedger } from './ledger.js';
import { agentId, workRunId } from './mirror.js';
import { listWork } from './work.js';
import type { WorkRow } from './types.js';

/** Columns only the ledger knows; views add them to each row. */
export interface LedgerFields {
  role: string;
  /** Ledger id of the parent agent, or null. */
  parentId: string | null;
  claimedDoneAt: string | null;
  verifiedDoneAt: string | null;
}
export type WorkerView = WorkRow & LedgerFields;
/** An agent that exists only in the ledger (an orchestrator, say). */
export interface AgentView extends LedgerFields {
  /** Ledger id. */
  id: string;
  run: string | null;
  node: string | null;
  item: string | null;
  harness: string | null;
  model: string | null;
  status: string;
  startedAt: string | null;
  heartbeatAt: string | null;
  endedAt: string | null;
  tokens: number | null;
}
export interface WorkList {
  /** `ledger` when the ledger was read; `files` when it was missing or empty. */
  source: 'ledger' | 'files';
  /** Why the view fell back to work files. */
  note?: string;
  work: WorkerView[];
  agents: AgentView[];
}

interface AgentRecord {
  id: string;
  run: string | null;
  parent_id: string | null;
  role: string;
  harness: string | null;
  model: string | null;
  node: string | null;
  item: string | null;
  status: string;
  claimed_done_at: string | null;
  verified_done_at: string | null;
  started_at: string | null;
  heartbeat_at: string | null;
  ended_at: string | null;
  tokens: number | null;
}

const NO_LEDGER: LedgerFields = {
  role: 'worker',
  parentId: null,
  claimedDoneAt: null,
  verifiedDoneAt: null,
};
const ledgerFields = (a: AgentRecord): LedgerFields => ({
  role: a.role,
  parentId: a.parent_id,
  claimedDoneAt: a.claimed_done_at,
  verifiedDoneAt: a.verified_done_at,
});

/** Agents of a graph: its mirrored work run plus any run recorded for it. */
function readAgents(dir: string, graph: string): AgentRecord[] {
  // Read-only: a view never writes, migrates or rebuilds the ledger.
  const ledger = openLedger(dir, { readOnly: true });
  try {
    return ledger.db
      .prepare(
        `SELECT id, run, parent_id, role, harness, model, node, item, status,
           claimed_done_at, verified_done_at, started_at, heartbeat_at,
           ended_at, tokens
         FROM agents
         WHERE run = :work OR run IN (SELECT id FROM runs WHERE graph = :graph)
         ORDER BY coalesce(started_at, ''), id`,
      )
      .all({ work: workRunId(graph), graph }) as unknown as AgentRecord[];
  } finally {
    ledger.close();
  }
}

const files = (work: WorkRow[], note: string): WorkList => ({
  source: 'files',
  note,
  work: work.map((row) => ({ ...row, ...NO_LEDGER })),
  agents: [],
});

/**
 * The view behind `mg work list` and the run API. Work files stay
 * authoritative for worker fields (the shim and supervisor write them), so a
 * worker shows its file row plus its ledger columns; a worker not mirrored
 * yet still shows, and a mirrored worker whose file is gone does not. Agents
 * that are not workers come from the ledger alone. Without a readable ledger,
 * or with no agents for the graph, the view lists the work files; it never
 * creates or rebuilds the ledger (the server is its only writer).
 */
export function workList(dir: string, graph: string): WorkList {
  const work = listWork(dir, graph);
  let records: AgentRecord[];
  try {
    // Inside the fallback: safePath refuses a symlinked ledger or .mg.
    const path = ledgerPath(dir);
    if (!existsSync(path))
      return files(work, `No ledger at ${path}; listed work files`);
    records = readAgents(dir, graph);
  } catch (error) {
    return files(
      work,
      `Ledger unreadable (${error instanceof Error ? error.message : String(error)}); listed work files`,
    );
  }
  if (!records.length)
    return files(work, `Ledger has no agents for ${graph}; listed work files`);
  const byId = new Map(records.map((a) => [a.id, a]));
  return {
    source: 'ledger',
    work: work.map((row) => {
      const agent = byId.get(agentId(graph, row.id));
      return { ...row, ...(agent ? ledgerFields(agent) : NO_LEDGER) };
    }),
    agents: records
      .filter((a) => a.role !== 'worker')
      .map((a) => ({
        ...ledgerFields(a),
        id: a.id,
        run: a.run,
        node: a.node,
        item: a.item,
        harness: a.harness,
        model: a.model,
        status: a.status,
        startedAt: a.started_at,
        heartbeatAt: a.heartbeat_at,
        endedAt: a.ended_at,
        tokens: a.tokens,
      })),
  };
}
