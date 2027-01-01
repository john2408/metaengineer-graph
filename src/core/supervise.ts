import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  atomicWrite,
  isMissing,
  readJson,
  safePath,
  writeJson,
} from './files.js';
import { appendEvent, readGraph, save } from './graphs.js';
import { checkAutonomy, crossed, turnOffLocked } from './autonomy.js';
import { withGraphLock } from './lock.js';
import { getHarness, loadGenericHarnesses } from './harnesses/index.js';
import type { Graph, GraphEvent, WorkRow } from './types.js';
import {
  applyExitLocked,
  groupState,
  escapedDescendants,
  escapedGroupsAlive,
  mergeEscapedGroups,
  processSnapshotSync,
  processRunning,
  signalProcess,
  listWork,
  processAlive,
  processSnapshot,
  workGraphs,
  workPath,
  type ProcessIdentity,
  type ProcessSnapshot,
  type WorkExit,
  type WorkPid,
} from './work.js';

export type ExitState =
  | { kind: 'valid'; value: WorkExit }
  | { kind: 'missing' | 'invalid' | 'mismatch' };
export type Action =
  | {
      type:
        | 'exit'
        | 'recover-terminal'
        | 'lost'
        | 'stuck'
        | 'unstuck'
        | 'note'
        | 'clear-checkout'
        | 'stop-queued'
        | 'stop-group'
        | 'stop-shim';
      work: string;
      /** Full observed row: effects from stale reads are no-ops under the lock. */
      expected: string;
      /** Pid publication after the snapshot must invalidate even an unchanged row. */
      observedPid?: string;
      reason?: string;
      note?: string;
      checkout?: boolean;
    }
  | { type: 'budget' };
export interface Limits {
  minuteMs?: number;
  graceMs?: number;
}
const live = (r: WorkRow) => r.result === 'running' || r.result === 'queued';
const order = (a: WorkRow, b: WorkRow) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
export function duplicateOf(row: WorkRow, rows: WorkRow[]) {
  return rows
    .filter(
      (r) =>
        live(r) &&
        r.node === row.node &&
        r.item === row.item &&
        r.round === row.round,
    )
    .sort(order)
    .find((r) => order(r, row) < 0);
}
/** undefined is unknown, never evidence of death (including empty startTime). */
function alive(
  identity: ProcessIdentity | undefined | null,
  snapshot: ProcessSnapshot,
): boolean | undefined {
  if (!identity) return false;
  if (!snapshot || !identity.startTime) return undefined;
  return processAlive(identity, snapshot);
}
function holderAlive(holder: WorkPid['holder'], snapshot: ProcessSnapshot) {
  return !!holder && groupState(holder, snapshot) === 'alive-leader';
}
function checkoutGone(row: WorkRow, snapshot: ProcessSnapshot) {
  return !row.checkout || groupState(row.checkout, snapshot) === 'gone';
}
function gone(
  row: WorkRow,
  pid: WorkPid | undefined,
  now: number,
  snapshot: ProcessSnapshot,
) {
  if (!snapshot || !checkoutGone(row, snapshot)) return false;
  if (row.shim && alive(row.shim, snapshot) !== false) return false;
  if (pid) {
    if (pid.escapedTrackingError) return false;
    if (escapedGroupsAlive(pid.escapedGroups, snapshot) !== false) return false;
    if (alive(pid.shim, snapshot) !== false) return false;
    if (pid.holder) return groupState(pid.holder, snapshot) === 'gone';
    return alive(pid.harness, snapshot) === false;
  }
  if (row.shim) return true;
  // Only identity-free startup may use age. The shim rechecks its row after
  // publishing its pid and before creating a holder, closing the delayed-start race.
  return !!row.startedAt && now - Date.parse(row.startedAt) >= 120_000;
}
/** No I/O. Decision 5: silence is report-only; only orphan/deadline groups stop. */
export function supervise(
  rows: WorkRow[],
  pidFiles: ReadonlyMap<string, WorkPid>,
  exits: ReadonlyMap<string, ExitState>,
  now: number,
  snapshot: ProcessSnapshot,
  graph: Graph,
  limits: Limits = {},
): Action[] {
  const actions: Action[] = [{ type: 'budget' }];
  const graceMs = limits.graceMs ?? 30_000;
  for (const row of rows) {
    const add = (
      type: Exclude<Action['type'], 'budget'>,
      extra: Partial<Extract<Action, { work: string }>> = {},
    ) =>
      actions.push({
        type,
        work: row.id,
        expected: JSON.stringify(row),
        observedPid: JSON.stringify(pidFiles.get(row.id)),
        ...extra,
      });
    const raw = pidFiles.get(row.id);
    // A foreign pid file is evidence of uncertain ownership, not missing
    // startup metadata. Neither age nor an exit file can make this row safe.
    if (raw && raw.launchToken !== row.launchToken) {
      add('note', { note: 'pid file token mismatch' });
      continue;
    }
    const pid = raw;
    const duplicate = live(row) && duplicateOf(row, rows);
    if (duplicate) add('note', { note: `duplicate of ${duplicate.id}` });
    if (row.checkout && live(row)) {
      if (checkoutGone(row, snapshot)) add('clear-checkout');
      else if (
        holderAlive(row.checkout, snapshot) &&
        alive(row.checkout.owner, snapshot) === false &&
        row.checkout.owner
      )
        add('stop-group', { checkout: true, note: 'orphaned checkout group' });
      else if (
        groupState(row.checkout, snapshot) === 'unknown' &&
        snapshot &&
        [...snapshot.values()].some((p) => p.pgid === row.checkout!.pgid)
      )
        add('note', { note: 'process group still has members' });
      else if (!row.checkout.startTime)
        add('note', { note: 'checkout identity unverifiable; waiting' });
      // A checkout of uncertain ownership prevents every terminal transition.
      if (!checkoutGone(row, snapshot)) continue;
    }
    if (
      pid?.holder &&
      groupState(pid.holder, snapshot) === 'unknown' &&
      snapshot &&
      [...snapshot.values()].some((p) => p.pgid === pid.holder!.pgid)
    )
      add('note', { note: 'process group still has members' });
    if (pid?.escapedTrackingError)
      add('note', { note: pid.escapedTrackingError });
    if (
      snapshot &&
      escapedGroupsAlive(pid?.escapedGroups, snapshot) === undefined
    )
      add('note', { note: 'process group still has members' });
    const recorded = graph.events.find(
      (e) =>
        e.type === 'work' &&
        e.work === row.id &&
        ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
    );
    if (
      live(row) &&
      recorded &&
      (row.result === 'queued' || gone(row, pid, now, snapshot))
    ) {
      add(
        exits.get(row.id)?.kind === 'valid' && row.result === 'running'
          ? 'exit'
          : 'recover-terminal',
      );
      continue;
    }
    if (row.result === 'queued') {
      if (row.stopRequested) add('stop-queued');
      continue;
    }
    if (row.result !== 'running') {
      if (
        holderAlive(pid?.holder ?? null, snapshot) ||
        escapedGroupsAlive(pid?.escapedGroups, snapshot) === true
      )
        add('stop-group', { note: 'terminal row has a live holder group' });
      continue;
    }
    const exit = exits.get(row.id);
    if (gone(row, pid, now, snapshot)) {
      if (exit?.kind === 'valid') add('exit');
      else
        add('lost', {
          reason:
            exit?.kind === 'invalid'
              ? 'exited (invalid exit file)'
              : exit?.kind === 'mismatch'
                ? 'exited (exit file token mismatch)'
                : 'exited',
        });
      continue;
    }
    const shim = pid?.shim ?? row.shim;
    const overdue =
      !!row.startedAt &&
      now >=
        Date.parse(row.startedAt) +
          (graph.autonomy?.budget.workerMinutes ?? 30) *
            (limits.minuteMs ?? 60_000) +
          graceMs;
    if (alive(shim, snapshot) === true && (row.stopRequested || overdue))
      add('stop-shim');
    // Decision 5 permits ending this orphaned group: its worker/shim is already
    // dead, so no deadline owner or exit writer remains. This is not a stuck stop.
    if (
      (holderAlive(pid?.holder ?? null, snapshot) ||
        escapedGroupsAlive(pid?.escapedGroups, snapshot) === true) &&
      (alive(shim, snapshot) === false || overdue)
    )
      add('stop-group');
    const silent =
      now -
        Date.parse(
          row.lastOutputAt ?? row.startedAt ?? new Date(now).toISOString(),
        ) >=
      600_000;
    if (snapshot && silent && !row.stuckAt)
      add('stuck', { note: 'stuck: no output for 10 min' });
    if (snapshot && !silent && row.stuckAt) add('unstuck');
  }
  return actions;
}
function readExit(dir: string, row: WorkRow): ExitState {
  let value: WorkExit;
  try {
    value = readJson<WorkExit>(workPath(dir, row.graph, row.id, 'exit.json'));
  } catch (error) {
    return { kind: isMissing(error) ? 'missing' : 'invalid' };
  }
  if (
    !value ||
    typeof value !== 'object' ||
    !['done', 'deadline', 'stopped'].includes(value.reason) ||
    typeof value.finishedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.finishedAt))
  )
    return { kind: 'invalid' };
  if (value.launchToken !== row.launchToken) return { kind: 'mismatch' };
  return { kind: 'valid', value };
}
function inputs(dir: string, graphId: string) {
  const rows = listWork(dir, graphId);
  return {
    rows,
    graph: readGraph(dir, graphId),
    pids: new Map(
      rows.flatMap((r) => {
        // Keep mismatches distinct from absence; readWorkPid intentionally
        // filters them for callers that only need a signalable identity.
        try {
          const pid = readJson<WorkPid>(workPath(dir, r.graph, r.id, 'pid'));
          if (!pid || typeof pid !== 'object')
            throw new Error('Invalid pid file');
          return [[r.id, pid] as const];
        } catch (error) {
          if (!isMissing(error)) throw error;
          return [];
        }
      }),
    ),
    exits: new Map(rows.map((r) => [r.id, readExit(dir, r)])),
  };
}
/** Autonomy time also runs before the first work row has been reserved. */
export function supervisedGraphs(dir: string) {
  const ids = new Set(workGraphs(dir));
  let files: string[];
  try {
    files = readdirSync(safePath(dir, 'graphs'));
  } catch (error) {
    if (!isMissing(error)) throw error;
    return [...ids];
  }
  for (const file of files.filter((f) => f.endsWith('.mmd'))) {
    const id = file.slice(0, -4);
    try {
      if (readGraph(dir, id).autonomy?.on) ids.add(id);
    } catch {
      // One corrupt graph must not hide its neighbours from the launcher.
    }
  }
  return [...ids];
}
/** Capture identities BEFORE collecting ps: newly spawned/published identities
 * must never be declared absent using a snapshot from before their publication. */
export function observeWork(dir: string, graphId?: string) {
  return new Map(
    (graphId ? [graphId] : supervisedGraphs(dir)).map((id) => [
      id,
      inputs(dir, id),
    ]),
  );
}
function noteOnce(
  dir: string,
  graph: Graph,
  row: WorkRow,
  note: string,
  ts: string,
) {
  if (
    graph.events.some(
      (e) =>
        e.type === 'work' &&
        e.work === row.id &&
        (e.note === note ||
          (note.startsWith('duplicate of ') &&
            e.note?.startsWith('duplicate of '))),
    )
  )
    return false;
  appendEvent(dir, graph.id, {
    ts,
    type: 'work',
    by: 'supervisor',
    work: row.id,
    node: row.node,
    note,
  });
  return true;
}
function terminalEvent(dir: string, graph: Graph, row: WorkRow, ts: string) {
  const prior = graph.events.find(
    (e) =>
      e.type === 'work' &&
      e.work === row.id &&
      ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
  );
  if (prior) row.finishedAt = prior.ts;
  else
    appendEvent(dir, graph.id, {
      ts,
      type: 'work',
      by: 'supervisor',
      node: row.node,
      work: row.id,
      item: row.item,
      round: row.round,
      harness: row.harness,
      result: row.result,
      reason: row.reason,
    });
}
function lost(
  dir: string,
  graph: Graph,
  row: WorkRow,
  rows: WorkRow[],
  reason: string,
  ts: string,
) {
  let retry = rows.find((r) => r.retryOf === row.id);
  if (!row.retryOf && !retry && graph.autonomy?.on && !graph.archivedAt) {
    retry = {
      id: `w-${randomBytes(4).toString('hex')}`,
      graph: row.graph,
      node: row.node,
      item: row.item,
      round: row.round,
      kind: row.kind,
      harness: row.harness,
      model: row.model,
      brief: row.brief,
      paths: row.paths,
      repo: row.repo,
      branchPrefix: row.branchPrefix,
      sandboxed: row.sandboxed,
      launchToken: randomBytes(32).toString('hex'),
      result: 'queued',
      retryOf: row.id,
      // A review retry reviews the same commit in the same worktree; a
      // fix-round retry continues on the reviewed branch, never a fresh one.
      ...(row.kind === 'review'
        ? { reviewOf: row.reviewOf, head: row.head, worktree: row.worktree }
        : row.fixOf
          ? { fixOf: row.fixOf, worktree: row.worktree }
          : {}),
      createdAt: ts,
      tokens: null,
      minutes: null,
    };
    // Invariant 1: reserve BEFORE finishing the old row. Scan retryOf under the
    // same lock on recovery; a crash between writes cannot lose or double retry.
    writeJson(workPath(dir, graph.id, retry.id), retry);
  }
  if (retry) {
    atomicWrite(workPath(dir, graph.id, retry.id, 'brief.md'), retry.brief);
    if (
      !graph.events.some(
        (e) =>
          e.type === 'work' &&
          e.work === retry.id &&
          e.note === `retry of ${row.id}`,
      )
    )
      appendEvent(dir, graph.id, {
        ts: retry.createdAt,
        type: 'work',
        by: 'supervisor',
        node: retry.node,
        work: retry.id,
        item: retry.item,
        round: retry.round,
        harness: retry.harness,
        result: 'queued',
        note: `retry of ${row.id}`,
      });
  }
  row.result = row.retryOf ? 'failed' : 'stopped';
  row.reason = reason;
  const node = graph.nodes[row.node];
  // Lost runs count as one worker and one unknown-token run. This accounting
  // evidence (not a worker report) is the same durable marker used by applyExit.
  let marker = node.evidence?.find((e) => e.work === row.id);
  if (!marker) {
    marker = {
      ts,
      work: row.id,
      summary: `${row.item}: ${reason}; usage unknown`,
      ok: false,
    };
    (node.evidence ??= []).push(marker);
    if (graph.autonomy) {
      graph.autonomy.used.workers++;
      graph.autonomy.used.tokensUnknownRuns++;
    }
    save(dir, graph);
  }
  row.finishedAt = marker.ts;
  row.applied = row.launchToken;
  terminalEvent(dir, graph, row, marker.ts);
  writeJson(workPath(dir, graph.id, row.id), row);
}
/** Caller holds withGraphLock; also rechecked immediately before launcher spawn. */
export function accountBudgetsLocked(dir: string, graph: Graph, now: number) {
  const a = graph.autonomy;
  if (!a?.on) return false;
  const ts = new Date(now).toISOString();
  const from = Math.max(
    Date.parse(a.accountedAt ?? a.since ?? ts),
    Date.parse(a.since ?? ts),
  );
  // Autonomy includes planning/idle time; only an open human gate pauses it.
  // Advance the cursor while paused too, so a decision cannot charge the wait.
  const waiting = Object.values(graph.nodes).some(
    (node) => node.owner === 'human' && node.status === 'waiting_human',
  );
  if (!waiting) a.used.minutes += Math.max(0, now - from) / 60_000;
  a.accountedAt = new Date(Math.max(now, from)).toISOString();
  // Persist usage + cursor together: repeating this instant cannot double time.
  save(dir, graph);
  // Cross from zero and dedupe against this period's audit, repairing a crash
  // after usage save and before any of the threshold event appends.
  const thresholds = crossed({ minutes: 0, tokens: 0 }, a.used, a.budget);
  // Event order disambiguates two UI periods with the same millisecond since.
  // A budget edit while already on does not start another period.
  let periodStart = 0,
    wasOn = false;
  graph.events.forEach((event, index) => {
    if (event.type !== 'autonomy') return;
    if (event.on && !wasOn) periodStart = index;
    wasOn = event.on === true;
  });
  const periodEvents = graph.events.slice(periodStart);

  for (const key of ['runMinutes', 'tokens'] as const)
    for (const percent of thresholds[key]) {
      if (
        !periodEvents.some(
          (e) =>
            e.type === 'budget' &&
            e.ts >= (a.since ?? '') &&
            e.budget?.[key] === percent,
        )
      ) {
        const event: GraphEvent = {
          ts,
          type: 'budget',
          by: 'supervisor',
          budget: { [key]: percent },
          used: { ...a.used },
        };
        appendEvent(dir, graph.id, event);
      }
    }
  const reason =
    a.used.minutes >= a.budget.runMinutes
      ? 'runMinutes budget exhausted'
      : a.used.tokens >= a.budget.tokens
        ? 'tokens budget exhausted'
        : undefined;
  if (!reason) return false;
  if (
    !periodEvents.some(
      (e) =>
        e.type === 'stop' && e.reason === reason && e.ts >= (a.since ?? ''),
    )
  )
    appendEvent(dir, graph.id, { ts, type: 'stop', by: 'supervisor', reason });
  turnOffLocked(dir, graph, reason, 'supervisor');
  return true;
}
export interface CheckOptions extends Limits {
  /** One fresh snapshot per launcher tick; null explicitly means unavailable. */
  snapshot?: ProcessSnapshot;
  /** Baseline collected before the shared snapshot (launcher only). */
  observed?: ReturnType<typeof observeWork>;
  now?: number;
  escalations?: Map<string, number>;
  /** CLI waits for verified group stops, bounded by grace + a short reap window. */
  wait?: boolean;
}
export interface SignalPlan {
  key: string;
  work: string;
  launchToken: string;
  checkout: boolean;
  kill: boolean;
  signals: {
    kind: 'escaped' | 'holder';
    identity: ProcessIdentity;
    pgid: number;
    signal: 'SIGTERM' | 'SIGKILL';
  }[];
}
function escalationKey(
  dir: string,
  graphId: string,
  row: WorkRow,
  holder: WorkPid['holder'] | undefined,
) {
  return `${dir}/${graphId}/${row.id}/${row.launchToken}/${holder?.pid}/${holder?.startTime}`;
}
/** Metadata effects are locked; group stops return an intent for execution outside. */
export function applyAction(
  dir: string,
  graphId: string,
  action: Action,
  snapshot: ProcessSnapshot,
  now: number,
  options: CheckOptions = {},
): boolean | SignalPlan {
  return withGraphLock(dir, graphId, () => {
    const current = inputs(dir, graphId);
    if (action.type === 'budget')
      return accountBudgetsLocked(dir, current.graph, now);
    const row = current.rows.find((r) => r.id === action.work);
    if (!row || JSON.stringify(row) !== action.expected) return false;
    // Invariants 1–3: reread the row, pid and exit under the graph lock, and
    // revalidate the action. Unknown liveness can never make a row terminal.
    if (
      !supervise(
        current.rows,
        current.pids,
        current.exits,
        now,
        snapshot,
        current.graph,
        options,
      ).some((a) => JSON.stringify(a) === JSON.stringify(action))
    )
      return false;
    const ts = new Date(now).toISOString();
    const graph = current.graph;
    switch (action.type) {
      case 'exit':
        applyExitLocked(
          dir,
          graphId,
          row.id,
          getHarness(row.harness, {
            genericHarnesses: loadGenericHarnesses(dir),
          }).parse,
        );
        return true;
      case 'recover-terminal': {
        // The terminal audit is written before the row. Repair that final write
        // without changing an already chosen outcome, reserving again or recounting.
        const event = graph.events.find(
          (e) =>
            e.type === 'work' &&
            e.work === row.id &&
            ['delivered', 'failed', 'stopped'].includes(e.result ?? ''),
        )!;
        row.result = event.result!;
        row.reason = event.reason;
        row.finishedAt = event.ts;
        if (graph.nodes[row.node].evidence?.some((e) => e.work === row.id))
          row.applied = row.launchToken;
        delete row.checkout;
        break;
      }
      case 'lost':
        lost(dir, graph, row, current.rows, action.reason!, ts);
        return true;
      case 'note':
        return noteOnce(dir, graph, row, action.note!, ts);
      case 'stuck':
        noteOnce(dir, graph, row, action.note!, ts);
        row.stuckAt = ts;
        break;
      case 'unstuck':
        delete row.stuckAt;
        break;
      case 'clear-checkout':
        delete row.checkout;
        if (!row.stopRequested || row.result !== 'queued') break;
        // Finalize before the launcher can perform a network fetch.
        row.result = 'stopped';
        row.reason = 'stopped before start';
        row.finishedAt = ts;
        terminalEvent(dir, graph, row, ts);
        break;
      case 'stop-queued':
        row.result = 'stopped';
        row.reason = 'stopped before start';
        row.finishedAt = ts;
        terminalEvent(dir, graph, row, ts);
        break;
      case 'stop-shim': {
        const shim = current.pids.get(row.id)?.shim ?? row.shim;
        if (!shim || alive(shim, snapshot) !== true) return false;
        return signalProcess(shim, 'SIGTERM');
      }
      case 'stop-group': {
        const pid = current.pids.get(row.id);
        const holder = action.checkout ? row.checkout : pid?.holder;
        let escaped = pid?.escapedGroups ?? [];
        if (!action.checkout && holder && pid) {
          // Capture descendants BEFORE TERM can orphan them. The shim is the
          // sole pid-file writer while alive or unknown: the graph lock cannot
          // serialize its writes. Only a fresh successful listing proving death
          // transfers ownership; a dead shim cannot publish again. Otherwise use this
          // pass's walk in memory only, including when tracking overflows.
          // These two full listings are bounded (1 s each), independent of the
          // group count. Per-member signal verification must never hold this lock.
          const fresh = escapedDescendants(holder, processSnapshotSync());
          const shimGone = processRunning(pid.shim) === false;
          // Reread after the death check, under the graph lock, immediately
          // before merging/writing: retain even the shim's final publication.
          const latest = shimGone
            ? readJson<WorkPid>(workPath(dir, graphId, row.id, 'pid'))
            : pid;
          if (
            latest.launchToken !== row.launchToken ||
            JSON.stringify(latest.shim) !== JSON.stringify(pid.shim) ||
            JSON.stringify(latest.holder) !== JSON.stringify(holder)
          )
            return false;
          escaped = latest.escapedGroups ?? [];
          let trackingError = latest.escapedTrackingError;
          try {
            escaped = mergeEscapedGroups(escaped, fresh);
          } catch (error) {
            trackingError = (error as Error).message;
          }
          if (
            shimGone &&
            (JSON.stringify(escaped) !==
              JSON.stringify(latest.escapedGroups ?? []) ||
              trackingError !== latest.escapedTrackingError)
          )
            writeJson(workPath(dir, graphId, row.id, 'pid'), {
              ...latest,
              escapedGroups: escaped,
              ...(trackingError ? { escapedTrackingError: trackingError } : {}),
            });
        }
        if (action.note) noteOnce(dir, graph, row, action.note, ts);
        const key = escalationKey(dir, graphId, row, holder);
        const prior = options.escalations?.get(key);
        // Restart forgets the first TERM: send it again, then wait a full grace.
        const kill =
          action.checkout ||
          !holderAlive(holder ?? null, snapshot) ||
          (prior !== undefined && now - prior >= (options.graceMs ?? 30_000));
        if (!kill && prior !== undefined) return false;
        const signals: SignalPlan['signals'] = [];
        if (kill && !action.checkout)
          for (const group of escaped)
            for (const identity of group.members)
              signals.push({
                kind: 'escaped',
                identity,
                pgid: group.pgid,
                signal: 'SIGKILL',
              });
        if (holder)
          signals.push({
            kind: 'holder',
            identity: holder,
            pgid: holder.pgid,
            signal: kill ? 'SIGKILL' : 'SIGTERM',
          });
        return {
          key,
          work: row.id,
          launchToken: row.launchToken,
          checkout: !!action.checkout,
          kill,
          signals,
        };
      }
    }
    // Invariant 4: reconciliation only writes metadata/audit; never deletes artifacts.
    writeJson(workPath(dir, graphId, row.id), row);
    return true;
  });
}
/** Server and CLI may execute the same intent concurrently outside the lock.
 * TERM/KILL are idempotent on the same verified group; EVERY attempt rechecks
 * identity immediately before signalling, so a delayed plan cannot hit a reused pid. */
export function executeSignalPlan(plan: SignalPlan): boolean {
  let sent = false;
  const escapedSent = new Set<number>();
  for (const entry of plan.signals) {
    if (entry.kind === 'escaped' && escapedSent.has(entry.pgid)) continue;
    if (
      signalProcess(entry.identity, entry.signal, {
        pgid: entry.pgid,
        member: entry.kind === 'escaped',
      })
    ) {
      sent = true;
      if (entry.kind === 'escaped') escapedSent.add(entry.pgid);
    }
  }
  return sent;
}
/** Record only escalation progress, never a terminal transition. A later pass
 * must prove the leader AND all members gone. Notes were recorded once with the
 * intent; replaying this step (including after a concurrent pass) adds no audit. */
export function recordSignalResult(
  dir: string,
  graphId: string,
  plan: SignalPlan,
  sent: boolean,
  now: number,
  escalations: Map<string, number>,
) {
  withGraphLock(dir, graphId, () => {
    if (!sent) return;
    const current = inputs(dir, graphId);
    const row = current.rows.find((r) => r.id === plan.work);
    if (!row || row.launchToken !== plan.launchToken) return;
    const holder = plan.checkout
      ? row.checkout
      : current.pids.get(row.id)?.holder;
    if (escalationKey(dir, graphId, row, holder) !== plan.key) return;
    // -Infinity means KILL sent: retain it so a late/replayed TERM result cannot
    // regress to the grace period. Still retry KILL for any surviving/new members.
    // Restart discards this map and safely starts again with TERM + a full grace.
    const prior = escalations.get(plan.key);
    escalations.set(
      plan.key,
      plan.kill ? -Infinity : Math.min(prior ?? now, now),
    );
  });
}
/** One product pass, optional graph. CLI and server share exactly this applier. */
export async function checkWork(
  dir: string,
  graphId?: string,
  options: CheckOptions = {},
) {
  const results: { graph: string; action: Action }[] = [];
  const escalations = options.escalations ?? new Map<string, number>();
  let observed = options.observed ?? observeWork(dir, graphId);
  let snapshot =
    options.snapshot === undefined ? await processSnapshot() : options.snapshot;
  const end = Date.now() + (options.graceMs ?? 30_000) + 2000;
  for (;;) {
    let pending = false;
    for (const [id, current] of observed) {
      const now = options.now ?? Date.now();
      const actions = supervise(
        current.rows,
        current.pids,
        current.exits,
        now,
        snapshot,
        current.graph,
        options,
      );
      for (const action of actions) {
        const applied = applyAction(dir, id, action, snapshot, now, {
          ...options,
          escalations,
        });
        let changed: boolean;
        if (typeof applied === 'boolean') changed = applied;
        else {
          changed = executeSignalPlan(applied);
          recordSignalResult(
            dir,
            id,
            applied,
            changed,
            options.now ?? Date.now(),
            escalations,
          );
        }
        if (changed) results.push({ graph: id, action });
        if (action.type === 'stop-group') pending = true;
      }
      // Existing tamper checks use the same graph lock. Budget crash repair runs
      // first; the server's independent checkAll timer remains safe to keep.
      // Exits may have just increased tokens: enforce before the launcher can
      // start any queued row on this same tick.
      if (applyAction(dir, id, { type: 'budget' }, snapshot, now, options))
        results.push({ graph: id, action: { type: 'budget' } });
      const reason = checkAutonomy(dir, id);
      if (reason) results.push({ graph: id, action: { type: 'budget' } });
    }
    if (
      !options.wait ||
      !pending ||
      Date.now() >= end ||
      options.snapshot !== undefined
    )
      break;
    await sleep(25);
    observed = observeWork(dir, graphId);
    snapshot = await processSnapshot();
  }
  return results;
}
