import { readdirSync } from 'node:fs';
import { oneLine, safePath, text } from './files.js';
import { appendEvent, readGraph, save } from './graphs.js';
import { withGraphLock } from './lock.js';
import { productDir, readProduct } from './products.js';
import type { Autonomy, AutonomyBudget, AutonomyUsed, Graph } from './types.js';

export const defaultBudget: AutonomyBudget = {
  parallel: 3,
  workerMinutes: 30,
  runMinutes: 120,
  tokens: 2_000_000,
};
const zeros = (): AutonomyUsed => ({
  minutes: 0,
  tokens: 0,
  tokensUnknownRuns: 0,
  workers: 0,
});
function state(graph: Graph): Autonomy {
  return (
    graph.autonomy ?? {
      on: false,
      budget: { ...defaultBudget },
      used: zeros(),
      stoppedReason: null,
    }
  );
}
export function readAutonomy(dir: string, graph: string): Autonomy {
  return state(readGraph(dir, graph));
}
function validateBudget(budget: Partial<AutonomyBudget>) {
  if (!budget || typeof budget !== 'object' || Array.isArray(budget))
    throw new Error('Budget must be an object');
  // At most 100 concurrent workers, a week per worker, a month per run, 100B tokens.
  const limits: AutonomyBudget = {
    parallel: 100,
    workerMinutes: 10_080,
    runMinutes: 43_200,
    tokens: 100_000_000_000,
  };
  for (const [key, value] of Object.entries(budget)) {
    if (
      !Object.hasOwn(limits, key) ||
      !Number.isInteger(value) ||
      value <= 0 ||
      value > limits[key as keyof AutonomyBudget]
    )
      throw new Error(
        `Budget ${key} must be a positive integer no greater than ${limits[key as keyof AutonomyBudget] ?? 'the supported limit'}`,
      );
  }
}
// This operation is exposed only by the UI API, never by the CLI.
export function turnOn(
  dir: string,
  id: string,
  budget: Partial<AutonomyBudget> = {},
): Autonomy {
  validateBudget(budget);
  return withGraphLock(dir, id, () => {
    const graph = readGraph(dir, id);
    if (graph.archivedAt)
      throw new Error('Cannot enable autonomy on an archived graph');
    if (graph.parent)
      throw new Error(
        `${id} is a child sub-graph; it inherits autonomy from its run graph ${graph.parent.graph}`,
      );
    const previous = state(graph);
    const ts = new Date().toISOString();
    graph.autonomy = {
      on: true,
      since: previous.on ? previous.since : ts,
      accountedAt: previous.on ? previous.accountedAt : ts,
      by: 'ui',
      budget: { ...previous.budget, ...budget },
      used: previous.on ? previous.used : zeros(),
      stoppedReason: null,
    };
    save(dir, graph);
    appendEvent(dir, id, {
      ts,
      type: 'autonomy',
      on: true,
      budget: graph.autonomy.budget,
      by: 'ui',
    });
    return graph.autonomy;
  });
}
/** Caller holds withGraphLock; shared with the supervisor budget transaction. */
export function turnOffLocked(
  dir: string,
  graph: Graph,
  reason: string,
  by: 'mg' | 'ui' | 'supervisor',
): Autonomy {
  const previous = state(graph);
  if (!previous.on) return previous;
  graph.autonomy = { ...previous, on: false, stoppedReason: reason };
  // Write the audit record first. A retry after either write must not duplicate it.
  const pending = [...graph.events]
    .reverse()
    .find((e) => e.type === 'autonomy');
  if (!(
    pending?.type === 'autonomy' &&
    pending.on === false &&
    pending.by === by &&
    pending.reason === reason &&
    pending.ts >= (previous.since ?? '') &&
    ['runMinutes budget exhausted', 'tokens budget exhausted'].includes(reason)
  ))
    appendEvent(dir, graph.id, {
      ts: new Date().toISOString(),
      type: 'autonomy',
      on: false,
      reason,
      by,
    });
  save(dir, graph);
  return graph.autonomy;
}
export function turnOff(
  dir: string,
  id: string,
  reason: string,
  by: 'mg' | 'ui' | 'supervisor',
): Autonomy {
  oneLine(reason, 'Reason');
  text(reason, 'Reason', true);
  return withGraphLock(dir, id, () => {
    const graph = readGraph(dir, id);
    if (graph.parent)
      throw new Error(
        `${id} is a child sub-graph; it inherits autonomy from its run graph ${graph.parent.graph}`,
      );
    return turnOffLocked(dir, graph, reason, by);
  });
}

// Parallel is a concurrency limit, never cumulative used.workers. Per-worker
// elapsed time is supplied by the caller; it is not stored in AutonomyUsed.
type BudgetUse = Pick<AutonomyUsed, 'minutes' | 'tokens'> & {
  workerMinutes?: number;
};
export function budgetUsage(used: BudgetUse, budget: AutonomyBudget) {
  const usage = (amount: number, limit: number) => ({
    fraction: amount / limit,
    exhausted: amount >= limit,
  });
  return {
    workerMinutes: usage(used.workerMinutes ?? 0, budget.workerMinutes),
    runMinutes: usage(used.minutes, budget.runMinutes),
    tokens: usage(used.tokens, budget.tokens),
  };
}
export function crossed(
  before: BudgetUse,
  after: BudgetUse,
  budget: AutonomyBudget,
) {
  const start = budgetUsage(before, budget),
    end = budgetUsage(after, budget);
  const thresholds = (key: keyof typeof start) =>
    [50, 80, 100].filter(
      (percent) =>
        start[key].fraction < percent / 100 &&
        end[key].fraction >= percent / 100,
    );
  return {
    workerMinutes: thresholds('workerMinutes'),
    runMinutes: thresholds('runMinutes'),
    tokens: thresholds('tokens'),
  };
}

export function checkAutonomy(dir: string, id: string): string | null {
  return withGraphLock(dir, id, () => {
    const graph = readGraph(dir, id);
    if (!graph.autonomy?.on) return null;
    const last = [...graph.events].reverse().find((e) => e.type === 'autonomy');
    // Recover a budget stop interrupted between its audit append and metadata
    // save, before treating the pending off record as an unexpected hand edit.
    if (
      last?.on === false &&
      last.by === 'supervisor' &&
      ['runMinutes budget exhausted', 'tokens budget exhausted'].includes(
        last.reason ?? '',
      ) &&
      last.ts >= (graph.autonomy.since ?? '')
    ) {
      turnOffLocked(dir, graph, last.reason!, 'supervisor');
      return last.reason!;
    }
    let mismatch =
      !last || last.on !== true || last.by !== 'ui'
        ? 'autonomy has no matching UI event'
        : null;
    for (const [node, state] of Object.entries(graph.nodes)) {
      if (mismatch) break;
      const events = graph.events.filter((e) => e.node === node);
      // Every node mutation records the resulting status in its event.
      const recorded = events.filter((e) => e.status !== undefined).at(-1);
      if (recorded && recorded.status !== state.status)
        mismatch = `node ${node} status does not match its last event`;
      if (mismatch) continue;
      let decided: (typeof events)[number] | undefined;
      let owner: (typeof events)[number]['owner'] = 'human';
      for (const event of events) {
        if (event.type === 'gate_open') decided = undefined;
        if (event.type === 'decision') {
          decided = event;
          owner = 'human';
        } else if (event.owner) owner = event.owner;
        // Node set events written before owners were recorded: unknown.
        else if (event.type === 'node_set') owner = undefined;
      }
      // Only a gate open clears a decision.
      if (!state.decision) {
        if (decided)
          mismatch = `gate ${node} decision removed without its event`;
        continue;
      }
      // A decided gate stays human unless an mg node set event changed it.
      if (owner && state.owner !== owner)
        mismatch = `gate ${node} owner changed without its event`;
      if (mismatch) continue;
      // The stored decision must equal the one the UI recorded last.
      const status = state.decision.decision === 'approved' ? 'done' : 'failed';
      if (
        !decided ||
        decided.status !== status ||
        decided.note !== state.decision.comment
      )
        mismatch = `gate ${node} has no matching decision event`;
    }
    // Base-branch-head checks belong to slice 7.
    if (!mismatch) return null;
    const reason = `Unexpected change: ${mismatch}`;
    turnOffLocked(dir, graph, reason, 'supervisor');
    appendEvent(dir, id, {
      ts: new Date().toISOString(),
      type: 'stop',
      reason,
      by: 'supervisor',
    });
    return reason;
  });
}
export function checkAll(home: string) {
  // Enumerate separately so a corrupt product or graph cannot hide its neighbours.
  let products;
  try {
    products = readdirSync(home, { withFileTypes: true });
  } catch {
    return;
  }
  for (const product of products) {
    if (!product.isDirectory()) continue;
    try {
      const dir = productDir(home, product.name);
      readProduct(dir);
      for (const file of readdirSync(safePath(dir, 'graphs'))) {
        if (!file.endsWith('.mmd')) continue;
        try {
          const id = file.slice(0, -4);
          if (readGraph(dir, id).autonomy?.on) checkAutonomy(dir, id);
        } catch {
          /* Retry this graph on the next check. */
        }
      }
    } catch {
      /* Other products can still be checked. */
    }
  }
}
